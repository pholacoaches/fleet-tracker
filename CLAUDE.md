# Fleetrix (was FleetDesk) — Claude Code rules

## What this is
Multi-tenant fleet management PWA. Live on GitHub Pages
(pholacoaches.github.io/fleet-tracker). Supabase backend (RLS on all
data tables). Cloudflare Worker fleet-proxy for AI routes.
Phone frame (☰ drawer) up to 900 px, side menu from 901; content phone rules at 600 px.
Greg is a non-technical solo builder — plain English, short answers.
Be concise in every response: lead with the answer, skip preamble, no
recaps unless asked.
Session state lives in the planning chat's knowledge file, not here —
this file is stable rules only.

## The app is TWENTY files — back up all twenty before any change
index.html (~430KB, single-file app), driver.html, accept.html, sw.js,
manifest.json, esc.js, storage-keys.js (shared per-company localStorage
key list + wipe), monitor.js, sentry.bundle.min.js,
xlsx.full.min.js (self-hosted SheetJS 0.20.3 — patched, do not
downgrade to npm/CDN 0.18.5), pdf-lib.min.js (self-hosted 1.17.1),
pdfjs.min.mjs + pdfjs.worker.min.mjs (self-hosted pdf.js, pdfjs-dist
6.3.289 legacy build, pinned — loaded only when a statement upload
starts, NOT in the sw.js precache; sw.js still keeps a runtime copy
after the first upload — by design, Greg OK; licence in
pdfjs-LICENSE.txt, back it up with them),
savika-hero.jpg (Savika per-tenant branding hero image),
demo-hero.jpg (Demo Fleet per-tenant branding hero image),
fonts\plus-jakarta-sans-latin-500/600/700/800-normal.woff2 (the app
font, self-hosted from @fontsource 5.3.0, OFL-1.1; licence in
fonts\PlusJakartaSans-LICENSE.txt, back it up with them; in the sw.js
precache).
The sw.js precache also lists 8 Fleetrix image files (fleetrix-icon-32/180/192/512, fleetrix-icon-maskable-192/512, fleetrix-cube-white/navy) — static, regenerable from the source art, not part of the backup ritual.
Backups go to "..\fleet tracker AUDIT\AUDIT_<date>_<task>\" —
NEVER inside the repo. Check the date with Get-Date first.

## Workflow — non-negotiable
- Feature branch first. Read and report before editing. Show diffs.
- Small commits, one problem at a time. Greg tests localhost between
  blocks. STOP and wait for Greg's go before editing and before
  merge/push.
- Never merge or push without approval. Never delete / reset /
  discard / force / clean without asking (exception: Temp\claude
  scratchpad).
- Never change data logic, Supabase calls, date maths or alert
  thresholds unless that IS the task.
- STANDING CLAUSE: report security holes, data leaks, dead code,
  design weaknesses noticed — even out of scope. Never fix silently.

## Database — never write
Claude Code NEVER writes to the database. No INSERT, UPDATE, DELETE,
no DDL, no migrations, no Supabase MCP write tools (apply_migration,
execute_sql with writes, create_branch, etc.). All SQL runs from the
planning chat with Greg's explicit go. Claude Code never runs SQL,
not even a SELECT; the planning chat runs all SQL. If a task needs
a write, write the SQL out for Greg and STOP.

## Release rule
Bump BOTH sw.js const CACHE and monitor.js FLEETDESK_RELEASE to the
same fleetdesk-vNN on every deploy.

## Git
- Push: git -c credential.https://github.com.helper= -c credential.https://github.com.helper=manager push origin main
- Commit messages / commands over ~1015 bytes: scratchpad file,
  git commit -q -F <file>.

## Gotchas
- Edits first, external script writes LAST (Edit tool caches file
  state and can silently revert a script's change).
- No-break spaces: write as \u escapes via a script file.
- wrangler secret put uploads EMPTY values — secrets go in via the
  Cloudflare dashboard only.
- Trust Get-Date over the planning chat if dates disagree.
- Windows line endings: inserts into index.html may take 2-3 tries.
- Local server must start from inside the project folder.
- PATCH calls: use Prefer: return=representation, treat empty array
  as failure (204 lies).
