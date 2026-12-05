import type { BackgroundRequest } from '@/lib/protocol';

/**
 * The service worker only creates the offscreen document. It holds no audio
 * and no session: MV3 service workers have no Web Audio / getUserMedia and
 * Chrome stops them when idle, so long-lived work lives in the offscreen doc.
 */
export default defineBackground(() => {
  browser.runtime.onMessage.addListener((msg: BackgroundRequest, _sender, sendResponse) => {
    if (msg?.type !== 'ensure-offscreen') return;
    ensureOffscreen().then(
      () => sendResponse({ ok: true }),
      (e) => sendResponse({ ok: false, error: String(e?.message ?? e) }),
    );
    return true; // keep the channel open for the async sendResponse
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
