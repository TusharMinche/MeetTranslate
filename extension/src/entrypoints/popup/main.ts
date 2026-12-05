import { DEFAULT_TARGET_LANGUAGE } from '@/lib/config';
import type { BridgeState, PopupRequest } from '@/lib/protocol';

/**
 * Bare-bones control panel for step 1. It talks straight to the bridge
 * content script in the active tab; the real side panel comes in step 3.
 */
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const target = $<HTMLInputElement>('target');
target.value = localStorage.getItem('target') ?? DEFAULT_TARGET_LANGUAGE;

let tabId: number | undefined;
let state: BridgeState | null = null;

async function ask(req: PopupRequest): Promise<BridgeState | null> {
  if (tabId === undefined) return null;
  try {
    return await browser.tabs.sendMessage(tabId, req);
  } catch {
    return null; // no content script here: not a Meet tab, or tab not reloaded
  }
}

function render() {
  $('no-meet').hidden = !!state;
  $('main').hidden = !state;
  if (!state) return;
  const running = state.status === 'starting' || state.status === 'translating';
  $('status').textContent = state.status + (running && state.target ? ` → ${state.target}` : '');
  $('hooks').textContent = state.micHooks
    ? `Meet's mic is routed through the extension (${state.micHooks} stream${state.micHooks > 1 ? 's' : ''}).`
    : "Meet hasn't opened the mic yet. Reload the Meet tab if it already has.";
  const { lags } = state;
  $('lag').textContent = lags.length
    ? `Lag: last ${lags.at(-1)} ms · median ${median(lags)} ms · ${lags.length} utterance${lags.length > 1 ? 's' : ''}`
    : '';
  $('error').textContent = state.error ?? '';
  $('perm').hidden = state.errorCode !== 'mic-permission';
  $('toggle').textContent = running ? 'Stop' : 'Start translating';
  target.disabled = running;
  const { heard, said } = state.lastCaption;
  $('caption').hidden = !heard && !said;
  $('caption').textContent = `Heard: ${heard}\nSaid: ${said}`;
}

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

$('toggle').addEventListener('click', async () => {
  const running = state?.status === 'starting' || state?.status === 'translating';
  const code = target.value.trim() || DEFAULT_TARGET_LANGUAGE;
  localStorage.setItem('target', code);
  state = await ask(running ? { type: 'stop' } : { type: 'start', target: code });
  render();
});

$('perm').addEventListener('click', () => {
  void browser.tabs.create({ url: browser.runtime.getURL('/mic-permission.html') });
});

const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
tabId = tab?.id;
state = await ask({ type: 'status' });
render();
// Poll while open so lag and captions update live.
setInterval(async () => {
  state = await ask({ type: 'status' });
  render();
}, 500);
