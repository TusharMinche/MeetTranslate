import type { VoiceEngine } from '@/lib/config';
import type { Turn } from '@/lib/turn-tracker';
import {
  LOG_KEY,
  PAGE_TAG,
  PORT_OUTGOING,
  type BridgeState,
  type FromOffscreen,
  type FromPage,
  type LogEntry,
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
      } else if (msg.type === 'set-voice') {
        state.voice = msg.voice;
        port?.postMessage({ type: 'set-voice', voice: msg.voice } satisfies ToOffscreen);
        sendResponse(state);
      } else if (msg.type === 'start') {
        start(msg.target, msg.engine ?? 'gemini', msg.voice, msg.chunkMs, msg.instruction).then(() => sendResponse(state));
        return true;
      }
    });
  },
});

const state: BridgeState = {
  status: 'idle',
  target: null,
  micHooks: 0,
  reconnects: 0,
  engine: 'gemini',
  voice: '',
  timings: { start: [], tail: [] },
  playback: null,
  error: null,
  notice: null,
  errorCode: null,
  lastCaption: { heard: '', said: '' },
};
let port: Browser.runtime.Port | null = null;

async function start(target: string, engine: VoiceEngine, voice: string, chunkMs?: number, instruction?: string) {
  stop();
  Object.assign(state, { status: 'starting', target, engine, voice, error: null, notice: null, errorCode: null, playback: null, reconnects: 0 });
  state.timings = { start: [], tail: [] };
  state.lastCaption = { heard: '', said: '' };
  const res = await browser.runtime.sendMessage({ type: 'ensure-offscreen' });
  if (!res?.ok) return fail(`Could not start the audio engine: ${res?.error ?? 'no reply'}`);

  const p = browser.runtime.connect({ name: PORT_OUTGOING });
  port = p;
  p.onMessage.addListener(onOffscreenMessage);
  p.onDisconnect.addListener(() => {
    // Compare with `p`: after Stop → Start, the old port's disconnect must not
    // touch the new session.
    if (port !== p) return;
    port = null;
    if (state.status !== 'idle' && state.status !== 'error') fail('Audio engine disconnected.');
  });
  void appendLog({ kind: 'session', at: Date.now(), target, engine, voice });
  p.postMessage({ type: 'start', target, engine, voice, chunkMs, instruction } satisfies ToOffscreen);
}

/** Serialised read-modify-write, so two quick turns can't overwrite each other. */
let logWrite = Promise.resolve();
const LOG_MAX = 5000;
function appendLog(entry: LogEntry) {
  logWrite = logWrite.then(async () => {
    const got = await browser.storage.local.get(LOG_KEY);
    const log = ((got[LOG_KEY] as LogEntry[] | undefined) ?? []).concat(entry).slice(-LOG_MAX);
    await browser.storage.local.set({ [LOG_KEY]: log });
  });
  return logWrite;
}

function onTurn(turn: Turn) {
  void appendLog({ kind: 'turn', ...turn });
  if (turn.playStart === null || turn.playEnd === null) return; // no translation (e.g. same language)
  state.timings.start.push(turn.playStart - turn.speechStart);
  state.timings.tail.push(turn.playEnd - turn.speechEnd);
  console.info(
    `[MeetTranslate] turn ${state.timings.start.length}: start lag ${turn.playStart - turn.speechStart} ms, ` +
      `tail ${turn.playEnd - turn.speechEnd} ms · "${turn.heard}" → "${turn.said}"`,
  );
}

function onOffscreenMessage(msg: FromOffscreen) {
  switch (msg.type) {
    case 'reconnecting':
      state.status = 'reconnecting';
      if (msg.attempt === 1) void appendLog({ kind: 'event', at: Date.now(), text: `Translator ${msg.reason}; reconnecting…` });
      break;
    case 'reconnected':
      state.status = 'translating';
      state.reconnects++;
      void appendLog({
        kind: 'event',
        at: Date.now(),
        text: `Reconnected in ${(msg.ms / 1000).toFixed(1)} s${msg.resumed ? ' (session resumed)' : ''}. Speech during the gap was buffered and sent.`,
      });
      break;
    case 'voice-changed':
      void appendLog({
        kind: 'event',
        at: Date.now(),
        text: `Voice switched to "${msg.voice}" (took ${(msg.ms / 1000).toFixed(1)} s).`,
      });
      break;
    case 'ready':
      state.status = 'translating';
      // Only now cut the real mic, so there's no dead air while connecting.
      toPage({ type: 'translating', on: true });
      break;
    case 'audio':
      toPage({ type: 'audio', data: msg.data, sentAt: msg.sentAt, turnId: msg.turnId });
      break;
    case 'turn':
      onTurn(msg.turn);
      break;
    case 'caption':
      if (msg.heard) state.lastCaption.heard = (state.lastCaption.heard + msg.heard).slice(-300);
      if (msg.said) state.lastCaption.said = (state.lastCaption.said + msg.said).slice(-300);
      break;
    case 'notice':
      state.notice = msg.text;
      void appendLog({ kind: 'event', at: Date.now(), text: msg.text });
      break;
    case 'error':
      void appendLog({ kind: 'event', at: Date.now(), text: `Stopped: ${msg.message}` });
      fail(msg.message, msg.code);
      break;
    case 'closed':
      fail(`Translator session closed: ${msg.reason || 'no reason given'}`);
      break;
  }
}

function stop() {
  toPage({ type: 'translating', on: false });
  if (state.status !== 'error') state.status = 'idle';
  const p = port;
  port = null;
  if (!p) return;
  // Ask the offscreen side to stop; it sends the last open turn for the log
  // and then disconnects. Fall back to disconnecting ourselves.
  try {
    p.postMessage({ type: 'stop' } satisfies ToOffscreen);
  } catch {
    return; // already disconnected
  }
  setTimeout(() => p.disconnect(), 2000);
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
  else if (msg.type === 'played') port?.postMessage({ type: 'played', turnId: msg.turnId, start: msg.start, end: msg.end } satisfies ToOffscreen);
  else if (msg.type === 'playback') {
    const { type: _, ...stats } = msg;
    state.playback = stats;
  }
}

function toPage(msg: ToPage) {
  window.postMessage({ [PAGE_TAG]: true, to: 'page', msg }, '*');
}
