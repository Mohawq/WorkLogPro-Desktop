-- 007_invoice_allow_duplicate_number.sql
--
-- AUDIT RECORD ONLY. Run by hand in the Supabase SQL Editor. One
-- transaction, idempotent (safe to re-run), and it stops with nothing
-- applied on anything unexpected. upsert_invoice's source isn't in this
-- repo, so it is patched from the LIVE definition (pg_get_functiondef) and
-- re-checked afterwards.
--
-- Why: two invoices can legitimately share a number when one was already
-- sent to the client and must not be renumbered (#15 EN and #15 AR,
-- 2026-12-02). The app's "Keep both numbers" action (Sync Conflicts) sets
-- a per-invoice flag; this migration lets the server store such an
-- invoice instead of rejecting it with 23505.
--
-- 1. invoices.allow_duplicate_number boolean NOT NULL DEFAULT false.
--    Every existing row gets false, so nothing changes for them.
--
-- 2. invoices_user_number_idx keeps its columns (user_id, invoice_number)
--    and its existing WHERE (if any), plus "AND NOT allow_duplicate_number".
--    A flagged invoice is exempt from the check; unflagged invoices stay
--    unique among themselves exactly as before. The flag is only ever set
--    by the user, on one invoice at a time. The new index is LOOSER than
--    the old one, so no existing row can break it; the duplicate check
--    below runs anyway and stops if it finds any.
--
-- 3. upsert_invoice gets one new trailing parameter,
--    p_allow_duplicate_number boolean DEFAULT NULL:
--      * INSERT stores coalesce(p_allow_duplicate_number, false);
--      * ON CONFLICT ... SET adds
--          allow_duplicate_number = coalesce(p_allow_duplicate_number, <invoices>.allow_duplicate_number)
--        so a push that doesn't send it (older app builds, and this app for
--        every unflagged invoice) never clears a flag that was set.
--    Everything else is left byte-for-byte as it is, including:
--      * invoice_number is not updated after the first insert (checked:
--        stops if the SET list assigns invoice_number from the push);
--      * project_id = coalesce(excluded.project_id, ...) from 006 (checked:
--        stops if 006 isn't applied).
--    Adding a parameter changes the function's signature, so the new
--    version is created next to the old one, gets the old one's owner and
--    EXECUTE grants, and then the old one is dropped. Exactly one overload
--    remains (no PGRST203 ambiguity).
--
-- The app tolerates this not being applied: it only sends
-- p_allow_duplicate_number for a flagged invoice, and such a push waits
-- in the sync queue (counted as "waiting to sync") until this runs.

begin;

-- 0. Preconditions (nothing changed yet) --------------------------------

do $$
declare
  n int;
  idxdef text;
begin
  select indexdef into idxdef
  from pg_indexes
  where schemaname = 'public' and tablename = 'invoices'
    and indexname = 'invoices_user_number_idx';
  if idxdef is null then
    raise exception 'invoices_user_number_idx not found on public.invoices — nothing was changed.';
  end if;
  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.invoices'::regclass and conname = 'invoices_user_number_idx'
  ) then
    raise exception 'invoices_user_number_idx backs a table CONSTRAINT, not a plain unique index — review by hand; nothing was changed.';
  end if;
  if idxdef !~* '^CREATE UNIQUE INDEX invoices_user_number_idx ON public\.invoices USING btree \(user_id, invoice_number\)( WHERE .+)?$' then
    raise exception 'invoices_user_number_idx has an unexpected definition (%) — nothing was changed.', idxdef;
  end if;

  select count(*) into n
  from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public' and p.proname = 'upsert_invoice';
  if n <> 1 then
    raise exception 'upsert_invoice has % overloads (expected 1) — nothing was changed.', n;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'invoices'
      and column_name = 'allow_duplicate_number'
      and (data_type <> 'boolean' or is_nullable <> 'NO')
  ) then
    raise exception 'invoices.allow_duplicate_number already exists with an unexpected type/nullability — nothing was changed.';
  end if;
end;
$$;

-- 1. Column -------------------------------------------------------------

alter table public.invoices
  add column if not exists allow_duplicate_number boolean not null default false;

-- 2. Unique index exempts flagged invoices ------------------------------

do $$
declare
  idxdef text;
  m text[];
  pred text;
  dupes int;
begin
  select indexdef into idxdef
  from pg_indexes
  where schemaname = 'public' and tablename = 'invoices'
    and indexname = 'invoices_user_number_idx';

  if idxdef ~* 'allow_duplicate_number' then
    raise notice 'invoices_user_number_idx already exempts flagged invoices — skipping. (%)', idxdef;
    return;
  end if;

  m := regexp_match(idxdef, '\sWHERE\s+(.+)$', 'i');
  pred := case
    when m is null then 'not allow_duplicate_number'
    else '(' || m[1] || ') and not allow_duplicate_number'
  end;

  execute format(
    'select count(*) from (select 1 from public.invoices where %s group by user_id, invoice_number having count(*) > 1) d',
    pred
  ) into dupes;
  if dupes > 0 then
    raise exception '% (user, invoice number) pair(s) already have duplicates the new index would reject — nothing was changed.', dupes;
  end if;

  drop index public.invoices_user_number_idx;
  execute format(
    'create unique index invoices_user_number_idx on public.invoices (user_id, invoice_number) where %s',
    pred
  );

  select indexdef into idxdef
  from pg_indexes
  where schemaname = 'public' and tablename = 'invoices'
    and indexname = 'invoices_user_number_idx';
  if idxdef is null or idxdef !~* 'NOT allow_duplicate_number' then
    raise exception 'index rebuild did not take effect (%) — rolled back.', idxdef;
  end if;
  raise notice 'invoices_user_number_idx is now: %', idxdef;
end;
$$;

-- 3. upsert_invoice accepts and stores the flag -------------------------

do $$
declare
  old_fn regprocedure;
  new_fn regprocedure;
  old_owner text;
  old_acl aclitem[];
  old_secdef boolean;
  old_config text[];
  args text;
  def text;
  newdef text;
  set_list text;
  m text[];
  ins_re text := 'insert\s+into\s+((?:public\.)?invoices)(?:\s+(?:as\s+)?(\w+))?\s*\(';
  ins_text text;
  target_ref text;
  col_start int;
  col_end int;
  val_start int;
  val_end int;
  depth int;
  in_quote boolean := false;
  ch text;
  i int;
  g record;
begin
  select p.oid::regprocedure, pg_get_userbyid(p.proowner), p.proacl, p.prosecdef, p.proconfig
    into old_fn, old_owner, old_acl, old_secdef, old_config
  from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public' and p.proname = 'upsert_invoice';

  args := pg_get_function_arguments(old_fn);
  def := pg_get_functiondef(old_fn);

  if args ~* 'p_allow_duplicate_number' then
    if def ~* 'allow_duplicate_number\s*=\s*coalesce\s*\(\s*p_allow_duplicate_number'
       and def ~* 'coalesce\s*\(\s*p_allow_duplicate_number\s*,\s*false\s*\)' then
      raise notice 'upsert_invoice already accepts p_allow_duplicate_number — skipping.';
      return;
    end if;
    raise exception 'upsert_invoice has p_allow_duplicate_number but not the expected body — review by hand; nothing was changed.';
  end if;

  -- Expected shape, checked before touching anything.
  if def ~* 'allow_duplicate_number' then
    raise exception 'upsert_invoice already mentions allow_duplicate_number without the parameter — review by hand; nothing was changed.';
  end if;
  if def !~* 'coalesce\s*\(\s*excluded\.project_id' then
    raise exception 'upsert_invoice does not coalesce project_id — apply 006 first; nothing was changed.';
  end if;
  m := regexp_match(def, 'on\s+conflict[\s\S]*?do\s+update\s+set\s+([\s\S]*?)(?:\swhere\s|returning|;)', 'i');
  if m is null then
    raise exception 'upsert_invoice has no ON CONFLICT ... DO UPDATE SET — review by hand; nothing was changed.';
  end if;
  set_list := m[1];
  if set_list ~* '\minvoice_number\s*=\s*(excluded\.invoice_number|p_invoice_number)' then
    raise exception 'upsert_invoice updates invoice_number on conflict (expected: never after the first insert) — review by hand; nothing was changed.';
  end if;
  select count(*) into i from regexp_matches(def, ins_re, 'gi');
  if i <> 1 then
    raise exception 'expected exactly one INSERT INTO invoices in upsert_invoice, found % — nothing was changed.', i;
  end if;
  select count(*) into i from regexp_matches(def, 'do\s+update\s+set\s+', 'gi');
  if i <> 1 then
    raise exception 'expected exactly one DO UPDATE SET in upsert_invoice, found % — nothing was changed.', i;
  end if;

  -- a. Signature: one new trailing parameter.
  if position(('upsert_invoice(' || args || ')') in def) = 0 then
    raise exception 'could not find the argument list in upsert_invoice''s definition — nothing was changed.';
  end if;
  newdef := replace(
    def,
    'upsert_invoice(' || args || ')',
    'upsert_invoice(' || args || ', p_allow_duplicate_number boolean DEFAULT NULL)'
  );

  -- b. INSERT column list + VALUES list.
  m := regexp_match(newdef, '(' || ins_re || ')', 'i');
  ins_text := m[1];
  target_ref := m[2];
  if m[3] is not null and lower(m[3]) not in ('values', 'select', 'default', 'overriding', 'on') then
    target_ref := m[3];
  end if;
  col_start := position(ins_text in newdef) + length(ins_text);
  col_end := col_start + position(')' in substr(newdef, col_start)) - 1;
  if substr(newdef, col_start, col_end - col_start) ~ '[()]' then
    raise exception 'unexpected INSERT column list in upsert_invoice — nothing was changed.';
  end if;
  m := regexp_match(substr(newdef, col_end), '^\)\s*values\s*\(', 'i');
  if m is null then
    raise exception 'upsert_invoice''s INSERT is not "(...) VALUES (...)" — review by hand; nothing was changed.';
  end if;
  val_start := col_end + length(m[1]);
  depth := 1;
  i := val_start;
  while i <= length(newdef) loop
    ch := substr(newdef, i, 1);
    if ch = '''' then
      in_quote := not in_quote;
    elsif not in_quote then
      if ch = '(' then depth := depth + 1;
      elsif ch = ')' then
        depth := depth - 1;
        if depth = 0 then exit; end if;
      end if;
    end if;
    i := i + 1;
  end loop;
  if depth <> 0 then
    raise exception 'could not find the end of upsert_invoice''s VALUES list — nothing was changed.';
  end if;
  val_end := i;
  if substr(newdef, val_end + 1) ~ '^\s*,' then
    raise exception 'upsert_invoice inserts more than one VALUES row — review by hand; nothing was changed.';
  end if;
  -- Later position first, so the earlier offsets stay valid.
  newdef := left(newdef, val_end - 1) || ', coalesce(p_allow_duplicate_number, false)' || substr(newdef, val_end);
  newdef := left(newdef, col_end - 1) || ', allow_duplicate_number' || substr(newdef, col_end);

  -- c. ON CONFLICT SET: keep the stored flag unless the push sends one.
  newdef := regexp_replace(
    newdef,
    '(do\s+update\s+set\s+)',
    '\1allow_duplicate_number = coalesce(p_allow_duplicate_number, ' || target_ref || '.allow_duplicate_number), ',
    'i'
  );

  -- d. Create the new version next to the old one, carry over owner and
  --    grants, then drop the old one.
  execute newdef;

  select p.oid::regprocedure into new_fn
  from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public' and p.proname = 'upsert_invoice' and p.oid <> old_fn::oid;
  if new_fn is null then
    raise exception 'new upsert_invoice was not created — rolled back.';
  end if;

  execute format('alter function %s owner to %I', new_fn, old_owner);
  -- Start from no grants (CREATE FUNCTION may have applied default
  -- privileges), then copy the old function's EXECUTE grants exactly.
  execute format('revoke all on function %s from public', new_fn);
  for g in
    select distinct a.grantee
    from pg_proc p, aclexplode(p.proacl) a
    where p.oid = new_fn::oid and a.grantee <> 0 and a.grantee <> p.proowner
  loop
    execute format('revoke all on function %s from %I', new_fn, pg_get_userbyid(g.grantee));
  end loop;
  if old_acl is null then
    -- Default ACL: owner + EXECUTE for PUBLIC.
    execute format('grant execute on function %s to public', new_fn);
  else
    for g in
      select a.grantee, a.is_grantable
      from aclexplode(old_acl) a
      where a.privilege_type = 'EXECUTE'
    loop
      if g.grantee = 0 then
        execute format('grant execute on function %s to public', new_fn);
      else
        execute format('grant execute on function %s to %I%s', new_fn,
          pg_get_userbyid(g.grantee), case when g.is_grantable then ' with grant option' else '' end);
      end if;
    end loop;
  end if;

  execute format('drop function %s', old_fn);

  -- e. Verify.
  select count(*) into i
  from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public' and p.proname = 'upsert_invoice';
  if i <> 1 then
    raise exception 'expected 1 upsert_invoice overload afterwards, found % — rolled back.', i;
  end if;
  def := pg_get_functiondef(new_fn);
  if def !~* 'allow_duplicate_number\s*=\s*coalesce\s*\(\s*p_allow_duplicate_number'
     or def !~* 'coalesce\s*\(\s*p_allow_duplicate_number\s*,\s*false\s*\)'
     or def !~* 'coalesce\s*\(\s*excluded\.project_id'
     or pg_get_function_arguments(new_fn) !~* 'p_allow_duplicate_number boolean DEFAULT NULL' then
    raise exception 'upsert_invoice patch did not take effect as expected — rolled back.';
  end if;
  if (select prosecdef from pg_proc where oid = new_fn::oid) is distinct from old_secdef
     or (select proconfig from pg_proc where oid = new_fn::oid) is distinct from old_config then
    raise exception 'upsert_invoice lost SECURITY DEFINER or its settings (search_path) — rolled back.';
  end if;
  if (select proacl from pg_proc where oid = new_fn::oid) is distinct from old_acl and old_acl is not null then
    raise notice 'upsert_invoice grants differ in order/form from before — check (d) below. Old: %, new: %',
      old_acl, (select proacl from pg_proc where oid = new_fn::oid);
  end if;
  raise notice 'upsert_invoice now: %', pg_get_function_arguments(new_fn);
end;
$$;

commit;

-- Make PostgREST see the new signature right away.
notify pgrst, 'reload schema';

-- Checks afterwards (read-only):
--
-- (a) The column — expect boolean, NO, false:
--   select data_type, is_nullable, column_default from information_schema.columns
--   where table_schema = 'public' and table_name = 'invoices' and column_name = 'allow_duplicate_number';
--
-- (b) The index — expect "... (user_id, invoice_number) WHERE (... NOT allow_duplicate_number)":
--   select indexdef from pg_indexes where schemaname = 'public' and indexname = 'invoices_user_number_idx';
--
-- (c) One upsert_invoice, with the new trailing parameter:
--   select pg_get_function_identity_arguments(p.oid) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname = 'upsert_invoice';
--
-- (d) Grants on it — expect the same roles as before (typically anon, authenticated, service_role):
--   select p.proacl from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname = 'upsert_invoice';
--
-- (e) The INSERT and SET lines that changed:
--   select substring(pg_get_functiondef(p.oid) from '(?i)insert\s+into[\s\S]*?on\s+conflict') as insert_part,
--          substring(pg_get_functiondef(p.oid) from '(?i)do\s+update\s+set[\s\S]*') as set_part
--   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--   where n.nspname = 'public' and p.proname = 'upsert_invoice';
