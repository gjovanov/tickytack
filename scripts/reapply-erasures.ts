/**
 * Apply again every recorded erasure whose people are back (`reapplyErasures`,
 * `packages/services/src/biz/identity/erasure.service.ts`): what the API does each time it starts,
 * run at once. `restore.sh` (tickytack-deploy, `scripts/backup/`) runs it straight after a restore,
 * so the pod serving meanwhile does not serve the restored data of people erased since the backup.
 * Ids only in the output.
 *
 *   MONGODB_URI=… bun run scripts/reapply-erasures.ts
 *   kubectl -n tickytack exec deploy/tickytack -- sh -c 'cd /app && bun run scripts/reapply-erasures.ts'
 */
// The db package's own mongoose: the one its models are registered on.
import { mongoose } from '../packages/db/src/connection'
import { reapplyErasures } from '../packages/services/src/biz/identity/erasure.service'

async function main() {
  const uri = process.env.MONGODB_URI
  if (!uri) throw new Error('MONGODB_URI is required (there is no default).')
  // Indexes are the deployed app's business.
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false })
  const redone = await reapplyErasures()
  console.log(
    redone.reapplied.length
      ? `Erasures applied again: ${redone.reapplied.join(', ')} (${redone.memberships} membership(s), ${redone.timeEntries} time entries); ${redone.recorded} recorded`
      : `Erasures: ${redone.recorded} recorded, none to apply again`,
  )
  for (const orgId of redone.billedOrgsLeft) {
    console.log(`Left without an active member while Stripe still bills it: org ${orgId}. Cancel it in Stripe, then delete the org.`)
  }
}

main()
  .catch((err) => {
    console.error(`reapply-erasures: ${err?.message ?? err}`)
    process.exitCode = 1
  })
  .finally(() => mongoose.disconnect())
