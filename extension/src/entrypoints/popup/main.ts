import { DEFAULT_ENGINE, DEFAULT_TARGET_LANGUAGE, ENGINES, VOICES, defaultVoice, type VoiceEngine } from '@/lib/config';
import { formatLog } from '@/lib/log-format';
import { LOG_KEY, type BridgeState, type LogEntry, type PopupRequest } from '@/lib/protocol';

/**
 * Control panel. It talks straight to the bridge content script in the active
 * tab; the real side panel comes in step 3.
 */
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let tabId: number | undefined;
let state: BridgeState | null = null;

// ─── Language ────────────────────────────────────────────────────────────────
const target = $<HTMLInputElement>('target');
const langButtons = [...$('lang-seg').querySelectorAll<HTMLButtonElement>('button')];
target.value = localStorage.getItem('target') ?? DEFAULT_TARGET_LANGUAGE;
function renderLang() {
  const code = target.value.trim().toLowerCase();
  for (const b of langButtons) b.setAttribute('aria-pressed', String(b.dataset.code === code));
  renderEngineNote();
}
for (const b of langButtons) {
  b.addEventListener('click', () => {
    target.value = b.dataset.code!;
    localStorage.setItem('target', target.value);
    renderLang();
  });
}
target.addEventListener('input', () => {
  localStorage.setItem('target', target.value.trim());
  renderLang();
});

// ─── Voice engine and voice ──────────────────────────────────────────────────
// Each engine remembers its own voice (localStorage "voice-<engine>").
const voice = $<HTMLSelectElement>('voice');
const engineSeg = $('engine-seg');
const isEngine = (x: unknown): x is VoiceEngine => ENGINES.some((e) => e.id === x);
let engine: VoiceEngine = isEngine(localStorage.getItem('engine')) ? (localStorage.getItem('engine') as VoiceEngine) : DEFAULT_ENGINE;

const savedVoice = (e: VoiceEngine) => {
  // Older versions stored the Gemini voice as "preset" ('' meant "my own voice").
  const v = localStorage.getItem(`voice-${e}`) ?? (e === 'gemini' ? localStorage.getItem('preset') : null);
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
  const code = target.value.trim().toLowerCase().split('-')[0];
  const warning =
    engine === 'elevenlabs' && code === 'mr'
      ? "ElevenLabs Flash can't speak Marathi. Try Sarvam"
      : engine === 'sarvam' && code && !['en', 'hi', 'mr', 'bn', 'gu', 'kn', 'pa', 'ta', 'te', 'ml', 'od'].includes(code)
        ? 'Sarvam only speaks Indian languages and Indian English'
        : null;
  note.textContent = warning ?? ENGINES.find((e) => e.id === engine)!.note;
  note.classList.toggle('warn', !!warning);
}

voice.addEventListener('change', async () => {
  localStorage.setItem(`voice-${engine}`, voice.value);
  // Mid-call: switch live (Gemini reconnects in ~0.6 s; paid voices switch at the next sentence).
  if (isRunning()) state = await ask({ type: 'set-voice', voice: voice.value });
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

  $('air').dataset.state = state.status;
  $('status').textContent =
    STATUS_TEXT[state.status] + (running && state.target ? ` · ${state.target}` : '') + (state.reconnects ? ` · ${state.reconnects}× reconnected` : '');

  target.disabled = running;
  for (const b of [...langButtons, ...engineButtons]) b.disabled = running;

  $('error').hidden = !state.error;
  $('error-text').textContent = state.error ?? '';
  $('perm').hidden = state.errorCode !== 'mic-permission';
  $('notice').hidden = !running || !state.notice;
  $('notice').textContent = state.notice ?? '';

  const toggle = $('toggle');
  toggle.textContent = running ? 'Stop translating' : 'Start translating';
  toggle.classList.toggle('stop', running);

  // Live card: last bit of what you said and what they hear.
  const { heard, said } = state.lastCaption;
  $('live').hidden = !running && !said;
  $('heard').textContent = tail(heard) || 'Listening…';
  $('heard').classList.toggle('wait', !heard);
  $('said').textContent = tail(said) || 'The translation appears here as you speak';
  $('said').classList.toggle('wait', !said);
  $('live-code').textContent = state.target ?? '';

  // Delay: speech start → translation starts in Meet; speech end → translation ends.
  const { start, tail: ends } = state.timings;
  const pb = state.playback;
  $('numbers').hidden = !start.length && !pb;
  $('lag-start').textContent = start.length ? seconds(median(start)) : '–';
  $('lag-tail').textContent = ends.length ? seconds(median(ends)) : '–';
  $('stutters').textContent = pb ? String(pb.underruns) : '–';
  $('meta').textContent = [
    start.length ? `median of ${start.length} turns` : '',
    pb ? `buffer ${pb.leadMs} ms` : '',
    running && !state.micHooks ? "Meet hasn't opened the mic yet" : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

const tail = (s: string) => (s.length > 160 ? '…' + s.slice(-160).replace(/^\S*\s/, '') : s).trim();
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

$('toggle').addEventListener('click', async () => {
  const code = target.value.trim().toLowerCase() || DEFAULT_TARGET_LANGUAGE;
  localStorage.setItem('target', code);
  state = await ask(isRunning() ? { type: 'stop' } : { type: 'start', target: code, engine, voice: voice.value });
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
renderLang();
renderVoices();
void renderLogCount();

const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
tabId = tab?.id;
state = await ask({ type: 'status' });
// Reopening the popup mid-call: show what's actually in use.
if (isRunning() && state) {
  engine = state.engine;
  if (state.target) target.value = state.target;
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
