# Token backend (step 3, not built yet)

A tiny service (planned: Next.js route handlers on Vercel) that keeps the Gemini API key server-side, signs users in and mints single-use **ephemeral tokens** (`v1beta`, `lockAdditionalFields: []` so the extension can still choose the target language). Pattern to reuse: PrepPilot's `src/server/interview/live.ts`.

Until then the extension reads a dev-only key from `extension/.env.local` (git-ignored) and inlines it into the local build.
