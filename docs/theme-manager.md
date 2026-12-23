# 主题管理、升级与恢复

本文仅适用于桌面聚合包 `beauticode-desktop` 中包含 `themes --help` 与 `doctor --ui` 的候选版本。`beauticode-linux`、独立 `beauticode-dsh` 与稳定版 `1.0.1` 均不含这两个命令行入口。新版沿用现有目录和 v1 格式。

升级前请按顺序完成灾备准备。测试或试用阶段请优先使用独立的 `--root <本机绝对目录>`，避免触碰实机数据或启动接线。

1. 退出对应客户端，并按下方「避免与守护并发写入」确认该宿主没有受管守护运行。
2. 按[回退手册](../ROLLBACK.md)使用 `scripts/rollback.mjs`，为每个宿主数据目录创建离线灾备副本，并校验 `--sha256` 清单哈希。
3. 将灾备副本离线保存。副本可能包含宿主令牌和私有状态，不可当作主题包分享。
4. 单独保留外部引用的原图、视频及原路径。媒体引用仍依赖原文件，灾备副本不会复制这些外部文件。

## 打开页面

```shell
beauticode-desktop themes manage --host codex
beauticode-desktop doctor --ui --host codex
```

`--host` 支持 `codex|dsh|workbuddy|cursor|doubao|doubaowork`，省略时默认 `codex`。你也可以通过 `--root <本机绝对目录>` 指定独立的宿主数据目录。运行 `doctor --ui` 时，`--ui` 须紧跟在 `doctor` 之后。

将终端打印的私有地址粘贴到本机浏览器即可访问，按 Ctrl+C 可关闭服务。该地址相当于当前会话的访问权限，不要复制到工单、截图或共享日志中。

在 `doctor --ui --host <宿主>` 中，`--host` 只决定下方展示哪个宿主的主题库。上方诊断列表仍来自原有只读 Doctor，且会检查全部六个宿主。复制报告只包含 Doctor 输出，独立诊断端会拒绝所有写入。页面上的修复命令仅生成文本，需要在终端中核对后再手动执行。

使用 `--root` 打开独立目录时，管理器和 Doctor 的修复命令会保留 `--root "ROOT"` 占位符，避免将实际目录写入剪贴板。请把 `ROOT` 替换为启动时使用的本机绝对目录。保留占位符会导致命令被拒绝，删除整个参数则会指向默认主题库。独立目录模式只提供预览命令，核对目录和预览结果后再手动追加 `--confirm`。

![主题库示例](screenshots/library-light.png)

## 客户端兼容性

| 宿主 | 保存位置 | 能力和限制 |
| --- | --- | --- |
| Codex（`codex`）、DeepSeek Harness（`dsh`） | 各自 `hosts/<宿主>` 下的 `active` 和 `saved` | 支持本地管理（`manage`/`list`/`edit`/`apply`/`delete`）、失效重连（`relink`）、配置备份、媒体归档、跨这两个宿主复制（`copy`）及快照恢复（`recover`） |
| WorkBuddy（`workbuddy`） | 配置目录下的 `beauticode/state.json` | 支持本地管理与重连，不支持导出、导入、复制及 `recover`。写入前须停用守护；管理器仅检测 `wb-runner.pid` 是否存在，不能仅凭 `workbuddy uninstall` 成功或该 PID 文件消失就认定守护已停止，编辑前须通过系统进程列表确认无 `wb-cdp-runner.mjs --watchdog` 进程运行 |
| Cursor（`cursor`）、豆包（`doubao`）、豆包工作（`doubaowork`） | 各自 `hosts/<宿主>` 目录中的 `state.json` | 能力同上，检测到 `runner.pid` 会拒绝写入。动态场景（`scene`）项目需回到原客户端管理。`beauticode-linux` 不含本 CLI，Linux 也不提供豆包或豆包工作客户端 |

旧宿主不与管理器共用写锁。操作期间请保持宿主和守护离线，不要同时在旧窗口中修改设置。管理器只更新持久化数据，重开客户端后生效。

### 避免与守护并发写入

`beauticode-desktop` 没有通用的 `stop` 命令。请勿手动删除 `wb-runner.pid` 或 `runner.pid`，也不要手动终止进程。

- 测试或演练请使用独立的 `--root <本机绝对目录>`，无需停用任何实机守护，也不会改动桌面启动接线。
- 编辑实机数据前，先退出目标客户端。`dsh` 仅通过插件接入，没有后台守护，直接退出 DeepSeek Harness 即可，不要为了停用守护而运行 `dsh uninstall`。
- 仅支持守护启动接线的五个宿主（`codex`、`workbuddy`、`cursor`、`doubao`、`doubaowork`）在守护运行时需使用 `<host> uninstall` 停止受管守护。该操作不是单纯暂停，它会同时移除启动接线（Codex 的计划任务或 Run 键、WorkBuddy 的启动 VBS 及受管 `WORKBUDDY_REMOTE_DEBUGGING_PORT` 用户环境变量、Cursor/豆包/豆包工作的启动 VBS）与对应宿主的 beautiCode 背景版开始菜单快捷方式，但保留已保存主题与宿主数据。
- **WorkBuddy 额外确认**：在 Windows 上，`workbuddy uninstall` 报告成功或 `wb-runner.pid` 不存在，**不能**证明 WorkBuddy 守护已停止。`scripts/wb-setup.mjs` 会将进程查询失败当作空列表并忽略 `taskkill` 的退出码，随后仍删除 `wb-runner.pid` 并报告完成；而主题管理器仅凭该 PID 文件是否存在拦截写入。因此编辑 WorkBuddy 实机数据前，除运行 `workbuddy uninstall` 外，还必须通过系统进程列表（查看完整命令行）确认已没有任何 `wb-cdp-runner.mjs --watchdog` 进程在运行；若仍看到该进程，请勿编辑实机数据。
- 编辑完成后，请使用同一个本地已验证 `beauticode-desktop` 可执行文件运行 `<host> install` 恢复启动接线并重启守护，再运行 `<host> status`（必要时辅以 `<host> health`）核对状态。单宿主 `<host> install` 只恢复该宿主的启动接线与守护，不会重建背景版开始菜单快捷方式，快捷方式由 `all install` 创建。

历史数据缺少可靠身份时，管理器不会猜测当前主题。列表体积统计以托管媒体为主，本地引用不会生成额外托管副本。各宿主的透明度、音量等私有设置由原宿主保留，跨宿主复制不会迁移这些设置。

## 备份、恢复及复制

```shell
beauticode-desktop themes list --host codex
beauticode-desktop themes export --host codex --directory ./settings-backup
beauticode-desktop themes export --host codex --directory ./portable --media
beauticode-desktop themes import --host dsh --directory ./portable
beauticode-desktop themes import --host dsh --directory ./portable --mode keep --confirm
beauticode-desktop themes import --host codex --directory ./settings-backup --mode replace --confirm
beauticode-desktop themes copy --host codex --to dsh --id THEME_ID --media
```

导出和导入可按以下步骤操作。

1. 选择一个新的本机目标目录，目录必须位于主题库之外。
2. 省略 `--id` 可导出所有用户主题，重复传入 `--id` 可选择多项。
3. 默认只导出配置文件（`config.json`）。它仅用于更新本机同 ID 且同类型的已有主题，恢复时须显式传入 `--mode replace --confirm`。
4. 传入 `--media` 才会打包图片、视频和海报，此时本地引用会转为托管文件。
5. 先运行不带 `--confirm` 的导入命令预览变更，核对后再追加 `--confirm` 写入。

跨客户端复制（`copy`）遵循相同流程。

1. 指定 `--id`、`--to codex|dsh`（须与源宿主不同）以及 `--media`。`copy` 不支持 `--root`。
2. `copy` 会复用同一套归档校验。先查看预览，再追加 `--confirm`。
3. 写入始终采用 `keep` 模式，不会覆盖目标宿主已有的保存项。

导入仅接受版本化的本地目录，不支持压缩包或网络链接。文件哈希只能发现数据损坏，无法确认发送者身份，请只从可信来源恢复。

冲突处理与容量限制如下。

- 默认 `keep` 模式会保留已有主题并跳过重复项。
- `copy` 会为 ID 冲突项分配新 ID，`replace` 只替换相同 ID。不同 ID 允许同名。
- 系统依据媒体哈希、类型和效果检测重复项。
- Codex 和 DSH 目标库默认限制 20 个保存主题和 2 GiB 托管媒体，超出限制时操作会失败。
- 完整库的暂存目录和长期快照都会占用磁盘空间。操作前请检查剩余空间，系统不会自动清理快照。

## 失效素材

```shell
beauticode-desktop themes relink --host codex --id THEME_ID --file "D:\Wallpapers\snow.mp4"
beauticode-desktop themes relink --host dsh --from "D:\Old" --to "E:\Moved"
```

重连只处理失效的本地引用，外部原文件保持原地不动。Codex 和 DSH 的视频封面由主题库保管。封面丢失或损坏时，批量重连会跳过该主题，单项重连会提示先恢复封面。

如果丢失的是库内图片、视频或封面，且主题配置仍然完好，请使用导出时带有 `--media` 的备份。下面的命令只预览指定 ID 的替换操作。确认预览为 `replace` 后再追加 `--confirm`。替换会恢复该保存项的媒体和设置，若需更新当前背景，请重新启用。没有媒体备份时，可在客户端重新导入原文件。

```shell
beauticode-desktop themes import --host codex --directory ./portable --id THEME_ID --mode replace
```

1. 选择匹配方式。使用 `--file` 时必须指定单个 `--id`，且不能与 `--from` 或 `--to` 同时使用。使用 `--from` 和 `--to` 时可省略 `--id`，也可重复指定多项。目录映射只按完整相对路径匹配，不会搜索同名文件。
2. 先运行预览命令，核对旧路径、新路径和文件摘要。
3. 核对无误后再追加 `--confirm`。确认阶段会重新校验当前文件摘要，操作期间请保持目标目录不变。

重连后的生效方式因宿主而异。对于 Codex 和 DSH，仅修复保存项不会强行替换运行中的背景。若返回 `reapplyRequired`，可在管理器中重新启用该主题，或运行 `beauticode-desktop themes apply --host codex --id THEME_ID --confirm`。对于原生 `state.json` 宿主，如果当前壁纸指向原失效路径，配置会同步更新，重开客户端后生效。

## 误删、快照与回退路径

```shell
beauticode-desktop themes recover --host codex
beauticode-desktop themes recover --host codex --snapshot SNAPSHOT_NAME --id THEME_ID
```

对于 Codex 和 DSH，持久快照 `snapshots/library-*` 仅在保存库变更（`mutateLibrary` 操作，包括 `edit`、`delete`、已确认的 `relink`、已确认的 `import`、已确认的 `copy` 与已确认的 `recover`）前创建。先运行 `themes recover` 预览快照内容，确认后再追加 `--confirm`。本机 `snapshots/library-*` 中的已删除项会按原 ID 恢复，已有项一律保留。该命令只适用于本机受信任的快照。

Codex 和 DSH 的 `apply` 不会创建持久的 `snapshots/library-*` 快照。它只在切换当前背景前建立临时活动备份 `snapshots/snap-*`，成功后即刻删除，不提供 `apply` 撤销或回退承诺。

其他原生 `state.json` 宿主（`workbuddy`、`cursor`、`doubao`、`doubaowork`）的备份机制相互独立，不支持 `recover`，写入前会自动生成 `state-backup-*.json`，需要按以下步骤手动恢复。

1. 先将当前的 `state.json` 另存一份备份。
2. 打开对应的 `state-backup-*.json`，核对需要找回的条目。
3. 按需合并字段，并保留后续新增的记录。不要直接用旧备份覆盖整个文件。

管理器、归档与图形诊断均按需启动。遇到问题时，仍可继续使用原客户端入口和只读命令 `beauticode-desktop doctor --json`。视频节能在支持的宿主上会监听窗口可见性和电池事件，未接电且电量不高于 20% 时自动暂停。集成方可在挂载前给根元素设置 `data-bc-smart-energy="off"`。旧版显式播放进度写入接口仍保留。

需要完整回退程序或恢复升级前数据时，请按[回退手册](../ROLLBACK.md)分开处理程序和数据。

1. 停止所有写入操作，将故障后的当前数据另行备份到独立的新目录。
2. 运行 `scripts/rollback.mjs package`，校验并将已验证的 `1.0.1` 程序包解包到空闲路径，然后在隔离环境中核对。
3. 运行 `scripts/rollback.mjs restore --to <新目录>`，配合升级前单独保存的 `--sha256` 清单哈希，将旧快照恢复到尚不存在的新目录。
4. 仅在命令输出 `verified: true` 后核对恢复结果，再人工合并所需数据。

回退工具默认只读。即使传入 `--apply`，也不会原地覆盖现有目录。
