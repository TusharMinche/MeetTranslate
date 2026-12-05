import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
const require = createRequire("/Users/tusharmaheshminche/Coding/Projects/InterviewPrepAI/package.json");
const { GoogleGenAI, Modality } = require("@google/genai");

const target = process.argv[2] || "mr";
const wav = readFileSync("en.wav");
const pcm = wav.subarray(44); // 16 kHz mono s16le
const CHUNK = 3200; // 100 ms
const ai = new GoogleGenAI({ apiKey: process.env.AI_API_KEY, httpOptions: { apiVersion: "v1beta" } });

const out = [];
let t0 = 0, firstAudio = 0, lastAudio = 0, speechEnd = 0, inText = "", outText = "";
const session = await ai.live.connect({
  model: "gemini-4-live-translate",
  config: {
    responseModalities: [Modality.AUDIO],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    translationConfig: { targetLanguageCode: target, echoTargetLanguage: false },
  },
  callbacks: {
    onmessage: (m) => {
      const c = m.serverContent;
      if (c?.inputTranscription?.text) inText += c.inputTranscription.text;
      if (c?.outputTranscription?.text) outText += c.outputTranscription.text;
      for (const p of c?.modelTurn?.parts ?? []) {
        if (p.inlineData?.data) {
          const now = Date.now();
          if (!firstAudio) firstAudio = now;
          lastAudio = now;
          out.push(Buffer.from(p.inlineData.data, "base64"));
        }
      }
    },
    onerror: (e) => console.log("ERROR", e.message),
    onclose: (e) => console.log("closed:", e.code, e.reason?.slice(0, 200)),
  },
});
console.log("connected");
t0 = Date.now();
for (let i = 0; i < pcm.length; i += CHUNK) {
  session.sendRealtimeInput({ audio: { data: pcm.subarray(i, i + CHUNK).toString("base64"), mimeType: "audio/pcm;rate=16000" } });
  await new Promise((r) => setTimeout(r, 100)); // real-time pace, like a mic
}
speechEnd = Date.now();
// trailing silence, like a person who stopped talking
const silence = Buffer.alloc(CHUNK);
for (let i = 0; i < 30; i++) { session.sendRealtimeInput({ audio: { data: silence.toString("base64"), mimeType: "audio/pcm;rate=16000" } }); await new Promise((r) => setTimeout(r, 100)); }
session.close();

const audio = Buffer.concat(out);
const hdr = Buffer.alloc(44);
hdr.write("RIFF", 0); hdr.writeUInt32LE(36 + audio.length, 4); hdr.write("WAVE", 8); hdr.write("fmt ", 12);
hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(24000, 24);
hdr.writeUInt32LE(48000, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34); hdr.write("data", 36); hdr.writeUInt32LE(audio.length, 40);
writeFileSync(`out-${target}.wav`, Buffer.concat([hdr, audio]));
console.log(JSON.stringify({
  target,
  speechSec: +(pcm.length / 32000).toFixed(1),
  firstTranslatedAudioAfterSpeechStartMs: firstAudio ? firstAudio - t0 : null,
  lastAudioAfterSpeechEndMs: lastAudio ? lastAudio - speechEnd : null,
  outputSec: +(audio.length / 48000).toFixed(1),
  heard: inText.trim(),
  said: outText.trim(),
}, null, 1));
process.exit(0);
