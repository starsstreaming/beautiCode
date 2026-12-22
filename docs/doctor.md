# 壁纸排障与 Doctor

先运行 `beauticode-desktop --help`。源码和候选包提供 Doctor。npm 的 `1.0.1` 和 `0.1.0-test.22` 没有此命令，可先用 `all status` 和 `all health`。Linux x64 使用相同版本源码构建的 `beauticode-linux`。

```sh
beauticode-desktop doctor
beauticode-desktop doctor --host workbuddy
beauticode-desktop doctor --host doubaowork --json
beauticode-desktop doctor --host cursor --markdown > doctor.md
```

可选宿主为 `dsh`、`codex`、`workbuddy`、`cursor`、`doubao`、`doubaowork`。省略时逐个诊断。Linux 不支持两款豆包客户端。使用 Node.js 22 或更新版本。

## 读报告

JSON 格式为 `beauticode.doctor/v1`。查看每个宿主的 `code`、`reason`、`advice` 和 `evidence`。布尔值 `actionRequired` 表示是否需操作，`updateRecommended` 表示建议核对更新。每个宿主只列首要问题，处理后重新检查。退出码 0 表示全部为 OK、CLEARED 或 NO_BACKGROUND，1 包含未安装、待处理和无法核实，2 表示命令或参数错误。CI 建议指定单个宿主。

| 诊断码 | 如何处理 |
|---|---|
| UNSUPPORTED / NOT_INSTALLED / NOT_CONFIGURED | 检查平台、客户端安装位置和接线。按需运行对应宿主的 install。 |
| RUNTIME_MISSING / RUNTIME_DIFFERENT | 检查包内组件。升级 npm 包后，适时重新执行该宿主的 install 更新本地运行时。 |
| CONFIG_INVALID | 先备份，检查配置格式、权限和 DSH 插件链接。 |
| NOT_RUNNING / STARTING | 打开主窗口，等待加载。仍未连接时检查背景版快捷方式。 |
| GUARDIAN_FAILED | 核对启动项和守护权限。 |
| UI_CHANGED / INJECTION_FAILED | 检查客户端版本和背景入口。持续异常时附报告反馈。 |
| MEDIA_MISSING / MEDIA_FAILED / RESTORE_FAILED | 检查文件是否移动、能否打开，等加载结束后重新选择。 |
| OCCLUDED | 检查背景层可见性及面板透明度。WorkBuddy 5.11.3 的布局容器属于已知检查范围。 |
| UNVERIFIED | 需要人工查看当前窗口。多窗口、旧探针、跨帧媒体、超时、仅能检测插件或入口都可能产生此结果。 |
| CLEARED / NO_BACKGROUND | 已主动清除或未选媒体，需要壁纸时再选择。 |
| OK | 媒体已加载、可见，未发现已知遮挡。仍可能存在探针无法识别的其他遮挡。 |

`detected` 沿用安装检测，接线残留也可能命中。`configured` 记录接线，`bundleReady` 检查必需文件。已接线时读取当前运行时和主题状态。DSH 展示可验证的插件版本。其他宿主比较当前快照和包内入口、适配器等关键文件，匹配时给出 `matchingPackageVersion`。差异本身无法确定哪个版本更新。快照标识含进程信息，不公开。完整包校验见下文。

WorkBuddy 还会比较已安装快照的背景栏版本和包内版本。快照用于下一次启动，已运行的守护可能仍使用更早的代码。

媒体检查只查询文件属性，不打开媒体内容。路径经过符号链接、重定向目录、网络卷或未知文件系统，或单次查询超过 4 秒时，报告保留未知状态。仅有 Wallpaper Engine 的 project.json 也无法证明项目引用的素材存在。

Doctor 不会改动主题、关闭客户端、启动守护或上传数据。报告仅输出预定义字段，隐藏原始异常、用户名、路径、文件名、选择器、令牌和页面内容。报告仍包含系统、程序版本和安装状态，请先检查再自行附到 Issue。原始 health 输出不适用以上脱敏承诺。

## 开发与发布前检查

1. 在干净工作树运行 `npm ci --ignore-scripts`、`npm run typecheck`、`npm run build`、`npm test`。
2. 按 CI 配置将 `BEAUTICODE_PLAYWRIGHT_MODULE` 指向独立安装的 Playwright 的 `index.mjs` 文件 URI。在安装了 Edge 的 Windows 上运行 `node scripts/test-browser.mjs`，浏览器用例不得跳过。
3. 运行 `node --test scripts/test-packed-desktop.mjs`，验证当前平台的 npm 压缩包、清单、禁用安装脚本的离线安装、运行时导入、六宿主状态和 Doctor。此步骤不会安装守护。Windows 与 Linux x64 均须验证。
4. 核对候选版本、锁文件、`build-manifest.json` 中的源码提交和干净状态。核对 npm dist-tags 和实际下载包的完整性。打包不会发布。发布后另行验证安装更新、用户正常退出后的恢复和真实客户端显示。
