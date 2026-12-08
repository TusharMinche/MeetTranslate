import { existsSync, readFileSync } from 'node:fs';
import { defineConfig } from 'wxt';

/** Reads WXT_* values from .env.local for the manifest (app code gets them via import.meta.env). */
function localEnv(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  const file = new URL('./.env.local', import.meta.url);
  if (!existsSync(file)) return undefined;
  return readFileSync(file, 'utf8').match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1]?.trim() || undefined;
}

const backend = localEnv('WXT_BACKEND_URL') || 'http://localhost:3000';
const googleClientId = localEnv('WXT_GOOGLE_CLIENT_ID') || 'SET-WXT_GOOGLE_CLIENT_ID.apps.googleusercontent.com';

// WXT turns the files in src/entrypoints/ into manifest entries, so the
// manifest below only holds what can't be inferred from those files.
export default defineConfig({
  srcDir: 'src',
  manifest: {
    name: 'MeetTranslate',
    description: 'Live two-way speech translation for Google Meet.',
    // Public half of extension/key.pem (git-ignored). It pins the extension id
    // to laecdfeocaebndjngbjnbgpdhgbmkiic for unpacked installs, which the
    // Google OAuth client is registered against. Not secret.
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArEi6QHUaZcnuaxS3EHQoW9hb/Y/c7HjsfvoRyg0gR1emY1RfX27l6aRYFha8qTPOz0027rtLKzuTKJPpYzqJj6QpXhOZ8N5t2cw7CPC7H0bbaET8hhsK6jZoxluoLIOA1PTqF7J89627oZbDFkRY1M3o+dqVqOKeKTIftavyDdMDiwfSudPXWNGvQ2ua2FTaGOwxfpFhj1u6LQR7znb57pwqxG3sCK/RHfWGX6W6IVrLIcYAW3k1UQtxN9BfZs7OHn4pqnQFRcbrXRTBQLyPpvdCHfQqal7NJTPMRXjlzsaU/XTqmWtKLbNJC5YQlKO84Z7j7NmQDEENY7G5TxLnLwIDAQAB',
    action: { default_title: 'Open MeetTranslate' },
    // offscreen: a hidden extension page that can use audio APIs, which the
    //   MV3 service worker cannot.
    // storage: the conversation log (chrome.storage.local, stays on this computer).
    // tabCapture: hear the Meet tab's audio to translate the others for me.
    // identity: Google sign-in for our backend (chrome.identity.getAuthToken).
    // sidePanel: the UI stays open beside the call.
    permissions: ['offscreen', 'storage', 'tabCapture', 'identity', 'sidePanel'],
    // Full scope URL (Chrome's getAuthToken docs use these; the backend's
    // tokeninfo check gets the user id and verified email from it).
    oauth2: { client_id: googleClientId, scopes: ['https://www.googleapis.com/auth/userinfo.email'] },
    host_permissions: [
      // Our backend: Gemini tokens and minutes.
      `${new URL(backend).origin}/*`,
      // Sign-out revokes the Google token.
      'https://oauth2.googleapis.com/*',
      // The paid voice engines (dev only, for comparing voices).
      'https://api.elevenlabs.io/*',
      'wss://api.elevenlabs.io/*',
      'https://api.sarvam.ai/*',
      'wss://api.sarvam.ai/*',
    ],
  },
});
