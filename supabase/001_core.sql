-- =====================================================================
-- מאגר ידע הנדסי אקוסיטי – שלב א'+ב': משתמשים, אתרים ושיוך
-- להרצה פעם אחת ב-Supabase: SQL Editor -> New query -> הדבקה -> Run
-- =====================================================================

-- ---------- טבלאות ----------

create table if not exists public.profiles (
  id                   uuid primary key references auth.users(id) on delete cascade,
  username             text unique not null,
  full_name            text not null default '',
  role                 text not null default 'viewer' check (role in ('admin','pm','viewer')),
  company              text,                       -- לקבלן: שם החברה
  contact_email        text,                       -- אופציונלי
  phone                text,
  language             text not null default 'he' check (language in ('he','ar','ru','zh','en','sw','hi')),
  active               boolean not null default true,
  must_change_password boolean not null default true,
  last_seen_at         timestamptz,
  created_at           timestamptz not null default now()
);

create table if not exists public.sites (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  address     text,
  notes       text,
  status      text not null default 'active' check (status in ('active','closed')),
  closed_at   timestamptz,
  created_at  timestamptz not null default now(),
  created_by  uuid references public.profiles(id)
);

create table if not exists public.site_members (
  site_id    uuid not null references public.sites(id) on delete cascade,
  user_id    uuid not null references public.profiles(id) on delete cascade,
  added_at   timestamptz not null default now(),
  added_by   uuid references public.profiles(id),
  primary key (site_id, user_id)
);

-- מבנה האתר: בניין / קומה / דירה / אזור (עץ חופשי לכל אתר)
create table if not exists public.site_locations (
  id          uuid primary key default gen_random_uuid(),
  site_id     uuid not null references public.sites(id) on delete cascade,
  parent_id   uuid references public.site_locations(id) on delete cascade,
  kind        text not null check (kind in ('building','floor','apartment','area')),
  name        text not null,
  sort_order  int not null default 0,
  created_at  timestamptz not null default now()
);
create index if not exists site_locations_site_idx on public.site_locations(site_id);

create table if not exists public.audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor_id    uuid,
  action      text not null,
  target_type text,
  target_id   text,
  details     jsonb
);

-- ---------- פונקציות עזר להרשאות ----------

create or replace function public.is_active_user() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and active);
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and active and role = 'admin');
$$;

create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from public.profiles where id = auth.uid() and active;
$$;

create or replace function public.is_site_member(p_site uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_active_user() and exists (
    select 1 from public.site_members where site_id = p_site and user_id = auth.uid());
$$;

-- גישה לאתר: מנהל מערכת לכל אתר, אחרים רק לאתר שהם משויכים אליו
create or replace function public.can_see_site(p_site uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or public.is_site_member(p_site);
$$;

-- מנהל פרויקט באתר שלו (או מנהל מערכת)
create or replace function public.can_manage_site(p_site uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or (public.my_role() = 'pm' and public.is_site_member(p_site));
$$;

-- ---------- יצירת פרופיל אוטומטית עם יצירת משתמש ----------

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, username, full_name, role, language, company, contact_email, phone)
  values (
    new.id,
    coalesce(nullif(new.raw_user_meta_data->>'username',''), split_part(new.email,'@',1)),
    coalesce(new.raw_user_meta_data->>'full_name',''),
    coalesce(nullif(new.raw_user_meta_data->>'role',''),'viewer'),
    coalesce(nullif(new.raw_user_meta_data->>'language',''),'he'),
    new.raw_user_meta_data->>'company',
    new.raw_user_meta_data->>'contact_email',
    new.raw_user_meta_data->>'phone'
  )
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- פעולות שהמשתמש עצמו רשאי לעשות ----------

create or replace function public.set_my_language(p_lang text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_lang not in ('he','ar','ru','zh','en','sw','hi') then raise exception 'bad language'; end if;
  update public.profiles set language = p_lang where id = auth.uid() and active;
end $$;

-- נקרא אחרי שהמשתמש החליף סיסמה בהצלחה
create or replace function public.mark_password_changed() returns void
language sql security definer set search_path = public as $$
  update public.profiles set must_change_password = false where id = auth.uid();
$$;

create or replace function public.touch_last_seen() returns timestamptz
language plpgsql security definer set search_path = public as $$
declare prev timestamptz;
begin
  select last_seen_at into prev from public.profiles where id = auth.uid();
  update public.profiles set last_seen_at = now() where id = auth.uid();
  return prev;   -- מתי נכנס בפעם הקודמת (ל"מה חדש")
end $$;

-- ---------- פעולות שרת בלבד (נקראות מפונקציית admin-users) ----------

create or replace function public.admin_revoke_sessions(p_user uuid) returns void
language sql security definer set search_path = public, auth as $$
  delete from auth.sessions where user_id = p_user;
$$;

create or replace function public.write_audit(p_actor uuid, p_action text, p_type text, p_target text, p_details jsonb)
returns void language sql security definer set search_path = public as $$
  insert into public.audit_log(actor_id, action, target_type, target_id, details)
  values (p_actor, p_action, p_type, p_target, p_details);
$$;

revoke all on function public.admin_revoke_sessions(uuid) from public, anon, authenticated;
revoke all on function public.write_audit(uuid,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.admin_revoke_sessions(uuid) to service_role;
grant execute on function public.write_audit(uuid,text,text,text,jsonb) to service_role;

-- ---------- Row Level Security ----------

alter table public.profiles       enable row level security;
alter table public.sites          enable row level security;
alter table public.site_members   enable row level security;
alter table public.site_locations enable row level security;
alter table public.audit_log      enable row level security;

-- profiles: כל אחד רואה את עצמו; מנהל רואה הכול; מנהל פרויקט רואה את משתמשי האתרים שלו.
-- שינויים בפרופיל – רק מנהל מערכת (משתמש רגיל משנה שפה דרך set_my_language).
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select to authenticated using (
  id = auth.uid() or public.is_admin() or (
    public.my_role() = 'pm' and exists (
      select 1 from public.site_members m1 join public.site_members m2 on m1.site_id = m2.site_id
      where m1.user_id = auth.uid() and m2.user_id = profiles.id))
);
drop policy if exists profiles_admin_update on public.profiles;
create policy profiles_admin_update on public.profiles for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- sites
drop policy if exists sites_select on public.sites;
create policy sites_select on public.sites for select to authenticated using (public.can_see_site(id));
drop policy if exists sites_admin_write on public.sites;
create policy sites_admin_write on public.sites for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- site_members
drop policy if exists members_select on public.site_members;
create policy members_select on public.site_members for select to authenticated using (
  user_id = auth.uid() or public.can_manage_site(site_id));
drop policy if exists members_admin_write on public.site_members;
create policy members_admin_write on public.site_members for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- site_locations: צפייה למשויכים; עריכה למנהל מערכת ולמנהל הפרויקט של האתר
drop policy if exists locations_select on public.site_locations;
create policy locations_select on public.site_locations for select to authenticated using (public.can_see_site(site_id));
drop policy if exists locations_write on public.site_locations;
create policy locations_write on public.site_locations for all to authenticated
  using (public.can_manage_site(site_id)) with check (public.can_manage_site(site_id));

-- audit_log: קריאה למנהל בלבד
drop policy if exists audit_select on public.audit_log;
create policy audit_select on public.audit_log for select to authenticated using (public.is_admin());

-- הרשאות בסיס (RLS מסנן בפועל)
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.profiles, public.sites, public.site_members, public.site_locations to authenticated;
grant select on public.audit_log to authenticated;
revoke all on public.profiles, public.sites, public.site_members, public.site_locations, public.audit_log from anon;

-- ---------- הגדרת מנהל המערכת הראשון ----------
-- אחרי שיצרת לעצמך משתמש (Authentication -> Users -> Add user), הרץ:
--   select public.bootstrap_admin('המייל-שלך@example.com', 'idan', 'עידן עמוס');
create or replace function public.bootstrap_admin(p_email text, p_username text, p_full_name text)
returns text language plpgsql security definer set search_path = public, auth as $$
declare uid uuid;
begin
  if exists (select 1 from public.profiles where role = 'admin') then
    raise exception 'כבר קיים מנהל מערכת';
  end if;
  select id into uid from auth.users where lower(email) = lower(p_email);
  if uid is null then raise exception 'לא נמצא משתמש עם המייל הזה'; end if;
  insert into public.profiles (id, username, full_name, role, must_change_password, contact_email)
  values (uid, p_username, p_full_name, 'admin', false, p_email)
  on conflict (id) do update set username = excluded.username, full_name = excluded.full_name,
    role = 'admin', must_change_password = false, active = true, contact_email = excluded.contact_email;
  return 'מנהל המערכת הוגדר';
end $$;
revoke all on function public.bootstrap_admin(text,text,text) from public, anon, authenticated;
