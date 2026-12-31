import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { evaluate } from './wb-connection.mjs';
import { compareThemeNameStages } from './wb-theme-name-diagnostic.mjs';
import { shouldApplyDefaultWallpaper } from './wb-startup-media.mjs';

function setStyleExpr(id, css) {
  return `(function(){
var id=${JSON.stringify(id)}, css=${JSON.stringify(css)};
var el=document.getElementById(id);
if(!el){el=document.createElement('style');el.id=id;el.setAttribute('data-bc-injected','beauticode');document.head.appendChild(el);}
el.textContent=css;return 'style:'+id;})()`;
}

export function createWorkBuddyPresentation({
  A, core, log, safeErrorCode, themeNameKey, diagnostics, gallery,
  GALLERY_PORT_BASE, GALLERY_TOKEN, CENTER_URL, STATE_FILE, DEFAULT_WALLPAPER,
}) {
  const {
    BACKGROUND_BAR_INJECTION, BACKGROUND_BAR_CLEANUP, BACKGROUND_BAR_STYLE_ID,
    buildContractCss, readTheme, TOKEN_SCAN_EXPRESSION, buildTokenOverlayCss, TOKEN_OVERLAY_STYLE_ID,
    HARDCODED_SURFACE_SCAN_EXPRESSION, buildHardcodedSurfaceCss, buildStyleKeeperExpression,
  } = A;
const CONTRACT_STYLE_ID = A.STYLE_ID || 'beauticode-contract-style';
const HARDCODED_STYLE_ID = 'beauticode-hardcoded-style';
const APPLY_IDS = [CONTRACT_STYLE_ID, TOKEN_OVERLAY_STYLE_ID, HARDCODED_STYLE_ID];
// ── 完整应用序列 ──────────────────────────────────────────────────────
// α 槽变量化：把生成 CSS 里烘焙的「82%, transparent)」统一替换为
// 「var(--bc-surface-alpha-pct, 82%), transparent)」——面板透明度滑杆从此
// 实时驱动（纯 CSS 变量，拖动即生效，无需守护重造）。
const ALPHA_VARIFY = (css) =>
  css.split(' 82%, transparent)').join(' var(--bc-surface-alpha-pct, 82%), transparent)');

function isBlankPersistState(live) {
  return !live || (
    !live.wallpaper && !live.cleared && !live.blob &&
    live.dim == null && live.blur == null && live.alpha == null &&
    (!Array.isArray(live.themes) || live.themes.length === 0) &&
    !live.activeThemeId
  );
}

function galleryConfigExpression() {
  return `window.__bcUpdateGalleryConfig && window.__bcUpdateGalleryConfig(${JSON.stringify({
    port: gallery.port,
    token: GALLERY_TOKEN,
    centerUrl: CENTER_URL,
  })})`;
}

async function injectBackgroundUi(c) {
  const ui = await evaluate(c, BACKGROUND_BAR_INJECTION
    .replace(/__BC_GALLERY_PORT__/g, String(gallery.port || GALLERY_PORT_BASE))
    .replace(/__BC_GALLERY_TOKEN__/g, JSON.stringify(GALLERY_TOKEN))
    .replace(/__BC_CENTER_URL__/g, JSON.stringify(CENTER_URL || '')));
  log.info('UI ✓（' + JSON.stringify(ui) + '）');
  return ui;
}

async function updateGalleryConfig(c) {
  if (!gallery.port) return false;
  try {
    return await evaluate(c, galleryConfigExpression());
  } catch (error) {
    log.debug('skin-center-config-error', safeErrorCode(error));
    return false;
  }
}

async function applyAll(c, options = {}) {
  // 1) 主题（fail-closed：读不出就不上 CSS，只上 UI 并说明原因）
  const className = await evaluate(c, `[document.documentElement,document.body].filter(Boolean).map(n=>n.className+' '+(n.getAttribute('data-theme')||'')).join(' ')`);
  const theme = readTheme(String(className || ''));
  if (!theme) log.warn('theme-unrecognized; UI-only');

  // 2) 契约 CSS（浅深两套同时烘）
  if (theme) {
    await evaluate(c, setStyleExpr(CONTRACT_STYLE_ID, ALPHA_VARIFY(buildContractCss({ theme }))));
    log.info('contract CSS ✓（' + CONTRACT_STYLE_ID + '）');
  }

  // 3) token 覆盖层（页面侧扫描 → 生成）
  const scanRaw = await evaluate(c, TOKEN_SCAN_EXPRESSION);
  const scan = typeof scanRaw === 'string' ? JSON.parse(scanRaw) : scanRaw;
  const overlay = ALPHA_VARIFY(buildTokenOverlayCss(scan.rows || []));
  await evaluate(c, setStyleExpr(TOKEN_OVERLAY_STYLE_ID, overlay));
  log.info(`token overlay ✓（${(scan.rows || []).length} 个面 token，${(overlay.length / 1024).toFixed(0)} KB）`);

  // 4) 硬编码中性面中立化
  const hardRaw = await evaluate(c, HARDCODED_SURFACE_SCAN_EXPRESSION);
  const hard = typeof hardRaw === 'string' ? JSON.parse(hardRaw) : hardRaw;
  const hardCss = ALPHA_VARIFY(buildHardcodedSurfaceCss(hard.selectors || []));
  if (hardCss) await evaluate(c, setStyleExpr(HARDCODED_STYLE_ID, hardCss));
  log.info(`hardcoded 中立化 ✓（${(hard.selectors || []).length} 个面，跳过饱和 ${hard.skippedSaturated ?? 0}）`);

  // 4.6) 产物面板还原层：半透明体系只作用于外壳，产物阅读面（.sidebar-next）
  //      恢复原版 token（含语法高亮色）+ 中立化背景改回实心——否则面板内
  //      高亮被 color-mix 污染（用户实测"高亮全错"）、视频透光造成频闪。
  const restParts = [];
  const lTok = [], dTok = [];
  for (const row of (scan.rows || [])) {
    if (!row.token || !row.token.startsWith('--')) continue;
    if (row.lightValue) lTok.push(row.token + ':' + row.lightValue + ' !important;');
    if (row.darkValue) dTok.push(row.token + ':' + row.darkValue + ' !important;');
  }
  if (lTok.length) restParts.push('html.light .sidebar-next,html.cb-light .sidebar-next{' + lTok.join('') + '}');
  if (dTok.length) restParts.push('html.dark .sidebar-next,html.cb-dark .sidebar-next{' + dTok.join('') + '}');
  for (const sel of (hard.selectors || [])) {
    if (/^html|^[^\s.#[a-z]/i.test(sel)) continue;
    restParts.push('.sidebar-next ' + sel + '{background-color:var(--bc-panel-solid) !important}');
  }
  if (restParts.length) {
    const rest =
      'html:root{--bc-panel-solid-dark:rgb(31,31,31);--bc-panel-solid-light:rgb(252,252,252)}' +
      'html.dark .sidebar-next,html.cb-dark .sidebar-next{--bc-panel-solid:rgb(31,31,31)}' +
      'html.light .sidebar-next,html.cb-light .sidebar-next{--bc-panel-solid:rgb(252,252,252)}' +
      restParts.join('');
    await evaluate(c, setStyleExpr('beauticode-restore-panel', rest));
    log.info('产物面板还原层 ✓（' + (scan.rows || []).length + ' token 回原版，' + (hard.selectors || []).length + ' 面改实心）');
  }

  // 4.5) 沉降幕样式常驻：面板打开（守护触发）与文件卡片点击（页面内触发）共用
  await evaluate(c, "(function(){var s=document.getElementById('beauticode-panel-settle');if(!s){s=document.createElement('style');s.id='beauticode-panel-settle';s.textContent='.sidebar-next{transition:opacity .25s ease}html[data-bc-panel-settling] .sidebar-next{opacity:0 !important}';document.head.appendChild(s);}})()");

  // 5) 样式看门狗：**WorkBuddy 下停用**。
  //    我们的覆盖层/契约规则全部带 !important，顺序无关；而 WorkBuddy 宿主自己有
  //    一个 keeper（cb-font-size-override 重排器）。两个 keeper 互相"把自己钉到
  //    head 末尾"= 16Hz 的样式重排乒乓（实测 2 秒 66 次变更）→ 预览文字高亮频闪。
  //    停掉我方的，并叫停页面里已装的实例。
  await evaluate(c, "window.__bcKeepStylesLast && window.__bcKeepStylesLast.stop && window.__bcKeepStylesLast.stop(); 'keeper-stopped'");

  // 6) UI is normally mounted before this full scan (see session()). Keep a
  // self-healing fallback for target remounts and older callers.
  const ui = options.injectUi === false ? 'already-mounted' : await injectBackgroundUi(c);

  let diskBeforeRestore = null;
  try { diskBeforeRestore = readPersistState(STATE_FILE); }
  catch {
    delete c.acceptedPersistState;
    log.warn('state-preserved');
    await evaluate(c, 'window.__bcStateReadOnly?.()');
    return { theme, tokens: (scan.rows || []).length, ui };
  }
  let liveBeforeRestore = null;
  try {
    const raw = await evaluate(c, 'window.__bcPersistGet ? window.__bcPersistGet() : null');
    liveBeforeRestore = raw ? JSON.parse(raw) : null;
  } catch { /* treat unreadable live state as blank */ }

  // 7) 默认壁纸：仅在没有显式清除、没有保存媒体且舞台没有媒体时铺上。
  //    用户自己导入的 blob:/file:/用户路径不受影响；「清除背景」后也不会被顶回
  //    （本步只在 applyAll 时跑一次，清除后 entry 仍在、不触发重放）。
  if (fs.existsSync(DEFAULT_WALLPAPER) && shouldApplyDefaultWallpaper({
    cleared: Boolean(diskBeforeRestore?.cleared || liveBeforeRestore?.cleared),
    wallpaper: diskBeforeRestore?.wallpaper || liveBeforeRestore?.wallpaper || null,
    hasMedia: false,
  })) {
    const wp = await evaluate(c, `(function(){
var wp = ${JSON.stringify(DEFAULT_WALLPAPER)};
var url = 'file://' + encodeURI(wp.charAt(0) === '/' ? wp : '/' + wp).replace(/#/g, '%23');
var stage = document.getElementById('beauticode-bg-stage');
if (!stage) return 'no-stage';
var existingDefault = stage.querySelector('img[data-bc-injected="beauticode"]');
if (existingDefault && existingDefault.src === url) existingDefault.__bcWallpaper = wp;
var bgImg = stage.style.backgroundImage;
// 简写 background:#101114 展开后 backgroundImage 会是 "initial"（真值！）——
// 只排除 'none' 会误判"有媒体"→ 默认壁纸永远不铺、重启后死黑（实测踩过）
var hasMedia = (bgImg && bgImg !== 'none' && bgImg !== 'initial' && bgImg !== 'unset')
  || stage.querySelector('video,img');
if (hasMedia) return 'has-media';
// 用 <img class=bc-media> 而非 background-image —— 磨砂滑杆只作用于媒体元素，
// 默认壁纸若是 background-image，磨砂对它就无物可糊（实测踩过）。
var img = document.createElement('img');
img.className = 'bc-media';
img.setAttribute('data-bc-injected', 'beauticode');
img.__bcWallpaper = wp;
img.src = url;
stage.appendChild(img);
return 'default-applied';
})()`);
    if (wp === 'default-applied') log.info('默认壁纸 ✓（舞台原本无媒体）');
    else log.debug('默认壁纸：' + wp);
  }

  // 8) 记忆恢复：有 state.json 就把壁纸 + 三滑杆恢复到上次退出时的样子
  //    （state.wallpaper=null 且 cleared=true = 用户上次主动清除 → 连默认壁纸也撤掉）
  if (diskBeforeRestore && isBlankPersistState(liveBeforeRestore)) {
    try {
      const st = diskBeforeRestore;
      delete c.acceptedPersistState;
      const accepted = await evaluate(c, 'window.__bcRestoreState && window.__bcRestoreState(' + JSON.stringify(st) + ')');
      if (accepted !== true) throw new Error('state-restore-rejected');
      c.acceptedPersistState = JSON.stringify(st);
      log.info(st.cleared ? 'state-restored-cleared' : 'state-restored-media');
    } catch (e) { log.warn('state-restore-error', safeErrorCode(e)); }
  } else if (!diskBeforeRestore || (liveBeforeRestore &&
      JSON.stringify(liveBeforeRestore.themes ?? []) === JSON.stringify(diskBeforeRestore.themes ?? []))) {
    c.acceptedPersistState ??= JSON.stringify(diskBeforeRestore);
  }
  return { theme, tokens: (scan.rows || []).length, ui };
}

// ── 清理（注入节点 + 我们的三块样式） ─────────────────────────────────
async function cleanupAll(c) {
  try {
    await evaluate(c, BACKGROUND_BAR_CLEANUP);
    await evaluate(c, "document.getElementById('beauticode-star-invitation')?.remove()");
    // The restore layer and panel-settle style are injected outside APPLY_IDS.
    for (const id of [...APPLY_IDS, 'beauticode-restore-panel', 'beauticode-panel-settle']) {
      await evaluate(c, `(function(){var el=document.getElementById(${JSON.stringify(id)});if(el)el.remove();return 'removed:'+${JSON.stringify(id)};})()`);
    }
    log.info('清理完成');
  } catch (e) { log.warn('cleanup-error', safeErrorCode(e)); }
}

// ── 守护轮询：entry 丢失 / 主题切换 → 重新应用 ────────────────────────
function parsePersistState(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 256 * 1024) throw new Error('背景状态缺失或过大。');
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (value.themes != null && (!Array.isArray(value.themes) || value.themes.length > 200))) {
    throw new Error('背景状态格式无效。');
  }
  // The renderer cannot round-trip an unrecognised row. Block the entire
  // write, including settings-only updates, rather than dropping that row.
  if (value.themes?.some(item => !item || typeof item.path !== 'string' || !item.path.trim() ||
    (item.type != null && item.type !== 'image' && item.type !== 'video'))) {
    throw new Error('背景主题记录不完整。');
  }
  return value;
}

function readPersistState(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('旧配置无法安全读取。');
  return parsePersistState(fs.readFileSync(file, 'utf8'));
}

function writePersistState(file, raw, page) {
  const next = parsePersistState(raw);
  // An older renderer can still send its truncated view. Validate the source
  // again at the write boundary before replacing the only on-disk copy.
  const checkAccepted = () => {
    let current;
    try { current = readPersistState(file); }
    catch (error) {
      if (page) delete page.acceptedPersistState;
      throw error;
    }
    if (page && page.acceptedPersistState !== JSON.stringify(current)) {
      delete page.acceptedPersistState;
      throw Object.assign(new Error('配置已变化，请重新载入页面后保存。'), {code: 'BEAUTICODE_STATE_PRESERVED'});
    }
  };
  checkAccepted();
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  const handle = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(handle, raw);
      fs.fsyncSync(handle);
    } finally { fs.closeSync(handle); }
    checkAccepted();
    fs.renameSync(tmp, file);
    if (page) page.acceptedPersistState = JSON.stringify(next);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function startWatcher(c, state) {
  let inflight = false;
  const mediaProbe = core.buildMediaHealthProbe(A.BACKDROP_SELECTORS);
  const tick = async () => {
    if (inflight) return; inflight = true;
    try {
      const v = JSON.parse(await evaluate(c, `JSON.stringify({
        ...${mediaProbe},
        entry: !!document.getElementById(${JSON.stringify(BACKGROUND_BAR_STYLE_ID + '-entry')}),
        style: !!document.getElementById(${JSON.stringify(BACKGROUND_BAR_STYLE_ID + '-style')}),
        stage: !!document.getElementById('beauticode-bg-stage'),
        nav: !!document.querySelector('.conversation-list-tabs'),
        theme: document.documentElement.className,
        panel: !!document.querySelector('.sidebar-next'),
        persist: window.__bcPersistGet ? window.__bcPersistGet() : null
      })`));
      const fpTheme = String(v.theme || '');
      const compatibility = !v.nav ? 'host-ui-updated' : !v.entry ? 'entry-missing' : !v.style || !v.stage ? 'partial-injection' : core.mediaHealthState(v);
      if (compatibility !== state.lastCompatibilityFp) {
        state.lastCompatibilityFp = compatibility;
        if (compatibility === 'presentation-unverified' || compatibility === 'no-background') log.info(`实时诊断：WorkBuddy ${compatibility}`);
        else log.warn(`实时诊断：WorkBuddy ${compatibility}`);
      }
      if (v.nav && (!v.entry || !v.style || !v.stage)) {
        log.debug('WorkBuddy 背景 DOM 缺失，尝试幂等恢复');
        await injectBackgroundUi(c);
        await updateGalleryConfig(c);
        await applyAll(c, { injectUi: false });
      } else if (state.lastThemeFp && fpTheme !== state.lastThemeFp) {
        log.info('主题切换 → 重扫 token 覆盖层');
        await applyAll(c);
      }
      state.lastThemeFp = fpTheme;
      // 产物面板开合检测：打开瞬间宿主注入样式潮会引发 ~16Hz 高亮翻转（频闪），
      // 沉降幕先把面板淡出 1.5s（让注入潮在幕后结束），再淡入已稳定的内容。
      const panelOpen = !!v.panel;
      if (panelOpen && !state.panelOpen) {
        log.info('产物面板打开 → 沉降幕 1.5s（压住进入期频闪）');
        await evaluate(c, "(function(){var s=document.getElementById('beauticode-panel-settle');if(!s){s=document.createElement('style');s.id='beauticode-panel-settle';s.textContent='.sidebar-next{transition:opacity .25s ease}html[data-bc-panel-settling] .sidebar-next{opacity:0 !important}';document.head.appendChild(s);}})()");
        await evaluate(c, "document.documentElement.setAttribute('data-bc-panel-settling','1')");
        setTimeout(function () {
          evaluate(c, "document.documentElement.removeAttribute('data-bc-panel-settling')")
            .catch(function (e) { log.debug('settling-overlay-error', safeErrorCode(e)); });
        }, 1500);
      }
      state.panelOpen = panelOpen;
      // ── 记忆调和：每 tick 核对（幂等）——React 重挂/SPA 导航随时可能把舞台打回默认 ──
      let blankLive = true;
      try {
        const live = v.persist ? JSON.parse(v.persist) : null;
        blankLive = isBlankPersistState(live);
      } catch { blankLive = true; }
      let disk = null;
      try { disk = readPersistState(STATE_FILE); }
      catch {
        if (!state.preserveDisk) log.warn('state-preserved');
        delete c.acceptedPersistState;
        state.preserveDisk = true;
        await evaluate(c, 'window.__bcStateReadOnly?.()');
        return;
      }
      if (c.acceptedPersistState !== JSON.stringify(disk)) {
        // Never retry a stale settings sample after the user repairs the file.
        // Resume only after this page accepts the recovered library.
        delete c.acceptedPersistState;
        const ok = disk && await evaluate(c, 'window.__bcRestoreState?.(' + JSON.stringify(disk) + ')');
        if (ok === true) {
          c.acceptedPersistState = JSON.stringify(disk);
          state.lastPersist = null;
        } else {
          await evaluate(c, 'window.__bcStateReadOnly?.()');
        }
        return;
      }
      state.preserveDisk = false;
      const hasArchive = !!(disk && (disk.wallpaper || disk.cleared));

      if (hasArchive && disk.wallpaper && blankLive) {
        // 纯兜底：只在页面【真空白】（全 null 且无 blob 标记 = 刚重装/刚刷新）时
        // 恢复存档。非空白 = 用户的当前状态（拖动的滑杆、导入的 blob），绝不碰——
        // 每 tick 无条件 restore 会把用户刚拖的滑杆拽回存档值、把 blob 媒体顶掉
        //（实测：面板参数"隔一会儿变一下"的真凶）
        try {
          await evaluate(c, 'window.__bcRestoreState && window.__bcRestoreState(' + JSON.stringify(disk) + ')');
        } catch (e) { log.debug('state-reconcile-error', safeErrorCode(e)); }
      } else if (hasArchive && disk.cleared && blankLive) {
        // 清除态 + 页面空白（刚重装）→ 恢复清除态（撤掉默认壁纸）
        await evaluate(c, 'window.__bcRestoreState && window.__bcRestoreState(' + JSON.stringify(disk) + ')');
        log.info('记忆调和 ✓（清除态恢复）');
      }

      // 状态写盘：仅在页面状态真实变化（非空白样本）时覆盖存档
      // （空白样本 = 刚重装/刚刷新的初始态，覆盖会把已存壁纸冲掉——实测踩过）
      if (v.persist && v.persist !== state.lastPersist) {
        if (!blankLive) {
          fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
          writePersistState(STATE_FILE, v.persist, c);
          log.info('state-saved');
          if (diagnostics.pending) {
            const pending = diagnostics.pending;
            diagnostics.pending = null;
            try {
              const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
              if (saved.wallpaper === pending.file && Date.now() - pending.at < 10_000) {
                const name = saved.themes?.find(t => t.id === saved.activeThemeId)?.name ?? null;
                const check = compareThemeNameStages({ catalog: pending.catalog, renderer: pending.renderer, persisted: name }, themeNameKey);
                log.info('theme-name-boundary', JSON.stringify(check));
              }
            } catch { log.warn('theme-name-boundary unavailable'); }
          }
        }
        state.lastPersist = v.persist;
      }
    } catch (e) { log.debug('watcher-error', safeErrorCode(e)); }
    finally { inflight = false; }
  };
  return setInterval(tick, 1500);
}
  return { startWatcher, injectBackgroundUi, updateGalleryConfig, applyAll, cleanupAll };
}
