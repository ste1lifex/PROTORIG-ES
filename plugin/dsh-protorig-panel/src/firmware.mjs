/*
 * firmware.mjs —— 固件清单 / 选型 / 板型门禁（纯逻辑，2026-12-03 · W2）
 *
 * 为什么要有这一层：1.6 与 1.7 的固件**不能混烧**（RTC 驱动不同：SD3010 vs YSN8111，
 * 同一个 I2C 地址 0x32、寄存器表完全不同；1.7 还多 U5 与 BUZ1）。混烧的现象是
 * "时间/闹钟乱跳"，不是板坏，事后很难归因。所以烧录前必须回答三个问题：
 *
 *   1. 这块板是谁？        → 固件 `adminid` 的 board= / imu=（1.6 线固件没有 board=，
 *                            只能按 fw=1.6.x 推成 v16 —— 1.6 全线都是 v16 板）。
 *   2. 清单里有它的固件吗？ → `firmware-manifest.json`（board/version/file/sha256）。
 *   3. bin 与清单一致吗？   → sha256；不一致不烧。
 *
 * 本文件不碰串口/子进程：manifest 解析、板型推断、选型、sha256 校验都是纯函数，
 * 单测覆盖（test/firmware.test.mjs）。真正烧录在 firmware-service.mjs。
 *
 * 板型不一致 / 板型与 imu 自相矛盾时，**拒绝**并给"应该烧哪个"的建议 —— 宁可让
 * 用户多点一次，也不要让 1.6 固件落到 1.7 板上。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/** 清单文件名（放在插件包根目录；npm 包里跟着 src/ 一起发）。
 *  2026-12-04：这个默认文件只带**公开**的固件线（现在 = v16 1.6.x）；
 *  V1.7 工作区的开发清单是 `firmware-manifest.dev.json`（不进 npm 包），
 *  用 `PROTORIG_MANIFEST` 或配置 `flash.manifestPath` 指过去。 */
export const MANIFEST_FILE = 'firmware-manifest.json';

/** 开发期清单文件名（V1.7 工作区自带 v16 + v17；不随公开包发布）。 */
export const DEV_MANIFEST_FILE = 'firmware-manifest.dev.json';

/* 烧前备份（2026-12-03 结论）：存的是**已知良好镜像**，不是 flash dump。
 *
 * 为什么不做 flash dump：BLFlashCommand 一次调用 = 一个 ROM 会话，会话结束后
 * ROM 不再接受握手（实测连续两次调用，第二次必然 "Handshake failed"）。所以
 * "先读一份 app 区、再写"在同一次下载模式里做不到；每次都要人拨 SW2 不现实。
 * 备份改为把清单里同板型的已知良好 bin 复制到备份目录（带 adminid/版本元数据），
 * 回滚就是按普通烧录把这份 app 镜像写回 0x10000。media 分区本来就不被烧录擦除
 * （boot2/分区表/应用之外都不动），所以不需要 media 备份。 */
export const BACKUP_APP_FILE = 'app-image.bin';
export const BACKUP_META_FILE = 'backup.json';

/** 已知板型。字符串直接用固件 `board=` 的取值，省一层映射。 */
export const BOARD_V16 = 'v16';
export const BOARD_V17 = 'v17';
export const BOARDS = [BOARD_V16, BOARD_V17];

const BOARD_LABEL = { v16: 'V1.6', v17: 'V1.7' };

/** 板型 → 人话（设置页/工具输出共用）。 */
export function boardLabel(board) {
  return BOARD_LABEL[normalizeBoard(board)] || '未知板型';
}

/** 规范化板型：接受 'v17' / 'V1.7' / '17' / 17，其它一律 ''。 */
export function normalizeBoard(value) {
  if (typeof value === 'number') return value === 16 ? BOARD_V16 : value === 17 ? BOARD_V17 : '';
  const text = String(value ?? '').trim().toLowerCase();
  if (text === '16' || text === 'v16' || text === '1.6' || text === 'v1.6') return BOARD_V16;
  if (text === '17' || text === 'v17' || text === '1.7' || text === 'v1.7') return BOARD_V17;
  return '';
}

/**
 * 从设备身份推断板型（adminid 的 board= / imu= / fw=）。
 *
 * @param {{board?:string, imu?:string, fw?:string}} identity
 * @returns {{board:string, source:'reported'|'inferred'|'unknown', imu:string,
 *            mismatch:string, label:string, note:string}}
 *
 * mismatch（board 与 imu 自相矛盾，插件要拒绝烧录）：
 *   · 'board-v17-no-imu'  编的是 v17，但 U5 读不到（板子是 1.6 / U5 掉件）
 *   · 'board-v16-has-imu' 编的是 v16，但板上有 U5 且在应答（板子是 1.7）
 *
 * 为什么 1.6 可以"推断"：1.6 线固件（0.4.23 时代）没有 board= 字段，而 1.6 全线
 * 固件都只可能跑在 1.6 板上；反过来 1.7 固件没有 board= 的（2026-12-03 之前的构建）
 * **不能**当成 v16 —— 那是同一块 1.7 板上的旧固件，推错会拒绝正确升级。
 */
export function deviceBoard({ board, imu, fw } = {}) {
  const reported = normalizeBoard(board);
  const imuText = String(imu ?? '').trim();
  if (reported) {
    let mismatch = '';
    if (reported === BOARD_V17 && imuText && imuText !== 'lis2dw12') mismatch = 'board-v17-no-imu';
    if (reported === BOARD_V16 && imuText === 'lis2dw12') mismatch = 'board-v16-has-imu';
    return {
      board: reported,
      source: 'reported',
      imu: imuText,
      mismatch,
      label: boardLabel(reported),
      note: mismatch
        ? '固件报的板型和板上的 U5 对不上：可能烧错了固件，或 U5 掉件'
        : `固件自报 ${boardLabel(reported)}`,
    };
  }
  const version = String(fw ?? '').trim();
  if (/^1\.6(\.|$)/.test(version)) {
    return {
      board: BOARD_V16,
      source: 'inferred',
      imu: imuText,
      mismatch: '',
      label: boardLabel(BOARD_V16),
      note: `固件 ${version} 没有 board 字段（1.6 线），按 V1.6 处理`,
    };
  }
  return {
    board: '',
    source: 'unknown',
    imu: imuText,
    mismatch: '',
    label: '未知板型',
    note: version
      ? `固件 ${version} 没有 board 字段，无法判定板型（2026-12-03 之前的 1.7 构建）`
      : '没拿到固件版本，无法判定板型',
  };
}

/**
 * 清单来源（2026-12-04，P0-2）：**公开包的默认清单只带 1.6 线**，v17 只留在
 * V1.7 工作区的开发清单里。以前为了在真机上烧 v17，只能把工作区清单和 bin
 * 手工抄进 `node_modules/dsh-protorig-panel`（插件一升级就没了，也不是正式方案）。
 *
 * 解析顺序（每次调用现读，换清单不用重启宿主）：
 *   1. 环境变量 `PROTORIG_MANIFEST`
 *   2. 配置 `flash.manifestPath`（设置页/手写 patch 都可）
 *   3. 插件包根 `<pluginDir>/firmware-manifest.json`（公开包默认）
 *
 * 相对路径按插件包根解析；`~` 展开到用户主目录。
 * 清单里的 `file` 相对**清单文件所在目录**解析（这样覆盖到仓库外也自洽）。
 *
 * @returns {{path:string, source:'env'|'config'|'default', override:boolean}}
 */
export function resolveManifestSource({ pluginDir = '.', env = process.env, configPath = '' } = {}) {
  const fromEnv = String(env?.PROTORIG_MANIFEST ?? '').trim();
  const fromConfig = String(configPath ?? '').trim();
  const raw = fromEnv || fromConfig;
  if (raw) {
    const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
      ? path.join(os.homedir(), raw.slice(1))
      : raw;
    return {
      path: path.isAbsolute(expanded) ? expanded : path.resolve(pluginDir || '.', expanded),
      source: fromEnv ? 'env' : 'config',
      override: true,
    };
  }
  return { path: path.resolve(pluginDir || '.', MANIFEST_FILE), source: 'default', override: false };
}

/**
 * 读清单文件；不存在/格式错都返回 ok:false + 可读的原因（不抛异常）。
 * @param {{dir?:string, file?:string, manifestPath?:string, readFile?:Function}} opts
 *        manifestPath 优先（覆盖用），否则 dir + file。
 */
export function loadManifest({
  dir, file = MANIFEST_FILE, manifestPath = '', readFile = fs.readFileSync,
} = {}) {
  const manifestPathResolved = path.resolve(manifestPath || path.join(dir || '.', file));
  const baseDir = path.dirname(manifestPathResolved);
  if (!fs.existsSync(manifestPathResolved)) {
    return {
      ok: false, path: manifestPathResolved, baseDir, items: [], error: `清单不存在：${manifestPathResolved}`,
    };
  }
  let raw;
  try {
    raw = readFile(manifestPathResolved, 'utf8');
  } catch (error) {
    return {
      ok: false, path: manifestPathResolved, baseDir, items: [], error: `读不了清单：${error.message}`,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false, path: manifestPathResolved, baseDir, items: [], error: `清单不是合法 JSON：${error.message}`,
    };
  }
  const items = [];
  const problems = [];
  for (const [index, entry] of (Array.isArray(parsed?.items) ? parsed.items : []).entries()) {
    const item = normalizeItem(entry);
    if (!item) {
      problems.push(`第 ${index + 1} 条缺字段或板型/sha256 不合法`);
      continue;
    }
    items.push(item);
  }
  if (!items.length) {
    return {
      ok: false,
      path: manifestPathResolved,
      baseDir,
      items: [],
      error: `清单里没有可用条目（${problems.join('；') || 'items 为空'}）`,
    };
  }
  return { ok: true, path: manifestPathResolved, baseDir, items, error: '' };
}

/** 单条清单项：board=v16|v17、version 非空、file 非空、sha256 64 hex。 */
export function normalizeItem(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const board = normalizeBoard(entry.board);
  const version = String(entry.version ?? '').trim();
  const file = String(entry.file ?? '').trim();
  const sha256 = String(entry.sha256 ?? '').trim().toLowerCase();
  if (!board || !version || !file || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  return {
    board,
    version,
    file,
    sha256,
    size: Number.isFinite(entry.size) ? entry.size : null,
    built: String(entry.built ?? '').trim(),
    notes: String(entry.notes ?? '').trim(),
  };
}

/** 版本号比较（1.7.10 > 1.7.9；非数字段按字符串比）。返回 >0 表示 a 更新。 */
export function compareVersion(a, b) {
  const pa = String(a ?? '').split(/[.\-+]/);
  const pb = String(b ?? '').split(/[.\-+]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? '';
    const y = pb[i] ?? '';
    if (x === y) continue;
    const nx = Number(x);
    const ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny) && x !== '' && y !== '') return nx - ny;
    return x.localeCompare(y);
  }
  return 0;
}

/** 该板可用条目（新的在前）。 */
export function itemsForBoard(items, board) {
  const target = normalizeBoard(board);
  return (Array.isArray(items) ? items : [])
    .filter((item) => item && item.board === target)
    .slice()
    .sort((a, b) => compareVersion(b.version, a.version));
}

/**
 * 选型：按 board 过滤后，给 version 就精确匹配（大小写/前缀不敏感），不给就取最新。
 * 失败时带 suggestion —— 设置页红字与工具输出都用同一句话。
 */
export function selectItem({ items, board, version } = {}) {
  const target = normalizeBoard(board);
  if (!target) {
    return { ok: false, error: '还没判定板型', suggestion: '先让手表连上（adminid 报 board=），再选固件' };
  }
  const available = itemsForBoard(items, target);
  if (!available.length) {
    const other = (Array.isArray(items) ? items : []).filter((it) => it.board !== target);
    return {
      ok: false,
      error: `清单里没有 ${boardLabel(target)} 的固件`,
      suggestion: other.length
        ? `清单里有 ${[...new Set(other.map((it) => boardLabel(it.board)))].join('/')} 的固件；这块板是 ${boardLabel(target)}，不要混烧`
        : '清单是空的：先补 firmware-manifest.json',
    };
  }
  if (!version) return { ok: true, version: available[0].version, item: available[0] };
  const wanted = String(version).trim();
  const hit = available.find((item) => item.version === wanted)
    || available.find((item) => item.version.replace(/^v/i, '') === wanted.replace(/^v/i, ''));
  if (!hit) {
    return {
      ok: false,
      error: `清单里没有 ${boardLabel(target)} ${wanted}`,
      suggestion: `可选：${available.map((item) => item.version).join(' / ')}`,
    };
  }
  return { ok: true, version: hit.version, item: hit };
}

/**
 * 烧录门禁：板型必须一致；board 与 imu 矛盾时也拒绝。
 * @returns {{ok:boolean, error:string, suggestion:string}}
 */
export function checkFlash({ device, item } = {}) {
  const dev = device && typeof device === 'object' ? device : {};
  const board = normalizeBoard(dev.board);
  if (!board) {
    return {
      ok: false,
      error: '无法判定板型，拒绝烧录',
      suggestion: dev.note || '先让手表连上并回 adminid（board=）；1.6 线固件按 fw=1.6.x 推断',
    };
  }
  if (dev.mismatch) {
    return {
      ok: false,
      error: '固件自报板型和板上 U5 对不上，拒绝烧录',
      suggestion: '先确认这块板到底是 V1.6 还是 V1.7（U5 是否在板）；必要时先烧与板子一致的固件再继续',
    };
  }
  if (!item) {
    return { ok: false, error: '没有选中固件', suggestion: '先列清单选一个版本' };
  }
  if (item.board !== board) {
    return {
      ok: false,
      error: `跨板型：这块板是 ${boardLabel(board)}，选中的 bin 是 ${boardLabel(item.board)}`,
      suggestion: `改烧 ${boardLabel(board)} 的固件（${boardLabel(board)} 与 ${boardLabel(item.board)} 的 RTC 驱动不同，混烧会让时间/闹钟乱跳）`,
    };
  }
  return { ok: true, error: '', suggestion: '' };
}

/** sha256（同步，读写都是几 MB 级，不阻塞太久）。 */
export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 清单条目的 bin 绝对路径（file 相对插件包根）。 */
export function itemPath(item, baseDir) {
  const file = String(item?.file ?? '');
  if (!file) return '';
  return path.isAbsolute(file) ? file : path.resolve(baseDir || '.', file);
}

/**
 * 校验清单条目的 bin：存在 + 大小对得上（清单给了才比）+ sha256 一致。
 * @returns {{ok:boolean, path:string, size:number, sha256:string, expected:string, error:string}}
 */
export function verifyItem({ item, baseDir, sha256Fn = sha256File } = {}) {
  const file = itemPath(item, baseDir);
  const base = { path: file, size: 0, sha256: '', expected: item?.sha256 ?? '', error: '' };
  if (!item) return { ok: false, ...base, error: '没有清单条目' };
  if (!fs.existsSync(file)) return { ok: false, ...base, error: `bin 不存在：${file}` };
  try {
    const size = fs.statSync(file).size;
    const digest = String(sha256Fn(file) ?? '').toLowerCase();
    if (Number.isFinite(item.size) && item.size > 0 && item.size !== size) {
      return { ok: false, ...base, size, sha256: digest, error: `bin 大小与清单不符（清单 ${item.size} B，实际 ${size} B）` };
    }
    if (digest !== item.sha256) {
      return { ok: false, ...base, size, sha256: digest, error: 'bin 的 sha256 与清单不符（文件被改过或清单过期）' };
    }
    return { ok: true, ...base, size, sha256: digest, error: '' };
  } catch (error) {
    return { ok: false, ...base, error: `校验失败：${error.message}` };
  }
}

/** 备份目录名：<时间>-<板型>-<原固件版本>，人能看懂、按时间排。 */
export function backupDirName({ at = new Date(), board = '', version = '' } = {}) {
  const stamp = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, '0')}${String(at.getDate()).padStart(2, '0')}`
    + `-${String(at.getHours()).padStart(2, '0')}${String(at.getMinutes()).padStart(2, '0')}${String(at.getSeconds()).padStart(2, '0')}`;
  const safe = (text) => String(text ?? '').replace(/[^0-9A-Za-z._-]+/g, '') || 'unknown';
  return `${stamp}-${safe(board)}-${safe(version)}`;
}

/** 给工具/设置页的短摘要（一行一条）。 */
export function describeItem(item) {
  if (!item) return '';
  const size = Number.isFinite(item.size) ? ` · ${(item.size / 1024).toFixed(0)} KiB` : '';
  return `${boardLabel(item.board)} ${item.version}${size} · ${path.basename(item.file)}`;
}
