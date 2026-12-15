-- 1) WhatsApp session storage (creds + signal keys). Server-only table.
create table if not exists wa_auth (
  id         text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
alter table wa_auth enable row level security;
-- no policies on purpose: anon/auth cannot read or write it.
-- the bridge uses the service role key, which bypasses RLS.

-- 2) Shared inbox tables (patient conversations + messages).
--    Kept in their own tables so the anon key used by the public page
--    can never read patient data.
create table if not exists inbox_conversations (
  id          text primary key,          -- inbox_conv_<phone digits>
  name        text,
  phone       text,
  ch          text default 'whatsapp',
  status      text default 'new',        -- new | replied
  last_text   text,
  last_at     bigint default 0,
  replied_by  text,
  replied_at  bigint default 0,
  created_at  bigint default 0
);
create table if not exists inbox_messages (
  id       text primary key,             -- inbox_msg_<conv>_<ms>
  conv     text not null references inbox_conversations(id) on delete cascade,
  dir      text not null,                -- in | out
  text     text not null,
  at       bigint not null,
  by       text,
  ch       text default 'whatsapp',
  sent     boolean default false,
  sent_at  bigint
);
create index if not exists inbox_messages_conv_at on inbox_messages (conv, at);
alter table inbox_conversations enable row level security;
alter table inbox_messages enable row level security;
-- staff access goes through the bridge (service key). No anon policies.
