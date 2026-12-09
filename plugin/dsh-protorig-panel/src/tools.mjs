/*
 * tools.mjs —— 给 agent 的低 token 工具
 *
 *   protorig_state  只读：连接 / 电脑模式 / 透传 / 电池 / 亮度 / 页面
 *   protorig_flash  烧录：复用 FlashService（reboot uart → ROM 烧写 → 校验），
 *                   返回结构化结果，render 只给模型几行；完整日志留在 job 里。
 *   protorig_face   表盘（P8/P9）：status / switch / install（PNG→480×480/256 色→USB 上传）/ pcmode。
 *
 * 不依赖 @deepseek-ai/dsh-tools 的 defineTool（避免插件多一份宿主包依赖）：
 * 直接注册宿主接受的 ToolDefinition 结构（parameters 是 JSON Schema）。
 */
import fs from 'node:fs';
import { packImageBuffer, parsePfi, pfiToPreviewPng, PFI_LEN } from './face-pack.mjs';
import { FACE_IDS, faceLabel, normalizeFaceId } from './face-ids.mjs';
import { cacheThumb } from './face-cache.mjs';
import { packPanelImageBuffer } from './face-panel.mjs';

const asText = (text) => [{ type: 'text', text }];

function basename(file) {
  const parts = String(file ?? '').split(/[\\/]/);
  return parts[parts.length - 1] || String(file ?? '');
}

function flashTool({ flash, firmware }) {
  /* 2026-12-03（W2 选型烧录）：工具从"只烧一个路径"扩成四件事，共用一份清单与同一套门禁。
   *   list     列清单 + 当前板型 + 建议（不需要 confirm）
   *   install  按清单装（板型门禁 → sha256 → 烧前备份 → 烧 → 回读校验 → 失败回滚）
   *   rollback 把最近一次烧前备份写回去
   *   flash    烧本地构建的 bin（清单外的必须给 board，插件拿它核对设备板型） */
  const output = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      action: { type: 'string' },
      stage: { type: 'string' },
      /* 失败归因（flash.mjs 的 classifyFlashFailure）：tool-crash / no-rom-port /
       * verify-failed / unknown。以前失败只有 stage=error，模型只能看到脚本末尾
       * 两条"没进下载模式 / 端口错"的通用猜测（2026-12-01 烧录器 PermissionError 那次）。 */
      failureKind: { type: 'string' },
      seconds: { type: 'number' },
      bin: { type: 'string' },
      sha8: { type: 'string' },
      size: { type: 'number' },
      needsPowerCycle: { type: 'boolean' },
      romPort: { type: 'string' },
      error: { type: 'string' },
      logTail: { type: 'string' },
      board: { type: 'string' },
      version: { type: 'string' },
      verify: { type: 'boolean' },
      suggest: { type: 'string' },
      items: { type: 'array', items: { type: 'string' } },
      backup: { type: 'string' },
      rollback: { type: 'string' },
      /* 2026-12-04（0.4.25）：构建 / 烧后启动核对 / 备份降级 / 清单来源。
       * output schema 是 additionalProperties:false + required 全量 —— 新增字段
       * **必须同步 required**，否则整次调用被判 invalid output（之前踩过）。 */
      buildLogTail: { type: 'string' },
      bootVerified: { type: 'boolean' },
      observedFw: { type: 'string' },
      observedBuild: { type: 'string' },
      expectedFw: { type: 'string' },
      expectedBuild: { type: 'string' },
      warning: { type: 'string' },
      manifest: { type: 'string' },
    },
    required: [
      'ok', 'action', 'stage', 'failureKind', 'seconds', 'bin', 'sha8', 'size',
      'needsPowerCycle', 'romPort', 'error', 'logTail', 'board', 'version', 'verify',
      'suggest', 'items', 'backup', 'rollback',
      'buildLogTail', 'bootVerified', 'observedFw', 'observedBuild', 'expectedFw', 'expectedBuild',
      'warning', 'manifest',
    ],
  };

  /** 所有字段都给默认值：工具输出 schema 是 additionalProperties:false + required 全量，
   * 少一个字段宿主会拒；宁可返回一堆空串，也不要让一次成功调用因为少字段变成失败。 */
  const blank = (action) => ({
    ok: false,
    action,
    stage: 'idle',
    failureKind: '',
    seconds: 0,
    bin: '',
    sha8: '',
    size: 0,
    needsPowerCycle: false,
    romPort: '',
    error: '',
    logTail: '',
    board: '',
    version: '',
    verify: false,
    suggest: '',
    items: [],
    backup: '',
    rollback: '',
    buildLogTail: '',
    bootVerified: false,
    observedFw: '',
    observedBuild: '',
    expectedFw: '',
    expectedBuild: '',
    warning: '',
    manifest: '',
  });

  const fromFlash = (base, value, plan) => ({
    ...base,
    ok: value.ok === true,
    stage: String(value.stage ?? (value.ok ? 'done' : 'error')),
    failureKind: String(value.failureKind ?? ''),
    seconds: Number.isFinite(value.seconds) ? value.seconds : 0,
    bin: String(value.bin ?? plan?.itemPath ?? ''),
    sha8: String(value.sha8 ?? ''),
    size: Number.isFinite(value.size) ? value.size : (plan?.size ?? 0),
    needsPowerCycle: value.needsPowerCycle === true || (value.ok === true && value.phase !== 'refused'),
    romPort: String(value.romPort ?? ''),
    error: String(value.error ?? ''),
    logTail: String(value.logTail ?? ''),
    board: String(plan?.item?.board ?? plan?.device?.board ?? ''),
    version: String(plan?.item?.version ?? ''),
    verify: value.verify === true,
    suggest: String(value.suggestion ?? ''),
    backup: value.backup?.dir ? String(value.backup.dir) : '',
    warning: String(value.warning ?? ''),
  });

  return {
    name: 'protorig_flash',
    description:
      'PROTORIG ES 固件烧录（BL616）。action=list 列清单与当前板型（v16/v17），不需要 confirm；'
      + 'action=install 按清单装（可给 version，默认最新）：先判板型拒绝跨板、再校验 sha256，'
      + '烧前把清单里同板型的已知良好镜像备份到数据目录，烧完核对设备侧 SHA；'
      + 'action=build 编固件再烧（build.ps1 → build/build_out，一次调用完成 build+flash）；'
      + 'action=wait-boot 等拨 SW2 后回连并核对 fw/build；action=flash 烧本地 bin（清单外必须给 board）；'
      + 'action=enter-download 只把板子送进 ROM 下载模式（不烧，返回 romPort）；action=rollback 写回最近一次备份。'
      + '进下载模式由插件自己做（probe adminid → reboot uart 重试 → 按 USB 描述符认 ROM 口），'
      + '**不需要先 protorig_conn pause**，也不要先手动 reboot。'
      + 'Windows 调 flash.ps1；macOS 调 BLFlashCommand-macos（两端同构）。'
      + '烧完必须由人手动拨动开关重启（SW2 ON→OFF→ON；拔 USB 不会断开电池供电），'
      + '软复位不会退出下载模式。Linux 没有后端，会直接拒绝。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'install', 'build', 'flash', 'wait-boot', 'enter-download', 'rollback'],
          description: 'list / install / build / flash / wait-boot / enter-download / rollback；'
            + '不传时：给了 bin 就是 flash，否则 list。',
        },
        version: {
          type: 'string',
          description: 'install 用的清单版本（如 1.7.2）；不传取该板型最新一条。',
        },
        bin: { type: 'string', description: 'flash 用的 bin 绝对路径（本地构建 / 清单外的镜像）' },
        board: {
          type: 'string',
          enum: ['v16', 'v17'],
          description: 'flash 清单外 bin 时的板型；插件会拿它核对设备自报板型，对不上就拒绝。'
            + 'build 不传时从设备推断。',
        },
        confirm: {
          type: 'boolean',
          description: 'install/build/rollback/flash/enter-download 必须显式 true 才动设备（防误触发）。',
        },
        backup: {
          type: 'boolean',
          description: '烧前备份已知良好镜像。flash 不传=auto（清单里没有这块板的镜像时警告+跳过）；'
            + '传 true 严格（没有镜像就拒绝），传 false 跳过。',
        },
        romPort: {
          type: 'string',
          description: '可选：板子已经停在 ROM 下载模式时直接指定 ROM 串口（如 COM5）。',
        },
        baud: { type: 'number', enum: [1000000, 2000000, 3000000], description: 'ROM 烧录波特率，默认 2000000' },
        waitSec: {
          type: 'number',
          description: 'wait-boot 的最长等待秒数（默认 120；拨 SW2 后通常几秒内回来）。',
        },
      },
      required: [],
    },
    output: {
      schema: output,
      render(args, value) {
        const name = basename(value.bin) || basename(args?.bin);
        /* logTail 是原始输出（结构化字段里一字不改），但渲染时滤掉 flash.ps1 /
         * BLFlashCommand 那两条"没进下载模式 / 端口错"的通用猜测：真因已经由
         * failureKind 归因，再把猜测摆给模型只会把 PermissionError 这类真因盖住。 */
        const tail = String(value.logTail || '').split('\n')
          .filter((line) => line.trim()
            && !/Common causes:|board is not in download mode|wrong port: -Port/i.test(line))
          .slice(-6)
          .join('\n');
        if (value.action === 'list') {
          const lines = [
            `protorig_flash list · board=${value.board || '未知'} · ${value.version || '—'}`,
            ...value.items.map((line) => `- ${line}`),
          ];
          if (value.manifest) lines.push(`清单：${value.manifest}`);
          if (value.error) lines.push(`! ${value.error}${value.suggest ? `：${value.suggest}` : ''}`);
          return asText(lines.join('\r\n'));
        }
        if (value.action === 'wait-boot') {
          if (!value.ok) return asText(`protorig_flash wait-boot · 失败\r\n${value.error}`);
          const fw = (value.observedFw || value.expectedFw)
            ? `fw=${value.observedFw || '?'}${value.expectedFw ? `（烧入 ${value.expectedFw}）` : ''}` : '';
          const build = value.observedBuild ? `build=${value.observedBuild}` : '';
          const lines = [
            `protorig_flash wait-boot · ${value.bootVerified ? 'fw/build 与烧入项一致' : '已回连，但和烧入项不一致'}`,
            [fw, build, value.seconds ? `${value.seconds}s` : ''].filter(Boolean).join(' · '),
          ].filter(Boolean);
          if (!value.bootVerified) {
            lines.push(`! 期望 fw=${value.expectedFw || '?'} build=${value.expectedBuild || '?'}：`
              + '可能新镜像没起来，或烧完又被别的镜像覆盖');
          }
          if (value.suggest) lines.push(value.suggest);
          return asText(lines.join('\r\n'));
        }
        if (value.action === 'enter-download') {
          if (value.ok) {
            return asText(
              `protorig_flash enter-download OK · romPort=${value.romPort}\r\n`
              + '板子停在 ROM 下载模式：下一步用 action=flash {bin, board, romPort} 直烧；用完必须拨 SW2 才回应用。',
            );
          }
          return asText(
            `protorig_flash enter-download FAILED · kind=${value.failureKind || 'unknown'}\r\n`
            + `${value.error || 'unknown error'}${tail ? `\r\n--- log tail (raw) ---\r\n${tail}` : ''}`,
          );
        }
        if (value.ok) {
          const bits = [
            `protorig_flash OK · ${value.action}`,
            `${value.board} ${value.version}`,
            name ? `${name}` : '',
            value.size ? `${value.size} B` : '',
            value.sha8 ? `sha ${value.sha8}` : '',
            value.seconds ? `${value.seconds}s` : '',
            value.verify ? '设备侧 SHA 一致' : '',
            value.buildLogTail ? '本次已编译' : '',
            value.backup ? `备份 ${basename(value.backup)}` : '',
          ].filter(Boolean);
          return asText(
            `${bits.join(' · ')}\r\n`
            + `${value.warning ? `! ${value.warning}\r\n` : ''}`
            + '需要手动拨动开关重启：SW2 ON→OFF→ON（拔 USB 不会断开电池供电）。'
            + '重启后可用 action=wait-boot 核对 fw/build。',
          );
        }
        const kind = value.failureKind ? ` · kind=${value.failureKind}` : '';
        return asText(
          `protorig_flash FAILED · action=${value.action} · stage=${value.stage}${kind}`
          + `${value.board ? ` · ${value.board} ${value.version}` : ''}${
            value.verify === false && value.stage === 'verify' ? ' · 设备侧 SHA 不一致' : ''}\r\n`
          + `${value.error || 'unknown error'}`
          + `${value.suggest ? `\r\n建议：${value.suggest}` : ''}`
          + `${value.warning ? `\r\n注意：${value.warning}` : ''}`
          + `${value.rollback ? `\r\n回滚：${value.rollback}` : ''}`
          + `${tail ? `\r\n--- log tail (raw) ---\r\n${tail}` : ''}`,
        );
      },
    },
    async execute(args, exec) {
      const action = String(args?.action ?? (args?.bin ? 'flash' : 'list'));
      const base = blank(action);
      const signal = exec?.signal;
      const baud = typeof args?.baud === 'number' ? args.baud : undefined;
      /** 清单来源只显示文件名（界面不暴露本机绝对目录）。 */
      const manifestLabel = (manifest) => {
        if (!manifest?.path) return '';
        const source = manifest.override ? `覆盖(${manifest.source})` : '包内默认';
        return `${source} · ${basename(manifest.path)}`;
      };

      if (action === 'list') {
        const info = await firmware.list();
        const items = (info.available?.length ? info.available : info.items ?? [])
          .map((item) => `${item.display}${item.sha256 ? ` · sha ${item.sha256.slice(0, 8)}` : ''}`);
        return {
          ...base,
          ok: info.ok === true,
          stage: 'listed',
          board: String(info.device?.board ?? ''),
          version: String(info.recommended?.version ?? ''),
          items,
          manifest: manifestLabel(info.manifest),
          error: String(info.error ?? ''),
          suggest: String(info.suggestion ?? ''),
        };
      }

      /* wait-boot 不写 flash：只是等用户拨 SW2 后回连，因此不要 confirm。 */
      if (action === 'wait-boot') {
        const waitSec = Number.isFinite(args?.waitSec)
          ? Math.min(600, Math.max(5, Number(args.waitSec)))
          : 120;
        const boot = await firmware.waitBoot({ timeoutMs: waitSec * 1000 });
        return {
          ...base,
          ok: boot.ok === true,
          stage: boot.ok ? 'booted' : 'wait-boot',
          board: String(firmware.deviceInfo?.()?.board ?? ''),
          bootVerified: boot.bootVerified === true,
          observedFw: String(boot.observedFw ?? ''),
          observedBuild: String(boot.observedBuild ?? ''),
          expectedFw: String(boot.expectedFw ?? ''),
          expectedBuild: String(boot.expectedBuild ?? ''),
          seconds: Number.isFinite(boot.seconds) ? boot.seconds : 0,
          error: String(boot.error ?? ''),
          suggest: String(boot.note ?? ''),
        };
      }

      if (args?.confirm !== true) {
        return {
          ...base,
          ok: false,
          stage: 'refused',
          error: '未确认：必须传 confirm:true（烧录中途被打断会让板子停在 ROM 模式）',
          suggest: action === 'list' ? '' : '先 action=list 看看清单与板型',
        };
      }

      if (action === 'enter-download') {
        const entered = await firmware.enterDownload({ signal });
        return {
          ...base,
          ok: entered.ok === true,
          stage: String(entered.stage ?? (entered.ok ? 'wait-rom' : 'error')),
          failureKind: String(entered.failureKind ?? ''),
          romPort: String(entered.romPort ?? ''),
          error: String(entered.error ?? ''),
          logTail: String((entered.transcript ?? []).join('\n')),
        };
      }

      if (action === 'rollback') {
        const result = await firmware.rollback({ baud, wait: true, signal });
        return {
          ...base,
          ...fromFlash(base, result, null),
          stage: String(result.stage ?? (result.ok ? 'done' : 'error')),
          backup: String(result.backup?.app ?? ''),
          rollback: result.ok ? '完成' : String(result.error ?? ''),
        };
      }

      if (action === 'build') {
        const result = await firmware.buildAndFlash({
          board: String(args?.board ?? ''),
          baud,
          backup: typeof args?.backup === 'boolean' ? args.backup : undefined,
          wait: true,
          signal,
        });
        const mapped = fromFlash(base, result, result.item
          ? { item: result.item, device: result.device, itemPath: result.item?.file, size: result.size }
          : null);
        mapped.buildLogTail = String(result.buildLogTail ?? '');
        if (result.build) {
          mapped.size = Number.isFinite(result.build.size) ? result.build.size : mapped.size;
          mapped.sha8 = String(result.build.sha256 ?? '').slice(0, 8).toUpperCase() || mapped.sha8;
          mapped.seconds = mapped.seconds || (Number.isFinite(result.build.seconds) ? result.build.seconds : 0);
        }
        mapped.expectedFw = String(result.expectedVersion ?? mapped.version ?? '');
        if (result.phase === 'build-failed') {
          mapped.ok = false;
          mapped.stage = 'build';
          mapped.error = String(result.error ?? '固件编译失败');
          mapped.suggest = String(result.suggestion ?? '');
          mapped.logTail = String(result.logTail ?? '');
        }
        if (result.phase === 'refused') mapped.stage = 'refused';
        return mapped;
      }

      const result = action === 'install'
        ? await firmware.install({
          version: String(args?.version ?? ''),
          baud,
          backup: args?.backup === false ? false : true,
          wait: true,
          signal,
        })
        : await firmware.installLocalBin({
          bin: String(args?.bin ?? ''),
          board: String(args?.board ?? ''),
          baud,
          /* 不传 = auto：清单里没有这块板的镜像时警告+跳过，而不是把烧录挡死。 */
          backup: typeof args?.backup === 'boolean' ? args.backup : undefined,
          wait: true,
          signal,
        });
      const plan = result.item
        ? { item: result.item, device: result.device, itemPath: result.item?.file, size: result.size }
        : null;
      const mapped = fromFlash(base, result, plan);
      mapped.warning = String(result.warning ?? '');
      if (result.rollback?.attempted) {
        mapped.rollback = result.rollback.ok
          ? '已用烧前备份回滚'
          : `回滚失败：${result.rollback.error || 'unknown'}`;
      }
      if (result.phase === 'refused') mapped.stage = 'refused';
      return mapped;
    },
  };
}

function faceTool({ panel }) {
  const output = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      action: { type: 'string' },
      current: { type: 'number' },
      connected: { type: 'boolean' },
      valid: { type: 'boolean' },
      crc: { type: 'string' },
      stage: { type: 'string' },
      percent: { type: 'number' },
      seconds: { type: 'number' },
      pcMode: { type: 'boolean' },
      thumbCached: { type: 'boolean' },
      image: { type: 'string' },
      error: { type: 'string' },
    },
    required: ['ok', 'action', 'error'],
  };
  return {
    name: 'protorig_face',
    description:
      'PROTORIG ES 手表表盘（P8/P9）。action=status 查询当前表盘/图片槽/安装进度；'
      + 'switch 切表盘（**只支持 id 0=默认 / 3=图片**；face 1/2 已从固件删除；切表盘会退出电脑模式回手表模式）；'
      + 'install 把本机 PNG/JPG 转成 480×480、256 色图片表盘并经 USB 上传（约 45 s，'
      + '需要 confirm:true，且需要手表 USB 连接）；pcmode 在手表模式/电脑副屏之间切换。'
      + '切回默认表盘 = switch id=0。默认表盘下半区（480×232）请用 protorig_panel 工具。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'switch', 'install', 'pcmode'] },
        id: { type: 'number', enum: [...FACE_IDS], description: 'switch 的目标表盘 id：0=默认，3=图片' },
        withCrc: { type: 'boolean', description: 'status 时是否让固件读回 231 KB 重算 CRC（较慢）' },
        imagePath: { type: 'string', description: 'install：本机 PNG/JPG（或现成 .pfi）路径' },
        imageBase64: { type: 'string', description: 'install：图片 base64（与 imagePath 二选一）' },
        layout: {
          type: 'object',
          description: 'install：叠层布局 {timeX,timeY,fontId,flags,color(0xRRGGBB)}；默认 (110,170,1,0x03,0xFFFA00)',
        },
        apply: { type: 'boolean', description: 'install：装完是否切到图片表盘（默认 true）' },
        confirm: { type: 'boolean', description: 'install 必须显式 true（会写手表 flash）' },
        enter: { type: 'boolean', description: 'pcmode：true=回电脑副屏（默认），false=回手表模式' },
      },
      required: ['action'],
    },
    output: {
      schema: output,
      render(args, value) {
        if (value.action === 'status') {
          return asText(
            `protorig_face status · face=${value.current}(${faceLabel(value.current)})`
            + ` · image=${value.valid ? `installed crc=${value.crc}` : 'not-installed'}`
            + ` · connected=${value.connected}`,
          );
        }
        if (value.action === 'switch') {
          return asText(value.ok
            ? `protorig_face switch OK · 当前 face=${value.current}（手表模式；需要副屏用 pcmode enter）`
            : `protorig_face switch FAILED · ${value.error}`);
        }
        if (value.action === 'pcmode') {
          return asText(value.ok
            ? `protorig_face pcmode OK · pcMode=${value.pcMode}`
            : `protorig_face pcmode FAILED · ${value.error}`);
        }
        return asText(value.ok
          ? `protorig_face install OK · ${value.image || 'image'} · crc=${value.crc} · ${value.seconds}s · 当前 face=${value.current}`
          : `protorig_face install FAILED · stage=${value.stage} · ${value.error}`);
      },
    },
    async execute(args) {
      const action = String(args?.action ?? 'status');
      if (!panel || typeof panel.faceSwitch !== 'function') {
        return { ok: false, action, error: '表盘服务不可用（插件未正确加载）' };
      }
      if (action === 'status') {
        const status = await panel.faceStatus({ withCrc: args?.withCrc === true }).catch((error) => ({ supported: false, error: error.message }));
        const job = typeof panel.faceInstallView === 'function' ? panel.faceInstallView() : null;
        return {
          ok: status.supported !== false,
          action: 'status',
          current: Number.isFinite(panel.faceId) ? panel.faceId : 0,
          connected: status.supported !== false,
          valid: status.valid === true,
          crc: String(status.crc ?? ''),
          stage: job?.running ? String(job.stage ?? '') : '',
          percent: Number.isFinite(job?.percent) ? job.percent : 0,
          error: String(status.error ?? ''),
        };
      }
      if (action === 'switch') {
        const id = normalizeFaceId(args?.id);
        if (id === null) {
          return {
            ok: false, action: 'switch', error: 'id 只支持 0（默认）/ 3（图片）—— face 1/2 已从固件删除', current: panel.faceId ?? 0,
          };
        }
        const result = await panel.faceSwitch(id);
        return {
          ok: result.ok !== false,
          action: 'switch',
          current: Number.isFinite(panel.faceId) ? panel.faceId : id,
          error: String(result.error ?? ''),
        };
      }
      if (action === 'pcmode') {
        const result = args?.enter === false
          ? await panel.exitPcMode?.()
          : await panel.enterPcMode?.();
        return {
          ok: result?.ok !== false,
          action: 'pcmode',
          pcMode: result?.pcMode === true,
          error: String(result?.error ?? ''),
        };
      }
      /* install */
      if (args?.confirm !== true) {
        return { ok: false, action: 'install', error: '未确认：install 会写手表 flash，必须传 confirm:true' };
      }
      let buffer = null;
      let imageName = '';
      try {
        if (typeof args?.imagePath === 'string' && args.imagePath.trim()) {
          imageName = basename(args.imagePath);
          buffer = fs.readFileSync(args.imagePath);
        } else if (typeof args?.imageBase64 === 'string' && args.imageBase64.trim()) {
          imageName = 'inline-image';
          const raw = args.imageBase64.includes(',')
            ? args.imageBase64.slice(args.imageBase64.indexOf(',') + 1)
            : args.imageBase64;
          buffer = Buffer.from(raw, 'base64');
        }
      } catch (error) {
        return { ok: false, action: 'install', error: `读图片失败：${error.message}` };
      }
      if (!buffer || buffer.length === 0) {
        return { ok: false, action: 'install', error: '缺少 imagePath 或 imageBase64' };
      }
      let pfi;
      let crcHex = '';
      let previewPng = null;
      try {
        if (/\.pfi$/i.test(imageName) && buffer.length === PFI_LEN) {
          const parsed = parsePfi(buffer);
          if (!parsed.ok) throw new Error('PFI 校验失败（header/blob CRC 不一致）');
          pfi = buffer;
          crcHex = parsed.imageCrc32.toString(16).toUpperCase().padStart(8, '0');
          previewPng = pfiToPreviewPng(buffer);
          imageName = `${imageName} (crc ${crcHex})`;
        } else {
          const packed = await packImageBuffer(buffer, args?.layout ?? {});
          pfi = packed.pfi;
          crcHex = packed.crcHex;
          previewPng = packed.previewPng;
          imageName = `${imageName} → ${packed.crcHex}`;
        }
      } catch (error) {
        return { ok: false, action: 'install', error: `图片转换失败：${error.message}` };
      }
      /* 本地缩略图缓存（best effort；装过之后设置页能显示"当前图片表盘"缩略图） */
      let thumbCached = false;
      try {
        thumbCached = Boolean(cacheThumb(crcHex, previewPng));
      } catch {
        /* 缓存不是关键路径 */
      }
      const started = await panel.faceInstallAndWait(pfi, { apply: args?.apply !== false });
      if (!started.ok) {
        return { ok: false, action: 'install', error: String(started.error ?? '安装启动失败') };
      }
      const view = started.view ?? {};
      return {
        ok: view.ok === true,
        action: 'install',
        current: Number.isFinite(panel.faceId) ? panel.faceId : 0,
        crc: String(view.crc ?? crcHex ?? ''),
        stage: String(view.stage ?? ''),
        percent: Number.isFinite(view.percent) ? view.percent : 0,
        seconds: Number.isFinite(view.seconds) ? view.seconds : 0,
        image: imageName,
        thumbCached,
        error: String(view.error ?? ''),
      };
    },
  };
}

export function stateTool({ panel }) {
  const output = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      connected: { type: 'boolean' },
      port: { type: 'string' },
      pcMode: { type: 'boolean' },
      passthrough: { type: 'boolean' },
      battery: { type: 'number' },
      bright: { type: 'number' },
      page: { type: 'number' },
      fps: { type: 'number' },
      ble: { type: 'boolean' },
      bleDisabled: { type: 'boolean' },
      bleReason: { type: 'string' },
      flashHold: { type: 'boolean' },
      deviceId: { type: 'string' },
      /* 断开时 battery/bright/page/fps 是上一次会话的缓存（panel-service 只在换表时才清），
       * 以前会原样报成 92%，看起来像板子还在线（2026-12-01 真机）。
       * true = 这条输出里的实时量已经不能当"当前值"用。 */
      stale: { type: 'boolean' },
    },
    required: ['ok', 'connected', 'port', 'pcMode', 'passthrough', 'battery', 'bright', 'page', 'fps', 'ble', 'bleDisabled', 'bleReason', 'flashHold', 'deviceId', 'stale'],
  };
  return {
    name: 'protorig_state',
    description: '只读查询 PROTORIG ES 手表面板状态（串口/电脑模式/透传/电池/亮度/页面）。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: output,
      render(args, value) {
        /* stale 时实时量一律显示 '—'：断开后这些是上次会话的缓存，写数字等于撒谎。 */
        const battery = !value.stale && Number.isFinite(value.battery) ? `${value.battery}%` : '—';
        const bright = !value.stale && Number.isFinite(value.bright) ? String(value.bright) : '—';
        const fps = value.stale ? '—' : String(value.fps);
        return asText(
          `protorig_state: ${value.connected ? 'connected' : 'disconnected'}`
          + `${value.port ? ` ${value.port}` : ''} · pc=${value.pcMode ? 1 : 0} · passthrough=${value.passthrough ? 1 : 0}`
          + ` · battery=${battery} · bright=${bright} · fps=${fps}`
          + `${value.deviceId ? ` · device=${value.deviceId}${value.stale ? '(上次)' : ''}` : ''}`
          + `${value.ble ? ' · BLE' : ''}`
          + `${value.bleDisabled ? ` · BLE已停用(${value.bleReason || '未知原因'})` : ''}`
          + `${value.flashHold ? ' · flashHold' : ''}`,
        );
      },
    },
    async execute() {
      const state = panel.stateForApi();
      /* 只认"当前有活链路"（USB 或 BLE）：panel-service 的 status.battery/bright/page
       * 断线后不清（只在换表时清），fps 又是插件自己的渲染帧率；断开后都别当实时量。
       * device（admin_id）是设备身份不是实时量，保留但由 render 标 (上次)。 */
      const live = state.connected === true || state.ble === true;
      return {
        ok: true,
        connected: !!state.connected,
        port: String(state.port ?? ''),
        pcMode: !!state.pcMode,
        passthrough: !!state.passthrough,
        battery: live && Number.isFinite(state.battery) ? state.battery : -1,
        bright: live && Number.isFinite(state.bright) ? state.bright : -1,
        page: live && Number.isFinite(state.page) ? state.page : -1,
        fps: live && Number.isFinite(state.fps) ? state.fps : 0,
        ble: !!state.ble,
        bleDisabled: state.bleDisabled === true,
        bleReason: String(state.bleReason ?? ''),
        flashHold: !!state.flashHold,
        deviceId: String(state.device?.id ?? ''),
        stale: !live,
      };
    },
  };
}

function notifyTool({ panel }) {
  const output = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      shown: { type: 'boolean' },
      via: { type: 'string' },
      durationSec: { type: 'number' },
      vibrated: { type: 'boolean' },
      note: { type: 'string' },
      error: { type: 'string' },
    },
    required: ['ok', 'shown', 'via', 'durationSec', 'vibrated', 'error'],
  };
  return {
    name: 'protorig_notify',
    description: '在手表上显示一条限时通知（USB 像素副屏）；BLE 只震动。审批/问答卡在屏时返回忙。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: '标题，≤24 字' },
        body: { type: 'string', description: '正文，≤100 字' },
        durationSec: { type: 'number', description: '显示秒数 1–30，默认 5' },
        vibrate: { type: 'boolean', description: '同时震一下，默认 true' },
      },
    },
    output: {
      schema: output,
      render(_args, value) {
        return asText(value.ok
          ? `protorig_notify: ${value.shown ? '已显示' : '未显示'} ${value.via}`
            + `${value.durationSec ? ` · ${value.durationSec}s` : ''}${value.vibrated ? ' · 震动' : ''}`
          : `protorig_notify FAILED · ${value.error}`);
      },
    },
    async execute(args = {}) {
      const value = await panel.showNotification(args);
      /* 不能直接 `...value`：标题/正文都为空时 panel 只回 { ok:false, error }，
       * schema 里 required 的 shown/via/durationSec/vibrated 就缺了 —— 和 0.4.22 修的
       * bleActive 是同一类错误（宿主判 invalid output，动作语义却没错）。
       * 这里显式补默认值，保证任何分支都满足封闭 schema。 */
      return {
        ok: value?.ok === true,
        shown: value?.shown === true,
        via: String(value?.via ?? ''),
        durationSec: Number.isFinite(value?.durationSec) ? value.durationSec : 0,
        vibrated: value?.vibrated === true,
        note: String(value?.note ?? ''),
        error: String(value?.error ?? ''),
      };
    },
  };
}

function vibrateTool({ panel }) {
  const output = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      ms: { type: 'number' },
      times: { type: 'number' },
      via: { type: 'string' },
      error: { type: 'string' },
    },
    required: ['ok', 'ms', 'times', 'via', 'error'],
  };
  return {
    name: 'protorig_vibrate',
    description: '让手表震动（提醒/找表）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ms: { type: 'number', description: '单次毫秒 20–2000，默认 180' },
        times: { type: 'number', description: '次数 1–5，默认 1' },
      },
    },
    output: {
      schema: output,
      render(_args, value) {
        return asText(value.ok
          ? `protorig_vibrate: ${value.times}×${value.ms}ms · ${value.via}`
          : `protorig_vibrate FAILED · ${value.error}`);
      },
    },
    async execute(args = {}) {
      const value = await panel.vibrate(args);
      return { ...value, error: value.error ?? '' };
    },
  };
}

function screenshotTool({ panel }) {
  const output = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      path: { type: 'string' },
      width: { type: 'number' },
      height: { type: 'number' },
      notice: { type: 'boolean' },
      pcMode: { type: 'boolean' },
      error: { type: 'string' },
    },
    required: ['ok', 'path', 'width', 'height', 'notice', 'pcMode', 'error'],
  };
  return {
    name: 'protorig_screenshot',
    description: '把手表当前画面按同一 renderer 渲成 PNG 并返回本机路径（配合 read_image 查看）。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: output,
      render(_args, value) {
        return asText(value.ok
          ? `protorig_screenshot: ${value.path} · ${value.width}x${value.height}`
            + `${value.notice ? ' · notice' : ''}${value.pcMode ? '' : ' · pcMode=0'}`
          : `protorig_screenshot FAILED · ${value.error}`);
      },
    },
    async execute() {
      const value = await panel.screenshot();
      return { ...value, error: value.error ?? '' };
    },
  };
}

/**
 * 默认表盘下半区面板（480×232，media 分区 I8）。
 *
 * 以前这个功能只在设置页里，agent 侧够不到——想验证一次底图更换就必须人肉点页面。
 * 这里补成一个工具，动作和设置页的分组一一对应（status / install / clear）。
 */
export function panelTool({ panel }) {
  const output = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      action: { type: 'string' },
      supported: { type: 'boolean' },
      valid: { type: 'boolean' },
      crc: { type: 'string' },
      width: { type: 'number' },
      height: { type: 'number' },
      y: { type: 'number' },
      size: { type: 'number' },
      stage: { type: 'string' },
      percent: { type: 'number' },
      seconds: { type: 'number' },
      error: { type: 'string' },
      warning: { type: 'string' },
    },
  };
  return {
    name: 'protorig_panel',
    description:
      'PROTORIG ES 默认表盘**下半区面板**（480×232，写 media 分区 I8，112,384 B）。'
      + 'action=status 查询当前面板的 CRC/尺寸（withCrc:true 会让固件读回 112 KB 复算，较慢）；'
      + 'install 把本机 PNG/JPG cover 成 480×232、256 色后经 USB 上传（会临时退出电脑模式，约 1–2 分钟，'
      + '需 confirm:true，需手表 USB 连接）；clear 恢复内置底图（固件只擦 header，立刻回内置图）。'
      + '注意：面板存在 media 分区，**不会被烧录擦除**——换完固件它还在，要回内置图必须 clear。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'install', 'clear'] },
        imagePath: { type: 'string', description: 'install：本机 PNG/JPG 路径（会 cover 裁切成 480×232）' },
        imageBase64: { type: 'string', description: 'install：图片 base64（与 imagePath 二选一）' },
        dither: { type: 'boolean', description: 'install：调色板抖动，默认 true' },
        withCrc: { type: 'boolean', description: 'status：让固件读回 112 KB 复算 CRC（较慢）' },
        confirm: { type: 'boolean', description: 'install 必须显式 true（会写手表 media 分区）' },
      },
      required: ['action'],
    },
    output: {
      schema: output,
      render(args, value) {
        if (value.action === 'clear') {
          return asText(value.ok
            ? 'protorig_panel clear OK · 已恢复内置底图'
            : `protorig_panel clear FAILED · ${value.error ?? '未知错误'}`);
        }
        if (value.action === 'install') {
          return asText(value.ok
            ? `protorig_panel install OK · crc=${value.crc} · ${value.seconds}s`
              + (value.warning ? ` · ${value.warning}` : '')
            : `protorig_panel install FAILED · stage=${value.stage ?? '?'} · ${value.error ?? '未知错误'}`);
        }
        /* supported=false 时不能只说"not-installed"——那看起来像"面板没装"，
         * 实际是当前链路根本查不了（BLE 不支持下半区面板）。 */
        if (!value.supported) {
          return asText(`protorig_panel status · 查不到（${value.error || '需要 USB 连接（BLE 不支持下半区面板）'}）`);
        }
        const panel = value.valid
          ? `installed crc=${value.crc} ${value.width}×${value.height} y=${value.y}`
          : 'not-installed（内置底图）';
        return asText(`protorig_panel status · ${panel}`);
      },
    },
    async execute(args) {
      const action = String(args?.action ?? 'status');
      if (!panel || typeof panel.panelStatus !== 'function') {
        return { ok: false, action, error: '面板服务不可用（插件未正确加载）' };
      }
      if (action === 'status') {
        const value = await panel.panelStatus({ withCrc: args?.withCrc === true })
          .catch((error) => ({ supported: false, error: error.message }));
        /* 面板状态里还有 len/rc/raw/withCrc 等调试字段，输出 schema 是封闭的，
         * 这里只投影声明的字段（并保证类型，null 会直接被宿主判为非法）。 */
        return {
          ok: !value.error,
          action,
          supported: Boolean(value.supported),
          valid: value.valid === true,
          crc: String(value.crc ?? ''),
          width: Number(value.width ?? 0),
          height: Number(value.height ?? 0),
          y: Number(value.y ?? 0),
          size: Number(value.len ?? 0),
          error: String(value.error ?? ''),
        };
      }
      if (action === 'clear') {
        const result = await panel.panelClear().catch((error) => ({ ok: false, error: error.message }));
        return {
          ok: result.ok === true,
          action,
          supported: true,
          valid: false,
          crc: '',
          width: 0,
          height: 0,
          y: 0,
          size: 0,
          error: String(result.error ?? ''),
        };
      }
      if (args?.confirm !== true) {
        return { ok: false, action, error: 'install 需要 confirm:true（会写手表 media 分区）' };
      }
      let buffer;
      try {
        if (typeof args?.imagePath === 'string' && args.imagePath.trim()) {
          buffer = fs.readFileSync(args.imagePath);
        } else if (typeof args?.imageBase64 === 'string' && args.imageBase64.trim()) {
          const raw = args.imageBase64.includes(',')
            ? args.imageBase64.slice(args.imageBase64.indexOf(',') + 1)
            : args.imageBase64;
          buffer = Buffer.from(raw, 'base64');
        }
      } catch (error) {
        return { ok: false, action, error: `读取图片失败：${error.message}` };
      }
      if (!buffer?.length) return { ok: false, action, error: '缺少 imagePath 或 imageBase64' };
      let packed;
      try {
        packed = await packPanelImageBuffer(buffer, { dither: args?.dither !== false });
      } catch (error) {
        return { ok: false, action, error: `面板图转换失败：${error.message}` };
      }
      const result = await panel.panelInstallAndWait(packed.blob).catch((error) => ({ ok: false, view: { error: error.message } }));
      const view = result.view ?? {};
      return {
        ok: result.ok === true && view.ok === true,
        action,
        supported: true,
        valid: result.ok === true && view.ok === true,
        crc: String(packed.crcHex ?? ''),
        size: Number(packed.size ?? 0),
        width: Number(packed.width ?? 0),
        height: Number(packed.height ?? 0),
        y: 0,
        stage: String(view.stage ?? ''),
        percent: Number(view.percent ?? 0),
        seconds: Number(view.seconds ?? 0),
        warning: String(view.warning ?? ''),
        error: String(view.error ?? result.error ?? ''),
      };
    },
  };
}

/**
 * 串口/BLE 的"让出来 / 收回来"。
 *
 * 插件在宿主进程内常驻，会一直占着 /dev/tty.usbmodem*（或 BLE 连接），而且每 1.5 s
 * 还会自己重连一次。用户/agent 想跑 CLI 脚本、`ble-e2e`、串口助手或自定义工具时，
 * 不先让开就必然撞"口被占用"，刚让开又会被插件抢回去。
 *
 * pause 带 TTL（默认 120 s）：脚本写崩了、agent 忘了 resume，也不会把插件永久挂起。
 */
export function connTool({ panel }) {
  const output = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      action: { type: 'string' },
      paused: { type: 'boolean' },
      connected: { type: 'boolean' },
      ble: { type: 'boolean' },
      /* snapshot() 一直返回它（resume 的成功判据用它），但 schema 漏了；
       * additionalProperties:false 会让宿主把整次调用判成 "invalid output"，
       * 而动作其实已经生效（2026-12-01 真机：pause 让出了串口却报错）。
       * 保留它：BLE 正在扫描/启动也算"通道可用"，只看 ble 会把这种情况判成失败。
       * 别删（历史 bug 见 CHANGELOG 插件 0.4.22）。 */
      bleActive: { type: 'boolean' },
      port: { type: 'string' },
      device: { type: 'string' },
      seconds: { type: 'number' },
      error: { type: 'string' },
      /* 2026-12-03：pause 现在先把表留在"可串口调试"的状态（见 pauseForScript）。 */
      pcMode: { type: 'boolean' },
      debug: { type: 'boolean' },
      notes: { type: 'string' },
    },
  };
  const snapshot = (action, extra = {}) => {
    const st = panel?.stateForApi?.() ?? {};
    return {
      ok: true,
      action,
      paused: Boolean(st.paused),
      connected: Boolean(st.connected),
      ble: Boolean(st.ble),
      bleActive: Boolean(st.bleActive ?? st.ble),
      port: String(st.port ?? ''),
      device: String(st.device?.id ?? ''),
      seconds: 0,
      error: '',
      pcMode: Boolean(st.pcMode),
      debug: false,
      notes: '',
      ...extra,
    };
  };
  return {
    name: 'protorig_conn',
    description:
      '让出 / 收回手表的串口与 BLE 连接。action=pause 会关串口、停 BLE 并暂停自动重连'
      + '（**跑 CLI 脚本、ble-e2e、串口助手或自定义工具前必须先调**，否则串口被插件占用或刚让开又被抢回）；'
      + 'seconds 是暂停时长（默认 120 s，5–3600），到期自动恢复，脚本崩了也不会永久挂起。'
      + '**2026-12-03 起 pause 默认 debug：让出之前先发 `pcmode 0`（电脑模式下 CDC RX 归二进制帧，'
      + 'shell 只收不以 A5 开头的包，不退出来串口命令没有回执）再发 `pds 0`（关自动深睡，否则屏灭进 PDS15 后 USB 整个消失、COM 号没了）；'
      + 'resume/自动恢复时会把 `pds 1` 还回去。想只让口、不动设备状态就传 debug:false。'
      + 'action=resume 立即恢复连接；action=status 查看当前是否暂停/连的哪个口。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'pause', 'resume'] },
        seconds: { type: 'number', description: 'pause 的暂停秒数（默认 120，范围 5–3600）' },
        debug: {
          type: 'boolean',
          description: 'pause 时先退电脑模式 + 关自动深睡（默认 true；串口调试必须保持 true）。',
        },
      },
      required: ['action'],
    },
    output: {
      schema: output,
      render(args, value) {
        if (value.action === 'pause') {
          return asText(
            `protorig_conn pause · 已让出串口/BLE · ${value.seconds}s 后自动恢复`
            + (value.debug
              ? `\r\n调试态：电脑模式已退（pcMode=${value.pcMode}）、自动深睡已关${value.notes ? ` · ${value.notes}` : ''}；resume/到期会自动 pds 1`
                + (value.notes ? '\r\n若 COM 口消失：拔插 USB 或拨 SW2 ON→OFF→ON（PDS15 醒来后 CDC 偶发不重新枚举）' : '')
              : '\r\n（debug:false：只让口，设备状态没动 —— 电脑模式下串口命令可能没有回执）'),
          );
        }
        if (value.action === 'resume') {
          const via = value.connected && value.port ? `USB ${value.port}`
            : value.ble ? 'BLE 通道已恢复（已连接或正在扫描）'
              : '未连接';
          return asText(value.ok
            ? `protorig_conn resume OK · ${via}`
            : `protorig_conn resume FAILED · ${value.error}`);
        }
        return asText(
          `protorig_conn status · paused=${value.paused} connected=${value.connected}`
          + ` · ble=${value.ble}${value.port ? ` · ${value.port}` : ''}`,
        );
      },
    },
    async execute(args) {
      const action = String(args?.action ?? 'status');
      if (!panel || typeof panel.stateForApi !== 'function') {
        return { ok: false, action, error: '面板服务不可用（插件未正确加载）', paused: false, connected: false, ble: false, bleActive: false, port: '', device: '', seconds: 0 };
      }
      if (action === 'pause') {
        if (typeof panel.pauseForScript !== 'function') {
          return { ...snapshot(action), ok: false, error: '当前插件版本不支持 pause' };
        }
        const result = await panel.pauseForScript(args?.seconds ?? 120, { debug: args?.debug !== false })
          .catch((error) => ({ error: error.message }));
        if (result?.error) return { ...snapshot(action), ok: false, error: String(result.error) };
        return snapshot(action, {
          paused: true,
          connected: false,
          ble: false,
          seconds: Number(result?.seconds ?? 0),
          pcMode: result?.debug?.pcMode === true,
          debug: result?.debug?.debug === true,
          notes: String(result?.debug?.error ?? ''),
        });
      }
      if (action === 'resume') {
        const result = await panel.reconnectNow().catch((error) => ({ opened: false, error: error.message }));
        const view = snapshot(action);
        /* 成功判据是"有通道可用"，不是"USB 打开了"：没插线时 BLE 才是路径
         * （2026-11-22 用户反馈 resume 在 BLE 能连时仍报 FAILED）。 */
        const bleReady = result?.ble === true || view.bleActive;
        const ok = result?.opened === true || bleReady;
        let error = '';
        if (!ok) {
          error = String(result?.error
            ?? (result?.bleReason
              ? `没找到手表：USB 未连接，蓝牙也不可用（${result.bleReason}）`
              : '没找到手表：插好线 / 进电脑模式后重试'));
        }
        return { ...view, ok, paused: false, ble: view.ble || bleReady, error };
      }
      return snapshot(action);
    },
  };
}

/** 注册到 DSH tools 服务；没有 tools 服务的 profile 里自动跳过。 */
export function registerTools(ctx, { panel, flash, firmware, logger }) {
  if (typeof ctx?.inject !== 'function') return;
  ctx.inject(['tools'], (sctx) => {
    const disposers = [];
    try {
      disposers.push(sctx.tools.register(flashTool({ flash, firmware })));
      disposers.push(sctx.tools.register(faceTool({ panel })));
      disposers.push(sctx.tools.register(panelTool({ panel })));
      disposers.push(sctx.tools.register(connTool({ panel })));
      disposers.push(sctx.tools.register(stateTool({ panel })));
      disposers.push(sctx.tools.register(notifyTool({ panel })));
      disposers.push(sctx.tools.register(vibrateTool({ panel })));
      disposers.push(sctx.tools.register(screenshotTool({ panel })));
      logger.info('agent 工具已注册：protorig_flash(list/install/build/flash/wait-boot/enter-download/rollback) / protorig_face / protorig_panel / protorig_conn / protorig_state / protorig_notify / protorig_vibrate / protorig_screenshot');
    } catch (error) {
      logger.warn(`agent 工具注册失败：${error.message}`);
    }
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* ignore */
        }
      }
    };
  });
}
