import { INVALID_IMPORT_CHARACTER, MAX_IMPORT_NAME, VALID_THEME_TAG } from "./control-center-name.js";

// Injected in the control center's shared renderer scope.
export const ACTIONS_SCRIPT = `function openSubmodal(html, onBind) {
  submodal.innerHTML = '<div class="bcc-subcard">' + html + '</div>';
  submodal.hidden = false;
  const closeSub = () => { submodal.hidden = true; submodal.textContent = ""; };
  submodal.onclick = (e) => { if (e.target === submodal) closeSub(); };
  onBind(submodal.querySelector(".bcc-subcard"), closeSub);
}

function openEditModal(theme) {
  // Match the desktop Manager's quoted tag grammar, including doubled quotes.
  const originalTags = (theme.tags || []).map((tag) =>
    /[，,"\\s]/u.test(tag) ? '"' + tag.replaceAll('"', '""') + '"' : tag).join(", ");
  openSubmodal(
    '<h3>编辑主题信息</h3>' +
    '<label class="bcc-field"><span>主题名称</span><input type="text" data-sub-name maxlength="80" value="' + esc(theme.name) + '" /></label>' +
    '<label class="bcc-field"><span>标签（空格或逗号分隔，多词标签用双引号）</span><input type="text" data-sub-tags value="' + esc(originalTags) + '" placeholder="例如：二次元, 夜景, 护眼" /></label>' +
    '<div role="alert" data-tag-error hidden></div>' +
    '<div class="bcc-subactions"><button type="button" class="bcc-btn" data-sub-cancel>取消</button><button type="button" class="bcc-btn bcc-btn-primary" data-sub-save>保存修改</button></div>',
    (card, closeSub) => {
      const nameInput = card.querySelector("[data-sub-name]");
      const tagsInput = card.querySelector("[data-sub-tags]");
      card.querySelector("[data-sub-cancel]").onclick = closeSub;
      card.querySelector("[data-sub-save]").onclick = async () => {
        const name = nameInput.value.trim();
        if (!name) { setToast("主题名不能为空。", "error"); nameInput.focus(); return; }
        const patch = { host: theme.host, themeId: theme.id, name };
        const error = card.querySelector("[data-tag-error]");
        error.hidden = true;
        if (tagsInput.value !== originalTags) {
          const tokens = tagsInput.value.match(/"(?:[^"]|"")*"(?=$|[,，\\s])|[^,，\\s]+/gu) || [];
          const tags = [...new Set(tokens.map((t) => t.length >= 2 && t.startsWith('"') && t.endsWith('"')
            ? t.slice(1,-1).replaceAll('""','"') : t).map((t) => t.trim()))];
          if (tags.length > 12 || (!tags.length && tagsInput.value.trim()) || tags.some(tag => !${VALID_THEME_TAG}.test(tag))) {
            error.textContent = "最多 12 个标签，每个 1–24 个字符，不能包含斜杠或控制字符。";
            error.hidden = false;
            tagsInput.focus();
            return;
          }
          patch.tags = tags;
        }
        await runBusy("正在保存主题信息…", async () => {
          await callRpc("edit", patch);
          closeSub();
          setToast("已更新「" + name + "」。", "ok");
          await loadLibrary();
        });
      };
      nameInput.focus();
      nameInput.select();
    },
  );
}

async function openSnapshotsModal() {
  const session = modalSession;
  await runBusy("正在查询可恢复主题快照…", async () => {
    const res = await callRpc("snapshots", { host: CFG.host }, 15000);
    if (disposed || root.hidden || session !== modalSession) return;
    const list = Array.isArray(res.snapshots) ? res.snapshots : [];
    openSubmodal(
      '<h3>回收站（可恢复已删除主题）</h3>' +
      (list.length
        ? '<div style="display:flex;flex-direction:column;gap:8px;max-height:280px;overflow:auto">' +
          list.map((snap) => {
            const themes = Array.isArray(snap.themes) ? snap.themes : [];
            const restorable = themes.filter((t) => t.restorable !== false);
            const label = restorable.length
              ? "可恢复 " + restorable.length + " 项：" + restorable.map((t) => t.name || t.id).join("、")
              : themes.length
                ? "全部已存在（共 " + themes.length + " 项，不会覆盖）"
                : "包含 " + (snap.count ?? 0) + " 个主题";
            return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid var(--bcc-border);border-radius:10px">' +
              '<div style="min-width:0"><div style="font-weight:600;font-size:12.5px">' + esc(snap.snapshot) + '</div><div style="font-size:11px;color:var(--bcc-muted)">' + esc(label) + '</div></div>' +
              '<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-sub-recover="' + esc(snap.snapshot) + '">恢复</button>' +
            '</div>';
          }).join("") + '</div>'
        : '<p style="margin:4px 0;color:var(--bcc-muted);font-size:12.5px">当前没有可恢复的历史快照（新版不再自动保留常驻快照，仅展示本机已有的旧版恢复快照）。</p>') +
      '<div class="bcc-subactions"><button type="button" class="bcc-btn" data-sub-close>关闭</button></div>',
      (card, closeSub) => {
        card.querySelector("[data-sub-close]").onclick = closeSub;
        card.addEventListener("click", async (ev) => {
          const btn = ev.target.closest("[data-sub-recover]");
          if (!btn) return;
          const snapshot = btn.dataset.subRecover;
          closeSub();
          await runBusy("正在恢复已删除主题…", async () => {
            const out = await callRpc("recover", { host: CFG.host, snapshot }, 30000);
            if (out?.diagnosis) { replaceDiagnosis(out.diagnosis); updateHealthDot(); if (state.tab === "doctor") renderDoctor(); }
            setToast(out.message || "已恢复主题。", out?.noChange ? "info" : "ok");
            await loadLibrary();
          });
        });
      },
    );
  });
}

async function importFlow(kind) {
  const session = modalSession;
  await runBusy("正在打开系统文件选择器…", async () => {
    const picked = await callRpc("pick", { kind }, 0);
    if (disposed || root.hidden || session !== modalSession) return;
    if (picked?.cancelled) {
      setToast("已取消文件选择。");
      return;
    }
    if (picked?.applied) {
      setToast(picked.message || "已导入并应用背景。", "ok");
      await loadLibrary();
      document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
      return;
    }
    openSubmodal(
      '<h3>保存为本地皮肤主题</h3>' +
      '<p style="margin:0;font-size:12px;color:var(--bcc-muted);overflow-wrap:anywhere">' + esc(picked.fileName || "") + '</p>' +
      '<label class="bcc-field"><span>主题名称</span><input type="text" data-sub-name maxlength="${MAX_IMPORT_NAME}" value="' + esc(picked.suggestedName || "新主题") + '" /></label>' +
      '<div role="alert" data-name-error hidden></div>' +
      '<div class="bcc-subactions"><button type="button" class="bcc-btn" data-sub-cancel>取消</button><button type="button" class="bcc-btn bcc-btn-primary" data-sub-save>保存并立即应用</button></div>',
      (card, closeSub) => {
        const input = card.querySelector("[data-sub-name]");
        card.querySelector("[data-sub-cancel]").onclick = closeSub;
        const submit = async () => {
          const themeName = input.value.trim();
          if (!themeName || themeName.length > ${MAX_IMPORT_NAME} || ${INVALID_IMPORT_CHARACTER}.test(themeName)) {
            const error = card.querySelector("[data-name-error]");
            error.textContent = themeName ? "主题名称过长或含有文件名禁用字符，请修改。" : "请先输入主题名称。";
            error.hidden = false;
            input.focus();
            return;
          }
          closeSub();
          await runBusy("正在保存并应用「" + themeName + "」…", async () => {
            const res = await callRpc("import-selected", { selectionId: picked.selectionId, themeName }, 60000);
            setToast(res.message || "已应用新背景。", "ok");
            await loadLibrary();
            document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
          });
        };
        card.querySelector("[data-sub-save]").onclick = submit;
        input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); void submit(); } };
        input.focus();
        input.select();
      },
    );
  });
}

async function runBusy(message, fn) {
  if (state.busy) return;
  state.busy = true;
  root.dataset.bccBusy = "true";
  const disabledBtns = [];
  for (const btn of root.querySelectorAll("button:not([data-bcc-act='close'])")) {
    if (!btn.disabled) {
      btn.disabled = true;
      disabledBtns.push(btn);
    }
  }
  setToast(message);
  try {
    await fn();
  } catch (error) {
    const payload = error && typeof error === "object" && error.payload && typeof error.payload === "object"
      ? error.payload
      : null;
    if (payload?.diagnosis) {
      replaceDiagnosis(payload.diagnosis);
      updateHealthDot();
      renderDoctor();
    }
    if (payload?.reconnecting) {
      schedulePostRepairRecheck();
    }
    if (payload?.applied === true) {
      void loadLibrary();
    }
    setToast(error instanceof Error ? error.message : String(error), "error");
  } finally {
    state.busy = false;
    delete root.dataset.bccBusy;
    for (const btn of disabledBtns) {
      if (btn.isConnected) btn.disabled = false;
    }
  }
}

searchInput.addEventListener("input", () => {
  state.query = searchInput.value;
  renderLibrary();
}, { signal: aborter.signal });

onlineInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); void loadOnline(); }
}, { signal: aborter.signal });

root.addEventListener("click", (ev) => {
  if (ev.target === root) { close(); return; }
  const tabBtn = ev.target.closest("[data-bcc-tab]");
  if (tabBtn) { switchTab(tabBtn.dataset.bccTab); return; }
  const filterBtn = ev.target.closest("[data-bcc-filter]");
  if (filterBtn) {
    state.missingHost = null;
    state.filter = filterBtn.dataset.bccFilter;
    for (const c of root.querySelectorAll("[data-bcc-filter]")) c.dataset.active = String(c === filterBtn);
    renderLibrary();
    return;
  }
  const scopeBtn = ev.target.closest("[data-bcc-scope]");
  if (scopeBtn) {
    state.missingHost = null;
    state.scope = scopeBtn.dataset.bccScope;
    for (const c of root.querySelectorAll("[data-bcc-scope]")) c.dataset.active = String(c === scopeBtn);
    void loadLibrary();
    return;
  }
  const onlineTypeBtn = ev.target.closest("[data-bcc-online-type]");
  if (onlineTypeBtn) {
    state.onlineType = onlineTypeBtn.dataset.bccOnlineType || "";
    for (const c of root.querySelectorAll("[data-bcc-online-type]")) c.dataset.active = String(c === onlineTypeBtn);
    void loadOnline();
    return;
  }
  const actBtn = ev.target.closest("[data-bcc-act]");
  if (actBtn) {
    const act = actBtn.dataset.bccAct;
    if (act === "close") close();
    else if (act === "back-library") switchTab("library");
    else if (act === "import-image") void importFlow("image");
    else if (act === "import-video") void importFlow("video");
    else if (act === "clear-bg") {
      void runBusy("正在清除当前背景…", async () => {
        const res = await callRpc("clear", {}, 30000);
        setToast(res.message || "已清除背景。", "ok");
        await loadLibrary();
        document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
      });
    } else if (act === "snapshots") void openSnapshotsModal();
    else if (act === "doctor-refresh") void loadDoctor(false, true);
    else if (act === "doctor-copy") {
      const text = state.doctorReportText || JSON.stringify(state.doctor || {}, null, 2);
      navigator.clipboard?.writeText?.(text).then(
        () => setToast("已复制脱敏诊断报告到剪贴板。", "ok"),
        () => setToast("剪贴板不可用，请重试。", "error"),
      );
    } else if (act === "repair-all") {
      void runBusy("正在一键配置并修复本机全部已安装宿主…", async () => {
        const res = await callRpc("repair", { action: "install-all" }, 120000);
        if (res.diagnosis) { replaceDiagnosis(res.diagnosis); updateHealthDot(); renderDoctor(); }
        setToast(res.message || "已完成一键配置。", res.reconnecting || res.warnings?.length ? "info" : "ok");
        if (res.reconnecting) {
          schedulePostRepairRecheck();
        }
      });
    } else if (act === "online-retry") void loadOnline();
    return;
  }
  const applyBtn = ev.target.closest("[data-bcc-apply]");
  if (applyBtn) {
    const themeId = applyBtn.dataset.bccApply;
    const host = applyBtn.dataset.bccHost;
    void runBusy("正在切换背景…", async () => {
      const res = await callRpc("apply", { host, themeId }, 60000);
      setToast(res.message || "已切换背景。", "ok");
      await loadLibrary();
      document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
    });
    return;
  }
  const favBtn = ev.target.closest("[data-bcc-fav]");
  if (favBtn) {
    const themeId = favBtn.dataset.bccFav;
    const host = favBtn.dataset.bccHost;
    const nextFav = favBtn.getAttribute("aria-pressed") !== "true";
    void runBusy("正在更新收藏状态…", async () => {
      await callRpc("edit", { host, themeId, favorite: nextFav }, 15000);
      setToast(nextFav ? "已加入收藏。" : "已取消收藏。", "ok");
      await loadLibrary();
    });
    return;
  }
  const editBtn = ev.target.closest("[data-bcc-edit]");
  if (editBtn) {
    const theme = state.themes.find((t) => t.id === editBtn.dataset.bccEdit && t.host === editBtn.dataset.bccHost);
    if (theme) openEditModal(theme);
    return;
  }
  const delBtn = ev.target.closest("[data-bcc-del]");
  if (delBtn) {
    const theme = state.themes.find((t) => t.id === delBtn.dataset.bccDel && t.host === delBtn.dataset.bccHost);
    if (!theme) return;
    openSubmodal(
      '<h3>删除本地主题</h3>' +
      '<p style="margin:0;font-size:13px;color:var(--bcc-muted)">确定删除「' + esc(theme.name) + '」？本地引用的原始壁纸文件不会被删除。</p>' +
      '<div class="bcc-subactions"><button type="button" class="bcc-btn" data-sub-cancel>取消</button><button type="button" class="bcc-btn bcc-btn-danger" data-sub-confirm>确认删除</button></div>',
      (card, closeSub) => {
        card.querySelector("[data-sub-cancel]").onclick = closeSub;
        card.querySelector("[data-sub-confirm]").onclick = () => {
          closeSub();
          void runBusy("正在删除主题…", async () => {
            const res = await callRpc("delete", { host: theme.host, themeId: theme.id }, 20000);
            setToast(res.message || "已删除主题。", "ok");
            await loadLibrary();
            document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
          });
        };
      },
    );
    return;
  }
  const relinkBtn = ev.target.closest("[data-bcc-relink]");
  if (relinkBtn) {
    void runBusy("请选择新的本地壁纸文件…", async () => {
      let res;
      try {
        res = await callRpc("relink", { host: relinkBtn.dataset.bccHost, themeId: relinkBtn.dataset.bccRelink, kind: relinkBtn.dataset.bccKind }, 0);
      } catch (error) {
        await loadLibrary().catch(() => {});
        throw error;
      }
      if (res?.cancelled) {
        setToast(res.message || "已取消重新关联。");
        return;
      }
      setToast(res.message || "已重新关联文件。", "ok");
      await loadLibrary();
    });
    return;
  }
  const repairBtn = ev.target.closest("[data-bcc-repair]");
  if (repairBtn) {
    const action = repairBtn.dataset.bccRepair;
    const host = repairBtn.dataset.bccHost;
    void runBusy("正在执行修复操作…", async () => {
      const res = await callRpc("repair", { action, host }, 120000);
      if (res.diagnosis) { replaceDiagnosis(res.diagnosis); updateHealthDot(); renderDoctor(); }
      setToast(res.message || "操作完成。", res.reconnecting || res.warnings?.length ? "info" : "ok");
      if (res.reconnecting) {
        schedulePostRepairRecheck();
      }
    });
    return;
  }
  const jump = ev.target.closest("[data-bcc-jump-missing]");
  if (jump) {
    state.missingHost = jump.dataset.bccJumpMissing;
    state.scope = state.missingHost === CFG.host ? "current" : "all";
    state.query = searchInput.value = "";
    state.filter = "missing";
    for (const c of root.querySelectorAll("[data-bcc-scope]")) c.dataset.active = String(c.dataset.bccScope === state.scope);
    for (const c of root.querySelectorAll("[data-bcc-filter]")) c.dataset.active = String(c.dataset.bccFilter === "missing");
    switchTab("library");
    void loadLibrary();
    return;
  }
  const onlineInst = ev.target.closest("[data-bcc-online-install]");
  if (onlineInst) {
    const id = onlineInst.dataset.bccOnlineInstall;
    void runBusy("正在从外部皮肤站下载并应用…", async () => {
      try {
        const res = await callRpc("online-install", { id }, 210000);
        setToast(res.message || "已应用外部皮肤。", "ok");
        await loadLibrary();
        document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
      } catch (err) {
        const info = err && typeof err === "object" ? (err.payload || err.data) : null;
        if (info && (info.pendingVerify || info.applied)) {
          void loadLibrary().catch(() => {});
        }
        throw err;
      }
    });
  }
}, { signal: aborter.signal });

document.addEventListener("keydown", (ev) => {
  if (disposed || root.hidden) return;
  if (ev.key === "Escape") {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (!submodal.hidden) { submodal.hidden = true; submodal.textContent = ""; return; }
    close();
  }
}, { capture: true, signal: aborter.signal });

`;
