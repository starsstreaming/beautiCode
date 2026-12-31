import assert from "node:assert/strict";
import test from "node:test";
import { createConsoleDocument, loadConsole } from "./console-fixtures.mjs";

test("Codex 26.1218+ sidebar mounts 背景 below builtin:skills / 更多 and opens downward near top", async () => {
  const document = createConsoleDocument();
  const aside = document.createElement("aside");
  aside.className = "app-shell-left-panel flex";
  aside._rect = { width: 260, height: 980, left: 0, top: 36, bottom: 1016 };
  const group = document.createElement("div");
  group.id = "sidebar-destinations";
  const space = document.createElement("button");
  space.setAttribute("data-sidebar-destination", "builtin:space");
  space.textContent = "资料空间";
  space._rect = { width: 234, height: 30, left: 8, top: 152, bottom: 182 };
  const skills = document.createElement("button");
  skills.setAttribute("data-sidebar-destination", "builtin:skills");
  skills.textContent = "插件";
  skills._rect = { width: 234, height: 30, left: 8, top: 214, bottom: 244 };
  const more = document.createElement("button");
  more.id = "sidebar-more-btn";
  more.textContent = "更多";
  more._rect = { width: 234, height: 30, left: 8, top: 245, bottom: 275 };
  more._testColor = "rgb(200, 200, 200)";
  group.append(space, skills, more);
  aside.append(group);
  document.body.append(aside);

  const runtime = await loadConsole(document, { innerHeight: 1000 });
  runtime.tick();

  const host = document.getElementById("beauticode-console");
  assert.equal(host?.parentElement?.id, "sidebar-destinations");
  assert.equal(host?.previousElementSibling?.id, "sidebar-more-btn");
  const trigger = host.querySelector(".bc-trigger");
  assert.equal(trigger.style.color, "rgb(200, 200, 200)");

  // Trigger near top (top=276, bottom=310 in 1000px viewport) opens pop downward.
  trigger._rect = { width: 234, height: 34, left: 8, top: 276, bottom: 310 };
  for (const handler of trigger.listeners.get("click") ?? []) {
    handler({ stopPropagation() {} });
  }
  const pop = document.getElementById("beauticode-console-pop");
  assert.equal(pop.hidden, false);
  assert.equal(pop.style.top, "318px");
  assert.equal(pop.style.bottom, "auto");

  // If More is inserted after 背景 already mounted below Skills, a subsequent
  // placement pass skips our own host node and relocates 背景 after More.
  const delayedDoc = createConsoleDocument();
  const delayedAside = delayedDoc.createElement("aside");
  delayedAside.className = "app-shell-left-panel flex";
  delayedAside._rect = { width: 260, height: 980, left: 0, top: 36, bottom: 1016 };
  const delayedGroup = delayedDoc.createElement("div");
  const delayedSkills = delayedDoc.createElement("button");
  delayedSkills.setAttribute("data-sidebar-destination", "builtin:skills");
  delayedSkills.textContent = "插件";
  delayedSkills._rect = { width: 234, height: 30, left: 8, top: 214, bottom: 244 };
  delayedGroup.append(delayedSkills);
  delayedAside.append(delayedGroup);
  delayedDoc.body.append(delayedAside);

  const delayedRuntime = await loadConsole(delayedDoc, { innerHeight: 1000 });
  delayedRuntime.tick();
  assert.equal(delayedDoc.getElementById("beauticode-console")?.previousElementSibling, delayedSkills);

  const delayedMore = delayedDoc.createElement("button");
  delayedMore.id = "delayed-more";
  delayedMore.textContent = "More";
  delayedMore._rect = { width: 234, height: 30, left: 8, top: 245, bottom: 275 };
  delayedGroup.append(delayedMore);
  delayedRuntime.tick();
  assert.equal(delayedDoc.getElementById("beauticode-console")?.previousElementSibling?.id, "delayed-more");
});

test("active rail wins over mounted offscreen or aria-hidden sidebar", async () => {
  for (const inactive of ["offscreen", "aria-hidden"]) {
    const doc = createConsoleDocument();
    const groups = [];
    for (let i = 0; i < 2; i++) {
      const wrapper = doc.createElement("div");
      if (i === 0 && inactive === "aria-hidden") wrapper.setAttribute("aria-hidden", "true");
      const panel = doc.createElement("aside");
      panel.className = "app-shell-left-panel";
      const left = i === 0 && inactive === "offscreen" ? -400 : 0;
      panel._rect = { width: 240, height: 800, left, right: left + 240, top: 0, bottom: 800 };
      const row = doc.createElement("button");
      row.textContent = "Skills";
      row.setAttribute("data-sidebar-destination", "builtin:skills");
      row._rect = { width: 200, height: 26, left, right: left + 200, top: 124, bottom: 150 };
      panel.append(row);
      wrapper.append(panel);
      doc.body.append(wrapper);
      groups.push(panel);
    }
    const runtime = await loadConsole(doc, { innerWidth: 1280 });
    runtime.tick();
    assert.equal(doc.getElementById("beauticode-console")?.parentElement === groups[1], true, inactive);
  }
});
