import { requireUser } from '@/lib/auth';
import { MODEL, mintToken } from '@/lib/gemini';
import { ApiError, handle } from '@/lib/http';
import { startLease, type Dir } from '@/lib/usage';

export const runtime = 'nodejs';

/**
 * POST /api/session  { dir: "out" | "in", target: "mr", voice: "achird" }
 * → { token, model, expiresAt, usedMinutes, limitMinutes }
 *
 * Called when a direction starts, on each renewal (before `expiresAt`) and
 * when the voice changes. The token only opens Gemini Live translate
 * sessions into `target` with `voice`, until `expiresAt`.
 */
export function POST(req: Request) {
  return handle(async () => {
    const user = await requireUser(req);
    const body = (await req.json().catch(() => null)) as { dir?: string; target?: string; voice?: string } | null;
    const dir = body?.dir;
    const target = body?.target ?? '';
    const voice = body?.voice ?? '';
    if (dir !== 'out' && dir !== 'in') throw new ApiError(400, 'bad-request', 'dir must be "out" or "in".');
    // BCP-47 like "mr", "pt-BR", "zh-Hans"; Gemini rejects codes it doesn't support.
    if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$/.test(target)) throw new ApiError(400, 'bad-request', 'Unknown language code.');
    if (!/^[a-z0-9-]{2,40}$/i.test(voice)) throw new ApiError(400, 'bad-request', 'Unknown voice.');

    const { lease, used, limit } = await startLease(user.id, dir as Dir, target);
    if (!lease) throw new ApiError(429, 'limit', `You've used today's ${limit} free minutes. They reset at midnight UTC.`);
    const token = await mintToken(target, voice, lease.ends_at);
    return {
      token,
      model: MODEL,
      expiresAt: lease.ends_at.getTime(),
      usedMinutes: Math.round(used),
      limitMinutes: limit,
    };
  });
}
