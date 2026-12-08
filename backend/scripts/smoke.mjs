// End-to-end check of the running backend (pnpm dev in another terminal):
//   pnpm smoke                (BASE_URL defaults to http://localhost:3000)
// Uses the dev sign-in (DEV_AUTH_SECRET), so it never touches a real Google account.
// It also opens a real Gemini session with a minted token, to prove the lock works.
import { readFileSync } from 'node:fs';
import { GoogleGenAI, Modality } from '@google/genai';
import postgres from 'postgres';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const auth = { authorization: `Bearer dev.${process.env.DEV_AUTH_SECRET}` };
const sql = postgres(process.env.DATABASE_URL, { prepare: false });
let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? `  ${extra}` : ''}`);
  if (!ok) failed++;
};
const call = async (path, body, headers = auth) => {
  const res = await fetch(BASE + path, {
    method: body ? 'POST' : 'GET',
    headers: { ...headers, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
};

// Fresh day for the dev user.
await sql`delete from leases where user_id in (select id from users where google_sub = 'dev')`;

let r = await call('/api/me', null, {});
check('no token → 401', r.status === 401 && r.json.code === 'unauthorized');
r = await call('/api/me', null, { authorization: 'Bearer ya29.not-a-real-token' });
check('fake Google token → 401', r.status === 401, r.json.error);
r = await call('/api/me');
check('me', r.status === 200 && r.json.email === 'dev@localhost' && r.json.usedMinutes === 0, JSON.stringify(r.json));
r = await call('/api/session', { dir: 'sideways', target: 'de', voice: 'achird' });
check('bad dir → 400', r.status === 400);
r = await call('/api/session', { dir: 'out', target: 'de; drop table', voice: 'achird' });
check('bad language → 400', r.status === 400);

const t0 = Date.now();
const out = await call('/api/session', { dir: 'out', target: 'de', voice: 'achird' });
const mintMs = Date.now() - t0;
check('session out', out.status === 200 && out.json.token?.startsWith('auth_tokens/'), `${mintMs} ms, expires in ${Math.round((out.json.expiresAt - Date.now()) / 60000)} min`);
r = await call('/api/session', { dir: 'in', target: 'mr', voice: 'achird' });
check('session in', r.status === 200);
r = await call('/api/session', { dir: 'out', target: 'de', voice: 'kore' });
check('renewal (voice change) → new token', r.status === 200 && r.json.token !== out.json.token);
const open = await sql`select dir, count(*)::int as n from leases l join users u on u.id = l.user_id
  where u.google_sub = 'dev' and ends_at > now() group by dir order by dir`;
check('one open lease per direction', JSON.stringify(open) === '[{"dir":"in","n":1},{"dir":"out","n":1}]', JSON.stringify(open));
r = await call('/api/session/end', { dir: 'in' });
check('end in', r.status === 200);

// The token: translates English into the locked language even if the client asks for another.
{
  const pcm = readFileSync(new URL('../../extension/.output/e2e/en16.wav', import.meta.url)).subarray(44);
  const ai = new GoogleGenAI({ apiKey: out.json.token, httpOptions: { apiVersion: 'v1beta' } });
  let said = '';
  const s = await ai.live.connect({
    model: out.json.model,
    config: {
      responseModalities: [Modality.AUDIO],
      outputAudioTranscription: {},
      translationConfig: { targetLanguageCode: 'fr', echoTargetLanguage: false }, // ignored: token locks "de"
    },
    callbacks: { onmessage: (m) => (said += m.serverContent?.outputTranscription?.text ?? '') },
  });
  for (let i = 0; i < 4 * 32000; i += 3200) {
    s.sendRealtimeInput({ audio: { data: pcm.subarray(i, i + 3200).toString('base64'), mimeType: 'audio/pcm;rate=16000' } });
    await new Promise((res) => setTimeout(res, 100));
  }
  for (let i = 0; i < 40; i++) {
    s.sendRealtimeInput({ audio: { data: Buffer.alloc(3200).toString('base64'), mimeType: 'audio/pcm;rate=16000' } });
    await new Promise((res) => setTimeout(res, 100));
  }
  s.close();
  check('token is locked to German', /\b(Sie|Ihren|können|Bildschirm)\b/.test(said), JSON.stringify(said.trim()));
}

// Daily limit: pretend the user already translated 59.5 minutes today.
const [{ id }] = await sql`select id from users where google_sub = 'dev'`;
await sql`delete from leases where user_id = ${id}`;
await sql`insert into leases (user_id, dir, target, started_at, ends_at) values (${id}, 'out', 'de', now() - interval '59.5 minutes', now())`;
r = await call('/api/session', { dir: 'out', target: 'de', voice: 'achird' });
check('over the limit → 429', r.status === 429 && r.json.code === 'limit', r.json.error);
await sql`update leases set started_at = now() - interval '50 minutes' where user_id = ${id}`;
r = await call('/api/session', { dir: 'out', target: 'de', voice: 'achird' });
const mins = Math.round((r.json.expiresAt - Date.now()) / 60000);
check('lease shrinks to the minutes left', r.status === 200 && mins === 10, `${mins} min`);
await sql`delete from leases where user_id = ${id}`;

await sql.end();
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
