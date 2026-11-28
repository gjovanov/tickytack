# Deployment

## Docker

```bash
# Start everything (MongoDB + app)
docker compose up --build

# Start only MongoDB
docker compose up -d mongo
```

The app runs on port 3001 in production mode, serving both the API and the built Vue SPA.

### Docker Compose Services

| Service | Image | Port | Description |
|---------|-------|------|-------------|
| `mongo` | mongo:7 | 27017 | MongoDB database |
| `app` | Dockerfile | 3001 | API + static UI |

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `MONGODB_URI` | `mongodb://localhost:27017/tickytack` | MongoDB connection string |
| `JWT_SECRET` | `default_secret_change_me` | JWT signing secret |
| `HOST` | `localhost` | API server hostname |
| `PORT` | `3001` | API server port |
| `ACTIVATION_TOKEN_TTL_MINUTES` | `1440` | How long an emailed activation link lasts (24 hours); a sign-up holds its seat as long |

### Environment Files

| File | Purpose |
|------|---------|
| `.env` | Development defaults |
| `.env.test` | Test overrides (separate DB, etc.) |

## Seed Data

The seed script populates the database with sample data for development:

```bash
bun run packages/tests/seed/seed.ts
```

### Seeded Entities

| Entity | Data |
|--------|------|
| **Organization** | Sample Co (slug: `sample-co`, 8h workday, week starts Monday) |
| **Users** | `gjovanov` (admin, password: `admin123`), `adoe` (member, password: `member123`) |
| **Projects** | Core Platform (`CORE`, blue `#1976D2`), Customer Portal (`PORTAL`, orange `#E65100`) |
| **Tickets** | `CORE-101` (high, in_progress), `CORE-102` (medium, open), `PORTAL-100` (high, done), `PORTAL-101` (highest, in_progress) |
| **Time Entries** | 10 entries across current week, mixed between both users and projects |

### Seed Data Flow

```mermaid
graph LR
    Seed["seed.ts"] --> Org["Create Sample Co org"]
    Org --> Users["Create 2 users<br/>gjovanov + adoe"]
    Users --> Projects["Create 2 projects<br/>CORE + PORTAL"]
    Projects --> Tickets["Create 4 tickets<br/>with auto-keys"]
    Tickets --> Entries["Create 10 time entries<br/>across current week"]

    style Seed fill:#e65100,color:#fff
```

## Internationalization (i18n)

### Supported Locales

| Locale | Language | Status |
|--------|----------|--------|
| `en` | English | Complete |
| `de` | German | Complete |

### Translation Files

Located in `packages/ui/src/locales/{en,de}/`:

| Module | Keys | Description |
|--------|------|-------------|
| `auth.ts` | login, register, fields | Authentication forms |
| `nav.ts` | menu items | Navigation labels |
| `common.ts` | actions, labels | Shared UI text |
| `timesheet.ts` | calendar, entries | Timesheet interface |
| `admin.ts` | CRUD labels | Admin panel |
| `export.ts` | preview, table headers | Export page + preview |
| `validation.ts` | field rules | Form validation messages |
| `errors.ts` | error messages | API error display |
| `messages.ts` | notifications | Success/info messages |

### Adding a New Locale

1. Create a new directory under `packages/ui/src/locales/` (e.g., `fr/`)
2. Copy the module structure from `en/` and translate all strings
3. Add the locale to `SUPPORTED_LOCALES` in `packages/ui/src/locales/index.ts`
4. Add column header translations to `packages/reporting/excel/timesheet.excel.ts` and `packages/reporting/pdf/timesheet.pdf.ts`

### Export Localization

Excel and PDF generators have their own locale maps for column headers:

```typescript
// packages/reporting/excel/timesheet.excel.ts
const columnHeaders = {
  en: { date: 'Date', start: 'Start', end: 'End', hours: 'Hours', ... },
  de: { date: 'Datum', start: 'Beginn', end: 'Ende', hours: 'Stunden', ... },
}
```

## Production Build

```bash
# Build the Vue SPA
bun run --filter '@ttt/ui' build

# Start the API (serves built UI from dist/)
bun run packages/api/src/index.ts
```

The Elysia server uses `@elysiajs/static` to serve the built Vue SPA alongside the API on port 3001.

## Erasing a person on request

The Data Deletion page tells people to email privacy@ from the address they sign in with; the
erasure is due within 30 days. Act only on a request that came from that address (or is otherwise
proven to be the person's). Facebook's own deletion requests need nothing: its callback erases at
once (`POST /facebook/data-deletion`).

`scripts/erase-person.ts` runs the same erasure (`packages/services/src/biz/identity/erasure.service.ts`).
In production, run it in the app pod, never in `mongodb-0`, and back up first:

```bash
# What would go: the account, each membership with what happens to its org, sessions, emails.
kubectl -n tickytack exec deploy/tickytack -- sh -c 'cd /app && bun run scripts/erase-person.ts someone@example.com'
# Erase. Takes about 35 s: it waits for the API's 30 s session cache, then sweeps again.
kubectl -n tickytack exec deploy/tickytack -- sh -c 'cd /app && bun run scripts/erase-person.ts someone@example.com --execute'
```

Addresses are masked in the output (`--show-emails` shows them). Where the person was an org's
last active admin, its longest-standing active manager (else member) becomes admin; an org with
nobody active left is deleted with everything in it. One Stripe still bills cannot be deleted, so
`--execute` refuses until its subscription is cancelled in Stripe (`--leave-billed` erases the
person anyway and leaves that org without an active member). A membership of *another* account
that carries the address is listed and kept: ask whether that account is theirs too.

The run ends with a confirmation code. Reply to the person with it and the status page,
`https://tickytack.app/deletion-status?id=<code>`. The record holds no address. The backups in
`~/backups/tickytack/` on mars still hold the person's data until they are deleted.
