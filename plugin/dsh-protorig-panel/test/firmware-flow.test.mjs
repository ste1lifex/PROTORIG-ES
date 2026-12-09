/*
 * firmware-flow.test.mjs —— 0.4.25 的选型烧录新链路（P0-2 / P0-3 / P1-1 / P1-2 / P2）
 *
 *   1. 开发期清单覆盖：v16-only 的包里设 PROTORIG_MANIFEST（或 config.flash.manifestPath）
 *      就应看到 v17 并可以 install；不设时只看见 1.6 线，且 bin 相对**清单目录**解析。
 *   2. 本地 bin 的烧前备份降级：清单里没有这块板的镜像时默认"警告 + 跳过"，
 *      显式 backup:true 仍然严格拒绝（默认值不能把烧录挡死，见 2026-12-04 真机）。
 *   3. build + flash：一次调用完成编译与烧录，回报 size/sha256，期望版本读 fw_version.h。
 *   4. wait-boot：拨 SW2 后回连，把 fw/build 与烧入项比对。
 *   5. enter-download：后端只是进下载模式，不写 flash。
 *
 * 所有硬件/子进程都注入替身：不碰真串口、不真的烧录。
 */
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  MANIFEST_FILE, resolveManifestSource, loadManifest,
} from '../src/firmware.mjs';
import { FirmwareService } from '../src/firmware-service.mjs';
import { buildCommand, buildPlan, readFwVersion } from '../src/firmware-build.mjs';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const silent = { info() {}, warn() {}, error() {}, debug() {} };

/** 一个"装好的插件包"：默认清单只有 v16（公开包的样子）。 */
function packageDir({ withV17 = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protorig-pkg-'));
  fs.mkdirSync(path.join(dir, 'firmware'), { recursive: true });
  const v16 = Buffer.from('v16-image');
  fs.writeFileSync(path.join(dir, 'firmware', 'protorig_v16_1.6.0.bin'), v16);
  const items = [{
    board: 'v16', version: '1.6.0', file: 'firmware/protorig_v16_1.6.0.bin', sha256: sha256(v16), size: v16.length, built: 'Nov 15 2026 14:16',
  }];
  if (withV17) {
    const v17 = Buffer.from('v17-image');
    fs.writeFileSync(path.join(dir, 'firmware', 'protorig_v17_1.7.2.bin'), v17);
    items.push({
      board: 'v17', version: '1.7.2', file: 'firmware/protorig_v17_1.7.2.bin', sha256: sha256(v17), size: v17.length, built: 'Dec  4 2026 07:49:26',
    });
  }
  fs.writeFileSync(path.join(dir, MANIFEST_FILE), JSON.stringify({ schema: 1, items }, null, 2));
  return dir;
}

/** 工作区开发清单（放在包外，指向包内的 bin）。
 *  包里那条默认清单只当"公开包 1.6 线"的来源：先只留 v16，再把 v17 补进来。 */
function devManifest(targetPackageDir, { name = 'firmware-manifest.dev.json' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protorig-dev-'));
  const src = JSON.parse(fs.readFileSync(path.join(targetPackageDir, MANIFEST_FILE), 'utf8'));
  const items = src.items.filter((item) => item.board === 'v16');
  const v17File = path.join(targetPackageDir, 'firmware', 'protorig_v17_1.7.2.bin');
  if (fs.existsSync(v17File)) {
    const buf = fs.readFileSync(v17File);
    items.push({
      board: 'v17', version: '1.7.2', file: v17File, sha256: sha256(buf), size: buf.length, built: 'Dec  4 2026 07:49:26',
    });
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify({ schema: 1, items }, null, 2));
  return file;
}

const panelV17 = (fw = '1.7.2', build = 'Dec  4 2026 07:49:26') => ({
  stateForApi: () => ({
    connected: true,
    port: 'COM8',
    firmwareBoard: 'v17',
    firmwareImu: 'lis2dw12',
    firmwareVersion: fw,
    firmwareBuild: build,
    device: { id: 'B2083D' },
  }),
});

const panelV16 = () => ({
  stateForApi: () => ({
    connected: true, port: 'COM8', firmwareBoard: 'v16', firmwareImu: '', firmwareVersion: '1.6.0', device: { id: '2BEA4E' },
  }),
});

/** 假烧录后端：记录 start 参数，job 立即结束。 */
function fakeFlash({ ok = true, failureKind = '', error = '' } = {}) {
  const calls = [];
  return {
    calls,
    supported: true,
    job: null,
    view() {
      const job = this.job ?? {};
      return {
        ok: job.ok === true, stage: job.stage ?? 'idle', running: false, bin: job.bin ?? '',
        size: job.size ?? 0, sha8: job.sha8 ?? '', seconds: job.seconds ?? 0,
        needsPowerCycle: false, romPort: '', failureKind: job.failureKind ?? '', error: job.error ?? '', logTail: '',
      };
    },
    async start(bin, opts = {}) {
      calls.push({ bin, opts });
      const job = {
        ok, stage: ok ? 'done' : 'verify', failureKind, seconds: 1, sha8: 'deadbeef',
        size: 9, romPort: 'COM7', verifyRead: opts.verifyRead === true, error: ok ? '' : error,
      };
      job.finished = Promise.resolve();
      this.job = job;
      return { ok: true, jobId: `job-${calls.length}` };
    },
  };
}

function service({
  pluginDir, panel, flash = fakeFlash(), env = {}, config = null, backupRoot, firmwareDir = '',
}) {
  return new FirmwareService({
    panel,
    flash,
    logger: silent,
    pluginDir,
    backupRoot: backupRoot || path.join(pluginDir, 'backups'),
    env,
    config,
    firmwareDir,
  });
}

/* ------------------------------------------------------------ P0-2 清单覆盖 */

test('resolveManifestSource：env > config > 包内默认；相对路径按包根解析', () => {
  const pkg = path.resolve('/tmp/pkg');
  const fromDefault = resolveManifestSource({ pluginDir: pkg, env: {} });
  assert.equal(fromDefault.source, 'default');
  assert.equal(fromDefault.path, path.resolve(pkg, MANIFEST_FILE));
  assert.equal(fromDefault.override, false);

  const fromConfig = resolveManifestSource({ pluginDir: pkg, env: {}, configPath: 'dev.json' });
  assert.equal(fromConfig.source, 'config');
  assert.equal(fromConfig.path, path.resolve(pkg, 'dev.json'));
  assert.equal(fromConfig.override, true);

  const absolute = path.resolve(os.tmpdir(), 'dev-manifest.json');
  const fromEnv = resolveManifestSource({
    pluginDir: pkg, env: { PROTORIG_MANIFEST: absolute }, configPath: 'dev.json',
  });
  assert.equal(fromEnv.source, 'env');
  assert.equal(fromEnv.path, absolute, 'env 优先于 config，且绝对路径原样用');
});

test('loadManifest：显式 manifestPath 优先，baseDir = 清单目录（bin 相对清单解析）', () => {
  const pkg = packageDir({ withV17: true });
  const dev = devManifest(pkg);
  const loaded = loadManifest({ manifestPath: dev });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.baseDir, path.dirname(dev));
  assert.equal(path.basename(loaded.path), 'firmware-manifest.dev.json');
  const v17 = loaded.items.find((item) => item.board === 'v17');
  assert.ok(v17, '开发清单里应有 v17');
  assert.ok(path.isAbsolute(v17.file), '开发清单可以直接写绝对路径');
});

test('默认清单（公开包）只有 v16：不设覆盖时 v17 板看不到固件', async () => {
  const pkg = packageDir();
  const fw = service({ pluginDir: pkg, panel: panelV17() });
  const info = await fw.list();
  assert.equal(info.manifest.source, 'default');
  assert.equal(info.items.length, 1);
  assert.equal(info.items[0].board, 'v16');
  assert.equal(info.available.length, 0);
  assert.match(info.error, /V1\.7/);
});

test('PROTORIG_MANIFEST 覆盖：v16-only 包里就能列到 v17 并 install（不必手抄 node_modules）', async () => {
  const pkg = packageDir({ withV17: true });
  const dev = devManifest(pkg);
  const flash = fakeFlash();
  const fw = service({ pluginDir: pkg, panel: panelV17(), flash, env: { PROTORIG_MANIFEST: dev } });
  const info = await fw.list();
  assert.equal(info.manifest.source, 'env');
  assert.equal(info.available.length, 1);
  assert.equal(info.available[0].version, '1.7.2');
  assert.equal(info.ok, true);

  const result = await fw.install({ version: '1.7.2' });
  assert.equal(result.ok, true);
  assert.equal(flash.calls.length, 1);
  assert.equal(path.basename(flash.calls[0].bin), 'protorig_v17_1.7.2.bin');
  assert.ok(result.backup?.dir, '有清单镜像时备份照常做');
});

test('config.flash.manifestPath 同样生效（不开环境变量也能覆盖）', async () => {
  const pkg = packageDir({ withV17: true });
  const dev = devManifest(pkg);
  const fw = service({
    pluginDir: pkg, panel: panelV17(), config: { flash: { manifestPath: dev } },
  });
  const info = await fw.list();
  assert.equal(info.manifest.source, 'config');
  assert.equal(info.available[0].version, '1.7.2');
});

/* -------------------------------------------------------- P0-3 备份降级 */

test('installLocalBin：清单里没有这块板的镜像 → 默认跳过备份并警告（不再把烧录挡死）', async () => {
  const pkg = packageDir(); // 只有 v16
  const localBin = path.join(pkg, 'local_v17.bin');
  fs.writeFileSync(localBin, Buffer.from('my local v17 build'));
  const flash = fakeFlash();
  const fw = service({ pluginDir: pkg, panel: panelV17(), flash });
  const result = await fw.installLocalBin({ bin: localBin, board: 'v17' });
  assert.equal(result.ok, true, '默认值不能拒绝烧录');
  assert.equal(flash.calls.length, 1);
  assert.equal(result.backup, null);
  assert.match(result.warning, /跳过烧前备份/);
});

test('installLocalBin：显式 backup:true 仍然严格（没有镜像就拒绝，一个字节不写）', async () => {
  const pkg = packageDir();
  const localBin = path.join(pkg, 'local_v17.bin');
  fs.writeFileSync(localBin, Buffer.from('my local v17 build'));
  const flash = fakeFlash();
  const fw = service({ pluginDir: pkg, panel: panelV17(), flash });
  const result = await fw.installLocalBin({ bin: localBin, board: 'v17', backup: true });
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'refused');
  assert.match(result.error, /没有可用的已知良好镜像/);
  assert.equal(flash.calls.length, 0);
});

test('installLocalBin：backup:false 明确跳过（没有镜像也不警告）', async () => {
  const pkg = packageDir();
  const localBin = path.join(pkg, 'local_v17.bin');
  fs.writeFileSync(localBin, Buffer.from('x'));
  const fw = service({ pluginDir: pkg, panel: panelV17(), flash: fakeFlash() });
  const result = await fw.installLocalBin({ bin: localBin, board: 'v17', backup: false });
  assert.equal(result.ok, true);
  assert.equal(result.warning, '');
});

/* ------------------------------------------------------------ P1-1 构建 */

test('buildCommand：Windows 用 build.ps1，且 TEMP/TMP 必须被覆盖（Permission denied 的根因）', () => {
  const plan = buildPlan({ platform: 'win32', firmwareDir: 'C:\\fw' });
  assert.match(plan.script, /build\.ps1$/);
  assert.match(plan.bin, /build[\\/]build_out[\\/]protorig_m2_bl616\.bin$/);
  const spec = buildCommand({ plan, platform: 'win32', tempDir: 'D:\\tmp\\build', env: { PATH: 'x' }, powershell: 'pwsh.exe' });
  assert.equal(spec.command, 'pwsh.exe');
  assert.deepEqual(spec.args, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', plan.script]);
  assert.equal(spec.env.TEMP, 'D:\\tmp\\build');
  assert.equal(spec.env.TMP, 'D:\\tmp\\build');
  assert.equal(spec.cwd, 'C:\\fw');

  const macDir = path.join('/fw');
  const mac = buildCommand({
    plan: buildPlan({ platform: 'darwin', firmwareDir: macDir }), platform: 'darwin', tempDir: '/tmp/b', env: {},
  });
  assert.equal(mac.command, 'bash');
  assert.deepEqual(mac.args, [path.join(macDir, 'build-mac.sh')]);
});

test('readFwVersion：从 fw_version.h 读版本（本地构建的期望 fw=）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protorig-fwv-'));
  fs.writeFileSync(path.join(dir, 'fw_version.h'), '#define PROTORIG_FW_VERSION_STR    "1.7.2"\n');
  assert.equal(readFwVersion({ firmwareDir: dir }), '1.7.2');
  assert.equal(readFwVersion({ firmwareDir: path.join(dir, 'nope') }), '');
});

test('build + flash：一次调用完成编译与烧录，回报 size/sha256 与期望版本', async () => {
  const pkg = packageDir();
  const firmwareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'protorig-fwproj-'));
  fs.writeFileSync(path.join(firmwareDir, 'fw_version.h'), '#define PROTORIG_FW_VERSION_STR "1.8.0"\n');
  const builtBin = path.join(firmwareDir, 'build', 'build_out', 'protorig_m2_bl616.bin');
  fs.mkdirSync(path.dirname(builtBin), { recursive: true });
  fs.writeFileSync(builtBin, Buffer.from('built-image'));
  const flash = fakeFlash();
  const buildCalls = [];
  const fw = new FirmwareService({
    panel: panelV17(),
    flash,
    logger: silent,
    pluginDir: pkg,
    backupRoot: path.join(pkg, 'backups'),
    env: {},
    firmwareDir,
    async buildFn(options) {
      buildCalls.push(options);
      return {
        ok: true, bin: builtBin, size: 11, sha256: sha256(Buffer.from('built-image')), seconds: 3.5, logTail: 'BUILD OK', error: '',
      };
    },
  });
  const result = await fw.buildAndFlash({});
  assert.equal(result.ok, true);
  assert.equal(buildCalls.length, 1);
  assert.equal(buildCalls[0].firmwareDir, firmwareDir);
  assert.match(buildCalls[0].tempDir, /build-temp$/, '构建用插件数据目录当 TEMP，不用宿主 TEMP');
  assert.equal(result.build.size, 11);
  assert.equal(result.build.sha256, sha256(Buffer.from('built-image')));
  assert.equal(result.expectedVersion, '1.8.0', '本地构建用 fw_version.h 当期望版本');
  assert.equal(flash.calls.length, 1);
  assert.equal(flash.calls[0].bin, builtBin);
  assert.equal(result.buildLogTail, 'BUILD OK');
});

test('build 失败：直接返回 build-failed，不碰烧录（不把失败说成"没进下载模式"）', async () => {
  const pkg = packageDir();
  const flash = fakeFlash();
  const fw = new FirmwareService({
    panel: panelV17(),
    flash,
    logger: silent,
    pluginDir: pkg,
    backupRoot: path.join(pkg, 'backups'),
    env: {},
    async buildFn() {
      return { ok: false, error: '固件编译失败（exit=2）', logTail: 'make: *** [all] Error 2' };
    },
  });
  const result = await fw.buildAndFlash({});
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'build-failed');
  assert.equal(result.stage, 'build');
  assert.match(result.error, /编译失败/);
  assert.equal(flash.calls.length, 0, '编译失败不能碰设备');
});

/* -------------------------------------------------------- P1-2 烧后核对 */

test('waitBoot：拨 SW2 后回连，fw/build 与烧入项一致 → bootVerified', async () => {
  const pkg = packageDir();
  const fw = service({ pluginDir: pkg, panel: panelV17() });
  const boot = await fw.waitBoot({
    expected: { version: '1.7.2', build: 'Dec  4 2026 07:49:26' },
    timeoutMs: 1500,
    pollMs: 50,
    useProbe: false,
  });
  assert.equal(boot.ok, true);
  assert.equal(boot.bootVerified, true);
  assert.equal(boot.observedFw, '1.7.2');
  assert.equal(boot.observedBuild, 'Dec  4 2026 07:49:26');
  assert.equal(boot.source, 'panel');
  assert.deepEqual(boot.verifiedFields.sort(), ['build', 'fw=1.7.2'].sort());
});

test('waitBoot：回连了但版本/构建时间不对 → ok 但 bootVerified=false', async () => {
  const pkg = packageDir();
  const fw = service({ pluginDir: pkg, panel: panelV17('1.6.0', 'Nov 15 2026 14:16') });
  const boot = await fw.waitBoot({
    expected: { version: '1.7.2', build: 'Dec  4 2026 07:49:26' },
    timeoutMs: 1200,
    pollMs: 50,
    useProbe: false,
  });
  assert.equal(boot.ok, true);
  assert.equal(boot.bootVerified, false);
  assert.match(boot.observedFw, /1\.6\.0/);
});

test('waitBoot：一直没回连 → ok:false，提示拨 SW2', async () => {
  const pkg = packageDir();
  const fw = service({
    pluginDir: pkg,
    panel: { stateForApi: () => ({ connected: false }) },
  });
  const boot = await fw.waitBoot({ expected: { version: '1.7.2' }, timeoutMs: 1000, pollMs: 100, useProbe: false });
  assert.equal(boot.ok, false);
  assert.match(boot.error, /SW2/);
});

/* ------------------------------------------------------ enter-download 动作 */

test('enterDownload：后端只进下载模式，不写 flash；transcript 透传', async () => {
  const pkg = packageDir();
  const flash = fakeFlash();
  flash.enterDownloadMode = async () => ({
    ok: true,
    stage: 'wait-rom',
    failureKind: '',
    error: '',
    romPort: 'COM7',
    transcript: ['probe(1): COM8 adminid=B2083D', 'romport: COM7'],
  });
  const fw = service({ pluginDir: pkg, panel: panelV17(), flash });
  const entered = await fw.enterDownload();
  assert.equal(entered.ok, true);
  assert.equal(entered.romPort, 'COM7');
  assert.equal(flash.calls.length, 0, '不烧录');
  assert.ok(entered.transcript.some((line) => /romport/.test(line)));
});
