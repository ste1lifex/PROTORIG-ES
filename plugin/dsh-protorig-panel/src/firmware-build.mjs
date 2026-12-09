/*
 * firmware-build.mjs —— 从插件里直接编固件，再交给烧录链（2026-12-04 · 0.4.25 · P1-1）
 *
 * 为什么放进插件：真机迭代的实际动作是"改一行 → build.ps1 → 烧 → 拨 SW2 → 看表"。
 * 以前这三步分散在终端和 agent 工具之间，最常踩的两个坑：
 *   1) 构建报 `Cannot create temporary file in %TEMP%: Permission denied`
 *      （宿主/沙箱给进程的 TEMP 是不可写的）—— 所以构建时把 **TEMP/TMP 指到插件数据目录**；
 *   2) 编完忘了烧、或烧了上一次的 bin —— 所以这里直接把 `build/build_out/*.bin` 交回给
 *      `FirmwareService.installLocalBin`，一次调用完成 build + flash，并回报 size/sha256。
 *
 * 只调仓库自己的脚本（Windows `firmware/lvgl_test/build.ps1`，macOS `build-mac.sh`），
 * 不重新实现编译；也不改仓库里的 `firmware-manifest.json`（本地构建走"清单外 + board"通道）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { osKind } from './platform.mjs';
import { powershellPath } from './flash.mjs';

/** 编译产物（flash_prog_cfg.ini 固定指向它）。 */
export const BUILD_APP_BIN = 'protorig_m2_bl616.bin';
const LOG_TAIL_LINES = 16;
const DEFAULT_TIMEOUT_MS = 600000;

/**
 * 从固件源码读出版本号（fw_version.h 是唯一来源，见该文件头注释）。
 * 本地构建没有清单条目，只能靠它回答"烧完的表应该报什么 fw="。
 */
export function readFwVersion({ firmwareDir = '' } = {}) {
  const file = path.join(String(firmwareDir || ''), 'fw_version.h');
  try {
    const text = fs.readFileSync(file, 'utf8');
    const match = /PROTORIG_FW_VERSION_STR\s+"([^"]+)"/.exec(text);
    return match ? String(match[1]).trim() : '';
  } catch {
    return '';
  }
}

const sha256Of = (file) => new Promise((resolve, reject) => {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(file);
  stream.on('error', reject);
  stream.on('data', (chunk) => hash.update(chunk));
  stream.on('end', () => resolve(hash.digest('hex')));
});

/** 构建脚本与产物路径（纯函数，单测可直接断言）。 */
export function buildPlan({ platform = process.platform, firmwareDir = '' } = {}) {
  const kind = osKind(platform);
  const dir = String(firmwareDir || '');
  const base = {
    platform: kind, firmwareDir: dir,
    bin: path.join(dir, 'build', 'build_out', BUILD_APP_BIN),
    cfg: path.join(dir, 'build', 'flash_prog_cfg.ini'),
    script: '', args: [], error: '', env: {},
  };
  if (kind === 'windows') {
    return { ...base, script: path.join(dir, 'build.ps1') };
  }
  if (kind === 'macos') {
    return { ...base, script: path.join(dir, 'build-mac.sh') };
  }
  return { ...base, error: `固件构建只在 Windows / macOS 上可用（当前 ${kind}）` };
}

/**
 * 构建命令（powershell / bash）。TEMP/TMP 是这次踩坑的根因，必须显式覆盖。
 * @returns {{command:string, args:string[], env:Object, cwd:string, shell:boolean}}
 */
export function buildCommand({
  plan, tempDir = '', platform = process.platform, env = process.env, powershell,
} = {}) {
  const script = plan?.script ?? '';
  const cwd = plan?.firmwareDir || '.';
  const extraEnv = { ...(plan?.env ?? {}) };
  if (tempDir) {
    extraEnv.TEMP = tempDir;
    extraEnv.TMP = tempDir;
  }
  const mergedEnv = { ...env, ...extraEnv };
  if (osKind(platform) === 'windows') {
    return {
      command: powershell || powershellPath(platform, env),
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
      env: mergedEnv,
      cwd,
      shell: false,
    };
  }
  return { command: 'bash', args: [script], env: mergedEnv, cwd, shell: false };
}

/**
 * 编译固件。成功返回 `{ok, bin, size, sha256, seconds, logTail}`；
 * 失败返回 `{ok:false, error, logTail}`（logTail 是最后几行原始输出，别再编原因）。
 */
export async function buildFirmware({
  firmwareDir = '',
  platform = process.platform,
  tempDir = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawnFn = spawn,
  logger = null,
  env = process.env,
  sha256Fn = sha256Of,
} = {}) {
  const plan = buildPlan({ platform, firmwareDir });
  const result = {
    ok: false, bin: plan.bin, size: 0, sha256: '', seconds: 0, logTail: '', error: '', command: '',
  };
  if (plan.error) return { ...result, error: plan.error };
  if (!plan.firmwareDir || !fs.existsSync(plan.firmwareDir)) {
    return { ...result, error: `固件工程目录不存在：${plan.firmwareDir || '(空)'}（用 PROTORIG_FIRMWARE_DIR 或配置 flash.firmwareDir 指定）` };
  }
  if (!fs.existsSync(plan.script)) {
    return { ...result, error: `构建脚本不存在：${plan.script}（V1.6 固件工程才有 build.ps1 / build-mac.sh）` };
  }
  if (tempDir) {
    try {
      fs.mkdirSync(tempDir, { recursive: true });
    } catch {
      /* 建不了就让脚本自己用默认 TEMP */
    }
  }
  const spec = buildCommand({ plan, tempDir, platform, env });
  result.command = [spec.command, ...spec.args].join(' ');
  const started = Date.now();
  const lines = [];
  const push = (line) => {
    const text = String(line ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
    if (!text) return;
    lines.push(text);
    if (lines.length > LOG_TAIL_LINES * 4) lines.shift();
  };
  logger?.info?.(`固件编译开始：${plan.script}${tempDir ? `（TEMP=${tempDir}）` : ''}`);

  let child;
  try {
    child = spawnFn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return { ...result, error: `无法启动构建：${error?.message ?? error}`, seconds: Math.round((Date.now() - started) / 100) / 10 };
  }
  let spawnError = null;
  child.on?.('error', (error) => {
    spawnError = error;
  });
  const tailOf = () => lines.slice(-LOG_TAIL_LINES).join('\n');
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已经退出 */ }
      resolve('timeout');
    }, Math.max(1000, timeoutMs));
    timer.unref?.();
    const onChunk = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) push(line);
    };
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.on?.('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(Number.isInteger(exitCode) ? exitCode : 1);
    });
    child.on?.('error', () => {
      clearTimeout(timer);
      resolve(-1);
    });
  });
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  if (spawnError) {
    return { ...result, seconds, logTail: tailOf(), error: `无法启动构建：${spawnError.message}` };
  }
  if (code === 'timeout') {
    return { ...result, seconds, logTail: tailOf(), error: `固件编译超时（>${Math.round(timeoutMs / 1000)}s）` };
  }
  /* build.ps1 的退出码不可靠（它内部有 make，失败时也会 0）；产物时间戳才是判据。 */
  if (code !== 0) {
    return {
      ...result,
      seconds,
      logTail: tailOf(),
      error: `固件编译失败（exit=${code}）：真实原因见 logTail 最后几行`,
    };
  }
  if (!fs.existsSync(plan.bin)) {
    return { ...result, seconds, logTail: tailOf(), error: `编译结束但产物不存在：${plan.bin}` };
  }
  const stat = fs.statSync(plan.bin);
  const sha256 = String(await sha256Fn(plan.bin)).toLowerCase();
  logger?.info?.(`固件编译完成：${path.basename(plan.bin)} ${stat.size} B sha=${sha256.slice(0, 8)}（${seconds}s）`);
  return {
    ok: true,
    bin: plan.bin,
    size: stat.size,
    sha256,
    seconds,
    logTail: tailOf(),
    error: '',
    command: result.command,
  };
}
