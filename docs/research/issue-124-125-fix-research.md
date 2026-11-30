# WorkBuddy 壁纸遮挡与 DSH 图库弹窗修复调研

2026 年 11 月 30 日，以 `main` 的 `877f24a` 为基线。以下是实现建议和验收条件。

## #124 · WorkBuddy 皮肤背景图盖住壁纸

### 根因与修复边界

「洄游」皮肤用 `:root .teams-container` 和 `body .teams-container` 给外壳容器设置带 `!important` 的背景图。现有 `buildContractCss()` 只把已知壁纸承载区域的 `background-color` 设为透明。CSS 会在底色之上独立绘制背景图，所以透明底色无法让下方壁纸透出来。报告者在 WorkBuddy 5.11.3 上临时覆盖 `background-image` 后确认壁纸恢复。 [Issue #124](https://github.com/starsstreaming/beautiCode/issues/124) · [WorkBuddy 样式契约](../../packages/adapter-workbuddy/src/contract.ts#L264-L304) · [CSS 背景绘制顺序](https://www.w3.org/TR/css-backgrounds-3/#layering)

壁纸样式由 WorkBuddy 守护生成并注入独立样式表，卸载时移除该样式表。建议只在这个样式表里针对已复现的 `.teams-container` 加一条 `background-image: none !important`，用现有的 `STAGE_ID` 拼接舞台选择器。覆盖条件是壁纸舞台下存在媒体节点。 [样式注入](../../scripts/wb-cdp-runner.mjs#L536-L546) · [清理路径](../../scripts/wb-cdp-runner.mjs#L654-L663)

```css
html:root:has(> :where(#beauticode-bg-stage) > :where(.bc-media)) .teams-container {
  background-image: none !important;
}
```

`:has()` 检查指定直系节点，`:where()` 让内部选择器不增加优先级。候选规则的特异性（同层 CSS 的选择器权重）为 `(0,2,1)`，高于报告皮肤的 `(0,2,0)`，所以同为作者样式、同为 `!important` 且处于同一层时，后加载皮肤也不会重新覆盖。WorkBuddy 已在主题选择器使用 `:has()`，报告环境的 Chromium 138 支持此写法。 [CSS 层叠顺序](https://www.w3.org/TR/css-cascade-5/#cascade-sort) · [Selectors Level 4](https://www.w3.org/TR/selectors-4/#specificity-rules) · [Chromium 支持](https://developer.chrome.com/blog/new-in-chrome-105#container-queries-and-the-has-css-property) · [现有主题选择器](../../packages/adapter-workbuddy/src/theme-selectors.ts)

舞台是 `<html>` 的直系子节点。默认壁纸由守护直接插入 `img.bc-media`，没有设置 `data-bc-media`。`data-bc-active` 则在注入入口时设置，用户清除壁纸后仍会保留。利用舞台实际是否有媒体，默认壁纸和用户导入走同一条样式规则，清除媒体即恢复宿主背景图。媒体节点存在表示已挂载，媒体能否解码仍由播放与健康检查判断。 [舞台创建](../../packages/adapter-workbuddy/src/background-stage.ts) · [默认壁纸路径](../../scripts/wb-cdp-runner.mjs#L610-L636) · [媒体挂载与清除](../../packages/adapter-workbuddy/src/background-bar.ts#L514-L552)

把 `background: none` 扩展到全部 backdrop 和 flatten 容器会同时重置底色、图像、位置和尺寸。Flatten 列表还覆盖代码块、工具卡和表头，这些区域承担读性布局。现有背景色、对比度和浮层透明度由各自规则管理。待其他宿主容器也有复现证据时，可在样式契约中逐个增加明确的覆盖点。 [Flatten 范围](../../packages/adapter-workbuddy/src/contract.ts#L132-L175) · [可读性规则](../../packages/adapter-workbuddy/src/readability.ts)

### 健康检查与验收

主干健康检查已经能报告媒体缺失、未加载或已知遮挡，无法确认最终画面时返回 `presentation-unverified`（显示未验证）。报告中 npm 1.0.1 的 `ready` 来自更早的实现。背景图可能透明、解码失败或只覆盖局部，因此若补诊断，可增加「指定承载层有绘制背景图」的候选线索，实际遮挡仍沿用有证据的判断。 [Issue #124 的诊断记录](https://github.com/starsstreaming/beautiCode/issues/124) · [共享媒体探针](../../packages/core/src/media-health.ts#L1-L43) · [WorkBuddy 健康状态](../../packages/adapter-workbuddy/src/health.ts#L150-L163)

- 复用现有 Chromium 语义夹具，在生产生成的契约 CSS 上复现相同的带 `!important` 皮肤规则。空舞台保留宿主图，默认及用户媒体挂载后外壳计算值为 `none`，清除或撤掉注入样式后恢复。
- 用后加载的主题样式测试层叠优先级，再检查无图主题、功能面板可读性、退出清理。真实 WorkBuddy 5.11.3 用「洄游」和「IDE Light」各走一次打开、切换与清除。
- 现有测试入口包括 WorkBuddy 契约测试、桌面浏览器媒体回归以及五宿主主题冒烟脚本。浏览器回归用 `BEAUTICODE_PLAYWRIGHT_MODULE` 加载现有 Playwright 运行时。 [契约测试](../../packages/adapter-workbuddy/test/contract.test.js#L135-L153) · [媒体回归](../../packages/adapter-desktop-cdp/test/media-lifecycle.browser.test.js#L61-L79) · [主题冒烟脚本](../../scripts/host-theme-smoke.mjs)

### Edge 夹具实测

用内存转译的主干契约 CSS 加载页面夹具，模拟宿主的 `:root .teams-container` 重要规则后加载。底色已透明时，截图中心仍是宿主图的红色，普通 `.teams-container` 覆盖也无法压过皮肤规则。候选选择器使计算值变为 `none`，截图中心随之变为壁纸的绿色。移除媒体或候选样式后恢复宿主图。夹具中的默认图未设置 `data-bc-media`，子元素装饰图和宿主 `background-size` 均保留。

## #125 · DSH 隐藏图库被识别为打开的模态弹窗

### 根因与修复边界

图库脚本启动时立即把带 `aria-modal="true"` 的面板放进 DOM，关闭只会设置外层 `hidden`。这会让面板停止显示，但基于 DOM 属性的 `document.querySelector('dialog[open], [aria-modal="true"]')` 仍会匹配它。阅读辅助 0.8.6 因此跳过绘制阅读尺、多行或段落聚焦等覆盖层，同时隐藏实时调节浮窗。报告者在阅读辅助侧给查询加了可见性过滤，确认可以恢复。 [Issue #125](https://github.com/starsstreaming/beautiCode/issues/125) · [阅读辅助侧 Issue](https://github.com/smallflycar/dsh-reading-focus/issues/4) · [图库初始化](../../integrations/deepseek-harness/gallery.js#L29-L49)

建议保留现有容器、`role="dialog"`（对话框角色）和题名关联，只让 `aria-modal`（当前模态状态）随图库的显示状态变化。初次创建时省略 `aria-modal`，在 `open()` 里显示面板并加上该属性，然后将焦点移入。在 `close()` 里隐藏面板并移除该属性，然后按原路径取消异步请求、处理下载及恢复焦点。关闭按钮、遮罩、Escape 和对外的 `BeauticodeGallery.close()` 已汇入这个关闭函数。关闭期间保留原节点，可以继续复用现有事件监听和操作状态。 [图库开启和关闭](../../integrations/deepseek-harness/gallery.js#L198-L260) · [WAI-ARIA 模态属性](https://www.w3.org/TR/wai-aria-1.2/#aria-modal) · [W3C 模态焦点行为](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/#keyboardinteraction)

原生 `<dialog>.showModal()` 也能表达开关状态，并由浏览器提供外部不可交互、焦点和顶层渲染支持。如果后续要统一图库交互，可以一并验证 Escape、遮罩、焦点和原生 `cancel` 事件如何进入现有下载取消路径。本次只同步一个属性即可修正兼容问题。 [HTML 对话框规范](https://html.spec.whatwg.org/multipage/interactive-elements.html#the-dialog-element) · [W3C HTML 模态技术](https://www.w3.org/WAI/WCAG22/Techniques/html/H102)

### 验收

- 在现有 DSH 图库浏览器用例增加属性查询断言。首次载入关闭时查不到，打开时能查到且面板有布局尺寸，关闭后查不到。覆盖 Escape、关闭按钮、点击遮罩、公开 API 及重复打开。
- 验证打开将焦点移入、Tab 循环保留、关闭焦点回到入口。目录或下载异步回调处理晚到时，图库仍保持关闭。
- 真实 DSH Desktop 0.2.2-rc.5 搭配 dsh-reading-focus 0.8.6，验证图库从未打开与打开再关闭两种情况，阅读尺和实时调节浮窗都能工作。独立 `beauticode-dsh` 与桌面聚合包共享 DSH 图库源文件，发布验收分别确认两份产物内的 `gallery.js`。 [现有浏览器回归](../../packages/adapter-codex/test/gallery.browser.test.js) · [DSH 打包入口](../../scripts/pack-dsh-plugin.mjs) · [聚合包打包入口](../../scripts/pack-desktop-aggregate.mjs)

### Edge 夹具实测

直接加载主干 `gallery.js` 后，阅读辅助使用的查询在初始关闭时和再次关闭后都能找到图库面板，此时面板的布局矩形数量为 0。只在内存中修改 `aria-modal` 生命周期后，查询在打开时命中带 `role="dialog"` 的面板，在初始关闭及每次关闭后不再命中。Escape、关闭按钮、点击遮罩和公开 API 四条关闭路径均验证了 Shift+Tab 焦点限制和关闭后归还焦点。仓库现有图库浏览器回归另行通过 2 个用例。两项实测均使用 Edge 页面夹具，真实宿主验收仍待完成。

## Windows 桌面实机复现

### #124 · WorkBuddy 5.11.3

在真实 WorkBuddy 窗口加载 `beauticode-desktop@1.0.1` 的 WorkBuddy 样式契约，临时让 #102 涉及的右侧容器透明。使用本机已有皮肤中与报告等价的 `.teams-container` 背景图规则和皮肤原图。皮肤与报告中的「洄游」是两套素材。测试壁纸解码宽度为 1920，皮肤图为 2560。

| 阶段 | `.teams-container` 背景图 | 画面采样 |
| --- | --- | --- |
| 仅挂载壁纸 | `none` | 5 个采样点记录壁纸颜色 |
| 临时应用宿主皮肤规则 | 有值 | 5 个点全部变化，壁纸仍已解码 |
| 加上候选规则 | `none` | 5 个点全部恢复为壁纸基线，`background-size` 仍为 `cover` |
| 移除壁纸媒体 | 有值 | 5 个点全部回到宿主皮肤颜色 |

测试结束后移除了临时样式和舞台，确认测试节点为 0，右侧容器回到原始底色。 [Issue #124](https://github.com/starsstreaming/beautiCode/issues/124) · [发布包 1.0.1](https://www.npmjs.com/package/beauticode-desktop/v/1.0.1)

### #125 · DeepSeek Harness Desktop 0.2.1-rc.2

在本机实际 `dsh-app://app/` 桌面渲染器中使用临时配置和三段匿名测试正文，加载 `beauticode-dsh@1.0.30` 的原始图库脚本和 `dsh-reading-focus@0.8.6` 的阅读辅助渲染逻辑。诊断入口在内存中绑定并直接调用插件的 `draw()` 和 `placePanel()`，因为隐藏的临时窗口会延迟动画帧。报告使用的是较新的 0.2.2-rc.5。

| 阶段 | 模态查询命中数 | 阅读色块数 | 实时调节浮窗 |
| --- | --- | --- | --- |
| 加载阅读辅助 | 0 | 3 | 显示 |
| 加载图库，保持关闭 | 1 | 0 | 隐藏 |
| 临时移除隐藏图库的 `aria-modal` | 0 | 3 | 显示 |
| 把 `aria-modal="true"` 放回隐藏图库 | 1 | 0 | 隐藏 |

关闭状态的图库布局矩形数为 0。实机记录验证了问题和属性变更的因果关系，发布候选安装及报告版本的完整交互验收仍待完成。 [Issue #125](https://github.com/starsstreaming/beautiCode/issues/125) · [图库插件 1.0.30](https://www.npmjs.com/package/beauticode-dsh/v/1.0.30) · [阅读辅助 0.8.6](https://www.npmjs.com/package/dsh-reading-focus/v/0.8.6)

## 源码修复后的复测

- WorkBuddy 5.11.3 对照了旧版发布包与本地编译的样式契约。皮肤规则后加载时，旧版的壁纸仍被盖住。替换为修复后的契约，5 个采样点全部恢复为壁纸基线。移除测试壁纸后，5 个点又回到宿主皮肤颜色。测试结束时已移除临时样式和舞台，并确认测试节点为 0。
- DSH Desktop 0.2.1-rc.2 在同一临时诊断配置中直接加载修复后的图库源码。首次加载时阅读色块有 3 个，浮窗显示。打开图库后色块和浮窗暂停。关闭图库后复测绘制，3 个色块和浮窗恢复。测试后已关闭诊断实例。
- 浏览器回归在旧代码上分别复现了宿主背景图未清除和隐藏图库被误识别为模态的问题，修复后通过。打包检查确认桌面聚合包包含修复后的 WorkBuddy 样式和 DSH 图库，独立 DSH 包也包含同一份图库。
