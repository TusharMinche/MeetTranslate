/**
 * Automated end-to-end check of step 1 (macOS), without a second person:
 *
 *  1. Launches Chrome for Testing with the built extension (branded Chrome no
 *     longer allows --load-extension).
 *  2. Opens a Meet link; Meet's pre-join page requests the mic, and so does
 *     this script, so we can listen to exactly what Meet would send.
 *  3. Replaces the offscreen document's mic with a looped `say` recording
 *     (Chrome's --use-file-for-fake-audio-capture gave silence here).
 *  4. Starts translation, then reports lag, captions and whether the stream
 *     Meet receives is audible before (passthrough) and after (translation).
 *
 * Step 2 (incoming): INCOMING=<my language> also translates "the others": the offscreen page's
 * tab capture gets the same recording (chrome.tabCapture needs a click on the extension, which a
 * test can't do, so the capture itself is faked). OUTGOING=0 tests incoming only.
 *
 * Step 3: Gemini tokens come from the backend. Run it (cd backend && pnpm dev) and build the
 * extension against it with the backend's dev sign-in, since a test can't sign in to Google
 * (the deployed backend refuses dev sign-in):
 *   WXT_BACKEND_URL=http://localhost:3000 WXT_DEV_AUTH_SECRET=<backend DEV_AUTH_SECRET> pnpm build
 *
 * Usage: pnpm build && CHROME_PATH="/path/to/Google Chrome for Testing" pnpm e2e [target] [voice|-] [chunkMs]
 *   voice "-" (default) = the engine's default voice; ENGINE=elevenlabs|sarvam picks a paid voice. Writes, to .output/e2e/:
 *   model-<tag>.wav (what the model returned) and meet-<tag>.webm (what Meet would send).
 * Get Chrome for Testing: npx @puppeteer/browsers install chrome@stable
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const target = process.argv[2] ?? 'hi';
// ENGINE=elevenlabs|sarvam reads Gemini's text with a paid voice instead.
const engine = process.env.ENGINE || 'gemini';
const DEFAULT_VOICES = { gemini: 'achird', elevenlabs: 'pNInz6obpgDQGcFmaJgB', sarvam: 'shubh' };
const voice = !process.argv[3] || process.argv[3] === '-' ? DEFAULT_VOICES[engine] : process.argv[3];
const chunkMs = Number(process.argv[4] ?? 100);
const RUN_S = Number(process.env.RUN_S ?? 70);
const instruction = process.env.INSTRUCTION ?? '';
const incomingLang = process.env.INCOMING ?? '';
const outgoing = process.env.OUTGOING !== '0';
const tag = `${outgoing ? '' : 'noout-'}${incomingLang ? `in_${incomingLang}-` : ''}${target}-${engine === 'gemini' ? '' : `${engine}-`}${voice}-${chunkMs}ms${instruction ? '-instr' : ''}${process.env.SPEECH === 'short' ? '-short' : ''}`;
const chromePath = process.env.CHROME_PATH;
if (!chromePath) throw new Error('Set CHROME_PATH to a Chrome for Testing binary.');
const root = fileURLToPath(new URL('..', import.meta.url));
const extPath = `${root}.output/chrome-mv3`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Test speech: 1 s silence, ~9 s of English, 6 s silence, looped. The long pause lets the
// translation finish, so each loop is a separate utterance with its own start lag and tail.
mkdirSync(`${root}.output/e2e`, { recursive: true });
const raw = `${root}.output/e2e/say.wav`;
// SPEECH=short uses one short conversational sentence (~2.5 s) instead.
const speech = process.env.SPEECH === 'short'
  ? 'Can you share your screen for a minute?'
  : "Hello everyone, thank you for joining the call. Before Friday's release, I want to show you the new payment flow. It is much faster than the old one.";
execFileSync('say', ['-v', 'Samantha', '--file-format=WAVE', '--data-format=LEI16@48000', '-o', raw,
  `[[slnc 1000]] ${speech} [[slnc 6000]]`]);
// SPEECH_WAV=path feeds any WAV instead (e.g. a model-*.wav from an earlier en → mr run,
// to test Marathi speech).
const wavB64 = readFileSync(process.env.SPEECH_WAV ?? raw).toString('base64');

const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: false,
  pipe: true,
  enableExtensions: [extPath],
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    // Render audio on a timer instead of the speakers: the test never needs to be heard, and
    // a busy or stuck macOS output device otherwise freezes every AudioContext.
    '--disable-audio-output',
  ],
});
try {
  const sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'));
  const page = await browser.newPage();
  page.on('console', (m) => m.text().includes('MeetTranslate') && console.log('[meet]', m.text()));
  // Serve a stub page at a meet.google.com URL: the extension's content scripts run on it, but
  // nothing navigates away mid-test (Meet's real page for a fake code eventually redirects).
  // Set REAL_MEET=1 to use Meet's real pre-join page instead.
  if (!process.env.REAL_MEET) {
    await page.setRequestInterception(true);
    page.on('request', (r) => (r.url() === 'https://meet.google.com/e2e-stub'
      ? r.respond({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stub</title><p>e2e stub' })
      : r.continue()));
  }
  await page.goto(process.env.REAL_MEET ? 'https://meet.google.com/xyz-abcd-efg' : 'https://meet.google.com/e2e-stub', { waitUntil: 'domcontentloaded' });

  // Listen to what Meet would get: the patched getUserMedia stream.
  await page.evaluate(async () => {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    const ac = new AudioContext();
    const an = ac.createAnalyser();
    an.fftSize = 2048;
    ac.createMediaStreamSource(s).connect(an);
    const buf = new Float32Array(an.fftSize);
    window.__levels = [];
    // Record exactly what Meet would send, to listen to afterwards.
    window.__rec = new MediaRecorder(s, { mimeType: 'audio/webm;codecs=opus' });
    window.__recChunks = [];
    window.__rec.ondataavailable = (e) => window.__recChunks.push(e.data);
    setInterval(() => {
      an.getFloatTimeDomainData(buf);
      let x = 0;
      for (const v of buf) x += v * v;
      window.__levels.push(Math.sqrt(x / buf.length));
    }, 100);
  });
  await sleep(3000);
  const tabId = await (await sw.worker()).evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id);

  // Chrome stops the idle service worker, so drive from an extension page.
  const ctrl = await browser.newPage();
  await ctrl.goto(new URL('/mic-permission.html', sw.url()).href);
  await page.bringToFront();
  const send = (msg) => ctrl.evaluate((id, m) => chrome.tabs.sendMessage(id, m), tabId, msg);

  await ctrl.evaluate(() => chrome.runtime.sendMessage({ type: 'ensure-offscreen' }));
  const off = await (await browser.waitForTarget((t) => t.url().endsWith('/offscreen.html'))).asPage();
  off.on('console', (m) => console.log('[offscreen]', m.text()));
  await off.evaluate((b64) => {
    navigator.mediaDevices.getUserMedia = async () => {
      const ac = new AudioContext();
      const buf = await ac.decodeAudioData(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer);
      const src = ac.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const dest = ac.createMediaStreamDestination();
      src.connect(dest);
      src.start();
      return dest.stream;
    };
  }, wavB64);

  const loud = (xs) => xs.filter((x) => x > 0.01).length;
  const before = await page.evaluate(() => window.__levels.splice(0));
  await page.evaluate(() => window.__rec.start(1000));
  console.log(`start (${tag}) →`, (await send({
    type: 'start', outgoing, target, engine, voice, chunkMs, instruction,
    ...(incomingLang && { incoming: { streamId: 'e2e-fake', target: incomingLang, voice: process.env.IN_VOICE ?? 'achird' } }),
  })).status);
  // DROP_AT=<s> kills the Gemini connection at that point to test reconnecting.
  const dropAt = Number(process.env.DROP_AT ?? 0);
  for (let i = 1; i <= RUN_S / 10; i++) {
    await sleep(10_000);
    // SWITCH_VOICE_AT=<s> SWITCH_TO=<voice id> switches voice mid-call, like the side panel.
    if (Number(process.env.SWITCH_VOICE_AT) === i * 10) {
      const to = process.env.SWITCH_TO ?? 'kore';
      console.log(`t+${i * 10}s: switching voice to ${to}`);
      await send({ type: 'set-voice', voice: to });
    }
    if (dropAt && i * 10 === dropAt) {
      console.log(`t+${dropAt}s: dropping the Gemini connection(s)`);
      await off.evaluate(() => { __mtDebug.dropSession(); __mtDebug.dropIncoming(); });
    }
    const s = await send({ type: 'status' });
    console.log(`t+${i * 10}s`, s.status,
      outgoing ? `out start ${JSON.stringify(s.timings.start)} tail ${JSON.stringify(s.timings.tail)}` : '',
      s.incoming ? `in(${s.incoming.status}) start ${JSON.stringify(s.incoming.timings.start)} tail ${JSON.stringify(s.incoming.timings.tail)}` : '',
      s.error ?? '', s.notice ?? '');
  }
  const s = await send({ type: 'status' });
  const after = await page.evaluate(() => window.__levels.splice(0));

  // Model pacing: within a burst of output, does audio arrive faster than it plays?
  const { arrivals, pcm, inPcm } = await off.evaluate(() => ({ arrivals: __mtDebug.out.arrivals, pcm: __mtDebug.out.pcm, inPcm: __mtDebug.in.pcm }));
  let bursts = 0, behindEvents = 0, worstBehind = 0;
  for (let i = 0, burstT = 0, audio = 0; i < arrivals.length; i++) {
    const a = arrivals[i];
    if (i === 0 || a.t - arrivals[i - 1].t > 1500) { bursts++; burstT = a.t; audio = 0; }
    // Ahead of real time if this chunk arrived before the audio so far finished playing.
    const behind = a.t - (burstT + audio);
    if (behind > 0 && audio > 0) { behindEvents++; worstBehind = Math.max(worstBehind, behind); }
    audio += a.ms;
  }
  const chunkMsList = arrivals.map((a) => a.ms).sort((x, y) => x - y);
  const wav = (chunks) => {
    const pcmBuf = Buffer.concat(chunks.map((b) => Buffer.from(b, 'base64')));
    const hdr = Buffer.alloc(44);
    hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcmBuf.length, 4); hdr.write('WAVE', 8); hdr.write('fmt ', 12);
    hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(24000, 24);
    hdr.writeUInt32LE(48000, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(pcmBuf.length, 40);
    return Buffer.concat([hdr, pcmBuf]);
  };
  if (pcm.length) writeFileSync(`${root}.output/e2e/model-${tag}.wav`, wav(pcm));
  // What I'd hear: the others translated into my language.
  if (inPcm.length) writeFileSync(`${root}.output/e2e/incoming-${tag}.wav`, wav(inPcm));
  const webm = await page.evaluate(async () => {
    window.__rec.stop();
    await new Promise((r) => setTimeout(r, 500));
    const b = new Uint8Array(await new Blob(window.__recChunks).arrayBuffer());
    let bin = '';
    for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(bin);
  });
  writeFileSync(`${root}.output/e2e/meet-${tag}.webm`, Buffer.from(webm, 'base64'));
  const med = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
  console.log(JSON.stringify({
    tag,
    passthroughLoudSamples: `${loud(before)}/${before.length} (fake mic beeps)`,
    translatedLoudSamples: `${loud(after)}/${after.length}`,
    startLagMs: { median: med(s.timings.start), all: s.timings.start },
    tailMs: { median: med(s.timings.tail), all: s.timings.tail },
    playback: s.playback,
    modelPacing: { chunks: arrivals.length, bursts, chunkMsMedian: chunkMsList[chunkMsList.length >> 1], chunksArrivingAfterPlaybackWouldEnd: behindEvents, worstLateMs: Math.round(worstBehind) },
    heard: s.lastCaption.heard.slice(-160),
    said: s.lastCaption.said.slice(-160),
    incoming: s.incoming && {
      startLagMs: { median: med(s.incoming.timings.start), all: s.incoming.timings.start },
      tailMs: { median: med(s.incoming.timings.tail), all: s.incoming.timings.tail },
      heard: s.incoming.lastCaption.heard.slice(-160),
      said: s.incoming.lastCaption.said.slice(-160),
      reconnects: s.incoming.reconnects,
    },
    error: s.error,
  }, null, 1));
  if (process.env.PANEL_SHOT) {
    // Screenshot the side panel UI (shown as if on a Meet tab).
    const pop = await browser.newPage();
    await pop.setViewport({ width: 360, height: 720 });
    // Answer as an idle Meet tab would, so the panel shows its settings.
    await pop.evaluateOnNewDocument(() => {
      const idle = { status: 'idle', outgoing: true, incoming: null, target: null, micHooks: 1, reconnects: 0, engine: 'gemini', voice: 'achird',
        timings: { start: [], tail: [] }, playback: null, error: null, notice: null, errorCode: null, lastCaption: { heard: '', said: '' } };
      chrome.tabs.sendMessage = async () => idle;
      localStorage.setItem('inOn', '1');
    });
    await pop.goto(new URL('/sidepanel.html', sw.url()).href);
    await sleep(1500);
    await pop.screenshot({ path: `${root}.output/e2e/sidepanel.png` });
  }
  await send({ type: 'stop' });
  await sleep(1500); // the last turn is flushed to the log on stop
  const { formatLog } = await import('../src/lib/log-format.ts');
  const entries = (await ctrl.evaluate(() => chrome.storage.local.get('conversationLog'))).conversationLog ?? [];
  writeFileSync(`${root}.output/e2e/log-${tag}.txt`, formatLog(entries));
  console.log(`log: ${entries.length} entries → .output/e2e/log-${tag}.txt`);
  writeFileSync(`${root}.output/e2e/result-${tag}.json`, JSON.stringify({ state: s, arrivals }, null, 1));
} finally {
  // close() can hang on a wedged audio device; don't let it block the run.
  await Promise.race([browser.close(), sleep(5000)]);
  browser.process()?.kill('SIGKILL');
}
