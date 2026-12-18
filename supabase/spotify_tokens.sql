-- Archivio privato per i token OAuth di Spotify.
-- Eseguire una sola volta nel SQL Editor del progetto Supabase collegato a Festa Audio.

create table if not exists public.spotify_tokens (
  id text primary key default 'primary' check (id = 'primary'),
  access_token text not null,
  refresh_token text not null,
  expires_at bigint not null,
  updated_at timestamptz not null default now()
);

alter table public.spotify_tokens enable row level security;

-- Nessun accesso dal browser: solo il backend Render usa la chiave segreta.
revoke all on table public.spotify_tokens from anon, authenticated;
grant all on table public.spotify_tokens to service_role;
