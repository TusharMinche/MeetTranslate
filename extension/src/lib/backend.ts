import type { AccountReply, BackendReply, Direction, ErrorCode, LiveTokenReply } from './protocol';

/**
 * Talks to our backend (backend/). Runs in the background service worker
 * only: chrome.identity is not available in offscreen pages.
 *
 * Auth: chrome.identity.launchWebAuthFlow opens Google's sign-in page for a
 * "Web application" OAuth client whose redirect URI is this extension's
 * https://<id>.chromiumapp.org/ address, and Chrome hands us the redirect.
 * We ask for an access token (implicit flow), keep it in storage.session
 * until it expires, then renew it silently (prompt=none). The backend checks
 * the token was issued to our client id.
 *
 * Why not getAuthToken: it only works when the Chrome profile itself is
 * signed in to Google. Otherwise Chrome falls back to a web page that Google
 * rejects for "Chrome extension" clients ("Error 400: invalid_request").
 *
 * WXT_DEV_AUTH_SECRET (dev builds only, for tests without a Google account)
 * replaces it with "dev.<secret>", which only a non-production backend accepts.
 */
export const BACKEND_URL = (import.meta.env.WXT_BACKEND_URL as string | undefined) || 'https://meettranslate-backend.vercel.app';
const DEV_SECRET = import.meta.env.WXT_DEV_AUTH_SECRET as string | undefined;

const CLIENT_ID = import.meta.env.WXT_GOOGLE_CLIENT_ID as string | undefined;
const SCOPE = 'https://www.googleapis.com/auth/userinfo.email';
const STORE_KEY = 'googleToken';
/** Renew a little before Google's expiry, so a request never races it. */
const EXPIRY_MARGIN_MS = 60_000;

interface StoredToken {
  token: string;
  expiresAt: number;
}

async function storedToken(): Promise<string | null> {
  const got = (await browser.storage.session.get(STORE_KEY))[STORE_KEY] as StoredToken | undefined;
  return got && got.expiresAt - EXPIRY_MARGIN_MS > Date.now() ? got.token : null;
}

async function forgetToken() {
  await browser.storage.session.remove(STORE_KEY);
}

/** Google's sign-in page. interactive=false never shows a window: it only succeeds if Google can answer silently. */
async function webAuthFlow(interactive: boolean): Promise<string | null> {
  if (!CLIENT_ID) return null;
  const state = crypto.randomUUID();
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: browser.identity.getRedirectURL(),
    response_type: 'token',
    scope: SCOPE,
    state,
    prompt: interactive ? 'select_account' : 'none',
  }).toString();
  let redirect: string | undefined;
  try {
    redirect = await browser.identity.launchWebAuthFlow({ url: url.toString(), interactive });
  } catch {
    return null; // the user closed the window, or a silent renewal needs the user
  }
  if (!redirect) return null;
  // The token comes back in the URL fragment: #access_token=…&expires_in=3599&state=…
  const reply = new URLSearchParams(new URL(redirect).hash.slice(1));
  const token = reply.get('access_token');
  if (!token || reply.get('state') !== state) return null;
  const expiresAt = Date.now() + Number(reply.get('expires_in') ?? 3600) * 1000;
  await browser.storage.session.set({ [STORE_KEY]: { token, expiresAt } satisfies StoredToken });
  return token;
}

async function googleToken(interactive: boolean): Promise<string | null> {
  if (DEV_SECRET) return `dev.${DEV_SECRET}`;
  return (await storedToken()) ?? (await webAuthFlow(interactive));
}

async function call<T>(path: string, body: unknown, interactive = false): Promise<BackendReply<T>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await googleToken(interactive && attempt === 0);
    if (!token) return { ok: false, error: 'Sign in with Google to start translating.', code: 'signed-out' };
    let res: Response;
    try {
      res = await fetch(BACKEND_URL + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      return { ok: false, error: `Can't reach the MeetTranslate server (${BACKEND_URL}).`, code: null };
    }
    const json = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    // The stored token may have been revoked: drop it and try once more.
    if (res.status === 401 && attempt === 0 && !DEV_SECRET) {
      await forgetToken();
      continue;
    }
    if (!res.ok) {
      const code: ErrorCode | null = res.status === 401 ? 'signed-out' : json.code === 'limit' ? 'limit' : null;
      return { ok: false, error: json.error ?? `Server error ${res.status}`, code };
    }
    return { ok: true, ...(json as T) };
  }
  return { ok: false, error: 'Sign in with Google again.', code: 'signed-out' };
}

export function liveToken(dir: Direction, target: string, voice: string): Promise<LiveTokenReply> {
  return call('/api/session', { dir, target, voice });
}

export async function endSession(dir: Direction) {
  await call('/api/session/end', { dir });
}

export function account(interactive = false): Promise<AccountReply> {
  return call('/api/me', undefined, interactive);
}

export async function signOut() {
  if (DEV_SECRET) return;
  const token = await storedToken();
  await forgetToken();
  if (!token) return;
  // Also revoke it, so the next sign-in shows Google's account picker again.
  await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => {});
}
