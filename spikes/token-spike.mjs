// Step 3 spike: how do Gemini ephemeral tokens behave with the translate model?
//   node spikes/token-spike.mjs            (reads the key from extension/.env.local)
// Cases:
//   A  token locks target=fr, client asks for de    → which language wins?
//   B  token sets no translationConfig, client asks de → can the client choose?
//   C  resume a session with a DIFFERENT token       → is the handle tied to its token?
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const require = createRequire(`${root}extension/package.json`);
const { GoogleGenAI, Modality } = require('@google/genai');

const env = readFileSync(`${root}extension/.env.local`, 'utf8');
const apiKey = env.match(/^WXT_GEMINI_API_KEY=(.+)$/m)?.[1]?.trim();
if (!apiKey) throw new Error('no WXT_GEMINI_API_KEY');
const MODEL = 'gemini-4-live-translate';
const pcm = readFileSync(`${root}extension/.output/e2e/en16.wav`).subarray(44);
const server = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1beta' } });

const base = (target) => ({
  responseModalities: [Modality.AUDIO],
  inputAudioTranscription: {},
  outputAudioTranscription: {},
  ...(target && { translationConfig: { targetLanguageCode: target, echoTargetLanguage: false } }),
  speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'achird' } } },
  contextWindowCompression: { slidingWindow: {} },
  sessionResumption: {},
});

async function mint(target) {
  const t = await server.authTokens.create({
    config: {
      uses: 1,
      newSessionExpireTime: new Date(Date.now() + 60_000).toISOString(),
      expireTime: new Date(Date.now() + 10 * 60_000).toISOString(),
      liveConnectConstraints: { model: MODEL, config: base(target) },
      lockAdditionalFields: [],
    },
  });
  return t.name;
}

async function run(label, token, clientTarget, { seconds = 4, handle } = {}) {
  const ai = new GoogleGenAI({ apiKey: token, httpOptions: { apiVersion: 'v1beta' } });
  let said = '', heard = '', newHandle, closed = '';
  let session;
  try {
    session = await ai.live.connect({
      model: MODEL,
      config: { ...base(clientTarget), sessionResumption: { handle } },
      callbacks: {
        onmessage: (m) => {
          said += m.serverContent?.outputTranscription?.text ?? '';
          heard += m.serverContent?.inputTranscription?.text ?? '';
          if (m.sessionResumptionUpdate?.newHandle) newHandle = m.sessionResumptionUpdate.newHandle;
        },
        onclose: (e) => (closed = `${e.code} ${e.reason?.slice(0, 160) ?? ''}`),
      },
    });
  } catch (e) {
    console.log(label, 'CONNECT FAILED', e.message);
    return {};
  }
  const n = Math.min(pcm.length, seconds * 32000);
  for (let i = 0; i < n; i += 3200) {
    session.sendRealtimeInput({ audio: { data: pcm.subarray(i, i + 3200).toString('base64'), mimeType: 'audio/pcm;rate=16000' } });
    await new Promise((r) => setTimeout(r, 100));
  }
  const silence = Buffer.alloc(3200).toString('base64');
  for (let i = 0; i < 40; i++) {
    session.sendRealtimeInput({ audio: { data: silence, mimeType: 'audio/pcm;rate=16000' } });
    await new Promise((r) => setTimeout(r, 100));
  }
  session.close();
  console.log(label, JSON.stringify({ heard: heard.trim().slice(0, 80), said: said.trim().slice(0, 120), gotHandle: !!newHandle, closed }));
  return { newHandle };
}

const which = process.argv[2] ?? 'ABC';
if (which.includes('A')) await run('A token=fr client=de:', await mint('fr'), 'de');
if (which.includes('B')) await run('B token=none client=de:', await mint(null), 'de');
if (which.includes('C')) {
  const t1 = await mint('fr');
  const { newHandle } = await run('C1 first session (fr):', t1, 'fr');
  if (newHandle) {
    await run('C2 resume, SAME token:', t1, 'fr', { handle: newHandle });
    await run('C3 resume, NEW token:', await mint('fr'), 'fr', { handle: newHandle });
  }
  await run('C4 same token, NEW session (uses=1):', t1, 'fr');
}
process.exit(0);
