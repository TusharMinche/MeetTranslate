import {
  DEFAULT_ENGINE,
  DEFAULT_MY_LANGUAGE,
  DEFAULT_TARGET_LANGUAGE,
  ENGINES,
  VOICES,
  defaultVoice,
  type VoiceEngine,
} from '@/lib/config';
import { LANGUAGES, isLanguage } from '@/lib/languages';
import { formatLog } from '@/lib/log-format';
import { LOG_KEY, type AccountReply, type BackgroundRequest, type BridgeState, type LogEntry, type PopupRequest } from '@/lib/protocol';

/**
 * Side panel: stays open beside the call (a popup closes on every click
 * outside it). It follows the active tab and talks straight to that tab's
 * bridge content script; sign-in and minutes go through the background.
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

// ─── Languages: all 78, recently used ones first ─────────────────────────────
// A native <select>: keyboard type-ahead ("ma" → Marathi) and screen readers
// work for free, which a custom dropdown would have to rebuild.
const target = $<HTMLSelectElement>('target');
const myLang = $<HTMLSelectElement>('my-lang');
const recent = (): string[] => {
  try {
    return (JSON.parse(localStorage.getItem('recentLangs') ?? '[]') as string[]).filter(isLanguage).slice(0, 4);
  } catch {
    return [];
  }
};
function fillLanguages(select: HTMLSelectElement, value: string) {
  const option = (code: string) => new Option(LANGUAGES.find((l) => l.code === code)!.name, code);
  const groups: HTMLOptGroupElement[] = [];
  const r = recent();
  if (r.length) {
    const g = document.createElement('optgroup');
    g.label = 'Recent';
    g.append(...r.map(option));
    groups.push(g);
  }
  const all = document.createElement('optgroup');
  all.label = 'All languages';
  all.append(...LANGUAGES.map((l) => option(l.code)));
  select.replaceChildren(...groups, all);
  select.value = value;
}
function rememberLanguages(...codes: string[]) {
  const list = [...new Set([...codes, ...recent()])].slice(0, 4);
  localStorage.setItem('recentLangs', JSON.stringify(list));
}
const savedLang = (key: string, fallback: string) => {
  const v = localStorage.getItem(key);
  return isLanguage(v) ? v : fallback;
};
function renderLang(them = savedLang('target', DEFAULT_TARGET_LANGUAGE), me = savedLang('myLang', DEFAULT_MY_LANGUAGE)) {
  fillLanguages(target, them);
  fillLanguages(myLang, me);
  renderEngineNote();
}
for (const [select, key] of [
  [target, 'target'],
  [myLang, 'myLang'],
] as const) {
  select.addEventListener('change', () => {
    localStorage.setItem(key, select.value);
    renderEngineNote();
  });
}

// ─── Outgoing voice: engine + voice ──────────────────────────────────────────
// Each engine remembers its own voice (localStorage "voice-<engine>").
const voice = $<HTMLSelectElement>('voice');
const engineSeg = $('engine-seg');
// Paid voices are a dev-only comparison: offered only when this build has their keys.
const engines = ENGINES.filter(
  (e) =>
    e.id === 'gemini' ||
    (e.id === 'elevenlabs' && !!import.meta.env.WXT_ELEVENLABS_API_KEY) ||
    (e.id === 'sarvam' && !!import.meta.env.WXT_SARVAM_API_KEY),
);
engineSeg.hidden = engines.length < 2;
const isEngine = (x: unknown): x is VoiceEngine => engines.some((e) => e.id === x);
let engine: VoiceEngine = isEngine(localStorage.getItem('engine')) ? (localStorage.getItem('engine') as VoiceEngine) : DEFAULT_ENGINE;

const savedVoice = (e: VoiceEngine, key = `voice-${e}`) => {
  // Older versions stored the Gemini voice as "preset" ('' meant "my own voice").
  const v = localStorage.getItem(key) ?? (key === 'voice-gemini' ? localStorage.getItem('preset') : null);
  return VOICES[e].some((x) => x.id === v) ? v! : defaultVoice(e);
};

const engineButtons = engines.map((e) => {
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
  engines.forEach((e, i) => engineButtons[i]!.setAttribute('aria-pressed', String(e.id === engine)));
  voice.replaceChildren(...VOICES[engine].map((v) => new Option(v.label, v.id)));
  voice.value = VOICES[engine].some((v) => v.id === selected) ? selected : defaultVoice(engine);
  renderEngineNote();
}

function renderEngineNote() {
  const note = $('engine-note');
  const c = target.value.split('-')[0];
  const warning =
    engine === 'elevenlabs' && c === 'mr'
      ? "ElevenLabs Flash can't speak Marathi. Try Sarvam"
      : engine === 'sarvam' && c && !['en', 'hi', 'mr', 'bn', 'gu', 'kn', 'pa', 'ta', 'te', 'ml', 'od'].includes(c)
        ? 'Sarvam only speaks Indian languages and Indian English'
        : null;
  note.textContent = warning ?? (engines.length > 1 ? ENGINES.find((e) => e.id === engine)!.note : '');
  note.hidden = !note.textContent;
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
  const signedOut = !account?.ok && account?.code === 'signed-out' && !isRunning();
  $('signin').hidden = !signedOut;
  $('no-meet').hidden = signedOut || !!state;
  $('main').hidden = signedOut || !state;
  renderAccount();
  if (!state || signedOut) return;
  const running = isRunning();
  const inc = state.incoming;

  $('air').dataset.state = state.status;
  const pair = [state.outgoing && state.target ? `→ ${state.target}` : '', inc ? `← ${inc.target}` : ''].filter(Boolean).join(' ');
  const reconnects = state.reconnects + (inc?.reconnects ?? 0);
  $('status').textContent =
    STATUS_TEXT[state.status] + (running && pair ? ` · ${pair}` : '') + (reconnects ? ` · ${reconnects}× reconnected` : '');

  // While running, the settings that need a restart are locked.
  for (const el of [outOn, inOn, target, myLang, ...engineButtons]) {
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
  $('error-sign-in').hidden = state.errorCode !== 'signed-out';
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
  const them = target.value;
  const me = myLang.value;
  localStorage.setItem('target', them);
  localStorage.setItem('myLang', me);
  rememberLanguages(...(inOn.checked ? [me] : []), ...(outOn.checked ? [them] : []));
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
      // Chrome only lets us capture a tab the extension was invoked on.
      $('error-text').textContent = `Could not capture this tab's audio (${(e as Error).message ?? e}). Click the MeetTranslate icon in the toolbar while on the Meet tab, then press Start again.`;
      return;
    }
  }
  state = await ask({ type: 'start', outgoing: outOn.checked, target: them, engine, voice: voice.value, incoming });
  render();
  renderLang(them, me); // move them into "Recent"
});

// ─── Account: Google sign-in and today's minutes (via the background) ────────
let account: AccountReply | null = null;
const bg = (m: BackgroundRequest) => browser.runtime.sendMessage(m) as Promise<AccountReply>;
async function refreshAccount(interactive = false) {
  account = await bg({ type: 'account', interactive }).catch(() => null);
  render();
}
function renderAccount() {
  const a = account?.ok ? account : null;
  // e.g. the backend is down: say so here rather than failing at Start.
  const problem = account && !account.ok && account.code !== 'signed-out' ? account.error : '';
  $('account').hidden = !a && !problem;
  $('sign-out').hidden = !a;
  $('email').textContent = a?.email ?? problem;
  if (!a) return void ($('minutes').textContent = '');
  $('minutes').textContent = `${a.usedMinutes} / ${a.limitMinutes} min today`;
  $('minutes').classList.toggle('low', a.limitMinutes - a.usedMinutes < 10);
}
for (const id of ['sign-in', 'error-sign-in']) {
  $(id).addEventListener('click', async () => {
    await refreshAccount(true);
    $('signin-error').textContent = account && !account.ok && account.code !== 'signed-out' ? account.error : '';
  });
}
$('sign-out').addEventListener('click', async () => {
  if (isRunning()) state = await ask({ type: 'stop' });
  await bg({ type: 'sign-out' });
  await refreshAccount();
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

/** The panel stays open across tabs, so follow whichever tab is active. */
async function followActiveTab() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  const changed = tab?.id !== tabId;
  tabId = tab?.id;
  state = await ask({ type: 'status' });
  // Opening the panel mid-call (or switching to the tab that's translating):
  // show what's actually in use.
  if (changed && isRunning() && state) {
    outOn.checked = state.outgoing;
    inOn.checked = !!state.incoming;
    if (isEngine(state.engine)) engine = state.engine;
    renderLang(state.target ?? undefined, state.incoming?.target);
    if (state.incoming) inVoice.value = state.incoming.voice;
    renderVoices(state.voice);
  }
}

await followActiveTab();
render();
void refreshAccount();
// Poll while open so delays and captions update live.
let wasRunning = false;
setInterval(async () => {
  await followActiveTab();
  render();
  await renderLogCount();
  // A call just ended: show the new minute count.
  if (wasRunning && !isRunning()) void refreshAccount();
  wasRunning = isRunning();
}, 500);
setInterval(() => void refreshAccount(), 60_000);
