-- 005_realtime_sync.sql
--
-- AUDIT RECORD ONLY. Run by hand in the Supabase SQL Editor; this file is
-- not applied automatically by anything. Idempotent — safe to re-run.
--
-- Supports the realtime/instant-push sync in core/sync.js:
--
--   1. supabase_realtime publication membership for all five synced
--      tables. Without it, startRealtime()'s channel subscribes fine but
--      never receives a single postgres_changes event — sync then falls
--      back to instant push + resume/focus pulls + a 30s foreground poll
--      (still works, just not within ~1s while both devices sit open).
--
--   2. A server-maintained server_updated_at column + index on the four
--      cursor-pulled tables. updated_at is CLIENT-supplied (needed for
--      last-write-wins), so it can't order rows by arrival: a row pushed
--      late, or from a device whose clock is behind, could land behind a
--      cursor another device had already advanced past and never be
--      pulled. pullChanges() cursors on server_updated_at when this column
--      exists (auto-detected, no client change needed after applying), and
--      falls back to updated_at with a 15-minute overlap window until then.
--      Existing rows are backfilled with now(), so every device re-pulls
--      everything once after this runs — harmless, LWW makes it a no-op.
--
--   3. upsert_shift cleanup (section 0b):
--      a. Drops the stale 11-arg overload (pre-hourly_rate). With both
--         overloads present, any call that omits p_hourly_rate is
--         ambiguous (PostgREST PGRST203, confirmed live 2026-12-02). The
--         client always sends all 12 named params (core/sync.js's
--         shiftToParams() sets p_hourly_rate to null or a number, never
--         undefined), so it only ever resolves to the 12-arg version.
--      b. hourly_rate = excluded.hourly_rate
--           -> hourly_rate = coalesce(excluded.hourly_rate, <shifts>.hourly_rate)
--         so a push carrying a null rate (an active shift, a restored
--         conflict shift, a stale client) can never erase a stored
--         historical rate. Same rate-corruption class as commit 53caeed.
--         Patched in place from the live definition (pg_get_functiondef),
--         since the function's source isn't in this repo; aborts if the
--         expected text isn't found rather than guessing.
--
-- Atomic: wrapped in BEGIN/COMMIT, so any failed check leaves nothing
-- half-applied.
--
-- NOT needed (verified against the live schema on 2026-11-29):
--   * shifts.break_start / shifts.total_break_ms — already exist, and
--     upsert_shift already takes p_break_start / p_total_break_ms.
--   * REPLICA IDENTITY FULL — the app's deletes are soft (an UPDATE that
--     sets deleted_at, whose realtime payload carries the full new row).
--     The only hard DELETEs come from the 7-day pg_cron purge, which the
--     client deliberately ignores.
--   * Any upsert_* RPC change for server_updated_at — the trigger below
--     sets it on every insert/update, whatever wrote the row. (The only
--     RPC change is section 0b's upsert_shift cleanup.)

begin;

-- 0. Safety check --------------------------------------------------------
-- The upsert_* RPCs' definitions aren't in this repo. If one is declared
-- RETURNS TABLE(...) with an explicit column list and returns rows via
-- RETURNING * / SELECT *, adding a column below would make every push fail
-- ("structure of query does not match function result type"). RETURNS
-- SETOF <table> adapts automatically and is fine. Abort before changing
-- anything if the shape needs a human look.
do $$
declare
  r record;
begin
  for r in
    select p.proname, pg_get_function_result(p.oid) as res
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('upsert_project', 'upsert_shift', 'upsert_expense', 'upsert_invoice')
  loop
    if r.res ilike 'TABLE(%' then
      raise exception
        '% returns an explicit column list (%) — review it before adding server_updated_at. Nothing was changed.',
        r.proname, r.res;
    end if;
  end loop;
end;
$$;

-- 0b. upsert_shift: one overload, rate never erased by a null push ------

drop function if exists public.upsert_shift(
  uuid, uuid, text, timestamptz, timestamptz, timestamptz,
  bigint, text, timestamptz, timestamptz, timestamptz
);

do $$
declare
  n int;
  fn regprocedure;
  def text;
  m text[];
  target_ref text;
begin
  select count(*) into n
  from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public' and p.proname = 'upsert_shift';
  if n <> 1 then
    raise exception 'expected exactly 1 upsert_shift overload after the drop, found % — the old one''s signature may differ; nothing was changed.', n;
  end if;

  select p.oid::regprocedure into fn
  from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public' and p.proname = 'upsert_shift';

  if pg_get_function_arguments(fn) !~* 'p_hourly_rate' then
    raise exception 'the remaining upsert_shift (%) has no p_hourly_rate parameter — nothing was changed.', fn;
  end if;

  def := pg_get_functiondef(fn);

  if def ~* 'coalesce\s*\(\s*excluded\.hourly_rate' then
    raise notice 'upsert_shift already preserves hourly_rate — skipping (idempotent re-run).';
  elsif def ~* 'hourly_rate\s*=\s*excluded\.hourly_rate' then
    -- Reference the existing row the same way the INSERT names it: its
    -- alias if it has one (INSERT INTO public.shifts AS s ...), else the
    -- table name exactly as written.
    m := regexp_match(def, 'insert\s+into\s+((?:public\.)?shifts)(?:\s+(?:as\s+)?(\w+))?', 'i');
    if m is null then
      raise exception 'could not find "INSERT INTO shifts" in upsert_shift — nothing was changed.';
    end if;
    target_ref := m[1];
    if m[2] is not null and lower(m[2]) not in ('values', 'select', 'default', 'overriding', 'on') then
      target_ref := m[2];
    end if;

    def := regexp_replace(
      def,
      'hourly_rate\s*=\s*excluded\.hourly_rate',
      'hourly_rate = coalesce(excluded.hourly_rate, ' || target_ref || '.hourly_rate)',
      'gi'
    );
    execute def; -- CREATE OR REPLACE: keeps owner, grants, SECURITY DEFINER, search_path

    if pg_get_functiondef(fn) !~* 'coalesce\s*\(\s*excluded\.hourly_rate' then
      raise exception 'upsert_shift patch did not take effect — rolled back.';
    end if;
    raise notice 'upsert_shift patched: hourly_rate = coalesce(excluded.hourly_rate, %.hourly_rate)', target_ref;
  else
    raise exception 'upsert_shift has no "hourly_rate = excluded.hourly_rate" assignment to patch — review it by hand; nothing was changed.';
  end if;
end;
$$;

-- 1. server_updated_at ---------------------------------------------------

create or replace function public.set_server_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.server_updated_at := now();
  return new;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array['projects', 'shifts', 'expenses', 'invoices'] loop
    execute format(
      'alter table public.%I add column if not exists server_updated_at timestamptz not null default now()',
      t
    );
    execute format('drop trigger if exists %I on public.%I', t || '_set_server_updated_at', t);
    execute format(
      'create trigger %I before insert or update on public.%I for each row execute function public.set_server_updated_at()',
      t || '_set_server_updated_at', t
    );
    execute format(
      'create index if not exists %I on public.%I (user_id, server_updated_at)',
      t || '_user_server_updated_idx', t
    );
  end loop;
end;
$$;

-- 2. Realtime publication ------------------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array['projects', 'shifts', 'expenses', 'invoices', 'user_settings'] loop
    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end;
$$;

commit;

-- Make PostgREST forget the dropped overload right away.
notify pgrst, 'reload schema';

-- Checks afterwards (read-only):
--
-- (a) Realtime publication — expect 5 rows:
--   select tablename from pg_publication_tables
--   where pubname = 'supabase_realtime' and schemaname = 'public';
--
-- (b) Every sync RPC overload — expect exactly ONE row per function:
--   select p.proname, pg_get_function_identity_arguments(p.oid) as args
--   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public'
--     and p.proname in ('upsert_project','upsert_shift','upsert_expense',
--                       'upsert_invoice','upsert_user_settings')
--   order by 1, 2;
--
-- (c) The ON CONFLICT ... SET lists, to review null-overwrite behavior:
--   select p.proname, substring(pg_get_functiondef(p.oid) from '(?i)do\s+update\s+set.*') as on_conflict_set
--   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname like 'upsert\_%'
--   order by 1;
