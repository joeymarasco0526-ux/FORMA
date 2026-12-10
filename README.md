# FORMA

A personal lifting tracker. Everything is in one file, `index.html`, with plain HTML, CSS and JavaScript and no build step.

## What it does today

- **Workout tab:** Start a day from a split (it rotates to the next day after each workout), or log exercises without a split from the "+ Log without a split" link. Each exercise has sets (weight × reps), an optional note, and a "Last time" hint. The workout date is set automatically when you tap Finish.
- **Splits:** Templates for Push/Pull/Legs, Upper/Lower, Full Body A/B and a blank split. You can edit days, exercises, target sets and rep ranges. "+ New split" is tucked away under the splits list.
- **Progress tab:** A 12-week training calendar with your weekly streak, a weekly volume bar chart for the last 8 weeks, then a chart of estimated 1-rep max (Epley formula, solid line) and heaviest weight (dashed line); tap a point to see that day's sets. It shows best estimated 1RM, 5-rep and 10-rep records (heaviest weight for at least that many reps), and a records table for every exercise.
- **While lifting:** each set has − / + steppers (5 lb or 2.5 kg, 1 rep) and a ✓ to mark it done. Checking a set starts a rest timer in a bar at the bottom (+30s, −30s, Skip; vibrates and beeps at the end). Sets that beat your best estimated 1RM, 5-rep or 10-rep record show a PR tag as you type. A workout clock runs at the top and the duration is saved. Tapping a weight shows the plates per side (45 lb / 20 kg bar). Swipe a set left to delete it.
- **History tab:** Past workouts with edit, delete, total volume and duration. Swipe a workout left to delete it.
- **Settings tab (gear icon):** lb/kg units, theme (Auto/Light/Dark), default rest time, deleting splits, and backup export/import.
- **Look:** Monochrome black and white, a Syncopate wordmark, and a barbell drawn in SVG in the header. Tabs live in a floating frosted-glass bar at the bottom (Workout, Progress, History, Settings).

## Storage

Everything is saved in the browser's localStorage on the device, using these keys:

- `lt-workouts`: array of workouts `{id, date:'YYYY-MM-DD', ts, u:'lb'|'kg', dur?:seconds, split?:{id,name,day}, ex:[{name, note?, sets:[{w, r}]}]}`
- `lt-routines`: array of splits `{id, name, days:[{name, ex:[{name, sets, reps}]}]}`
- `lt-draft`: the workout in progress (`start` timestamp, sets carry `d:true` when checked off)
- `lt-rest`, `lt-rest-def`: the running rest timer and the default rest time in seconds
- `lt-units`, `lt-theme`, `lt-edit`: settings and an unsaved split edit

**Settings → Backup** exports workouts and splits as a JSON file and imports one back (merging by ID).

## Installable app (PWA)

- `manifest.json`: name FORMA, standalone display, black theme color.
- `icons/`: the header barbell on black (`icon.svg`, `icon-192.png`, `icon-512.png`, `apple-touch-icon.png` at 180).
- `sw.js`: service worker that caches the app and Google Fonts so it works offline. **Bump `VERSION` in `sw.js` whenever you change `index.html`**, so installed copies pick up the update.

The service worker only runs over http(s), not when opening `index.html` as a file.

## Remaining: deploy

Put this folder online for free (GitHub Pages or Vercel), then open it in Safari and tap Share → Add to Home Screen.

`thumb.png` is the 1200×630 link-preview image (just the barbell).
