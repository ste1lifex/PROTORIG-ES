# 更新日志

## 2026-12-09 · 插件 0.4.25 更新链实测 + 文档更正

- **DSH 内更新可用（Windows，宿主运行中）**：公开 0.4.24 → 0.4.25、本地 tarball 0.4.25 → npm 0.4.25、
  tarball 0.4.25 → 另一个本地 tarball 三条路径都用 DSH 自带 pnpm 实测成功；装完提示重启，重启后加载新版本。
  **日常升级不需要退出 DSH**。前提是依赖集合不变（0.4.24 与 0.4.25 的 dependencies 完全一致）。
- 更正 README：删掉"桌面插件管理器的更新还未接入这套流程"和"局域网试验版"两处表述；
  写清三条实测路径、以及仍然需要退出 DSH 的两类例外（开发期 `link:` junction / 半更新状态），
  并保留"报错可能已装上、先核对两处版本"的排查说明。
- 插件本身没有改代码/依赖；0.4.25 仍是烧录链升级。
- 发版规则（写给以后）：**改原生依赖的版本不能指望宿主内更新**——更新会替换宿主已映射的
  `.node`，Windows 报 `EPERM`，必须让用户退出 DSH 装一次。依赖不变才能"像其他插件一样更新"。

## 2026-12-04 · 插件 0.4.25（烧录链：进下载模式 / 清单覆盖 / 构建 / 烧后核对）

面向公网的升级版（**公开包仍只带 1.6 线固件**；V1.7 工作区用开发清单看 v17）。

- **进下载模式改由插件自己做**（新 `src/download-mode.mjs`，Windows/macOS 共用）：
  2026-12-04 真机上 `flash.ps1 -AppPort` 发完 `reboot uart` 空等 25 s 报 `No new port appeared`，
  而板子还停在应用口回 `adminid`（隔一分钟手动再发一次，ROM 口立刻出现）。现在：
  先 probe（`adminid`，最多 2 次 × 3 s）确认 shell 活着 → `reboot uart` 最多 3 次（间隔 1.8 s）
  → 按 USB 描述符认 ROM 口（`VID 349B` 且无 `MI_00`；或"应用口消失 + 唯一手表口"；macOS
  同路径重新枚举要求"先消失过"）。失败归因拆成两件事：`no-shell-reply`（命令没被 shell 收下）
  与 `no-rom-port`（口没出现），消息里带 **SW3(BOOT) + SW1(RST)** 手工步骤与最后一次串口记录。
  Windows 侧因此改用 `flash.ps1 -Port` 直烧（不再把 -AppPort 的空等当唯一路径）。
- **开发期清单覆盖**（P0-2）：新增 `PROTORIG_MANIFEST` 环境变量与配置 `flash.manifestPath`
  （运行时现读，不用重启宿主）。公开包内 `firmware-manifest.json` 只带 1.6 线；
  V1.7 工作区新增 `firmware-manifest.dev.json`（v16 + v17 1.7.2），清单里的 bin 相对清单目录解析。
  以后把固件复制进 `node_modules/dsh-protorig-panel` 的手抄做法可以停了。
  `package.json` 的 `files` 改为 `firmware/protorig_v16_*.bin`（v17 bin 与开发清单都不进公开包），
  `npm run check:release` 新增发布闸门：公开清单出现非 v16 板型 / 引用了不存在的 bin / files 整目录带
  `firmware`，任一都 FAIL。
- **本地 bin 的烧前备份降级**（P0-3）：`installLocalBin` 默认 `backup=auto` —— 清单里没有这块板的
  镜像时"警告 + 跳过"（结果里带 `warning`），不再让默认值把 flash 变成不可用；显式 `backup:true`
  仍然严格（没有镜像就拒绝），`backup:false` 明确跳过。
- **新增 `action=build`**（P1-1）：跑固件工程的构建脚本（Windows `firmware/lvgl_test/build.ps1` /
  macOS `build-mac.sh`，**构建时 TEMP/TMP 指到插件数据目录**——宿主 %TEMP% 不可写就是那天
  `Permission denied` 的根因），再按"清单外本地构建"烧 `build/build_out/protorig_m2_bl616.bin`；
  一次调用完成 build + flash，返回 `size / sha256 / buildLogTail`，不改仓库 manifest。
- **新增 `action=wait-boot`**（P1-2）：烧完 `needsPowerCycle=true`；用户拨 SW2 后轮询应用口，
  读 `adminid` 的 `fw=`/`build=` 与烧入项比对（`bootVerified / observedFw / observedBuild /
  expectedFw / expectedBuild`）；面板没连上时用直连探测兜底。本地构建的期望版本读 `fw_version.h`。
- **新增 `action=enter-download`**：只把板子送进 ROM 下载模式（不烧），返回 `romPort` + transcript，
  之后可用 `flash {bin, board, romPort}` 直烧。
- 工具 `protorig_flash` 的 output schema 同步新增 `buildLogTail / bootVerified / observedFw /
  observedBuild / expectedFw / expectedBuild / warning / manifest`（schema 是 `additionalProperties:false`
  + required 全量，漏一个字段整次调用就会 invalid output）。
- 面板新增 `readyForFlash()`（烧录前退电脑模式 + `pds 0`）；**`protorig_conn pause` 不再是烧录前置**，
  README 口径已同步（pause 只给外部 CLI / 串口助手用）。
- Windows 与 macOS 同构：两个后端共用 `download-mode.mjs` 与同一套失败归因；macOS 侧删掉重复的
  等口/reboot 实现。
- 测试：244 → 270 个用例全绿（新增 `test/download-mode.test.mjs`、`test/firmware-flow.test.mjs`
  与两端"进下载模式失败/成功"链路）；`npm run check:release` PASS。
- **真机验收（需要人配合）**：`action=build` 一次完成编译 + 烧录；烧完拨 SW2 后 `action=wait-boot`
  报 `bootVerified=true`；v16-only 清单 + v17 板 `flash {bin, board:"v17"}` 不再被备份阶段拒绝；
  "第一次 reboot 无效、第二次成功"的路径由 fake 后端单测覆盖，真机只需确认一次正常烧录即可。

## 2026-12-03 · 插件 0.4.24（选型烧录 + 串口调试）

- **板型识别与选型烧录**：固件 `adminid` 新增 `board=v16|v17` 与运行期 `imu=`（U5 WHO_AM_I），
  BLE `GET_INFO` 末尾追加板号字节（旧客户端忽略尾部）。插件据此显示"V1.7 · 1.7.0"，
  并用内置 `firmware-manifest.json`（board/version/file/sha256）选固件；**跨板型直接拒绝**
  （1.6/1.7 的 RTC 驱动不同，混烧表现为时间/闹钟乱跳）。1.6 线固件没有 `board=`，按 `fw=1.6.x` 推断。
- **烧前备份 + 烧后校验 + 失败回滚**：备份把清单里"这块板 + 正在跑的版本"的已知良好镜像复制到
  `<DATA_DIR>/firmware-backup/<时间>-<板型>-<版本>/app-image.bin`（带 `backup.json`）；
  烧后校验用 BLFlashCommand 自己打印的主机侧/设备侧 SHA（同一次 ROM 会话，不回读）；
  写后校验失败会自动把备份镜像写回。手动回滚 `protorig_flash action=rollback`。
  **为什么不是 flash dump**：ROM 工具一次调用只能做一个操作，先读一次会让随后的写入握不上手
  （2026-12-03 实测，连续两次调用第二次必然 Handshake failed），详见 README「烧录」。
- **agent 工具 `protorig_flash` 扩成四个动作**：`list` / `install {version?}` / `rollback` / `flash {bin, board?}`。
  清单外的本地 bin 必须显式给 `board`，插件拿它核对设备；写 flash 仍要求 `confirm:true`。
- **串口调试不再"让口即失联"**：`protorig_conn pause` 默认 `debug:true`，让出前先发 `pcmode 0`
  （电脑模式下 CDC RX 归二进制帧，shell 只收不以 `0xA5` 开头的包）和 `pds 0`
  （关自动深睡，否则屏灭进 PDS15 后 USB 消失、COM 号没了）；`resume`/到期自动 `pds 1`。
  找不到串口时提示"USB 可能没重新枚举：拔插 USB 或拨 SW2"（AGENTS 坑 17）。
- **设置页**：高级 · 烧录改为"当前板型 + 清单版本下拉 + 按清单烧录 / 回滚"，本地 bin 保留为专家模式。
- **npm 包**：`dsh-protorig-panel@0.4.24`（公开发布包只带 1.6 线固件；V1.7 尚未公开发布，
  V1.7 工作区的插件副本带 v16 + v17 两条）。
- 固件 1.6.0 不变；1.7 固件新增 board/imu/GET_INFO 板号，见固件仓库。

## 2026-12-01 · 插件 0.4.23（文档版）

- 只更新文档，**代码与 0.4.22 相同**：插件 README 开头加升级须知——本插件注册 agent 工具、带客户端 bundle、依赖原生模块（serialport / noble / canvas），宿主无法热替换，**升级后必须重启 DSH 才会加载新版本**。
- 说明「更新报错但可能已经装上」：DSH 安装失败时只回滚 `package.json` / `pnpm-lock.yaml`，**不回滚 `node_modules`**；Windows 上宿主占用 `@serialport/bindings-cpp` 时 pnpm 替换会报 `EPERM`，于是可能出现"报错但文件已是新版本"。补充了核对版本与 `pnpm install --frozen-lockfile` 收敛步骤，以及最稳的「退出 DSH 再升级」顺序。
- **npm 包**：`dsh-protorig-panel@0.4.23` 已发布到[公网 npm](https://www.npmjs.com/package/dsh-protorig-panel)。

## 2026-12-01 · 插件 0.4.22

- **修 `protorig_conn` 报 invalid output**：`pause`/`resume`/`status` 的返回值里一直带着 `bleActive`，但工具输出 schema 没声明它，宿主会把整次调用判成非法——其实动作已经生效（`pause` 确实让出了串口）。补上字段后三个动作都能正常返回。
- **通知工具补齐必填字段**：标题/正文都为空时面板只返回错误，`protorig_notify` 以前会缺 `shown`/`via`/`durationSec`/`vibrated`，同样会被判成非法输出；现在任何分支都返回完整结构。
- **烧录失败说清原因**：不再一律 `stage=error` 加"没进下载模式 / 端口错"两条猜测。现在 `stage` 保留失败阶段，`failureKind` 区分 `tool-crash`（烧录工具/脚本自己崩了）、`no-rom-port`（等不到下载口）、`verify-failed`（校验失败），并保留最后几行原始 `logTail`；Windows 与 macOS 后端同一套归因。
- **断开时不再显示上次的电量**：`protorig_state` 在 USB/BLE 都不在线时把 `battery`/`bright`/`fps` 留空并标 `stale`，设备编号保留但显示为 `(上次)`，不会再出现"disconnected 却报 92% 电量"。
- **npm 包**：`dsh-protorig-panel@0.4.22` 已发布到[公网 npm](https://www.npmjs.com/package/dsh-protorig-panel)，可用 `npm i -g dsh-protorig-panel@0.4.22` 安装；DSH desktop profile 已升级到 0.4.22 并实机验证（`protorig_conn status` 不再报 invalid output）。
- 手表固件仍为 1.6.0，本版只更新插件（0.4.22）。

## 2026-11-22 · 插件 0.4.21

- **修手表连不上的真因**：`checkRuntime()` 曾把等待蓝牙就绪的 8 s 超时也当永久失败，置 `disabled=true` 后没有任何代码清掉，扫描/重试/探测都被挡在门口，只能重载插件恢复。现在超时只当次失败，不缓存、不禁用。
- **自动与手动恢复**：适配器 `stateChange → poweredOn` 自动清账；「探测蓝牙」、重连/`resume`、蓝牙开关由关→开也会清掉禁用缓存。
- **看得见**：设置页概览在蓝牙被停用时显示「蓝牙通道已停用（自动恢复失败）：<原因>」横幅；`protorig_state` 输出 `BLE已停用(<原因>)`。
- **探测不再静默**：扫不到时显示「蓝牙不可用：<原因>」，通道正常但没扫到表时提示「未发现手表广播（蓝牙通道正常）」。
- **`protorig_conn resume`**：没插 USB 但 BLE 可用时也报成功，文案区分 USB / BLE 通道。
- 固件仍为 1.6.0，本版只更新插件。

## 2026-11-22 · 插件 0.4.20

- **连接开关语义修正**：关闭「USB 连接」/「蓝牙连接」会立刻停掉该通道——包括已经在跑的 BLE 扫描。此前只做到"下次不再开始扫描"，残留的扫描会继续收广播、扫到手表还会自动连上；「断开」也补上了同样的漏洞。
- **设置页**：两个连接开关与「设备探测」从最底部移到「概览」，分组由 7 个收敛为 6 个；概览新增「已暂停（手动断开）」「两个通道都已关闭」两种状态。
- **包内脚本**：`tools/pnpm-dsh.sh`、`build-mac.sh`、`setup-mac-build.sh` 恢复可执行位，README 里的 `./tools/pnpm-dsh.sh` 不再 Permission denied。
- 手表固件仍为 1.6.0，本版只有插件更新。

## 2026-11-21 · 首个公开版本

- **手表固件 1.6.0**提供默认表盘、图片表盘、下半区换图、设置、秒表、计时器、闹钟与通知卡。电脑模式支持 USB 像素透传、触摸回传和 BLE 卡片，息屏时保持宿主会话。版本号与构建时间可通过 `adminid` 查看。详见[固件文档](firmware/README.md)。
- **DSH 插件 0.4.19**提供会话与电脑指标面板、手表端审批和问答、设备绑定、表盘安装，以及 Windows/macOS 烧录入口。BLE 问答超时后，手表提示在电脑上继续操作。详见[插件文档](plugin/dsh-protorig-panel/README.md)。
- **npm 包**：`dsh-protorig-panel@0.4.19` 已发布到[公网 npm](https://www.npmjs.com/package/dsh-protorig-panel)，可用 `npm i -g dsh-protorig-panel@0.4.19` 安装。
- **硬件资料**包括 V1.6 原理图 PNG、有底盖与一体式表壳，以及电脑模式底座 V9.1。详见[原理图](schematic/README.md)与[结构设计](design/README.md)。
