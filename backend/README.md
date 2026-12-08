# MeetTranslate backend

Next.js (route handlers only) that keeps the Gemini API key server-side. It signs users in with their Google token, enforces free minutes per day in Postgres, and mints short-lived Gemini tokens locked to one language and voice. Design, endpoints and setup: the main [README](../README.md#backend-sign-in-and-minutes-step-3).

| File | Does |
|---|---|
| `src/app/api/session/route.ts` | Start or renew a time slot, return a Gemini token |
| `src/app/api/session/end/route.ts` | End a slot (stop charging) |
| `src/app/api/me/route.ts` | Email and today's minutes |
| `src/lib/auth.ts` | Google access token → user (checks it was issued to our OAuth client) |
| `src/lib/usage.ts` | Slots ("leases") and the daily limit |
| `src/lib/gemini.ts` | Locked ephemeral tokens |
| `db/schema.sql` | Tables (`pnpm db:migrate`) |
| `scripts/smoke.mjs` | `pnpm smoke`: 13 checks against a running server |

Deploying to Vercel (later): import the repo with root directory `backend`, set the variables from `.env.example` (Neon pooled URL for `DATABASE_URL`, leave `DEV_AUTH_SECRET` unset), run `pnpm db:migrate` once against Neon, then set the extension's `WXT_BACKEND_URL` to the deployment URL.
