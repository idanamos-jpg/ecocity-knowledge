-- =====================================================================
-- מאגר ידע הנדסי אקוסיטי – שלב ג': תוכן, גרסאות, סיווג מקור, חיפוש
-- =====================================================================
create extension if not exists pg_trgm;

create table if not exists public.trades (
  id         uuid primary key default gen_random_uuid(),
  name       text unique not null,
  sort_order int not null default 100
);
insert into public.trades (name, sort_order) values
  ('שלד',10),('איטום',20),('ריצוף וחיפוי',30),('טיח וצבע',40),('גבס ומחיצות',50),('בנייה (בלוקים)',60),
  ('אלומיניום',70),('דלתות',80),('חשמל',90),('אינסטלציה',100),('מיזוג אוויר',110),('כיבוי אש וספרינקלרים',120),
  ('גמרים כללי',130),('בטיחות',140),('בקרת איכות כללית',150),('סל מוצרים',160)
on conflict (name) do nothing;

-- שמות חברות שמסמך שמזכיר אותן יסומן "חברה אחרת – לאישור" (ניתן לעריכה ע"י מנהל)
create table if not exists public.known_companies (
  name text primary key
);
insert into public.known_companies(name) values ('תדהר') on conflict do nothing;

create table if not exists public.documents (
  id              uuid primary key default gen_random_uuid(),
  title           text not null,
  trade_id        uuid references public.trades(id),
  tags            text[] not null default '{}',
  site_id         uuid references public.sites(id) on delete cascade,   -- null = תוכן כללי של החברה
  doc_type        text not null default 'file' check (doc_type in ('file','knowledge','text')),
  source_type     text not null default 'ecocity' check (source_type in ('ecocity','supplier','other_company')),
  source_name     text,                       -- שם הספק / החברה
  source_confirmed boolean not null default true, -- false = ממתין לאישור סיווג המקור
  source_note     text,                       -- למה סומן (למשל "מופיע 'תדהר' בטקסט")
  is_product_basket boolean not null default false,
  status          text not null default 'draft' check (status in ('draft','approved','archived')),
  legacy_id       text unique,                -- מזהה מהפורטל הקודם (לייבוא חוזר בלי כפילויות)
  original_file   text,                       -- שם קובץ המקור המקורי
  created_by      uuid references public.profiles(id),
  created_at      timestamptz not null default now(),
  approved_by     uuid references public.profiles(id),
  approved_at     timestamptz,
  updated_at      timestamptz not null default now()
);
create index if not exists documents_trade_idx on public.documents(trade_id);
create index if not exists documents_site_idx on public.documents(site_id);
create index if not exists documents_title_trgm on public.documents using gin (title gin_trgm_ops);

create table if not exists public.document_versions (
  id           uuid primary key default gen_random_uuid(),
  document_id  uuid not null references public.documents(id) on delete cascade,
  version_no   int not null,
  file_path    text,          -- נתיב באחסון (docs bucket)
  file_name    text,
  mime_type    text,
  size_bytes   bigint,
  page_count   int,
  note         text,
  is_current   boolean not null default true,
  uploaded_by  uuid references public.profiles(id),
  uploaded_at  timestamptz not null default now(),
  unique (document_id, version_no)
);

create table if not exists public.chunks (
  id          uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete cascade,
  version_id  uuid references public.document_versions(id) on delete cascade,
  section     text,
  topic       text,
  page        int,
  kind        text,
  body        text not null,
  sort_order  int not null default 0,
  is_active   boolean not null default true,
  legacy_id   text,
  created_at  timestamptz not null default now()
);
create index if not exists chunks_doc_idx on public.chunks(document_id);
create index if not exists chunks_body_trgm on public.chunks using gin (body gin_trgm_ops);

create table if not exists public.document_assets (
  id          uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete cascade,
  path        text not null,
  caption     text,
  sort_order  int not null default 0,
  legacy_id   text unique
);

-- ---------- הרשאות ----------
create or replace function public.can_read_document(p_doc uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or exists (
    select 1 from public.documents d where d.id = p_doc and d.status = 'approved'
      and public.is_active_user() and (d.site_id is null or public.is_site_member(d.site_id)));
$$;
create or replace function public.can_write_document(p_doc uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or exists (
    select 1 from public.documents d where d.id = p_doc and d.site_id is not null and public.can_manage_site(d.site_id));
$$;

alter table public.trades enable row level security;
alter table public.known_companies enable row level security;
alter table public.documents enable row level security;
alter table public.document_versions enable row level security;
alter table public.chunks enable row level security;
alter table public.document_assets enable row level security;

drop policy if exists trades_read on public.trades;
create policy trades_read on public.trades for select to authenticated using (public.is_active_user());
drop policy if exists trades_admin on public.trades;
create policy trades_admin on public.trades for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists companies_read on public.known_companies;
create policy companies_read on public.known_companies for select to authenticated using (public.is_active_user());
drop policy if exists companies_admin on public.known_companies;
create policy companies_admin on public.known_companies for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- מסמכים: מנהל רואה הכול (כולל טיוטות); אחרים – רק מאושרים, כלליים או של האתרים שלהם.
-- כתיבה: מנהל – הכול; מנהל פרויקט – רק מסמכים של האתר שלו.
drop policy if exists documents_read on public.documents;
create policy documents_read on public.documents for select to authenticated using (
  public.is_admin() or (status = 'approved' and public.is_active_user() and (site_id is null or public.is_site_member(site_id))));
drop policy if exists documents_insert on public.documents;
create policy documents_insert on public.documents for insert to authenticated with check (
  public.is_admin() or (site_id is not null and public.can_manage_site(site_id)));
drop policy if exists documents_update on public.documents;
create policy documents_update on public.documents for update to authenticated
  using (public.is_admin() or (site_id is not null and public.can_manage_site(site_id)))
  with check (public.is_admin() or (site_id is not null and public.can_manage_site(site_id)));
drop policy if exists documents_delete on public.documents;
create policy documents_delete on public.documents for delete to authenticated using (public.is_admin());

drop policy if exists versions_read on public.document_versions;
create policy versions_read on public.document_versions for select to authenticated using (public.can_read_document(document_id));
drop policy if exists versions_write on public.document_versions;
create policy versions_write on public.document_versions for all to authenticated
  using (public.can_write_document(document_id)) with check (public.can_write_document(document_id));

drop policy if exists chunks_read on public.chunks;
create policy chunks_read on public.chunks for select to authenticated using (public.can_read_document(document_id));
drop policy if exists chunks_write on public.chunks;
create policy chunks_write on public.chunks for all to authenticated
  using (public.can_write_document(document_id)) with check (public.can_write_document(document_id));

drop policy if exists assets_read on public.document_assets;
create policy assets_read on public.document_assets for select to authenticated using (public.can_read_document(document_id));
drop policy if exists assets_write on public.document_assets;
create policy assets_write on public.document_assets for all to authenticated
  using (public.can_write_document(document_id)) with check (public.can_write_document(document_id));

grant select on public.trades, public.known_companies to authenticated;
grant insert, update, delete on public.trades, public.known_companies to authenticated;
grant select, insert, update, delete on public.documents, public.document_versions, public.chunks, public.document_assets to authenticated;

-- מנהל פרויקט שמעלה מסמך לאתר שלו: המסמך מאושר מיד (תוכן אתר). תוכן כללי נשאר טיוטה עד אישור מנהל.
create or replace function public.documents_defaults() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.updated_at := now();
  if tg_op = 'INSERT' then
    new.created_by := coalesce(new.created_by, auth.uid());
    if not public.is_admin() then
      new.status := case when new.site_id is not null then 'approved' else 'draft' end;
    end if;
  else
    -- רק מנהל מערכת מאשר / משנה סטטוס וסיווג מקור
    if not public.is_admin() then
      new.status := old.status; new.source_confirmed := old.source_confirmed; new.site_id := old.site_id;
    end if;
  end if;
  if new.status = 'approved' and (tg_op = 'INSERT' or old.status <> 'approved') then
    new.approved_at := now(); new.approved_by := auth.uid();
  end if;
  return new;
end $$;
drop trigger if exists documents_defaults on public.documents;
create trigger documents_defaults before insert or update on public.documents
  for each row execute function public.documents_defaults();

-- ---------- גרסה חדשה: הקודמת יוצאת מהחיפוש, ההיסטוריה נשמרת ----------
create or replace function public.activate_version(p_version uuid) returns void
language plpgsql security invoker set search_path = public as $$
declare d uuid;
begin
  select document_id into d from public.document_versions where id = p_version;
  if d is null or not public.can_write_document(d) then raise exception 'אין הרשאה'; end if;
  update public.document_versions set is_current = (id = p_version) where document_id = d;
  update public.chunks set is_active = (version_id is not distinct from p_version) where document_id = d;
  update public.documents set updated_at = now() where id = d;
end $$;

-- ---------- חיפוש בעברית (כל המילים חייבות להופיע) ----------
create or replace function public.search_content(q text, p_trade uuid default null, p_site text default null, max_rows int default 60)
returns table (document_id uuid, title text, trade_id uuid, site_id uuid, status text, section text, snippet text, page int, score real)
language sql stable security invoker set search_path = public as $$
  with words as (
    select array_agg(w) as ws from unnest(regexp_split_to_array(trim(coalesce(q,'')), '\s+')) w where length(w) > 1
  ),
  docs as (
    select d.* from public.documents d
    where d.status <> 'archived'
      and (p_trade is null or d.trade_id = p_trade)
      and (p_site is null or (p_site = 'general' and d.site_id is null) or d.site_id::text = p_site)
  ),
  hits as (
    select c.document_id, c.section, c.body, c.page,
      similarity(c.body, q) as sc
    from public.chunks c join docs on docs.id = c.document_id, words
    where c.is_active and words.ws is not null
      and not exists (select 1 from unnest(words.ws) w where c.body not ilike '%' || w || '%' and docs.title not ilike '%' || w || '%')
  ),
  title_hits as (
    select docs.id as document_id, null::text as section, null::text as body, null::int as page, 1.0::real as sc
    from docs, words
    where words.ws is not null and not exists (select 1 from unnest(words.ws) w where docs.title not ilike '%' || w || '%')
  ),
  allh as (select * from hits union all select * from title_hits)
  select a.document_id, d.title, d.trade_id, d.site_id, d.status, a.section,
    case when a.body is null then null else
      substr(a.body, greatest(1, strpos(lower(a.body), lower((select ws[1] from words))) - 60), 220) end as snippet,
    a.page, a.sc::real
  from allh a join docs d on d.id = a.document_id
  order by a.sc desc, d.title
  limit max_rows;
$$;
grant execute on function public.search_content(text, uuid, text, int) to authenticated;
grant execute on function public.activate_version(uuid) to authenticated;

-- ---------- אחסון קבצים: bucket פרטי, הרשאות לפי המסמך ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('docs', 'docs', false, 52428800)
on conflict (id) do nothing;

create or replace function public.doc_id_from_path(p text) returns uuid
language plpgsql immutable as $$
begin
  return split_part(p, '/', 1)::uuid;
exception when others then return null;
end $$;

drop policy if exists docs_read on storage.objects;
create policy docs_read on storage.objects for select to authenticated using (
  bucket_id = 'docs' and public.can_read_document(public.doc_id_from_path(name)));
drop policy if exists docs_insert on storage.objects;
create policy docs_insert on storage.objects for insert to authenticated with check (
  bucket_id = 'docs' and public.can_write_document(public.doc_id_from_path(name)));
drop policy if exists docs_update on storage.objects;
create policy docs_update on storage.objects for update to authenticated using (
  bucket_id = 'docs' and public.can_write_document(public.doc_id_from_path(name)));
drop policy if exists docs_delete on storage.objects;
create policy docs_delete on storage.objects for delete to authenticated using (
  bucket_id = 'docs' and public.is_admin());
