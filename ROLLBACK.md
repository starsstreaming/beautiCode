# beautiCode 桌面包回退与数据恢复

本轮开发基线为上游 main 的 `60f05a52f665dd227ca5aef82d83e67a68adb01b`。正式包 `beauticode-desktop@1.0.1` 的 npm 完整性为 `sha512-objJMSpzEoOzOapbwOjStOTklIoFACSqlaehQNOtz+S9NkHIDbevsaHezWilFk9+Ol6zIXeiHfCjP6MR7WOY8Q==`。这两个基线分别用于源码比较和程序恢复。npm 未提供 gitHead，不能用同名 Git 标签替代压缩包。

完整灾备副本可能包含宿主令牌和私人状态，只能离线保存在受保护的本机目录。它和可选择媒体的主题导出用途不同。禁止把灾备目录作为主题包分享。

本工具在源码仓库运行，要求 Node.js 22+，解包需要系统 tar。所有路径显式传入。默认只读，写入需要 `--apply`。工具只创建新目录，不替换现有文件，不切换客户端使用的根目录，也不安装启动项或运行安装脚本。

## 升级前保留原始数据

先停止对数据目录的写入，确认本地目录和备份所在磁盘空间。选择已经存在且可信的父目录，把下例的 `$root` 改成要保护的完整数据根。若只选一个宿主的根目录，备份也只覆盖该目录。用独立路径保存每次备份。以下命令在仓库根目录的 PowerShell 中运行。

```powershell
$root = 'D:\example\store'
$backup = 'D:\example\before-upgrade'
$old = 'D:\example\beauticode-desktop-1.0.1.tgz'
node scripts/rollback.mjs backup --root $root --backup $backup
if ($LASTEXITCODE) { throw 'Backup preflight failed' }
node scripts/rollback.mjs backup --root $root --backup $backup --apply
if ($LASTEXITCODE) { throw 'Stop upgrade' }
$pin = (Get-FileHash -Algorithm SHA256 "$backup\manifest.json").Hash.ToLowerInvariant()
node scripts/rollback.mjs verify --backup $backup --sha256 $pin
if ($LASTEXITCODE) { throw 'Stop upgrade' }
```

将输出中的清单 SHA-256 单独保存，恢复时使用升级前的值。未提供 `--sha256` 时只检查副本与清单的一致性，无法识别同时被替换的清单和数据。清单和计划含本机路径、文件名，按私人数据保管。

备份包括隐藏文件、未知文件、空目录及其相对路径。逐文件流式计算 SHA-256，复制后复查源和副本。发现提交标记、符号链接、目录联接、特殊文件、路径重叠或无法读取时中止。文件字节与目录结构是核验范围，权限、时间戳、备用数据流、硬链接关系及外部引用媒体不在其中。使用本地引用的图片和视频应另行保留原文件及路径。请勿在有并发写入或不可信进程可替换目录的环境中操作。

## 故障后分开处理程序和数据

1. 暂停写入。按上节方法将当前数据再备份到另一个新目录，另存其清单哈希，保留故障后新增内容。
2. 校验官方包，先查看计划，再解到空闲路径。官方 1.0.1 压缩包的 SHA-256 固定为 `2824abd7641c66119d4d2777bffb87875eed423415bcea84763cb7e944053412`。npm 的 gitHead 不可用。源码基线 `60f05a52f665dd227ca5aef82d83e67a68adb01b` 仅用于本轮候选替代包。

```powershell
$stage = 'D:\example\rollback-1.0.1'
node scripts/rollback.mjs package --tarball $old --to $stage
if ($LASTEXITCODE) { throw 'Package preflight failed' }
node scripts/rollback.mjs package --tarball $old --to $stage --apply
if ($LASTEXITCODE) { throw 'Package extraction failed' }
```

程序副本在 `$stage\package`。此步骤不会更改当前安装或运行中的守护进程。需要切换版本时，先在隔离前缀测试旧包，确认旧版能读当前数据，再按原部署方式单独安排切换。不要直接在唯一的数据副本上试运行。

3. 使用升级前的 `$backup` 和已单独保存的 `$pin` 对比原目录。原目录一致时返回 `already identical`。任何新增、修改、删除、文件类型变化或整个根缺失都返回 `blocked` 和非零退出码。即使指定 `--apply` 也不会原地写入。校验错误需先排查，禁止忽略。

```powershell
node scripts/rollback.mjs restore --root $root --backup $backup --sha256 $pin
```

4. 需要旧数据时，将 `--to` 指向尚不存在的独立目录，先看计划，确认后写入。已存在的空目录也会被拒绝。中断或验证失败的输出不要使用，保留现场并选择另一个新路径重试。

```powershell
$copy = 'D:\example\recovered'
node scripts/rollback.mjs restore --root $root --backup $backup --sha256 $pin --to $copy
if ($LASTEXITCODE) { throw 'Restore preflight failed' }
node scripts/rollback.mjs restore --root $root --backup $backup --sha256 $pin --to $copy --apply
if ($LASTEXITCODE) { throw 'Restore verification failed' }
```

仅在输出 `verified: true` 后使用副本。逐项核对当前背景、保存的主题、媒体、设置和播放位置。保留原目录和两份备份，在副本上人工合并必要变更。脚本不会清理或覆盖任意旧目录。

## 最终包离线复跑

Windows 下使用随 Node 一起安装的 npm、已配置的 `BEAUTICODE_PLAYWRIGHT_MODULE` 和无头 Edge。仅传入可信的本地候选包，演练会执行其中的模块和主题编辑命令。将最终包放在下例路径或替换该参数。使用专用 TEMP，演练会在其中新建随机子目录，打印证据路径并保留数据。

```powershell
$env:TEMP = 'D:\example\drill'
$env:TMP = $env:TEMP
$env:BEAUTICODE_BROWSER_CHANNEL = 'msedge'
node --test scripts/rollback.test.mjs
if ($LASTEXITCODE) { throw 'Rollback tests failed' }
node scripts/rollback-drill.mjs --official $old --candidate D:/example/beauticode-desktop-1.1.0-rc.0.tgz
if ($LASTEXITCODE) { throw 'Rollback drill failed' }
```

只有使用缺少新 CLI 的基线替代包时才追加 `--baseline`。默认必须完成 `themes edit --root PATH --id ID --name NAME --confirm`，并在降级、再升级后按原 ID 读回新名称。

演练在同一个临时 npm 前缀运行离线安装，禁用生命周期脚本，逐次核对锁文件与压缩包的 SHA-512。每次从已安装包的独立副本加载 BackgroundStore 和宿主接口，避免模块缓存。无头 Edge 生成 PNG、JPEG 和 MP4 并解码视频帧。核对图片效果、主题 ID 和名称、活动及保存媒体的哈希、播放进度，以及额外的模拟设置文件。安装和健康探测均用 Cursor 守护替身，成功状态为客户端关闭、守护等待启动。

先跑 1.0.1 → 候选 → 1.0.1 → 候选，再从 1.0.1 升级并模拟守护失败。产生新文件、设置及进度变化后验证拒绝覆盖，回退到官方包，在新目录恢复旧快照。最后再次安装候选包读取两个目录。通过条件为退出码 0、末行 `passed` 为真、原目录仍与故障后快照一致、原进度 0.75 秒及恢复副本 0.25 秒。演练不验证真实客户端、启动项、注册表、安装钩子或线上发布。

## 运行时和发布恢复

在用户同意关闭相关客户端后，记录目标宿主 `status`、`health` 及现有启动项。保留当前版本与新数据，在隔离前缀安装已验证旧包，运行其 `<host> status`。确认需要切换的宿主后，仅在该宿主执行旧包的 `<host> install`。这一步会改写启动接线。对比守护进程身份、运行时指针、计划任务或启动目录，仅允许一个受管入口。重开客户端验证背景、保存项、进度和设置。若发现第三方入口、重复启动或旧版不识别配置，停止切换并保留两个副本。不要删除其他启动项或手改 current.json。

正式发布前锁定审核通过的 main SHA 和唯一 tarball，执行完整回退演练。先核对 npm 身份、权限和 dist-tags。只用该 tarball 发布一次 candidate，从官方源取回并复核 SHA-512、离线安装及真实宿主。失败时不得移动 latest。通过后复查无并发发布，再将同一版本标记为 latest。若上线后出现严重异常，重新确认身份、授权、版本历史和 latest 仍指向本次发布，确认无其他维护者更新后才可恢复到已记录的上一稳定版本。不可删除历史包。
