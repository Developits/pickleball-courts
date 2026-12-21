# AGENTS.md — working rules for this repository

Project: **Pickleball Court & Tournament Management** (Software Project
Training, Group14). Read these files before changing code or docs:
[PRD.md](PRD.md) (business rules BR-01–BR-22), [ARCHITECTURE.md](ARCHITECTURE.md)
(design, esp. §10), [DATABASE.md](DATABASE.md) (data contract),
[TASKS.md](TASKS.md) (gated work plan, esp. §7 course-delivery sprint).
Conflicts must be resolved in those specifications first — never silently
while coding. Approved business rules beat proposed implementation details.

## Current delivery (locked 2026-12-21)

- Build freeze **2026-12-23 evening** → live demo **2026-12-24** → submit
  **2026-12-26 16:00 CST** (single ZIP + leader email; details in TASKS.md §7).
- Single maintainer: ISLAM MD NAHIDUL (`Developits`). Group submission only;
  no individual reports. Roster/IDs for covers and email are in TASKS.md §7.
- Thin slices only — do not expand scope:
  - **Multi-campus (BR-16):** Pukou Main Campus (existing 3 courts) +
    South Campus (2 seeded courts). Campus owns courts/sessions
    (unique per campus+date); QR binds to the opened campus session;
    supervisors/admins/settings/reset/leaderboard stay global.
  - **Tournament registration→result (BR-18–BR-22):** approved members
    only; partner invite/accept before an entry is seeded; seed order =
    acceptance time, byes to top seeds; fixed 30-minute slots with
    court/player conflict rejection (incl. casual courts); supervisor
    score locks on publish; tournament standings stay separate from
    casual statistics.
  - **Browser push (BR-17):** multi-device subscriptions, permission
    asked only after QR check-in, push on match-assigned + match-result
    only. In-app notifications remain authoritative.
- Smoke checkpoint **2026-12-22 20:00**. Emergency ladder (only if a slice
  still fails on 23 Dec): manual pairings → court-only conflict check →
  assigned-event push only. Do not invent new features during the freeze.

## Hard rules

- **Migrations:** numbers are allocated centrally by the maintainer —
  `010` multi-campus, `011` tournament registration/draw/schedule,
  `012` push subscriptions. Never edit an applied migration; keep
  `schema.sql` (fresh DB) and the migration chain in parity; update
  DATABASE.md before writing 010–012. Production migrations need a
  backup/Time Travel bookmark first (see TASKS.md `migrate_009` record).
- **Secrets:** never commit passwords, tokens, VAPID private keys, or
  `.dev.vars`. Local D1 state (`.wrangler/`) is not source — do not commit
  it. JWT secret must be ≥32 chars via env; never restore a fallback secret
  (fail closed with 503). Demo/seed accounts are created out-of-band;
  their passwords never enter git.
- **Authorization:** server-side checks on current DB account state
  (approved, non-deleted, non-banned, current role/capability/assignment),
  never JWT claims or UI visibility alone. Admins bypass assignment scope,
  not validation, revision checks, or audit.
- **Writes:** use conditional D1 batches with audit in the same batch;
  no partial writes presented as success (see ARCHITECTURE.md §5).
- **Git:** feature branch per slice (`feat/…`, `docs/…`, `fix/…`),
  verb-first small commits (`feat:`, `fix:`, `docs:`), open a PR against
  `main`; never commit directly to `main` for feature work. Keep
  `node_modules/`, `dist/`, `.wrangler/` out of git and out of the ZIP.

## Verification (before any merge)

```bash
npm ci --ignore-scripts
npm run check        # lint + API tests + UI tests + build + Functions compile
npm audit
git diff --check
```

Use Node 24 (CI baseline). Record actual results in TASKS.md — never
disable or skip a failing test to make CI green; fix the cause or log it
in the test-report bug list. Casual queue/check-in/match/leaderboard
regression must pass alongside new campus/tournament/push work.

## Boundaries still in force (unless TASKS.md §7 says otherwise)

- Tournament ≠ casual module: never repurpose casual `teams`/`matches`
  rows or stats for tournament data; daily reset must never delete
  tournament rows.
- No payments, guests, public tournament pages, cross-campus tenant
  isolation, per-campus settings/leaderboards, round-robin/group stages,
  or score corrections after publish — none are approved in this delivery.
- Production deploy/migration/secret changes only through the §7 freeze
  steps on 2026-12-23; previews must stay on the isolated preview D1.
