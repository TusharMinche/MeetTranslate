import { DEFAULT_TARGET_LANGUAGE, DEFAULT_VOICE, VOICE_CHOICES } from '@/lib/config';
import { formatLog } from '@/lib/log-format';
import { LOG_KEY, type BridgeState, type LogEntry, type PopupRequest } from '@/lib/protocol';

/**
 * Bare-bones control panel for step 1. It talks straight to the bridge
 * content script in the active tab; the real side panel comes in step 3.
 */
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const target = $<HTMLInputElement>('target');
target.value = localStorage.getItem('target') ?? DEFAULT_TARGET_LANGUAGE;

// Voice: a switch between my own voice (the model copies it, id '') and a
// professional preset picked below. Changing either during a call switches
// the voice live.
const voice = $<HTMLSelectElement>('voice');
for (const v of VOICE_CHOICES) voice.add(new Option(v.label, v.id));
const myVoice = $<HTMLInputElement>('my-voice');
const savedPreset = localStorage.getItem('preset') ?? localStorage.getItem('voice');
voice.value = savedPreset || DEFAULT_VOICE;
myVoice.checked = localStorage.getItem('myVoice') === '1';
const chosenVoice = () => (myVoice.checked ? '' : voice.value);

function renderVoiceHelp() {
  voice.disabled = myVoice.checked;
  $('voice-help').textContent = myVoice.checked
    ? 'They hear your own voice and tone. The delay varies more.'
    : 'They hear a steady professional voice.';
}

async function onVoiceChange() {
  localStorage.setItem('myVoice', myVoice.checked ? '1' : '0');
  localStorage.setItem('preset', voice.value);
  renderVoiceHelp();
  if (isRunning()) state = await ask({ type: 'set-voice', voice: chosenVoice() });
  render();
}
myVoice.addEventListener('change', onVoiceChange);
voice.addEventListener('change', onVoiceChange);
renderVoiceHelp();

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

function isRunning() {
  return state?.status === 'starting' || state?.status === 'translating' || state?.status === 'reconnecting';
}

function render() {
  $('no-meet').hidden = !!state;
  $('main').hidden = !state;
  if (!state) return;
  const running = isRunning();
  $('status').textContent =
    state.status +
    (running && state.target ? ` → ${state.target}` : '') +
    (running ? ` · ${state.voice ? state.voice : 'your voice'}` : '') +
    (state.reconnects ? ` · reconnected ${state.reconnects}×` : '');
  $('hooks').textContent = state.micHooks
    ? `Meet's mic is routed through the extension (${state.micHooks} stream${state.micHooks > 1 ? 's' : ''}).`
    : "Meet hasn't opened the mic yet. Reload the Meet tab if it already has.";
  const { start, tail } = state.timings;
  $('lag').textContent = start.length
    ? `Start lag: median ${median(start)} ms (last ${start.at(-1)}, n=${start.length})` +
      (tail.length ? ` · after you stop: median ${median(tail)} ms` : '')
    : '';
  const pb = state.playback;
  $('playback').textContent = pb
    ? `Playback buffer ${pb.leadMs} ms · stutters ${pb.underruns} (${pb.underrunMs} ms) · delivery ${pb.deliveryMs} ms`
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
  const code = target.value.trim() || DEFAULT_TARGET_LANGUAGE;
  localStorage.setItem('target', code);
  state = await ask(isRunning() ? { type: 'stop' } : { type: 'start', target: code, voice: chosenVoice() });
  render();
});

$('perm').addEventListener('click', () => {
  void browser.tabs.create({ url: browser.runtime.getURL('/mic-permission.html') });
});

// Conversation log: stored by the Meet tab in chrome.storage.local, so it is
// still here after the tab closes.
async function readLog(): Promise<LogEntry[]> {
  return ((await browser.storage.local.get(LOG_KEY))[LOG_KEY] as LogEntry[] | undefined) ?? [];
}
async function renderLogCount() {
  $('log-count').textContent = String((await readLog()).filter((e) => e.kind === 'turn').length);
}
$('log-download').addEventListener('click', async () => {
  const text = formatLog(await readLog());
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const d = new Date();
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  a.download = `meettranslate-log-${stamp}.txt`;
  a.click();
});
$('log-clear').addEventListener('click', async () => {
  if (!confirm('Delete the whole conversation log?')) return;
  await browser.storage.local.remove(LOG_KEY);
  await renderLogCount();
});
void renderLogCount();

const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
tabId = tab?.id;
state = await ask({ type: 'status' });
// Reopening the popup mid-call: show the voice that's actually in use.
if (isRunning() && state) {
  myVoice.checked = state.voice === '';
  if (state.voice) voice.value = state.voice;
  renderVoiceHelp();
}
render();
// Poll while open so lag and captions update live.
setInterval(async () => {
  state = await ask({ type: 'status' });
  render();
  await renderLogCount();
}, 500);
