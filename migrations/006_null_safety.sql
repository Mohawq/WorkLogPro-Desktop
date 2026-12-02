-- 006_null_safety.sql
--
-- AUDIT RECORD ONLY. Run by hand in the Supabase SQL Editor. One
-- transaction, idempotent (safe to re-run), and it stops with nothing
-- applied on anything unexpected. Function sources aren't in this repo,
-- so every change is patched into the LIVE definition (pg_get_functiondef)
-- and re-checked afterwards.
--
-- 1. project_id = excluded.project_id
--      -> project_id = coalesce(excluded.project_id, <table>.project_id)
--    in upsert_shift / upsert_expense / upsert_invoice, so a push that
--    carries a null project id can never orphan an existing row. (The
--    client also stops sending those — core/sync.js's pushOneOp() now
--    keeps such an op queued instead. This is the server-side half.)
--
-- 2. upsert_user_settings (SECURITY DEFINER, WHERE has only the
--    updated_at check). Checked, not blindly changed:
--      * no parameter can carry a user id (the row's user comes only
--        from the function body),
--      * the INSERT uses auth.uid() for user_id,
--      * the ON CONFLICT target is (user_id), directly or via a
--        constraint whose only column is user_id.
--    If all three hold, the conflicting row can only ever be the caller's
--    own row, so the WHERE needs no user check: reported, left alone. If
--    any fails, "and <table>.user_id = auth.uid()" is added to the WHERE,
--    but only if that WHERE is exactly the single updated_at comparison
--    described; anything else stops for a human look.
--
-- Deliberately NOT changed:
--   * created_at — in no SET list (verified via check (c) after 005).
--   * upsert_project's name / hourly_rate — the client can't send null:
--     projectToParams() sends record.name (always set; an undefined key is
--     dropped by JSON and the call then fails loudly with PGRST202 rather
--     than writing null) and Number(hourlyRate) || 0 (never null).
--   * user_settings business_name / signature_image, shifts.notes,
--     clock_out, break_start — null there is intentional (cleared value).

begin;

-- 1. project_id never erased by a null push -----------------------------

do $$
declare
  spec record;
  n int;
  fn regprocedure;
  def text;
  m text[];
  target_ref text;
begin
  for spec in
    select * from (values
      ('upsert_shift', 'shifts'),
      ('upsert_expense', 'expenses'),
      ('upsert_invoice', 'invoices')
    ) as v(fname, tname)
  loop
    select count(*) into n
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public' and p.proname = spec.fname;
    if n <> 1 then
      raise exception '% has % overloads (expected 1) — nothing was changed.', spec.fname, n;
    end if;

    select p.oid::regprocedure into fn
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public' and p.proname = spec.fname;

    def := pg_get_functiondef(fn);

    if def ~* 'coalesce\s*\(\s*excluded\.project_id' then
      raise notice '% already preserves project_id — skipping.', spec.fname;
      continue;
    end if;

    if def !~* '\mproject_id\s*=\s*excluded\.project_id' then
      raise exception '% has no "project_id = excluded.project_id" to patch — review it by hand; nothing was changed.', spec.fname;
    end if;

    -- Refer to the existing row the way the INSERT names it.
    m := regexp_match(def, 'insert\s+into\s+((?:public\.)?' || spec.tname || ')(?:\s+(?:as\s+)?(\w+))?', 'i');
    if m is null then
      raise exception 'could not find "INSERT INTO %" in % — nothing was changed.', spec.tname, spec.fname;
    end if;
    target_ref := m[1];
    if m[2] is not null and lower(m[2]) not in ('values', 'select', 'default', 'overriding', 'on') then
      target_ref := m[2];
    end if;

    def := regexp_replace(
      def,
      '\mproject_id\s*=\s*excluded\.project_id',
      'project_id = coalesce(excluded.project_id, ' || target_ref || '.project_id)',
      'gi'
    );
    execute def; -- CREATE OR REPLACE: keeps owner, grants, SECURITY DEFINER, search_path

    if pg_get_functiondef(fn) !~* 'coalesce\s*\(\s*excluded\.project_id' then
      raise exception '% patch did not take effect — rolled back.', spec.fname;
    end if;
    raise notice '% patched: project_id = coalesce(excluded.project_id, %.project_id)', spec.fname, target_ref;
  end loop;
end;
$$;

-- 2. upsert_user_settings ownership check -------------------------------

do $$
declare
  n int;
  fn regprocedure;
  args text;
  def text;
  conflict_cols text;
  m text[];
  safe_args boolean;
  safe_insert boolean;
  safe_target boolean;
begin
  select count(*) into n
  from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public' and p.proname = 'upsert_user_settings';
  if n <> 1 then
    raise exception 'upsert_user_settings has % overloads (expected 1) — nothing was changed.', n;
  end if;

  select p.oid::regprocedure into fn
  from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public' and p.proname = 'upsert_user_settings';

  args := pg_get_function_arguments(fn);
  def := pg_get_functiondef(fn);

  -- (a) No parameter can carry a user id.
  safe_args := args !~* 'user|uid|owner';

  -- (b) The INSERT takes user_id from auth.uid().
  safe_insert := def ~* 'insert\s+into[\s\S]*auth\.uid\s*\(\s*\)';

  -- (c) ON CONFLICT targets exactly (user_id), directly or via a
  --     constraint whose only column is user_id.
  if def ~* 'on\s+conflict\s*\(\s*user_id\s*\)' then
    conflict_cols := 'user_id';
  else
    m := regexp_match(def, 'on\s+conflict\s+on\s+constraint\s+"?(\w+)"?', 'i');
    if m is not null then
      select string_agg(a.attname, ',' order by a.attname) into conflict_cols
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
      where c.conrelid = 'public.user_settings'::regclass and c.conname = m[1];
    end if;
  end if;
  safe_target := conflict_cols = 'user_id';

  raise notice 'upsert_user_settings findings: arguments (%) carry no user id: %; insert uses auth.uid(): %; ON CONFLICT target is (user_id): % (found: %)',
    args, safe_args, safe_insert, safe_target, coalesce(conflict_cols, 'unrecognized');

  if def ~* 'user_id\s*=\s*auth\.uid\s*\(\s*\)' and def ~* 'do\s+update[\s\S]*where[\s\S]*user_id\s*=\s*auth\.uid' then
    raise notice 'upsert_user_settings already checks user_id = auth.uid() in its WHERE — nothing to change.';
  elsif safe_args and safe_insert and safe_target then
    raise notice 'upsert_user_settings is safe as is: the conflicting row can only be the caller''s own (user_id comes from auth.uid() and is the conflict key). Left unchanged.';
  else
    -- Only patch the exact shape described: WHERE <ref>.updated_at < excluded.updated_at
    m := regexp_match(def, '(do\s+update\s+set[\s\S]*?\swhere\s+)((\w+)\.updated_at\s*<\s*excluded\.updated_at)\s*(;|\)|returning)', 'i');
    if m is null then
      raise exception 'upsert_user_settings is not provably owner-scoped and its WHERE is not the single updated_at comparison expected — review by hand; nothing was changed.';
    end if;
    def := regexp_replace(
      def,
      '(do\s+update\s+set[\s\S]*?\swhere\s+)(\w+)\.updated_at\s*<\s*excluded\.updated_at',
      '\1(\2.updated_at < excluded.updated_at) and \2.user_id = auth.uid()',
      'i'
    );
    execute def;
    if pg_get_functiondef(fn) !~* 'and\s+\w+\.user_id\s*=\s*auth\.uid\s*\(\s*\)' then
      raise exception 'upsert_user_settings patch did not take effect — rolled back.';
    end if;
    raise notice 'upsert_user_settings patched: WHERE now also requires user_id = auth.uid().';
  end if;
end;
$$;

commit;

notify pgrst, 'reload schema';

-- Checks afterwards (read-only):
--
-- (a) project_id is coalesced in all three — expect 3 rows, all true:
--   select p.proname, pg_get_functiondef(p.oid) ~* 'coalesce\s*\(\s*excluded\.project_id' as preserves_project_id
--   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname in ('upsert_shift','upsert_expense','upsert_invoice');
--
-- (b) Still one overload per sync RPC:
--   select p.proname, count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname like 'upsert\_%' group by 1 order by 1;
