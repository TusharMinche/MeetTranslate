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
 * Usage: pnpm build && CHROME_PATH="/path/to/Google Chrome for Testing" pnpm e2e [target]
 * Get Chrome for Testing: npx @puppeteer/browsers install chrome@stable
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const target = process.argv[2] ?? 'hi';
const chromePath = process.env.CHROME_PATH;
if (!chromePath) throw new Error('Set CHROME_PATH to a Chrome for Testing binary.');
const root = fileURLToPath(new URL('..', import.meta.url));
const extPath = `${root}.output/chrome-mv3`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Test speech: 1 s silence, ~9 s of English, 3.5 s silence (so each loop is an utterance).
mkdirSync(`${root}.output/e2e`, { recursive: true });
const raw = `${root}.output/e2e/say.wav`;
execFileSync('say', ['-v', 'Samantha', '--file-format=WAVE', '--data-format=LEI16@48000', '-o', raw,
  "[[slnc 1000]] Hello everyone, thank you for joining the call. Before Friday's release, I want to show you the new payment flow. It is much faster than the old one. [[slnc 3500]]"]);
const wavB64 = readFileSync(raw).toString('base64');

const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: false,
  pipe: true,
  enableExtensions: [extPath],
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
try {
  const sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'));
  const page = await browser.newPage();
  page.on('console', (m) => m.text().includes('MeetTranslate') && console.log('[meet]', m.text()));
  await page.goto('https://meet.google.com/xyz-abcd-efg', { waitUntil: 'domcontentloaded' });

  // Listen to what Meet would get: the patched getUserMedia stream.
  await page.evaluate(async () => {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    const ac = new AudioContext();
    const an = ac.createAnalyser();
    an.fftSize = 2048;
    ac.createMediaStreamSource(s).connect(an);
    const buf = new Float32Array(an.fftSize);
    window.__levels = [];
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
  console.log('start →', (await send({ type: 'start', target })).status);
  for (let i = 1; i <= 6; i++) {
    await sleep(5000);
    const s = await send({ type: 'status' });
    console.log(`t+${i * 5}s`, s.status, 'lags', JSON.stringify(s.lags), s.error ?? '');
  }
  const s = await send({ type: 'status' });
  const after = await page.evaluate(() => window.__levels.splice(0));
  console.log(JSON.stringify({
    passthroughLoudSamples: `${loud(before)}/${before.length} (fake mic beeps)`,
    translatedLoudSamples: `${loud(after)}/${after.length}`,
    lagsMs: s.lags,
    heard: s.lastCaption.heard.slice(-160),
    said: s.lastCaption.said.slice(-160),
    error: s.error,
  }, null, 1));
  await send({ type: 'stop' });
  writeFileSync(`${root}.output/e2e/result.json`, JSON.stringify(s, null, 1));
} finally {
  await browser.close();
}
