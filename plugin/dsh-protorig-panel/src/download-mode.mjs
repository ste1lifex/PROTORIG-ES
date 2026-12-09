/*
 * download-mode.mjs —— 让"正在跑的应用"跳进 ROM 下载模式（Win/mac 同一份，2026-12-04 · 0.4.25）
 *
 * 为什么从 flash.ps1 手里接过来（2026-12-04 真机实测）：原来 Windows 侧把
 * "reboot uart → 等新 COM 口" 全交给 `flash.ps1 -AppPort`，插件只等脚本输出。
 * 那次 `flash.ps1 -AppPort COM8` 空等了 25 s 报 "No new port appeared"：
 *   · 脚本发完 reboot uart 就不管了，板子其实还停在应用口回 adminid（没进下载模式）；
 *   · 脚本只按"新出现的 COM 名"认口，同一块板重启后复用了同一个 COM 名就永远看不到；
 *   · 隔一分钟手动再发一次 reboot uart，ROM 口立刻出现（COM7）—— 说明这是**一次没成功**，
 *     不是"板子不支持"。
 * 所以这一层自己掌握：probe → reboot（重试）→ 按 USB 描述符认 ROM 口；失败时把
 * "命令没回执" 与 "口没出现" 分开，并给出唯一可用的手工步骤（SW3+SW1）。
 *
 * 纯逻辑 + 注入式 I/O：串口枚举 / 探测 / 发送全部可替换，单测不碰真串口
 * （test/download-mode.test.mjs）。真机路径只有 listSerialPorts / probeShellOnPort /
 * sendRebootOnPort 三个函数碰硬件。
 *
 * ROM 口判据（handover 2026-12-04）：
 *   1. Bouffalo VID 349B 且 **没有 MI_00**（应用口带 MI_00；ROM 口不带）；
 *   2. 应用口消失 + 剩下的唯一 Bouffalo 口（macOS 上没有 pnpId 可用，只能靠这条）；
 *   3. macOS 重新枚举后路径可能不变：先看到它消失过、又回来 → 就是 ROM 口。
 */
import { WATCH_USB, isWatchPort, osKind } from './platform.mjs';
import { loadSerialPort } from './deps.mjs';
import { parseAdminLine } from './device-id.mjs';
import { LineParser } from './protocol.mjs';

/** 唯一能强制进下载模式的手工动作（SW2 是电源开关，不在这条流程里）。 */
export const MANUAL_DOWNLOAD_STEPS =
  '按住 SW3(BOOT) → 点一下 SW1(RST) → 松开 SW3';

/** 轮询间隔/超时的默认值（导出给测试与工具复用）。 */
export const DOWNLOAD_DEFAULTS = Object.freeze({
  probeTimeoutMs: 3000,
  probeAttempts: 2,
  rebootAttempts: 3,
  rebootGapMs: 1800,
  romWaitMs: 9000,
  pollMs: 350,
  settleMs: 2000,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (value) => String(value ?? '').trim().toLowerCase().replace(/^0x/, '');
const pathOf = (port) => (typeof port === 'string' ? port : String(port?.path ?? ''));

/** 应用口在 Windows 上带 MI_00（复合设备的第一个接口）。 */
export function hasAppInterface(port) {
  return /MI_00/i.test(String(port?.pnpId ?? ''));
}

/** 是不是 Bouffalo 口（应用口与 ROM 口都可能是 349B，PID 不一定相同）。
 *
 * 为什么只认 VID 349B、不再要求 PID=6160：`flash.ps1` 自己认下载口也是只按
 * `VID_349B` 匹配（`Get-BouffaloPorts`），真机上下载模式的描述符（"Bouffalo CDC DEMO"）
 * 与应用口（"Bouffalo USB Console"）可能不是同一个 PID。ROM 判定还会叠加
 * "不带 MI_00 / 应用口消失"两条，所以放宽 PID 只影响"能不能看见"，不会误判成应用口。 */
export function isBouffalo(port, platform = process.platform) {
  if (typeof port === 'string') return false;
  if (!port?.path) return false;
  const vendorId = hex(port.vendorId);
  const productId = hex(port.productId);
  if (vendorId) return vendorId === WATCH_USB.vendorId;
  /* 没有 VID/PID（macOS 偶发）时按名字兜底 —— 与 platform.isWatchPort 的 weak 口径一致。 */
  return !productId && osKind(platform) === 'macos' && /usbmodem/i.test(String(port.path));
}

/** 单个口的角色：app（应用口）/ rom（下载口）/ other。 */
export function classifyPort(port, platform = process.platform) {
  if (!pathOf(port)) return 'other';
  if (hasAppInterface(port)) return 'app';
  if (!isBouffalo(port, platform)) return 'other';
  return 'rom';
}

/** 一行端口摘要（进 transcript / 失败消息；保持低 token）。 */
export function describePorts(ports, platform = process.platform) {
  const list = (Array.isArray(ports) ? ports : []).filter((port) => pathOf(port));
  if (!list.length) return '（没有串口）';
  return list
    .map((port) => `${pathOf(port)}:${classifyPort(port, platform)}`)
    .join(' ');
}

/** 统一端口形状（注入的替身可以直接给字符串）。 */
export function normalizePorts(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map((port) => {
      if (typeof port === 'string') return { path: port };
      if (!port || !port.path) return null;
      return {
        path: String(port.path),
        vendorId: port.vendorId,
        productId: port.productId,
        pnpId: port.pnpId,
        serialNumber: port.serialNumber,
      };
    })
    .filter(Boolean);
}

/**
 * 从端口列表里挑 ROM 下载口（纯函数，导出给单测）。
 * @returns {{port:string, reason:string, error:string}}
 */
export function findRomPort({
  ports = [], appPort = '', platform = process.platform, seenGone = false,
} = {}) {
  const list = normalizePorts(ports);
  const isApp = (port) => appPort && pathOf(port) === appPort;

  /* 1) Windows 严格判据：Bouffalo + 没有 MI_00（应用口一定带 MI_00）。 */
  if (osKind(platform) === 'windows') {
    const roms = list.filter((port) => isBouffalo(port, platform) && !hasAppInterface(port) && !isApp(port));
    if (roms.length === 1) return { port: pathOf(roms[0]), reason: 'vid-349b-no-mi00', error: '' };
    if (roms.length > 1) {
      return {
        port: '',
        reason: '',
        error: `检测到多个下载模式端口（${roms.map(pathOf).join(', ')}）：请只插要烧的板子，或显式传 romPort`,
      };
    }
  }

  /* 2) 通用：应用口消失 + 剩下的唯一手表口（macOS 没有 pnpId，只能靠这条）。 */
  if (appPort && !list.some(isApp)) {
    const rest = list.filter((port) => isBouffalo(port, platform));
    if (rest.length === 1) return { port: pathOf(rest[0]), reason: 'app-port-gone', error: '' };
    if (rest.length > 1) {
      return {
        port: '',
        reason: '',
        error: `应用口消失后出现多个手表口（${rest.map(pathOf).join(', ')}）：无法判定哪个是下载口，请显式传 romPort`,
      };
    }
  }

  /* 3) macOS 重新枚举后路径可能不变：先看到它消失过、又回来，就是 ROM 口。 */
  if (seenGone && osKind(platform) === 'macos' && appPort && list.some(isApp)) {
    return { port: appPort, reason: 'reenumerated-same-path', error: '' };
  }
  return { port: '', reason: '', error: '' };
}

/** 真实串口枚举（只留手表候选口，Windows 上也能看到 ROM 口）。 */
export async function listSerialPorts({ platform = process.platform } = {}) {
  const SerialPort = await loadSerialPort();
  const list = await SerialPort.list();
  return normalizePorts(list).filter((port) => isWatchPort(port, platform) || isBouffalo(port, platform));
}

/** 在单独开的串口上问 `adminid`，确认 shell 还活着（3 s 超时）。 */
export async function probeShellOnPort(portPath, {
  timeoutMs = DOWNLOAD_DEFAULTS.probeTimeoutMs,
  baudRate = 115200,
  command = 'adminid',
  SerialPort: Ctor,
  openRetries = 3,
  openGapMs = 250,
} = {}) {
  if (!portPath) return { ok: false, adminId: '', lines: [], opened: false, error: '没有串口路径' };
  let SerialPort = Ctor;
  try {
    SerialPort = SerialPort ?? (await loadSerialPort());
  } catch (error) {
    return { ok: false, adminId: '', lines: [], opened: false, error: `串口模块不可用：${error?.message ?? error}` };
  }
  let last = { ok: false, adminId: '', lines: [], opened: false, error: '打不开串口' };
  for (let attempt = 1; attempt <= Math.max(1, openRetries); attempt += 1) {
    last = await probeOnce(SerialPort, portPath, { timeoutMs, baudRate, command });
    /* opened=false 才算"口被占/还没枚举好"，值得再试；打开了但没回执就没必要反复开关。 */
    if (last.ok || last.opened) return last;
    if (attempt < openRetries) await sleep(openGapMs);
  }
  return last;
}

function probeOnce(SerialPort, portPath, { timeoutMs, baudRate, command }) {
  return new Promise((resolve) => {
    const lines = [];
    let admin = null;
    let parser;
    let port;
    let settled = false;
    let timer = null;
    const finish = (error = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const done = () => resolve({
        ok: Boolean(admin),
        adminId: admin?.admin ?? '',
        fw: admin?.fw ?? '',
        build: admin?.build ?? '',
        board: admin?.board ?? '',
        imu: admin?.imu ?? '',
        lines: lines.slice(-6),
        opened: true,
        error: admin ? '' : (error || `串口 ${portPath} 在 ${Math.round(timeoutMs / 1000)} s 内没有回 adminid（shell 没应答）`),
      });
      try {
        if (port?.isOpen) port.close(() => done());
        else done();
      } catch {
        done();
      }
    };
    try {
      port = new SerialPort({ path: portPath, baudRate, autoOpen: false });
    } catch (error) {
      resolve({ ok: false, adminId: '', lines: [], opened: false, error: String(error?.message ?? error) });
      return;
    }
    parser = new LineParser((line) => {
      const text = String(line ?? '').trim();
      if (text) lines.push(text);
      const found = parseAdminLine(line);
      if (found && !admin) {
        admin = found;
        finish();
      }
    });
    port.on('data', (chunk) => parser.push(chunk));
    port.on('error', (error) => finish(String(error?.message ?? error)));
    port.open((openError) => {
      if (openError) {
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({ ok: false, adminId: '', lines: [], opened: false, error: String(openError.message ?? openError) });
        return;
      }
      timer = setTimeout(() => finish(), timeoutMs);
      timer.unref?.();
      try {
        port.write(`${command}\r\n`, () => {});
      } catch (error) {
        finish(String(error?.message ?? error));
      }
    });
  });
}

/** 给应用口发 `reboot uart`（板子随后重新枚举成 ROM 下载口）。 */
export async function sendRebootOnPort(portPath, {
  baudRate = 115200, delayMs = 400, SerialPort: Ctor,
} = {}) {
  if (!portPath) return { ok: false, error: '没有串口路径' };
  let SerialPort = Ctor;
  try {
    SerialPort = SerialPort ?? (await loadSerialPort());
  } catch (error) {
    return { ok: false, error: `串口模块不可用：${error?.message ?? error}` };
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (error = '') => {
      if (settled) return;
      settled = true;
      const done = () => resolve(error ? { ok: false, error } : { ok: true, error: '' });
      try {
        if (port?.isOpen) port.close(() => done());
        else done();
      } catch {
        done();
      }
    };
    let port;
    try {
      port = new SerialPort({ path: portPath, baudRate, autoOpen: false });
    } catch (error) {
      resolve({ ok: false, error: String(error?.message ?? error) });
      return;
    }
    port.on('error', (error) => finish(String(error?.message ?? error)));
    port.open((openError) => {
      if (openError) {
        finish(`打不开 ${portPath}：${openError.message ?? openError}`);
        return;
      }
      port.write('reboot uart\r\n', (writeError) => {
        if (writeError) {
          finish(`写 reboot uart 失败：${writeError.message}`);
          return;
        }
        setTimeout(() => finish(), delayMs);
      });
    });
  });
}

/** 在应用口上问一次身份（wait-boot / 手工诊断用；不依赖面板是否连着）。 */
export async function readAppIdentity({
  listPortsFn = listSerialPorts,
  probeShellFn = probeShellOnPort,
  platform = process.platform,
  timeoutMs = 2500,
} = {}) {
  let ports = [];
  try {
    ports = normalizePorts(await listPortsFn());
  } catch (error) {
    return { ok: false, port: '', error: `枚举串口失败：${error?.message ?? error}` };
  }
  const candidates = ports.filter((port) => hasAppInterface(port)
    || (osKind(platform) === 'macos' && isBouffalo(port, platform)));
  for (const port of candidates) {
    const probe = await probeShellFn(port.path, { timeoutMs }).catch((error) => ({
      ok: false, error: String(error?.message ?? error),
    }));
    if (probe?.ok) return { ok: true, port: port.path, ...probe, error: '' };
  }
  return {
    ok: false,
    port: '',
    error: candidates.length
      ? `应用口（${candidates.map(pathOf).join(', ')}）没有回 adminid`
      : '没有枚举到应用口（板子还在下载模式，或 USB 没插好）',
  };
}

/** 手工步骤 + 换行（消息里统一用它，Windows/macOS 一致）。 */
export function manualHint() {
  return `手工进下载模式：${MANUAL_DOWNLOAD_STEPS}；成功后再用 romPort 直烧（SW2 是电源开关，拨它只会重启，清不掉下载模式）`;
}

/**
 * 进下载模式（probe → reboot（重试）→ 按 USB 描述符认 ROM 口）。
 *
 * @param {object} opts
 * @param {string} opts.appPort          应用口（suspend 前记下的那个）
 * @param {Function} opts.listPortsFn    端口枚举（默认真实串口）
 * @param {Function} opts.probeShellFn   探测 shell（默认 probeShellOnPort）
 * @param {Function} opts.sendRebootFn   发 reboot uart（默认 sendRebootOnPort）
 * @returns {Promise<{ok:boolean, romPort:string, reason:string, failureKind:string,
 *                    error:string, probe:object|null, attempts:number, transcript:string[]}>}
 *
 * failureKind：
 *   no-app-port     没有应用口可用（板子已经在下载模式时走 romPort 直烧，不该调这里）
 *   no-shell-reply  串口在、但 `adminid` 没回执 —— **命令没被 shell 收下**，不是"口没出现"
 *   no-rom-port     reboot uart 发出去了，但 ROM 口始终没出现（附 transcript + 手工步骤）
 */
export async function enterDownloadMode({
  appPort = '',
  listPortsFn = listSerialPorts,
  probeShellFn = probeShellOnPort,
  sendRebootFn = sendRebootOnPort,
  platform = process.platform,
  probeTimeoutMs = DOWNLOAD_DEFAULTS.probeTimeoutMs,
  probeAttempts = DOWNLOAD_DEFAULTS.probeAttempts,
  rebootAttempts = DOWNLOAD_DEFAULTS.rebootAttempts,
  rebootGapMs = DOWNLOAD_DEFAULTS.rebootGapMs,
  romWaitMs = DOWNLOAD_DEFAULTS.romWaitMs,
  pollMs = DOWNLOAD_DEFAULTS.pollMs,
  settleMs = DOWNLOAD_DEFAULTS.settleMs,
  sleepFn = sleep,
  now = () => Date.now(),
  logger = null,
  onStage = null,
  transcriptLimit = 40,
} = {}) {
  const transcript = [];
  const stage = (name) => {
    try {
      onStage?.(name);
    } catch {
      /* 进度回调失败不影响烧录本身 */
    }
  };
  const note = (line) => {
    if (!line) return;
    transcript.push(String(line));
    if (transcript.length > transcriptLimit) transcript.shift();
  };
  const fail = (failureKind, error) => ({
    ok: false, romPort: '', reason: '', failureKind, error, probe: lastProbe, attempts: rebooted, transcript,
  });
  const safeList = async () => {
    try {
      return normalizePorts(await listPortsFn());
    } catch (error) {
      note(`ports: 枚举失败（${error?.message ?? error}）`);
      return [];
    }
  };

  let lastProbe = null;
  let rebooted = 0;
  if (!appPort) {
    return fail('no-app-port', `没有找到应用串口：请插好手表（或板子已在下载模式时直接传 romPort）`);
  }
  note(`enter-download: ${appPort}（${osKind(platform)}）`);
  stage('reboot');

  /* 1) 先确认 shell 能应答：没有回执时发 reboot uart 只是往一个死口写字节，
   *    事后又会被误归因成"板子没进下载模式"。 */
  for (let attempt = 1; attempt <= Math.max(1, probeAttempts); attempt += 1) {
    const probe = await Promise.resolve()
      .then(() => probeShellFn(appPort, { timeoutMs: probeTimeoutMs }))
      .catch((error) => ({ ok: false, error: String(error?.message ?? error) }));
    lastProbe = probe ?? null;
    if (probe?.ok) {
      note(`probe(${attempt}): ${appPort} adminid=${probe.adminId || '?'}${probe.fw ? ` fw=${probe.fw}` : ''}`);
      break;
    }
    note(`probe(${attempt}): ${appPort} 无回执（${probe?.error || '超时'}）`);
    if (attempt < probeAttempts) await sleepFn(600);
  }
  if (!lastProbe?.ok) {
    return fail(
      'no-shell-reply',
      `串口 ${appPort} 在 ${Math.round(probeTimeoutMs / 1000)} s 内没有回 adminid：`
        + '**命令没被 shell 收下**（不是"ROM 口没出现"）。常见原因：电脑模式没退 / 板子进了 PDS15 深睡 / 口被别的程序占着。'
        + `\n${manualHint()}`,
    );
  }

  /* 2) reboot uart（最多 3 次）。每次发完都轮询端口；第一次无效、第二次成功是常态
   *    （真机 2026-12-04：一次 reboot 没生效，隔一会儿再发立刻出现 COM7）。 */
  let seenGone = false;
  let multiPortError = '';
  for (let attempt = 1; attempt <= Math.max(1, rebootAttempts); attempt += 1) {
    const sent = await Promise.resolve()
      .then(() => sendRebootFn(appPort))
      .catch((error) => ({ ok: false, error: String(error?.message ?? error) }));
    rebooted = attempt;
    note(sent?.ok === false
      ? `reboot(${attempt}): → ${appPort} 发送失败（${sent.error}）`
      : `reboot(${attempt}): → ${appPort} 已发送`);

    const started = now();
    const deadline = started + romWaitMs;
    stage('wait-rom');
    let found = { port: '', reason: '', error: '' };
    while (now() < deadline) {
      const ports = await safeList();
      if (!ports.some((port) => port.path === appPort)) seenGone = true;
      found = findRomPort({ ports, appPort, platform, seenGone });
      if (found.port || found.error) break;
      await sleepFn(pollMs);
    }
    if (found.port) {
      note(`romport: ${found.port}（${found.reason}，第 ${attempt} 次 reboot 后 ${now() - started} ms）`);
      if (settleMs > 0) await sleepFn(settleMs);
      logger?.info?.(`已进 ROM 下载模式：${appPort} → ${found.port}（${found.reason}，第 ${attempt} 次 reboot）`);
      return {
        ok: true, romPort: found.port, reason: found.reason, failureKind: '',
        error: '', probe: lastProbe, attempts: rebooted, transcript,
      };
    }
    if (found.error) {
      multiPortError = found.error;
      note(`ports: ${found.error}`);
      break;
    }
    const ports = await safeList();
    note(`wait-rom(${attempt}): ${Math.round(romWaitMs / 1000)} s 内没有 ROM 口（ports: ${describePorts(ports, platform)}）`);
    if (attempt < rebootAttempts) {
      note(`retry: ${rebootGapMs} ms 后再发一次 reboot uart`);
      await sleepFn(rebootGapMs);
    }
  }

  const error = multiPortError || (
    `reboot uart 发了 ${rebooted} 次，ROM 下载口始终没出现（每次等 ${Math.round(romWaitMs / 1000)} s）。`
    + `\n${manualHint()}`
    + `\n最后一次串口记录：${transcript.slice(-3).join(' | ')}`
  );
  return fail('no-rom-port', error);
}
