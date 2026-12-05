# MeetTranslate

Chrome extension (MV3, TypeScript, [WXT](https://wxt.dev) 0.21) that live-translates Google Meet calls with Google's `gemini-4-live-translate`. Decisions and build order: [BRIEF.md](BRIEF.md).

**Status: step 1 (outgoing).** You speak, the other person hears the translation instead of your voice.

## How step 1 works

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
| Offscreen document | `extension/src/entrypoints/offscreen/main.ts` | MV3 service workers have no Web Audio or `getUserMedia` and get stopped when idle. The offscreen page captures the mic, runs the Gemini session and measures lag. |
| Background | `extension/src/entrypoints/background.ts` | Only creates the offscreen document (only one is allowed per extension). |
| Mic permission page | `extension/src/entrypoints/mic-permission/` | Offscreen pages can't show a permission prompt, so you grant mic access once on a visible page of the same origin. |
| Popup | `extension/src/entrypoints/popup/` | Start/Stop, target language, lag, last captions. |

**Change the default target language** in `extension/src/lib/config.ts` (`DEFAULT_TARGET_LANGUAGE`), or type another BCP-47 code in the popup.

## Setup

```bash
cd extension
pnpm install
cp .env.example .env.local   # then put your Gemini key in WXT_GEMINI_API_KEY
pnpm build                   # output: extension/.output/chrome-mv3
```

The key is inlined into the **local** build only (the offscreen bundle). Never share `.output/` or a zip of it. Step 3 replaces this with ephemeral tokens from `backend/`.

## Test in a real Meet

You need **headphones**. Without them the mic hears the call audio, and there's no echo guard yet.

1. **Load the extension.** In Chrome go to `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked** and pick `extension/.output/chrome-mv3`. Pin the MeetTranslate icon.
2. **Grant the extension mic access once.** Open `meet.new` (or any Meet tab), click the icon and press **Start translating**. The first time it shows *"no microphone permission"* and an **Allow microphone** button. Click it, allow in the tab that opens, close that tab.
3. **Set up the listener.** Either:
   - **Second device (best):** join the same meeting from your phone or another laptop. That's the other person.
   - **Same laptop:** open a second Chrome profile *without* the extension (profile menu → Add), join the same meeting there and **mute its mic**. You'll hear "the other person's side" in your headphones from that profile's tab.
4. **Reload the Meet tab in your main profile** if it was open before you loaded the extension. The page script must run before Meet's code. Join the call. The popup should say *"Meet's mic is routed through the extension"*.
5. **Pick the target and start.** Speak Marathi or Hindi with target `en`, or speak English with target `hi` / `mr`. Press **Start translating**, talk, and **pause ≥ 1.2 s between sentences** (each pause starts a new lag measurement).
6. **Read the lag.** The popup shows *last / median / count*. Logs:
   - the Meet tab's DevTools console, filtered by `MeetTranslate`: `lag 1533 ms (utterance 1)`;
   - the offscreen console: `chrome://extensions` → MeetTranslate → *Inspect views: offscreen.html*.
7. **Stop** in the popup puts your real mic back in Meet.

After code changes: `pnpm build`, click the reload icon on the extension card in `chrome://extensions`, then reload the Meet tab.

### What "lag" means here
The time from when the speech starts (mic level crosses about −34 dBFS after ≥ 1.2 s of quiet) to when the first translated audio reaches the extension. The other person hears it about 80 ms later (playback buffer) plus Meet's network delay (typically 100–300 ms). The measurement can overstate the lag by up to 100 ms (one chunk), never understate it.

## Automated end-to-end check (no second person)

`pnpm e2e [target]` (macOS) launches Chrome for Testing with the built extension, opens a Meet link and feeds a `say` recording into the offscreen mic. It then checks that the stream Meet receives carries translated audio, and prints the lag and captions.

```bash
CHROME_PATH="$HOME/.cache/puppeteer/chrome/<version>/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" pnpm e2e hi
```

It needs Chrome for Testing because branded Chrome ignores `--load-extension`. Install it with `npx @puppeteer/browsers install chrome@stable`.

## Known limits of step 1

- **Mic choice:** the offscreen document uses the system default mic, not the one picked in Meet's settings.
- **Meet's mute:** muting in Meet silences the translated track, but the translator keeps running and using quota.
- **No reconnects:** the session isn't reconnected when it drops, and preview-model session limits haven't been measured (step 4).
- **No echo guard:** headphones are required.
- **Device label:** Meet sees the mic as "MediaStreamAudioDestinationNode".
