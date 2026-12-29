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
  edit();
  answer.rejected = [];
  for (const value of ["abc/def", "a".repeat(25), '""']) {
    tags().value = value;
    save();
    await new Promise(resolve => setTimeout(resolve, 0));
    answer.rejected.push(!sub().hidden && tags()?.value === value && edits.length === 3 &&
      Boolean(q("[data-tag-error]")?.textContent));
    if (sub().hidden) edit();
  }
  tags().value = '"a"b, "night sky", "say ""hello"""';
  save();
  await wait(() => sub().hidden && !q("[data-bcc-lib-grid]").closest("[data-bcc-busy]"));
  answer.parsed = [...theme.tags];
  edit();
  tags().value = "";
  save();
  await wait(() => sub().hidden);
  answer.cleared = [...theme.tags];
  window.__beauticodeControlCenterDispose();
  return answer;
}
