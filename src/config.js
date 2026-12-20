// Supabase connection. The publishable key is meant to ship in client code;
// row level security in the database keeps each user's board private.
// Override per environment with VITE_SUPABASE_URL / VITE_SUPABASE_KEY.
export const SUPABASE_URL =
  import.meta.env.VITE_SUPABASE_URL || 'https://cmknotslczgxlafweoeg.supabase.co'

export const SUPABASE_KEY =
  import.meta.env.VITE_SUPABASE_KEY || 'sb_publishable_5bXEcGKGEo564s950bMiIQ_9klp25VY'
