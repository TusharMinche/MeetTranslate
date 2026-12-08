import {
  DEFAULT_ENGINE,
  DEFAULT_MY_LANGUAGE,
  DEFAULT_TARGET_LANGUAGE,
  ENGINES,
  VOICES,
  defaultVoice,
  type VoiceEngine,
} from '@/lib/config';
import { formatLog } from '@/lib/log-format';
import { LOG_KEY, type BridgeState, type LogEntry, type PopupRequest } from '@/lib/protocol';

/**
 * Control panel. It talks straight to the bridge content script in the active
 * tab; the real side panel comes in step 3.
 *
 * Two directions, each with its own switch:
 *   You speak → they hear   (my mic → Meet; language, engine, voice)
 *   They speak → you hear   (Meet's tab audio → my headphones; language, voice)
 */
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let tabId: number | undefined;
let state: BridgeState | null = null;

// ─── Direction switches ──────────────────────────────────────────────────────
const outOn = $<HTMLInputElement>('out-on');
const inOn = $<HTMLInputElement>('in-on');
outOn.checked = localStorage.getItem('outOn') !== '0';
inOn.checked = localStorage.getItem('inOn') === '1';
function renderDirections() {
  $('dir-out').classList.toggle('off', !outOn.checked);
  $('dir-in').classList.toggle('off', !inOn.checked);
  $<HTMLButtonElement>('toggle').disabled = !isRunning() && !outOn.checked && !inOn.checked;
}
for (const [box, key] of [
  [outOn, 'outOn'],
  [inOn, 'inOn'],
] as const) {
  box.addEventListener('change', () => {
    localStorage.setItem(key, box.checked ? '1' : '0');
    renderDirections();
  });
}

// ─── Languages: a few shortcuts plus a free code field, for each direction ───
const target = $<HTMLInputElement>('target');
const myLang = $<HTMLInputElement>('my-lang');
target.value = localStorage.getItem('target') ?? DEFAULT_TARGET_LANGUAGE;
myLang.value = localStorage.getItem('myLang') ?? DEFAULT_MY_LANGUAGE;
const langSegs = [...document.querySelectorAll<HTMLElement>('.seg[data-for]')];
function renderLang() {
  for (const seg of langSegs) {
    const code = $<HTMLInputElement>(seg.dataset.for!).value.trim().toLowerCase();
    for (const b of seg.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.code === code));
  }
  renderEngineNote();
}
for (const seg of langSegs) {
  const input = $<HTMLInputElement>(seg.dataset.for!);
  const key = input === target ? 'target' : 'myLang';
  for (const b of seg.querySelectorAll('button')) {
    b.addEventListener('click', () => {
      input.value = b.dataset.code!;
      localStorage.setItem(key, input.value);
      renderLang();
    });
  }
  input.addEventListener('input', () => {
    localStorage.setItem(key, input.value.trim());
    renderLang();
  });
}
const code = (input: HTMLInputElement, fallback: string) => input.value.trim().toLowerCase() || fallback;

// ─── Outgoing voice: engine + voice ──────────────────────────────────────────
// Each engine remembers its own voice (localStorage "voice-<engine>").
const voice = $<HTMLSelectElement>('voice');
const engineSeg = $('engine-seg');
const isEngine = (x: unknown): x is VoiceEngine => ENGINES.some((e) => e.id === x);
let engine: VoiceEngine = isEngine(localStorage.getItem('engine')) ? (localStorage.getItem('engine') as VoiceEngine) : DEFAULT_ENGINE;

const savedVoice = (e: VoiceEngine, key = `voice-${e}`) => {
  // Older versions stored the Gemini voice as "preset" ('' meant "my own voice").
  const v = localStorage.getItem(key) ?? (key === 'voice-gemini' ? localStorage.getItem('preset') : null);
  return VOICES[e].some((x) => x.id === v) ? v! : defaultVoice(e);
};

const engineButtons = ENGINES.map((e) => {
  const b = document.createElement('button');
  b.textContent = e.label;
  b.addEventListener('click', () => {
    engine = e.id;
    localStorage.setItem('engine', engine);
    renderVoices();
  });
  engineSeg.append(b);
  return b;
});

function renderVoices(selected = savedVoice(engine)) {
  ENGINES.forEach((e, i) => engineButtons[i]!.setAttribute('aria-pressed', String(e.id === engine)));
  voice.replaceChildren(...VOICES[engine].map((v) => new Option(v.label, v.id)));
  voice.value = VOICES[engine].some((v) => v.id === selected) ? selected : defaultVoice(engine);
  renderEngineNote();
}

function renderEngineNote() {
  const note = $('engine-note');
  const c = target.value.trim().toLowerCase().split('-')[0];
  const warning =
    engine === 'elevenlabs' && c === 'mr'
      ? "ElevenLabs Flash can't speak Marathi. Try Sarvam"
      : engine === 'sarvam' && c && !['en', 'hi', 'mr', 'bn', 'gu', 'kn', 'pa', 'ta', 'te', 'ml', 'od'].includes(c)
        ? 'Sarvam only speaks Indian languages and Indian English'
        : null;
  note.textContent = warning ?? ENGINES.find((e) => e.id === engine)!.note;
  note.classList.toggle('warn', !!warning);
}

// Mid-call voice changes switch live (Gemini reconnects in ~0.6 s; paid voices
// switch at the next sentence).
voice.addEventListener('change', async () => {
  localStorage.setItem(`voice-${engine}`, voice.value);
  if (isRunning() && state?.outgoing) state = await ask({ type: 'set-voice', voice: voice.value });
  render();
});

// ─── Incoming voice: Gemini presets ──────────────────────────────────────────
const inVoice = $<HTMLSelectElement>('in-voice');
inVoice.replaceChildren(...VOICES.gemini.map((v) => new Option(v.label, v.id)));
inVoice.value = savedVoice('gemini', 'voice-in');
inVoice.addEventListener('change', async () => {
  localStorage.setItem('voice-in', inVoice.value);
  if (isRunning() && state?.incoming) state = await ask({ type: 'set-voice', voice: inVoice.value, dir: 'in' });
  render();
});

// ─── Talking to the Meet tab ─────────────────────────────────────────────────
async function ask(req: PopupRequest): Promise<BridgeState | null> {
  if (tabId === undefined) return null;
  try {
    return await browser.tabs.sendMessage(tabId, req);
  } catch {
    return null; // no content script here: not a Meet tab, or tab not reloaded
  }
}

function isRunning() {
  return state?.status === 'starting' || state?.status === 'translating' || state?.status === 'reconnecting';
}

const STATUS_TEXT: Record<BridgeState['status'], string> = {
  idle: 'Off',
  starting: 'Connecting',
  translating: 'Live',
  reconnecting: 'Reconnecting',
  error: 'Stopped',
};

function render() {
  $('no-meet').hidden = !!state;
  $('main').hidden = !state;
  if (!state) return;
  const running = isRunning();
  const inc = state.incoming;

  $('air').dataset.state = state.status;
  const pair = [state.outgoing && state.target ? `→ ${state.target}` : '', inc ? `← ${inc.target}` : ''].filter(Boolean).join(' ');
  const reconnects = state.reconnects + (inc?.reconnects ?? 0);
  $('status').textContent =
    STATUS_TEXT[state.status] + (running && pair ? ` · ${pair}` : '') + (reconnects ? ` · ${reconnects}× reconnected` : '');

  // While running, the settings that need a restart are locked.
  for (const el of [outOn, inOn, target, myLang, ...engineButtons, ...document.querySelectorAll<HTMLButtonElement>('.seg[data-for] button')]) {
    el.disabled = running;
  }
  $('main').classList.toggle('running', running);
  $('out-lang').textContent = state.target ?? '';
  $('in-lang').textContent = inc?.target ?? '';
  // Only the voice stays changeable mid-call; hide a direction that's off.
  $('dir-out').hidden = running && !state.outgoing;
  $('dir-in').hidden = running && !inc;
  voice.disabled = running && !state.outgoing;
  inVoice.disabled = running && !inc;
  renderDirections();

  $('error').hidden = !state.error;
  $('error-text').textContent = state.error ?? '';
  $('perm').hidden = state.errorCode !== 'mic-permission';
  $('notice').hidden = !running || !state.notice;
  $('notice').textContent = state.notice ?? '';

  const toggle = $('toggle');
  toggle.textContent = running ? 'Stop translating' : 'Start translating';
  toggle.classList.toggle('stop', running);

  // Live cards: the last bit said in each direction and its translation.
  renderLive('live-out', state.outgoing && (running || !!state.lastCaption.said), state.lastCaption, state.target, 'Listening…');
  renderLive('live-in', !!inc && (running || !!inc.lastCaption.said), inc?.lastCaption, inc?.target ?? null, 'Waiting for the others…');

  // Delay: speech start → translation starts playing; speech end → translation ends.
  const out = state.outgoing ? state.timings : null;
  const inT = inc?.timings ?? null;
  $('numbers').hidden = !out?.start.length && !inT?.start.length;
  for (const [id, t] of [
    ['out', out],
    ['in', inT],
  ] as const) {
    const show = !!t;
    $(`row-${id}`).hidden = $(`${id}-start`).hidden = $(`${id}-tail`).hidden = !show;
    $(`${id}-start`).textContent = t?.start.length ? seconds(median(t.start)) : '–';
    $(`${id}-tail`).textContent = t?.tail.length ? seconds(median(t.tail)) : '–';
  }
  const pb = state.outgoing ? state.playback : null;
  $('meta').textContent = [
    out?.start.length || inT?.start.length ? 'median per turn' : '',
    pb ? `stutters ${pb.underruns} · buffer ${pb.leadMs} ms` : '',
    running && state.outgoing && !state.micHooks ? "Meet hasn't opened the mic yet" : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function renderLive(id: string, show: boolean, cap: { heard: string; said: string } | undefined, lang: string | null, waiting: string) {
  const el = $(id);
  el.hidden = !show;
  if (!show || !cap) return;
  const q = (k: string) => el.querySelector<HTMLElement>(`[data-k="${k}"]`)!;
  q('heard').textContent = tail(cap.heard) || waiting;
  q('heard').classList.toggle('wait', !cap.heard);
  q('said').textContent = tail(cap.said) || 'The translation appears here';
  q('said').classList.toggle('wait', !cap.said);
  q('code').textContent = lang ?? '';
}

const tail = (s: string) => (s.length > 160 ? '…' + s.slice(-160).replace(/^\S*\s/, '') : s).trim();
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

$('toggle').addEventListener('click', async () => {
  if (isRunning()) {
    state = await ask({ type: 'stop' });
    return render();
  }
  const them = code(target, DEFAULT_TARGET_LANGUAGE);
  const me = code(myLang, DEFAULT_MY_LANGUAGE);
  localStorage.setItem('target', them);
  localStorage.setItem('myLang', me);
  let incoming;
  if (inOn.checked && tabId !== undefined) {
    // Tab capture must start from a user action on the extension (this click).
    // The id is valid for a few seconds and only for this extension, which
    // hands it to the offscreen page.
    try {
      const streamId = await browser.tabCapture.getMediaStreamId({ targetTabId: tabId });
      incoming = { streamId, target: me, voice: inVoice.value };
    } catch (e) {
      $('error').hidden = false;
      $('error-text').textContent = `Could not capture this tab's audio: ${(e as Error).message ?? e}`;
      return;
    }
  }
  state = await ask({ type: 'start', outgoing: outOn.checked, target: them, engine, voice: voice.value, incoming });
  render();
});

$('perm').addEventListener('click', () => {
  void browser.tabs.create({ url: browser.runtime.getURL('/mic-permission.html') });
});

// ─── Conversation log ────────────────────────────────────────────────────────
// Stored by the Meet tab in chrome.storage.local, so it outlives the tab.
async function readLog(): Promise<LogEntry[]> {
  return ((await browser.storage.local.get(LOG_KEY))[LOG_KEY] as LogEntry[] | undefined) ?? [];
}
async function renderLogCount() {
  const n = (await readLog()).filter((e) => e.kind === 'turn').length;
  $('log-count').textContent = String(n);
  $<HTMLButtonElement>('log-download').disabled = !n;
}
$('log-download').addEventListener('click', async () => {
  const text = formatLog(await readLog());
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  a.download = `meettranslate-log-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.txt`;
  a.click();
});
$('log-clear').addEventListener('click', async () => {
  if (!confirm('Delete the whole conversation log?')) return;
  await browser.storage.local.remove(LOG_KEY);
  await renderLogCount();
});

// ─── Boot ────────────────────────────────────────────────────────────────────
renderDirections();
renderLang();
renderVoices();
void renderLogCount();

const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
tabId = tab?.id;
state = await ask({ type: 'status' });
// Reopening the popup mid-call: show what's actually in use.
if (isRunning() && state) {
  outOn.checked = state.outgoing;
  inOn.checked = !!state.incoming;
  engine = state.engine;
  if (state.target) target.value = state.target;
  if (state.incoming) {
    myLang.value = state.incoming.target;
    inVoice.value = state.incoming.voice;
  }
  renderLang();
  renderVoices(state.voice);
}
render();
// Poll while open so delays and captions update live.
setInterval(async () => {
  state = await ask({ type: 'status' });
  render();
  await renderLogCount();
}, 500);
