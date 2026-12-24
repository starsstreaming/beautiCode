import { byId } from './manager-format.js';

export const VALID_HOSTS = new Set(['codex', 'dsh', 'workbuddy', 'cursor', 'doubao', 'doubaowork']);

export function hostFromHash() {
  const match = /(?:^|[#&])host=([a-z]+)/i.exec(location.hash || '');
  const candidate = match?.[1]?.toLowerCase() || '';
  return VALID_HOSTS.has(candidate) ? candidate : '';
}

const HOST_NAMES = {
  codex: 'Codex',
  workbuddy: 'WorkBuddy',
  cursor: 'Cursor',
  doubao: '豆包',
  doubaowork: '豆包工作',
  dsh: 'DeepSeek Harness',
};

const CODE_LABELS = {
  OK: '运行正常',
  NO_BACKGROUND: '未设背景',
  CLEARED: '已清除',
  NOT_INSTALLED: '未安装',
  NOT_CONFIGURED: '未配置',
  RUNTIME_MISSING: '缺少运行时',
  RUNTIME_DIFFERENT: '需要升级',
  CONFIG_INVALID: '配置异常',
  MEDIA_MISSING: '壁纸缺失',
  MEDIA_FAILED: '加载失败',
  NOT_RUNNING: '未启动',
  GUARDIAN_FAILED: '守护异常',
  STARTING: '启动中',
  UI_CHANGED: '界面已改版',
  INJECTION_FAILED: '入口未挂载',
  RESTORE_FAILED: '未恢复壁纸',
  OCCLUDED: '被遮挡',
  UNSUPPORTED: '暂不支持',
  UNVERIFIED: '待确认',
};

const INSTALLABLE_CODES = new Set([
  'NOT_CONFIGURED', 'RUNTIME_MISSING', 'RUNTIME_DIFFERENT', 'GUARDIAN_FAILED', 'INJECTION_FAILED',
]);
const LAUNCHABLE_HOSTS = new Set(['codex', 'workbuddy', 'cursor', 'doubao', 'doubaowork']);

function statusTone(row) {
  if (!row) return 'idle';
  if (['OK', 'CLEARED', 'NO_BACKGROUND'].includes(row.code)) return 'ok';
  if (['NOT_INSTALLED', 'UNSUPPORTED'].includes(row.code)) return 'idle';
  if (['NOT_RUNNING', 'STARTING', 'UNVERIFIED'].includes(row.code)) return 'warn';
  return 'danger';
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function createControlCenter(hooks) {
  const section = byId('control-center');
  const hostTabs = byId('cc-host-tabs');
  const hostCard = byId('cc-host-card');
  const installAllBtn = byId('cc-install-all');
  const checkBtn = byId('cc-check-button');
  const copyReportBtn = byId('cc-copy-report');
  const recoverBtn = byId('cc-recover-button');
  const recoverPanel = byId('cc-recover-panel');
  const recoverList = byId('cc-recover-list');
  const summaryLine = byId('cc-summary-line');
  if (!section || !hostTabs || !hostCard) {
    return {
      refreshDiagnosis: async () => {},
      syncActiveHost: () => {},
      pickRelink: async () => false,
    };
  }

  let report = null;
  let busy = false;
  let currentHost = '';
  let multiHost = false;

  function setControlsBusy(nextBusy) {
    busy = nextBusy;
    for (const btn of section.querySelectorAll('button')) {
      btn.disabled = busy;
    }
    if (!busy && copyReportBtn) copyReportBtn.disabled = !report;
  }

  function hostFinding(host) {
    return report?.hosts?.find(item => item.host === host) ?? null;
  }

  function render() {
    if (!report || !Array.isArray(report.hosts)) return;
    section.hidden = false;
    const rows = report.hosts;
    const okCount = rows.filter(r => ['OK', 'CLEARED', 'NO_BACKGROUND'].includes(r.code)).length;
    const repairable = rows.filter(r => INSTALLABLE_CODES.has(r.code) && r.evidence?.detected !== false);
    const issueCount = rows.filter(r => r.actionRequired && r.code !== 'NOT_INSTALLED' && r.code !== 'UNSUPPORTED').length;
    summaryLine.textContent = issueCount > 0
      ? `共检测 ${rows.length} 个客户端 · ${okCount} 个就绪 · ${issueCount} 个待处理（可直接点击一键修复）`
      : `共检测 ${rows.length} 个客户端 · ${okCount} 个状态就绪 · beautiCode ${report.version || ''}`;

    if (installAllBtn) {
      installAllBtn.hidden = !multiHost || repairable.length === 0;
      installAllBtn.textContent = `一键全部配置 / 修复（${repairable.length}）`;
    }
    if (copyReportBtn) copyReportBtn.disabled = busy || !report;

    hostTabs.replaceChildren();
    for (const row of rows) {
      const tone = statusTone(row);
      const pill = el('button', `cc-host-pill tone-${tone}${row.host === currentHost ? ' active' : ''}`);
      pill.type = 'button';
      pill.dataset.host = row.host;
      pill.setAttribute('aria-pressed', String(row.host === currentHost));
      if (!multiHost && row.host !== currentHost) {
        pill.title = '当前为独立目录模式，仅查看当前宿主主题库';
      }
      pill.append(
        el('span', `cc-dot tone-${tone}`),
        el('span', 'cc-host-name', HOST_NAMES[row.host] || row.host),
        el('span', 'cc-host-badge', CODE_LABELS[row.code] || row.code),
      );
      pill.addEventListener('click', () => {
        if (busy) return;
        if (multiHost) {
          hooks.selectHost(row.host);
        } else {
          currentHost = row.host;
          render();
        }
      });
      hostTabs.append(pill);
    }

    const active = hostFinding(currentHost) || rows[0];
    renderHostCard(active);
  }

  function renderHostCard(row) {
    hostCard.replaceChildren();
    if (!row) return;
    const tone = statusTone(row);
    const info = el('div', 'cc-host-info');
    const titleRow = el('div', 'cc-host-title-row');
    titleRow.append(
      el('strong', 'cc-card-host', HOST_NAMES[row.host] || row.host),
      el('span', `cc-state-chip tone-${tone}`, `${CODE_LABELS[row.code] || row.code} (${row.code})`),
    );
    if (row.evidence?.runtimeVersion) {
      titleRow.append(el('span', 'cc-meta-chip', `运行时 ${row.evidence.runtimeVersion}`));
    }
    info.append(
      titleRow,
      el('p', 'cc-reason', row.reason || ''),
      el('p', 'cc-advice muted', row.advice || ''),
    );

    const actions = el('div', 'cc-host-actions');
    const canMutateSystem = multiHost;
    if (canMutateSystem && INSTALLABLE_CODES.has(row.code)) {
      const btn = el('button', 'button button-primary', row.code === 'NOT_CONFIGURED' ? '一键接入配置' : '一键安装 / 修复守护');
      btn.type = 'button';
      btn.addEventListener('click', () => runRepair({
        action: 'install-host',
        host: row.host,
        title: `一键修复 ${HOST_NAMES[row.host] || row.host}`,
        message: `将为 ${HOST_NAMES[row.host] || row.host} 重新写入最新运行时接线并启动后台守护进程。`,
        note: '不会删除你已保存的主题和壁纸文件。',
        okLabel: '立即执行',
        busyText: `正在为 ${HOST_NAMES[row.host] || row.host} 安装并拉起守护…`,
      }));
      actions.append(btn);
    }
    if (canMutateSystem && (row.code === 'NOT_RUNNING' || row.code === 'STARTING') && LAUNCHABLE_HOSTS.has(row.host)) {
      const btn = el('button', 'button button-primary', '以背景版启动客户端');
      btn.type = 'button';
      btn.addEventListener('click', () => runRepair({
        action: 'quick-launch',
        host: row.host,
        skipConfirm: true,
        busyText: `正在以背景版启动 ${HOST_NAMES[row.host] || row.host}…`,
      }));
      actions.append(btn);
    }
    if (row.code === 'MEDIA_MISSING' || row.code === 'MEDIA_FAILED') {
      const btn = el('button', 'button button-primary', '筛选缺失壁纸并修复');
      btn.type = 'button';
      btn.addEventListener('click', () => hooks.focusMissingThemes());
      actions.append(btn);
    }
    if (canMutateSystem && row.code === 'CONFIG_INVALID') {
      const btn = el('button', 'button button-primary', '一键创建离线灾备备份');
      btn.type = 'button';
      btn.addEventListener('click', () => runRepair({
        action: 'backup-config',
        host: row.host,
        title: '创建离线配置文件备份',
        message: `将复制 ${HOST_NAMES[row.host] || row.host} 当前的本地配置文件到 beautiCode 备份目录。`,
        note: '只做只读复制，不会覆盖或清空现有配置。',
        okLabel: '开始备份',
        busyText: '正在创建离线配置文件备份…',
      }));
      actions.append(btn);
    }
    if (row.code === 'UI_CHANGED' || row.code === 'OCCLUDED') {
      const btn = el('button', 'button', '复制脱敏报告');
      btn.type = 'button';
      btn.addEventListener('click', copyReport);
      actions.append(btn);
    }
    if (canMutateSystem && !INSTALLABLE_CODES.has(row.code) && row.code !== 'NOT_INSTALLED' && row.code !== 'UNSUPPORTED') {
      const btn = el('button', 'button button-small', '重新安装 / 刷新守护');
      btn.type = 'button';
      btn.addEventListener('click', () => runRepair({
        action: 'install-host',
        host: row.host,
        title: `刷新 ${HOST_NAMES[row.host] || row.host} 运行时与守护`,
        message: `将同步最新包内运行时并重新确认 ${HOST_NAMES[row.host] || row.host} 后台守护。`,
        note: '不会删除已保存主题。',
        okLabel: '确认刷新',
        busyText: `正在刷新 ${HOST_NAMES[row.host] || row.host} 守护…`,
      }));
      actions.append(btn);
    }
    hostCard.append(info, actions);
  }

  async function postRepair(payload) {
    const response = await fetch('./repair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      throw new Error(data?.error || `修复请求失败（HTTP ${response.status}）`);
    }
    return data;
  }

  async function runRepair(spec) {
    if (busy) return false;
    if (!spec.skipConfirm) {
      const confirmed = await hooks.confirmAction(spec.title, spec.message, spec.note, spec.okLabel || '确认');
      if (!confirmed) return false;
    }
    setControlsBusy(true);
    hooks.setStatus(spec.busyText || '正在执行修复…');
    try {
      const payload = { action: spec.action };
      if (spec.host) payload.host = spec.host;
      if (spec.id) payload.id = spec.id;
      if (spec.kind) payload.kind = spec.kind;
      if (spec.snapshot) payload.snapshot = spec.snapshot;
      if (spec.ids) payload.ids = spec.ids;
      const result = await postRepair(payload);
      if (result.diagnosis) report = result.diagnosis;
      hooks.setBanner(result.message || '操作已完成', result.ok === false ? 'warning' : 'success');
      hooks.setStatus(result.message || '操作已完成');
      render();
      if (spec.reloadLibrary !== false) await hooks.reloadLibrary();
      if (spec.action === 'recover' && recoverPanel && !recoverPanel.hidden) await loadSnapshots();
      return result.ok !== false;
    } catch (error) {
      hooks.setBanner(`修复失败：${error.message}`, 'error');
      hooks.setStatus(error.message, true);
      return false;
    } finally {
      setControlsBusy(false);
    }
  }

  async function pickRelink(theme) {
    if (!theme) return false;
    return runRepair({
      action: 'pick-relink',
      host: currentHost,
      id: theme.id,
      kind: theme.type === 'video' ? 'video' : 'image',
      skipConfirm: true,
      busyText: '请在弹出的系统文件选择器中选择新的壁纸文件…',
    });
  }

  async function copyReport() {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      hooks.setStatus('脱敏诊断报告已复制到剪贴板（不含本地路径和主题名）。');
    } catch {
      hooks.setStatus('无法访问剪贴板，请检查浏览器权限。', true);
    }
  }

  async function loadSnapshots() {
    if (!recoverList) return;
    recoverList.replaceChildren(el('p', 'muted', '正在读取备份快照…'));
    try {
      const query = currentHost ? `?host=${encodeURIComponent(currentHost)}` : '';
      const response = await fetch(`./snapshots${query}`, { cache: 'no-store' });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) throw new Error(data?.error || '读取快照失败');
      if (data.supported === false) {
        recoverList.replaceChildren(el('p', 'muted', '当前客户端使用原生配置文件，请通过系统或配置文件备份恢复。'));
        return;
      }
      const list = Array.isArray(data.snapshots) ? data.snapshots : [];
      if (!list.length) {
        recoverList.replaceChildren(el('p', 'muted', '当前宿主暂无可恢复的删除备份快照。'));
        return;
      }
      recoverList.replaceChildren();
      for (const snap of list) {
        const row = el('div', 'cc-snap-row');
        const names = Array.isArray(snap.themes) ? snap.themes.map(t => t.name || t.id).join('、') : `${snap.count ?? 0} 个主题`;
        const meta = el('div', 'cc-snap-meta');
        meta.append(
          el('strong', '', snap.snapshot || snap.id || '备份快照'),
          el('span', 'muted', names || '包含已保存主题'),
        );
        const btn = el('button', 'button button-small button-primary', '一键恢复');
        btn.type = 'button';
        btn.addEventListener('click', () => runRepair({
          action: 'recover',
          host: currentHost,
          snapshot: snap.snapshot || snap.id,
          title: '从备份快照恢复主题',
          message: `将从快照 ${snap.snapshot || snap.id} 找回被删除的主题，不覆盖现有更新主题。`,
          note: '恢复前会自动保留安全校验，不会损坏当前背景。',
          okLabel: '立即恢复',
          busyText: '正在从快照恢复主题…',
        }));
        row.append(meta, btn);
        recoverList.append(row);
      }
    } catch (error) {
      recoverList.replaceChildren(el('p', 'muted', error.message || '无法加载恢复快照。'));
    }
  }

  async function refreshDiagnosis() {
    if (busy) return;
    setControlsBusy(true);
    try {
      const response = await fetch('./diagnosis', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!response.ok) return;
      const data = await response.json().catch(() => null);
      if (!data || !Array.isArray(data.hosts)) return;
      report = data;
      render();
    } catch {
      /* Library-only test fixtures do not serve /diagnosis; keep section hidden cleanly. */
    } finally {
      setControlsBusy(false);
    }
  }

  installAllBtn?.addEventListener('click', () => runRepair({
    action: 'install-all',
    title: '一键配置并修复所有已安装客户端',
    message: '将自动检测本机已安装的客户端，安装最新运行时、拉起守护进程并创建开始菜单快捷方式。',
    note: '未安装的客户端会自动跳过，已保存的主题和壁纸不会被删除。',
    okLabel: '开始一键配置',
    busyText: '正在一键配置本机全部已安装客户端，请稍候…',
  }));
  checkBtn?.addEventListener('click', () => refreshDiagnosis());
  copyReportBtn?.addEventListener('click', copyReport);
  recoverBtn?.addEventListener('click', () => {
    if (!recoverPanel) return;
    recoverPanel.hidden = !recoverPanel.hidden;
    if (!recoverPanel.hidden) void loadSnapshots();
  });

  return {
    refreshDiagnosis,
    syncActiveHost(host, isMultiHost) {
      currentHost = host || currentHost;
      multiHost = Boolean(isMultiHost);
      if (report) render();
      if (recoverPanel && !recoverPanel.hidden) void loadSnapshots();
    },
    pickRelink,
  };
}
