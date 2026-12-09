# MeetTranslate

Chrome extension (MV3, TypeScript, [WXT](https://wxt.dev) 0.21) that live-translates Google Meet calls with Google's `gemini-4-live-translate`. Decisions and build order: [BRIEF.md](BRIEF.md).

**Status: step 3 (side panel, all 78 languages, token backend with Google sign-in).**
- **You speak → they hear** (step 1): the others hear your speech translated, instead of your voice.
- **They speak → you hear** (step 2): you hear the others translated into your language, with their own voice muted so the two don't overlap, plus live captions.

Each direction has its own switch, language and voice in the **side panel**, which stays open beside the call. Any of the model's 78 languages can be picked for either direction.

The Gemini API key lives only on the **backend** (`backend/`, Next.js). The extension signs in with Google and gets short-lived Gemini tokens from it; each user has a number of free minutes per day.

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
                                     side panel ───────┘   └──────────────► background service worker
```

| Piece | File | Why it exists |
|---|---|---|
| Page script (MAIN world, `document_start`) | `extension/src/entrypoints/meet-page.content.ts` | Patches `getUserMedia` before Meet's code runs, so Meet's "mic" is a Web Audio stream we control. With translation off it passes the real mic through. |
| Bridge (isolated content script) | `extension/src/entrypoints/meet-bridge.content.ts` | MAIN-world code can't use extension APIs. The bridge relays between the page and the extension and owns the session's lifetime (one Port per translation). |
| Offscreen document | `extension/src/entrypoints/offscreen/` | MV3 service workers have no Web Audio or `getUserMedia` and get stopped when idle. The offscreen page runs both translators (`outgoing.ts`, `incoming.ts`) and measures lag. |
| Gemini session | `extension/src/lib/live-session.ts` | One self-healing Live translate connection (reconnect, resume, buffering), shared by both directions. |
| Background | `extension/src/entrypoints/background.ts` | Creates the offscreen document (only one is allowed per extension), relays token and sign-in requests to the backend, opens the side panel on the toolbar icon. |
| Mic permission page | `extension/src/entrypoints/mic-permission/` | Offscreen pages can't show a permission prompt, so you grant mic access once on a visible page of the same origin. |
| Side panel | `extension/src/entrypoints/sidepanel/` | Sign-in and minutes, Start/Stop, both languages, voice engine and voice, live captions, delay, log download. Follows the active tab. |
| Backend client | `extension/src/lib/backend.ts` | Runs in the background: Google sign-in (`chrome.identity`) and Gemini tokens from our backend. |
| Languages | `extension/src/lib/languages.ts` | The 78 languages the translate model supports. |
| Paid voices | `extension/src/lib/tts.ts` | Optional: reads Gemini's translated text aloud with ElevenLabs or Sarvam instead of Gemini's own voice. |

**Change the defaults** in `extension/src/lib/config.ts`:
- `DEFAULT_TARGET_LANGUAGE` / `DEFAULT_MY_LANGUAGE`: the side panel's first-run choices.
- `VOICES`: the voices the side panel offers per engine. The first is the default (Gemini: `achird`, male, chosen by ear). Any Gemini id from `GET /v1beta/voices?type=prebuilt` works (2,150 voices, including Indian English, Hindi and Marathi ones).
- `CHUNK_MS`: the mic chunk size.

### They speak → you hear (incoming)

```
 side panel ── chrome.tabCapture.getMediaStreamId(Meet tab) ──► bridge ──► offscreen document
                                                                            Meet tab audio ─► AudioWorklet (16 kHz) ─► Gemini Live (target = my language)
                                                                                                                         │ 24 kHz PCM
                                                                                                                         └─► your headphones
```

- **Tab capture** needs the extension to have been invoked on that tab (clicking its toolbar icon, which also opens the side panel). The side panel asks for a stream id when you press Start and hands it to the offscreen page (ids last a few seconds and work once).
- **Capturing a tab mutes it** for you, so the offscreen page plays the call back itself. It deliberately doesn't play the original: it arrives ~3 s before its translation, so you'd hear two voices over each other. You hear only the translation. The trade-off: someone who already speaks your language gets no translation, so you won't hear them while this direction is on.
- **No loop:** Meet never plays your own voice back to you, so your outgoing translation isn't translated again.
- **Incoming voices** are Gemini presets only. The paid voices (ElevenLabs, Sarvam) are outgoing only for now.

### Backend, sign-in and minutes (step 3)

```
 side panel ── "Sign in with Google" ──► chrome.identity.launchWebAuthFlow ──► Google access token (kept until it expires)

 offscreen (translator) ── live-token {dir, target, voice} ──► background ── Bearer <Google token> ──► backend /api/session
                                                                                                        │ 1. tokeninfo: issued to OUR client id?
                                                                                                        │ 2. Postgres: minutes left today?
                                                                                                        │ 3. Gemini authTokens.create (locked config)
 offscreen ◄──────────── { token, expiresAt } ◄──────────────────────────────────────────────────────────┘
 offscreen ══ WebSocket with the token ══► Gemini Live (audio never passes through our server)
```

- **Why a backend at all:** anything inside an extension can be read by whoever installs it. The Gemini key stays on the server; the extension only gets **ephemeral tokens**.
- **Locked tokens:** each token is minted for one direction with the model, target language, voice and audio settings locked (`lockAdditionalFields: []`). A user holding it can't switch to another model or use it as a general chatbot. Tested: a token locked to German still translated into German when the client asked for French.
- **Reconnects use up a token:** Google's docs say resuming a session doesn't count as a use, but measured (`spikes/token-spike.mjs`) it does: a single-use token can't reconnect. So each token allows 10 connections and lasts one **time slot** (up to 30 min).
- **Minutes per day:** a slot is a row in `leases` (Postgres; Neon in production). Usage today = the sum of slot lengths, cut short when you stop, change voice or renew. Each direction counts separately. At the limit (`DAILY_MINUTES`, default 60, UTC day) the backend refuses new slots and the side panel says why. Starting a slot locks the user's row, so two directions starting at once can't both slip past the limit.
- **Renewal:** a minute before a slot ends, the translator fetches a new token and hands over to a new connection the same way as on `goAway` (the old one keeps translating meanwhile; measured: no gap).
- **Sign-in:** `chrome.identity.launchWebAuthFlow` opens Google's sign-in page for a *Web application* OAuth client whose redirect URI is the extension's `https://<id>.chromiumapp.org/` address, and returns an access token with the `userinfo.email` scope. The token is kept in `storage.session` until it expires, then renewed silently (`prompt=none`). `getAuthToken` was the first try, but it only works when the Chrome profile itself is signed in to Google. Otherwise Chrome falls back to a web page that Google rejects for *Chrome extension* clients (`Error 400: invalid_request`). The backend asks Google's `tokeninfo` who the token belongs to and **rejects tokens issued to any other OAuth client**, otherwise any Google token from any app would work. The background service worker does all of this: offscreen pages can't use `chrome.identity`.
- **Dev sign-in:** a test can't sign in to Google, so a non-production backend also accepts `Bearer dev.<DEV_AUTH_SECRET>` (extension: `WXT_DEV_AUTH_SECRET`).

| Endpoint | Does |
|---|---|
| `POST /api/session {dir, target, voice}` | Starts (or renews) a slot, returns `{token, expiresAt}`. 401 signed out, 429 limit. |
| `POST /api/session/end {dir}` | Ends the slot when you stop. |
| `GET /api/me` | Email and today's minutes, for the side panel. |

## Install (no build needed)

1. Download **[MeetTranslate-extension.zip](https://github.com/TusharMinche/MeetTranslate/releases/latest/download/MeetTranslate-extension.zip)** from the [latest release](https://github.com/TusharMinche/MeetTranslate/releases/latest) and unzip it. Keep the `MeetTranslate` folder somewhere permanent: Chrome loads the extension from it every time.
2. Open `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked** and pick the unzipped `MeetTranslate` folder.
3. Pin the MeetTranslate icon, join a Google Meet call, click the icon to open the side panel and **Sign in with Google**.

Notes:
- It talks to the deployed backend (`https://meettranslate-backend.vercel.app`), so nothing else needs to run.
- The Google sign-in is in testing mode: only accounts added as test users (Google Auth Platform → Audience) can sign in.
- The release build has the free Gemini voice only; the paid ElevenLabs/Sarvam voices need a local build with their keys (see Setup).
- To update: download the new zip, replace the folder's contents, and click the reload icon on the extension in `chrome://extensions`.

## Setup

**1. Backend** (Node 22+, Postgres):

```bash
cd backend
pnpm install
cp .env.example .env.local   # GEMINI_API_KEY, DATABASE_URL, GOOGLE_CLIENT_ID, DEV_AUTH_SECRET
pnpm db:migrate              # creates the tables (safe to re-run)
pnpm dev                     # http://localhost:3000
pnpm smoke                   # optional: 13 checks against the running server, incl. a real Gemini session
```

`DATABASE_URL`: a Neon project (Neon console → Connect → **pooled** connection string), or any local Postgres.

**Deployed:** the backend runs on Vercel at `https://meettranslate-backend.vercel.app` (project root directory `backend`; every push to `main` redeploys). Production env vars: `GEMINI_API_KEY`, `DATABASE_URL`, `GOOGLE_CLIENT_ID`, `DAILY_MINUTES`, all marked sensitive. `DEV_AUTH_SECRET` is deliberately not set there, and the code ignores it in production anyway. The extension uses the deployed backend unless `WXT_BACKEND_URL` says otherwise.

**2. Google sign-in** (once). Without it, use the dev sign-in from step 3 below.
1. [Google Cloud Console](https://console.cloud.google.com/) → create or pick a project → **Google Auth Platform** → set up the consent screen (External, testing; add yourself as a test user).
2. **Clients → Create client → Web application**, authorised redirect URI `https://laecdfeocaebndjngbjnbgpdhgbmkiic.chromiumapp.org/`. The manifest's `key` pins unpacked installs to that id. No client secret is needed (the extension uses the implicit token flow).
3. Put the client id in both `backend/.env.local` (`GOOGLE_CLIENT_ID`) and `extension/.env.local` (`WXT_GOOGLE_CLIENT_ID`).

**3. Extension:**

```bash
cd extension
pnpm install
cp .env.example .env.local   # WXT_GOOGLE_CLIENT_ID (+ WXT_BACKEND_URL for a local backend)
                             # or, before step 2: WXT_DEV_AUTH_SECRET = the backend's DEV_AUTH_SECRET
                             # optional, dev only: WXT_ELEVENLABS_API_KEY, WXT_SARVAM_API_KEY
pnpm build                   # output: extension/.output/chrome-mv3
```

There's no Gemini key in the extension any more (the build was checked for it). The optional paid-voice keys are still inlined into a local build, and the side panel only offers those voices when their keys are present: never share a build that has them.

## Test in a real Meet

You need **headphones**. Without them the mic hears the call audio, and there's no echo guard yet.

1. **Load the extension.** Start the backend (`cd backend && pnpm dev`). In Chrome go to `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked** and pick `extension/.output/chrome-mv3`. Pin the MeetTranslate icon.
2. **Open the side panel and sign in.** On the Meet tab, click the MeetTranslate icon: the side panel opens. Click **Sign in with Google** (skipped with the dev sign-in). The bar at the top shows your email and today's minutes.
3. **Grant the extension mic access once.** Press **Start translating**. The first time it shows *"no microphone permission"* and an **Allow microphone** button. Click it, allow in the tab that opens, close that tab.
4. **Set up the other person.** Either:
   - **Second device (best):** join the same meeting from your phone or another laptop. That's the other person.
   - **Same laptop:** open a second Chrome profile *without* the extension (profile menu → Add), join the same meeting there and **mute its mic**. You'll hear "the other person's side" in your headphones from that profile's tab.
5. **Reload the Meet tab in your main profile** if it was open before you loaded the extension. The page script must run before Meet's code. Join the call. The side panel should say *"Meet's mic is routed through the extension"*.
6. **Pick the voice.** Choose who speaks the translation:
   - **Gemini** (free): the translate model's own voice. One connection, lowest delay. Default Achird, male.
   - **ElevenLabs** (paid, needs `WXT_ELEVENLABS_API_KEY`): Gemini's translated text read by ElevenLabs Flash v2.5. English and Hindi, **no Marathi**. Free plan: about 20,000 characters a month; then about $0.04 per 1,000 characters.
   - **Sarvam** (paid, needs `WXT_SARVAM_API_KEY`): read by Sarvam Bulbul v3. 11 Indian languages including Marathi, plus Indian English. ₹100 free credit on signup; then ₹3 per 1,000 characters.

   The paid engines add one network hop (text → voice service → audio), so expect a little more delay; the log shows exactly how much. The engine is fixed while translating; the voice can change **during a call** (Gemini reconnects with the new voice in about 0.6 s, so a sentence being spoken at that moment is cut off; the paid engines switch at the next sentence).
7. **Pick the languages and start.**
   - **You speak → they hear:** the language they hear, e.g. speak Marathi and pick English.
   - **They speak → you hear:** turn on its switch and pick your language, e.g. Marathi. Then let the other device speak English: you hear only Marathi (their own voice is muted), and the side panel shows both captions.

   Press **Start translating**, talk, and **pause ≥ 1.2 s between sentences** (each pause starts a new lag measurement). While translating, only the voices can be changed; stop to change languages.
8. **Read the lag.** The side panel shows the median **start lag** (you start talking → translation starts) and the **tail** (you stop → translation finishes), plus playback stats (buffer size, stutters). Logs:
   - the Meet tab's DevTools console, filtered by `MeetTranslate`: `start lag 2540 ms (utterance 1)`;
   - the offscreen console: `chrome://extensions` → MeetTranslate → *Inspect views: offscreen.html*.
9. **Stop** in the side panel puts your real mic back in Meet.
10. **Download the conversation log** with the side panel's *Download log (.txt)* button. It works on any tab, even after the Meet tab is closed. *Clear* empties it. For every sentence (a "turn") it shows:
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

- **Tab capture needs the icon click.** Capturing the call from the side panel works (tested in a real Meet call, Dec 2026), but Chrome only allows `tabCapture.getMediaStreamId` after the extension was invoked on the Meet tab. Opening the panel by clicking the icon there does that. If Start fails with a capture error, click the icon on the Meet tab and press Start again.
- **The manifest `key`** (fixed id for unpacked installs) has to come out of a Chrome Web Store upload; the store assigns its own id, which then needs its own OAuth client. That's step 4.
- **Minutes reset at midnight UTC**, not local midnight.

- **Incoming playback device:** the call (and its translation) plays through the system's default output, not the speaker picked in Meet's settings.
- **Incoming on two Meet tabs:** Chrome captures one tab at a time per extension; translate one meeting at a time.

- **Mic choice:** the offscreen document uses the system default mic, not the one picked in Meet's settings.
- **Meet's mute:** muting in Meet silences the translated track, but the translator keeps running and using quota.
- **Reconnects:** if the Gemini connection drops, or the server sends `goAway` before its roughly 10-minute connection limit, the extension reconnects automatically.
  - It retries with backoff (0, 0.5, 1, 2, 4, 8 s) and resumes the session with the latest resumption handle.
  - Mic audio from the gap (up to 3 s) is buffered and sent once it's back.
  - A forced drop in `pnpm e2e` (`DROP_AT=20`) reconnected in 1.2 s.
  - The sentence in progress at the moment of the drop can lose its first half.
  - Reconnects appear in the side panel and as ⚠ lines in the log.
  - In the offscreen console, `__mtDebug.dropSession()` / `__mtDebug.dropIncoming()` simulate a drop.
- **No echo guard:** headphones are required. With speakers, your mic hears the others' translation and translates it back to them.
- **Device label:** Meet sees the mic as "MediaStreamAudioDestinationNode".
