// Injected in the control center's shared renderer scope.
export const VIEWS_SCRIPT = `function renderLibrary() {
  cancelInFlightPreviews();
  const list = filteredThemes();
  libGrid.textContent = "";
  const total = state.themes.length;
  metaEl.textContent = state.missingHost
    ? (CFG.hostLabels[state.missingHost] || state.missingHost) + " 缺失主题 " + list.length + " 个"
    : (state.scope === "all" ? "跨宿主共 " : CFG.hostLabel + " 共 ") + total + " 个本地主题";
  snapshotsBtn.hidden = !state.supportsSnapshots;
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "bcc-empty";
    empty.style.gridColumn = "1 / -1";
    empty.innerHTML = total === 0
      ? '<strong>当前还没有本地保存的皮肤主题</strong><span>点击上方「+ 导入图片」或「+ 导入视频」立即添加，也可以切换到「全部宿主」复用其他客户端已保存的壁纸。</span>'
      : '<strong>没有匹配的皮肤主题</strong><span>试试清空搜索词或切换筛选条件。</span>';
    libGrid.appendChild(empty);
    return;
  }
  for (const item of list) {
    const card = document.createElement("article");
    card.className = "bcc-card";
    const crossHost = item.host !== CFG.host;
    const canEdit = !item.builtin && (!crossHost || (CFG.host !== "dsh" && (item.host === "codex" || item.host === "dsh")));
    card.dataset.current = String(Boolean(item.current && !crossHost));
    const kindText = item.type === "video" ? "视频" : item.type === "scene" ? "场景" : "图片";
    const sizeText = formatBytes(item.bytes);
    const metaTags = [
      '<span class="bcc-tag">' + esc(kindText) + '</span>',
      crossHost ? '<span class="bcc-tag">' + esc(item.hostLabel) + '</span>' : '',
      item.builtin ? '<span class="bcc-tag">内置</span>' : (item.local ? '<span class="bcc-tag">本地引用</span>' : '<span class="bcc-tag">托管</span>'),
      sizeText ? '<span class="bcc-tag">' + esc(sizeText) + '</span>' : '',
      ...(item.tags || []).slice(0, 3).map((t) => '<span class="bcc-tag">#' + esc(t) + '</span>'),
    ].filter(Boolean).join("");
    card.innerHTML =
      '<div class="bcc-thumb">' +
        '<div class="bcc-thumb-fallback">' +
          '<span style="font-size:20px">' + (item.type === "video" ? "▶" : "▣") + '</span>' +
          '<span>' + esc(item.missing ? "原文件缺失" : kindText + "壁纸") + '</span>' +
        '</div>' +
        '<img alt="" hidden />' +
        '<div class="bcc-thumb-badges">' +
          '<span>' +
            (item.current ? (crossHost ? '<span class="bcc-pill">该宿主在用</span>' : '<span class="bcc-pill bcc-pill-active">当前使用</span>') : '') +
            (item.missing ? ' <span class="bcc-pill bcc-pill-warn">文件缺失</span>' : '') +
          '</span>' +
          (canEdit ? '<button type="button" class="bcc-fav" data-bcc-fav="' + esc(item.id) + '" data-bcc-host="' + esc(item.host) + '" aria-pressed="' + String(Boolean(item.favorite)) + '" title="收藏 / 取消收藏">' + (item.favorite ? "★" : "☆") + '</button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="bcc-card-body">' +
        '<h3 class="bcc-card-title" title="' + esc(item.name) + '">' + esc(item.name) + '</h3>' +
        '<div class="bcc-meta">' + metaTags + '</div>' +
        '<div class="bcc-card-actions">' +
          (item.missing && item.relinkable && (!crossHost || CFG.host !== "dsh")
            ? '<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-relink="' + esc(item.id) + '" data-bcc-host="' + esc(item.host) + '" data-bcc-kind="' + esc(item.type) + '">重新关联文件</button>'
            : '<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-apply="' + esc(item.id) + '" data-bcc-host="' + esc(item.host) + '"' + (item.missing ? ' disabled' : '') + '>' + (crossHost ? '应用到 ' + esc(CFG.hostLabel) : (item.current ? '重新应用' : '应用')) + '</button>') +
          (canEdit ? '<button type="button" class="bcc-btn bcc-btn-sm" data-bcc-edit="' + esc(item.id) + '" data-bcc-host="' + esc(item.host) + '">编辑</button>' : '') +
          (!item.builtin && !crossHost ? '<button type="button" class="bcc-btn bcc-btn-danger bcc-btn-sm" data-bcc-del="' + esc(item.id) + '" data-bcc-host="' + esc(item.host) + '">删除</button>' : '') +
        '</div>' +
      '</div>';
    libGrid.appendChild(card);
    const imgEl = card.querySelector("img");
    if (item.hasPreview && !item.missing && imgEl) {
      enqueuePreview(item, imgEl);
    }
  }
}

function doctorLevel(code) {
  if (["OK", "CLEARED", "NO_BACKGROUND"].includes(code)) return { level: "ok", label: code === "OK" ? "运行正常" : code === "CLEARED" ? "已清除背景" : "未选背景" };
  if (["NOT_INSTALLED", "UNSUPPORTED", "CLIENT_CDP_DISABLED"].includes(code)) return { level: "muted", label: code === "NOT_INSTALLED" ? "未安装" : code === "CLIENT_CDP_DISABLED" ? "官方禁用调试端口" : "不支持" };
  if (["NOT_RUNNING", "STARTING", "UNVERIFIED"].includes(code)) return { level: "warn", label: code === "NOT_RUNNING" ? "未启动" : code === "STARTING" ? "待连接" : "待复查" };
  return { level: "bad", label: "需要修复" };
}

function summarizeDoctor(rows) {
  const installed = rows.filter((r) => !["NOT_INSTALLED", "UNSUPPORTED"].includes(r.code));
  const counts = {ok: 0, bad: 0, warn: 0, muted: 0};
  for (const row of installed) counts[doctorLevel(row.code).level]++;
  const level = !installed.length ? "muted" : counts.bad ? "bad" : counts.warn || counts.muted ? "warn" : "ok";
  const label = !installed.length ? "未检测到支持的客户端" : counts.bad ? "有项目需要处理"
    : counts.warn ? "有客户端待复查" : counts.muted ? "有客户端功能受限" : "环境状态良好";
  return {total: installed.length, counts, level, label};
}

function updateHealthDot() {
  const result = summarizeDoctor(state.doctor?.hosts || []);
  healthDot.hidden = result.level === "muted";
  healthDot.dataset.level = result.level;
}

function renderDoctor() {
  docWrap.textContent = "";
  if (!state.doctor) {
    docWrap.innerHTML = '<div class="bcc-empty"><strong>正在体检全部 6 个桌面宿主…</strong><span>检查安装接线、守护进程、CDP 端口、入口锚点与壁纸渲染状态。</span></div>';
    return;
  }
  const rows = [...(state.doctor.hosts || [])].sort((a, b) => (a.host === CFG.host ? -1 : b.host === CFG.host ? 1 : 0));
  const {total, counts, level, label} = summarizeDoctor(rows);

  const summary = document.createElement("div");
  summary.className = "bcc-doctor-summary";
  summary.innerHTML =
    '<div>' +
      '<strong>已检测到 ' + total + ' 个客户端 · ' + counts.ok + ' 个健康' +
        (counts.bad ? ' · ' + counts.bad + ' 个需修复' : '') +
        (counts.warn ? ' · ' + counts.warn + ' 个待复查' : '') +
        (counts.muted ? ' · ' + counts.muted + ' 个受限' : '') + '</strong>' +
      '<div style="font-size:12px;color:var(--bcc-muted);margin-top:2px">beautiCode ' + esc(state.doctor.version || "") + ' · Node ' + esc(state.doctor.node || "") + ' · ' + esc(state.doctor.platform || "") + '</div>' +
    '</div>' +
    '<span class="bcc-status-pill" data-level="' + level + '">' + label + '</span>';
  docWrap.appendChild(summary);

  const grid = document.createElement("div");
  grid.className = "bcc-doctor-grid";
  for (const row of rows) {
    const meta = doctorLevel(row.code);
    const ev = row.evidence || {};
    const chips = [
      ev.guardian && ev.guardian !== "unknown" ? "守护:" + (ev.guardian === "running" ? "运行中" : ev.guardian === "not-applicable" ? "插件" : "未运行") : "",
      ev.cdp && ev.cdp !== "unknown" ? "CDP:" + (ev.cdp === "connected" ? "已连" : "未连") : "",
      ev.entry === true || ev.entry === "visible" ? "入口:可见" : ev.entry === false ? "入口:缺失" : "",
      ev.mediaVisible === true ? "壁纸:可见" : ev.mediaVisible === false ? "壁纸:未显示" : "",
      ev.occluded === true ? "遮挡:有" : ev.occluded === false ? "遮挡:无" : "",
    ].filter(Boolean);

    const actions = [];
    const canRepair = CFG.host !== "dsh" || row.host === CFG.host;
    if (canRepair && ["NOT_CONFIGURED", "RUNTIME_MISSING", "RUNTIME_DIFFERENT", "GUARDIAN_FAILED", "INJECTION_FAILED", "RESTORE_FAILED", "CONFIG_INVALID", "UI_CHANGED", "OCCLUDED"].includes(row.code)) {
      actions.push('<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-repair="install-host" data-bcc-host="' + esc(row.host) + '">一键修复配置</button>');
    }
    if (canRepair && ["NOT_RUNNING", "STARTING"].includes(row.code) && row.host !== "dsh") {
      actions.push('<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-repair="quick-launch" data-bcc-host="' + esc(row.host) + '">背景版启动</button>');
    }
    if (row.code === "MEDIA_MISSING") {
      actions.push('<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-jump-missing="' + esc(row.host) + '">去主题库重连</button>');
    }
    if (canRepair && !["NOT_INSTALLED", "UNSUPPORTED", "NOT_CONFIGURED", "CLIENT_CDP_DISABLED"].includes(row.code)) {
      actions.push('<button type="button" class="bcc-btn bcc-btn-sm" data-bcc-repair="backup" data-bcc-host="' + esc(row.host) + '">备份配置</button>');
    }
    if (row.code === "UNVERIFIED") {
      actions.push('<button type="button" class="bcc-btn bcc-btn-sm" data-bcc-act="doctor-refresh">重新体检</button>');
    }

    const card = document.createElement("article");
    card.className = "bcc-doc-card";
    card.dataset.currentHost = String(row.host === CFG.host);
    card.innerHTML =
      '<div class="bcc-doc-head">' +
        '<div class="bcc-doc-name"><span>' + esc(CFG.hostLabels[row.host] || row.host) + '</span>' + (row.host === CFG.host ? '<span class="bcc-host-pill">当前宿主</span>' : '') + '</div>' +
        '<span class="bcc-status-pill" data-level="' + meta.level + '">' + esc(meta.label) + ' · ' + esc(row.code) + '</span>' +
      '</div>' +
      '<p class="bcc-doc-reason">' + esc(row.reason) + '</p>' +
      '<p class="bcc-doc-advice">' + esc(row.advice) + '</p>' +
      (chips.length ? '<div class="bcc-evidence">' + chips.map((c) => '<span class="bcc-tag">' + esc(c) + '</span>').join("") + '</div>' : '') +
      (actions.length ? '<div class="bcc-doc-actions">' + actions.join("") + '</div>' : '');
    grid.appendChild(card);
  }
  docWrap.appendChild(grid);
}

function renderOnline() {
  onlineWrap.textContent = "";
  const banner = document.createElement("div");
  banner.className = "bcc-banner";
  banner.innerHTML = '<span>独立外部皮肤查找源（hnnulwh.cn），与本地「我的主题库」完全隔离，互不影响。</span>';
  onlineWrap.appendChild(banner);
  if (state.onlineState === "loading") {
    const el = document.createElement("div");
    el.className = "bcc-empty";
    el.innerHTML = '<strong>正在连接外部皮肤站…</strong><span>最多等待 30 秒，超时自动停止，不会阻塞本地功能。</span>';
    onlineWrap.appendChild(el);
    return;
  }
  if (state.onlineError) {
    const el = document.createElement("div");
    el.className = "bcc-empty";
    el.innerHTML = '<strong>外部皮肤站当前不可达</strong><span>' + esc(state.onlineError) + '</span>';
    onlineWrap.appendChild(el);
    return;
  }
  if (!state.onlineSkins.length) {
    const el = document.createElement("div");
    el.className = "bcc-empty";
    el.innerHTML = '<strong>外部目录暂无匹配皮肤</strong><span>可以直接回到「我的主题库」使用本地壁纸。</span>';
    onlineWrap.appendChild(el);
    return;
  }
  const grid = document.createElement("div");
  grid.className = "bcc-grid";
  for (const skin of state.onlineSkins) {
    const card = document.createElement("article");
    card.className = "bcc-card";
    card.innerHTML =
      '<div class="bcc-thumb"><div class="bcc-thumb-fallback"><span style="font-size:20px">' + (skin.type === "video" ? "▶" : "▣") + '</span><span>' + esc(skin.type === "video" ? "在线视频" : "在线图片") + '</span></div></div>' +
      '<div class="bcc-card-body">' +
        '<h3 class="bcc-card-title" title="' + esc(skin.name) + '">' + esc(skin.name) + '</h3>' +
        '<div class="bcc-card-actions">' +
          (state.onlineCanInstall
            ? '<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-online-install="' + esc(skin.id) + '">下载并应用</button>'
            : '<span class="bcc-tag">当前环境暂不支持应用内安装</span>') +
        '</div>' +
      '</div>';
    grid.appendChild(card);
  }
  onlineWrap.appendChild(grid);
}

let librarySeq = 0;
let doctorSeq = 0;
let onlineSeq = 0;
let onlineAbort = null;
let doctorAbort = null;

function replaceDiagnosis(report) {
  doctorSeq += 1;
  doctorAbort?.abort();
  state.doctor = report;
  state.doctorReportText = "";
}

async function schedulePostRepairRecheck(follow = true) {
  if (CFG.host === "dsh" || disposed || root.hidden) return;
  const seq = ++repairSeq;
  clearTimeout(repairTimer);
  const line = root.querySelector("[data-bcc-receipt]");
  const poll = () => { repairTimer = setTimeout(() => void schedulePostRepairRecheck(true), 4000); };
  try {
    const { receipt } = await callRpc("repair-status", {}, 5000);
    if (seq !== repairSeq || disposed || root.hidden) return;
    if (!receipt) {
      line.hidden = true;
      if (follow) void loadDoctor(false, true);
      return;
    }
    const labels = { pending:"执行中", ready:"已完成", failed:"失败", "partial-failed":"部分失败",
      "installed-pending-verify":"已安装，待核实", "guardian-not-ready":"守护尚未就绪",
      "client-blocked":"客户端阻止接入", "all-skipped":"全部跳过", unverified:"未收到结果，请重新体检" };
    const rows = (receipt.hosts || []).map(row => (CFG.hostLabels[row.host] || row.host) + " " + row.code);
    line.textContent = "上次后台修复（" + new Date(receipt.at).toLocaleString() + "）" +
      (labels[receipt.state] || "待核实") + (rows.length ? " · " + rows.join("、") : "");
    line.hidden = false;
    if (receipt.state === "pending") poll();
    else if (follow) void loadDoctor(false, true);
  } catch {
    if (seq !== repairSeq || disposed || root.hidden || !follow) return;
    line.hidden = false;
    line.textContent = "暂时无法获取后台修复结果，将在重连后重新查询。";
    poll();
  }
}

async function loadLibrary() {
  const seq = ++librarySeq;
  try {
    const res = await callRpc("library", { scope: state.scope }, 15000);
    if (seq !== librarySeq || disposed || root.hidden) return;
    state.themes = Array.isArray(res.themes) ? res.themes : [];
    state.supportsSnapshots = Boolean(res.supportsSnapshots);
    renderLibrary();
  } catch (error) {
    if (seq !== librarySeq || disposed || root.hidden) return;
    setToast(error.message || "读取主题库失败。", "error");
  }
}

async function loadDoctor(silent = false, force = false) {
  const seq = ++doctorSeq;
  if (doctorAbort) {
    try { doctorAbort.abort(); } catch {}
  }
  const ac = new AbortController();
  doctorAbort = ac;
  if (!silent) {
    state.doctor = null;
    state.doctorReportText = "";
    renderDoctor();
    setToast("正在体检全部 6 个宿主…");
  }
  try {
    const res = await callRpc("doctor", { force }, 50000, ac.signal);
    if (seq !== doctorSeq || disposed || root.hidden) return;
    state.doctor = res.report || null;
    state.doctorReportText = res.text || "";
    updateHealthDot();
    if (state.tab === "doctor") renderDoctor();
    if (!silent) setToast("体检完成。", "ok");
  } catch (error) {
    if (seq !== doctorSeq || disposed || root.hidden) return;
    if (!silent) {
      docWrap.innerHTML = '<div class="bcc-empty"><strong>诊断服务暂不可用</strong><span>' + esc(error.message) + '</span></div>';
      setToast(error.message || "诊断失败。", "error");
    }
  } finally {
    if (doctorAbort === ac) doctorAbort = null;
  }
}

async function loadOnline() {
  const seq = ++onlineSeq;
  if (onlineAbort) {
    try { onlineAbort.abort(); } catch {}
  }
  const ac = new AbortController();
  onlineAbort = ac;
  state.onlineLoaded = true;
  state.onlineState = "loading";
  state.onlineError = "";
  renderOnline();
  try {
    const res = await callRpc("online-catalog", { q: onlineInput.value.trim(), type: state.onlineType }, 32000, ac.signal);
    if (seq !== onlineSeq || disposed || root.hidden) return;
    state.onlineSkins = Array.isArray(res.skins) ? res.skins : [];
    state.onlineCanInstall = res.canInstall !== false;
    state.onlineState = "ready";
    renderOnline();
  } catch (error) {
    if (seq !== onlineSeq || disposed || root.hidden) return;
    state.onlineSkins = [];
    state.onlineState = "error";
    state.onlineError = error.message || "无法连接外部皮肤站，不影响本地主题库使用。";
    renderOnline();
  } finally {
    if (onlineAbort === ac) onlineAbort = null;
  }
}

function switchTab(next) {
  state.tab = next;
  for (const btn of root.querySelectorAll("[data-bcc-tab]")) {
    const active = btn.dataset.bccTab === next;
    if (btn.getAttribute("role") === "tab") btn.setAttribute("aria-selected", String(active));
    else btn.setAttribute("aria-pressed", String(active));
  }
  for (const pane of root.querySelectorAll("[data-bcc-pane]")) {
    pane.hidden = pane.dataset.bccPane !== next;
  }
  if (next === "library") renderLibrary();
  if (next === "doctor") {
    if (!state.doctor) void loadDoctor(false);
    else renderDoctor();
  }
  if (next === "online" && !state.onlineLoaded) void loadOnline();
}

`;
