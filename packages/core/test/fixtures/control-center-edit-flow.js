// Self-contained for execution inside both a browser and a DOM test harness.
export async function exerciseControlCenterEditFlow(install) {
  const wait = async (predicate) => {
    for (let i = 0; i < 120; i++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("Timed out waiting for Control Center state");
  };
  const theme = { id: "summer", host: "workbuddy", hostLabel: "WorkBuddy", type: "image",
    name: "Before", tags: ["Night Sky", "项目 A", 'Warm, Red', 'A "quoted" tag'], local: true };
  const edits = [];
  window.fetch = async (_url, init) => {
    const { action, payload } = JSON.parse(init.body);
    let out = { ok: true };
    if (action === "library") out.themes = [theme];
    if (action === "doctor") out.report = { hosts: [] };
    if (action === "edit") {
      edits.push(payload);
      if (edits.length === 1) out = { ok: false, error: "HTTP 503 test" };
      else Object.assign(theme, payload);
    }
    return { ok: out.ok, json: async () => out };
  };
  install();
  window.BeauticodeControlCenter.open();
  const q = s => document.querySelector(s);
  await wait(() => q("[data-bcc-edit]"));
  const edit = () => q("[data-bcc-edit]").click();
  const name = () => q("[data-sub-name]");
  const tags = () => q("[data-sub-tags]");
  const save = () => q("[data-sub-save]").click();
  const sub = () => q("[data-bcc-submodal]");
  edit();
  name().value = "Renamed";
  save();
  await wait(() => q("[data-bcc-toast]").textContent.includes("503"));
  const retained = !sub().hidden && name()?.value === "Renamed";
  if (!retained) { edit(); name().value = "Renamed"; }
  save();
  await wait(() => edits.length === 2 && !q("[data-bcc-lib-grid]").closest("[data-bcc-busy]"));
  const renameTags = [...theme.tags];
  edit();
  tags().value += ", New";
  save();
  await wait(() => edits.length === 3 && !q("[data-bcc-lib-grid]").closest("[data-bcc-busy]"));
  const answer = { retained, renameTags, afterAdd: [...theme.tags], name: theme.name, renamedPayload: edits[1] };
  window.__beauticodeControlCenterDispose();
  return answer;
}
