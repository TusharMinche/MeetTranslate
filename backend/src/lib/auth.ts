import { createHash } from 'node:crypto';
import { db } from './db';
import { env } from './env';
import { ApiError } from './http';

export interface User {
  id: number;
  email: string;
}

/**
 * Who is calling? The extension signs in with chrome.identity.launchWebAuthFlow,
 * which gives a Google *access token*, and sends it as a Bearer token.
 *
 * Checking it: Google's tokeninfo endpoint says which OAuth client the token
 * was issued to (`aud`). We only accept our own extension's client id;
 * otherwise any Google token from any other app would work here ("confused
 * deputy"). Results are cached for a few minutes so a reconnect doesn't pay
 * for an extra round trip to Google.
 */
const CACHE_MS = 5 * 60_000;
const cache = new Map<string, { user: User; until: number }>();

export async function requireUser(req: Request): Promise<User> {
  const auth = req.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) throw new ApiError(401, 'unauthorized', 'Sign in with Google first.');

  const key = createHash('sha256').update(token).digest('hex');
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.user;

  const { sub, email } = await identify(token);
  const [row] = await db()<User[]>`
    insert into users (google_sub, email) values (${sub}, ${email})
    on conflict (google_sub) do update set email = excluded.email
    returning id, email`;
  const user = row!;
  cache.set(key, { user, until: Date.now() + CACHE_MS });
  if (cache.size > 1000) cache.delete(cache.keys().next().value!);
  return user;
}

async function identify(token: string): Promise<{ sub: string; email: string }> {
  const dev = env.devAuthSecret();
  if (dev && token === `dev.${dev}`) return { sub: 'dev', email: 'dev@localhost' };

  // POST keeps the token out of URLs (and so out of access logs).
  const res = await fetch('https://oauth2.googleapis.com/tokeninfo', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ access_token: token }),
  });
  if (!res.ok) throw new ApiError(401, 'unauthorized', 'Your Google sign-in expired. Sign in again.');
  const info = (await res.json()) as { aud?: string; azp?: string; sub?: string; email?: string; email_verified?: string };
  const clientId = env.googleClientId();
  if (info.aud !== clientId && info.azp !== clientId) throw new ApiError(401, 'unauthorized', 'This token was not issued to MeetTranslate.');
  if (!info.sub || !info.email || info.email_verified !== 'true') {
    throw new ApiError(401, 'unauthorized', 'Google did not share a verified email. Sign in again.');
  }
  return { sub: info.sub, email: info.email };
}
