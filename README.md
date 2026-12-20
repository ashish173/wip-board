# My WIP Board

A personal Theory of Constraints work-in-progress board: Waiting, In Process, Help Needed, Completed this week, and a Later pile, with a WIP limit, full-kit check, priorities, and a monthly completions calendar.

It is a Progressive Web App. Install it on a phone ("Add to Home Screen") or a computer (install icon in the address bar) and it runs offline.

## How data works

- **Offline first.** Every change is saved in the browser at once, so the board works with no connection.
- **Sync.** Sign in (tap the sync chip in the header) and the board syncs to Supabase: on start, when you come back online, when the app returns to the foreground, a moment after each change, every minute, and live between devices through Supabase Realtime.
- **Conflicts.** Each note keeps a last-changed timestamp; the newest edit of a note wins. Deletes are kept as tombstones so they sync too.
- **Privacy.** Row level security limits every row to its owner. The publishable key in `src/config.js` is meant to be public.
- **Backup.** Download or copy a JSON backup from Legend > Backup, and restore it from a file or pasted text.

## Stack

- Vite + vanilla JavaScript, no framework
- `vite-plugin-pwa` (Workbox) for the service worker and manifest
- `@supabase/supabase-js` for auth, data and realtime
- Hosted on Vercel; database in the `wip-board` Supabase project

## Develop

```bash
npm install
npm run dev       # local dev server
npm run build     # production build in dist/
npm run preview   # serve the build (service worker active)
```

Point at another Supabase project with `VITE_SUPABASE_URL` and `VITE_SUPABASE_KEY` (see `.env.example`), and apply `supabase/migrations/*.sql` there.

## Supabase setup notes

- Schema, row level security, the last-write-wins trigger and the realtime publication are in `supabase/migrations/`.
- In the Supabase dashboard, under Authentication > URL Configuration, set the Site URL to the deployed address so email confirmation and password reset links return to the app.
