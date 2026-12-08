import postgres from 'postgres';
import { env } from './env';

/**
 * One pool per server instance. `prepare: false` because Neon's pooled URL
 * goes through PgBouncer in transaction mode, which can't keep prepared
 * statements. Kept on globalThis so Next's dev hot-reload doesn't open a new
 * pool on every edit.
 */
const g = globalThis as unknown as { __sql?: postgres.Sql };
export function db(): postgres.Sql {
  g.__sql ??= postgres(env.databaseUrl(), { prepare: false, max: 5, idle_timeout: 20 });
  return g.__sql;
}
