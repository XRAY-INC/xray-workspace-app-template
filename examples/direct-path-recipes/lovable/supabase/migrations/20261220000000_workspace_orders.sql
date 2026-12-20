-- The Order tracker's records. One row belongs to one member of one
-- organization: every query filters by BOTH company_id and member_email,
-- taken from the verified XRAY Workspace token, never from the request.
create table if not exists public.workspace_orders (
  id text primary key check (char_length(id) between 1 and 200),
  company_id text not null check (char_length(company_id) between 1 and 64),
  member_email text not null check (char_length(member_email) between 3 and 254),
  title text not null check (char_length(title) between 1 and 120),
  status text not null default 'open' check (status in ('open', 'shipped', 'delivered', 'cancelled')),
  -- Archive rather than delete a starter record, or it is created again.
  archived boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists workspace_orders_owner
  on public.workspace_orders (company_id, member_email, created_at desc);

-- Row level security on, and NO policies: the browser's public key reads and
-- writes nothing here. Only the edge function's server side key can, and the
-- function scopes every query to the token's organization and member.
alter table public.workspace_orders enable row level security;
