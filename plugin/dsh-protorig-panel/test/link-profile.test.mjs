/*
 * link-profile.test.mjs —— 开发期把 profile 里的插件 link 回工作区（tools/link-profile.mjs）
 *
 * 为什么要测：这个脚本会**改造用户 profile 的 node_modules**（改名备份 + 建目录链接）。
 * 它错了的代价是"插件消失了、宿主起不来"，而手工复制目录又正是 2026-12-04 踩过的坑。
 * 这里全程用临时目录构造假 profile，不碰真实 profile；Windows 上走 junction（不需要管理员）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PLUGIN_DIR, linkTarget, makeDirLink, resolveProfileDir } from '../tools/link-profile.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.join(PLUGIN_DIR, 'tools', 'link-profile.mjs');
const PKG = 'dsh-protorig-panel';

/** 假 profile：node_modules/<pkg> 是一个"npm 装好的"普通目录。 */
function fakeProfile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'protorig-link-'));
  const profileDir = path.join(root, 'profiles', 'desktop');
  const modulesDir = path.join(profileDir, 'node_modules');
  fs.mkdirSync(modulesDir, { recursive: true });
  const installed = path.join(modulesDir, PKG);
  fs.mkdirSync(installed, { recursive: true });
  fs.writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ name: PKG, version: '0.4.24' }));
  return { root, profileDir, modulesDir, installed };
}

function runTool(args, extraEnv = {}) {
  return execFileSync(process.execPath, [TOOL, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: '', ...extraEnv },
  });
}

test('resolveProfileDir：显式 --profile-dir > DSH_HOME > ~/.dsh/profiles/<name>', () => {
  const home = path.join('/home', 'u');
  assert.equal(
    resolveProfileDir({ env: {}, home, profile: 'dev' }),
    path.join(home, '.dsh', 'profiles', 'dev'),
  );
  assert.equal(
    resolveProfileDir({ env: { DSH_HOME: path.join(home, 'dsh') }, home, profile: 'web' }),
    path.join(home, 'dsh', 'profiles', 'web'),
  );
  assert.equal(
    resolveProfileDir({ env: {}, home, profileDir: path.join(home, 'x') }),
    path.resolve(home, 'x'),
  );
});

test('linkTarget：普通目录返回空；目录链接返回目标（Windows junction 也算）', () => {
  const { profileDir, modulesDir, installed } = fakeProfile();
  const linkPath = path.join(modulesDir, 'demo-link');
  const target = path.join(profileDir, 'target');
  try {
    assert.equal(linkTarget(installed), '', '普通目录不能当链接');
    assert.equal(linkTarget(path.join(modulesDir, 'nope')), '');
    fs.mkdirSync(target, { recursive: true });
    makeDirLink({ target, linkPath, platform: process.platform });
    assert.equal(path.resolve(linkTarget(linkPath)), path.resolve(target));
  } finally {
    fs.rmSync(path.dirname(profileDir), { recursive: true, force: true });
  }
});

test('CLI：旧目录改名备份 → 建立指向工作区的链接（可重复执行）', () => {
  const { root, profileDir, modulesDir, installed } = fakeProfile();
  const linkPath = path.join(modulesDir, PKG);
  try {
    const out = runTool(['--profile-dir', profileDir]);
    assert.match(out, /旧目录已备份/);
    assert.match(out, /链接已建立/);
    assert.equal(path.resolve(linkTarget(linkPath)), path.resolve(PLUGIN_DIR), '链接目标必须是工作区插件目录');
    const backups = fs.readdirSync(modulesDir).filter((name) => name.startsWith(`${PKG}.bak-`));
    assert.equal(backups.length, 1, '旧目录要保留一份备份（不删）');
    assert.ok(fs.existsSync(path.join(modulesDir, backups[0], 'package.json')), '备份里还是原来的 0.4.24');

    /* 再跑一次：不该再产生备份，也不该把链接换掉 */
    const again = runTool(['--profile-dir', profileDir]);
    assert.match(again, /已经是链接/);
    assert.equal(fs.readdirSync(modulesDir).filter((name) => name.startsWith(`${PKG}.bak-`)).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI --unlink：把最近一次备份换回来', () => {
  const { root, profileDir, modulesDir, installed } = fakeProfile();
  const linkPath = path.join(modulesDir, PKG);
  try {
    runTool(['--profile-dir', profileDir]);
    assert.equal(path.resolve(linkTarget(linkPath)), path.resolve(PLUGIN_DIR));
    const out = runTool(['--profile-dir', profileDir, '--unlink']);
    assert.match(out, /已还原/);
    assert.equal(linkTarget(linkPath), '', '还原后应是普通目录');
    const pkg = JSON.parse(fs.readFileSync(path.join(linkPath, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '0.4.24', '还原的是原来那份 npm 版本');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI：profile 目录不存在就报错退出，不动任何东西', () => {
  const missing = path.join(os.tmpdir(), 'protorig-link-missing', 'profiles', 'nope');
  let failure = null;
  try {
    runTool(['--profile-dir', missing]);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, '应当以非 0 退出');
  assert.equal(failure.status, 1);
  assert.match(String(failure.stderr ?? ''), /profile 目录不存在/);
});
