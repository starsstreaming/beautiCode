import path from 'node:path';
import { evaluate } from './wb-connection.mjs';

export function createSwitchReceiptHandler({ core, log, safeErrorCode }) {
  const BACKGROUND_SWITCH_BINDING = '__bcRecordBackgroundSwitch';
  async function enableBackgroundSwitchReceipt(c) {
    const binding = core.STAR_BROWSER_BINDING;
    let grant;

    async function openProject({ payload, executionContextId }) {
      if (payload !== '' || !grant || grant.contextId !== executionContextId || grant.pending) return;
      const offer = grant;
      offer.pending = true;
      try {
        const active = await evaluate(c,
          "window === window.top && !!document.getElementById('beauticode-star-invitation') && typeof window.__beauticodeStarBrowserResult === 'function'",
          2000, executionContextId);
        if (active !== true || grant !== offer) return;
        let opened = false;
        try {
          await core.openStarProjectInDefaultBrowser();
          opened = true;
          grant = undefined;
        } catch (error) {
          log.debug('star-invitation-browser-error', safeErrorCode(error));
        }
        await evaluate(c, `window.__beauticodeStarBrowserResult?.(${opened})`, 2000, executionContextId);
      } finally {
        offer.pending = false;
      }
    }

    const browserBindingReady = await c.send('Runtime.addBinding', { name: binding }, 2000)
      .then(() => true)
      .catch((error) => {
        log.debug('star-invitation-browser-binding-error', safeErrorCode(error));
        return false;
      });
    async function offerStarInvitation(contextId) {
      if (!browserBindingReady) return;
      const offer = { contextId, pending: false };
      grant = offer;
      try {
        await evaluate(c, core.buildStarInvitationExpression('binding'), 2000, contextId);
      } catch (error) {
        if (grant === offer) grant = undefined;
        throw error;
      }
    }

    c.onEvent((message) => {
      if (message.method !== 'Runtime.bindingCalled') return;
      if (message.params?.name === binding) {
        void openProject(message.params).catch((error) => log.debug('star-invitation-browser-result-error', safeErrorCode(error)));
      } else if (message.params?.name === BACKGROUND_SWITCH_BINDING) {
        void recordBackgroundSwitchReceipt(c, message.params, offerStarInvitation).catch((error) => {
          log.debug('star-invitation-error', safeErrorCode(error));
        });
      }
    });
    await c.send('Runtime.addBinding', { name: BACKGROUND_SWITCH_BINDING }, 2000).catch((error) => {
      log.debug('star-invitation-binding-error', safeErrorCode(error));
    });
  }

  async function recordBackgroundSwitchReceipt(c, { payload, executionContextId }, offerStarInvitation) {
    if (typeof payload !== 'string' || payload.length > 65_536 || !Number.isInteger(executionContextId)) return;
    const change = JSON.parse(payload);
    if (typeof change?.previous !== 'string' || typeof change.next !== 'string' ||
        !path.isAbsolute(change.previous) || !path.isAbsolute(change.next)) return;
    if (await evaluate(c, 'window === window.top', 2000, executionContextId) !== true) return;
    const normalize = (value) => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
    const show = await core.recordBackgroundSwitch({
      previous: normalize(change.previous), next: normalize(change.next), outcome: 'applied',
    });
    if (show) await offerStarInvitation(executionContextId);
  }
  return enableBackgroundSwitchReceipt;
}
