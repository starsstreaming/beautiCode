import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

for (const kind of ['image', 'video']) for (const fails of [false, true]) {
  test(`gallery ${kind} callback settles even when persistence ${fails ? 'throws' : 'succeeds'}`, async () => {
    const source = fs.readFileSync(new URL('../src/background-bar.ts', import.meta.url), 'utf8');
    const start = source.indexOf('function applyGalleryPath(p, meta) {');
    const end = source.indexOf('window.__bcApplyBackgroundPath', start);
    const events = {};
    const el = { dataset: {}, setAttribute() {}, addEventListener(n, fn) { events[n] = fn; }, removeEventListener() {}, remove() {}, pause() {}, removeAttribute() {}, load() {}, play: () => Promise.resolve() };
    const ctx = vm.createContext({ cancelPendingMedia() {}, mediaGeneration: 1, pendingMedia: new Set(), releaseMedia() {}, isVideo: () => kind === 'video', isImage: () => kind === 'image', stageEl: () => ({ isConnected: true, querySelectorAll: () => [], appendChild() {} }), document: { createElement: () => el }, BC: 'fixture', filePathToUrl: p => p, setTimeout: () => 1, clearTimeout() {}, markMedia() {}, markVideoReady() {}, rememberImportedTheme() {}, persistMark() { if (fails) throw new Error('persistence failed'); }, PERSIST: {}, muted: true });
    const policy = source.indexOf('function bindSmartEnergy(');
    const policyEnd = source.indexOf('function cancelPendingMedia()', policy);
    assert.ok(policy >= 0 && policyEnd > policy);
    vm.runInContext(source.slice(policy, policyEnd), ctx);
    vm.runInContext(source.slice(start, end), ctx);
    const result = vm.runInContext("applyGalleryPath('fixture', {themeName:'fixture'})", ctx);
    events[kind === 'video' ? 'loadeddata' : 'load']();
    if (fails) await assert.rejects(result, /persistence failed/);
    else assert.equal(await result, true);
    if (!fails && kind === 'video') {
      assert.equal(typeof el.__bcStopEnergy, 'function');
      el.__bcStopEnergy();
    }
    events.error(); // an obsolete callback cannot change the completed result
  });
}
