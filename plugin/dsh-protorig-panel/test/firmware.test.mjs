/*
 * firmware.test.mjs —— 固件清单 / 板型推断 / 门禁（2026-12-03 · W2）
 *
 * 这一层的错误代价是"把 1.6 固件烧进 1.7 板"（时间/闹钟乱跳，看起来像板坏），
 * 所以每个判据都单测：板型来源（自报 vs 1.6 推断）、board 与 imu 矛盾、跨板拒绝、
 * sha256 不符拒绝、备份目录命名、以及 install 是否真的把 backupDir/verifyRead 传下去。
 */
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  BACKUP_APP_FILE, boardLabel, checkFlash, deviceBoard, itemsForBoard, loadManifest,
  normalizeBoard, normalizeItem, selectItem, verifyItem, backupDirName, compareVersion,
} from '../src/firmware.mjs';
import { parseAdminLine } from '../src/device-id.mjs';
import { FirmwareService } from '../src/firmware-service.mjs';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function tmpPluginDir({ bins = { 'firmware/v17.bin': Buffer.from('v17-image') }, items = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protorig-fw-'));
  fs.mkdirSync(path.join(dir, 'firmware'), { recursive: true });
  for (const [rel, buf] of Object.entries(bins)) {
    fs.writeFileSync(path.join(dir, rel), buf);
  }
  const defaultItems = items ?? Object.entries(bins).map(([rel, buf]) => ({
    board: rel.includes('v16') ? 'v16' : 'v17',
    version: rel.includes('v16') ? '1.6.0' : '1.7.0',
    file: rel,
    sha256: sha256(buf),
    size: buf.length,
  }));
  fs.writeFileSync(path.join(dir, 'firmware-manifest.json'), JSON.stringify({ schema: 1, items: defaultItems }, null, 2));
  return dir;
}

/* ------------------------------------------------------------------ adminid 解析 */

test('adminid 解析出 board/imu，build 不会把后面的字段吞进去', () => {
  const parsed = parseAdminLine(
    'admin=B2083D chip=7488A8C784A70000 board=v17 imu=lis2dw12 fw=1.7.0 build=Dec  3 2026 07:39:58',
  );
  assert.equal(parsed.board, 'v17');
  assert.equal(parsed.imu, 'lis2dw12');
  assert.equal(parsed.fw, '1.7.0');
  assert.equal(parsed.build, 'Dec  3 2026 07:39:58', 'build 必须只到行尾前，不含空串');
});

test('旧固件（1.6 线）没有 board/imu，解析成空串而不是猜', () => {
  const parsed = parseAdminLine('admin=2BEA4E chip=0000000000000000 fw=1.6.0 build=Nov 15 2026 14:16');
  assert.equal(parsed.board, '');
  assert.equal(parsed.imu, '');
  assert.equal(parsed.fw, '1.6.0');
});

/* ------------------------------------------------------------------ 板型推断 */

test('normalizeBoard 接受 v17/V1.7/17，拒绝别的', () => {
  for (const value of ['v17', 'V17', 'V1.7', '1.7', '17', 17]) {
    assert.equal(normalizeBoard(value), 'v17', `${value} 应识别为 v17`);
  }
  assert.equal(normalizeBoard('v18'), '');
  assert.equal(normalizeBoard(''), '');
  assert.equal(normalizeBoard(null), '');
  assert.equal(boardLabel('v16'), 'V1.6');
});

test('板型来源：固件自报优先；1.6 线按 fw=1.6.x 推断；1.7 无 board 字段不猜', () => {
  const reported = deviceBoard({ board: 'v17', imu: 'lis2dw12', fw: '1.7.0' });
  assert.equal(reported.board, 'v17');
  assert.equal(reported.source, 'reported');
  assert.equal(reported.mismatch, '');

  const legacy16 = deviceBoard({ board: '', imu: '', fw: '1.6.0' });
  assert.equal(legacy16.board, 'v16');
  assert.equal(legacy16.source, 'inferred');

  const legacy17 = deviceBoard({ board: '', imu: '', fw: '1.7.0' });
  assert.equal(legacy17.board, '', '2026-12-03 之前的 1.7 构建不能推成 v16');
  assert.equal(legacy17.source, 'unknown');
});

test('board 与 imu 矛盾要被标出来（编 v17 但读不到 U5 / 编 v16 但 U5 在应答）', () => {
  assert.equal(deviceBoard({ board: 'v17', imu: 'none' }).mismatch, 'board-v17-no-imu');
  assert.equal(deviceBoard({ board: 'v16', imu: 'lis2dw12' }).mismatch, 'board-v16-has-imu');
  assert.equal(deviceBoard({ board: 'v16', imu: '' }).mismatch, '', '旧固件没报 imu，不算矛盾');
});

/* ------------------------------------------------------------------ 清单 */

test('清单：正常解析；坏 JSON / 缺字段 / 缺文件都要说清原因', () => {
  const dir = tmpPluginDir();
  const ok = loadManifest({ dir });
  assert.equal(ok.ok, true);
  assert.equal(ok.items.length, 1);
  assert.equal(ok.items[0].board, 'v17');

  const bad = tmpPluginDir();
  fs.writeFileSync(path.join(bad, 'firmware-manifest.json'), '{oops');
  const badResult = loadManifest({ dir: bad });
  assert.equal(badResult.ok, false);
  assert.match(badResult.error, /JSON/);

  const empty = tmpPluginDir();
  fs.writeFileSync(path.join(empty, 'firmware-manifest.json'), JSON.stringify({ items: [{ board: 'v9', version: 'x' }] }));
  const emptyResult = loadManifest({ dir: empty });
  assert.equal(emptyResult.ok, false);
  assert.match(emptyResult.error, /第 1 条/);

  assert.equal(loadManifest({ dir: path.join(dir, 'nope') }).ok, false);
});

test('normalizeItem 拒绝非法 sha256 / 板型 / 缺字段', () => {
  assert.equal(normalizeItem({ board: 'v17', version: '1.7.0', file: 'a.bin', sha256: 'xx' }), null);
  assert.equal(normalizeItem({ board: 'v9', version: '1.7.0', file: 'a.bin', sha256: 'a'.repeat(64) }), null);
  assert.equal(normalizeItem({ board: 'v17', version: '', file: 'a.bin', sha256: 'a'.repeat(64) }), null);
  assert.ok(normalizeItem({ board: 'v17', version: '1.7.0', file: 'a.bin', sha256: 'a'.repeat(64) }));
});

test('选型：默认最新；指定版本精确匹配；找不到给建议', () => {
  const items = [
    { board: 'v17', version: '1.7.0', file: 'a.bin', sha256: 'a'.repeat(64) },
    { board: 'v17', version: '1.7.10', file: 'b.bin', sha256: 'b'.repeat(64) },
    { board: 'v16', version: '1.6.0', file: 'c.bin', sha256: 'c'.repeat(64) },
  ];
  assert.equal(compareVersion('1.7.10', '1.7.9') > 0, true);
  assert.equal(itemsForBoard(items, 'v17').length, 2);
  assert.equal(selectItem({ items, board: 'v17' }).item.version, '1.7.10');
  assert.equal(selectItem({ items, board: 'v17', version: '1.7.0' }).item.version, '1.7.0');
  const missing = selectItem({ items, board: 'v17', version: '9.9.9' });
  assert.equal(missing.ok, false);
  assert.match(missing.suggestion, /1\.7\.10/);
  const noBoard = selectItem({ items, board: '', version: '' });
  assert.equal(noBoard.ok, false);
});

/* ------------------------------------------------------------------ 门禁 / 校验 */

test('门禁：同板放行；跨板拒绝并说清为什么；板型未知/矛盾一律拒绝', () => {
  const item17 = { board: 'v17', version: '1.7.0' };
  const item16 = { board: 'v16', version: '1.6.0' };
  assert.equal(checkFlash({ device: { board: 'v17' }, item: item17 }).ok, true);
  const cross = checkFlash({ device: { board: 'v17' }, item: item16 });
  assert.equal(cross.ok, false);
  assert.match(cross.error, /跨板型/);
  assert.match(cross.suggestion, /RTC/);

  const unknown = checkFlash({ device: { board: '' }, item: item17 });
  assert.equal(unknown.ok, false);

  const mismatch = checkFlash({ device: { board: 'v17', mismatch: 'board-v17-no-imu' }, item: item17 });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /对不上/);
});

test('bin 校验：sha256/大小不符都拒绝', () => {
  const dir = tmpPluginDir();
  const items = loadManifest({ dir }).items;
  assert.equal(verifyItem({ item: items[0], baseDir: dir }).ok, true);

  const tampered = { ...items[0], sha256: 'b'.repeat(64) };
  const bad = verifyItem({ item: tampered, baseDir: dir });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /sha256/);

  const wrongSize = { ...items[0], size: 1 };
  assert.equal(verifyItem({ item: wrongSize, baseDir: dir }).ok, false);
  assert.equal(verifyItem({ item: { ...items[0], file: 'firmware/nope.bin' }, baseDir: dir }).ok, false);
});

test('备份目录名按时间可排序，且不含非法字符', () => {
  const name = backupDirName({ at: new Date(2026, 11, 3, 7, 45, 9), board: 'v17', version: '1.7.0' });
  assert.equal(name, '20261203-074509-v17-1.7.0');
  assert.equal(BACKUP_APP_FILE, 'app-image.bin');
});

/* ------------------------------------------------------------------ 编排层（假后端） */

function fakePanel(state) {
  return { stateForApi: () => state };
}

function fakeFlash({ ok = true, failureKind = '', error = '' } = {}) {
  const calls = [];
  const service = {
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
        ok, stage: ok ? 'done' : 'verify', failureKind, seconds: 3, sha8: 'deadbeef',
        size: 9, romPort: '', verifyRead: opts.verifyRead === true, error: ok ? '' : error,
      };
      job.finished = Promise.resolve();
      this.job = job;
      return { ok: true, jobId: `job-${calls.length}` };
    },
  };
  return { service, calls };
}

test('install：板型对得上才启动；backupDir/verifyRead 必须传下去', async () => {
  const dir = tmpPluginDir();
  const { service: flash, calls } = fakeFlash({ ok: true });
  const fw = new FirmwareService({
    panel: fakePanel({
      connected: true, port: 'COM8', firmwareBoard: 'v17', firmwareImu: 'lis2dw12',
      firmwareVersion: '1.7.0', device: { id: 'B2083D' },
    }),
    flash,
    logger: { info() {}, warn() {} },
    pluginDir: dir,
    backupRoot: path.join(dir, 'backups'),
  });
  const result = await fw.install({ version: '1.7.0' });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.verifyRead, true);
  /* 烧前备份 = 已知良好镜像落到备份目录（不是 -BackupDir 交给烧录脚本：
   * ROM 工具一次调用只能一个操作，见 firmware.mjs 的说明）。 */
  assert.ok(result.backup?.dir, '要有备份目录');
  assert.match(result.backup.dir, /backups[\\/]2026/);
  assert.ok(fs.existsSync(path.join(result.backup.dir, BACKUP_APP_FILE)), '备份镜像要落盘');
  assert.equal(result.item.board, 'v17');
});

test('install：跨板型在启动烧录前就被拒绝（一次 start 都不该发生）', async () => {
  const dir = tmpPluginDir({ bins: { 'firmware/v17.bin': Buffer.from('v17-image') } });
  const { service: flash, calls } = fakeFlash({ ok: true });
  const fw = new FirmwareService({
    panel: fakePanel({
      connected: true, firmwareBoard: 'v16', firmwareImu: '',
      firmwareVersion: '1.6.0', device: { id: 'AAAAAA' },
    }),
    flash,
    logger: { info() {}, warn() {} },
    pluginDir: dir,
    backupRoot: path.join(dir, 'backups'),
  });
  // 这块板是 v16，清单里只有 v17 → plan 就失败
  const result = await fw.install({ version: '1.7.0' });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0, '被拒绝时不能碰串口');
  assert.match(result.error, /V1\.6/);
});

test('install：写后校验失败 → 自动用烧前备份回滚一次', async () => {
  const dir = tmpPluginDir();
  const backupRoot = path.join(dir, 'backups');
  fs.mkdirSync(backupRoot, { recursive: true });
  const backupDir = path.join(backupRoot, backupDirName({ at: new Date(2026, 11, 3, 8, 0, 0), board: 'v17', version: '1.7.0' }));
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(backupDir, BACKUP_APP_FILE), Buffer.from('old-app'));

  /* 第一次 start 返回失败（verify-failed），第二次（回滚）成功。 */
  let n = 0;
  const calls = [];
  const flash = {
    supported: true,
    job: null,
    view() {
      const job = this.job ?? {};
      return {
        ok: job.ok === true, stage: job.stage ?? 'idle', running: false, bin: job.bin ?? '',
        size: 0, sha8: '', seconds: 1, needsPowerCycle: false, romPort: '',
        failureKind: job.failureKind ?? '', error: job.error ?? '', logTail: '',
      };
    },
    async start(bin, opts = {}) {
      n += 1;
      calls.push({ bin, opts, n });
      const job = n === 1
        ? { ok: false, stage: 'verify', failureKind: 'verify-failed', seconds: 2, sha8: 'x', verifyRead: true, error: 'verify mismatch' }
        : { ok: true, stage: 'done', failureKind: '', seconds: 2, sha8: 'y', verifyRead: true, error: '' };
      job.finished = Promise.resolve();
      this.job = job;
      return { ok: true, jobId: `job-${n}` };
    },
  };
  const fw = new FirmwareService({
    panel: fakePanel({
      connected: true, firmwareBoard: 'v17', firmwareImu: 'lis2dw12',
      firmwareVersion: '1.7.0', device: { id: 'B2083D' },
    }),
    flash,
    logger: { info() {}, warn() {} },
    pluginDir: dir,
    backupRoot,
    now: () => new Date(2026, 11, 3, 8, 0, 0),
  });
  const result = await fw.install({ version: '1.7.0' });
  assert.equal(result.ok, false);
  assert.equal(result.rollback.attempted, true);
  assert.equal(result.rollback.ok, true);
  assert.equal(calls.length, 2, '第二次应是回滚');
  assert.equal(calls[1].bin, path.join(backupDir, BACKUP_APP_FILE));
  assert.match(result.error, /自动回滚/);
});

test('installLocalBin：清单外 bin 不给 board 就拒绝；给了 board 且与设备不符也拒绝', async () => {
  const dir = tmpPluginDir();
  const localBin = path.join(dir, 'local-build.bin');
  fs.writeFileSync(localBin, Buffer.from('my local build'));
  const { service: flash, calls } = fakeFlash({ ok: true });
  const panel = { connected: true, firmwareBoard: 'v17', firmwareImu: 'lis2dw12', firmwareVersion: '1.7.0', device: { id: 'B2083D' } };
  const fw = new FirmwareService({
    panel: fakePanel(panel), flash, logger: { info() {}, warn() {} }, pluginDir: dir, backupRoot: path.join(dir, 'b'),
  });
  const noBoard = await fw.installLocalBin({ bin: localBin });
  assert.equal(noBoard.ok, false);
  assert.match(noBoard.suggestion, /board=/);

  const wrongBoard = await fw.installLocalBin({ bin: localBin, board: 'v16' });
  assert.equal(wrongBoard.ok, false);
  assert.match(wrongBoard.error, /跨板型|v17/);

  const ok = await fw.installLocalBin({ bin: localBin, board: 'v17' });
  assert.equal(ok.ok, true);
  assert.equal(calls.length, 1);
});

test('installLocalBin：清单内 bin（sha256 命中）自动绑定板型', async () => {
  const dir = tmpPluginDir();
  const manifest = loadManifest({ dir });
  const item = manifest.items[0];
  const bin = path.join(dir, item.file);
  const { service: flash, calls } = fakeFlash({ ok: true });
  const fw = new FirmwareService({
    panel: fakePanel({ connected: true, firmwareBoard: 'v17', firmwareImu: 'lis2dw12', firmwareVersion: '1.7.0' }),
    flash, logger: { info() {}, warn() {} }, pluginDir: dir, backupRoot: path.join(dir, 'b'),
  });
  const ok = await fw.installLocalBin({ bin });
  assert.equal(ok.ok, true);
  assert.equal(calls[0].bin, bin);
});
