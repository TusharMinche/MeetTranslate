import type postgres from 'postgres';
import { db } from './db';
import { env } from './env';

export type Dir = 'out' | 'in';

/** Longest slot one token covers. The extension renews before it runs out. */
export const LEASE_MINUTES = 30;

/**
 * Minutes used today (UTC), counting open leases only up to now. Each
 * direction counts on its own, so a call translated both ways uses 2 min per
 * minute.
 */
export async function minutesUsed(sql: postgres.Sql | postgres.TransactionSql, userId: number): Promise<number> {
  const [row] = await sql<{ seconds: number | null }[]>`
    select sum(extract(epoch from (least(ends_at, now()) - started_at)))::float as seconds
    from leases
    where user_id = ${userId} and started_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'`;
  return (row?.seconds ?? 0) / 60;
}

/**
 * Starts a lease for one direction, ending the user's previous open lease in
 * that direction (a new token replaces the old session: a renewal, a voice
 * change or a restart). Returns null when today's minutes are used up.
 * Runs in a transaction that locks the user row, so two directions starting
 * at once can't both squeeze past the limit.
 */
export async function startLease(userId: number, dir: Dir, target: string) {
  return db().begin(async (tx) => {
    await tx`select id from users where id = ${userId} for update`;
    await tx`update leases set ends_at = now() where user_id = ${userId} and dir = ${dir} and ends_at > now()`;
    const used = await minutesUsed(tx, userId);
    const limit = env.dailyMinutes();
    const left = limit - used;
    if (left < 1) return { lease: null, used, limit };
    const minutes = Math.min(LEASE_MINUTES, Math.floor(left));
    const [lease] = await tx<{ id: string; ends_at: Date }[]>`
      insert into leases (user_id, dir, target, ends_at)
      values (${userId}, ${dir}, ${target}, now() + ${`${minutes} minutes`}::interval)
      returning id, ends_at`;
    return { lease: lease!, used, limit };
  });
}

/** Stop charging: the extension ended this direction. */
export async function endLease(userId: number, dir: Dir) {
  await db()`update leases set ends_at = now() where user_id = ${userId} and dir = ${dir} and ends_at > now()`;
}
