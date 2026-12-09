/*
 * flash.mjs —— 烧录（复用 flash.ps1，不在插件里重写 ISP）
 *
 * 脚本路径：`PROTORIG_FLASH_SCRIPT` 覆盖；否则按下面顺序找现成的：
 *   1. V1.6 布局 `<repo>/firmware/lvgl_test/flash.ps1`（当前主线，参数 -Bin/-Baud/-AppPort/-Port 兼容）
 *   2. 旧布局 `PROTORIG_ES/firmware_m2/flash.ps1`（V1.6 之前的开发目录，留着兼容）
 * 两个都不存在时用 1 的路径报错。npm 装到仓库外时请用 PROTORIG_FLASH_SCRIPT 指定。
 *
 * 链路（lead 已验证）：
 *   1. 应用运行时发 `reboot uart` → BL616 进 ROM 下载模式（flash.ps1 -AppPort 自己会做）；
 *   2. 等 ROM 口出现（VID 349B，COM 号会变）；
 *   3. flash.ps1 烧写 + 校验，打印 FLASH OK；
 *   4. 必须人工手动拨动开关重启（SW2 ON→OFF→ON；拔 USB 不会断开电池供电；ROM 标志在 AON 域，软复位无效）。
 *
 * 插件职责：烧录前关掉自己的串口（同一个 COM 口会冲突）→ 调脚本 → 解析阶段/输出
 * → 成功后保持 flashHold，等手动拨动开关重启后应用口出现再自动重连。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { osKind, osLabel } from './platform.mjs';
import { enterDownloadMode, listSerialPorts, sendRebootOnPort } from './download-mode.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
/* 固件工程脚本候选（见文件头）：V1.6 主线 → 旧 firmware_m2 布局。 */
const FLASH_SCRIPT_CANDIDATES = [
  path.resolve(here, '../../../firmware/lvgl_test/flash.ps1'),
  path.resolve(here, '../../../../firmware_m2/flash.ps1'),
];
export const DEFAULT_FLASH_SCRIPT = process.env.PROTORIG_FLASH_SCRIPT
  || FLASH_SCRIPT_CANDIDATES.find((candidate) => fs.existsSync(candidate))
  || FLASH_SCRIPT_CANDIDATES[0];
/* 2026-12-03：烧前备份（读 2 MiB app + 452 KiB media）和烧后回读都会拉长一次任务，
 * 固定 120 s 会把"正在备份/回读"误判成超时。按时长累加预算，别一刀切放大。 */
const MAX_JOB_MS = 120000;
const VERIFY_BUDGET_MS = 60000;
const jobBudgetMs = (job) => MAX_JOB_MS + (job.verifyRead ? VERIFY_BUDGET_MS : 0);
const LOG_TAIL_LINES = 16;

/* 仓库根（plugin/src → plugin → V1.6，即本仓库根目录）。UI 里一律显示相对这里的路径，
 * 不把用户本机的绝对目录暴露到界面上（用户明确要求）。
 * 2026-11-15 从旧布局 PROTORIG_ES 统一到 V1.6：示例 bin / 固件脚本都按
 * firmware/lvgl_test/... 解析；需要老布局时用 PROTORIG_REPO_ROOT 覆盖。 */
export const REPO_ROOT = process.env.PROTORIG_REPO_ROOT
  || path.resolve(here, '../../..');

/** Windows 盘符/UNC 绝对路径（C:/...、C:\...、\\server\share）—— 跨平台识别用。
 *  注意不能用 path.win32.isAbsolute()：它会把 POSIX 的 `/Users/...` 也判成绝对路径。 */
function isWindowsAbsPath(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

/** Windows 后端被摆到非 Windows 平台时的说明（macOS 有独立后端）。 */
function windowsOnlyReason(platform) {
  return `Windows 烧录服务（flash.ps1）只在 Windows 上可用（当前 ${osLabel(platform)}）；`
    + 'macOS 使用内置的 BLFlashCommand 后端（flash-mac.mjs）。';
}

/** 输入可以是绝对路径，也可以是相对仓库根的路径。
 *  Windows 绝对路径（C:/... 或 C:\...）在 macOS/Linux 上也要原样保留 ——
 *  否则会被当成相对路径拼到仓库根上（配置里可能是从 Windows 机器抄过来的路径）。 */
export function resolveBinPath(input, repoRoot = REPO_ROOT) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  if (isWindowsAbsPath(raw)) return raw;
  return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
}

/** 界面展示用：仓库内显示相对路径，仓库外只显示文件名。 */
export function displayBinPath(absPath, repoRoot = REPO_ROOT) {
  const raw = String(absPath ?? '').trim();
  if (!raw) return '';
  /* Windows 绝对路径在非 Windows 宿主机上不能走 path.resolve（会被当成相对路径）；
   * 这种路径不可能是当前仓库内的路径，直接给文件名（用户要求界面不暴露本机绝对目录）。 */
  if (isWindowsAbsPath(raw)) {
    const winAbs = path.win32.normalize(raw);
    if (process.platform === 'win32') {
      const winRel = path.relative(repoRoot, winAbs);
      if (winRel && !winRel.startsWith('..') && !path.isAbsolute(winRel)) {
        return winRel.split(path.sep).join('/');
      }
    }
    return path.win32.basename(winAbs);
  }
  const abs = path.resolve(raw);
  const rel = path.relative(repoRoot, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  return path.basename(abs);
}

const stripAnsi = (text) => String(text).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');


const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------------------------------------------------------------- 单实例锁 */
/*
 * 事故（research/63）：烧录进行中被外部强制停止，宿主一死、子进程跟着死，
 * 写 flash 到一半 → 板子停在 ROM 模式。三处加固：
 *   1) 烧录子进程 detached（独立进程组，不掉随宿主）；
 *   2) 输出落**文件**而不是管道（宿主死了也没有 EPIPE，子进程照跑）；
 *   3) 机器级锁文件，同一时刻只允许一个烧录，进程真死了才允许清锁。
 */
/* 注意：DSH 进程的 os.tmpdir() 指向每个会话独有的临时目录，不能当机器级锁用。
 * 这里固定到 %LOCALAPPDATA%\protorig-panel（没有就退回用户目录）。 */
export const DATA_DIR = process.env.PROTORIG_DATA_DIR
  || path.join(process.env.LOCALAPPDATA || process.env.USERPROFILE || os.homedir(), 'protorig-panel');
const LOCK_FILE = path.join(DATA_DIR, 'flash.lock');

function ensureDataDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch {
    /* 已有或不可写 */
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function lockInfo() {
  try {
    return JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
  } catch {
    return null;
  }
}

/** 拿锁；被活进程占着返回 false。 */
export function acquireLock(info) {
  ensureDataDir();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx');
      fs.writeSync(fd, JSON.stringify(info));
      fs.closeSync(fd);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') return false;
      const held = lockInfo();
      if (held && pidAlive(held.pid)) return false; // 真占着
      try {
        fs.unlinkSync(LOCK_FILE); // 陈锁（进程已死）
      } catch {
        return false;
      }
    }
  }
  return false;
}

export function releaseLock() {
  try {
    fs.unlinkSync(LOCK_FILE);
  } catch {
    /* 已经被清掉 */
  }
}

/**
 * 读日志文件（导出给单测）。
 *
 * PowerShell 5.1 把重定向到文件的输出写成 **UTF-16LE（带 BOM）**，Node 按 utf8
 * 读会得到夹着 NUL 的乱码，于是 "FLASH OK" 永远匹配不到 —— 事故后第一次真机
 * 测试就踩到了（烧录其实成功了，却判成失败并触发了一次多余的 retry）。
 */
export function readLogText(file) {
  const buf = fs.readFileSync(file);
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) return buf.slice(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    const swapped = Buffer.from(buf.slice(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return buf.toString('utf8');
}

/** 读日志文件的增量行（导出给单测）。 */
export function drainLines(text, state) {
  const lines = [];
  let rest = text.slice(state.offset);
  const lastBreak = rest.lastIndexOf('\n');
  if (lastBreak < 0) return lines;
  rest = rest.slice(0, lastBreak);
  state.offset += lastBreak + 1;
  for (const raw of rest.split(/\r?\n/)) {
    const line = stripAnsi(raw).trim();
    if (line) lines.push(line);
  }
  return lines;
}

/** 输出行 → 烧录阶段（导出给单测）。 */
export function stageOfLine(line, current) {
  const text = stripAnsi(line);
  if (/FLASH OK/i.test(text)) return 'verify';
  if (/POWER-CYCLE THE BOARD NOW/i.test(text)) return 'done';
  if (/\[2\/3\].*Flashing/i.test(text)) return 'flash';
  if (/waiting for the download-mode port|romport:/i.test(text)) return 'wait-rom';
  if (/\[1\/3\].*reboot uart/i.test(text)) return 'reboot';
  return current;
}

/** 输出行是否是失败原因（导出给单测）。 */
export function errorOfLine(line) {
  const text = stripAnsi(line);
  if (/No new port appeared|No ROM download port|Missing:|FLASH FAILED|BLFlashCommand.*(error|fail)/i.test(text)) {
    return text.trim();
  }
  return null;
}

/* ------------------------------------------------------------ 失败归因 */
/*
 * 2026-12-01 真机：BLFlashCommand 在 SDK 的 log 目录上抛 PermissionError（WinError 5），
 * flash.ps1 只打 `FLASH FAILED (exit=2)` + 两条"没进下载模式 / 端口错"的通用猜测，
 * 插件又把任何失败的 stage 一律改成 error —— 真因被那两条猜测盖住了。
 *
 * 这里只按"原始输出的最后若干行 + 退出码"归因（Windows/macOS 共用，导出给单测）：
 *   no-shell-reply 串口在、`adminid` 没回执（命令没被 shell 收下；2026-12-04 起由
 *                  download-mode.mjs 先探活，不再把这种情况算成"没进下载模式"）
 *   no-rom-port    reboot uart 发出去了，但等不到 ROM 下载口（板子没进下载模式 / 端口被占）
 *   tool-crash    烧录工具/脚本自己崩了（非 0 退出，且没走到下载口，或输出里有崩溃特征）
 *   verify-failed 已经写进去，但校验失败
 *   unknown       其它（保留原始 logTail，不再编造"端口错"之类的猜测）
 */
const CRASH_SIGNATURE = /Traceback|PermissionError|WinError 5|Access is denied|Unhandled exception|System\.IO\.|无法启动|不是内部或外部命令|command not found|ENOENT|EACCES/i;

/** 从原始文本里找退出码（flash.ps1 打 `FLASH FAILED (exit=N)`）。 */
export function exitCodeOfText(text) {
  const match = String(text ?? '').match(/(?:exit=|退出码\s*)(\d+)/i);
  return match ? Number(match[1]) : null;
}

/**
 * 烧录失败归因（导出给单测；flash-mac.mjs 复用同一份，保证两端同构）。
 * @returns {{kind: string, stage: string, message: string}}
 */
export function classifyFlashFailure({ lines = [], exitCode = null, error = '', stage = '' } = {}) {
  const text = [...(Array.isArray(lines) ? lines : []), error]
    .filter((line) => line && String(line).trim())
    .map(String)
    .join('\n');
  const raw = String(error ?? '').trim();
  const sawRomPort = /romport:|\[2\/3\].*Flashing/i.test(text);
  const exit = Number.isInteger(exitCode) ? exitCode : exitCodeOfText(text);

  /* 取消/超时/进程起不来：保持原本文案，别被归因覆盖成"板子/端口"问题。 */
  if (/调用方取消|超时|cancel|无法启动烧录/.test(raw)) {
    return { kind: 'unknown', stage: 'error', message: raw || '烧录失败（已取消）' };
  }
  if (/No new port appeared|No ROM download port|ROM 下载口始终没出现|没找到 ROM 下载口/i.test(text) && !sawRomPort) {
    return {
      kind: 'no-rom-port',
      stage: 'wait-rom',
      message: `没找到 ROM 下载口${raw ? `：${raw}` : ''}（确认板子已进下载模式、只插了这一块，或用 romPort 指定端口）`,
    };
  }
  /* 2026-12-04：串口在、但 shell 不回 adminid —— 与"口没出现"是两件事
   * （电脑模式没退 / PDS15 深睡 / 口被别的程序占着），别混成一个结论。 */
  if (/命令没被 shell 收下|no-shell-reply|没回 adminid/i.test(text) && !sawRomPort) {
    return {
      kind: 'no-shell-reply',
      stage: 'reboot',
      message: raw || '应用串口没有回执（命令没被 shell 收下）：确认已退出电脑模式、板子没进 PDS15 深睡，且串口没被别的程序占着',
    };
  }
  if (/(?:verify|校验|crc|sha256|hash)[^\n]{0,40}?(?:fail|mismatch|不一致|错误)|(?:fail|mismatch)[^\n]{0,40}?(?:verify|校验|crc)/i.test(text)) {
    return {
      kind: 'verify-failed',
      stage: 'verify',
      message: `写入完成但校验失败${raw ? `：${raw}` : ''}（bin 与固件工程不匹配，或闪存没写完整）`,
    };
  }
  if (exit !== null && exit !== 0) {
    if (!sawRomPort || CRASH_SIGNATURE.test(text)) {
      return {
        kind: 'tool-crash',
        stage: sawRomPort ? 'flash' : 'error',
        message: sawRomPort
          ? `烧录工具在写入阶段崩溃（exit=${exit}），不是"没进下载模式/端口错"；真实原因看 logTail 最后几行`
          : `烧录工具没走到下载口就退出（exit=${exit}），不是板子/端口问题；真实原因看 logTail 最后几行`,
      };
    }
    return {
      kind: 'unknown',
      stage: 'flash',
      message: raw || `烧录失败（exit=${exit}）：原因见 logTail 最后几行`,
    };
  }
  return { kind: 'unknown', stage: stage || 'error', message: raw || '烧录失败' };
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 预检：文件存在、非空、sha256（前 8 位大写给 UI/工具用）。 */
/** 把待烧 bin 复制到数据目录再交给 flash.ps1：避免 -Bin 指向 build_out 时脚本 Copy-Item 自拷贝失败。 */
function stageBin(bin, sha8) {
  ensureDataDir();
  const dir = path.join(DATA_DIR, 'flash-staging');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(bin).replace(/\.bin$/i, '');
  const dest = path.join(dir, `${base}-${sha8}.bin`);
  if (path.resolve(dest) !== path.resolve(bin)) {
    fs.copyFileSync(bin, dest);
  }
  return dest;
}

/** 解析 PowerShell 绝对路径：DSH 宿主的 PATH 可能不含 System32，spawn('powershell.exe') 会 ENOENT。 */
export function powershellPath(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return 'powershell.exe';
  if (typeof env.PROTORIG_POWERSHELL === 'string' && env.PROTORIG_POWERSHELL) return env.PROTORIG_POWERSHELL;
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  const candidate = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(candidate) ? candidate : 'powershell.exe';
}

/** 从串口列表挑唯一的 ROM 下载口（应用口在 Windows 上带 MI_00，ROM 口不带）。 */
export function pickRomPort(ports) {
  const list = Array.isArray(ports) ? ports : [];
  const roms = list.filter((p) => p && typeof p.path === 'string' && !/MI_00/i.test(String(p.pnpId ?? '')));
  return roms.length === 1 ? roms[0].path : null;
}

export async function preflightBin(bin, { scriptPath = DEFAULT_FLASH_SCRIPT } = {}) {
  const result = { ok: false, bin: '', display: '', size: 0, sha256: '', sha8: '', script: scriptPath, error: '' };
  if (typeof bin !== 'string' || !bin.trim()) {
    result.error = 'bin 路径为空';
    return result;
  }
  const resolved = resolveBinPath(bin);
  result.bin = resolved;
  result.display = displayBinPath(resolved);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (error) {
    result.error = `bin 不存在：${result.display || resolved}`;
    return result;
  }
  if (!stat.isFile()) {
    result.error = `不是文件：${result.display || resolved}`;
    return result;
  }
  if (stat.size <= 0) {
    result.error = 'bin 是空文件';
    return result;
  }
  if (!/\.bin$/i.test(resolved)) {
    result.error = '只接受 .bin 固件文件';
    return result;
  }
  result.size = stat.size;
  result.sha256 = await sha256File(resolved);
  result.sha8 = result.sha256.slice(0, 8).toUpperCase();
  if (!fs.existsSync(scriptPath)) {
    result.error = `烧录脚本不存在：${scriptPath}`;
    return result;
  }
  result.ok = true;
  return result;
}

/**
 * 烧录服务：同一时间只允许一个任务；失败/取消自动恢复面板链路，
 * 成功则保持 flashHold 等手动拨动开关重启。
 *
 * **本类只实现 Windows 后端**（research/73 §3.1 P3）：链路是 `flash.ps1` + `BLFlashCommand.exe`，
 * 非 Windows 平台 start()/preflight() 直接返回说明。macOS 走 flash-mac.mjs 的
 * MacFlashService；设置页两个平台都渲染烧录分组（client.js 按 platform.kind 切文案）。
 */
export class FlashService {
  constructor({
    panel,
    logger,
    scriptPath = DEFAULT_FLASH_SCRIPT,
    spawnFn = spawn,
    platform = process.platform,
    /* 进下载模式的三段 I/O 全部可注入（单测不碰真串口）：
     *   enterDownloadFn  整体流程（probe → reboot 重试 → 认 ROM 口）
     *   listPortsFn      端口枚举
     *   probeShellFn     问 adminid（默认在 download-mode 内部实现）
     *   sendRebootFn     发 reboot uart */
    enterDownloadFn = enterDownloadMode,
    listPortsFn = listSerialPorts,
    probeShellFn = null,
    sendRebootFn = sendRebootOnPort,
  } = {}) {
    this.panel = panel;
    this.logger = logger;
    this.scriptPath = scriptPath;
    this.spawnFn = spawnFn;
    this.platform = platform;
    this.enterDownloadFn = enterDownloadFn;
    this.listPortsFn = listPortsFn;
    this.probeShellFn = probeShellFn;
    this.sendRebootFn = sendRebootFn;
    this.job = null;
    this.seq = 0;
  }

  /** 烧录能力（设置页/HTTP 路由都读它）。 */
  get supported() {
    // 本类只实现 Windows 后端；macOS 由 MacFlashService 负责
    return osKind(this.platform) === 'windows';
  }

  /**
   * 插件从 npm 装到 profile 后，默认的 `../../../firmware/lvgl_test/flash.ps1` 不在仓库里。
   * 从待烧 bin 的路径往上找 `firmware/lvgl_test/flash.ps1`，这样直接传仓库里的 bin 就能烧。
   */
  #scriptForBin(bin) {
    if (this.scriptPath && fs.existsSync(this.scriptPath)) return this.scriptPath;
    if (typeof bin === 'string' && bin.trim()) {
      let dir = path.dirname(path.resolve(bin));
      for (let i = 0; i < 8; i += 1) {
        for (const candidate of [
          path.join(dir, 'firmware', 'lvgl_test', 'flash.ps1'),
          path.join(dir, 'flash.ps1'),
        ]) {
          if (fs.existsSync(candidate)) return candidate;
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    return this.scriptPath;
  }

  preflight(bin) {
    if (!this.supported) {
      return Promise.resolve({
        ok: false,
        bin: '',
        display: '',
        size: 0,
        sha256: '',
        sha8: '',
        script: this.scriptPath,
        platform: osLabel(this.platform),
        error: windowsOnlyReason(this.platform),
      });
    }
    return preflightBin(bin, { scriptPath: this.#scriptForBin(bin) });
  }

  /** 当前/最后一次任务视图（HTTP/UI/工具共用）。 */
  view() {
    const job = this.job;
    const supported = this.supported;
    if (!job) return { ok: false, stage: 'idle', running: false, supported };
    return {
      id: job.id,
      ok: job.ok,
      stage: job.stage,
      running: job.running,
      supported,
      bin: job.bin,
      size: job.size,
      sha8: job.sha8,
      seconds: job.seconds,
      needsPowerCycle: job.needsPowerCycle,
      romPort: job.romPort ?? '',
      failureKind: job.failureKind ?? '',
      error: job.error,
      logTail: job.logTail.slice(-8).join('\n'),
    };
  }

  /**
   * 启动烧录（不阻塞到结束）。
   * @param {string} bin
   * @param {{baud?:number, romPort?:string, retry?:boolean}} opts
   *        romPort 给"从 ROM 口恢复"用：板子已经停在下载模式时 DirectFlash。
   */
  async start(bin, { baud, romPort = null, retry = false, verifyRead = false } = {}) {
    if (!this.supported) {
      return { ok: false, error: windowsOnlyReason(this.platform), unreachable: true, job: this.view() };
    }
    if (this.job?.running) return { ok: false, error: 'flash-busy', job: this.view() };
    const pre = await this.preflight(bin);
    if (!pre.ok) return { ok: false, error: pre.error, preflight: pre };
    let resolvedRomPort = romPort;
    let appPort = '';
    if (!resolvedRomPort) {
      /* 不传 romPort：让面板判断当前是应用模式还是 ROM 下载模式。
       * 应用口 → 插件自己 reboot uart 进下载模式（2026-12-04 起不再交给 flash.ps1 的
       *          -AppPort：它会空等 25 s，且只按"新 COM 名"认口）；ROM 口 → -Port 直烧。
       * 全新区板子停在下载模式时不需要用户先知道 COM 号。 */
      const target = typeof this.panel?.resolveFlashTarget === 'function'
        ? await this.panel.resolveFlashTarget()
        : (() => {
          const state = this.panel?.stateForApi?.() ?? {};
          return state.connected
            ? { mode: 'app', port: state.port ?? '', error: '' }
            : { mode: 'none', port: '', error: '手表未连接：请把板子进下载模式，或先连上应用口' };
        })();
      if (target?.mode === 'app' && target.port) {
        this.appPort = target.port;
        appPort = target.port;
      } else if (target?.mode === 'rom' && target.port) {
        resolvedRomPort = target.port;
      } else {
        return { ok: false, error: target?.error || '没有找到可烧录的板子：请确认板子在下载模式，或先连上应用口', preflight: pre };
      }
    }
    if (!acquireLock({ pid: process.pid, at: Date.now(), bin: pre.bin, sha8: pre.sha8 })) {
      return { ok: false, error: '另一个烧录正在进行（锁被占用）', preflight: pre };
    }
    const id = `flash-${++this.seq}-${Date.now().toString(36)}`;
    const job = {
      id,
      bin: pre.bin,
      script: pre.script,
      stagedBin: stageBin(pre.bin, pre.sha8),
      size: pre.size,
      sha8: pre.sha8,
      romPort: resolvedRomPort,
      /** 应用口（进下载模式前记下；日志/失败消息要用）。 */
      appPort,
      /** 进下载模式的过程（transcript/attempts/reason），失败时用于归因，见 #enterDownload。 */
      download: null,
      retry,
      /* 2026-12-03（W2 选型烧录）：烧后校验用 BLFlashCommand 自己的设备侧 SHA
       * （同一次 ROM 会话里完成）。烧前备份**不在这里做**：ROM 工具一次调用只能一个
       * 操作，先读一次会让随后的写入握不上手（实测），备份由 FirmwareService 用
       * 清单里的已知良好镜像落盘。 */
      verifyRead: verifyRead === true,
      stage: romPort ? 'wait-rom' : 'starting',
      running: true,
      ok: false,
      seconds: 0,
      startedAt: Date.now(),
      needsPowerCycle: false,
      error: null,
      failureKind: '',
      logTail: [],
      attempts: 0,
      child: null,
      timer: null,
      settle: null,
      baud: baud ?? 2000000,
    };
    job.finished = new Promise((resolve) => {
      job.settle = resolve;
    });
    this.job = job;
    void this.#run(job);
    return { ok: true, jobId: id, preflight: pre };
  }

  /** 从 ROM 下载模式直接烧（板子已经停在下载模式，应用不在线）。 */
  async recover(bin, { port = null, baud } = {}) {
    // 恢复模式没有“等应用出现”的必要，失败就立刻报错（重试只会多等一轮）
    return this.start(bin, { baud, romPort: port, retry: false });
  }

  /**
   * 只把板子送进 ROM 下载模式（不烧）。给"先停下载模式，再决定烧什么"的场景，
   * 以及 agent 想分两步（enter-download → flash {romPort}）时用。
   */
  async enterDownloadMode() {
    if (!this.supported) {
      return {
        ok: false, stage: 'error', failureKind: '', romPort: '', error: windowsOnlyReason(this.platform), transcript: [],
      };
    }
    if (this.job?.running) return { ok: false, stage: 'error', failureKind: '', romPort: '', error: 'flash-busy', transcript: [] };
    if (!acquireLock({ pid: process.pid, at: Date.now(), action: 'enter-download' })) {
      return { ok: false, stage: 'error', failureKind: '', romPort: '', error: '另一个烧录正在进行（锁被占用）', transcript: [] };
    }
    try {
      const job = {
        id: 'enter-download', romPort: '', appPort: '', stage: 'reboot', failureKind: '', error: '', logTail: [], download: null,
      };
      this.appPort = null;
      const romPort = await this.#enterDownload(job);
      return {
        ok: Boolean(romPort),
        stage: job.stage,
        failureKind: job.failureKind,
        error: job.error,
        romPort: romPort || '',
        transcript: job.logTail,
        download: job.download,
      };
    } finally {
      releaseLock();
    }
  }

  /** 启动并等待结束（给 agent 工具用）。 */
  async runAndWait(bin, { baud, signal, romPort, verifyRead } = {}) {
    const started = await this.start(bin, { baud, romPort, verifyRead });
    if (!started.ok) return { ok: false, stage: 'error', error: started.error };
    const job = this.job;
    const onAbort = () => this.abort('调用方取消');
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await job.finished;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return this.view();
  }

  abort(reason = 'cancelled') {
    const job = this.job;
    if (!job?.running) return false;
    job.error = job.error ?? reason;
    this.#kill(job);
    return true;
  }

  #kill(job) {
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    const child = job.child;
    if (!child) return;
    // detached 的子进程要按进程组杀，否则 powershell 死了 BLFlashCommand 还在写
    try {
      child.kill();
    } catch {
      /* 已经退出 */
    }
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      /* 尽力而为 */
    }
  }

  /** 往 job.logTail 追加一行（与 flash.ps1 输出共用同一个尾巴；render 只取最后几行）。 */
  #pushLog(job, line) {
    const text = String(line ?? '').trim();
    if (!text) return;
    job.logTail.push(text);
    if (job.logTail.length > LOG_TAIL_LINES) job.logTail.shift();
  }

  /**
   * 让板子进 ROM 下载模式，返回 ROM 口；失败返回 ''（job.failureKind / error / stage 已写好）。
   *
   * 2026-12-04 真机：原来把这件事交给 `flash.ps1 -AppPort` —— 它发完 reboot uart 只等
   * "新出现的 COM 名"，一次没生效就空等 25 s 报 "No new port appeared"，而板子其实还停在
   * 应用口回 adminid。现在插件自己 probe（确认 shell 活着）→ reboot（最多 3 次）→
   * 按 USB 描述符认 ROM 口（download-mode.mjs，两端共用）。
   */
  async #enterDownload(job) {
    if (job.romPort) {
      /* 板子已经停在下载模式（或上一次尝试已经进来了）：只需让开串口，
       * 否则 BLFlashCommand 打开即 Access denied。 */
      try {
        await this.panel?.suspendForFlash?.();
      } catch {
        /* 让口失败就交给后面的工具报错 */
      }
      job.stage = 'wait-rom';
      return job.romPort;
    }
    /* 让口之前先退电脑模式 + 关自动深睡：电脑模式下 CDC RX 会被二进制帧吃掉、
     * 屏灭后 PDS15 会把 USB 整个带走（2026-12-03 台架就是被这条卡住的）。 */
    try {
      await this.panel?.readyForFlash?.();
    } catch {
      /* 拿不到回执也照旧让口，probe 会给出真实结论 */
    }
    /* 必须每次都 suspend：start() 可能已经把 appPort 缓存成 COM8，
     * 若因为 this.appPort 存在就跳过，插件会一直占着串口，探测/烧录都会 Access denied。 */
    let suspended = '';
    try {
      suspended = (await this.panel?.suspendForFlash?.()) || '';
    } catch {
      suspended = '';
    }
    const appPort = suspended || this.appPort || job.appPort || '';
    this.appPort = appPort;
    job.appPort = appPort;
    await sleep(150);
    if (!appPort) {
      job.failureKind = 'no-app-port';
      job.stage = 'reboot';
      job.error = '没有找到应用串口：请确认手表插着（或板子已在下载模式时显式传 romPort）';
      this.#pushLog(job, 'enter-download: 没有应用口');
      return '';
    }
    job.stage = 'reboot';
    const entered = await this.enterDownloadFn({
      appPort,
      platform: this.platform,
      listPortsFn: this.listPortsFn,
      /* 传 undefined 才会用 download-mode 的默认实现（传 null 会被当成"没有实现"）。 */
      probeShellFn: this.probeShellFn ?? undefined,
      sendRebootFn: this.sendRebootFn,
      logger: this.logger,
      onStage: (next) => {
        if (next) job.stage = next;
      },
    }).catch((error) => ({
      ok: false, romPort: '', failureKind: 'unknown', error: `进下载模式异常：${error?.message ?? error}`, transcript: [],
    }));
    job.download = {
      ok: entered.ok === true,
      romPort: entered.romPort || '',
      reason: entered.reason || '',
      attempts: entered.attempts ?? 0,
      failureKind: entered.failureKind || '',
    };
    for (const line of Array.isArray(entered.transcript) ? entered.transcript : []) this.#pushLog(job, line);
    if (entered.ok && entered.romPort) {
      job.romPort = entered.romPort;
      return entered.romPort;
    }
    job.failureKind = entered.failureKind || 'no-rom-port';
    job.stage = job.failureKind === 'no-shell-reply' ? 'reboot' : 'wait-rom';
    job.error = entered.error || '没能进入 ROM 下载模式';
    this.logger.warn(`进下载模式失败（${job.failureKind}）：${job.error}`);
    return '';
  }

  /** 烧一次（不重试）；返回是否成功，成败都写进 job。 */
  async #attempt(job, attempt) {
    ensureDataDir();
    const logFile = path.join(DATA_DIR, `flash-${job.id}-${attempt}.log`);
    fs.writeFileSync(logFile, '');
    job.logFile = logFile;

    const args = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      job.script || this.scriptPath,
      '-Bin',
      job.stagedBin || job.bin,
      '-Baud',
      String(job.baud),
    ];
    /* 2026-12-03：-VerifyRead = 解析工具打印的设备侧 SHA（不回读，原因见 start()）。 */
    if (job.verifyRead) args.push('-VerifyRead');
    const romPort = await this.#enterDownload(job);
    if (!romPort) {
      /* 进下载模式失败：已经在 #enterDownload 里写好 failureKind/error/stage，
       * 一个字节都没写，别让 flash.ps1 的 "No new port appeared" 覆盖真因。 */
      return false;
    }
    args.push('-Port', romPort);
    const powershell = powershellPath(this.platform, process.env);
    this.logger.info(
      `烧录开始（第 ${attempt} 次）：${path.basename(job.bin)} sha=${job.sha8} romPort=${romPort}`
      + (job.appPort ? `（应用口 ${job.appPort}）` : ''),
    );

    /* 为什么包一层 .cmd：Windows 上 detached 子进程拿不到父进程的 stdio，
     * 直接 spawn powershell + 文件句柄会一个字都写不出来（已实测）。
     * 让 .cmd 自己重定向到文件，才能同时做到「脱离宿主」和「留下日志」。 */
    /* Windows 上 detached + 重定向实测有两个坑（都踩过）：
     *   · detached 子进程拿不到父进程 stdio → 输出全丢；
     *   · .cmd 包装 + detached 在这个环境里连脚本都不执行。
     * 所以这里用**已验证可用**的方式：spawn powershell，stdout/stderr 直接给文件句柄。
     * 代价是宿主被杀时烧录会被打断 —— 那就靠 recover(--rom COMx) 恢复（见 research/63）。
     */
    const fd = fs.openSync(logFile, 'a');
    let child;
    let spawnError = null;
    try {
      child = this.spawnFn(powershell, args, {
        cwd: path.dirname(job.script || this.scriptPath),
        windowsHide: true,
        stdio: ['ignore', fd, fd],
        logFile, // 测试/诊断用：假子进程按这个契约写文件
      });
    } catch (error) {
      fs.closeSync(fd);
      job.error = `无法启动烧录进程：${error.message}`;
      return false;
    } finally {
      fs.closeSync(fd);
    }
    /* spawn 失败（最常见 ENOENT：宿主 PATH 没带 System32）是异步 'error' 事件；
     * 不接这个监听会变成进程级 uncaught exception，直接把 DSH 宿主带崩。 */
    child.on?.('error', (error) => {
      spawnError = error;
      job.error = `无法启动烧录进程：${error.message}`;
    });
    job.child = child;
    child.unref?.();

    const state = { offset: 0 };
    const deadline = Date.now() + jobBudgetMs(job);
    let gone = 0;
    while (true) {
      await sleep(300);
      if (spawnError) {
        this.#cleanupJobFiles(job);
        return false;
      }
      let text = '';
      try {
        text = readLogText(logFile);
      } catch {
        /* 还没落盘 */
      }
      for (const line of drainLines(text, state)) {
        job.logTail.push(line);
        if (job.logTail.length > LOG_TAIL_LINES) job.logTail.shift();
        const error = errorOfLine(line);
        if (error) job.error = error;
        job.stage = stageOfLine(line, job.stage);
        if (/FLASH OK/i.test(line)) {
          job.ok = true;
          job.stage = 'done';
          this.#cleanupJobFiles(job);
          return true;
        }
      }
      if (job.error) {
        this.#cleanupJobFiles(job);
        return false;
      }
      if (Date.now() > deadline) {
        job.error = `烧录超时（>${jobBudgetMs(job) / 1000}s）`;
        this.#kill(job);
        return false;
      }
      // 子进程退出后日志可能还在落盘：等 EXITCODE 标记出现再判
      if (/EXITCODE=/i.test(text)) {
        this.#cleanupJobFiles(job);
        if (!job.error) job.error = '烧录进程退出但未见 FLASH OK';
        return false;
      }
      if (!pidAlive(child.pid)) {
        if (++gone > 6) {
          job.error = job.error ?? '烧录进程消失（可能被打断）';
          return false;
        }
      }
    }
  }

  /** 删掉本次任务的 .cmd 包装脚本（保留 .log 供追溯）。 */
  #cleanupJobFiles(job) {
    for (const suffix of ['.cmd']) {
      try {
        fs.unlinkSync(path.join(DATA_DIR, `flash-${job.id}-${job.attempts}${suffix}`));
      } catch {
        /* 已经没有 */
      }
    }
  }

  async #run(job) {
    try {
      job.attempts = 0;
      let ok = await this.#attempt(job, ++job.attempts);
      if (!ok && job.retry && !/取消/.test(job.error ?? '')) {
        /* 失败一次自动重试：此时板子多半已在 ROM 模式（或刚才只是握手/等口抖了一下），
         * 重试直接按已找到的 romPort 直烧；还没进下载模式就重新走一遍 probe→reboot。 */
        this.logger.warn(`烧录失败（${job.error}），2 s 后自动重试一次`);
        job.error = null;
        job.failureKind = '';
        job.stage = job.romPort ? 'wait-rom' : 'reboot';
        if (!job.romPort) this.appPort = null;
        await sleep(2000);
        ok = await this.#attempt(job, ++job.attempts);
      }
      if (!ok) {
        job.ok = false;
        /* 别再把失败阶段统一改成 error：阶段（wait-rom / flash / verify）本身就是线索。
         * 真因按原始输出归因，见 classifyFlashFailure 的注释（2026-12-01 PermissionError）。
         * 进下载模式那一步已经归因过（no-shell-reply / no-rom-port）就不要被脚本的
         * "No new port appeared" 概括掉 —— 那是它看不到我们自己发的 reboot。 */
        const failure = job.failureKind
          ? { kind: job.failureKind, stage: job.stage, message: job.error ?? '' }
          : classifyFlashFailure({
            lines: job.logTail,
            error: job.error ?? '',
            stage: job.stage,
          });
        job.failureKind = failure.kind;
        job.stage = failure.stage;
        job.error = failure.message;
        this.logger.warn(`烧录失败（${failure.kind} @${failure.stage}）：${failure.message}`);
        this.panel.resumeAfterFlash();
      } else {
        job.ok = true;
        job.stage = 'done';
        job.needsPowerCycle = true;
        /* 烧后校验（2026-12-03）：-VerifyRead 让 flash.ps1 解析工具打印的主机/设备 SHA，
         * 不一致时脚本 exit 2 → 走失败分支。这里能到就是通过。 */
        job.verify = job.verifyRead === true;
        this.logger.info(`烧录成功：${path.basename(job.bin)} sha=${job.sha8}（等待手动拨动开关重启 SW2 ON→OFF→ON）`);
      }
    } catch (error) {
      job.ok = false;
      job.stage = 'error';
      job.error = error instanceof Error ? error.message : String(error);
      this.logger.warn(`烧录异常：${job.error}`);
      this.panel.resumeAfterFlash();
    } finally {
      job.running = false;
      job.seconds = Math.round((Date.now() - job.startedAt) / 100) / 10;
      job.child = null;
      this.appPort = null;
      releaseLock();
      job.settle?.();
    }
  }
}
