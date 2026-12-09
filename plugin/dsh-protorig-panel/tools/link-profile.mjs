#!/usr/bin/env node
/*
 * link-profile.mjs —— 把 DSH profile 里的 `dsh-protorig-panel` 换成指向本仓库的链接
 * （2026-12-04，0.4.25 配套开发工具）
 *
 * 为什么需要它：宿主**不热替换**插件代码，但开发期又想直接跑工作区的这份源码 ——
 * 以前的做法是把清单和 bin 手抄进 `profiles/<name>/node_modules/dsh-protorig-panel`，
 * 插件一升级就丢，而且抄进去的东西和仓库里的版本会悄悄分叉（2026-12-04 真机踩过）。
 * 现在用目录链接（Windows：junction，不需要管理员；macOS/Linux：symlink）指回工作区：
 *
 *   profiles/<name>/node_modules/dsh-protorig-panel  ->  <repo>/plugin/dsh-protorig-panel
 *
 * 宿主（和 npm 包）都按"一个普通目录"读它，源码改动只要重启 DSH 就生效。
 *
 * 注意：
 *   · 改 src 之后**仍然要重启 DSH**（串口/原生绑定不会被安全地热替换，见
 *     local/docs/DSH_PLUGIN_HOT_RELOAD_LESSONS.md）；
 *   · profile 的 `package.json` 里那条 `dsh-protorig-panel` 版本号还是 npm 版本 ——
 *     之后任何一次 `dsh plugin install/repair` 都会把链接覆盖回 npm 包，重跑本脚本即可；
 *   · 公开包的清单只带 1.6 线固件。板子是 V1.7 时，要在 profile 的 `cordis.patch.yml`
 *     里把 `flash.manifestPath` 指到工作区的 `firmware-manifest.dev.json`（本脚本会打印现成片段）。
 *
 * 用法：
 *   node tools/link-profile.mjs                     # 默认 profile = desktop
 *   node tools/link-profile.mjs --profile dev
 *   node tools/link-profile.mjs --profile-dir <dir>  # 直接给 profile 目录
 *   node tools/link-profile.mjs --dry-run
 *   node tools/link-profile.mjs --unlink             # 还原最近一次备份
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** 工作区插件目录（本脚本在 <plugin>/tools/ 下）。 */
export const PLUGIN_DIR = path.resolve(here, '..');
const PKG = 'dsh-protorig-panel';

function parseArgs(argv) {
  const args = { profile: 'desktop', profileDir: '', dryRun: false, unlink: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile') args.profile = argv[++i] ?? args.profile;
    else if (arg === '--profile-dir') args.profileDir = argv[++i] ?? '';
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--unlink') args.unlink = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return args;
}

/** profile 目录：显式 > $DSH_HOME > ~/.dsh/profiles/<name>。 */
export function resolveProfileDir({ profile = 'desktop', profileDir = '', env = process.env, home = os.homedir() } = {}) {
  if (profileDir) return path.resolve(profileDir);
  const root = env.DSH_HOME ? path.join(env.DSH_HOME, 'profiles') : path.join(home, '.dsh', 'profiles');
  return path.join(root, profile);
}

/** 读链接目标（不是链接 / 不存在都返回 ''）。Node 在 Windows 上把 junction 也当符号链接。 */
export function linkTarget(linkPath) {
  try {
    const stat = fs.lstatSync(linkPath);
    if (!stat.isSymbolicLink()) return '';
    return fs.realpathSync(linkPath);
  } catch {
    return '';
  }
}

/** 建目录链接：Windows 用 junction（无需管理员），其它平台用 dir symlink。 */
export function makeDirLink({ target, linkPath, platform = process.platform, fsImpl = fs }) {
  const type = platform === 'win32' ? 'junction' : 'dir';
  fsImpl.symlinkSync(target, linkPath, type);
}

function nextBackupName(dir, stamp) {
  return `${PKG}.bak-${stamp}`;
}

/** 路径是否存在（`existsSync` 会跟链接，坏链接要靠 lstat 才看得见）。 */
function pathExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function findBackups(dir) {
  try {
    return fs.readdirSync(dir)
      .filter((name) => name.startsWith(`${PKG}.bak-`))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  if (args.help) {
    console.log('node tools/link-profile.mjs [--profile desktop] [--profile-dir <dir>] [--dry-run] [--unlink]');
    return 0;
  }

  const profileDir = resolveProfileDir(args);
  const modulesDir = path.join(profileDir, 'node_modules');
  const linkPath = path.join(modulesDir, PKG);
  const devManifest = path.join(PLUGIN_DIR, 'firmware-manifest.dev.json');
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

  if (!fs.existsSync(profileDir)) {
    console.error(`profile 目录不存在：${profileDir}`);
    return 1;
  }
  if (!fs.existsSync(modulesDir)) {
    console.error(`profile 还没有 node_modules：${modulesDir}（先在 DSH 里装过一次插件）`);
    return 1;
  }

  const current = linkTarget(linkPath);

  if (args.unlink) {
    const backups = findBackups(modulesDir);
    const latest = backups[backups.length - 1];
    if (!latest) {
      console.error(`没有可还原的备份（${modulesDir}\\${PKG}.bak-*）`);
      return 1;
    }
    if (args.dryRun) {
      console.log(`[dry-run] 会把当前 ${linkPath} 换回 ${latest}`);
      return 0;
    }
    /* 链接只删链接本身（junction 也一样）；普通目录才递归删。 */
    try {
      const stat = fs.lstatSync(linkPath);
      if (stat.isSymbolicLink()) fs.unlinkSync(linkPath);
      else fs.rmSync(linkPath, { recursive: true, force: true });
    } catch {
      /* 已经不在 */
    }
    fs.renameSync(latest, linkPath);
    console.log(`已还原：${latest} -> ${linkPath}`);
    console.log('记得重启 DSH（宿主不热替换插件代码）。');
    return 0;
  }

  if (current && path.resolve(current) === path.resolve(PLUGIN_DIR)) {
    console.log(`已经是链接：${linkPath} -> ${PLUGIN_DIR}`);
    printHints(profileDir, devManifest);
    return 0;
  }

  if (args.dryRun) {
    console.log(`[dry-run] ${linkPath}（当前：${current || '普通目录/不存在'}） -> ${PLUGIN_DIR}`);
    return 0;
  }

  /* 先把已有目录改名备份（运行中的宿主可能还开着里面的文件，删不掉但能改名）。 */
  let backup = '';
  if (pathExists(linkPath)) {
    backup = path.join(modulesDir, nextBackupName(modulesDir, stamp));
    fs.renameSync(linkPath, backup);
    console.log(`旧目录已备份：${backup}`);
  }
  makeDirLink({ target: PLUGIN_DIR, linkPath });
  const version = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8')).version;
  console.log(`链接已建立：${linkPath} -> ${PLUGIN_DIR}（工作区版本 ${version}）`);
  printHints(profileDir, devManifest, backup);
  return 0;
}

function printHints(profileDir, devManifest, backup = '') {
  const profile = path.basename(profileDir);
  console.log('');
  console.log('下一步：');
  console.log('  1. 重启 DSH（宿主不热替换插件代码；串口/原生绑定尤其不能热重载）。');
  console.log('  2. 板子是 V1.7 的话，在 profile 的 cordis.patch.yml 里加：');
  console.log('       - id: dsh-protorig-panel');
  console.log('         name: dsh-protorig-panel');
  console.log('         config:');
  console.log('           flash:');
  console.log(`             manifestPath: '${devManifest}'`);
  console.log('     或者给宿主进程设环境变量 PROTORIG_MANIFEST（优先级更高）。');
  console.log(`  3. 之后任何一次 dsh plugin install/repair 都会覆盖这个链接，重跑本脚本即可`
    + `${backup ? `（旧备份在 ${path.basename(backup)}）` : ''}。`);
  console.log(`  4. 还原：node tools/link-profile.mjs --profile ${profile} --unlink`);
}

/** 只有直接 `node tools/link-profile.mjs` 才执行；被 import（单测）时只导出纯函数。 */
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  const norm = (value) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
  return norm(entry) === norm(self);
}

if (isDirectRun()) process.exitCode = main();
