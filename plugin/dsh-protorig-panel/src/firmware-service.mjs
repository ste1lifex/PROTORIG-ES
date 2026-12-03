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
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './flash.mjs';
import {
  BACKUP_APP_FILE, BACKUP_META_FILE, backupDirName, checkFlash, describeItem,
  deviceBoard, itemsForBoard, loadManifest, normalizeBoard, selectItem, sha256File,
  verifyItem,
} from './firmware.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
/** 插件包根（src/ 的上一级）：firmware-manifest.json 与 firmware/*.bin 都在这里。 */
export const PACKAGE_DIR = path.resolve(here, '..');

/** 备份根目录（flash.mjs 的 DATA_DIR 下面；跟着 profile 走，不进仓库）。 */
export const BACKUP_ROOT = path.join(DATA_DIR, 'firmware-backup');

export class FirmwareService {
  constructor({
    panel, flash, logger, pluginDir = PACKAGE_DIR, backupRoot = BACKUP_ROOT, now = () => new Date(),
  } = {}) {
    this.panel = panel;
    this.flash = flash;
    this.logger = logger;
    this.pluginDir = pluginDir;
    this.backupRoot = backupRoot;
    this.now = now;
    /** 最近一次安装（含 job.finished 链）与最近一次备份，给 rollback / UI 用。 */
    this.lastJob = null;
    this.lastBackup = null;
  }

  get supported() {
    return this.flash?.supported === true;
  }

  /** 读清单（每次现读：换 bin 不用重启插件）。 */
  manifest() {
    return loadManifest({ dir: this.pluginDir });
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
      suggestion = 'firmware-manifest.json 跟插件一起发；缺了就没法按清单烧';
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
      manifest: { ok: manifest.ok, path: manifest.path, error: manifest.error },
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
    if (!manifest.ok) return { ok: false, error: manifest.error, suggestion: '' };
    const device = this.deviceInfo();
    const selected = selectItem({ items: manifest.items, board: device.board, version });
    if (!selected.ok) return { ok: false, device, error: selected.error, suggestion: selected.suggestion };
    const gate = checkFlash({ device, item: selected.item });
    if (!gate.ok) return { ok: false, device, item: selected.item, error: gate.error, suggestion: gate.suggestion };
    const verified = verifyItem({ item: selected.item, baseDir: this.pluginDir });
    if (!verified.ok) {
      return { ok: false, device, item: selected.item, error: verified.error, suggestion: '清单里的 bin 和 sha256 对不上：别烧，先重装插件/重下固件' };
    }
    return {
      ok: true,
      device, item: selected.item, itemPath: verified.path, size: verified.size, sha256: verified.sha256,
      error: '', suggestion: '',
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
    return this.#run({ plan, baud, backup, wait, signal });
  }

  /**
   * 烧本地构建的 bin（专家模式）。清单外 bin 的规则（2026-12-03）：
   *   · 先按 sha256 在清单里找 —— 找到就按那条的板型走，跟 install 完全一样；
   *   · 找不到就必须显式给 board=v16|v17，插件再跟设备自报的板型核对；
   *     两端都没有依据时**拒绝**（"我猜它是 1.7" 正是混烧的来源）。
   */
  async installLocalBin({ bin = '', board = '', baud, backup = true, wait = true, signal } = {}) {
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
    };
    this.logger?.info?.(`烧本地 bin：${path.basename(file)} board=${target}${known ? '（清单内）' : '（清单外）'}`);
    return this.#run({ plan, baud, backup, wait, signal });
  }

  /** install / installLocalBin 共用：备份已知良好镜像 → 启动后端 → 等结束 → 收尾/回滚。 */
  async #run({ plan, baud, backup, wait, signal }) {
    let made = { ok: true, dir: '', backup: null };
    if (backup) {
      made = this.#makeBackup(plan);
      if (!made.ok) {
        return { ...plan, ok: false, phase: 'refused', error: made.error, suggestion: made.suggestion };
      }
    }
    const started = await this.flash.start(plan.itemPath, { baud, verifyRead: true });
    if (!started.ok) {
      return { ...plan, ok: false, phase: 'error', error: started.error || '烧录没能启动' };
    }
    const job = this.flash.job;
    const done = job.finished.then(() => this.#settle(job, { plan, backup: made.backup }));
    this.lastJob = { jobId: job.id, plan, backupDir: made.dir, done };
    if (!wait) return { ok: true, phase: 'started', jobId: job.id, plan, backup: made.backup };
    return done;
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
    const verified = verifyItem({ item: pick, baseDir: this.pluginDir });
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
  async #settle(job, { plan, backup }) {
    const view = this.flash.view();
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
