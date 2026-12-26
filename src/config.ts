// Supabase connection config.
//
// The anon key is PUBLIC BY DESIGN: it only identifies the project, and
// Row Level Security in Postgres is what protects the family's data
// (see supabase/schema.sql). Committing it here is safe and intended —
// every visitor's browser receives it anyway.
// The service_role key is the opposite: it bypasses RLS and must NEVER
// appear in this repo, the website, or chat.
//
// This is the publishable (anon) key — public by design, safe in this repo.
export const SUPABASE_URL = 'https://lrholicahckhdnufznen.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_bAhCdQ_zvrGGdOCHnRniHA_B_Q7S06Z';

export const isConfigured =
  SUPABASE_URL.startsWith('https://') &&
  SUPABASE_ANON_KEY.length > 20 &&
  !SUPABASE_ANON_KEY.startsWith('PASTE_');
