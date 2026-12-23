import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
const read = name => fs.readFile(new URL("../src/renderer/" + name, import.meta.url), "utf8");
const lifecycleSource = await read("runtime-video-lifecycle.js");
const elementSource = await read("runtime-video-element.js");
const controlsSource = await read("runtime-controls.js");
test("media replacement preserves the tone through the existing public accessor", () => {
    const create = vm.runInNewContext(controlsSource, {});
    const controls = create({
        root: {getAttribute:()=>null},
        previous: {isBackgroundTone:()=>"light",isMuted:()=>false,isFishMode:()=>true},
        normalizedVideo:null,isCurrent:()=>true,hasBackgroundMedia:()=>true,
        getStage:()=>null,getVideo:()=>null,setAttrs(){},
    });
    assert.equal(controls.tone,"light");
    assert.equal(controls.muted,false);
    assert.equal(controls.fish,true);
});
test("a permanent decode error after handoff completes cannot stay pending forever", () => {
    let handoff = { ready: true }, video;
    class Video extends EventTarget {
        constructor() { super(); this.style = {}; this.src = "blob:synthetic"; this.currentTime = 0; }
        setAttribute() { }
        removeAttribute() { }
    }
    const context = { document: { createElement: () => new Video(), addEventListener() { }, removeEventListener() { } }, setTimeout, clearTimeout };
    const controls = { applyPendingStartAt() { }, applyMuteState() { } };
    const lifecycle = vm.runInNewContext(lifecycleSource, context)({
        isCurrent: () => true, isDocHidden: () => false, getVideo: () => video,
        hasHandoff: () => Boolean(handoff?.ready), onChange() { }, onReady() { handoff = null; },
        controls, toChineseMediaError: () => "decode failure",
    });
    const bind = vm.runInNewContext(elementSource, context);
    const stage = { children: [], appendChild(v) { video = v; } };
    const binding = bind({ stage, handoff, getHandoff: () => handoff, isCurrent: () => true,
        isDocHidden: () => false, lifecycle, controls, revoke() { } });
    lifecycle.markReady();
    video.error = { code: 3 };
    video.dispatchEvent(new Event("error"));
    assert.equal(lifecycle.failed, true);
    assert.equal(lifecycle.error.message, "decode failure");
    lifecycle.dispose();
    binding.dispose();
});

for (const mode of ["on", "off"]) {
    test("Codex resumes an interrupted first play on reveal, energy " + mode, async () => {
        let video, plays = 0;
        class Video extends EventTarget {
            constructor() {
                super();
                Object.assign(this, { style: {}, src: "blob:background", currentTime: 0, paused: true });
            }
            setAttribute() {}
            removeAttribute() {}
            async play() { plays++; this.paused = false; }
        }
        const battery = Object.assign(new EventTarget(), { charging: false, level: 0.1 });
        const document = Object.assign(new EventTarget(), {
            hidden: true, documentElement: { getAttribute: () => mode }, createElement: () => new Video(),
        });
        const context = { document, navigator: { getBattery: async () => battery }, setTimeout, clearTimeout };
        const controls = { applyPendingStartAt() {}, applyMuteState() {} };
        const options = { isCurrent: () => true, isDocHidden: () => document.hidden, controls };
        const lifecycle = vm.runInNewContext(lifecycleSource, context)({
            ...options, getVideo: () => video, hasHandoff: () => false, onChange() {}, onReady() {},
        });
        const binding = vm.runInNewContext(elementSource, context)({
            ...options, lifecycle, getHandoff: () => null, stage: { children: [], appendChild(v) { video = v; } },
        });
        try {
            await new Promise(resolve => setImmediate(resolve));
            video.dispatchEvent(new Event("abort"));
            assert.equal(lifecycle.pending, true);
            document.hidden = false;
            document.dispatchEvent(new Event("visibilitychange"));
            if (mode === "on") {
                assert.equal(plays, 0, "low battery must still suppress initial recovery");
                battery.charging = true;
                battery.dispatchEvent(new Event("chargingchange"));
            }
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(plays, 1, "never-started video has no policy-owned pause to release");
            assert.equal(lifecycle.ready, true);
            assert.equal(lifecycle.pending, false);
            video.paused = true;
            document.dispatchEvent(new Event("visibilitychange"));
            assert.equal(plays, 1, "a manual pause after startup must not be undone");
        } finally {
            binding.dispose();
            lifecycle.dispose();
        }
    });
}
