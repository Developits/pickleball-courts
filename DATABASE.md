# Tournament module — database specification

**Status:** Phase 1 approved, implemented, merged and live in production
(`migrate_009` applied 2026-11-27). **2026-12-21:** §7 (migrations
`010`–`012`: multi-campus, tournament registration→result, browser push)
is approved for implementation by the 2026-12-23 freeze; §4/§5 gates are
superseded by §7 where they conflict.

Read [PRD.md](PRD.md) for approved rules/pending decisions,
[ARCHITECTURE.md](ARCHITECTURE.md) for write/permission contracts, and
[TASKS.md](TASKS.md) for delivery and test gates.

## 1. Existing data to preserve

The current D1 schema contains `users`, `courts`, `court_sessions`, `check_ins`,
`queue`, `teams`, `team_invites`, `matches`, `notifications`, `qr_tokens`,
`rate_limits`, and `settings`.

- Do not rename/reuse these as tournament storage.
- Preserve user IDs and player/supervisor/admin role meanings.
- Do not update casual matches, statistics, queues, reservations-by-status,
  session dates, or notification behavior as a side effect of draft editing.
- Existing casual `teams`/`team_invites` have different lifetimes and rules;
  tournament partnerships will have their own tables after Phase 2 approval.
- Casual daily reset currently deletes unfinished rows from `matches`, clears
  queue/QR state and rewrites `courts`. No tournament table should be targeted.
- Do not modify or backfill production data in planning or local verification.

## 2. Phase 1 entity model — approved D-02 / D-04

All tournament resource IDs are opaque UUID text IDs; existing user
IDs remain integers. Timestamps in new tables are integer UTC epoch seconds.
API boundaries serialize them consistently; do not compare them to casual
SQLite datetime text without explicit conversion.

Every event stores an explicit, validated IANA timezone. Draft date fields can
be null; date completeness/deadline eligibility gates belong to later approved
publication rules. A supplied start/end pair must be valid and ordered. Venue
metadata is textual in Phase 1; it does not reserve physical courts.

### 2.1 `user_capabilities`

Represents the additional Tournament Organizer business role while preserving
the user's primary casual role.

| Column | Type / constraint | Meaning |
| --- | --- | --- |
| `user_id` | INTEGER FK → users | Recipient |
| `capability` | TEXT; Phase 1 permits only `tournament_organizer` | Not a free-form client privilege |
| `granted_by_user_id` | INTEGER FK → users | Current grant attribution |
| `granted_at` | INTEGER, required | UTC grant time |
| `revoked_at` | INTEGER, nullable | Inactive grant marker |
| `revision` | INTEGER ≥ 1 | Optimistic concurrency for grant changes |

Primary key: `(user_id, capability)`. Reinstatement updates the grant record and
appends audit; do not erase prior grant/revocation audit history.

Current approved Admins have event-wide authority without needing this grant.
An active capability alone does not authorize any specific assigned event.

### 2.2 `tournaments`

| Column | Type / constraint | Meaning |
| --- | --- | --- |
| `id` | TEXT PK | Event ID |
| `title` | TEXT, required, nonblank | Event title |
| `description` | TEXT, required default empty | Plain-text event information |
| `venue_name` | TEXT, nullable in draft | Venue label |
| `venue_address` | TEXT, nullable | Venue details, not a court binding |
| `timezone` | TEXT, required | Valid IANA zone; server validation |
| `starts_at`, `ends_at` | INTEGER, nullable pair | UTC event period |
| `registration_deadline_at` | INTEGER, nullable | Stored metadata only in Phase 1 |
| `rules_text` | TEXT, required default empty | Plain-text rules |
| `status` | TEXT, default/check `draft` in Phase 1 | No public state transition yet |
| `created_by_user_id` | INTEGER FK → users, required | Attribution, not automatic ownership |
| `created_at`, `updated_at` | INTEGER, required | UTC audit metadata |
| `revision` | INTEGER ≥ 1 | Parent aggregate revision |

CHECK the null/pair/order consistency of supplied event times; validate actual
timezone/type/lengths in the service as well. Deadline-versus-event policy is
not finalized (D-07); do not introduce an unapproved “late entries impossible”
business constraint.

The Phase 1 status CHECK deliberately permits only `draft`; a later migration
must expand/rebuild that constraint when D-11 and state transitions are approved.
Test rebuilding constraints on a populated local database before that later
migration. This avoids defining an accidental final lifecycle now.

Indexes: `(status, updated_at, id)` for event lists; `(created_by_user_id, id)`
for attribution queries if needed. Assignment filtering uses staff indexes.

### 2.3 `tournament_categories`

| Column | Type / constraint | Meaning |
| --- | --- | --- |
| `id` | TEXT PK | Category ID |
| `tournament_id` | TEXT FK → tournaments, required | Parent scope |
| `code` | TEXT, required; unique per event | Stable event-local identifier |
| `name` | TEXT, required | Display label |
| `team_size` | INTEGER > 0 | Doubles use two; not a global doubles-only restriction |
| `rules_text` | TEXT, default empty | Draft category rules/eligibility description |
| `sort_order` | INTEGER ≥ 0 | Display order |
| `is_active` | INTEGER boolean | Disable in a draft rather than hard-delete |
| `created_at`, `updated_at` | INTEGER | UTC |

Unique: `(tournament_id, code)`. Index `(tournament_id, is_active, sort_order, id)`.
Validate team-size/category semantics before registration is later enabled;
Phase 1 does not enforce an invented gender/partner policy.

Suggested templates are men's doubles, women's doubles, mixed doubles; templates
do not make the category list exhaustive. Existing casual codes such as
`mens_double` are not a reason to mutate casual records or reuse their rules.

### 2.4 `tournament_staff`

| Column | Type / constraint | Meaning |
| --- | --- | --- |
| `tournament_id` | TEXT FK → tournaments | Assigned event |
| `user_id` | INTEGER FK → users | Assigned account |
| `staff_role` | TEXT enum `organizer`, `supervisor` | Event-scoped responsibility |
| `assigned_by_user_id` | INTEGER FK → users | Admin attribution under D-03 proposal |
| `assigned_at` | INTEGER | UTC |
| `revoked_at` | INTEGER nullable | Inactive assignment |

Primary key: `(tournament_id, user_id, staff_role)`. One account can retain both
responsibilities when eligible; one role string must not accidentally replace
another. Index `(user_id, revoked_at, tournament_id)` for authorized event lists.
An assignment is effective only while its required account/capability remains
eligible. Revoking Organizer capability immediately disables Organizer authority
even if historical assignment rows remain present.

All category/staff commands increment the parent event revision to serialize
concurrent changes to the aggregate. Do not rely on UI buttons to coordinate.

### 2.5 `tournament_audit_log`

| Column | Type / constraint | Meaning |
| --- | --- | --- |
| `id` | TEXT PK | Audit record ID |
| `request_id` | TEXT, required | Stable mutation/idempotency key |
| `request_fingerprint` | TEXT, required | Hash of normalized operation payload |
| `tournament_id` | TEXT FK → tournaments, nullable | Null only for global Organizer grants |
| `actor_user_id` | INTEGER FK → users, required | Actual authenticated actor |
| `action` | TEXT, required | Allowlisted operation name |
| `target_type`, `target_id` | TEXT, required | Changed entity |
| `resource_revision` | INTEGER ≥ 1, required | Committed event or capability-grant revision |
| `before_json`, `after_json` | TEXT JSON objects, nullable | Minimal staff-readable change metadata |
| `created_at` | INTEGER, required | UTC |

Unique: `(actor_user_id, request_id)`. Index `(tournament_id, created_at, id)`.
Repeated IDs with different normalized payloads must not replay a different
command. Replays re-check authorization before returning any resource details.

Append-only through the application; no audit edit/delete API. Do not store
passwords, JWTs, secrets, raw authorization headers, or unnecessary private
account fields in snapshots. Store only fields needed to explain changes.

### 2.6 Foreign keys and parent consistency

- Declare/enforce references, but do not assume a FK enforces authorization.
- No cascading deletion of tournament history on user/event deletion. Use
  restrictive references and explicit future archive/retention policy (D-12).
- A category's supplied event must equal its stored parent for every operation.
- Existing user soft-deletion must not physically delete historical staff/audit.
- Test FK/check/unique behavior against real SQLite and local D1, including
  invalid parents and duplicate category/staff/grant records.

## 3. Atomic mutation requirements

The event/grant/category/staff mutation and audit append must either both commit
or both fail. Write protocols must guard current authorization and expected
revision inside the command, not just in a prior read.

See ARCHITECTURE.md §5 and P1-03 in TASKS.md. Required failure tests include
audit insert failure, invalid category FK, stale parent revision, concurrent
same-revision edits, revoked access, and repeated request IDs.

If the proven D1 implementation requires an explicit guarded command table,
document its fields/constraints here and approve the design adjustment before
application mutation routes. Do not add an undocumented table or claim
`batch` automatically solves authorization/idempotency races.

## 4. Future logical entities — not Phase 1 migrations

These names express dependencies, not approved implementation scope.
**2026-12-21 update:** `tournament_entries`, `tournament_entry_members`
and `tournament_matches` are now approved in the thin-slice form defined
in §7.2. Versioned `tournament_publications`, separate draw tables,
announcements and result-revision history remain unapproved/deferred;
§7 derives published lists/results from entry/match status instead.

| Later entity | Purpose / unresolved dependency |
| --- | --- |
| `tournament_entries`, `tournament_entry_members` | Category entries, partners; D-05/D-07 eligibility and confirmation. |
| `tournament_publications` | Versioned entry lists/draws/schedules/results; D-09 visibility and D-11 state model. |
| `tournament_draws`, `tournament_matches` | Seeds, byes, bracket dependencies, results; D-06 format/scoring. |
| `court_reservations`, possible participant reservation rows | Court/player interval conflicts; D-08 cross-module enforcement. |
| `tournament_announcements` | Published notices and changes; minimum private/public fields after D-09. |
| Match/result revision records | Score corrections and downstream advancement audit; approved in Phase 5. |

Do not reuse casual `matches` or `teams` for these entities. Separate storage
does not by itself prevent double-booking shared physical courts. An interval
overlap check done in a separate request is also not a concurrency guarantee;
Phase 4 must prove conflict-safe reservation/start commands.

Do not copy tournament wins into casual counters/leaderboards while D-10 is
unresolved. Phase 1 writes no scores of any kind.

## 5. Migration strategy after Phase 1 approval

1. Re-read the current head/schema/migrations; reserve the next unused number
   (`migrate_009_tournament_foundation.sql`).
2. Create additive tables/indexes/constraints only. No casual table rebuild,
   data reset, existing-role rewrite, remote command, or production backfill.
3. Update `schema.sql` so fresh databases match an upgraded existing database.
4. Validate both fresh-schema and upgrade paths in isolated local databases;
   compare tables/indexes/constraints and preserve representative casual rows.
5. Verify the same statements on local Wrangler D1, not only mocked adapters.
6. Migration is one-shot, explicitly tracked by the existing manual workflow;
   duplicate application should fail clearly rather than conceal schema drift.
7. Keep production migration/deployment instructions as an approval-gated
   checklist. Do not execute them as part of implementing/testing Phase 1.

Local recovery: discard/recreate only the isolated test database. Do not write a
destructive production “down” migration. Production rollback/data retention
requires its own reviewed operational plan before a later rollout.

## 6. Capacity and privacy

Scope and paginate event/staff/audit lists; keep query indexes aligned with
permission predicates. Do not claim performance or unlimited history capacity
without measurements. Future registration data collection and retention require
D-09/D-12 decisions. No new paid database/service is authorized by this design.

## 7. 2026-12-21 course-delivery migrations 010–012 (approved design)

Business rules: PRD.md §10 (BR-16–BR-22). Delivery: freeze 2026-12-23
evening, demo 2026-12-24, submission 2026-12-26. Numbers are allocated
centrally and must not be reused or edited in parallel branches; §5 steps
(backup/bookmark, fresh-vs-upgrade parity, local D1 proof, one-shot
application) still apply to each migration.

Conventions: tournament-domain tables keep TEXT UUID PKs and INTEGER UTC
epoch timestamps (§2). Campus and push tables are casual-domain, so they
use INTEGER PKs and `DATETIME` text like `users`/`notifications`; never
join the two timestamp styles without explicit conversion. References are
restrictive (no cascade deletes of history), per §2.6.

### 7.1 `migrate_010_multi_campus.sql`

New table `campuses`:

| Column | Type / constraint | Meaning |
| --- | --- | --- |
| `id` | INTEGER PK AUTOINCREMENT | Campus ID |
| `name` | TEXT UNIQUE NOT NULL, nonblank (app limit 80 chars) | Display name |
| `created_at` | DATETIME NOT NULL default now | Creation time |

Seeded by the migration (and in `schema.sql` for fresh DBs), in this order:
`Pukou Main Campus`, then `South Campus`.

`courts` changes:

- Add `campus_id` INTEGER NOT NULL FK → `campuses(id)`; unique
  `(campus_id, name)`; index `(campus_id, status)`.
- Backfill: the 3 existing courts get Pukou Main Campus (their names and
  IDs are unchanged). Seed two South Campus courts (`South Court 1`,
  `South Court 2`, status `available`).
- End state must be proven on a populated local DB: whether the migration
  rebuilds `courts` or uses add-column-plus-backfill, final schema has
  NOT NULL + FK, and existing `matches.court_id` / `current_match_id`
  references still resolve with identical IDs and statuses.

`court_sessions` changes:

- Add `campus_id` INTEGER NOT NULL FK → `campuses(id)`; replace the
  date-only unique index with UNIQUE `(campus_id, date)`; index
  `(campus_id, is_open)`.
- Backfill all pre-existing sessions to Pukou Main Campus. This cannot
  collide: the old schema allowed only one session per date globally.
  Backfill by campus *name* lookup, never by assumed literal ID.

`qr_tokens` and `check_ins` changes:

- Add `session_id` INTEGER FK → `court_sessions(id)`, index
  `(session_id, …)` on each. QR tokens are short-lived: new tokens must
  always set `session_id` (app invariant, enforced in the guarded write),
  and validation requires the token's session to be the currently open
  session for its campus. Legacy token rows may keep NULL and expire.
- Backfill `check_ins.session_id` from the Pukou session matching the
  check-in date where one exists; otherwise leave NULL (history only).
  New QR and manual check-ins must always write `session_id`.
- No campus column on `users`, `queue`, `settings`, or leaderboard
  aggregates: BR-16 keeps those global by decision.

### 7.2 `migrate_011_tournament_registration.sql`

`tournaments` changes (avoids rebuilding the Phase 1 status CHECK):

- Add `registration_status` TEXT NOT NULL DEFAULT `'draft'`
  CHECK IN (`draft`, `open`, `closed`); `tournaments.status` remains
  `draft` in this delivery. Add `draw_generated_at` INTEGER nullable.
  `registration_deadline_at` (existing) is informational; staff
  open/close is authoritative (PRD BR-18/D-05), no auto-close job.

New table `tournament_entries` (one team entry in one category):

| Column | Type / constraint | Meaning |
| --- | --- | --- |
| `id` | TEXT PK | Entry ID |
| `tournament_id` | TEXT FK → tournaments, required | Parent event |
| `category_id` | TEXT FK → tournament_categories, required | Parent category; must belong to the event |
| `status` | TEXT CHECK `pending`/`confirmed`/`rejected`/`expired`/`withdrawn`, default `pending` | Partner acceptance drives pending→confirmed (BR-18) |
| `seed` | INTEGER nullable, CHECK ≥ 1 | Set only at draw generation; partial UNIQUE `(tournament_id, category_id, seed)` WHERE `seed IS NOT NULL` |
| `created_by_user_id` | INTEGER FK → users, required | Inviting captain |
| `created_at`, `updated_at` | INTEGER, required | UTC; seed order = partner-acceptance time, not these |
| `revision` | INTEGER ≥ 1 | Optimistic concurrency, as §2.2 |

New table `tournament_entry_members` (partners are rows, not casual teams):

| Column | Type / constraint | Meaning |
| --- | --- | --- |
| `entry_id` | TEXT FK → tournament_entries | Parent entry |
| `user_id` | INTEGER FK → users | Member (must be approved at accept time) |
| `member_role` | TEXT CHECK `captain`/`partner` | Captain creates the entry |
| `status` | TEXT CHECK `invited`/`accepted`/`rejected` | Captain row starts `accepted`; partner starts `invited` |
| `invited_by_user_id` | INTEGER FK → users, required | Audit attribution |
| `responded_at` | INTEGER nullable | Set on accept/reject; acceptance order defines seeds |
| `created_at` | INTEGER, required | UTC |

PK `(entry_id, user_id)`; index `(user_id, status)`. An entry is
`confirmed` only when accepted members == `category.team_size` (2 for
doubles templates) — app-enforced in the same guarded batch as the
accept write. Reject/expiry keeps member rows as history; replacing a
partner before registration closes inserts a new member row. One
confirmed entry per player per category is a cross-table invariant: the
accept command must re-check (inside the batch, §3) that the user has no
other `accepted` member row in a confirmed entry of the same category,
and the race must be covered by a real-SQLite/local-D1 test.

New table `tournament_matches` (draw, schedule and result in one row set;
no separate draws table in this thin slice):

| Column | Type / constraint | Meaning |
| --- | --- | --- |
| `id` | TEXT PK | Match ID |
| `tournament_id`, `category_id` | TEXT FKs, required | Parent event/category |
| `round` | INTEGER ≥ 1, required | 1 = first round |
| `position` | INTEGER ≥ 1, required | Slot within (category, round); UNIQUE `(category_id, round, position)` |
| `entry1_id`, `entry2_id` | TEXT FK → tournament_entries, nullable | NULL = bye (first round only) or feeder not yet decided |
| `next_match_id` | TEXT FK → tournament_matches, nullable | Advancement target |
| `next_slot` | INTEGER CHECK 1/2, nullable | Which entry slot the winner takes; pair-consistent with `next_match_id` |
| `scheduled_court_id` | INTEGER FK → courts, nullable | Campus court from §7.1 |
| `scheduled_start_at` | INTEGER nullable | UTC epoch; slot is `[start, start + 1800)` (BR-20) |
| `status` | TEXT CHECK `scheduled`/`in_progress`/`completed` | `completed` is terminal (BR-21) |
| `score_text` | TEXT nullable | Plain-text score, validated length |
| `winner_entry_id` | TEXT FK → tournament_entries, nullable; CHECK it equals `entry1_id` or `entry2_id` when set | Locked on completion |
| `completed_by_user_id`, `completed_at` | INTEGER FK / INTEGER, nullable pair | Set together at completion |
| `created_at`, `updated_at`, `revision` | INTEGER ≥ 1 / epoch | UTC + concurrency, as §2.2 |

Pair-consistency CHECKs: court/start are both NULL or both set;
`next_match_id`/`next_slot` are both NULL or both set; `completed`
requires score, winner, completer and time. Indexes:
`(tournament_id, category_id, scheduled_start_at)` for schedules and
`(scheduled_court_id, scheduled_start_at)` for conflict checks.
Draw generation writes all first-round rows (plus feeder links) in one
idempotent audited batch and is rejected if re-run once any match in the
category is scheduled or completed. Completing a match writes the winner
into the `next_match` slot in the same batch; completing into an
already-completed next match, or editing a `completed` row, is rejected.
A provisional `score_text` may be recorded while `in_progress`; only
completion locks it (BR-21).

Conflict rule (application query inside the guarded scheduling batch,
BR-20): reject if the 30-minute slot overlaps any other
`tournament_matches` row on the same court, or any match (any category)
containing a player who is an accepted member of either entry, or the
court is currently occupied by a live casual match
(`courts.status = 'occupied'`). Adjacent slots (`start == other_end`)
do not conflict. Casual matches have no future reservations, so no
casual interval query exists — this limitation is stated, not hidden.

Standings are derived by query from `completed` tournament matches;
there is no standings table and no write to casual counters (BR-21/D-10).

### 7.3 `migrate_012_push_subscriptions.sql`

New table `push_subscriptions` (casual domain: INTEGER PK, DATETIME):

| Column | Type / constraint | Meaning |
| --- | --- | --- |
| `id` | INTEGER PK AUTOINCREMENT | Subscription row |
| `user_id` | INTEGER FK → users, required | Owning user; index `(user_id)` |
| `endpoint` | TEXT UNIQUE NOT NULL | Browser push endpoint (device identity) |
| `p256dh`, `auth` | TEXT NOT NULL | Web Push client keys, length-bounded in validation |
| `user_agent` | TEXT nullable | Diagnostics only |
| `created_at`, `last_seen_at` | DATETIME NOT NULL | Upsert refreshes both |

Re-subscribing the same endpoint upserts keys/owner
(`ON CONFLICT(endpoint)`) — one browser profile therefore maps to the
most recently subscribed user; the route requires authentication.
`users.push_subscription` is deprecated by this migration: stop writing
it, do not migrate its values (they lack separate key fields), and leave
the column in place (dropping it needs a table rebuild — deferred).
There is no delivery-log table in this slice: sender prunes
subscriptions on 404/410, logs failures, and never fails the originating
match workflow. VAPID keys are environment secrets, never stored in D1.

### 7.4 Parity, safety and required tests for 010–012

- `schema.sql` updated in the same commits so fresh DBs equal upgraded
  DBs (campus seeds and South courts included); counts after production
  migration: users/matches/settings/sessions preserved, courts 3 → 5
  (the +2 are the intentional South Campus seeds), FK check clean.
- Local proofs before any remote run (real SQLite **and** local Wrangler
  D1, on populated copies): courts rebuild/backfill preserving match
  references; duplicate `(campus, date)` session rejected while same
  date on different campuses succeeds; token/check-in `session_id`
  backfill; partner accept race (one confirmed entry per player);
  draw generation determinism (same confirmed entries → same seeds,
  byes to top seeds); slot-overlap boundaries (overlap rejected,
  adjacent accepted, casual-occupied court rejected); completion locks
  score/winner and advances exactly one feeder slot; push endpoint
  upsert transfers ownership and prunes dead endpoints in tests.
- Production application follows the `migrate_009` pattern (§5/TASKS.md
  §6): Time Travel bookmark + logical export first, one-shot apply,
  count/FK verification, no demo seeds or secrets in the migration.
