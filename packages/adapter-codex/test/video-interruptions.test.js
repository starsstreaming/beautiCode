import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

const read = name => fs.readFile(new URL("../src/renderer/" + name, import.meta.url), "utf8");
const lifecycleSource = await read("runtime-video-lifecycle.js");
const elementSource = await read("runtime-video-element.js");
const tick = () => new Promise(resolve => setImmediate(resolve));
const show = doc => {
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
};
const hide = doc => {
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
};

test("Codex retries a policy-owned low-battery pause after visible charging resumes", async () => {
    let video, plays = 0, rejectPlay = null;
    class Video extends EventTarget {
        constructor() {
            super();
            Object.assign(this, { style: {}, src: "blob:test", currentTime: 0, readyState: 0, paused: true });
        }
        setAttribute() {}
        removeAttribute() {}
        play() {
            plays++;
            this.paused = false;
            return new Promise((_resolve, reject) => { rejectPlay = reject; });
        }
        pause() {
            this.paused = true;
            const reject = rejectPlay;
            rejectPlay = null;
            if (reject) reject(new DOMException("paused", "AbortError"));
            this.dispatchEvent(new Event("pause"));
        }
    }
    const battery = Object.assign(new EventTarget(), { charging: true, level: 0.1 });
    const document = Object.assign(new EventTarget(), {
        hidden: true,
        documentElement: { getAttribute: () => "on" },
        createElement: () => new Video(),
    });
    const context = { document, navigator: { getBattery: async () => battery }, setTimeout, clearTimeout };
    const controls = { applyPendingStartAt() {}, applyMuteState() {} };
    const options = { isCurrent: () => true, isDocHidden: () => document.hidden, controls };
    const lifecycle = vm.runInNewContext(lifecycleSource, context)({
        ...options,
        getVideo: () => video,
        hasHandoff: () => false,
        onChange() {},
        onReady() {},
    });
    const binding = vm.runInNewContext(elementSource, context)({
        ...options,
        lifecycle,
        getHandoff: () => null,
        stage: { children: [], appendChild(v) { video = v; } },
    });
    try {
        await tick();
        video.dispatchEvent(new Event("abort"));
        show(document);
        await tick();
        assert.ok(plays >= 1, "reveal starts playback while charging");
        battery.charging = false;
        battery.dispatchEvent(new Event("chargingchange"));
        await tick();
        battery.charging = true;
        battery.dispatchEvent(new Event("chargingchange"));
        await tick();
        await new Promise(resolve => setTimeout(resolve, 720));
        assert.ok(plays >= 2, "resumed charging must retry the policy-interrupted play");
        assert.equal(lifecycle.userPaused, false, "a policy-owned pause must not set the manual pause flag");
        assert.equal(video.paused, false, "the retry must leave the video playing");
    } finally {
        binding.dispose();
        lifecycle.dispose();
    }
});

test("the host gesture cannot restart a paused or superseded renderer", async () => {
    const source = await fs.readFile(new URL("../src/host-applier.ts", import.meta.url), "utf8");
    const script = source.split("// Second gesture-backed play nudge")[1].split("\x60")[1];
    const video = { paused: true, readyState: 0, play() { this.paused = false; } };
    let allowed = false;
    const api = vm.runInNewContext(await read("runtime-api.js"))({
        videoEnabled: true, video: { canResume: node => allowed && node === video },
    });
    const run = node => vm.runInNewContext(script, {
        window: { __BEAUTICODE_BG__: api }, document: { querySelector: () => node },
    });
    assert.equal(await run(video), false);
    assert.equal(video.paused, true);
    assert.equal(video.muted, undefined);
    allowed = true;
    assert.equal(await run({ ...video }), false);
    assert.equal(await run(video), true);
    assert.equal(video.paused, false);
});

test("Codex retries a transient play rejection across hide and reveal without a manual pause", async () => {
    let video, plays = 0;
    class Video extends EventTarget {
        constructor() {
            super();
            Object.assign(this, { style: {}, src: "blob:test", currentTime: 0, readyState: 0, paused: true });
        }
        setAttribute() {}
        removeAttribute() {}
        play() {
            plays++;
            this.paused = true;
            return Promise.reject(new Error("temporary network interruption"));
        }
        pause() {
            this.paused = true;
            this.dispatchEvent(new Event("pause"));
        }
    }
    const battery = Object.assign(new EventTarget(), { charging: true, level: 0.1 });
    const document = Object.assign(new EventTarget(), {
        hidden: false,
        documentElement: { getAttribute: () => "off" },
        createElement: () => new Video(),
    });
    const context = { document, navigator: { getBattery: async () => battery }, setTimeout, clearTimeout };
    const controls = { applyPendingStartAt() {}, applyMuteState() {} };
    const options = { isCurrent: () => true, isDocHidden: () => document.hidden, controls };
    const lifecycle = vm.runInNewContext(lifecycleSource, context)({
        ...options,
        getVideo: () => video,
        hasHandoff: () => false,
        onChange() {},
        onReady() {},
    });
    const binding = vm.runInNewContext(elementSource, context)({
        ...options,
        lifecycle,
        getHandoff: () => null,
        stage: { children: [], appendChild(v) { video = v; } },
    });
    try {
        await tick();
        video.dispatchEvent(new Event("abort"));
        hide(document);
        show(document);
        await tick();
        await new Promise(resolve => setTimeout(resolve, 720));
        assert.ok(plays >= 2, "a transient play rejection must be retried across reveal");
        assert.equal(lifecycle.userPaused, false, "a transient play rejection must not set the manual pause flag");
    } finally {
        binding.dispose();
        lifecycle.dispose();
    }
});
