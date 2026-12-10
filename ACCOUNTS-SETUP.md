# Accounts and sync: where we left off

The login screen, usernames, password reset and background sync are built in
`index.html`. They stay switched off until the app has the Supabase public key
(`__SUPA_ANON_KEY__` in `index.html`), so the live app works exactly as before.

## Your steps (one time)

1. **Sign the Supabase tool back in.** In Terminal:
   `cd ~/Desktop/FORMA && npx supabase login`, then click **Authorize** in the browser.
2. **Turn off email confirmation** (recommended). supabase.com/dashboard → your project →
   Authentication → Sign In / Providers → Email → switch off **Confirm email** → Save.
   Supabase's free email only reaches your own team, so friends couldn't confirm.
3. **Put the site on Vercel.** vercel.com/signup → Continue with GitHub → Hobby (free) →
   Add New… → Project → Import **FORMA** → Framework Preset **Other** → Deploy.
   Copy the link (like `https://forma-xxxx.vercel.app`).
4. **Add the link in Supabase.** Authentication → URL Configuration:
   Site URL = the Vercel link; Redirect URLs = `<vercel link>/**` and
   `https://joeymarasco0526-ux.github.io/FORMA/**`.

Then tell Claude the Vercel link.

## Claude's remaining steps

- Apply `supabase/migrations/20261210120000_accounts_sync.sql` to the project.
- Put the public anon key in `index.html` (never the service_role key).
- Add the Vercel origin to `ORIGINS` in `supabase/functions/push/index.ts` and redeploy it.
- Update README, deploy, check both sites, then give the iPhone switch-over steps:
  export a backup, log in on the old app so it uploads, delete the old icon,
  add the new one from Safari, log in.

## Tests

`supabase/tests/rls.mjs` checks the security rules on an in-memory Postgres;
`supabase/tests/mock.mjs` is a local Supabase stand-in for clicking through the app.
Both need `npm i @electric-sql/pglite` in a scratch folder, and take the migration
file path as their argument.
