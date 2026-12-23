import { canRelink, relinkCommand, rootHint } from './relink.js';
const get = id => document.getElementById(id);
const names = { codex:"Codex", dsh:"DeepSeek Harness", cursor:"Cursor", doubao:"豆包", doubaowork:"豆包工作", workbuddy:"WorkBuddy" };
const states = { OK:"正常", NO_BACKGROUND:"未设背景", CLEARED:"已清除", NOT_INSTALLED:"未安装",
  NOT_CONFIGURED:"未配置", UNSUPPORTED:"当前系统不支持", UNVERIFIED:"待确认", RUNTIME_DIFFERENT:"运行时不一致" };
let report;
function node(type, text, className) {
  const el = document.createElement(type);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}
async function read(route) {
  const response = await fetch("./" + route, { cache: "no-store" });
  if (!response.ok) throw new Error();
  return response.json();
}
function hostRow(row) {
  const article = node("article");
  const label = node("div");
  label.append(node("h3", names[row.host]), node("strong", states[row.code] || "需要检查",
    row.actionRequired || row.code === "UNVERIFIED" ? "" : "good"));
  const detail = node("div");
  const evidence = row.evidence;
  const facts = [row.code];
  if (evidence.runtimeVersion) facts.push("运行时 " + evidence.runtimeVersion);
  if (row.updateRecommended) facts.push("请检查安装版本");
  if (evidence.theme && evidence.theme !== "unknown") facts.push("媒体状态 " + evidence.theme);
  detail.append(node("p", row.reason), node("p", row.advice, "facts"), node("p", facts.join(" · "), "facts"));
  article.append(label, detail);
  return article;
}
function libraryView(lib) {
  const current = lib.themes.find(t => t.current);
  const missing = lib.themes.filter(t => t.missing);
  const label = names[lib.host] + " · " + lib.themes.length + " 个主题 · " + missing.length + " 个媒体失效";
  get("library").replaceChildren(node("p", label), node("p", current ? "当前保存项 · " + current.name : "未匹配到当前保存项", "facts"));
  for (const item of missing) {
    const block = node("div");
    block.append(node("strong", item.name));
    if (canRelink(item)) {
      if (lib.customRoot !== false) block.append(node("p", rootHint, "facts"));
      const command = relinkCommand(lib, item.id, "新文件路径");
      const copy = node("button", "复制修复命令");
      copy.onclick = () => copyText(command);
      block.append(node("code", command), copy, node("p","先替换文件路径并核对预览。确认无误后追加 --confirm。","facts"));
    } else block.append(node("p", "请从已验证的备份恢复媒体，或在客户端中重新导入。","facts"));
    get("library").append(block);
  }
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    get("status").textContent = "已复制到剪贴板。";
  } catch {
    get("status").textContent = "无法访问剪贴板，请检查浏览器权限。";
  }
}
get("copy").onclick = () => copyText(JSON.stringify(report, null, 2));
async function refresh() {
  get("refresh").disabled = get("copy").disabled = true;
  get("status").textContent = "正在检查客户端和主题…";
  const [health, lib] = await Promise.allSettled([read("diagnosis"), read("library")]);
  try {
    if (lib.status === "fulfilled") libraryView(lib.value);
    else get("library").textContent = "读取失败，原有主题未修改。请检查主题库权限和配置。";
    if (health.status === "rejected") throw new Error();
    report = health.value;
    get("hosts").replaceChildren(...report.hosts.map(hostRow));
    get("status").textContent = "上次检测 " + new Date().toLocaleString() + " · beautiCode " + report.version + " · Node " + report.node;
    get("copy").disabled = false;
  } catch {
    get("status").textContent = "检测失败。请确认本机服务仍在运行，再重新检测。";
  } finally {
    get("refresh").disabled = false;
  }
}
get("refresh").onclick = refresh;
refresh();
