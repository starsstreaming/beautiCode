/** The user's explicit clear or saved choice always outranks bundled art. */
export function shouldApplyDefaultWallpaper({ cleared, wallpaper, hasMedia }) {
  return !cleared && !wallpaper && !hasMedia;
}

// WorkBuddy mounts the workspace underneath its own startup overlay. During
// that interval even a complete document and a visible sidebar can be early.
const workspaceReady = `(() => {
  if (document.readyState !== 'complete' || !document.body ||
      !document.querySelector('.conversation-list .conversation-list-tabs')) return false;
  return !Array.from(document.body.children).some(el => {
    const style = getComputedStyle(el);
    if (style.position !== 'fixed' || style.zIndex !== '99999') return false;
    const r = el.getBoundingClientRect();
    return r.left <= 1 && r.top <= 1 && r.right >= innerWidth - 1 && r.bottom >= innerHeight - 1;
  });
})()`;

export async function waitForWorkBuddyWorkspace(evaluate, pause = ms => new Promise(resolve => setTimeout(resolve, ms)), attempts = 120) {
  for (let i = 0; i < attempts; i++) {
    if (i) await pause(250);
    if (await evaluate(workspaceReady) === true) return;
  }
  throw new Error('WorkBuddy workspace not ready');
}
