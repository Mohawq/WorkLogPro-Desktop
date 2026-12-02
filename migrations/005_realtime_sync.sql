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
-- NOT needed (verified against the live schema on 2026-11-29):
--   * shifts.break_start / shifts.total_break_ms — already exist, and
--     upsert_shift already takes p_break_start / p_total_break_ms.
--   * REPLICA IDENTITY FULL — the app's deletes are soft (an UPDATE that
--     sets deleted_at, whose realtime payload carries the full new row).
--     The only hard DELETEs come from the 7-day pg_cron purge, which the
--     client deliberately ignores.
--   * Any change to the upsert_* RPCs — the trigger below sets
--     server_updated_at on every insert/update, whatever wrote the row.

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

-- Check afterwards (expect 5 rows):
--   select tablename from pg_publication_tables
--   where pubname = 'supabase_realtime' and schemaname = 'public';
