-- MeetTranslate backend schema. Idempotent: `pnpm db:migrate` runs it every time.

create table if not exists users (
  id          serial primary key,
  google_sub  text not null unique,      -- Google's stable user id ("sub")
  email       text not null,
  created_at  timestamptz not null default now()
);

-- A lease is one Gemini token's slot of translation time. Usage is the sum of
-- lease lengths, cut short when the extension ends or replaces the session.
create table if not exists leases (
  id          bigserial primary key,
  user_id     int not null references users(id) on delete cascade,
  dir         text not null check (dir in ('out', 'in')),
  target      text not null,
  started_at  timestamptz not null default now(),
  ends_at     timestamptz not null
);
create index if not exists leases_user_started on leases (user_id, started_at desc);
