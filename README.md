# FORMA

A personal lifting tracker. Everything is in one file, `index.html`, with plain HTML, CSS and JavaScript and no build step.

## What it does today

- **Workout tab:** A large "Next up" card shows the next day of the split you trained most recently, with one Start button. "Change" opens every split and day (each with its own Start), the new-split templates, and "+ Log without a split". Each exercise has sets (weight × reps), an optional note, and a "Last time" hint. The workout date is set automatically when you tap Finish.
- **Splits:** Templates for Push/Pull/Legs, Upper/Lower, Full Body A/B and a blank split. You can edit days, exercises, target sets and rep ranges. New splits are made from the "Change" list.
- **Progress tab:** A chart of estimated 1-rep max (Epley formula, solid line) and heaviest weight (dashed line); tap a point to see that day's sets. Pick an exercise from the pop-up button under "By exercise": it opens a bottom sheet with search, a Recent section (when you have more than 6 exercises) and an A–Z list; it shows the best estimated 1RM as one big number, with the change since your first session and 5-rep / 10-rep records underneath. A Records list ranks every exercise.
- **While lifting:** each set has − / + steppers (5 lb or 2.5 kg, 1 rep) and a round iOS-style check to mark it done (it fills with a little pop and a tick; the set's fields lose their background and its numbers turn grey). Text fields are filled grey and get a dark outline while you type. When every set of an exercise is done, its card collapses to one line with a summary like "4 × 5 @ 185 lb"; tap it to reopen. Tap an exercise's name to show + Add set, notes and Remove last set. Sets that beat your best estimated 1RM, 5-rep or 10-rep record show a PR tag as you type. Swipe a set left (in either view) to reveal a round red trash button; tap it to delete. Press and hold an exercise name (or a finished exercise row) for a menu: Add/Edit note, Add set, Replace exercise (keeps the sets) and Remove exercise.
- **Focus mode:** after you tap Start, the workout shows one exercise per screen with bigger inputs. Swipe the card or use Back / Next; checking the last set moves on after half a second. iOS-style page dots underneath show progress (brighter = done, the current one is a wide pill); tap a dot to jump, or press and slide along them to scrub between exercises with a tick at each one. The last dot is the summary, with exercises done, sets checked, new PRs, Add an exercise and Finish. "All exercises" switches to the full list and "Focus mode" switches back; the choice is saved with the draft.
- **Settings tab (gear icon):** lb/kg units, theme (Auto/Light/Dark), deleting splits, and backup export/import.
- **Accounts and sync:** On first open you log in or create an account (email, password, and a unique username of 3–20 lowercase letters, numbers or underscores). "Forgot password?" sends a Supabase reset email. You stay logged in between visits; the profile sheet shows your email, username, a quiet sync status ("Synced", "Syncing…", "Offline, will sync later") and Log out. Everything still saves on the phone first, so the app is fast and works offline; changes upload in the background and changes made offline go up when the connection returns. If two devices edit the same thing, the newest change wins. The first login on a phone uploads what's already there, without duplicates. Logging out erases this phone's copy (it stays in your account). Data lives in Supabase tables `workouts`, `splits`, `settings` and `profiles` (`supabase/migrations/20261210120000_accounts_sync.sql`), each with Row Level Security so an account can only read and write its own rows. The app holds only the public key.
- **Profile and friends:** A round profile button sits at the top right of every tab, level with the big title (your photo, or your initials), with a smaller copy in the thin top bar when the title scrolls away; a red badge shows new friend requests. It opens a sheet with your photo (centre-cropped to 256px, shown as a circle; "Remove photo" deletes it and brings back your initials), name, @username, your 6-character invite code (Copy, Share), Friends, email, sync status and Log out (tap twice). Friends lets you add someone by exact username or invite code, accept or decline requests, cancel ones you sent, and press and hold a friend to remove them. Rules (`supabase/migrations/20261211000000_friends.sql`): nobody can browse the user list; you only see friendships you're part of; only the receiver can accept; either person can remove; photos are in a private bucket that only you and your accepted friends can view. Tests: `supabase/tests/friends.mjs`, `rls.mjs`, and a local stand-in server `mock.mjs`.
- **Reminders:** Settings → Reminders is one row showing its status ("On · Mon, Wed, Fri at 5:00 PM"); tap it to open the options. Turning reminders on asks for notification permission only when you tap the button. Pick training days and a time, a comeback nudge after a few days off, and a weekly Sunday backup reminder. Notifications name your next day ("Push day today") and open the Workout tab. Sending runs on a free Supabase project: an Edge Function in `supabase/functions/push`, a `push_devices` table, and a pg_cron job every 15 minutes (`supabase/migrations`). The VAPID private key lives only in Supabase function secrets and the git-ignored `.secrets/push.env`. Only reminder settings, time zone, next day name and last workout/backup dates leave the phone.
- **History tab:** One row per workout (date, day, total volume); tap to expand the sets with Edit and Delete, swipe left for the red trash button, or press and hold for an Edit / Delete menu.
- **Look:** Monochrome black and white. Big headings (page titles, the Next up day, exercise names, the 1RM number, section headings) use Poppins Bold; all other text uses the Apple system font; the wordmark is Syncopate. Both fonts are bundled in `fonts/` (with their licenses) so they work offline. Also: thin divider lines instead of grey boxes, and one solid black button per screen. Each tab opens with a large page title near the top (the small grey FORMA wordmark in Syncopate sits at the bottom of Settings); when the title scrolls away, a thin frosted bar with the page name slides in at the top. Tabs live in a floating, icon-only frosted-glass bar at the bottom (Workout, Progress, History, Settings). A capsule springs to the active tab; press and drag along the bar to move it, and let go to switch. Tab changes give a light haptic tick (vibration on Android, the iOS 18 switch trick on iPhone).

## Storage

Everything is saved in the browser's localStorage on the device, using these keys:

- `lt-workouts`: array of workouts `{id, date:'YYYY-MM-DD', ts, u:'lb'|'kg', dur?:seconds (older workouts only), split?:{id,name,day}, ex:[{name, note?, sets:[{w, r}]}]}`
- `lt-routines`: array of splits `{id, name, days:[{name, ex:[{name, sets, reps}]}]}`
- `lt-draft`: the workout in progress (sets carry `d:true` when checked off)
- `lt-units`, `lt-theme`, `lt-edit`: settings and an unsaved split edit

**Settings → Backup** exports workouts and splits as a JSON file and imports one back (merging by ID).

## Installable app (PWA)

- `manifest.json`: name FORMA, standalone display, black theme color.
- `icons/`: made from `forma-icon-light-1024.png` (black barbell on light grey): `apple-touch-icon.png` (180), `icon-192.png`, `icon-512.png`, `icon-512-maskable.png` (artwork shrunk to 70% for Android's safe zone), and `favicon.ico` / `favicon-32.png` / `favicon-16.png`.
- `sw.js`: service worker. The app page loads network-first (online version when you have signal, saved copy offline); icons and fonts are cached. A new version takes over right away, deletes old caches, and the app reloads itself once. The app also checks for updates whenever it comes back on screen.
- `deploy.sh`: run `./deploy.sh "What changed"` to deploy. It stamps a new cache `VERSION` in `sw.js`, commits everything and pushes, so phones always get a fresh cache name.

The service worker only runs over http(s), not when opening `index.html` as a file.

## Remaining: deploy

Put this folder online for free (GitHub Pages or Vercel), then open it in Safari and tap Share → Add to Home Screen.

`thumb.png` is the 1200×630 link-preview image (just the barbell).
