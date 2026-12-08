import { requireUser } from '@/lib/auth';
import { ApiError, handle } from '@/lib/http';
import { endLease } from '@/lib/usage';

export const runtime = 'nodejs';

/** POST /api/session/end  { dir } → stop charging for that direction. */
export function POST(req: Request) {
  return handle(async () => {
    const user = await requireUser(req);
    const body = (await req.json().catch(() => null)) as { dir?: string } | null;
    if (body?.dir !== 'out' && body?.dir !== 'in') throw new ApiError(400, 'bad-request', 'dir must be "out" or "in".');
    await endLease(user.id, body.dir);
    return { ok: true };
  });
}
