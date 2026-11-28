/**
 * Multi-org sign-in: give every `User` an `Identity` (one per person, grouped by normalized email).
 * The rules are in `packages/services/src/biz/identity/identity-migration.service.ts`.
 *
 *   MONGODB_URI=… bun run scripts/migrate-identities.ts                                # DRY RUN (default)
 *   MONGODB_URI=… bun run scripts/migrate-identities.ts --report plan.json             # + full plan, no hashes
 *   MONGODB_URI=… bun run scripts/migrate-identities.ts --keep-password a@b.example=vega  (repeatable)
 *   MONGODB_URI=… bun run scripts/migrate-identities.ts --execute [--keep-password …]
 *   MONGODB_URI=… bun run scripts/migrate-identities.ts --rollback idmig-2026-…
 *   MONGODB_URI=… bun run scripts/migrate-identities.ts --show-emails                  # unmasked output
 *
 * `MONGODB_URI` is required: there is no default, so the script never runs against a database
 * nobody named.
 *
 * A merged identity (one email, several orgs) gets NO password unless `--keep-password` names the
 * org whose password it keeps. Name it only when the person chose that password themselves (an
 * admin-set password would hand that admin the person's other orgs). A person left with no
 * password and no provider link cannot sign in until they set a password by email ("Forgot
 * password?", which needs an address they can read): `--execute` refuses while the plan has any
 * (`no-sign-in-method`), unless `--allow-no-sign-in` says that is intended.
 *
 * Every password the migration carries (kept, or a person's only one) is marked `legacy`. It signs
 * in exactly as before, but founding or joining another org asks the person to make it their own
 * first: account menu, Change password (the same password is accepted).
 *
 * The dry run writes nothing, not even an index, so it is safe before the release is deployed.
 * `--execute` refuses until the deployed app has built the unique indexes it relies on.
 */
import { writeFileSync } from 'node:fs'
// The db package's own mongoose: the one its models are registered on.
import { mongoose } from '../packages/db/src/connection'
import { Identity, Org, User } from '../packages/db/src/models/index'
import {
  executeIdentityMigration,
  loadMigrationInput,
  normalizeEmail,
  planIdentityMigration,
  rollbackIdentityMigration,
  type MigrationPlan,
  type MigrationUser,
  type PlannedIdentity,
} from '../packages/services/src/biz/identity/identity-migration.service'

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const values = (name: string) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []))
const execute = flag('--execute')
const rollbackRun = values('--rollback')[0]
const reportPath = values('--report')[0]
const showEmails = flag('--show-emails')
const allowNoSignIn = flag('--allow-no-sign-in')

function mask(email: string): string {
  if (showEmails) return email
  const [local, domain] = email.split('@')
  return `${local.slice(0, 2)}${'*'.repeat(Math.max(1, local.length - 2))}@${domain ?? ''}`
}
const day = (d?: Date) => (d ? new Date(d).toISOString().slice(0, 10) : '-')

/** Where we are writing, without the credentials. */
function describeUri(uri: string): string {
  try {
    const u = new URL(uri)
    return `${u.protocol}//${u.host}${u.pathname}`
  } catch {
    return '(unparseable MONGODB_URI)'
  }
}

/**
 * The migration's guarantees ARE these unique indexes (one identity per email, one per provider
 * account, one membership per person per org). The deployed app builds them at startup; a run
 * against a database that lacks them would be writing without its safety net, so it refuses.
 */
async function requireUniqueIndexes() {
  const keys = async (c: { indexes(): Promise<any[]> }) =>
    (await c.indexes().catch(() => [])).filter((i) => i.unique).map((i) => JSON.stringify(i.key))
  const identity = await keys(Identity.collection)
  const users = await keys(User.collection)
  const missing = [
    !identity.includes('{"email":1}') && 'identities {email}',
    !identity.includes('{"oauthProviders.provider":1,"oauthProviders.providerId":1}') && 'identities {provider, providerId}',
    !users.includes('{"identityId":1,"orgId":1}') && 'users {identityId, orgId}',
  ].filter(Boolean)
  if (missing.length) {
    throw new Error(
      `refusing to write: unique index missing (${missing.join('; ')}). Deploy the release that carries ` +
        'the Identity model first; the app builds these indexes when it starts.',
    )
  }
}

async function main() {
  const uri = process.env.MONGODB_URI
  if (!uri) throw new Error('MONGODB_URI is required (there is no default).')
  console.log(`Database: ${describeUri(uri)}`)

  // A dry run must not write, and Mongoose does by default: on connect it creates every compiled
  // model's collection and builds its indexes. Leave that to the deployed app.
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false })

  if (rollbackRun) {
    const undone = await rollbackIdentityMigration(rollbackRun)
    // A typo in the run id must not read as a successful undo.
    if (undone.removed === 0 && undone.unlinked === 0) {
      throw new Error(`--rollback ${rollbackRun}: no identities carry this run id (unknown run, or already rolled back). Nothing changed.`)
    }
    console.log(`Rolled back ${rollbackRun}: removed ${undone.removed} identities, unlinked ${undone.unlinked} users.`)
    return
  }

  const orgs = await Org.find({}, { slug: 1 }).lean().exec()
  const slugOf = new Map(orgs.map((o) => [String(o._id), o.slug]))
  const idOfSlug = new Map(orgs.map((o) => [o.slug, String(o._id)]))

  const keepPassword = new Map<string, string>()
  for (const spec of values('--keep-password')) {
    const [email, slug] = spec.split('=')
    const orgId = idOfSlug.get((slug ?? '').trim().toLowerCase())
    if (!email || !orgId) throw new Error(`--keep-password ${spec}: expected <email>=<org slug> with a real org slug`)
    keepPassword.set(normalizeEmail(email), orgId)
  }

  const input = await loadMigrationInput()
  const plan = planIdentityMigration(input.users, {
    keepPassword,
    existingIdentityEmails: input.existingIdentityEmails,
    existingLinks: input.existingLinks,
  })
  const userById = new Map(input.users.map((u) => [String(u._id), u]))
  const roles = new Map(
    (await User.find({}, { role: 1 }).lean().exec()).map((u) => [String(u._id), u.role as string]),
  )

  printSummary(plan, userById, roles, slugOf)

  if (reportPath) {
    const strip = (p: PlannedIdentity) => {
      const { password: _hash, ...rest } = p
      return { ...rest, hasPassword: !!p.password, orgSlugs: p.orgIds.map((id) => slugOf.get(String(id)) ?? String(id)) }
    }
    writeFileSync(reportPath, JSON.stringify({ ...plan, identities: plan.identities.map(strip) }, null, 2))
    console.log(`\nFull plan written to ${reportPath} (no password hashes).`)
  }

  if (!execute) {
    console.log('\nDRY RUN: nothing was written. Re-run with --execute to apply.')
    return
  }

  const stranded = plan.identities.filter((i) => i.flags.includes('no-sign-in-method'))
  if (stranded.length && !allowNoSignIn) {
    throw new Error(
      `refusing to write: ${stranded.length} person(s) would have no way to sign in (listed above). ` +
        'Give the merged ones --keep-password, or pass --allow-no-sign-in if that is intended.',
    )
  }
  await requireUniqueIndexes()
  const runId = `idmig-${new Date().toISOString().replace(/[:.]/g, '-')}`
  const result = await executeIdentityMigration(plan, runId)
  console.log(`\nEXECUTED ${runId}: created ${result.created} identities, linked ${result.linked} users.`)
  if (result.skippedUsers) {
    console.log(`  ${result.skippedUsers} user(s) gained another identity after the plan was made; left as they are.`)
  }
  for (const f of result.failed) console.log(`  FAILED ${mask(f.email)}: ${f.error}`)
  console.log(`Undo with: bun run scripts/migrate-identities.ts --rollback ${runId}`)
}

function printSummary(
  plan: MigrationPlan,
  userById: Map<string, MigrationUser>,
  roles: Map<string, string>,
  slugOf: Map<string, string | undefined>,
) {
  const merged = plan.identities.filter((i) => i.flags.includes('multi-org'))
  const singles = plan.identities.length - merged.length
  const flagCounts = new Map<string, number>()
  for (const p of plan.identities) for (const f of p.flags) flagCounts.set(f, (flagCounts.get(f) ?? 0) + 1)

  console.log('Identity migration plan')
  console.log(`  users already linked:   ${plan.alreadyLinked}`)
  console.log(`  identities to create:   ${plan.identities.length} (${singles} single-org, ${merged.length} merged)`)
  console.log(`  flags:                  ${[...flagCounts].map(([f, n]) => `${f}=${n}`).join(', ') || 'none'}`)

  console.log(`\nMerged identities (${merged.length}): one person, several orgs.`)
  for (const p of merged) {
    console.log(`  ${mask(p.email)}  [${p.flags.filter((f) => f !== 'multi-org').join(', ')}]`)
    for (const id of p.userIds.map(String)) {
      const u = userById.get(id)
      const providers = (u?.oauthProviders ?? []).map((l) => l.provider).join('+') || 'no OAuth'
      console.log(
        `      ${(slugOf.get(String(u?.orgId)) ?? String(u?.orgId)).padEnd(18)} ${String(u?.username).padEnd(26)} ` +
          `${(roles.get(id) ?? '?').padEnd(8)} ${u?.password ? 'password' : 'no password'} · ${providers} · ` +
          `${u?.isActive ? 'active' : 'inactive'} · created ${day(u?.createdAt)}` +
          `${p.passwordFromUserId && String(p.passwordFromUserId) === id ? '  <- password kept' : ''}`,
      )
    }
  }

  // The list to settle BEFORE --execute: these people cannot sign in until they set a password by
  // email, which only works for an address they can read.
  const stranded = plan.identities.filter((i) => i.flags.includes('no-sign-in-method'))
  if (stranded.length) {
    console.log(`\nNo way to sign in after the migration (${stranded.length}): no password and no provider link left.`)
    console.log('  A merged one can take --keep-password; --execute refuses until this list is empty or --allow-no-sign-in.')
    for (const p of stranded) {
      const where = p.orgIds.map((id) => slugOf.get(String(id)) ?? String(id)).join(', ')
      const why = p.flags.filter((f) => f === 'multi-org' || f.endsWith('-dropped')).join(', ') || 'had no password or link'
      console.log(`  ${mask(p.email).padEnd(32)} ${p.usernames.join('/').padEnd(30)} ${where}  [${why}]`)
    }
  }

  const orgOnly = plan.identities.filter((i) => i.flags.includes('org-sign-in-only'))
  if (orgOnly.length) {
    console.log(`\nSign in to one org only, through its organization field (${orgOnly.length}): their only link stays on that membership.`)
    for (const p of orgOnly) console.log(`  ${mask(p.email).padEnd(32)} ${p.usernames.join('/')}`)
  }

  if (plan.conflicts.length) {
    console.log(`\nConflicts (${plan.conflicts.length}): left alone.`)
    for (const c of plan.conflicts) console.log(`  ${mask(c.email)}: ${c.reason} (${c.userIds.length} user(s))`)
  }
  if (plan.contestedLinks.length) {
    console.log(`\nContested provider links (${plan.contestedLinks.length}): one provider account under several emails, dropped.`)
    for (const l of plan.contestedLinks) console.log(`  ${l.provider}: ${l.emails.map(mask).join(', ')}`)
  }
  if (plan.usernameCollisions.length) {
    console.log(`\nUsernames shared by different people (${plan.usernameCollisions.length}): they sign in by email or org.`)
    for (const c of plan.usernameCollisions.slice(0, 25)) console.log(`  ${c.username}: ${c.emails.length} people`)
    if (plan.usernameCollisions.length > 25) console.log(`  ... and ${plan.usernameCollisions.length - 25} more (see --report)`)
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
  .finally(() => mongoose.disconnect())
