/*
 * flash-failure.test.mjs —— 烧录失败归因（classifyFlashFailure）与两个后端的失败路径
 *
 * 背景（2026-12-01 真机）：BLFlashCommand 在 SDK 的 log 目录上抛 PermissionError，
 * flash.ps1 打 `FLASH FAILED (exit=2)` + 两条"板子没进下载模式 / 端口错"的通用猜测；
 * 插件又把失败 stage 一律改成 error —— 真因被猜测盖住。这里锁住：
 *   1) 归因按原始输出走（tool-crash / no-rom-port / verify-failed / unknown）；
 *   2) Windows（FlashService）与 macOS（MacFlashService）两端同构；
 *   3) 失败阶段保留在 stage 里，不再一律 error。
 */
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  FlashService, classifyFlashFailure, exitCodeOfText,
} from '../src/flash.mjs';
import { MacFlashService } from '../src/flash-mac.mjs';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

/* ---------------------------------------------------------------- 纯逻辑 */

test('exitCodeOfText：识别 flash.ps1 的 exit=N', () => {
  assert.equal(exitCodeOfText('FLASH FAILED (exit=2)'), 2);
  assert.equal(exitCodeOfText('FLASH OK'), null);
  assert.equal(exitCodeOfText(''), null);
});

test('归因：等不到 ROM 下载口 → no-rom-port，阶段保留在 wait-rom', () => {
  const failure = classifyFlashFailure({
    lines: [
      "[1/3] 'reboot uart' -> COM8",
      '      waiting for the download-mode port to appear...',
      'No new port appeared in 25 s.',
      '  Ports now : COM8',
    ],
    error: 'No new port appeared in 25 s.',
  });
  assert.equal(failure.kind, 'no-rom-port');
  assert.equal(failure.stage, 'wait-rom');
  assert.match(failure.message, /没找到 ROM 下载口/);
});

test('归因：工具在写入阶段崩溃（有 ROM 口 + traceback）→ tool-crash，阶段 flash', () => {
  const failure = classifyFlashFailure({
    lines: [
      'romport: COM5',
      '[2/3] Flashing to COM5 ...',
      'Traceback (most recent call last):',
      "PermissionError: [WinError 5] Access is denied: 'log'",
      'FLASH FAILED (exit=2)',
      'Common causes:',
      '  - board is not in download mode: use -AppPort COM8, or hold SW3 + tap SW1',
    ],
    error: 'FLASH FAILED (exit=2)',
  });
  assert.equal(failure.kind, 'tool-crash');
  assert.equal(failure.stage, 'flash');
  assert.match(failure.message, /exit=2/);
  assert.match(failure.message, /logTail/);
  assert.doesNotMatch(failure.message, /board is not in download mode/);
});

test('归因：脚本环境错误（Missing，无退出码）→ unknown，保留原始文案', () => {
  const failure = classifyFlashFailure({
    lines: ['Missing: /sdk/tools/bflb_tools/BLFlashCommand.exe'],
    error: 'Missing: /sdk/tools/bflb_tools/BLFlashCommand.exe',
  });
  /* flash.ps1 的 Missing 分支直接 exit 1，插件看不到退出码 —— 不硬猜，
   * 保持 unknown + 原始文案（以前会附上两条"没进下载模式/端口错"的猜测）。 */
  assert.equal(failure.kind, 'unknown');
  assert.equal(failure.stage, 'error');
  assert.equal(failure.message, 'Missing: /sdk/tools/bflb_tools/BLFlashCommand.exe');
});

test('归因：写入完成但校验失败 → verify-failed，阶段 verify', () => {
  const failure = classifyFlashFailure({
    lines: ['romport: COM5', '[2/3] Flashing to COM5 ...', 'Verify failed: CRC mismatch'],
    error: 'Verify failed: CRC mismatch',
  });
  assert.equal(failure.kind, 'verify-failed');
  assert.equal(failure.stage, 'verify');
  assert.match(failure.message, /校验失败/);
});

test('归因：有 ROM 口、没有崩溃特征、非 0 退出 → unknown（保留原始文案，不编猜测）', () => {
  const failure = classifyFlashFailure({
    lines: ['romport: COM5', '[2/3] Flashing to COM5 ...'],
    error: 'FLASH FAILED (exit=1)',
  });
  assert.equal(failure.kind, 'unknown');
  assert.equal(failure.stage, 'flash');
  assert.match(failure.message, /exit=1/);
});

test('归因：取消/超时保持原本文案，不被改写成"板子/端口"问题', () => {
  for (const raw of ['调用方取消', '烧录超时（>120s）']) {
    const failure = classifyFlashFailure({ lines: ['romport: COM5'], error: raw });
    assert.equal(failure.kind, 'unknown');
    assert.equal(failure.stage, 'error');
    assert.equal(failure.message, raw);
  }
});

/* ------------------------------------------------------ Windows 后端（替身） */

function tmpWindowsFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protorig-winflash-'));
  const script = path.join(dir, 'flash.ps1');
  fs.writeFileSync(script, '# fake flash.ps1 for tests\n');
  const bin = path.join(dir, 'demo_bl616.bin');
  fs.writeFileSync(bin, Buffer.from('PROTORIG-FW'));
  return { dir, script, bin };
}

function fakePowershell(lines, exit = 0) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.pid = process.pid; // 活着，避免"进程消失"分支先触发
    child.unref = () => {};
    child.kill = () => {};
    setTimeout(() => {
      fs.appendFileSync(options.logFile, `${lines.join('\r\n')}\r\n`);
      if (exit !== 0) child.emit('exit', exit);
    }, 5);
    return child;
  };
}

test('Windows 后端：BLFlashCommand 崩溃时 stage 不再是 error，归因 tool-crash，原始 logTail 保留', async () => {
  const fx = tmpWindowsFixture();
  const lines = [
    "[1/3] 'reboot uart' -> COM8",
    '      romport: COM5 (appeared after 800 ms)',
    '[2/3] Flashing to COM5 ...',
    'Traceback (most recent call last):',
    "PermissionError: [WinError 5] Access is denied: 'log'",
    'FLASH FAILED (exit=2)',
    'Common causes:',
    '  - board is not in download mode: use -AppPort COM8, or hold SW3 + tap SW1',
    "  - wrong port: -Port COMx (download mode shows as 'Bouffalo CDC DEMO')",
  ];
  let resumed = 0;
  let suspended = 0;
  const service = new FlashService({
    panel: {
      stateForApi: () => ({ connected: true, port: 'COM8' }),
      resolveFlashTarget: async () => ({ mode: 'app', port: 'COM8' }),
      suspendForFlash: async () => { suspended += 1; return 'COM8'; },
      resumeAfterFlash() { resumed += 1; },
    },
    logger: silent,
    scriptPath: fx.script,
    spawnFn: fakePowershell(lines, 0),
    platform: 'win32',
    /* 进下载模式由插件自己做（download-mode.mjs）；这里只测 flash.ps1 阶段的归因 */
    enterDownloadFn: async ({ appPort }) => ({
      ok: true,
      romPort: 'COM5',
      reason: 'vid-349b-no-mi00',
      attempts: 1,
      transcript: [`probe(1): ${appPort} adminid=B2083D`, 'romport: COM5（vid-349b-no-mi00，第 1 次 reboot 后 800 ms）'],
    }),
  });
  try {
    const started = await service.start(fx.bin, {});
    assert.equal(started.ok, true);
    await service.job.finished;
    const view = service.view();
    assert.equal(view.ok, false);
    assert.equal(suspended, 1, '进下载模式前必须让出串口');
    assert.equal(view.failureKind, 'tool-crash', '真因是烧录器崩溃，不是"没进下载模式"');
    assert.equal(view.stage, 'flash', '失败阶段要保留（以前一律 error）');
    assert.match(view.error, /exit=2/);
    assert.doesNotMatch(view.error, /board is not in download mode/);
    assert.equal(resumed, 1, '失败后恢复面板链路');
    assert.ok(view.logTail.includes('PermissionError'), 'logTail 保留最后几行原始输出');
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('Windows 后端：flash.ps1 只吃 -Port（进下载模式已由插件完成，不再 -AppPort）', async () => {
  const fx = tmpWindowsFixture();
  const seen = [];
  const spawnFn = (command, args, options) => {
    seen.push({ command, args });
    const child = new EventEmitter();
    child.pid = process.pid;
    child.unref = () => {};
    child.kill = () => {};
    setTimeout(() => {
      fs.appendFileSync(options.logFile, 'romport: COM5\r\n[2/3] Flashing to COM5 ...\r\nFLASH OK\r\n');
    }, 5);
    return child;
  };
  const service = new FlashService({
    panel: {
      stateForApi: () => ({ connected: true, port: 'COM8' }),
      resolveFlashTarget: async () => ({ mode: 'app', port: 'COM8' }),
      readyForFlash: async () => ({ ok: true }),
      suspendForFlash: async () => 'COM8',
      resumeAfterFlash() {},
    },
    logger: silent,
    scriptPath: fx.script,
    spawnFn,
    platform: 'win32',
    enterDownloadFn: async ({ appPort }) => ({
      ok: true, romPort: 'COM5', reason: 'vid-349b-no-mi00', attempts: 1, transcript: [`probe(1): ${appPort} adminid=B2083D`],
    }),
  });
  try {
    await service.start(fx.bin, {});
    await service.job.finished;
    assert.equal(service.view().ok, true);
    assert.equal(seen.length, 1);
    const args = seen[0].args;
    assert.ok(args.includes('-Port'), '必须显式给 ROM 口');
    assert.equal(args[args.indexOf('-Port') + 1], 'COM5');
    assert.ok(!args.includes('-AppPort'), '不再把 reboot 交给 flash.ps1');
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('Windows 后端：进下载模式失败 → no-rom-port，一个字节都不写、不跑 flash.ps1', async () => {
  const fx = tmpWindowsFixture();
  let spawned = 0;
  const service = new FlashService({
    panel: {
      stateForApi: () => ({ connected: true, port: 'COM8' }),
      resolveFlashTarget: async () => ({ mode: 'app', port: 'COM8' }),
      suspendForFlash: async () => 'COM8',
      resumeAfterFlash() {},
    },
    logger: silent,
    scriptPath: fx.script,
    spawnFn: () => { spawned += 1; throw new Error('不该跑 flash.ps1'); },
    platform: 'win32',
    enterDownloadFn: async () => ({
      ok: false,
      romPort: '',
      failureKind: 'no-rom-port',
      error: 'reboot uart 发了 3 次，ROM 下载口始终没出现（每次等 9 s）。\n手工进下载模式：按住 SW3(BOOT) → 点一下 SW1(RST) → 松开 SW3',
      transcript: ['probe(1): COM8 adminid=B2083D', 'reboot(1): → COM8 已发送', 'wait-rom(1): 9 s 内没有 ROM 口（ports: COM8:app）'],
    }),
  });
  try {
    await service.start(fx.bin, {});
    await service.job.finished;
    const view = service.view();
    assert.equal(view.ok, false);
    assert.equal(view.failureKind, 'no-rom-port');
    assert.equal(view.stage, 'wait-rom');
    assert.match(view.error, /SW3/);
    assert.ok(view.logTail.includes('probe(1)'), 'transcript 进 logTail');
    assert.equal(spawned, 0, '没进下载模式就不该起烧录子进程');
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------- macOS 后端（替身） */

function tmpMacFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protorig-macflash-'));
  const firmwareDir = path.join(dir, 'firmware', 'lvgl_test');
  const buildOut = path.join(firmwareDir, 'build', 'build_out');
  fs.mkdirSync(buildOut, { recursive: true });
  const cfg = path.join(firmwareDir, 'build', 'flash_prog_cfg.ini');
  fs.writeFileSync(cfg, '[cfg]\nerase = 1\n');
  const tool = path.join(dir, 'BLFlashCommand-macos');
  fs.writeFileSync(tool, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(tool, 0o755);
  const bin = path.join(dir, 'demo_bl616.bin');
  fs.writeFileSync(bin, Buffer.from('PROTORIG-FW'));
  return {
    dir,
    repoDir: dir,
    firmwareDir,
    tool,
    cfg,
    bin,
    appBin: path.join(buildOut, 'protorig_m2_bl616.bin'),
    backupDir: path.join(buildOut, '_prev'),
  };
}

function fakeBlflash({ lines = [], code = 0 } = {}) {
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      for (const line of lines) child.stderr.emit('data', `${line}\n`);
      child.emit('exit', code);
    }, 5);
    return child;
  };
  return { spawnFn };
}

test('macOS 后端：BLFlashCommand 崩溃同样归因 tool-crash（两端同构）', async () => {
  const fx = tmpMacFixture();
  let resumed = 0;
  const { spawnFn } = fakeBlflash({
    lines: [
      '2026-12-01 12:00:00,000 - INFO - [12:00:00.000] - Start programming',
      'Traceback (most recent call last):',
      "PermissionError: [Errno 13] Permission denied: 'log'",
    ],
    code: 2,
  });
  const service = new MacFlashService({
    panel: {
      stateForApi: () => ({ connected: true }),
      suspendForFlash: async () => '/dev/cu.usbmodemAPP',
      resumeAfterFlash() { resumed += 1; },
    },
    logger: silent,
    platform: 'darwin',
    paths: {
      repoDir: fx.repoDir,
      firmwareDir: fx.firmwareDir,
      sdkBase: path.join(fx.dir, 'sdk'),
      tool: fx.tool,
      cfg: fx.cfg,
      buildOut: path.dirname(fx.appBin),
      appBin: fx.appBin,
      backupDir: fx.backupDir,
    },
    spawnFn,
    rosettaCheckFn: async () => true,
  });
  try {
    /* 直接给 romPort：跳过 25 s 的等口逻辑，失败点落在写入阶段 */
    const started = await service.start(fx.bin, { romPort: '/dev/cu.usbmodemROM' });
    assert.equal(started.ok, true);
    await service.job.finished;
    const view = service.view();
    assert.equal(view.ok, false);
    assert.equal(view.failureKind, 'tool-crash');
    assert.equal(view.stage, 'flash');
    assert.match(view.error, /exit=2/);
    assert.doesNotMatch(view.error, /波特率不匹配/);
    assert.equal(resumed, 1);
    assert.ok(view.logTail.includes('PermissionError'));
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});
