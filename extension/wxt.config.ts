import { defineConfig } from 'wxt';

// WXT turns the files in src/entrypoints/ into manifest entries, so the
// manifest below only holds what can't be inferred from those files.
export default defineConfig({
  srcDir: 'src',
  manifest: {
    name: 'MeetTranslate',
    description: 'Live two-way speech translation for Google Meet.',
    // offscreen: a hidden extension page that can use audio APIs, which the
    // MV3 service worker cannot.
    // storage: the conversation log (chrome.storage.local, stays on this computer).
    // tabCapture: hear the Meet tab's audio to translate the others for me.
    permissions: ['offscreen', 'storage', 'tabCapture'],
    // The paid voice engines (optional, for comparing voices). Host
    // permission lets the offscreen page call them without CORS trouble.
    host_permissions: ['https://api.elevenlabs.io/*', 'wss://api.elevenlabs.io/*', 'https://api.sarvam.ai/*', 'wss://api.sarvam.ai/*'],
  },
});
