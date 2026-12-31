/**
 * Shared frosted-glass CSS for the in-app beautiCode Control Center modal.
 * Adapts automatically to light, dark and high-contrast host themes across
 * Codex, WorkBuddy, Cursor, Doubao, DoubaoWork and DSH.
 */
export const CONTROL_CENTER_MODAL_CSS = `
#beauticode-control-center{
  --bcc-bg:rgba(250,251,254,.95);
  --bcc-surface:rgba(255,255,255,.88);
  --bcc-surface-2:rgba(15,23,42,.04);
  --bcc-surface-hover:rgba(37,99,235,.08);
  --bcc-fg:#0f172a;
  --bcc-muted:#64748b;
  --bcc-border:rgba(15,23,42,.11);
  --bcc-border-strong:rgba(15,23,42,.18);
  --bcc-accent:#2563eb;
  --bcc-accent-hover:#1d4ed8;
  --bcc-accent-soft:rgba(37,99,235,.12);
  --bcc-accent-fg:#ffffff;
  --bcc-ok:#16a34a;
  --bcc-ok-soft:rgba(22,163,74,.12);
  --bcc-warn:#d97706;
  --bcc-warn-soft:rgba(217,119,6,.13);
  --bcc-danger:#dc2626;
  --bcc-danger-soft:rgba(220,38,38,.12);
  --bcc-backdrop:rgba(15,23,42,.46);
  --bcc-shadow:0 28px 80px rgba(15,23,42,.26),0 4px 18px rgba(15,23,42,.10);
  position:fixed;inset:0;z-index:2147483500;
  display:flex;align-items:center;justify-content:center;padding:20px;
  background:var(--bcc-backdrop);
  backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);
  pointer-events:auto !important;
  font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  color:var(--bcc-fg);
}
html:is([data-bc-resolved-tone="dark"],[data-bc-theme="dark"],[data-bc-theme="high-contrast"],[data-theme="dark"],.dark) #beauticode-control-center,
body:is([data-ds-dark-theme],[data-theme="dark"],.dark) #beauticode-control-center,
#beauticode-control-center[data-bcc-tone="dark"]{
  --bcc-bg:rgba(20,23,31,.95);
  --bcc-surface:rgba(30,34,46,.90);
  --bcc-surface-2:rgba(255,255,255,.06);
  --bcc-surface-hover:rgba(96,165,250,.15);
  --bcc-fg:#f1f5f9;
  --bcc-muted:#94a3b8;
  --bcc-border:rgba(255,255,255,.11);
  --bcc-border-strong:rgba(255,255,255,.19);
  --bcc-accent:#3b82f6;
  --bcc-accent-hover:#2563eb;
  --bcc-accent-soft:rgba(59,130,246,.20);
  --bcc-accent-fg:#ffffff;
  --bcc-ok:#22c55e;
  --bcc-ok-soft:rgba(34,197,94,.16);
  --bcc-warn:#f59e0b;
  --bcc-warn-soft:rgba(245,158,11,.18);
  --bcc-danger:#f87171;
  --bcc-danger-soft:rgba(248,113,113,.16);
  --bcc-backdrop:rgba(5,8,15,.64);
  --bcc-shadow:0 30px 90px rgba(0,0,0,.62),0 4px 18px rgba(0,0,0,.35);
}
#beauticode-control-center[hidden]{display:none !important}
#beauticode-control-center *{box-sizing:border-box;font-family:inherit;pointer-events:auto}
#beauticode-control-center .bcc-shell{
  width:min(980px,calc(100vw - 36px));
  height:min(700px,calc(100vh - 36px));
  display:flex;flex-direction:column;overflow:hidden;
  border-radius:18px;border:1px solid var(--bcc-border);
  background:var(--bcc-bg);color:var(--bcc-fg);
  box-shadow:var(--bcc-shadow);
  backdrop-filter:blur(24px) saturate(145%);
  -webkit-backdrop-filter:blur(24px) saturate(145%);
}
#beauticode-control-center .bcc-header{
  display:flex;align-items:center;gap:12px;flex:none;
  padding:14px 18px;border-bottom:1px solid var(--bcc-border);
}
#beauticode-control-center .bcc-brand{
  display:flex;align-items:center;gap:9px;min-width:0;flex:none;
}
#beauticode-control-center .bcc-logo{
  width:28px;height:28px;border-radius:8px;flex:none;
  display:grid;place-items:center;
  background:linear-gradient(135deg,#2563eb,#7c3aed);color:#fff;
  font-weight:700;font-size:13px;letter-spacing:-.03em;
  box-shadow:0 4px 12px rgba(37,99,235,.28);
}
#beauticode-control-center .bcc-title-wrap{display:flex;align-items:center;gap:8px;min-width:0}
#beauticode-control-center .bcc-title{margin:0;font-size:15px;font-weight:650;letter-spacing:-.01em;white-space:nowrap}
#beauticode-control-center .bcc-host-pill{
  padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;
  background:var(--bcc-accent-soft);color:var(--bcc-accent);white-space:nowrap;
}
#beauticode-control-center .bcc-nav{
  display:flex;align-items:center;gap:4px;margin-left:8px;
  padding:3px;border-radius:10px;background:var(--bcc-surface-2);
}
#beauticode-control-center .bcc-tab{
  cursor:pointer;display:inline-flex;align-items:center;gap:6px;
  height:30px;padding:0 13px;border:0;border-radius:8px;
  background:transparent;color:var(--bcc-muted);font-size:12.5px;font-weight:550;
  white-space:nowrap;transition:background .15s ease,color .15s ease,box-shadow .15s ease;
}
#beauticode-control-center .bcc-tab:hover{color:var(--bcc-fg)}
#beauticode-control-center .bcc-tab[aria-selected="true"]{
  background:var(--bcc-surface);color:var(--bcc-fg);
  box-shadow:0 1px 4px rgba(0,0,0,.10);
}
#beauticode-control-center .bcc-dot{
  width:7px;height:7px;border-radius:50%;flex:none;background:var(--bcc-ok);
}
#beauticode-control-center .bcc-dot[data-level="warn"]{background:var(--bcc-warn)}
#beauticode-control-center .bcc-dot[data-level="bad"]{background:var(--bcc-danger)}
#beauticode-control-center .bcc-head-right{
  margin-left:auto;display:flex;align-items:center;gap:8px;flex:none;
}
#beauticode-control-center .bcc-divider{
  width:1px;height:18px;background:var(--bcc-border-strong);margin:0 2px;
}
#beauticode-control-center .bcc-ext-btn{
  cursor:pointer;display:inline-flex;align-items:center;gap:5px;
  height:30px;padding:0 10px;border:1px dashed var(--bcc-border-strong);border-radius:8px;
  background:transparent;color:var(--bcc-muted);font-size:12px;font-weight:500;
  white-space:nowrap;transition:background .15s ease,color .15s ease,border-color .15s ease;
}
#beauticode-control-center .bcc-ext-btn:hover,
#beauticode-control-center .bcc-ext-btn[aria-pressed="true"]{
  color:var(--bcc-fg);background:var(--bcc-surface-2);border-style:solid;border-color:var(--bcc-accent);
}
#beauticode-control-center .bcc-close{
  cursor:pointer;width:30px;height:30px;border:1px solid var(--bcc-border);border-radius:8px;
  background:var(--bcc-surface-2);color:var(--bcc-muted);font-size:17px;line-height:1;
  display:grid;place-items:center;transition:background .15s ease,color .15s ease;
}
#beauticode-control-center .bcc-close:hover{background:var(--bcc-danger-soft);color:var(--bcc-danger);border-color:transparent}
#beauticode-control-center .bcc-body{
  flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;
}
#beauticode-control-center .bcc-pane{
  flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;
}
#beauticode-control-center .bcc-pane[hidden]{display:none !important}
#beauticode-control-center .bcc-toolbar{
  display:flex;flex-wrap:wrap;align-items:center;gap:8px;flex:none;
  padding:12px 18px;border-bottom:1px solid var(--bcc-border);
}
#beauticode-control-center .bcc-search{
  flex:1;min-width:180px;height:34px;padding:0 12px;
  border:1px solid var(--bcc-border);border-radius:9px;
  background:var(--bcc-surface);color:var(--bcc-fg);font-size:13px;outline:none;
  transition:border-color .15s ease,box-shadow .15s ease;
}
#beauticode-control-center .bcc-search:focus{
  border-color:var(--bcc-accent);box-shadow:0 0 0 3px var(--bcc-accent-soft);
}
#beauticode-control-center .bcc-chips{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
#beauticode-control-center .bcc-chip{
  cursor:pointer;height:28px;padding:0 10px;border:1px solid var(--bcc-border);border-radius:999px;
  background:var(--bcc-surface-2);color:var(--bcc-muted);font-size:12px;font-weight:500;
  white-space:nowrap;transition:background .15s ease,color .15s ease,border-color .15s ease;
}
#beauticode-control-center .bcc-chip:hover{color:var(--bcc-fg);border-color:var(--bcc-border-strong)}
#beauticode-control-center .bcc-chip[data-active="true"]{
  background:var(--bcc-accent-soft);border-color:var(--bcc-accent);color:var(--bcc-accent);font-weight:600;
}
#beauticode-control-center .bcc-btn{
  cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:5px;
  height:32px;padding:0 12px;border:1px solid var(--bcc-border);border-radius:9px;
  background:var(--bcc-surface);color:var(--bcc-fg);font-size:12.5px;font-weight:550;
  white-space:nowrap;transition:background .15s ease,border-color .15s ease,opacity .15s ease;
}
#beauticode-control-center .bcc-btn:hover:not(:disabled){background:var(--bcc-surface-hover);border-color:var(--bcc-accent)}
#beauticode-control-center .bcc-btn:disabled{opacity:.45;cursor:default}
#beauticode-control-center .bcc-btn-primary{
  background:var(--bcc-accent);border-color:var(--bcc-accent);color:var(--bcc-accent-fg);
}
#beauticode-control-center .bcc-btn-primary:hover:not(:disabled){
  background:var(--bcc-accent-hover);border-color:var(--bcc-accent-hover);
}
#beauticode-control-center .bcc-btn-danger{color:var(--bcc-danger)}
#beauticode-control-center .bcc-btn-danger:hover:not(:disabled){
  background:var(--bcc-danger-soft);border-color:var(--bcc-danger);
}
#beauticode-control-center .bcc-btn-sm{height:26px;padding:0 9px;font-size:11.5px;border-radius:7px}
#beauticode-control-center .bcc-scroll{
  flex:1;min-height:0;overflow:auto;padding:16px 18px;scrollbar-width:thin;
}
#beauticode-control-center .bcc-grid{
  display:grid;grid-template-columns:repeat(auto-fill,minmax(216px,1fr));gap:12px;align-content:start;
}
#beauticode-control-center .bcc-card{
  display:flex;flex-direction:column;min-width:0;overflow:hidden;
  border:1px solid var(--bcc-border);border-radius:13px;
  background:var(--bcc-surface);
  transition:border-color .15s ease,transform .15s ease,box-shadow .15s ease;
}
#beauticode-control-center .bcc-card:hover{
  border-color:var(--bcc-border-strong);transform:translateY(-1px);
  box-shadow:0 8px 22px rgba(0,0,0,.10);
}
#beauticode-control-center .bcc-card[data-current="true"]{
  border-color:var(--bcc-accent);box-shadow:0 0 0 1px var(--bcc-accent);
}
#beauticode-control-center .bcc-thumb{
  position:relative;width:100%;aspect-ratio:16/10;overflow:hidden;
  background:linear-gradient(135deg,rgba(37,99,235,.16),rgba(124,58,237,.18));
  display:flex;align-items:center;justify-content:center;color:var(--bcc-muted);
}
#beauticode-control-center .bcc-thumb img{
  position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;
}
#beauticode-control-center .bcc-thumb img[hidden]{display:none !important}
#beauticode-control-center .bcc-thumb-fallback{
  display:flex;flex-direction:column;align-items:center;gap:4px;font-size:11.5px;font-weight:550;opacity:.85;
}
#beauticode-control-center .bcc-thumb-badges{
  position:absolute;top:8px;left:8px;right:8px;display:flex;align-items:center;justify-content:space-between;gap:6px;pointer-events:none;
}
#beauticode-control-center .bcc-pill{
  display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;
  font-size:10.5px;font-weight:600;line-height:16px;
  background:rgba(15,23,42,.72);color:#fff;backdrop-filter:blur(6px);
}
#beauticode-control-center .bcc-pill-active{background:var(--bcc-accent)}
#beauticode-control-center .bcc-pill-warn{background:var(--bcc-warn);color:#fff}
#beauticode-control-center .bcc-fav{
  pointer-events:auto;cursor:pointer;width:26px;height:26px;border:0;border-radius:999px;
  background:rgba(15,23,42,.62);color:#cbd5e1;font-size:13px;line-height:1;
  display:grid;place-items:center;backdrop-filter:blur(6px);
}
#beauticode-control-center .bcc-fav[aria-pressed="true"]{color:#facc15}
#beauticode-control-center .bcc-card-body{
  display:flex;flex-direction:column;gap:6px;padding:10px 11px 11px;flex:1;
}
#beauticode-control-center .bcc-card-title{
  margin:0;font-size:13px;font-weight:620;line-height:18px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
#beauticode-control-center .bcc-meta{
  display:flex;flex-wrap:wrap;align-items:center;gap:4px;color:var(--bcc-muted);font-size:11px;
}
#beauticode-control-center .bcc-tag{
  padding:1px 6px;border-radius:5px;background:var(--bcc-surface-2);border:1px solid var(--bcc-border);
  font-size:10.5px;color:var(--bcc-muted);max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
#beauticode-control-center .bcc-card-actions{
  display:flex;align-items:center;gap:5px;margin-top:auto;padding-top:4px;
}
#beauticode-control-center .bcc-card-actions .bcc-btn-primary{flex:1}
#beauticode-control-center .bcc-empty{
  padding:42px 20px;text-align:center;color:var(--bcc-muted);
  border:1px dashed var(--bcc-border-strong);border-radius:14px;background:var(--bcc-surface-2);
}
#beauticode-control-center .bcc-empty strong{display:block;font-size:14px;color:var(--bcc-fg);margin-bottom:6px}
#beauticode-control-center .bcc-doctor-summary{
  display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;
  padding:14px 16px;margin-bottom:14px;border-radius:13px;
  border:1px solid var(--bcc-border);background:var(--bcc-surface);
}
#beauticode-control-center .bcc-doctor-grid{
  display:grid;grid-template-columns:repeat(auto-fill,minmax(285px,1fr));gap:12px;
}
#beauticode-control-center .bcc-doc-card{
  display:flex;flex-direction:column;gap:8px;padding:14px;border-radius:13px;
  border:1px solid var(--bcc-border);background:var(--bcc-surface);
}
#beauticode-control-center .bcc-doc-card[data-current-host="true"]{
  border-color:var(--bcc-accent);box-shadow:0 0 0 1px var(--bcc-accent-soft);
}
#beauticode-control-center .bcc-doc-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
#beauticode-control-center .bcc-doc-name{display:flex;align-items:center;gap:6px;font-size:14px;font-weight:650}
#beauticode-control-center .bcc-status-pill{
  padding:2px 8px;border-radius:999px;font-size:11px;font-weight:650;white-space:nowrap;
}
#beauticode-control-center .bcc-status-pill[data-level="ok"]{background:var(--bcc-ok-soft);color:var(--bcc-ok)}
#beauticode-control-center .bcc-status-pill[data-level="warn"]{background:var(--bcc-warn-soft);color:var(--bcc-warn)}
#beauticode-control-center .bcc-status-pill[data-level="bad"]{background:var(--bcc-danger-soft);color:var(--bcc-danger)}
#beauticode-control-center .bcc-status-pill[data-level="muted"]{background:var(--bcc-surface-2);color:var(--bcc-muted)}
#beauticode-control-center .bcc-doc-reason{margin:0;font-size:12.5px;color:var(--bcc-fg)}
#beauticode-control-center .bcc-doc-advice{margin:0;font-size:11.5px;color:var(--bcc-muted)}
#beauticode-control-center .bcc-evidence{display:flex;flex-wrap:wrap;gap:4px}
#beauticode-control-center .bcc-doc-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:auto;padding-top:4px}
#beauticode-control-center .bcc-banner{
  display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;
  padding:11px 14px;margin-bottom:12px;border-radius:11px;
  border:1px solid var(--bcc-border);background:var(--bcc-surface-2);font-size:12px;color:var(--bcc-muted);
}
#beauticode-control-center .bcc-footer{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none;
  padding:10px 18px;border-top:1px solid var(--bcc-border);background:var(--bcc-surface-2);
  font-size:12px;color:var(--bcc-muted);
}
#beauticode-control-center .bcc-toast{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#beauticode-control-center .bcc-toast[data-kind="ok"]{color:var(--bcc-ok)}
#beauticode-control-center .bcc-toast[data-kind="error"]{color:var(--bcc-danger)}
#beauticode-control-center .bcc-submodal{
  position:absolute;inset:0;z-index:20;display:grid;place-items:center;padding:20px;
  background:rgba(0,0,0,.44);backdrop-filter:blur(4px);
}
#beauticode-control-center .bcc-submodal[hidden]{display:none !important}
#beauticode-control-center .bcc-subcard{
  width:min(420px,calc(100% - 24px));display:flex;flex-direction:column;gap:10px;
  padding:18px;border-radius:14px;border:1px solid var(--bcc-border);
  background:var(--bcc-bg);color:var(--bcc-fg);box-shadow:var(--bcc-shadow);
}
#beauticode-control-center .bcc-subcard h3{margin:0;font-size:15px;font-weight:650}
#beauticode-control-center .bcc-field{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--bcc-muted)}
#beauticode-control-center .bcc-field input{
  height:36px;padding:0 11px;border:1px solid var(--bcc-border);border-radius:9px;
  background:var(--bcc-surface);color:var(--bcc-fg);font-size:13px;outline:none;
}
#beauticode-control-center .bcc-field input:focus{border-color:var(--bcc-accent)}
#beauticode-control-center .bcc-subactions{display:flex;justify-content:flex-end;gap:8px;margin-top:4px}
#beauticode-cc-preview-input{position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none}
`;
