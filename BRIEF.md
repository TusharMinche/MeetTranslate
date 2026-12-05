# MeetTranslate: project brief

## What we're building
A Chrome extension (Manifest V3) that live-translates Google Meet calls in both directions, like Talo / Palabra.ai. Example: I speak Marathi, the other person speaks English. They hear me in English, I hear them in Marathi, with about 2 seconds of lag. Only I install the extension; the other person joins a normal Meet and installs nothing.

This is a resume project for a developer with ~1 year of experience. It replaces an unbuilt project on the resume. The owner already has a full-stack project (PrepPilot: Next.js, tRPC, Clerk, Neon, Gemini Live voice interviews). This one should show **browser extension + real-time audio** skills. Optimise for learning and for something the owner can explain deeply in interviews.

## Decisions already made
- **Chrome extension on Google Meet**, not bots joining the call and not our own call app.
  - Meet's official Media API is receive-only.
  - Bots that speak need headless browsers, which is fragile.
- **Any language Google supports:** each user picks the language they want to **hear** and the language the other person should hear. No Marathi-only version. The model auto-detects the source language, so only targets are needed.
- **Laptop only** (desktop Chrome). No mobile.
- **AI:** Google's **`gemini-4-live-translate`** model via the Gemini Live API (`@google/genai`, `v1beta`). The owner uses the **free tier**.

## Verified on 2026-12-05 with the owner's free Gemini key
Spike script: `spikes/translate-spike.mjs`. It streams a WAV at real-time pace in 100 ms chunks and saves the translated output.
- English → Marathi: works. "नमस्कार, कॉलमध्ये सामील झाल्याबद्दल धन्यवाद…"
- Hindi → English: works. "Hello, thank you for joining the call. Before Friday's release, I want to show you the new payment flow."
- **Lag:** translated audio starts **~1.9 s after speech begins**. It streams while the speaker is still talking, ending about 3 s after they stop.
- `echoTargetLanguage: false`: same-language speech produces **silence**, which is what we want.

## API facts (docs: https://ai.google.dev/gemini-api/docs/live-api/live-translate)
- **Config:**
  - `responseModalities: [AUDIO]`;
  - `translationConfig: { targetLanguageCode, echoTargetLanguage: false }`;
  - optional `inputAudioTranscription` / `outputAudioTranscription` for captions;
  - optional `speechConfig` preset voice. The default copies the speaker's own voice.
  - Optional `systemInstruction`, for a glossary or formality only.
- **Audio:** input is raw 16-bit PCM, 16 kHz mono, in 100 ms chunks; output is 16-bit PCM at 24 kHz. Audio input only.
- **Languages:** ~78, BCP-47 codes. The list is on the docs page, including mr, hi, bn, gu, kn, ml, pa, ta, te, ur.
- **Ephemeral tokens are supported:** v1beta, `lockAdditionalFields: []` so the client can set its own target language. Keep the API key on a small backend and never ship it in the extension.
- **Caveats:** it's a preview model. Free-tier limits are unmeasured. Each call uses **two** live sessions at once (outgoing and incoming). Get consent from the people being translated, and show the other person that translation is active.

## Architecture (proposed)
```
My mic ──► outgoing session (target = their language) ──► replaces my mic inside Meet ──► they hear me translated
Meet tab audio ──► incoming session (target = my language) ──► my headphones ──► I hear them translated
```
- **Content script on meet.google.com (MAIN world):** override `navigator.mediaDevices.getUserMedia` so Meet's mic track is a `MediaStream` from an AudioContext destination carrying my translated voice. Keep the real mic flowing to the outgoing translator.
- **Offscreen document:** hosts the AudioContexts, the AudioWorklet mic capture (16 kHz PCM) and both Gemini Live sessions. MV3 service workers can't do audio.
- **`chrome.tabCapture`:** captures the Meet tab's audio for the incoming translator. Chrome mutes a captured tab, so we play only the translation, optionally with the original ducked underneath.
- **Side panel:**
  - "I want to hear: …" and "They should hear: …";
  - Start/Stop;
  - live captions in both languages;
  - measured lag in ms.
- **Backend:** a tiny service on Vercel, for example Next.js route handlers. It handles sign-in and mints single-use ephemeral tokens, and can enforce minutes per user.
- **Suggested stack:** TypeScript + **WXT** (MV3 extension framework). Confirm the current version first.
- **Patterns to reuse from PrepPilot** (`~/Coding/Projects/InterviewPrepAI`):
  - `src/server/interview/live.ts`: ephemeral token creation;
  - `src/lib/live-audio.ts` and `public/worklets/pcm-capture.js`: mic capture and PCM playback;
  - `src/components/interview/use-live-interview.ts`: session handling and reconnects.

## Build order
1. **Outgoing only:** I speak Marathi in a real Meet and the other person hears English. Prove the getUserMedia override plus streaming first; this is the demo moment.
2. **Incoming:** tab capture, translation into my language, and captions.
3. **Side panel UI, the language picker (all supported languages) and the token backend with sign-in.**
4. **Hardening:**
   - echo guard: translated playback must not be re-captured by the mic, so headphones are required at first;
   - reconnects;
   - latency measurement;
   - consent notice;
   - an unlisted Chrome Web Store listing for the resume link.

## Working agreements
- New git repository in this folder; create a GitHub repo when the owner asks.
- Get the Gemini key from the owner, or ask before copying `AI_API_KEY` from PrepPilot's `.env.local`. Never commit it.
- Explain decisions as you go: this is a learning project.
