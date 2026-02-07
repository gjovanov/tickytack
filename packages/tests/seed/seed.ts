import { connectDB, disconnectDB } from 'db/src/connection'
import { Org, User, Project, Ticket, TimeEntry } from 'db/src/models'
import { addDays, startOfWeek, format } from 'date-fns'

export async function seed() {
  await connectDB()

  // Clean existing data
  await Promise.all([
    Org.deleteMany({}),
    User.deleteMany({}),
    Project.deleteMany({}),
    Ticket.deleteMany({}),
    TimeEntry.deleteMany({}),
  ])

  // Create org
  const org = await Org.create({
    name: 'Sample Co',
    slug: 'sample-co',
    settings: { weekStartsOn: 1, workingHoursPerDay: 8 },
  })

  // Create users
  const adminPassword = await Bun.password.hash('admin123')
  const memberPassword = await Bun.password.hash('member123')

  const gjovanov = await User.create({
    email: 'gjovanov@sample.example',
    username: 'gjovanov',
    password: adminPassword,
    firstName: 'Goran',
    lastName: 'Jovanov',
    role: 'admin',
    orgId: org._id,
    isActive: true,
  })

  const adoe = await User.create({
    email: 'adoe@sample.example',
    username: 'adoe',
    password: memberPassword,
    firstName: 'Alex',
    lastName: 'Doe',
    role: 'member',
    orgId: org._id,
    isActive: true,
  })

  // Set org owner
  await Org.findByIdAndUpdate(org._id, { ownerId: gjovanov._id })

  // Create projects
  const corePlatform = await Project.create({
    name: 'Core Platform',
    key: 'CORE',
    description: 'Core Platform project',
    orgId: org._id,
    leadId: gjovanov._id,
    color: '#1976D2',
    isActive: true,
  })

  const customerPortal = await Project.create({
    name: 'Customer Portal',
    key: 'PORTAL',
    description: 'Customer Portal project',
    orgId: org._id,
    leadId: gjovanov._id,
    color: '#E65100',
    isActive: true,
  })

  // Create tickets
  const tickets = await Promise.all([
    Ticket.create({
      key: 'CORE-101',
      summary: 'Fix report generation',
      description: 'Report generation is slow',
      projectId: corePlatform._id,
      orgId: org._id,
      reporterId: gjovanov._id,
      assigneeId: gjovanov._id,
      status: 'in_progress',
      priority: 'high',
      sequenceNumber: 101,
    }),
    Ticket.create({
      key: 'CORE-102',
      summary: 'Update database schema',
      projectId: corePlatform._id,
      orgId: org._id,
      reporterId: gjovanov._id,
      assigneeId: adoe._id,
      status: 'open',
      priority: 'medium',
      sequenceNumber: 102,
    }),
    Ticket.create({
      key: 'PORTAL-100',
      summary: 'Implement auth module',
      description: 'JWT authentication with Elysia',
      projectId: customerPortal._id,
      orgId: org._id,
      reporterId: gjovanov._id,
      assigneeId: gjovanov._id,
      status: 'done',
      priority: 'high',
      sequenceNumber: 100,
    }),
    Ticket.create({
      key: 'PORTAL-101',
      summary: 'Create timesheet UI',
      description: 'Weekly calendar view for time tracking',
      projectId: customerPortal._id,
      orgId: org._id,
      reporterId: gjovanov._id,
      assigneeId: adoe._id,
      status: 'in_progress',
      priority: 'highest',
      sequenceNumber: 101,
    }),
  ])

  // Create time entries for current week
  const weekStart = startOfWeek(new Date(), { weekStartsOn: 1 })

  const timeEntries = [
    // Monday
    { userId: gjovanov._id, ticketId: tickets[0]._id, projectId: corePlatform._id, dayOffset: 0, start: '08:00', end: '12:00' },
    { userId: gjovanov._id, ticketId: tickets[2]._id, projectId: customerPortal._id, dayOffset: 0, start: '13:00', end: '17:00' },
    // Tuesday
    { userId: gjovanov._id, ticketId: tickets[0]._id, projectId: corePlatform._id, dayOffset: 1, start: '08:00', end: '11:00' },
    { userId: gjovanov._id, ticketId: tickets[3]._id, projectId: customerPortal._id, dayOffset: 1, start: '11:30', end: '17:00' },
    // Wednesday
    { userId: gjovanov._id, ticketId: tickets[2]._id, projectId: customerPortal._id, dayOffset: 2, start: '09:00', end: '12:30' },
    { userId: gjovanov._id, ticketId: tickets[3]._id, projectId: customerPortal._id, dayOffset: 2, start: '13:30', end: '17:00' },
    // Thursday
    { userId: adoe._id, ticketId: tickets[1]._id, projectId: corePlatform._id, dayOffset: 3, start: '08:00', end: '12:00' },
    { userId: adoe._id, ticketId: tickets[3]._id, projectId: customerPortal._id, dayOffset: 3, start: '13:00', end: '17:00' },
    // Friday
    { userId: gjovanov._id, ticketId: tickets[0]._id, projectId: corePlatform._id, dayOffset: 4, start: '08:00', end: '12:00' },
    { userId: adoe._id, ticketId: tickets[1]._id, projectId: corePlatform._id, dayOffset: 4, start: '09:00', end: '15:00' },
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

  console.log('Seed completed successfully!')
  console.log(`  Org: ${org.name} (${org.slug})`)
  console.log(`  Users: gjovanov (admin), adoe (member)`)
  console.log(`  Projects: CORE, PORTAL`)
  console.log(`  Tickets: 4`)
  console.log(`  Time entries: ${timeEntries.length}`)

  return { org, users: [gjovanov, adoe], projects: [corePlatform, customerPortal], tickets }
}

// Run directly
if (import.meta.main) {
  await seed()
  await disconnectDB()
  process.exit(0)
}
