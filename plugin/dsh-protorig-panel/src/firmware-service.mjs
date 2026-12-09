/*
 * firmware-service.mjs —— 选型烧录的编排层（2026-12-03 · W2）
 *
 * 把"读板型 → 选清单固件 → 校验 sha256 → 烧前备份 → 烧 → 回读校验 → 必要时回滚"
 * 串成一条链。平台差异留在两个后端里（flash.mjs → flash.ps1；flash-mac.mjs →
 * BLFlashCommand-macos），这一层两份平台共用，保证"两端同构"不是两套逻辑各写一遍。
 *
 * 关键取舍：
 *   · 板型门禁在**烧之前**做（checkFlash）：跨板型直接拒绝，不进 ROM 模式 ——
 *     进下载模式本身要重启一次，拒绝得越早，用户损失越小。
 *   · 备份在 ROM 会话内做（后端负责），失败就中止：没有退路不覆盖。
 *   · 回滚只在"确实写过、且写后校验失败"时自动做。no-rom-port 这类失败一个字节
 *     都没写，回滚无意义还会把板子再折腾一次；要手动回滚走 rollback()。
 *
 * 2026-12-04（0.4.25）新增：
 *   · 清单来源可覆盖（PROTORIG_MANIFEST / config.flash.manifestPath）：公开包默认只带
 *     1.6 线固件，V1.7 工作区用开发清单才能看到 v17，不再手抄 node_modules；
 *   · 本地 bin 的烧前备份降级为 auto：清单里没有这块板的镜像时"警告 + 跳过"，
 *     而不是让默认值把整次烧录挡死（显式 backup:true 仍然严格）；
 *   · build + flash 一次完成（P1-1）；
 *   · wait-boot：用户拨 SW2 后轮询应用口，把 fw/build 与烧入项比对（P1-2）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, REPO_ROOT } from './flash.mjs';
import {
  BACKUP_APP_FILE, BACKUP_META_FILE, backupDirName, checkFlash, describeItem,
  deviceBoard, itemsForBoard, loadManifest, normalizeBoard, resolveManifestSource,
  selectItem, sha256File, verifyItem,
} from './firmware.mjs';
import { buildFirmware, readFwVersion } from './firmware-build.mjs';
import { readAppIdentity } from './download-mode.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
/** 插件包根（src/ 的上一级）：firmware-manifest.json 与 firmware/*.bin 都在这里。 */
export const PACKAGE_DIR = path.resolve(here, '..');

/** 备份根目录（flash.mjs 的 DATA_DIR 下面；跟着 profile 走，不进仓库）。 */
export const BACKUP_ROOT = path.join(DATA_DIR, 'firmware-backup');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class FirmwareService {
  constructor({
    panel, flash, logger, pluginDir = PACKAGE_DIR, backupRoot = BACKUP_ROOT, now = () => new Date(),
    /** 规范化后的配置（只用 flash.manifestPath / flash.firmwareDir）。 */
    config = null,
    env = process.env,
    /** 固件工程目录；空 = 环境变量 → 仓库默认位置。 */
    firmwareDir = '',
    /** 构建函数（单测注入替身，不真的跑 make）。 */
    buildFn = buildFirmware,
    /** wait-boot 的直连探测（面板没连上时兜底）；单测可注入。 */
    listPortsFn = null,
    probeShellFn = null,
  } = {}) {
    this.panel = panel;
    this.flash = flash;
    this.logger = logger;
    this.pluginDir = pluginDir;
    this.backupRoot = backupRoot;
    this.now = now;
    this.config = config;
    this.env = env;
    this.firmwareDir = firmwareDir;
    this.buildFn = buildFn;
    this.listPortsFn = listPortsFn;
    this.probeShellFn = probeShellFn;
    /** 最近一次安装（含 job.finished 链）与最近一次备份，给 rollback / UI 用。 */
    this.lastJob = null;
    this.lastBackup = null;
    /** 最近一次"烧进去的是什么"（wait-boot 拿它比对 fw/build）。 */
    this.lastFlash = null;
    this.lastBuild = null;
    this.overrideLogged = false;
  }

  get supported() {
    return this.flash?.supported === true;
  }

  /** 清单来源（env > config > 包内默认；每次现读，换清单不用重启）。 */
  manifestSource() {
    return resolveManifestSource({
      pluginDir: this.pluginDir,
      env: this.env,
      configPath: this.config?.flash?.manifestPath ?? '',
    });
  }

  /** 读清单（每次现读：换 bin/换清单都不用重启插件）。 */
  manifest() {
    const source = this.manifestSource();
    const loaded = loadManifest({ manifestPath: source.path });
    if (source.override && !this.overrideLogged) {
      this.overrideLogged = true;
      this.logger?.info?.(`开发期清单覆盖（${source.source}）：${source.path}`);
    }
    return { ...loaded, source: source.source, override: source.override };
  }

  /** 固件工程目录（build 动作用）：显式参数 > 环境变量 > 仓库默认。 */
  firmwareDirPath() {
    const configured = String(this.firmwareDir || this.config?.flash?.firmwareDir || '').trim();
    if (configured) return path.isAbsolute(configured) ? configured : path.resolve(REPO_ROOT, configured);
    const fromEnv = String(this.env?.PROTORIG_FIRMWARE_DIR ?? '').trim();
    if (fromEnv) return fromEnv;
    return path.join(REPO_ROOT, 'firmware', 'lvgl_test');
  }

  /** 构建临时目录：**不能**用宿主的 TEMP**（2026-12-04：Permission denied 就是这么来的）。 */
  buildTempDir() {
    return path.join(DATA_DIR, 'build-temp');
  }

  /** 当前设备 + 推断板型（不碰硬件，读面板已探明的身份）。 */
  deviceInfo() {
    const state = this.panel?.stateForApi?.() ?? {};
    const device = deviceBoard({
      board: state.firmwareBoard,
      imu: state.firmwareImu,
      fw: state.firmwareVersion,
    });
    return {
      connected: state.connected === true,
      port: state.port || '',
      adminId: state.device?.id || '',
      firmwareVersion: state.firmwareVersion || '',
      firmwareBuild: state.firmwareBuild || '',
      ...device,
    };
  }

  /** 列清单 + 当前板型 + 建议（设置页/agent 工具共用）。 */
  async list() {
    const manifest = this.manifest();
    const device = this.deviceInfo();
    const available = manifest.ok ? itemsForBoard(manifest.items, device.board) : [];
    const others = manifest.ok
      ? manifest.items.filter((item) => item.board !== device.board).map((item) => item.board)
      : [];
    let error = '';
    let suggestion = '';
    if (!manifest.ok) {
      error = manifest.error;
      suggestion = manifest.override
        ? 'PROTORIG_MANIFEST / flash.manifestPath 指的那份清单读不了：检查路径与 JSON'
        : 'firmware-manifest.json 跟插件一起发；缺了就没法按清单烧';
    } else if (!device.connected) {
      error = '手表未连接';
      suggestion = '插上手表并等插件连上（USB 应用口），再选固件';
    } else if (device.mismatch) {
      error = '固件自报板型和板上 U5 对不上';
      suggestion = '先确认这块板是 V1.6 还是 V1.7；跨板固件不烧';
    } else if (!device.board) {
      error = device.note || '无法判定板型';
      suggestion = '这块表的固件早于 2026-12-03，没有 board 字段；先烧对应板型的最新固件（或按 adminid 的 fw= 判断）';
    } else if (!available.length) {
      error = `清单里没有 ${device.label} 的固件`;
      suggestion = others.length
        ? `清单里有 ${[...new Set(others)].join('/')} 的固件，但板型不同；不要混烧`
        : '清单是空的';
    }
    return {
      ok: !error,
      supported: this.supported,
      device,
      manifest: {
        ok: manifest.ok,
        path: manifest.path,
        error: manifest.error,
        source: manifest.source,
        override: manifest.override,
      },
      items: manifest.items.map((item) => ({ ...item, display: describeItem(item) })),
      available: available.map((item) => ({ ...item, display: describeItem(item) })),
      recommended: available[0] ?? null,
      error,
      suggestion,
    };
  }

  /** 只做门禁 + 校验，不烧（设置页"预检"用）。 */
  plan({ version = '' } = {}) {
    const manifest = this.manifest();
    if (!manifest.ok) return { ok: false, error: manifest.error, suggestion: '', manifest: this.#manifestView(manifest) };
    const device = this.deviceInfo();
    const selected = selectItem({ items: manifest.items, board: device.board, version });
    if (!selected.ok) {
      return {
        ok: false, device, error: selected.error, suggestion: selected.suggestion, manifest: this.#manifestView(manifest),
      };
    }
    const gate = checkFlash({ device, item: selected.item });
    if (!gate.ok) {
      return {
        ok: false, device, item: selected.item, error: gate.error, suggestion: gate.suggestion, manifest: this.#manifestView(manifest),
      };
    }
    /* bin 相对**清单文件所在目录**解析：开发清单可以直接指向工作区里的 bin（P0-2）。 */
    const verified = verifyItem({ item: selected.item, baseDir: manifest.baseDir });
    if (!verified.ok) {
      return {
        ok: false,
        device,
        item: selected.item,
        error: verified.error,
        suggestion: '清单里的 bin 和 sha256 对不上：别烧，先重装插件/重下固件',
        manifest: this.#manifestView(manifest),
      };
    }
    return {
      ok: true,
      device, item: selected.item, itemPath: verified.path, size: verified.size, sha256: verified.sha256,
      error: '', suggestion: '', manifest: this.#manifestView(manifest),
    };
  }

  #manifestView(manifest) {
    return {
      ok: manifest.ok === true,
      path: manifest.path,
      error: manifest.error ?? '',
      source: manifest.source ?? 'default',
      override: manifest.override === true,
    };
  }

  /**
   * 装。
   * @param {{version?:string, baud?:number, backup?:boolean, wait?:boolean, signal?:AbortSignal}} opts
   * @returns {Promise<object>} wait=false 时立刻返回 {ok, phase:'started', jobId}
   */
  async install({ version = '', baud, backup = true, wait = true, signal } = {}) {
    const plan = this.plan({ version });
    if (!plan.ok) {
      this.logger?.warn?.(`拒绝烧录：${plan.error}`);
      return { ...plan, ok: false, phase: 'refused' };
    }
    /* 清单内安装：清单里必然有这块板的镜像，备份按严格走（backup=false 才跳过）。 */
    return this.#run({ plan, baud, backupMode: backup === false ? 'skip' : 'strict', wait, signal });
  }

  /**
   * 烧本地构建的 bin（专家模式）。清单外 bin 的规则（2026-12-03）：
   *   · 先按 sha256 在清单里找 —— 找到就按那条的板型走，跟 install 完全一样；
   *   · 找不到就必须显式给 board=v16|v17，插件再跟设备自报的板型核对；
   *     两端都没有依据时**拒绝**（"我猜它是 1.7" 正是混烧的来源）。
   * 烧前备份（2026-12-04）：默认 `backup='auto'` —— 清单里没有这块板的镜像时
   * **警告 + 跳过**，不让默认值把整次烧录挡死（v16-only 清单 + v17 板就是这种情况）；
   * 显式 `backup:true` 仍然严格（没有镜像就拒绝）。
   */
  async installLocalBin({ bin = '', board = '', baud, backup, wait = true, signal } = {}) {
    const raw = String(bin ?? '').trim();
    if (!raw) return { ok: false, phase: 'refused', error: '没有给 bin 路径', suggestion: '传 action=install 按清单装，或给 bin + board' };
    const file = path.isAbsolute(raw) ? raw : path.resolve(this.pluginDir, raw);
    if (!fs.existsSync(file)) return { ok: false, phase: 'refused', error: `bin 不存在：${file}`, suggestion: '' };
    const digest = sha256File(file);
    const size = fs.statSync(file).size;
    const manifest = this.manifest();
    const known = manifest.ok ? manifest.items.find((item) => item.sha256 === digest) : null;
    const wanted = board ? normalizeBoard(board) : '';
    if (board && !wanted) return { ok: false, phase: 'refused', error: `board 只能是 v16 / v17（收到 ${board}）`, suggestion: '' };
    if (known && wanted && known.board !== wanted) {
      return { ok: false, phase: 'refused', error: `这个 bin 是清单里的 ${known.board}，与 board=${wanted} 不一致`, suggestion: '' };
    }
    const device = this.deviceInfo();
    const target = known?.board || wanted;
    if (!target) {
      return {
        ok: false,
        phase: 'refused',
        device,
        error: '清单里没有这个 bin 的 sha256，也没给 board',
        suggestion: '本地构建必须显式传 board=v16|v17（插件会拿它核对设备板型），否则可能混烧',
      };
    }
    const gate = checkFlash({ device, item: { board: target, version: 'local' } });
    if (!gate.ok) return { ok: false, phase: 'refused', device, error: gate.error, suggestion: gate.suggestion };
    const plan = {
      ok: true,
      device,
      item: { board: target, version: 'local', file, sha256: digest, size },
      itemPath: file,
      size,
      sha256: digest,
      error: '',
      suggestion: '',
      expectedVersion: known?.version || '',
      expectedBuild: known?.built || '',
    };
    const mode = backup === true ? 'strict' : backup === false ? 'skip' : 'auto';
    this.logger?.info?.(
      `烧本地 bin：${path.basename(file)} board=${target}${known ? '（清单内）' : '（清单外）'} backup=${mode}`,
    );
    return this.#run({ plan, baud, backupMode: mode, wait, signal });
  }

  /**
   * 编译 + 烧（P1-1）：跑固件工程的构建脚本，把 `build/build_out/protorig_m2_bl616.bin`
   * 按"清单外本地构建"烧进去；板型从设备推断（也可显式给）。
   * 不改仓库 manifest：本地构建本来就不该进清单。
   */
  async buildAndFlash({
    board = '', baud, backup, wait = true, signal, timeoutMs,
  } = {}) {
    if (!this.supported) {
      return { ok: false, phase: 'refused', stage: 'build', error: '当前平台没有烧录后端（只有 Windows / macOS 有）' };
    }
    const device = this.deviceInfo();
    const target = normalizeBoard(board) || normalizeBoard(device.board);
    if (!target) {
      return {
        ok: false,
        phase: 'refused',
        stage: 'build',
        device,
        error: device.note || '无法判定板型，拒绝编译烧录',
        suggestion: '先让手表连上（adminid 报 board=v16/v17），或用 board 显式指定',
      };
    }
    const firmwareDir = this.firmwareDirPath();
    const built = await this.buildFn({
      firmwareDir,
      tempDir: this.buildTempDir(),
      logger: this.logger,
      timeoutMs,
    }).catch((error) => ({ ok: false, error: `构建异常：${error?.message ?? error}`, logTail: '' }));
    if (!built.ok) {
      return {
        ok: false,
        phase: 'build-failed',
        stage: 'build',
        bin: built.bin || '',
        error: built.error || '固件编译失败',
        logTail: String(built.logTail || ''),
        buildLogTail: String(built.logTail || ''),
        seconds: Number.isFinite(built.seconds) ? built.seconds : 0,
        suggestion: '看 buildLogTail；构建脚本要能在本机直接跑（SDK/工具链见 firmware/README.md）',
      };
    }
    this.lastBuild = built;
    const flashed = await this.installLocalBin({
      bin: built.bin, board: target, baud, backup, wait, signal,
    });
    /* 本地构建没有清单条目，用 fw_version.h 的版本号做 wait-boot 的期望值。 */
    const expectedVersion = flashed?.item?.version && flashed.item.version !== 'local'
      ? flashed.item.version
      : readFwVersion({ firmwareDir });
    return {
      ...flashed,
      build: {
        bin: built.bin,
        size: built.size,
        sha256: built.sha256,
        seconds: built.seconds,
      },
      expectedVersion: expectedVersion || '',
      buildLogTail: String(built.logTail || ''),
    };
  }

  /** install / installLocalBin 共用：备份已知良好镜像 → 启动后端 → 等结束 → 收尾/回滚。 */
  async #run({ plan, baud, backupMode = 'strict', wait, signal }) {
    let made = { ok: true, dir: '', backup: null, skipped: '', warning: '' };
    if (backupMode !== 'skip') {
      made = this.#makeBackup(plan);
      if (!made.ok) {
        if (backupMode === 'auto') {
          /* 清单里没有这块板的镜像（典型：v16-only 清单 + v17 板烧本地 bin）。
           * 默认值不该把烧录挡死：跳过 + 明确警告，让调用方知道"这次没有回滚退路"。 */
          const reason = made.error;
          made = {
            ok: true,
            dir: '',
            backup: null,
            skipped: reason,
            warning: `已跳过烧前备份：${reason}（要严格备份请传 backup:true）`,
          };
          this.logger?.warn?.(made.warning);
        } else {
          return { ...plan, ok: false, phase: 'refused', error: made.error, suggestion: made.suggestion };
        }
      }
    }
    const started = await this.flash.start(plan.itemPath, { baud, verifyRead: true });
    if (!started.ok) {
      return { ...plan, ok: false, phase: 'error', error: started.error || '烧录没能启动' };
    }
    const job = this.flash.job;
    const expected = this.#expectedFlash(plan);
    this.lastFlash = expected;
    const done = job.finished.then(() => this.#settle(job, {
      plan, backup: made.backup, warning: made.warning, skipped: made.skipped, expected,
    }));
    this.lastJob = { jobId: job.id, plan, backupDir: made.dir, done };
    if (!wait) {
      return {
        ok: true, phase: 'started', jobId: job.id, plan, backup: made.backup, warning: made.warning,
      };
    }
    return done;
  }

  /** 这次烧进去的应该是什么（wait-boot 比对用）。 */
  #expectedFlash(plan) {
    const item = plan.item || {};
    const version = item.version && item.version !== 'local'
      ? item.version
      : (plan.expectedVersion || readFwVersion({ firmwareDir: this.firmwareDirPath() }));
    return {
      board: item.board || '',
      version: version || '',
      build: item.built || plan.expectedBuild || '',
      sha256: item.sha256 || '',
      local: item.version === 'local',
    };
  }

  /**
   * 等用户拨 SW2 后回连，核对 fw/build（P1-2）。
   *
   * 烧完板子停在 ROM 下载模式，**只有人工拨 SW2 才能重启**；重启后插件按 flashHold
   * 等原应用口回来并重新握手（adminid 里就有 fw=/build=）。这里只是轮询这个状态，
   * 面板没连上时再用直连探测兜底（关掉 USB 通道也能核对）。
   */
  async waitBoot({ timeoutMs = 120000, pollMs = 1000, expected = null, useProbe = true } = {}) {
    const want = expected || this.lastFlash || null;
    const expectedFw = String(want?.version || '');
    const expectedBuild = String(want?.build || '');
    const started = Date.now();
    const verdict = (source, info) => {
      const observedFw = String(info.firmwareVersion || info.fw || '');
      const observedBuild = String(info.firmwareBuild || info.build || '');
      const verifiedFields = [];
      if (expectedFw && observedFw && observedFw === expectedFw) verifiedFields.push(`fw=${observedFw}`);
      if (expectedBuild && observedBuild && observedBuild === expectedBuild) verifiedFields.push('build');
      const fwOk = !expectedFw || !observedFw || observedFw === expectedFw;
      const buildOk = !expectedBuild || !observedBuild || observedBuild === expectedBuild;
      return {
        ok: true,
        connected: true,
        source,
        bootVerified: fwOk && buildOk,
        observedFw,
        observedBuild,
        expectedFw,
        expectedBuild,
        verifiedFields,
        adminId: String(info.adminId || info.admin || ''),
        seconds: Math.round((Date.now() - started) / 100) / 10,
        error: '',
        note: !expectedFw && !expectedBuild ? '没有记录本次烧入项，只能确认"表起来了"' : '',
      };
    };
    let probed = false;
    while (Date.now() - started < Math.max(1000, timeoutMs)) {
      const info = this.deviceInfo();
      if (info.connected) return verdict('panel', info);
      if (useProbe && !probed) {
        probed = true;
        const identity = await readAppIdentity({
          listPortsFn: this.listPortsFn ?? undefined,
          probeShellFn: this.probeShellFn ?? undefined,
        }).catch(() => ({ ok: false }));
        if (identity?.ok) return verdict('probe', identity);
      }
      await sleep(Math.max(100, pollMs));
    }
    return {
      ok: false,
      connected: false,
      source: '',
      bootVerified: false,
      observedFw: '',
      observedBuild: '',
      expectedFw,
      expectedBuild,
      verifiedFields: [],
      adminId: '',
      seconds: Math.round((Date.now() - started) / 100) / 10,
      error: `等了 ${Math.round(timeoutMs / 1000)} s 应用口没回来：确认已拨动 SW2（ON→OFF→ON），`
        + '且烧录后没有再进下载模式（ROM 状态在 AON 域，软复位清不掉）',
      note: '',
    };
  }

  /** 只把板子送进 ROM 下载模式（不烧）：给"先停在下载模式，再分几次烧/读"的场景。 */
  async enterDownload({ signal } = {}) {
    if (typeof this.flash?.enterDownloadMode !== 'function') {
      return {
        ok: false, stage: 'error', failureKind: '', romPort: '', error: '当前烧录后端不支持单独进下载模式', transcript: [],
      };
    }
    return this.flash.enterDownloadMode({ signal }).catch((error) => ({
      ok: false, stage: 'error', failureKind: 'unknown', romPort: '', error: String(error?.message ?? error), transcript: [],
    }));
  }

  /**
   * 烧前备份 = 把清单里"这块板 + 正在跑的版本（找不到就同板型最新）"的 bin 复制到备份目录。
   * 为什么不读 flash：ROM 工具一次调用只能做一个操作，先读会让随后的写入握不上手
   * （2026-12-03 实测，见 firmware.mjs 的 BACKUP_APP_FILE 注释）。备份的是"能开机的
   * 已知良好镜像"，回滚效果等价；media 分区本来就不被烧录擦除。
   */
  #makeBackup(plan) {
    const manifest = this.manifest();
    const device = plan.device;
    const items = manifest.ok ? itemsForBoard(manifest.items, device.board) : [];
    const pick = items.find((item) => item.version === device.firmwareVersion) || items[0];
    if (!pick) {
      return {
        ok: false,
        error: '没有可用的已知良好镜像，无法做烧前备份',
        suggestion: '先让清单里有这块板型的 bin；确定要冒险就传 backup:false',
      };
    }
    const verified = verifyItem({ item: pick, baseDir: manifest.baseDir });
    if (!verified.ok) return { ok: false, error: `备份源镜像不可用：${verified.error}`, suggestion: '重装插件/重下固件' };
    const dir = path.join(this.backupRoot, backupDirName({
      at: this.now(), board: device.board, version: device.firmwareVersion,
    }));
    fs.mkdirSync(dir, { recursive: true });
    const app = path.join(dir, BACKUP_APP_FILE);
    fs.copyFileSync(verified.path, app);
    const sha = sha256File(app);
    const meta = {
      schema: 1,
      kind: 'known-good-image',
      at: this.now().toISOString(),
      board: device.board,
      runningVersion: device.firmwareVersion,
      runningBuild: device.firmwareBuild,
      adminId: device.adminId,
      image: { file: BACKUP_APP_FILE, version: pick.version, built: pick.built, sha256: sha, size: verified.size },
      note: '不是 flash dump（ROM 工具单会话限制）；回滚 = 把这份 app 镜像按普通烧录写回 0x10000',
    };
    fs.writeFileSync(path.join(dir, BACKUP_META_FILE), JSON.stringify(meta, null, 2) + '\n');
    this.lastBackup = { dir, app, appSha256: sha };
    this.logger?.info?.(`烧前备份：${pick.version}（已知良好镜像）→ ${dir}`);
    return {
      ok: true,
      dir,
      backup: {
        dir, kind: 'known-good-image', version: pick.version,
        app: { path: app, size: verified.size, sha256: sha },
      },
    };
  }

  /**
   * 用烧前备份覆盖回 app 区：备份是 0x010000 起的整槽 raw 镜像，写回就是一次普通烧录，
   * 不需要"擦除/恢复分区表"这类特权操作 —— 这也是选 app 槽备份而不是整片的原因。
   */
  async #rollbackTo(appBackup, { baud } = {}) {
    try {
      const started = await this.flash.start(appBackup, { baud, verifyRead: true, backupDir: '' });
      if (!started.ok) return { attempted: true, ok: false, error: started.error || '回滚没能启动' };
      await this.flash.job.finished;
      const ok = this.flash.job.ok === true;
      const error = ok ? '' : (this.flash.job.error || '回滚烧录失败');
      this.logger?.[ok ? 'info' : 'warn']?.(`回滚${ok ? '成功' : '失败'}：${appBackup}${error ? `（${error}）` : ''}`);
      return { attempted: true, ok, error };
    } catch (error) {
      return { attempted: true, ok: false, error: String(error?.message ?? error) };
    }
  }

  /** 烧完之后的收尾：整理结果；写后校验失败时用烧前备份自动回滚。 */
  async #settle(job, {
    plan, backup, warning = '', skipped = '', expected = null,
  }) {
    const result = {
      ok: job.ok === true,
      phase: 'done',
      stage: job.stage,
      failureKind: job.failureKind || '',
      seconds: Number.isFinite(job.seconds) ? job.seconds : 0,
      item: plan.item,
      device: plan.device,
      sha8: job.sha8,
      size: job.size,
      bin: job.bin || plan.itemPath,
      needsPowerCycle: job.ok === true,
      romPort: job.romPort || '',
      logTail: String(this.flash.view()?.logTail ?? ''),
      /* 烧后校验：-VerifyRead 时由后端解析设备的 SHA 比对结果，失败会走失败分支。 */
      verify: job.verify === true,
      backup,
      warning: warning || '',
      backupSkipped: skipped || '',
      expected,
      error: job.error || '',
      rollback: { attempted: false, ok: false, error: '' },
    };
    if (job.ok === true) {
      this.logger?.info?.(`烧录成功：${plan.item.board} ${plan.item.version} sha=${job.sha8}`);
      return result;
    }
    this.logger?.warn?.(`烧录失败（${job.failureKind || job.stage}）：${job.error || ''}`);
    /* 只有"写进去了但校验不过"才自动回滚：其它失败（没进下载模式/工具崩溃）一个字节
     * 都没写，回滚只会把板子再折腾一次。 */
    const appBackup = result.backup?.app?.path;
    if (job.failureKind === 'verify-failed' && appBackup && fs.existsSync(appBackup)) {
      result.rollback = await this.#rollbackTo(appBackup, { baud: job.baud });
      if (result.rollback.ok) {
        result.error = `${result.error}（已用烧前备份自动回滚）`;
      } else {
        result.error = `${result.error}（自动回滚失败：${result.rollback.error}；备份在 ${appBackup}）`;
      }
    }
    return result;
  }

  /** 手动回滚：优先最近一次安装的备份，其次 backupRoot 下最新的。 */
  async rollback({ baud, signal, wait = true } = {}) {
    const app = this.#latestAppBackup();
    if (!app) {
      return { ok: false, error: '没有可回滚的烧前备份', suggestion: '备份在数据目录 firmware-backup/ 下（第一次启用备份后才有）' };
    }
    const result = await this.flash.start(app.path, { baud, verifyRead: true, backupDir: '' });
    if (!result.ok) return { ok: false, error: result.error || '回滚没能启动', backup: app };
    const job = this.flash.job;
    const done = job.finished.then(() => ({
      ok: job.ok === true,
      phase: 'rollback',
      stage: job.stage,
      failureKind: job.failureKind || '',
      seconds: job.seconds,
      backup: app,
      error: job.error || '',
    }));
    if (!wait) return { ok: true, phase: 'started', jobId: job.id, backup: app };
    return done;
  }

  /** 找最近一次可用的 app 备份（lastBackup 优先，其次按目录名倒序）。 */
  #latestAppBackup() {
    if (this.lastBackup?.app && fs.existsSync(this.lastBackup.app)) return this.lastBackup;
    let entries = [];
    try {
      entries = fs.readdirSync(this.backupRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .reverse();
    } catch {
      return null;
    }
    for (const name of entries) {
      const dir = path.join(this.backupRoot, name);
      const app = path.join(dir, BACKUP_APP_FILE);
      if (fs.existsSync(app)) {
        let meta = null;
        try {
          meta = JSON.parse(fs.readFileSync(path.join(dir, BACKUP_META_FILE), 'utf8'));
        } catch { /* 元数据坏了也能回滚，只是少个版本信息 */ }
        return { dir, app, appSha256: meta?.image?.sha256 ?? '', version: meta?.image?.version ?? '' };
      }
    }
    return null;
  }
}
