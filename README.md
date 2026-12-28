# Family Board

A family to-do board for a wall-mounted iPad and family phones.
Vite + React + TypeScript on GitHub Pages, Supabase for data/auth/realtime.
Dark, login-locked, posting-as picker (Jesse / Kristen / Sereane — Sereane has no account).

**Live site:** https://steny89.github.io/family-board/ (after Pages is enabled — see below)

## How deploys work

Every push to `main` runs `.github/workflows/deploy.yml`: install, build, publish to GitHub Pages.
Push = deploy. No manual steps.

**Versioning:** bump the minor in the `VERSION` file on every deploy
(1.2.0 → 1.3.0 → …). The footer and `version.json` show it as
`v1.2`, `v1.3`, … so any device can be checked at a glance; same
version everywhere = current. Self-update detection uses the separate
per-build `buildId` in `version.json`, not the version number.

## One-time setup

### 1. Enable GitHub Pages (Jesse, once)

1. Open https://github.com/Steny89/family-board/settings/pages
2. Under **Build and deployment → Source**, choose **GitHub Actions**.
3. Push anything (or run the workflow manually from the Actions tab) and the site goes live at the URL above.

### 2. Create the Supabase project (Jesse, once)

1. Go to https://supabase.com/dashboard and sign in.
2. **New project** → name it `family-board`, pick a strong database password (save it in your password manager), region **East US (North Virginia)** or the closest US region offered.
3. Wait for provisioning, then open **Project Settings → API** and note:
   - **Project URL**
   - **anon public key** — safe to put in frontend code; Row Level Security is the actual lock.
   - **service_role key** — NEVER put this in this repo, frontend code, or chat. It bypasses all security.
4. Hand Lexi the Project URL + anon key when Phase 2 starts (they'll live in `src/lib/supabase.ts`).

### 3. Install on the wall iPad

Open the site in Safari → Share → **Add to Home Screen**, then launch it from the new icon. It opens full-screen (standalone PWA, no Safari bars), stays signed in, and holds a wake lock so the screen stays on. On desktop/Android the **Full screen** button in the header does the same via the Fullscreen API.

## Local development

```bash
npm install
npm run dev
```

## Security rules for this repo

- This repo is **public** (required for free GitHub Pages). Code is public; family data is not in here and never will be.
- No secrets, no seed data with real family items, ever. The Supabase anon key is public by design; the service_role key never appears here.
- Access is locked by login + Postgres Row Level Security (Phase 1). Anyone with the link but no account sees a login screen and nothing else.

## Build phases

0. **Setup + shell** ✅ repo, deploy pipeline, dark UI shell
1. **Schema + RLS** ✅ `supabase/schema.sql`, proven strangers see nothing
2. **Auth + board** ✅ login, live items/comments, add/edit/delete/move, comments+answers, posting-as, daily streaks, realtime
3. **PWA + full screen** ✅ standalone/fullscreen manifest, generated icons, wake lock, iOS Add-to-Home-Screen hint
4. **Migrate items** ✅ 12 tasks + comments moved behind login

## Config

The Supabase publishable (anon) key lives in `src/config.ts` — public by design; RLS is the lock.
