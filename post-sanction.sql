-- =====================================================================
-- SOLITAIRE · POST SANCTION — backend (Supabase / Postgres)
-- Run once in Supabase → SQL Editor. Safe to re-run (idempotent).
-- Project: nbpvamrwzqrgoiwpadwc
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------- 1. Main file: one row per sanctioned loan ----------
create table if not exists public.post_sanction_files (
  id                    uuid primary key default gen_random_uuid(),
  loan_application_no   text not null unique,
  applicant_name        text,
  bank_name             text,
  product               text,
  sanction_ref          text,
  sanction_date         date,
  sanctioned_amount     numeric(14,2) not null default 0,
  roi                   numeric(5,2),
  tenure_months         int,
  stage                 text not null default 'sanctioned'
    check (stage in ('sanctioned','docs','agreement','charge','disbursement','disbursed','pdd','closed')),
  checklist             jsonb not null default '{}'::jsonb,   -- { key: 'pending' | 'received' | 'na' }
  agreement_date        date,
  charge_created_on     date,
  processing_fee        numeric(12,2) not null default 0,
  processing_fee_paid   boolean not null default false,
  payout_pct            numeric(5,2) not null default 0,
  payout_status         text not null default 'pending'
    check (payout_status in ('pending','invoiced','received')),
  payout_received_on    date,
  payout_amount_received numeric(12,2) not null default 0,
  remarks               text,
  created_by            uuid default auth.uid(),
  updated_by            uuid,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

-- ---------- 2. Disbursement tranches ----------
create table if not exists public.post_sanction_disbursements (
  id            uuid primary key default gen_random_uuid(),
  file_id       uuid not null references public.post_sanction_files(id) on delete cascade,
  tranche_no    int  not null default 1,
  amount        numeric(14,2) not null default 0,
  requested_on  date,
  disbursed_on  date,
  utr           text,
  mode          text default 'NEFT',
  status        text not null default 'requested'
    check (status in ('requested','approved','disbursed','rejected')),
  remarks       text,
  created_by    uuid default auth.uid(),
  created_at    timestamptz not null default now()
);

-- ---------- 3. PDD (post-disbursement documents) ----------
create table if not exists public.post_sanction_pdd (
  id          uuid primary key default gen_random_uuid(),
  file_id     uuid not null references public.post_sanction_files(id) on delete cascade,
  doc_name    text not null,
  due_date    date,
  received_on date,
  status      text not null default 'pending'
    check (status in ('pending','received','waived')),
  remarks     text,
  created_by  uuid default auth.uid(),
  created_at  timestamptz not null default now()
);

create index if not exists ps_disb_file_idx on public.post_sanction_disbursements(file_id);
create index if not exists ps_pdd_file_idx  on public.post_sanction_pdd(file_id);
create index if not exists ps_files_stage_idx on public.post_sanction_files(stage);

-- ---------- 4. updated_at / updated_by trigger ----------
create or replace function public.ps_touch() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end $$;

drop trigger if exists ps_files_touch on public.post_sanction_files;
create trigger ps_files_touch before update on public.post_sanction_files
for each row execute function public.ps_touch();

-- ---------- 5. Summary view (disbursed total + pending PDD count) ----------
create or replace view public.post_sanction_summary
with (security_invoker = true) as
select f.*,
  coalesce((select sum(d.amount) from public.post_sanction_disbursements d
            where d.file_id = f.id and d.status = 'disbursed'), 0) as disbursed_total,
  (select count(*) from public.post_sanction_pdd p
    where p.file_id = f.id and p.status = 'pending') as pdd_pending
from public.post_sanction_files f;

-- ---------- 6. Role helpers ----------
-- ASSUMPTION: roles live in public.profiles(id uuid, role text).
-- If your role table/column is named differently, change ONLY ps_role() below.
create or replace function public.ps_role() returns text
language plpgsql stable security definer set search_path = public as $$
declare r text;
begin
  begin
    execute 'select role from public.profiles where id = auth.uid()' into r;
  exception when others then
    r := null;
  end;
  return lower(coalesce(r, auth.jwt() -> 'app_metadata' ->> 'role', 'staff'));
end $$;

create or replace function public.ps_can_edit() returns boolean
language sql stable as $$
  select public.ps_role() not in ('agent','viewer','ba','business_associate')
$$;

create or replace function public.ps_is_admin() returns boolean
language sql stable as $$
  select public.ps_role() in ('admin','owner','superadmin','dsa_admin')
$$;

-- ---------- 7. Row Level Security ----------
alter table public.post_sanction_files         enable row level security;
alter table public.post_sanction_disbursements enable row level security;
alter table public.post_sanction_pdd           enable row level security;

do $$
declare t text;
begin
  foreach t in array array['post_sanction_files','post_sanction_disbursements','post_sanction_pdd'] loop
    execute format('drop policy if exists %I on public.%I', t||'_sel', t);
    execute format('drop policy if exists %I on public.%I', t||'_ins', t);
    execute format('drop policy if exists %I on public.%I', t||'_upd', t);
    execute format('drop policy if exists %I on public.%I', t||'_del', t);

    execute format('create policy %I on public.%I for select to authenticated using (true)', t||'_sel', t);
    execute format('create policy %I on public.%I for insert to authenticated with check (public.ps_can_edit())', t||'_ins', t);
    execute format('create policy %I on public.%I for update to authenticated using (public.ps_can_edit()) with check (public.ps_can_edit())', t||'_upd', t);
    execute format('create policy %I on public.%I for delete to authenticated using (public.ps_is_admin())', t||'_del', t);
  end loop;
end $$;

grant select, insert, update, delete on public.post_sanction_files,
  public.post_sanction_disbursements, public.post_sanction_pdd to authenticated;
grant select on public.post_sanction_summary to authenticated;
