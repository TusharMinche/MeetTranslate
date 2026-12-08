import type { AccountReply, BackendReply, Direction, ErrorCode, LiveTokenReply } from './protocol';

/**
 * Talks to our backend (backend/). Runs in the background service worker
 * only: chrome.identity is not available in offscreen pages.
 *
 * Auth: chrome.identity.getAuthToken gives a Google access token for the
 * signed-in Chrome profile (the OAuth client id is in the manifest). Chrome
 * caches and refreshes it, so non-interactive calls are cheap. The backend
 * checks the token was issued to our client id.
 *
 * WXT_DEV_AUTH_SECRET (dev builds only, for tests without a Google account)
 * replaces it with "dev.<secret>", which only a non-production backend accepts.
 */
export const BACKEND_URL = (import.meta.env.WXT_BACKEND_URL as string | undefined) || 'http://localhost:3000';
const DEV_SECRET = import.meta.env.WXT_DEV_AUTH_SECRET as string | undefined;

async function googleToken(interactive: boolean): Promise<string | null> {
  if (DEV_SECRET) return `dev.${DEV_SECRET}`;
  try {
    const res = await browser.identity.getAuthToken({ interactive });
    return res?.token ?? null;
  } catch {
    return null; // not signed in, or the user closed Google's window
  }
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
    // Chrome's cached token may have been revoked: drop it and try once more.
    if (res.status === 401 && attempt === 0 && !DEV_SECRET) {
      await browser.identity.removeCachedAuthToken({ token }).catch(() => {});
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
  const token = await googleToken(false);
  if (!token) return;
  await browser.identity.removeCachedAuthToken({ token }).catch(() => {});
  // Also revoke it, so the next sign-in shows Google's account picker again.
  await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => {});
}
