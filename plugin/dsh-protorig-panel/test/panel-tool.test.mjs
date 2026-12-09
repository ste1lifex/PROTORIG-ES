/*
 * panel-tool.test.mjs —— protorig_panel 工具的输出契约。
 *
 * 真机踩过：panelStatus() 返回 len/rc/raw/withCrc 等调试字段，而工具输出 schema 是封闭的
 * （additionalProperties:false），宿主直接判非法、整次调用失败。这里锁住"只投影声明字段"。
 */
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { panelTool, connTool, registerTools } from '../src/tools.mjs';

const DECLARED = [
  'ok', 'action', 'supported', 'valid', 'crc', 'width', 'height', 'y', 'size',
  'stage', 'percent', 'seconds', 'error', 'warning',
];

function stubPanel(overrides = {}) {
  return {
    panelStatus: async () => ({
      known: true, supported: true, valid: true, crc: 'DEADBEEF',
      len: 112384, width: 480, height: 232, y: 248,
      checkedAt: 1, installing: false, rc: 0, reason: '', crcChecked: true, raw: 'x', withCrc: false,
      error: null,
      ...overrides,
    }),
    panelClear: async () => ({ ok: true, reply: '[facepanel] clear ok', panel: { valid: false } }),
    panelInstallAndWait: async () => ({ ok: true, view: { ok: true, stage: 'done', percent: 100, seconds: 42 } }),
  };
}

test('protorig_panel status：只投影声明字段，且 null 不能漏出去', async () => {
  const tool = panelTool({ panel: stubPanel() });
  const out = await tool.execute({ action: 'status' });
  for (const key of Object.keys(out)) {
    assert.ok(DECLARED.includes(key), `字段 ${key} 不在输出 schema 里`);
  }
  assert.equal(out.valid, true);
  assert.equal(out.crc, 'DEADBEEF');
  assert.equal(out.size, 112384, 'len 要映射到 size');
  assert.equal(typeof out.error, 'string', 'error 必须是字符串，不能是 null');
  assert.equal(typeof out.width, 'number');
});

test('protorig_panel status：查询出错时也满足 schema', async () => {
  const tool = panelTool({ panel: stubPanel({ valid: false, crc: '', width: null, height: null, y: null, error: '超时' }) });
  const out = await tool.execute({ action: 'status' });
  assert.equal(out.ok, false);
  assert.equal(out.width, 0, 'null 要归一成 0');
  assert.equal(out.error, '超时');
});

test('protorig_panel install：没有 confirm 必须拒绝（不写 media 分区）', async () => {
  const tool = panelTool({ panel: stubPanel() });
  const out = await tool.execute({ action: 'install', imagePath: '/nope.png' });
  assert.equal(out.ok, false);
  assert.match(out.error, /confirm/);
});

test('protorig_panel clear：投影后仍是合法输出', async () => {
  const tool = panelTool({ panel: stubPanel() });
  const out = await tool.execute({ action: 'clear' });
  assert.equal(out.ok, true);
  assert.equal(out.valid, false);
  for (const key of Object.keys(out)) assert.ok(DECLARED.includes(key));
});


test('protorig_conn：pause 让出串口、resume 收回（并带 TTL）', async () => {
  /* 用户/agent 跑自定义脚本前必须先让出串口，否则插件占着口、而且每 1.5 s 会抢回来。 */
  const calls = [];
  const panel = {
    stateForApi: () => ({
      paused: false, connected: true, ble: false, port: '/dev/tty.usbmodemX', device: { id: '2BEA4E' },
    }),
    pauseForScript: async (sec) => {
      calls.push(['pause', sec]);
      return { seconds: Math.min(3600, Math.max(5, Math.round(Number(sec) || 120))), paused: true };
    },
    reconnectNow: async () => { calls.push(['resume']); return { opened: true }; },
  };
  const tool = connTool({ panel });
  const paused = await tool.execute({ action: 'pause', seconds: 30 });
  assert.equal(paused.ok, true);
  assert.equal(paused.paused, true);
  assert.equal(paused.seconds, 30);
  const resumed = await tool.execute({ action: 'resume' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.paused, false);
  assert.deepEqual(calls, [['pause', 30], ['resume']]);
});

test('protorig_conn：没插 USB 但 BLE 通道可用时 resume 应成功', async () => {
  const tool = connTool({
    panel: {
      stateForApi: () => ({ paused: true, connected: false, ble: false, bleActive: false, port: '' }),
      pauseForScript: async () => ({ seconds: 120 }),
      reconnectNow: async () => ({ opened: false, ble: true, bleReason: '' }),
    },
  });
  const out = await tool.execute({ action: 'resume' });
  assert.equal(out.ok, true, 'BLE 可用就不该报 FAILED');
  const rendered = tool.output.render({ action: 'resume' }, out).map((block) => block.text).join('');
  assert.match(rendered, /BLE 通道已恢复/);
});

test('protorig_conn：手表不在线时 resume 要如实报错，不能假装成功', async () => {
  const tool = connTool({
    panel: {
      stateForApi: () => ({ paused: true, connected: false, ble: false, port: '' }),
      pauseForScript: async () => ({ seconds: 120 }),
      reconnectNow: async () => ({ opened: false }),
    },
  });
  const out = await tool.execute({ action: 'resume' });
  assert.equal(out.ok, false);
  assert.match(out.error, /没找到手表/);
});


/* ---------------------------------------------------------------- 输出契约 */
/*
 * 2026-12-01 真机：`protorig_conn` 的 snapshot() 一直返回 bleActive，output schema 却是
 * additionalProperties:false 且没声明它 —— 宿主把 pause/resume/status 全判成
 * "invalid output"（动作其实已经生效）。下面这组用例把「返回值必须落在声明的 schema 里」
 * 变成每个工具都要过的闸门，避免再出现同类问题。
 */

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function fullPanel(overrides = {}) {
  return {
    faceId: 3,
    faceSwitch: async () => ({ ok: true }),
    faceStatus: async () => ({ supported: true, valid: true, crc: 'DEADBEEF' }),
    faceInstallView: () => ({ running: false }),
    panelStatus: async () => ({ supported: true, valid: true, crc: 'CAFE', len: 112384, width: 480, height: 232, y: 248 }),
    panelClear: async () => ({ ok: true }),
    panelInstallAndWait: async () => ({ ok: true, view: { ok: true } }),
    pauseForScript: async () => ({ seconds: 120 }),
    reconnectNow: async () => ({ opened: true }),
    stateForApi: () => ({
      connected: true, port: 'COM8', pcMode: false, passthrough: false,
      battery: 92, bright: 200, page: 0, fps: 2, ble: false, bleActive: false,
      device: { id: 'B2083D' },
    }),
    showNotification: async () => ({ ok: true, shown: true, via: 'usb', durationSec: 5, vibrated: true, note: '', error: null }),
    vibrate: async () => ({ ok: true, ms: 180, times: 1, via: 'usb', error: null }),
    screenshot: async () => ({ ok: true, path: '/tmp/x.png', width: 480, height: 480, notice: false, pcMode: true, error: null }),
    ...overrides,
  };
}

function stubFlash(view = {}) {
  return { runAndWait: async () => view };
}

/* 2026-12-03：protorig_flash 改成"清单 + 选型烧录"，工具现在只跟 FirmwareService 打交道。
 * flash 替身留着是因为 registerTools 的签名没变（旧调用方还传它）。 */
function stubFirmware(result = {}) {
  const base = {
    ok: true,
    phase: 'done',
    stage: 'done',
    failureKind: '',
    seconds: 1,
    item: { board: 'v17', version: '1.7.0', file: 'firmware/v17.bin' },
    device: { board: 'v17', label: 'V1.7' },
    bin: '/tmp/protorig.bin',
    sha8: 'DEADBEEF',
    size: 1024,
    needsPowerCycle: true,
    romPort: '',
    verify: true,
    backup: { dir: '/tmp/backup-1', app: { path: '/tmp/backup-1/app-image.bin' } },
    error: '',
    logTail: '',
    rollback: { attempted: false, ok: false, error: '' },
  };
  return {
    list: async () => ({
      ok: true,
      device: { board: 'v17', label: 'V1.7', source: 'reported', imu: 'lis2dw12', mismatch: '' },
      items: [{ board: 'v17', version: '1.7.0', display: 'V1.7 1.7.0 · v17.bin', sha256: 'a'.repeat(64) }],
      available: [{ board: 'v17', version: '1.7.0', display: 'V1.7 1.7.0 · v17.bin', sha256: 'a'.repeat(64) }],
      recommended: { version: '1.7.0' },
      error: '',
      suggestion: '',
    }),
    install: async () => ({ ...base, ...result }),
    installLocalBin: async () => ({ ...base, ...result }),
    rollback: async () => ({ ...base, ...result }),
    /* 2026-12-04（0.4.25）：build / wait-boot / enter-download */
    buildAndFlash: async () => ({
      ...base,
      ...result,
      build: { bin: base.bin, size: base.size, sha256: 'a'.repeat(64), seconds: 12 },
      expectedVersion: '1.7.2',
      buildLogTail: 'BUILD OK',
    }),
    waitBoot: async () => ({
      ok: true, connected: true, source: 'panel', bootVerified: true,
      observedFw: '1.7.2', observedBuild: 'Dec  4 2026 07:49:26',
      expectedFw: '1.7.2', expectedBuild: 'Dec  4 2026 07:49:26',
      seconds: 3, error: '', note: '', adminId: 'B2083D',
      ...result,
    }),
    enterDownload: async () => ({
      ok: true, stage: 'wait-rom', failureKind: '', romPort: 'COM7', error: '',
      transcript: ['probe(1): COM8 adminid=B2083D', 'romport: COM7'],
      ...result,
    }),
    deviceInfo: () => ({ connected: true, board: 'v17' }),
  };
}

/** 抓一个工具执行后的输出，按它自己的 output.schema 校验（只覆盖本插件用到的 JSON Schema 子集）。 */
function assertOutputSchema(tool, value, label = tool.name) {
  const schema = tool.output?.schema;
  assert.ok(schema, `${label} 没有 output.schema`);
  assert.equal(schema.type, 'object');
  for (const key of Object.keys(value)) {
    assert.ok(
      Object.hasOwn(schema.properties ?? {}, key),
      `${label}：返回值多出未声明字段 "${key}"（additionalProperties:false 会被宿主判成 invalid output）`,
    );
  }
  for (const key of schema.required ?? []) {
    assert.ok(Object.hasOwn(value, key), `${label}：缺少 required 字段 "${key}"，同样会被判成 invalid output`);
  }
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    if (!Object.hasOwn(value, key)) continue;
    const actual = value[key];
    if (prop.type === 'boolean') assert.equal(typeof actual, 'boolean', `${label}.${key} 必须是 boolean`);
    if (prop.type === 'string') assert.equal(typeof actual, 'string', `${label}.${key} 必须是 string`);
    if (prop.type === 'number') assert.equal(typeof actual, 'number', `${label}.${key} 必须是 number`);
    if (prop.type === 'object') assert.equal(typeof actual, 'object', `${label}.${key} 必须是 object`);
  }
}

function registerAll(panel, flash, firmware = stubFirmware()) {
  const tools = [];
  const ctx = {
    inject: (names, apply) => apply({
      tools: {
        register(tool) {
          tools.push(tool);
          return () => {};
        },
      },
    }),
  };
  registerTools(ctx, { panel, flash, firmware, logger: silent });
  assert.equal(tools.length, 8, '八个 agent 工具都要注册');
  return tools;
}

test('protorig_flash 的每个动作都满足 output.schema（0.4.25 新增字段同步）', async () => {
  const tool = registerAll(fullPanel(), stubFlash()).find((item) => item.name === 'protorig_flash');
  const cases = [
    { case: { action: 'list' } },
    { case: { action: 'install', confirm: true } },
    { case: { action: 'flash', bin: '/tmp/x.bin', board: 'v17', confirm: true } },
    { case: { action: 'build', confirm: true } },
    { case: { action: 'enter-download', confirm: true } },
    { case: { action: 'wait-boot' } },
    { case: { action: 'rollback', confirm: true } },
    { case: { action: 'build', confirm: true }, result: { ok: false, phase: 'build-failed', error: '编译失败', logTail: 'make: ***' } },
  ];
  for (const item of cases) {
    const tools = registerAll(fullPanel(), stubFlash(), stubFirmware(item.result ?? {}));
    const flashTool = tools.find((entry) => entry.name === 'protorig_flash');
    const out = await flashTool.execute(item.case);
    assertOutputSchema(flashTool, out, `protorig_flash ${item.case.action}`);
  }
  assert.ok(tool.output.schema.required.includes('bootVerified'), 'bootVerified 必须在 required 里');
  assert.ok(tool.output.schema.required.includes('warning'), 'warning 必须在 required 里');
});

test('所有工具的输出都落在各自 output.schema 里（A 类 bug 的通用闸门）', async () => {
  const panel = fullPanel();
  const tools = registerAll(panel, stubFlash({
    ok: false, stage: 'flash', failureKind: 'tool-crash', seconds: 1.2, bin: '/tmp/x.bin',
    sha8: 'DEADBEEF', size: 1024, needsPowerCycle: false, romPort: '', error: '工具崩溃', logTail: 'Traceback',
  }));
  const args = {
    protorig_flash: { action: 'list' },
    protorig_face: { action: 'status' },
    protorig_panel: { action: 'status' },
    protorig_conn: { action: 'status' },
    protorig_state: {},
    protorig_notify: {},
    protorig_vibrate: {},
    protorig_screenshot: {},
  };
  for (const tool of tools) {
    assert.ok(args[tool.name], `没有为 ${tool.name} 准备参数`);
    const out = await tool.execute(args[tool.name]);
    assertOutputSchema(tool, out);
  }
});

test('protorig_flash：未确认的拒绝分支也必须满足 schema（required 里有 failureKind）', async () => {
  const tool = registerAll(fullPanel(), stubFlash()).find((item) => item.name === 'protorig_flash');
  const out = await tool.execute({ bin: '/tmp/x.bin' });
  assert.equal(out.stage, 'refused');
  assertOutputSchema(tool, out);
});

test('protorig_conn schema 必须声明 bleActive（2026-12-01 invalid output 回归）', async () => {
  const tool = connTool({ panel: fullPanel() });
  assert.equal(
    tool.output.schema.properties.bleActive?.type,
    'boolean',
    'snapshot() 返回 bleActive，schema 没声明会让 pause/resume/status 全部 invalid output',
  );
  for (const action of ['status', 'pause', 'resume']) {
    const out = await tool.execute({ action });
    assert.equal(typeof out.bleActive, 'boolean', `${action} 必须带 bleActive`);
    assertOutputSchema(tool, out);
  }
});

test('protorig_state：断开时缓存值不能冒充实时（stale + 留空 + device 标上次）', async () => {
  const offline = fullPanel({
    stateForApi: () => ({
      connected: false, port: 'COM8', pcMode: 0, passthrough: 0,
      battery: 92, bright: 200, fps: 2, ble: false, bleActive: false,
      device: { id: 'B2083D' },
    }),
  });
  const tool = registerAll(offline, stubFlash()).find((item) => item.name === 'protorig_state');
  const out = await tool.execute({});
  assert.equal(out.stale, true, '断开必须标 stale');
  assert.equal(out.battery, -1, '上次会话的 92% 不能当当前电量');
  assert.equal(out.bright, -1);
  assert.equal(out.deviceId, 'B2083D', 'admin_id 是设备身份，可以保留');
  const rendered = tool.output.render({}, out).map((block) => block.text).join('');
  assert.doesNotMatch(rendered, /92%/, '不能把缓存电量渲染成当前值');
  assert.match(rendered, /battery=—/);
  assert.match(rendered, /device=B2083D\(上次\)/);

  /* 在线时仍是实时值 */
  const online = registerAll(fullPanel(), stubFlash()).find((item) => item.name === 'protorig_state');
  const live = await online.execute({});
  assert.equal(live.stale, false);
  assert.equal(live.battery, 92);
});

test('protorig_state：只有 BLE 活着时算在线（battery 走 BLE 事件）', async () => {
  const panel = fullPanel({
    stateForApi: () => ({
      connected: false, port: '', pcMode: 0, passthrough: 0,
      battery: 81, bright: 120, fps: 2, ble: true, bleActive: true,
      device: { id: 'B2083D' },
    }),
  });
  const tool = registerAll(panel, stubFlash()).find((item) => item.name === 'protorig_state');
  const out = await tool.execute({});
  assert.equal(out.stale, false);
  assert.equal(out.battery, 81);
});

test('protorig_notify：panel 走短返回分支时也要补齐 required 字段', async () => {
  const panel = fullPanel({ showNotification: async () => ({ ok: false, error: '标题/正文不能都为空' }) });
  const tool = registerAll(panel, stubFlash()).find((item) => item.name === 'protorig_notify');
  const out = await tool.execute({});
  for (const key of ['ok', 'shown', 'via', 'durationSec', 'vibrated', 'error']) {
    assert.ok(Object.hasOwn(out, key), `短返回必须补上 required 字段 ${key}`);
  }
  assert.equal(out.shown, false);
  assertOutputSchema(tool, out);
});

test('protorig_flash 渲染：过滤两条通用猜测，保留原始 logTail，并给出 failureKind', async () => {
  const firmware = stubFirmware({
    ok: false,
    stage: 'flash',
    failureKind: 'tool-crash',
    seconds: 3,
    verify: false,
    needsPowerCycle: false,
    error: '烧录工具在写入阶段崩溃（exit=2）',
    logTail: [
      'romport: COM5',
      '[2/3] Flashing to COM5 ...',
      'Traceback (most recent call last):',
      "PermissionError: [WinError 5] Access is denied: 'log'",
      'FLASH FAILED (exit=2)',
      'Common causes:',
      '  - board is not in download mode: use -AppPort COM8, or hold SW3 + tap SW1',
      "  - wrong port: -Port COMx (download mode shows as 'Bouffalo CDC DEMO')",
    ].join('\n'),
  });
  const tool = registerAll(fullPanel(), stubFlash(), firmware).find((item) => item.name === 'protorig_flash');
  const out = await tool.execute({ bin: '/tmp/protorig.bin', confirm: true });
  assert.equal(out.failureKind, 'tool-crash');
  const rendered = tool.output.render({ bin: '/tmp/protorig.bin' }, out).map((block) => block.text).join('');
  assert.match(rendered, /kind=tool-crash/);
  assert.match(rendered, /PermissionError/);
  assert.doesNotMatch(rendered, /board is not in download mode/, '归因已明确时不能再把通用猜测摆出来');
  assert.equal(out.logTail.includes('board is not in download mode'), true, '原始 logTail 字段必须保留');
});
