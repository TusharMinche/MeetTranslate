import { account, endSession, liveToken, signOut } from '@/lib/backend';
import type { BackgroundRequest } from '@/lib/protocol';

/**
 * The service worker:
 *  - creates the offscreen document (MV3 service workers have no Web Audio
 *    or getUserMedia, and Chrome stops them when idle, so the audio work
 *    lives there);
 *  - talks to our backend: Google sign-in and Gemini tokens. Offscreen pages
 *    can't use chrome.identity, so the translators ask here for tokens;
 *  - opens the side panel when the toolbar icon is clicked.
 */
export default defineBackground(() => {
  void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

  browser.runtime.onMessage.addListener((msg: BackgroundRequest, _sender, sendResponse) => {
    const reply = (p: Promise<unknown>) => {
      p.then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message ?? e), code: null }));
      return true; // keep the channel open for the async sendResponse
    };
    switch (msg?.type) {
      case 'ensure-offscreen':
        return reply(ensureOffscreen().then(() => ({ ok: true })));
      case 'live-token':
        return reply(liveToken(msg.dir, msg.target, msg.voice));
      case 'end-session':
        return reply(endSession(msg.dir).then(() => ({ ok: true })));
      case 'account':
        return reply(account(msg.interactive));
      case 'sign-out':
        return reply(signOut().then(() => ({ ok: true })));
    }
  });
});

let creating: Promise<void> | null = null;

async function ensureOffscreen() {
  if (await browser.offscreen.hasDocument()) return;
  // Two Meet tabs starting at once would both try to create it; Chrome allows
  // only one offscreen document per extension, so share the pending promise.
  creating ??= browser.offscreen
    .createDocument({
      url: '/offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: 'Capture the microphone and stream it to the speech translator.',
    })
    .finally(() => (creating = null));
  await creating;
}
