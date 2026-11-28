import { connectDB, disconnectDB } from 'db/src/connection'
import { Org, User, Identity, Project, Ticket, TimeEntry, Invite } from 'db/src/models'
import { addDays, startOfWeek } from 'date-fns'
// The specs use two orgs: the integration tests' seed org (`sample-co`, gjovanov / admin123: every
// signed-in spec) and Acme Labs below (billing, Jira import). Seeding only one of them left half
// the suite without its data.
import { seed as seedTestsOrg } from '../tests/seed/seed'
import {
  executeIdentityMigration,
  loadMigrationInput,
  planIdentityMigration,
} from '../services/src/biz/identity/identity-migration.service'

async function globalSetup() {
  await connectDB()

  // Clean existing data
  await Promise.all([
    Org.deleteMany({}),
    User.deleteMany({}),
    Identity.deleteMany({}),
    Project.deleteMany({}),
    Ticket.deleteMany({}),
    TimeEntry.deleteMany({}),
    Invite.deleteMany({}),
  ])

  // First, because it clears what it seeds. On Pro, so the create-project, add-user and export
  // specs have room: it already holds the Free plan's 2 projects. Acme Labs stays Free for the
  // plan-limit specs.
  const testsOrg = await seedTestsOrg()
  await Org.updateOne({ _id: testsOrg.org._id }, { $set: { 'subscription.plan': 'pro' } })

  // Create org
  const org = await Org.create({
    name: 'Acme Labs',
    slug: 'acme-labs',
    settings: { weekStartsOn: 1, workingHoursPerDay: 8 },
  })

  // Create users
  const adminPassword = await Bun.password.hash('admin123')
  const memberPassword = await Bun.password.hash('member123')

  const admin = await User.create({
    email: 'sarah@acmelabs.io',
    username: 'sarahc',
    password: adminPassword,
    firstName: 'Sarah',
    lastName: 'Connor',
    role: 'admin',
    orgId: org._id,
    isActive: true,
  })

  const member = await User.create({
    email: 'mike@acmelabs.io',
    username: 'mikeb',
    password: memberPassword,
    firstName: 'Mike',
    lastName: 'Barnes',
    role: 'member',
    orgId: org._id,
    isActive: true,
  })

  // Set org owner
  await Org.findByIdAndUpdate(org._id, { ownerId: admin._id })

  // Create projects
  const webApp = await Project.create({
    name: 'Web Platform',
    key: 'WEB',
    description: 'Main web application',
    orgId: org._id,
    leadId: admin._id,
    color: '#1976D2',
    isActive: true,
  })

  const mobileApp = await Project.create({
    name: 'Mobile App',
    key: 'MOB',
    description: 'iOS and Android mobile app',
    orgId: org._id,
    leadId: admin._id,
    color: '#E65100',
    isActive: true,
  })

  // Create tickets
  const tickets = await Promise.all([
    Ticket.create({
      key: 'WEB-101',
      summary: 'Redesign dashboard layout',
      description: 'New grid-based responsive dashboard',
      projectId: webApp._id,
      orgId: org._id,
      reporterId: admin._id,
      assigneeId: admin._id,
      status: 'in_progress',
      priority: 'high',
      sequenceNumber: 101,
    }),
    Ticket.create({
      key: 'WEB-102',
      summary: 'Add dark mode support',
      projectId: webApp._id,
      orgId: org._id,
      reporterId: admin._id,
      assigneeId: member._id,
      status: 'open',
      priority: 'medium',
      sequenceNumber: 102,
    }),
    Ticket.create({
      key: 'MOB-100',
      summary: 'Push notification service',
      description: 'Firebase Cloud Messaging integration',
      projectId: mobileApp._id,
      orgId: org._id,
      reporterId: admin._id,
      assigneeId: admin._id,
      status: 'done',
      priority: 'high',
      sequenceNumber: 100,
    }),
    Ticket.create({
      key: 'MOB-101',
      summary: 'Offline sync engine',
      description: 'Background data sync with conflict resolution',
      projectId: mobileApp._id,
      orgId: org._id,
      reporterId: admin._id,
      assigneeId: member._id,
      status: 'in_progress',
      priority: 'highest',
      sequenceNumber: 101,
    }),
  ])

  // Create time entries for current week
  const weekStart = startOfWeek(new Date(), { weekStartsOn: 1 })

  const timeEntries = [
    { userId: admin._id, ticketId: tickets[0]._id, projectId: webApp._id, dayOffset: 0, start: '08:00', end: '12:00' },
    { userId: admin._id, ticketId: tickets[2]._id, projectId: mobileApp._id, dayOffset: 0, start: '13:00', end: '17:00' },
    { userId: admin._id, ticketId: tickets[0]._id, projectId: webApp._id, dayOffset: 1, start: '08:00', end: '11:00' },
    { userId: admin._id, ticketId: tickets[3]._id, projectId: mobileApp._id, dayOffset: 1, start: '11:30', end: '17:00' },
    { userId: admin._id, ticketId: tickets[2]._id, projectId: mobileApp._id, dayOffset: 2, start: '09:00', end: '12:30' },
    { userId: admin._id, ticketId: tickets[3]._id, projectId: mobileApp._id, dayOffset: 2, start: '13:30', end: '17:00' },
    { userId: member._id, ticketId: tickets[1]._id, projectId: webApp._id, dayOffset: 3, start: '08:00', end: '12:00' },
    { userId: member._id, ticketId: tickets[3]._id, projectId: mobileApp._id, dayOffset: 3, start: '13:00', end: '17:00' },
    { userId: admin._id, ticketId: tickets[0]._id, projectId: webApp._id, dayOffset: 4, start: '08:00', end: '12:00' },
    { userId: member._id, ticketId: tickets[1]._id, projectId: webApp._id, dayOffset: 4, start: '09:00', end: '15:00' },
  ]

  for (const te of timeEntries) {
    const date = addDays(weekStart, te.dayOffset)
    const [sh, sm] = te.start.split(':').map(Number)
    const [eh, em] = te.end.split(':').map(Number)
    const duration = eh * 60 + em - (sh * 60 + sm)

    await TimeEntry.create({
      orgId: org._id,
      userId: te.userId,
      ticketId: te.ticketId,
      projectId: te.projectId,
      date,
      startTime: te.start,
      endTime: te.end,
      durationMinutes: duration,
    })
  }

  // One person in two orgs of their own (multi-org spec), so the other specs' seat counts stay as
  // they are: a password of their own, member in North Co, admin in South Co.
  const [north, south] = await Promise.all(
    [['North Co', 'north-co'], ['South Co', 'south-co']].map(([name, slug]) =>
      Org.create({ name, slug, settings: { weekStartsOn: 1, workingHoursPerDay: 8 } }),
    ),
  )
  const pat = await Identity.create({
    email: 'pat@multi.example',
    password: await Bun.password.hash('multi123'),
    passwordSetBy: 'self',
    passwordChangedAt: new Date(),
    firstName: 'Pat',
    lastName: 'Multi',
    isActive: true,
    emailVerified: true,
  })
  for (const [o, role] of [[north, 'member'], [south, 'admin']] as const) {
    const member = await User.create({
      email: 'pat@multi.example', username: 'pat', firstName: 'Pat', lastName: 'Multi',
      role, orgId: o._id, identityId: pat._id, isActive: true,
    })
    if (role === 'admin') await Org.findByIdAndUpdate(o._id, { ownerId: member._id })
  }

  // Everyone else becomes a person the way production does after the multi-org release.
  const input = await loadMigrationInput()
  const plan = planIdentityMigration(input.users, {
    existingIdentityEmails: input.existingIdentityEmails,
    existingLinks: input.existingLinks,
  })
  const migrated = await executeIdentityMigration(plan, 'idmig-e2e-seed')
  if (migrated.failed.length) throw new Error(`identity migration failed for ${migrated.failed.length} user(s)`)

  console.log('E2E Global Setup: Seed completed')
  console.log(`  Orgs: ${testsOrg.org.slug}, ${org.slug}, north-co, south-co; people: ${migrated.created} migrated + pat (north-co, south-co)`)
  console.log(`  Org: ${org.name} (${org.slug})`)
  console.log(`  Users: sarahc (admin), mikeb (member)`)
  console.log(`  Projects: WEB, MOB`)
  console.log(`  Tickets: 4`)
  console.log(`  Time entries: ${timeEntries.length}`)

  await disconnectDB()
}

export default globalSetup

// Allow running directly via `bun run global-setup.ts`
if (import.meta.main) {
  await globalSetup()
}
