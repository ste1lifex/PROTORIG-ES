/*
 * download-mode.test.mjs —— 进 ROM 下载模式（2026-12-04 · 0.4.25 · P0-1）
 *
 * 锁住三件事（都是 2026-12-04 真机暴露的）：
 *   1. ROM 口判据：Bouffalo VID 349B **且没有 MI_00**（应用口带 MI_00）；
 *      或"应用口消失 + 剩下的唯一手表口"（macOS 没有 pnpId）；
 *   2. suspend 之后先 probe shell：**没有回执就不发 reboot uart**，失败归因为
 *      no-shell-reply（"命令没回执"），而不是 no-rom-port（"口没出现"）；
 *   3. reboot uart 重试：第一次无效、第二次成功是常态；全失败才 no-rom-port，
 *      并且消息里必须有 SW3/SW1 手工步骤 + 最后一次串口记录。
 *
 * 全部注入替身：不碰真串口、不真的 reboot。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DOWNLOAD_DEFAULTS, MANUAL_DOWNLOAD_STEPS, classifyPort, describePorts, enterDownloadMode,
  findRomPort, hasAppInterface, normalizePorts,
} from '../src/download-mode.mjs';

const APP = {
  path: 'COM8', vendorId: '349b', productId: '6160', pnpId: 'USB\\VID_349B&PID_6160&MI_00\\6&1',
};
const ROM = {
  path: 'COM7', vendorId: '349b', productId: '6160', pnpId: 'USB\\VID_349B&PID_6160\\6&2',
};
const OTHER = { path: 'COM3', vendorId: '0403', productId: '6001', pnpId: 'USB\\VID_0403&PID_6001\\x' };

const fast = {
  probeTimeoutMs: 20,
  probeAttempts: 1,
  rebootAttempts: 3,
  rebootGapMs: 5,
  romWaitMs: 30,
  pollMs: 5,
  settleMs: 0,
  sleepFn: async () => {},
};

/* ---------------------------------------------------------------- 纯判据 */

test('端口角色：应用口带 MI_00，ROM 口不带，无关设备排除', () => {
  assert.equal(hasAppInterface(APP), true);
  assert.equal(hasAppInterface(ROM), false);
  assert.equal(classifyPort(APP, 'win32'), 'app');
  assert.equal(classifyPort(ROM, 'win32'), 'rom');
  assert.equal(classifyPort(OTHER, 'win32'), 'other');
  assert.equal(describePorts([APP, ROM, OTHER], 'win32'), 'COM8:app COM7:rom COM3:other');
  assert.equal(describePorts([], 'win32'), '（没有串口）');
});

test('findRomPort（Windows）：只认 Bouffalo + 无 MI_00；多个下载口不猜', () => {
  assert.deepEqual(
    findRomPort({ ports: [APP, ROM, OTHER], appPort: 'COM8', platform: 'win32' }),
    { port: 'COM7', reason: 'vid-349b-no-mi00', error: '' },
  );
  /* 应用口还在、没有第二个口 → 还没进下载模式 */
  assert.equal(findRomPort({ ports: [APP], appPort: 'COM8', platform: 'win32' }).port, '');
  /* 两个都不带 MI_00 的 Bouffalo 口 → 不能猜 */
  const two = findRomPort({
    ports: [ROM, { ...ROM, path: 'COM9' }], appPort: 'COM8', platform: 'win32',
  });
  assert.equal(two.port, '');
  assert.match(two.error, /多个下载模式端口/);
});

test('findRomPort：下载口 PID 与应用口不同也认（flash.ps1 也只按 VID 349B 认口）', () => {
  const romOtherPid = { path: 'COM6', vendorId: '349b', productId: '6161', pnpId: 'USB\\VID_349B&PID_6161\\6&3' };
  assert.equal(
    findRomPort({ ports: [APP, romOtherPid], appPort: 'COM8', platform: 'win32' }).port,
    'COM6',
    'ROM 模式描述符（Bouffalo CDC DEMO）可能不是 PID 6160',
  );
});

test('findRomPort（macOS）：应用口消失 + 剩下唯一手表口；路径不变要 seenGone', () => {
  const macApp = { path: '/dev/cu.usbmodemAPP' };
  const macRom = { path: '/dev/cu.usbmodemROM' };
  assert.equal(findRomPort({ ports: [macRom], appPort: macApp.path, platform: 'darwin' }).reason, 'app-port-gone');
  assert.equal(findRomPort({ ports: [macApp], appPort: macApp.path, platform: 'darwin' }).port, '');
  assert.equal(
    findRomPort({ ports: [macApp], appPort: macApp.path, platform: 'darwin', seenGone: true }).reason,
    'reenumerated-same-path',
  );
});

test('normalizePorts 接受字符串（macOS 后端只给路径）', () => {
  const ports = normalizePorts(['/dev/cu.a', { path: '/dev/cu.b' }]);
  assert.deepEqual(ports.map((port) => port.path), ['/dev/cu.a', '/dev/cu.b']);
  assert.deepEqual(normalizePorts(null), []);
});

/* ------------------------------------------------------ 流程（注入替身） */

test('probe 没回执：不发 reboot uart，归因 no-shell-reply（不是"口没出现"）', async () => {
  let rebootSent = 0;
  const result = await enterDownloadMode({
    appPort: 'COM8',
    platform: 'win32',
    ...fast,
    listPortsFn: async () => [APP],
    probeShellFn: async () => ({ ok: false, error: '超时' }),
    sendRebootFn: async () => { rebootSent += 1; return { ok: true }; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'no-shell-reply');
  assert.equal(rebootSent, 0, '没有回执时不能发 reboot uart');
  assert.match(result.error, /命令没被 shell 收下/);
  assert.match(result.error, /SW3/);
  assert.ok(result.transcript.some((line) => /^probe\(1\).*无回执/.test(line)), 'transcript 记录探活结果');
});

test('第一次 reboot uart 无效、第二次成功 → ok，attempts=2，transcript 两条 reboot', async () => {
  let reboots = 0;
  const result = await enterDownloadMode({
    appPort: 'COM8',
    platform: 'win32',
    ...fast,
    /* 第 1 次 reboot 之后板子还停在应用口；第 2 次之后 ROM 口才出现 */
    listPortsFn: async () => (reboots >= 2 ? [ROM] : [APP]),
    probeShellFn: async () => ({ ok: true, adminId: 'B2083D', fw: '1.7.2' }),
    sendRebootFn: async () => { reboots += 1; return { ok: true }; },
  });
  assert.equal(result.ok, true);
  assert.equal(result.romPort, 'COM7');
  assert.equal(result.reason, 'vid-349b-no-mi00');
  assert.equal(result.attempts, 2);
  assert.equal(result.failureKind, '');
  assert.equal(reboots, 2);
  assert.ok(result.transcript.some((line) => /^reboot\(1\)/.test(line)));
  assert.ok(result.transcript.some((line) => /^reboot\(2\)/.test(line)));
  assert.ok(result.transcript.some((line) => /^romport: COM7/.test(line)));
  assert.equal(result.probe.adminId, 'B2083D', 'probe 结果留给调用方（adminid 里有 fw/board）');
});

test('reboot 全失败 → no-rom-port，带 SW3/SW1 手工步骤与最后一次串口记录', async () => {
  let reboots = 0;
  const result = await enterDownloadMode({
    appPort: 'COM8',
    platform: 'win32',
    ...fast,
    listPortsFn: async () => [APP],
    probeShellFn: async () => ({ ok: true, adminId: 'B2083D' }),
    sendRebootFn: async () => { reboots += 1; return { ok: true }; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'no-rom-port');
  assert.equal(reboots, DOWNLOAD_DEFAULTS.rebootAttempts);
  assert.match(result.error, /SW3/);
  assert.match(result.error, /最后一次串口记录/);
  assert.ok(result.transcript.some((line) => /^wait-rom\(1\)/.test(line)));
  assert.ok(result.error.includes(MANUAL_DOWNLOAD_STEPS), '手工步骤文案与常量一致（Windows/macOS 同一句）');
});

test('没有应用口 → no-app-port（板子已在下载模式时应传 romPort，不该调这里）', async () => {
  const result = await enterDownloadMode({ appPort: '', platform: 'win32', ...fast });
  assert.equal(result.ok, false);
  assert.equal(result.failureKind, 'no-app-port');
  assert.match(result.error, /romPort/);
});

test('reboot 发送本身失败也继续等口（口被占时仍可能在下载模式）', async () => {
  const result = await enterDownloadMode({
    appPort: 'COM8',
    platform: 'win32',
    ...fast,
    listPortsFn: async () => [ROM],
    probeShellFn: async () => ({ ok: true, adminId: 'B2083D' }),
    sendRebootFn: async () => ({ ok: false, error: 'Access denied' }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.romPort, 'COM7');
  assert.ok(result.transcript.some((line) => /发送失败/.test(line)));
});
