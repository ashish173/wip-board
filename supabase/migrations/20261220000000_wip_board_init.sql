-- WIP Board: per-user notes and settings, synced from an offline-first client.
-- Conflict rule: last write wins on the client timestamp `updated_at` (ms since epoch).
-- `server_updated_at` is set by the server on every accepted write and is the pull cursor.

create table if not exists public.wip_notes (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title text not null default '' check (char_length(title) <= 200),
  body text not null default '',
  status text not null default 'waiting'
    check (status in ('waiting', 'inprocess', 'help', 'done', 'later')),
  priority smallint not null default 2 check (priority between 1 and 3),
  color text not null default 'yellow',
  full_kit boolean not null default false,
  due_date date,
  tag text,
  help text,
  created_at timestamptz not null default now(),
  entered_at timestamptz not null default now(),
  completed_at timestamptz,
  deleted boolean not null default false,
  updated_at bigint not null,
  server_updated_at timestamptz not null default now()
);

create index if not exists wip_notes_user_sync_idx
  on public.wip_notes (user_id, server_updated_at);

create table if not exists public.wip_settings (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  wip_limit integer not null default 5 check (wip_limit between 1 and 50),
  updated_at bigint not null,
  server_updated_at timestamptz not null default now()
);

-- Keep the newest client write; stamp the server time on every accepted write.
create or replace function public.wip_lww_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if new.updated_at < old.updated_at then
      return old;            -- stale write from another device: keep what we have
    end if;
    new.user_id := old.user_id;  -- rows can never change owner
  end if;
  new.server_updated_at := clock_timestamp();
  return new;
end;
$$;

drop trigger if exists wip_notes_lww on public.wip_notes;
create trigger wip_notes_lww
  before insert or update on public.wip_notes
  for each row execute function public.wip_lww_guard();

drop trigger if exists wip_settings_lww on public.wip_settings;
create trigger wip_settings_lww
  before insert or update on public.wip_settings
  for each row execute function public.wip_lww_guard();

-- Row level security: each signed-in user sees and writes only their own board.
alter table public.wip_notes enable row level security;
alter table public.wip_settings enable row level security;

drop policy if exists "own notes select" on public.wip_notes;
drop policy if exists "own notes insert" on public.wip_notes;
drop policy if exists "own notes update" on public.wip_notes;
drop policy if exists "own notes delete" on public.wip_notes;
create policy "own notes select" on public.wip_notes
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "own notes insert" on public.wip_notes
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "own notes update" on public.wip_notes
  for update to authenticated using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
create policy "own notes delete" on public.wip_notes
  for delete to authenticated using ((select auth.uid()) = user_id);

drop policy if exists "own settings select" on public.wip_settings;
drop policy if exists "own settings insert" on public.wip_settings;
drop policy if exists "own settings update" on public.wip_settings;
create policy "own settings select" on public.wip_settings
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "own settings insert" on public.wip_settings
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "own settings update" on public.wip_settings
  for update to authenticated using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

revoke all on public.wip_notes from anon;
revoke all on public.wip_settings from anon;
grant select, insert, update, delete on public.wip_notes to authenticated;
grant select, insert, update on public.wip_settings to authenticated;

-- Live updates between devices.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'wip_notes'
  ) then
    alter publication supabase_realtime add table public.wip_notes;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'wip_settings'
  ) then
    alter publication supabase_realtime add table public.wip_settings;
  end if;
end $$;
