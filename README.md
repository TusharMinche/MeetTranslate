# MeetTranslate

Chrome extension (MV3, TypeScript, [WXT](https://wxt.dev) 0.21) that live-translates Google Meet calls with Google's `gemini-4-live-translate`. Decisions and build order: [BRIEF.md](BRIEF.md).

**Status: step 2 (both directions).**
- **You speak → they hear** (step 1): the others hear your speech translated, instead of your voice.
- **They speak → you hear** (step 2): you hear the others translated into your language, with their own voice muted so the two don't overlap, plus live captions.

Each direction has its own switch, language and voice in the popup.

## How it works

### You speak → they hear (outgoing)

```
 Meet tab (MAIN world)                         extension
 ┌───────────────────────────────┐   postMessage   ┌──────────────┐  Port   ┌────────────────────────────────┐
 │ patched getUserMedia          │◄───────────────►│ bridge       │◄═══════►│ offscreen document             │
 │ real mic ─► micGain ─┐        │  (audio b64)    │ content      │         │ real mic ─► AudioWorklet       │
 │ 24 kHz PCM ─► transGain ─► bus ─► Meet's mic   │ script       │         │ (16 kHz PCM, 100 ms chunks)    │
 └───────────────────────────────┘                 └──────────────┘         │ ─► Gemini Live ─► 24 kHz PCM   │
                                                       ▲   │ ensure-offscreen └────────────────────────────────┘
                                          popup ───────┘   └──────────────► background service worker
```

| Piece | File | Why it exists |
|---|---|---|
| Page script (MAIN world, `document_start`) | `extension/src/entrypoints/meet-page.content.ts` | Patches `getUserMedia` before Meet's code runs, so Meet's "mic" is a Web Audio stream we control. With translation off it passes the real mic through. |
| Bridge (isolated content script) | `extension/src/entrypoints/meet-bridge.content.ts` | MAIN-world code can't use extension APIs. The bridge relays between the page and the extension and owns the session's lifetime (one Port per translation). |
| Offscreen document | `extension/src/entrypoints/offscreen/` | MV3 service workers have no Web Audio or `getUserMedia` and get stopped when idle. The offscreen page runs both translators (`outgoing.ts`, `incoming.ts`) and measures lag. |
| Gemini session | `extension/src/lib/live-session.ts` | One self-healing Live translate connection (reconnect, resume, buffering), shared by both directions. |
| Background | `extension/src/entrypoints/background.ts` | Only creates the offscreen document (only one is allowed per extension). |
| Mic permission page | `extension/src/entrypoints/mic-permission/` | Offscreen pages can't show a permission prompt, so you grant mic access once on a visible page of the same origin. |
| Popup | `extension/src/entrypoints/popup/` | Start/Stop, target language, voice engine and voice, live captions, delay, log download. |
| Paid voices | `extension/src/lib/tts.ts` | Optional: reads Gemini's translated text aloud with ElevenLabs or Sarvam instead of Gemini's own voice. |

**Change the defaults** in `extension/src/lib/config.ts`:
- `DEFAULT_TARGET_LANGUAGE`: also editable in the popup as a BCP-47 code.
- `VOICES`: the voices the popup offers per engine. The first is the default (Gemini: `achird`, male, chosen by ear). Any Gemini id from `GET /v1beta/voices?type=prebuilt` works (2,150 voices, including Indian English, Hindi and Marathi ones).
- `CHUNK_MS`: the mic chunk size.

### They speak → you hear (incoming)

```
 popup ── chrome.tabCapture.getMediaStreamId(Meet tab) ──► bridge ──► offscreen document
                                                                       Meet tab audio ─┬─► AudioWorklet (16 kHz) ─► Gemini Live (target = my language)
                                                                                       │                              │ 24 kHz PCM
                                                                                       └─► original × 0.2–1 ──┬───────┴─► translation
                                                                                                              └─► your speakers / headphones
```

- **Tab capture** needs a click on the extension, so the popup asks for a stream id when you press Start and hands it to the offscreen page (ids last a few seconds and work once).
- **Capturing a tab mutes it** for you, so the offscreen page plays the call back itself. It deliberately doesn't play the original: it arrives ~3 s before its translation, so you'd hear two voices over each other. You hear only the translation. The trade-off: someone who already speaks your language gets no translation, so you won't hear them while this direction is on.
- **No loop:** Meet never plays your own voice back to you, so your outgoing translation isn't translated again.
- **Incoming voices** are Gemini presets only. The paid voices (ElevenLabs, Sarvam) are outgoing only for now.

## Setup

```bash
cd extension
pnpm install
cp .env.example .env.local   # then put your Gemini key in WXT_GEMINI_API_KEY
                             # optional: WXT_ELEVENLABS_API_KEY, WXT_SARVAM_API_KEY
pnpm build                   # output: extension/.output/chrome-mv3
```

The keys are inlined into the **local** build only (the offscreen bundle). Never share `.output/` or a zip of it. Step 3 replaces this with ephemeral tokens from `backend/`.

## Test in a real Meet

You need **headphones**. Without them the mic hears the call audio, and there's no echo guard yet.

1. **Load the extension.** In Chrome go to `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked** and pick `extension/.output/chrome-mv3`. Pin the MeetTranslate icon.
2. **Grant the extension mic access once.** Open `meet.new` (or any Meet tab), click the icon and press **Start translating**. The first time it shows *"no microphone permission"* and an **Allow microphone** button. Click it, allow in the tab that opens, close that tab.
3. **Set up the other person.** Either:
   - **Second device (best):** join the same meeting from your phone or another laptop. That's the other person.
   - **Same laptop:** open a second Chrome profile *without* the extension (profile menu → Add), join the same meeting there and **mute its mic**. You'll hear "the other person's side" in your headphones from that profile's tab.
4. **Reload the Meet tab in your main profile** if it was open before you loaded the extension. The page script must run before Meet's code. Join the call. The popup should say *"Meet's mic is routed through the extension"*.
5. **Pick the voice.** Choose who speaks the translation:
   - **Gemini** (free): the translate model's own voice. One connection, lowest delay. Default Achird, male.
   - **ElevenLabs** (paid, needs `WXT_ELEVENLABS_API_KEY`): Gemini's translated text read by ElevenLabs Flash v2.5. English and Hindi, **no Marathi**. Free plan: about 20,000 characters a month; then about $0.04 per 1,000 characters.
   - **Sarvam** (paid, needs `WXT_SARVAM_API_KEY`): read by Sarvam Bulbul v3. 11 Indian languages including Marathi, plus Indian English. ₹100 free credit on signup; then ₹3 per 1,000 characters.

   The paid engines add one network hop (text → voice service → audio), so expect a little more delay; the log shows exactly how much. The engine is fixed while translating; the voice can change **during a call** (Gemini reconnects with the new voice in about 0.6 s, so a sentence being spoken at that moment is cut off; the paid engines switch at the next sentence).
6. **Pick the languages and start.**
   - **You speak → they hear:** the language they hear, e.g. speak Marathi with `en`.
   - **They speak → you hear:** turn on its switch and pick your language, e.g. `mr`. Then let the other device speak English: you hear only Marathi (their own voice is muted), and the popup shows both captions.

   Press **Start translating**, talk, and **pause ≥ 1.2 s between sentences** (each pause starts a new lag measurement). While translating, only the voices can be changed; stop to change languages.
7. **Read the lag.** The popup shows the median **start lag** (you start talking → translation starts) and the **tail** (you stop → translation finishes), plus playback stats (buffer size, stutters). Logs:
   - the Meet tab's DevTools console, filtered by `MeetTranslate`: `start lag 2540 ms (utterance 1)`;
   - the offscreen console: `chrome://extensions` → MeetTranslate → *Inspect views: offscreen.html*.
8. **Stop** in the popup puts your real mic back in Meet.
9. **Download the conversation log** with the popup's *Download log (.txt)* button. It works on any tab, even after the Meet tab is closed. *Clear* empties it. For every sentence (a "turn") it shows:
   - when you started and stopped speaking, and what you said;
   - when the translation started and stopped going into Meet, and the English text;
   - the delay: how long after you *started* the translation began, and how long after you *stopped* it finished;
   - a median, fastest and slowest summary at the end.

   The log is stored in `chrome.storage.local` and never leaves your computer.

### How sentences are paired with translations
Your speech is split into turns at pauses of at least 1.2 s. The translation runs seconds behind, so you often start the next sentence while the previous one is still being translated. Translated audio is therefore matched to turns in order, like an interpreter's queue (`extension/src/lib/turn-tracker.ts`):
- each new burst of translated audio goes to the oldest turn still waiting for one;
- each audio chunk carries its turn number to the Meet tab, which reports when it actually played;
- the English text arrives slightly *before* its audio, so text received during a pause goes to the next turn that gets audio.

The model often pauses for about 1 s in the middle of a Marathi or Hindi sentence. The verb comes last, so it says "Can you…", waits for the verb, then finishes. Only a pause over 1.5 s counts as a new burst.

After code changes: `pnpm build`, click the reload icon on the extension card in `chrome://extensions`, then reload the Meet tab.

### What the timings mean
- **Start lag:** speech starts (mic level crosses about −34 dBFS after ≥ 1.2 s of quiet) → the first *audible* translated audio reaches the extension. The model streams audio continuously, silence included, so silent chunks don't count.
- **Tail:** the last moment the mic heard speech → the last audible translated audio. This is the wait after you finish a sentence, and usually what *feels* like the delay.

The other person hears both a little later: the playback buffer (60–300 ms, adapts) plus Meet's network delay (typically 100–300 ms). Start lag can be overstated by up to one mic chunk, never understated.

## Automated end-to-end check (no second person)

`pnpm e2e [target] [voice|-] [chunkMs]` (macOS; `RUN_S=100`, `INSTRUCTION="…"`, `ENGINE=elevenlabs|sarvam` optional) launches Chrome for Testing with the built extension, opens a Meet link and feeds a `say` recording into the offscreen mic. It then checks that the stream Meet receives carries translated audio, and prints:
- start lag and tail per utterance;
- playback stutters;
- the model's output pacing;
- captions.

It also saves `model-*.wav` (what the model returned) and `meet-*.webm` (what Meet would send) in `.output/e2e/` so you can listen to them. By default it uses a stub page at a `meet.google.com` URL; `REAL_MEET=1` uses Meet's real pre-join page instead.

```bash
CHROME_PATH="$HOME/.cache/puppeteer/chrome/<version>/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" pnpm e2e hi
```

It needs Chrome for Testing because branded Chrome ignores `--load-extension`. Install it with `npx @puppeteer/browsers install chrome@stable`.

**Incoming:** `INCOMING=mr` also translates "the others" into Marathi (`OUTGOING=0` for incoming only). A test can't click the extension, so the tab capture itself is faked: the offscreen page gets the same recording as its "Meet tab audio". It saves `incoming-*.wav` (what you'd hear). The real `chrome.tabCapture` step is only exercised in Chrome.

Measured 2026-12-08, same 2.5 s English sentence, both directions running at once with a forced drop at 20 s:

| Direction | Starts after | Ends after | Drop recovery |
|---|---|---|---|
| You → them (English → Hindi) | 3.1 s (2.8–3.3) | 4.9 s (4.6–5.0) | 0.8 s, resumed |
| Them → you (English → Marathi) | 3.4 s (3.1–4.8) | 4.4 s (3.6–4.8) | 0.6 s, resumed |

## Measured latency (2026-12-05, `pnpm e2e`, English → Hindi, free tier)

| Setup | Start lag median (range) | Tail median (range) |
|---|---|---|
| Replication, 9 s sentence | 3.8 s (2.7–4.5) | 4.2 s (2.7–4.9) |
| Replication, 40 ms chunks | 3.3 s (2.4–4.4) | 4.6 s (3.8–5.6) |
| Preset `achird`, 9 s sentence | 3.1 s (2.6–3.2) | 4.0 s (3.8–4.1) |
| Replication + "be concise" instruction | 2.9 s (2.4–3.1) | 5.6 s (5.3–5.7) |
| Preset `achird`, 2.5 s sentence | 2.2 s (1.5–3.3) | 3.5 s (3.1–4.5) |

What this shows:
- **Our pipeline adds about 60–80 ms.** That's the playback buffer, plus 1 ms delivery from the offscreen document to the page, with 0–1 stutters per run. Everything else is the model.
- **The model streams continuous real-time audio,** silence included, as 250 ms chunks that arrive about 0.36 s ahead of real time. The client can't catch up by skipping silence, because the audio isn't there yet.
- **Smaller mic chunks (40 ms) didn't help.** We keep the 100 ms that the translate docs recommend.
- **A "be concise" instruction made the tail worse.**
- **A preset voice gives the steadiest timing.** Replication varies more from one sentence to the next.
- **Shorter sentences give a shorter tail.** Most of the "after you stop" wait is the model finishing the translation of a long sentence.
- **Runs vary by about ±1 s.** It's a preview model on the free tier.

**Free vs paid voices** (same 2.5 s English sentence, 4–5 turns each, Dec 2026):

| Voice | They hear | Translation starts after | 
|---|---|---|
| Gemini `achird` (free) | Hindi | 2.5 s (2.0–4.4) |
| ElevenLabs Flash v2.5, Adam | Hindi | 3.5 s (3.3–4.6) |
| Sarvam Bulbul v3, Shubh | Hindi | 3.4 s (2.1–4.4) |
| Sarvam Bulbul v3, Shubh | Marathi | 3.2 s (2.0–4.5) |

The paid voices add about 0.7–1 s, the trip from Gemini's text to the voice service and back. Paid-voice audio is paired with sentences by timing, so an occasional "finished after" figure in the log covers two sentences and reads too long (8–11 s).

## Known limits

- **Incoming playback device:** the call (and its translation) plays through the system's default output, not the speaker picked in Meet's settings.
- **Incoming on two Meet tabs:** Chrome captures one tab at a time per extension; translate one meeting at a time.

- **Mic choice:** the offscreen document uses the system default mic, not the one picked in Meet's settings.
- **Meet's mute:** muting in Meet silences the translated track, but the translator keeps running and using quota.
- **Reconnects:** if the Gemini connection drops, or the server sends `goAway` before its roughly 10-minute connection limit, the extension reconnects automatically.
  - It retries with backoff (0, 0.5, 1, 2, 4, 8 s) and resumes the session with the latest resumption handle.
  - Mic audio from the gap (up to 3 s) is buffered and sent once it's back.
  - A forced drop in `pnpm e2e` (`DROP_AT=20`) reconnected in 1.2 s.
  - The sentence in progress at the moment of the drop can lose its first half.
  - Reconnects appear in the popup and as ⚠ lines in the log.
  - In the offscreen console, `__mtDebug.dropSession()` / `__mtDebug.dropIncoming()` simulate a drop.
- **No echo guard:** headphones are required. With speakers, your mic hears the others' translation and translates it back to them.
- **Device label:** Meet sees the mic as "MediaStreamAudioDestinationNode".
