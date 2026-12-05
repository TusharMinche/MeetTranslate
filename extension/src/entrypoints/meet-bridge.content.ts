import {
  PAGE_TAG,
  PORT_OUTGOING,
  type BridgeState,
  type FromOffscreen,
  type FromPage,
  type PopupRequest,
  type ToOffscreen,
  type ToPage,
} from '@/lib/protocol';

/**
 * Isolated-world content script: the go-between. It can use extension APIs
 * (which the MAIN-world page script can't) and it can talk to the page over
 * window.postMessage. It owns the session lifecycle for this tab: the port to
 * the offscreen document lives exactly as long as translation is on, and if
 * the tab closes the port disconnects and the offscreen side stops.
 */
export default defineContentScript({
  matches: ['https://meet.google.com/*'],
  runAt: 'document_start',
  main() {
    window.addEventListener('message', onPageMessage);
    browser.runtime.onMessage.addListener((msg: PopupRequest, _sender, sendResponse) => {
      if (msg.type === 'status') sendResponse(state);
      else if (msg.type === 'stop') {
        stop();
        sendResponse(state);
      } else if (msg.type === 'start') {
        start(msg.target, msg.voice, msg.chunkMs, msg.instruction).then(() => sendResponse(state));
        return true;
      }
    });
  },
});

const state: BridgeState = {
  status: 'idle',
  target: null,
  micHooks: 0,
  voice: '',
  timings: { start: [], tail: [] },
  playback: null,
  error: null,
  errorCode: null,
  lastCaption: { heard: '', said: '' },
};
let port: Browser.runtime.Port | null = null;

async function start(target: string, voice: string, chunkMs?: number, instruction?: string) {
  stop();
  Object.assign(state, { status: 'starting', target, voice, error: null, errorCode: null, playback: null });
  state.timings = { start: [], tail: [] };
  state.lastCaption = { heard: '', said: '' };
  const res = await browser.runtime.sendMessage({ type: 'ensure-offscreen' });
  if (!res?.ok) return fail(`Could not start the audio engine: ${res?.error ?? 'no reply'}`);

  port = browser.runtime.connect({ name: PORT_OUTGOING });
  port.onMessage.addListener(onOffscreenMessage);
  port.onDisconnect.addListener(() => {
    port = null;
    if (state.status !== 'idle' && state.status !== 'error') fail('Audio engine disconnected.');
  });
  port.postMessage({ type: 'start', target, voice, chunkMs, instruction } satisfies ToOffscreen);
}

function onOffscreenMessage(msg: FromOffscreen) {
  switch (msg.type) {
    case 'ready':
      state.status = 'translating';
      // Only now cut the real mic, so there's no dead air while connecting.
      toPage({ type: 'translating', on: true });
      break;
    case 'audio':
      toPage({ type: 'audio', data: msg.data, sentAt: msg.sentAt });
      break;
    case 'timing':
      state.timings[msg.kind].push(msg.ms);
      console.info(`[MeetTranslate] ${msg.kind === 'start' ? 'start lag' : 'tail'} ${msg.ms} ms (utterance ${state.timings[msg.kind].length})`);
      break;
    case 'caption':
      if (msg.heard) state.lastCaption.heard = (state.lastCaption.heard + msg.heard).slice(-300);
      if (msg.said) state.lastCaption.said = (state.lastCaption.said + msg.said).slice(-300);
      break;
    case 'error':
      fail(msg.message, msg.code);
      break;
    case 'closed':
      fail(`Translator session closed: ${msg.reason || 'no reason given'}`);
      break;
  }
}

function stop() {
  toPage({ type: 'translating', on: false });
  port?.disconnect(); // offscreen sees onDisconnect and stops mic + session
  port = null;
  if (state.status !== 'error') state.status = 'idle';
}

function fail(message: string, code?: 'mic-permission') {
  stop();
  Object.assign(state, { status: 'error', error: message, errorCode: code ?? null });
  console.warn('[MeetTranslate]', message);
}

function onPageMessage(e: MessageEvent) {
  if (e.source !== window || !e.data?.[PAGE_TAG] || e.data.to !== 'bridge') return;
  const msg = e.data.msg as FromPage;
  if (msg.type === 'mic-hooked') state.micHooks = msg.count;
  else if (msg.type === 'playback') {
    const { type: _, ...stats } = msg;
    state.playback = stats;
  }
}

function toPage(msg: ToPage) {
  window.postMessage({ [PAGE_TAG]: true, to: 'page', msg }, '*');
}
