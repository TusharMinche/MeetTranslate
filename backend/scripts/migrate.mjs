// Applies db/schema.sql (idempotent). Usage: pnpm db:migrate
import { readFileSync } from 'node:fs';
import postgres from 'postgres';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set (backend/.env.local).');
const sql = postgres(process.env.DATABASE_URL, { prepare: false, onnotice: () => {} });
await sql.unsafe(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
console.log('schema applied');
await sql.end();
