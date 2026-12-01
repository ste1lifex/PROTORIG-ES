# 更新日志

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
