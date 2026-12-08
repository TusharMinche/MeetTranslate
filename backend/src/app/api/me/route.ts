import { requireUser } from '@/lib/auth';
import { db } from '@/lib/db';
import { env } from '@/lib/env';
import { handle } from '@/lib/http';
import { minutesUsed } from '@/lib/usage';

export const runtime = 'nodejs';

/** GET /api/me → { email, usedMinutes, limitMinutes } for the side panel. */
export function GET(req: Request) {
  return handle(async () => {
    const user = await requireUser(req);
    return {
      email: user.email,
      usedMinutes: Math.round(await minutesUsed(db(), user.id)),
      limitMinutes: env.dailyMinutes(),
    };
  });
}
