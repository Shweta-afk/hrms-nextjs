// HRMS answers. Every query runs inside readOnlyForOrg (a READ ONLY transaction) and filters by org.
// Never put salaries of individuals, leave reasons, contact, bank or ID details in an answer.
import type { Prisma } from '@prisma/client'
import { dayDate, dayKey, monthName, niceDay, PERSON_INTENTS } from './understand'
import type { Answer, Understood } from './types'

type Tx = Prisma.TransactionClient
export interface Ctx { tx: Tx; orgId: string; today: Date; u: Understood; showAmounts: boolean }

const ATTENDED = ['present', 'late', 'half_day', 'wfh', 'pending_review'] // same set as /api/attendance/live
const time = (d: Date | null | undefined) =>
  d ? d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }) : '—'
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const money = (n: unknown) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`
const full = (e: { first_name: string; last_name: string }) => `${e.first_name} ${e.last_name}`.trim()
const cap = (s: string) => s[0].toUpperCase() + s.slice(1)

const STATUS: Record<string, string> = {
  present: 'Present', late: 'Late', half_day: 'Half day', wfh: 'Work from home', pending_review: 'Needs review',
  absent: 'Absent', leave: 'On leave', weekly_off: 'Week off', weekend: 'Week off', holiday: 'Holiday',
}

const personWhere = (u: Understood) => ({
  ...(u.department && { department: { name: { equals: u.department, mode: 'insensitive' as const } } }),
})

async function loadDay({ tx, orgId, today, u }: Ctx) {
  const date = dayDate(u.range.to)
  const isToday = dayKey(today) === u.range.to
  const records = await tx.attendanceRecord.findMany({
    where: { org_id: orgId, date, employee: { status: 'active', ...personWhere(u) } },
    orderBy: { first_in: 'asc' },
    select: {
      employee_id: true, first_in: true, last_out: true, status: true, is_late: true, late_by_minutes: true,
      employee: { select: { first_name: true, last_name: true, department: { select: { name: true } } } },
    },
  })
  const roster = await tx.employee.findMany({
    where: {
      org_id: orgId, status: 'active', exclude_from_payroll: false, date_of_joining: { lte: new Date(date.getTime() + 86_399_000) },
      ...personWhere(u),
    },
    orderBy: { first_name: 'asc' },
    select: { id: true, first_name: true, last_name: true, department: { select: { name: true } } },
  })
  const leaves = await tx.leaveRequest.findMany({
    where: { org_id: orgId, status: 'approved', from_date: { lte: date }, to_date: { gte: date } },
    select: { employee_id: true },
  })
  const holiday = await tx.holiday.findFirst({ where: { org_id: orgId, date }, select: { name: true } })
  const came = records.filter((r) => ATTENDED.includes(r.status))
  const cameIds = new Set(came.map((r) => r.employee_id))
  const leaveIds = new Set([
    ...leaves.map((l) => l.employee_id),
    ...records.filter((r) => r.status === 'leave').map((r) => r.employee_id),
  ])
  const offIds = new Set(records.filter((r) => ['weekly_off', 'weekend', 'holiday'].includes(r.status)).map((r) => r.employee_id))
  const out = roster.filter((e) => !cameIds.has(e.id))
  return {
    isToday, came, roster, holiday,
    timed: came.filter((r) => r.first_in),
    onLeave: out.filter((e) => leaveIds.has(e.id)),
    dayOff: out.filter((e) => !leaveIds.has(e.id) && offIds.has(e.id)),
    notIn: out.filter((e) => !leaveIds.has(e.id) && !offIds.has(e.id)),
  }
}

const when = (u: Understood) => (['today', 'yesterday'].includes(u.range.label) ? u.range.label : `on ${u.range.label}`)
// "this week" and "last month" read wrong after "in".
const during = (u: Understood) => (/^(this|last) /.test(u.range.label) ? u.range.label : `in ${u.range.label}`)
const inDept = (u: Understood) => (u.department ? ` in ${u.department}` : '')

async function attendanceDay(c: Ctx): Promise<Answer> {
  const { u } = c
  const d = await loadDay(c)
  if (!d.came.length) {
    return {
      text: d.holiday
        ? `Nobody${inDept(u)} has punched in ${when(u)}. It is a holiday: ${d.holiday.name}.`
        : `There is no attendance${inDept(u)} recorded ${when(u)}${d.isToday ? ' yet' : ''}.`,
      suggestions: ['Who was present yesterday?', 'Is the biometric device online?'],
    }
  }
  const first = d.timed[0]
  const last = d.timed[d.timed.length - 1]
  const late = d.came.filter((r) => r.is_late)
  const onRoster = new Set(d.roster.map((e) => e.id))
  const extra = d.came.filter((r) => !onRoster.has(r.employee_id)).length
  const parts = [`**${count(d.came.length, 'person', 'people')}**${inDept(u)} ${d.isToday ? 'have come in' : 'came in'} ${when(u)}, out of ${d.roster.length} active employees.`]
  if (first) parts.push(`**${full(first.employee)}** was first at ${time(first.first_in)}.`)
  if (last && last !== first) parts.push(`The most recent arrival was ${full(last.employee)} at ${time(last.first_in)}.`)
  parts.push(late.length ? `${count(late.length, 'person was', 'people were')} late.` : 'Nobody was marked late.')
  if (d.holiday) parts.push(`It is also a holiday: ${d.holiday.name}.`)
  return {
    text: parts.join(' '),
    stats: [
      { label: 'Came in', value: String(d.came.length) },
      { label: 'Late', value: String(late.length) },
      { label: 'On leave', value: String(d.onLeave.length) },
      { label: d.isToday ? 'Not in yet' : 'Did not come', value: String(d.notIn.length) },
    ],
    tables: [
      {
        title: 'In order of arrival',
        columns: ['Name', 'Department', 'In', 'Last punch', d.isToday ? 'Late by' : 'Status'],
        rows: d.came.map((r) => [
          full(r.employee), r.employee.department?.name ?? '—', time(r.first_in),
          r.last_out && r.first_in && r.last_out.getTime() - r.first_in.getTime() > 60_000 ? time(r.last_out) : '—',
          d.isToday ? (r.is_late ? `${r.late_by_minutes} min` : '—')
            : `${STATUS[r.status] ?? r.status}${r.is_late ? `, late ${r.late_by_minutes} min` : ''}`,
        ]),
      },
      ...(d.notIn.length ? [{
        title: d.isToday ? 'Not in yet' : 'Did not come',
        columns: ['Name', 'Department'],
        rows: d.notIn.map((e) => [full(e), e.department?.name ?? '—']),
      }] : []),
    ],
    note: [
      d.isToday && 'Today is still in progress, so full or half days are not final.',
      extra > 0 && `${count(extra, 'person', 'people')} who came in ${extra === 1 ? 'is' : 'are'} not on the payroll list, so the numbers may not add up to ${d.roster.length}.`,
    ].filter(Boolean).join(' ') || undefined,
    suggestions: ['Who is late today?', 'Who is on leave today?', 'And yesterday?'],
  }
}

async function attendanceRange({ tx, orgId, u }: Ctx): Promise<Answer> {
  const rows = await tx.attendanceRecord.findMany({
    where: {
      org_id: orgId, date: { gte: dayDate(u.range.from), lte: dayDate(u.range.to) }, status: { in: ATTENDED },
      employee: { status: 'active', ...personWhere(u) },
    },
    select: { date: true, is_late: true },
  })
  if (!rows.length) return { text: `There is no attendance${inDept(u)} recorded for ${u.range.label}.` }
  const days = new Map<string, { came: number; late: number }>()
  for (const r of rows) {
    const k = dayKey(r.date)
    const d = days.get(k) ?? { came: 0, late: 0 }
    d.came++
    if (r.is_late) d.late++
    days.set(k, d)
  }
  const list = [...days].sort(([a], [b]) => a.localeCompare(b))
  const top = list.reduce((a, b) => (b[1].came > a[1].came ? b : a))
  return {
    text: `For ${u.range.label}${inDept(u)}, **${(rows.length / list.length).toFixed(1)} people** came in per day on average, over ${count(list.length, 'day')} with attendance. The busiest was ${niceDay(top[0])} with ${top[1].came}.`,
    tables: [{ title: 'Day by day', columns: ['Day', 'Came in', 'Late'], rows: list.map(([k, d]) => [niceDay(k), String(d.came), String(d.late)]) }],
    suggestions: ['Who was late most this month?'],
  }
}

async function onePerson({ tx, orgId, today, u }: Ctx, id: string): Promise<Answer> {
  const e = await tx.employee.findFirst({
    where: { id, org_id: orgId },
    select: { first_name: true, last_name: true, department: { select: { name: true } }, designation: { select: { name: true } } },
  })
  if (!e) return { text: 'I could not find that person.' }
  const name = full(e)
  const single = u.range.from === u.range.to
  const recs = await tx.attendanceRecord.findMany({
    where: { org_id: orgId, employee_id: id, date: { gte: dayDate(u.range.from), lte: dayDate(u.range.to) } },
    orderBy: { date: 'asc' },
  })
  const leaves = await tx.leaveRequest.findMany({
    where: { org_id: orgId, employee_id: id, status: 'approved', from_date: { lte: dayDate(u.range.to) }, to_date: { gte: dayDate(u.range.from) } },
    select: { from_date: true, to_date: true },
  })
  const who = [e.designation?.name, e.department?.name].filter(Boolean).join(', ')
  const suggestions = [`${name} this month`, 'Who is late today?']
  if (single) {
    const r = recs[0]
    const isToday = u.range.to === dayKey(today)
    const intro = `**${name}**${who ? ` (${who})` : ''}`
    if (r && ATTENDED.includes(r.status)) {
      const left = r.last_out && r.first_in && r.last_out.getTime() - r.first_in.getTime() > 60_000
      return {
        text: `${intro} came in ${when(u)} at **${time(r.first_in)}**${r.is_late ? `, ${r.late_by_minutes} minutes late` : ''}.${left ? ` The last punch was at ${time(r.last_out)}.` : ''}${isToday ? '' : ` The day is marked ${(STATUS[r.status] ?? r.status).toLowerCase()}.`}`,
        suggestions,
      }
    }
    if (leaves.length) return { text: `${intro} ${isToday ? 'is' : 'was'} on approved leave ${when(u)}.`, suggestions }
    if (r) return { text: `${intro} is marked ${(STATUS[r.status] ?? r.status).toLowerCase()} ${when(u)}.`, suggestions }
    return { text: `${intro} has no punch recorded ${when(u)}${isToday ? ' yet' : ''}.`, suggestions }
  }
  const came = recs.filter((r) => ATTENDED.includes(r.status))
  const late = came.filter((r) => r.is_late)
  return {
    text: `**${name}**${who ? ` (${who})` : ''} came in on **${count(came.length, 'day')}** ${during(u)}, late on ${late.length}${leaves.length ? `, with ${count(leaves.length, 'approved leave')} in that time` : ''}.`,
    tables: recs.length ? [{
      title: cap(u.range.label), columns: ['Day', 'In', 'Last punch', 'Status'],
      rows: recs.map((r) => [niceDay(dayKey(r.date)), time(r.first_in), time(r.last_out), `${STATUS[r.status] ?? r.status}${r.is_late ? `, late ${r.late_by_minutes} min` : ''}`]),
    }] : undefined,
    suggestions: ['Who is late today?'],
  }
}

async function edge(c: Ctx, which: 'first' | 'last'): Promise<Answer> {
  const d = await loadDay(c)
  if (!d.timed.length) return { text: `Nobody${inDept(c.u)} has punched in ${when(c.u)}${d.isToday ? ' yet' : ''}.` }
  const list = which === 'first' ? d.timed.slice(0, 5) : d.timed.slice(-5).reverse()
  return {
    text: which === 'first'
      ? `**${full(list[0].employee)}** came in first ${when(c.u)}, at **${time(list[0].first_in)}**.`
      : `**${full(list[0].employee)}** ${d.isToday ? 'is the most recent to arrive' : 'arrived last'} ${when(c.u)}, at **${time(list[0].first_in)}**.`,
    tables: [{ title: which === 'first' ? 'First to arrive' : 'Last to arrive', columns: ['Name', 'Department', 'In'],
      rows: list.map((r) => [full(r.employee), r.employee.department?.name ?? '—', time(r.first_in)]) }],
    suggestions: [which === 'first' ? 'Who came last today?' : 'Who came first today?', 'Who is late today?'],
  }
}

async function late(c: Ctx): Promise<Answer> {
  const { tx, orgId, u } = c
  if (u.range.from !== u.range.to) {
    const rows = await tx.attendanceRecord.findMany({
      where: { org_id: orgId, is_late: true, date: { gte: dayDate(u.range.from), lte: dayDate(u.range.to) }, employee: { status: 'active', ...personWhere(u) } },
      select: { employee_id: true, late_by_minutes: true, employee: { select: { first_name: true, last_name: true } } },
    })
    if (!rows.length) return { text: `Nobody${inDept(u)} was marked late ${during(u)}.` }
    const by = new Map<string, { name: string; n: number; min: number }>()
    for (const r of rows) {
      const p = by.get(r.employee_id) ?? { name: full(r.employee), n: 0, min: 0 }
      p.n++
      p.min += r.late_by_minutes
      by.set(r.employee_id, p)
    }
    const list = [...by.values()].sort((a, b) => b.n - a.n || b.min - a.min)
    return {
      text: `${count(list.length, 'person was', 'people were')} late${inDept(u)} ${during(u)}. **${list[0].name}** was late most often: ${count(list[0].n, 'day')}.`,
      tables: [{ title: 'Late days', columns: ['Name', 'Days late', 'Average'], rows: list.map((p) => [p.name, String(p.n), `${Math.round(p.min / p.n)} min`]) }],
    }
  }
  const d = await loadDay(c)
  const list = d.came.filter((r) => r.is_late).sort((a, b) => b.late_by_minutes - a.late_by_minutes)
  if (!list.length) return { text: d.came.length ? `Nobody${inDept(u)} was marked late ${when(u)}. ${count(d.came.length, 'person', 'people')} came in.` : `There is no attendance recorded ${when(u)}${d.isToday ? ' yet' : ''}.`, suggestions: ['Who was late most this month?'] }
  return {
    text: `**${count(list.length, 'person', 'people')}**${inDept(u)} ${list.length === 1 ? 'was' : 'were'} late ${when(u)}. ${full(list[0].employee)} was the latest, by ${list[0].late_by_minutes} minutes.`,
    tables: [{ title: 'Late', columns: ['Name', 'Department', 'In', 'Late by'], rows: list.map((r) => [full(r.employee), r.employee.department?.name ?? '—', time(r.first_in), `${r.late_by_minutes} min`]) }],
    suggestions: ['Who was late most this month?', 'And yesterday?'],
  }
}

async function notIn(c: Ctx): Promise<Answer> {
  const d = await loadDay(c)
  const { u } = c
  return {
    text: d.notIn.length
      ? `**${count(d.notIn.length, 'person', 'people')}**${inDept(u)} ${d.isToday ? (d.notIn.length === 1 ? 'has not come in yet' : 'have not come in yet') : 'did not come in'} ${when(u)}, not counting ${d.onLeave.length} on approved leave${d.dayOff.length ? ` and ${d.dayOff.length} on a day off` : ''}.`
      : `Everyone${inDept(u)} came in ${when(u)}, apart from ${d.onLeave.length} on approved leave${d.dayOff.length ? ` and ${d.dayOff.length} on a day off` : ''}.`,
    tables: [
      ...(d.notIn.length ? [{ title: d.isToday ? 'Not in yet' : 'Did not come', columns: ['Name', 'Department'], rows: d.notIn.map((e) => [full(e), e.department?.name ?? '—']) }] : []),
      ...(d.onLeave.length ? [{ title: 'On approved leave', columns: ['Name', 'Department'], rows: d.onLeave.map((e) => [full(e), e.department?.name ?? '—']) }] : []),
    ],
    note: d.holiday ? `It is a holiday: ${d.holiday.name}.` : undefined,
    suggestions: ['Who is on leave today?', 'Who came first today?'],
  }
}

async function inside({ tx, orgId, today, u }: Ctx): Promise<Answer> {
  // IST day as real instants: punch_time is an instant, `today` is a calendar day.
  const start = new Date(today.getTime() - 5.5 * 3_600_000)
  const punches = await tx.punchLog.findMany({
    where: { org_id: orgId, processed: true, punch_time: { gte: start } },
    orderBy: { punch_time: 'asc' }, select: { emp_code: true, direction: true, punch_time: true },
  })
  const last = new Map(punches.map((p) => [p.emp_code, p]))
  const people = await tx.employee.findMany({
    where: { org_id: orgId, status: 'active', ...personWhere(u) },
    select: { first_name: true, last_name: true, emp_code: true, essl_device_id: true, department: { select: { name: true } } },
  })
  const list = people
    .map((e) => ({ e, p: last.get(e.emp_code) ?? (e.essl_device_id ? last.get(e.essl_device_id) : undefined) }))
    .filter((x) => x.p?.direction === 'IN')
    .sort((a, b) => a.p!.punch_time.getTime() - b.p!.punch_time.getTime())
  return {
    text: !list.length ? `Nobody${inDept(u)} appears to be in the office now, going by the last punch.` : `**${count(list.length, 'person', 'people')}**${inDept(u)} ${list.length === 1 ? 'appears' : 'appear'} to be in the office now, because their last punch was IN.`,
    tables: list.length ? [{ title: 'In the office', columns: ['Name', 'Department', 'Punched in'], rows: list.map(({ e, p }) => [full(e), e.department?.name ?? '—', time(p!.punch_time)]) }] : undefined,
    note: 'Someone who leaves without punching out still shows here.',
  }
}

async function onLeave({ tx, orgId, u }: Ctx): Promise<Answer> {
  const rows = await tx.leaveRequest.findMany({
    where: { org_id: orgId, status: 'approved', from_date: { lte: dayDate(u.range.to) }, to_date: { gte: dayDate(u.range.from) }, employee: { status: 'active', ...personWhere(u) } },
    orderBy: { from_date: 'asc' },
    select: { from_date: true, to_date: true, employee: { select: { first_name: true, last_name: true, department: { select: { name: true } } } } },
  })
  const label = u.range.from === u.range.to ? when(u) : during(u)
  if (!rows.length) return { text: `Nobody${inDept(u)} is on approved leave ${label}.`, suggestions: ['How many leave requests are pending?', 'Next holidays'] }
  return {
    text: `There ${rows.length === 1 ? 'is' : 'are'} **${count(rows.length, 'approved leave')}**${inDept(u)} ${label}.`,
    tables: [{ title: 'On leave', columns: ['Name', 'Department', 'From', 'To'], rows: rows.map((r) => [full(r.employee), r.employee.department?.name ?? '—', niceDay(dayKey(r.from_date)), niceDay(dayKey(r.to_date))]) }],
    suggestions: ['How many leave requests are pending?'],
  }
}

async function pendingLeave({ tx, orgId, u }: Ctx): Promise<Answer> {
  const rows = await tx.leaveRequest.findMany({
    where: { org_id: orgId, status: 'pending', employee: personWhere(u) }, orderBy: { created_at: 'asc' },
    select: { from_date: true, to_date: true, created_at: true, employee: { select: { first_name: true, last_name: true } } },
  })
  if (!rows.length) return { text: 'No leave requests are waiting for approval.' }
  return {
    text: `**${count(rows.length, 'leave request')}** ${rows.length === 1 ? 'is' : 'are'} waiting for approval. The oldest is from ${full(rows[0].employee)}, asked on ${niceDay(dayKey(rows[0].created_at))}.`,
    tables: [{ title: 'Waiting for approval', columns: ['Name', 'From', 'To', 'Asked on'], rows: rows.map((r) => [full(r.employee), niceDay(dayKey(r.from_date)), niceDay(dayKey(r.to_date)), niceDay(dayKey(r.created_at))]) }],
  }
}

async function headcount({ tx, orgId, today, u }: Ctx): Promise<Answer> {
  const people = await tx.employee.findMany({
    where: { org_id: orgId, status: 'active', ...personWhere(u) },
    select: { first_name: true, last_name: true, date_of_joining: true, exclude_from_payroll: true, department: { select: { name: true } }, designation: { select: { name: true } } },
  })
  if (u.department) {
    return {
      text: `**${u.department}** has ${count(people.length, 'active person', 'active people')}.`,
      tables: [{ title: u.department, columns: ['Name', 'Designation', 'Joined'], rows: people.map((e) => [full(e), e.designation?.name ?? '—', niceDay(dayKey(e.date_of_joining))]) }],
    }
  }
  const by = new Map<string, number>()
  for (const e of people) by.set(e.department?.name ?? 'No department', (by.get(e.department?.name ?? 'No department') ?? 0) + 1)
  const since = new Date(today.getTime() - 30 * 86_400_000)
  const joined = people.filter((e) => e.date_of_joining >= since)
  const off = people.filter((e) => e.exclude_from_payroll).length
  return {
    text: `The company has **${count(people.length, 'active person', 'active people')}**: ${people.length - off} on payroll and ${off} not on payroll (such as contractors or visitors). ${joined.length ? count(joined.length, 'person', 'people') : 'Nobody'} joined in the last 30 days.`,
    tables: [
      { title: 'By department', columns: ['Department', 'People'], rows: [...by].sort((a, b) => b[1] - a[1]).map(([d, n]) => [d, String(n)]) },
      ...(joined.length ? [{ title: 'Joined in the last 30 days', columns: ['Name', 'Department', 'Joined'], rows: joined.map((e) => [full(e), e.department?.name ?? '—', niceDay(dayKey(e.date_of_joining))]) }] : []),
    ],
  }
}

async function holidays({ tx, orgId, today }: Ctx): Promise<Answer> {
  const rows = await tx.holiday.findMany({ where: { org_id: orgId, date: { gte: today } }, orderBy: { date: 'asc' }, take: 10 })
  if (!rows.length) return { text: 'No upcoming holidays have been added in the HRMS.' }
  return {
    text: `The next holiday is **${rows[0].name}** on ${niceDay(dayKey(rows[0].date))}.`,
    tables: [{ title: 'Upcoming holidays', columns: ['Holiday', 'Date'], rows: rows.map((h) => [h.name, niceDay(dayKey(h.date))]) }],
  }
}

async function devices({ tx, orgId }: Ctx): Promise<Answer> {
  const rows = await tx.device.findMany({ where: { org_id: orgId, is_active: true }, select: { name: true, location: true, last_heartbeat: true } })
  if (!rows.length) return { text: 'No attendance devices are set up.' }
  // The saved `status` can say "online" long after a device went quiet, so go by its last signal.
  const list = rows.map((d) => ({ ...d, mins: d.last_heartbeat ? (Date.now() - d.last_heartbeat.getTime()) / 60_000 : Infinity }))
  const on = list.filter((d) => d.mins <= 5).length
  return {
    text: on === list.length ? `${list.length === 1 ? 'The attendance device is' : `All ${list.length} attendance devices are`} **online**.` : `**${list.length - on} of ${list.length}** attendance ${list.length === 1 ? 'device is' : 'devices are'} offline. Punches may arrive late or not at all.`,
    tables: [{ title: 'Devices', columns: ['Device', 'Location', 'State', 'Last signal'], rows: list.map((d) => [d.name, d.location ?? '—', d.mins <= 5 ? 'Online' : 'Offline', d.last_heartbeat ? `${niceDay(dayKey(new Date(d.last_heartbeat.getTime() + 5.5 * 3_600_000)))}, ${time(d.last_heartbeat)}` : 'Never']) }],
  }
}

async function hrQueue({ tx, orgId }: Ctx): Promise<Answer> {
  const open = await tx.hRRequest.count({ where: { org_id: orgId, status: { in: ['open', 'in_progress'] } } })
  const claims = await tx.reimbursement.count({ where: { org_id: orgId, status: 'pending' } })
  const leave = await tx.leaveRequest.count({ where: { org_id: orgId, status: 'pending' } })
  return {
    text: `HR has **${count(open, 'open request')}**, ${count(claims, 'reimbursement')} waiting for approval and ${count(leave, 'leave request')} waiting.`,
    stats: [{ label: 'HR requests', value: String(open) }, { label: 'Reimbursements', value: String(claims) }, { label: 'Leave requests', value: String(leave) }],
  }
}

async function jobs({ tx, orgId }: Ctx): Promise<Answer> {
  const rows = await tx.jobPosting.findMany({ where: { org_id: orgId, status: 'open' }, select: { title: true, department: true, openings: true, _count: { select: { candidates: true } } } })
  if (!rows.length) return { text: 'There are no open jobs right now.' }
  return {
    text: `There are **${count(rows.length, 'open job')}** with ${count(rows.reduce((s, j) => s + j.openings, 0), 'opening')} in total.`,
    tables: [{ title: 'Open jobs', columns: ['Job', 'Department', 'Openings', 'Candidates'], rows: rows.map((j) => [j.title, j.department, String(j.openings), String(j._count.candidates)]) }],
  }
}

const RUN: Record<string, string> = {
  draft: 'Created, not calculated', processing: 'Calculated, waiting for approval', approved: 'Approved', paid: 'Paid', locked: 'Locked',
}

async function payroll({ tx, orgId, today, u, showAmounts }: Ctx): Promise<Answer> {
  const runs = await tx.payrollRun.findMany({
    where: { org_id: orgId }, orderBy: [{ year: 'desc' }, { month: 'desc' }],
    select: { month: true, year: true, status: true, total_net: true, paid_at: true, payslips: { select: { hr_approved_at: true } } },
  })
  const idx = (y: number, m: number) => y * 12 + m - 1
  const now = idx(today.getUTCFullYear(), today.getUTCMonth() + 1)
  const byMonth = new Map(runs.map((r) => [idx(r.year, r.month), r]))
  const describe = (i: number) => {
    const r = byMonth.get(i)
    const approved = r?.payslips.filter((p) => p.hr_approved_at).length ?? 0
    return {
      name: monthName((i % 12) + 1, Math.floor(i / 12)), r, approved,
      state: r ? RUN[r.status] ?? r.status : i >= now ? 'Month not finished' : 'Not run',
    }
  }
  const locked = showAmounts ? undefined : 'Amounts are hidden here. HR can see them after unlocking payroll with the payroll password.'
  if (u.month) {
    const m = describe(idx(u.month.year, u.month.month))
    if (!m.r) return { text: m.state === 'Not run' ? `Payroll for **${m.name}** has **not been run**.` : `Payroll for **${m.name}** has not been run. That month is not finished yet.`, suggestions: ['Which payrolls have been run?'] }
    return {
      text: `Payroll for **${m.name}**: **${m.state.toLowerCase()}**. ${m.r.payslips.length ? `Payslips approved: ${m.approved} of ${m.r.payslips.length}.` : 'It has no payslips yet.'}`,
      stats: [
        { label: 'Payslips', value: String(m.r.payslips.length) }, { label: 'Approved', value: String(m.approved) },
        ...(showAmounts ? [{ label: 'Total net pay', value: money(m.r.total_net) }] : []),
      ],
      note: locked, suggestions: ['Which payrolls have been run?'],
    }
  }
  if (!runs.length) return { text: 'No payroll has been run yet.' }
  const start = Math.min(...byMonth.keys())
  const months = Array.from({ length: Math.max(now, ...byMonth.keys()) - start + 1 }, (_, k) => describe(start + k)).reverse()
  const done = months.filter((m) => m.r && ['approved', 'paid', 'locked'].includes(m.r.status))
  const waiting = months.filter((m) => m.r?.status === 'processing')
  const missing = months.filter((m) => m.state === 'Not run' || m.r?.status === 'draft')
  const names = (l: typeof months) => l.map((m) => m.name).join(', ')
  return {
    text: [
      `The latest payroll is **${months.find((m) => m.r)!.name}**: ${months.find((m) => m.r)!.state.toLowerCase()}.`,
      done.length ? `Finished: ${names(done)}.` : 'No month has been fully approved yet.',
      waiting.length ? `Calculated but not approved: ${names(waiting)}.` : '',
      missing.length ? `Not run: ${names(missing)}.` : `No finished month since ${describe(start).name} has been missed.`,
    ].filter(Boolean).join(' '),
    tables: [{
      title: 'Payroll by month', columns: ['Month', 'State', 'Payslips approved', ...(showAmounts ? ['Total net pay'] : [])],
      rows: months.map((m) => [m.name, m.state, m.r ? `${m.approved} of ${m.r.payslips.length}` : '—', ...(showAmounts ? [m.r ? money(m.r.total_net) : '—'] : [])]),
    }],
    note: locked,
    suggestions: ["What about last month's payroll?"],
  }
}

export async function answerHrms(c: Ctx, personId?: string): Promise<Answer> {
  const { intent, range } = c.u
  if (intent === 'salary') return { text: "I don't share anyone's individual salary or payslip. HR can open them in Payroll, and each employee can see their own under Payslips. I can tell you which payrolls have been run.", suggestions: ['Which payrolls have been run?'] }
  if (intent === 'payroll') return payroll(c)
  if (personId && PERSON_INTENTS.has(intent)) return onePerson(c, personId)
  switch (intent) {
    case 'first_in': return edge(c, 'first')
    case 'last_in': return edge(c, 'last')
    case 'late': return late(c)
    case 'not_in': return notIn(c)
    case 'inside': return inside(c)
    case 'on_leave': return onLeave(c)
    case 'pending_leave': return pendingLeave(c)
    case 'headcount': return headcount(c)
    case 'holidays': return holidays(c)
    case 'devices': return devices(c)
    case 'hr_queue': return hrQueue(c)
    case 'jobs': return jobs(c)
    default: return range.from === range.to ? attendanceDay(c) : attendanceRange(c)
  }
}
