# Pickleball Courts

A full-stack application for running college pickleball sessions, from QR check-in and waiting queues to match assignment, scoring, player history, and administrative tournament setup.

**Hosted application:** [pickleball-courts-d39.pages.dev](https://pickleball-courts-d39.pages.dev)

The landing page is public. Player, supervisor, and administrator workflows require an account and the appropriate approval or role; the hosted application is not an anonymous test sandbox.

## Features

- Player registration, login, approval, profiles, and role-based dashboards
- Supervisor court opening/closing, court state, reservations, and QR generation
- Authenticated QR check-in, checkout, queue join/leave, and manual check-in
- Match creation, automatic assignment, start, cancellation, scoring, and completion
- Live court, queue, match, and check-in updates over Server-Sent Events
- Personal/all-club match history and derived leaderboards
- In-app notifications and an administrative daily reset
- Persistent D1-backed API rate limits
- PWA assets and installable frontend behavior
- Tournament foundation for drafts, organizers, categories, staff assignments, and audit records

Tournament registration, draws, scheduling, scoring, and publication are not represented as a complete tournament engine in the current source.

## Architecture

```text
React 19 + Vite SPA/PWA
          |
          | HTTPS / Bearer JWT / SSE
          v
Cloudflare Pages Functions
          |
          v
Cloudflare D1 (SQLite)
```

Pages Functions provide the API; no separate Node application server is required. Live streams poll D1 for snapshots, so database read load grows with connected clients.

## Requirements

- Node.js 24 or newer
- npm
- A Cloudflare account for D1 and deployment work

## Local setup

Install the locked dependency set:

```bash
npm ci --ignore-scripts
```

Create an untracked `.dev.vars` file containing a random JWT secret of at least 32 characters:

```dotenv
JWT_SECRET=replace-with-a-random-secret-at-least-32-characters-long
```

For a new local database, initialize the current schema:

```bash
npx wrangler d1 execute pickleball-courts --local --file=./schema.sql
```

Then build the frontend and run it with Pages Functions and the local D1 binding:

```bash
npm run dev
```

Wrangler prints the local URL. `npm run preview` serves static assets only and does not provide the API.

### Existing databases

Do not apply `schema.sql` over an existing database. Review and apply only the pending numbered migration files in order. Remote schema changes require an explicit target review; `migrate_009_tournament_foundation.sql` has separate operational documentation under `docs/tournaments/phase-1/`.

## Privileged local accounts

The repository includes local D1 helpers:

```bash
node create-admin.js admin002 "StrongPassword" "Admin Name"
node create-supervisor.js supervisor002 "StrongPassword" "Supervisor Name"
```

These scripts target local D1. Production role changes should be performed only by an authorized operator through a reviewed process; do not copy placeholder credentials into a deployed environment.

## Development commands

```bash
npm run dev                 # build and run Pages locally with D1
npm run build               # build the frontend
npm run lint                # lint source, Functions, scripts, and tests
npm test                    # API and UI tests
npm run test:api            # Node API/utility tests
npm run test:ui             # Vitest React tests
npm run check:functions     # compile Pages Functions
npm run check               # lint, tests, build, and Functions compilation
```

Run the quality gate before deployment:

```bash
npm run check
npm audit
```

`.github/workflows/validate.yml` runs the locked install, `npm run check`, and `npm audit` for pushes and pull requests.

## Deployment

`wrangler.toml` defines the `pickleball-courts` Pages project output and separate production and preview D1 bindings. Set the JWT secret for the intended Pages project outside the repository:

```bash
npx wrangler pages secret put JWT_SECRET --project-name YOUR_PAGES_PROJECT
```

After reviewing the target database and any pending migrations, the repository deployment command is:

```bash
npm run deploy
```

The repository does not provision a scheduled Worker. `functions/scheduled/auto-close-court.js` is reusable logic, but automatic closing requires a separately configured Worker and cron trigger. Until that exists and is verified, use authenticated supervisor/admin close and reset workflows.

## Security boundaries

- Registrations require administrative approval.
- Authentication requires a configured JWT secret; there is no intended fallback key.
- API authorization derives identity and role server-side.
- QR check-in derives player identity from the authenticated session.
- Rate-limit state is stored in D1.
- The frontend stores a bearer token in local storage, so an XSS issue could expose it.
- Existing tokens do not provide immediate revocation.

These are implementation boundaries, not a security certification.

## Current limitations

- No public role-switching or seeded dashboard demo
- SSE uses per-connection polling rather than event-driven fan-out
- Browser push notifications are not implemented
- Automatic court closing requires separate scheduled deployment
- Tests are focused regressions rather than a complete browser/D1 concurrency suite
- Tournament work currently covers administrative foundations rather than the full competition lifecycle

## Repository map

```text
src/                    React application
src/features/tournaments/ Tournament administration UI
functions/api/          Auth, court, queue, match, history, notification, and tournament APIs
functions/scheduled/    Auto-close routine requiring separate scheduling
schema.sql              Current schema for new databases
migrate_*.sql           Ordered changes for existing databases
tests/                  API, utility, D1, and UI tests
docs/tournaments/       Tournament rollout and migration notes
wrangler.toml           Pages and D1 configuration
```

## License

Licensed under the [MIT License](LICENSE).
