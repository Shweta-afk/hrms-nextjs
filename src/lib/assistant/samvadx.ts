// SamvadX answers. The only thing this can reach there is hrms_assistant.snapshot(day), through a
// login with no access to any table (scripts/assistant/samvadx-readonly.sql).
import { PrismaClient } from '@prisma/client'
import { dayKey, findNames, niceDay, normalise } from './understand'
import { judgeHealth, type HealthRow } from './samvadx-health'
import type { Answer, Understood } from './types'

interface Client {
  id: string; name: string; status: string; blocked: boolean; closed: boolean; since: string
  agents: number; online: number; available: number; live: number; live_inbound: number
  calls: number; inbound: number; connected: number; talk_seconds: number; last_call_at: string | null
  calling_on: boolean; line_limit: number | null; numbers: number; waited: number
}
interface AiRow { client_id: string; total: number; connected: number; not_answered: number; failed: number; promised: number; needs_human: number; billed_minutes: number }
export interface Snapshot {
  taken_at: string
  platform: { total: number; inbound_reserve: number } | null
  numbers: Record<string, number>
  clients: Client[]
  ai: { by_client: AiRow[]; live: number; waiting: number; last_at: string | null }
  health: HealthRow[]
}

const g = globalThis as unknown as { samvadxDb?: PrismaClient }
const cache = new Map<string, { at: number; data: Promise<Snapshot> }>()
const FRESH_MS = 20_000 // SamvadX's own "in use now" refreshes every 20 seconds too

export const samvadxConfigured = () => !!process.env.SAMVADX_READONLY_URL

function snapshot(day: string): Promise<Snapshot> {
  const hit = cache.get(day)
  if (hit && Date.now() - hit.at < FRESH_MS) return hit.data
  const db = (g.samvadxDb ??= new PrismaClient({ datasourceUrl: process.env.SAMVADX_READONLY_URL, log: ['error'] }))
  const data = db.$queryRaw<{ data: Snapshot }[]>`SELECT hrms_assistant.snapshot(${day}::date) AS data`.then((r) => r[0].data)
  cache.clear()
  cache.set(day, { at: Date.now(), data })
  data.catch(() => cache.delete(day))
  return data
}

// Words many company names share, or that appear in ordinary questions.
const GENERIC = /\b(private|limited|pvt|ltd|enterpr\w+|solutions?|services?|associates?|consult\w+|financials?|management|ventures|technologies|debt|multi|real|track|quick|connect|demo|and)\b/gi
export function findCompanies(question: string, names: string[]): string[] {
  const q = ` ${normalise(question)} `
  const exact = names.filter((n) => q.includes(` ${normalise(n)} `))
  if (exact.length) return exact
  const short = new Map<string, string[]>()
  for (const n of names) {
    const s = n.replace(GENERIC, ' ').trim()
    if (s) short.set(s, [...(short.get(s) ?? []), n])
  }
  return findNames(question, [...short.keys()]).flatMap((s) => short.get(s)!)
}

const n = (x: number) => x.toLocaleString('en-IN')
const count = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`
const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : '—')
const clock = (d: string | null) =>
  d ? new Date(d).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }) : '—'
const talk = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m` : `${Math.round(s / 60)}m`)
const sum = <T,>(list: T[], f: (x: T) => number) => list.reduce((t, x) => t + f(x), 0)

/** For a client named with no topic ("Blue Harbour", "what about Blue Harbour?"). Null if none is named. */
export async function answerCompany(question: string, u: Understood, today: Date): Promise<Answer | null> {
  if (!samvadxConfigured() || u.range.from !== u.range.to) return null
  try {
    const s = await snapshot(u.range.to)
    return findCompanies(question, s.clients.map((c) => c.name)).length ? await answerSamvadx(question, u, today) : null
  } catch (error) {
    console.error('SamvadX lookup failed:', error)
    return null
  }
}

export async function answerSamvadx(question: string, u: Understood, today: Date): Promise<Answer> {
  if (!samvadxConfigured()) return { text: 'SamvadX is not connected to the assistant yet. An administrator needs to finish the connection.' }
  if (u.range.from !== u.range.to) {
    return { text: `For SamvadX I can answer about one day at a time, not ${u.range.label}. Try a single date, such as "yesterday" or "21 December".`, suggestions: ['How many calls were made yesterday?'] }
  }
  const day = u.range.to
  const isToday = day === dayKey(today)
  const s = await snapshot(day)
  const on = isToday ? 'today' : u.range.label === 'yesterday' ? 'yesterday' : `on ${niceDay(day)}`
  const names = new Map(s.clients.map((c) => [c.id, c.name]))
  const found = findCompanies(question, s.clients.map((c) => c.name))
  if (found.length > 1) return { text: `Which company do you mean: ${found.join(', ')}?`, suggestions: found.slice(0, 4).map((f) => `${f} calls ${on}`) }
  const one = s.clients.find((c) => c.name === (found[0] ?? u.company))
  u.company = one?.name
  const list = one ? [one] : s.clients
  const live = [...s.clients].sort((a, b) => b.live - a.live)
  const asOf = `As of ${clock(s.taken_at)}.`

  if (u.intent === 'health') {
    const results = judgeHealth(one ? s.health.filter((h) => h.client_id === one.id) : s.health, (id) => (id ? names.get(id) ?? 'Unknown company' : null))
    const bad = results.filter((r) => r.level === 'bad')
    const warn = results.filter((r) => r.level === 'warn')
    const ai = s.ai.by_client.filter((a) => !one || a.client_id === one.id)
    const total = sum(ai, (a) => a.total)
    const failed = sum(ai, (a) => a.failed)
    return {
      text: `${bad.length ? `SamvadX${one ? ` for ${one.name}` : ''} has **${count(bad.length, 'problem')}** ${on}: ${bad.map((b) => b.title.toLowerCase()).join('; ')}.` : warn.length ? `No serious problems in SamvadX ${on}, but **${count(warn.length, 'thing')} to watch**.` : `SamvadX looks **healthy** ${on}. All ${results.length} checks passed.`} ${total ? `The AI caller made ${count(total, 'call')}, and ${count(failed, 'call')} (${pct(failed, total)}) failed for technical reasons.` : `The AI caller made no calls ${on}.`}`,
      stats: [
        { label: 'Checks passed', value: `${results.length - bad.length - warn.length} of ${results.length}` },
        { label: 'Problems', value: String(bad.length) }, { label: 'To watch', value: String(warn.length) },
        { label: 'AI calls failed', value: total ? `${failed} of ${total}` : 'No AI calls' },
      ],
      tables: [
        ...(bad.length + warn.length ? [{ title: 'What needs attention', columns: ['Level', 'Check', 'Where'], rows: [...bad, ...warn].flatMap((r) => r.details.map((d) => [r.level === 'bad' ? 'Problem' : 'Watch', r.title, d])) }] : []),
        { title: 'All checks', columns: ['Check', 'Result'], rows: results.map((r) => [r.title, r.level === 'ok' ? 'OK' : r.level === 'bad' ? 'Problem' : 'Watch']) },
      ],
      note: `${asOf} The Insights price check is only on SamvadX's own Health page.`,
      suggestions: ['How are the AI calls going today?', 'How many lines are in use?'],
    }
  }

  if (u.intent === 'ai_calls') {
    const rows = s.ai.by_client.filter((a) => !one || a.client_id === one.id).sort((a, b) => b.total - a.total)
    const t = (f: (a: AiRow) => number) => sum(rows, f)
    const total = t((a) => a.total)
    const queue = isToday && !one ? ` Right now ${count(s.ai.live, 'AI call is', 'AI calls are')} in progress and ${count(s.ai.waiting, 'account is', 'accounts are')} waiting in the queue.` : ''
    if (!total) return { text: `The AI caller made no calls${one ? ` for ${one.name}` : ''} ${on}.${queue}`, note: asOf }
    return {
      text: `The AI caller made **${count(total, 'call')}**${one ? ` for ${one.name}` : ''} ${on}. Connected: ${n(t((a) => a.connected))} (${pct(t((a) => a.connected), total)}). Not answered: ${n(t((a) => a.not_answered))}. Failed for technical reasons: ${n(t((a) => a.failed))}.${queue}`,
      stats: [
        { label: 'AI calls', value: n(total) }, { label: 'Connected', value: n(t((a) => a.connected)) },
        { label: 'Promised to pay', value: n(t((a) => a.promised)) }, { label: 'Need a person', value: n(t((a) => a.needs_human)) },
      ],
      tables: [{ title: 'By client', columns: ['Client', 'Calls', 'Connected', 'Not answered', 'Failed', 'Billed minutes'], rows: rows.map((a) => [names.get(a.client_id) ?? '—', n(a.total), n(a.connected), n(a.not_answered), n(a.failed), n(a.billed_minutes)]) }],
      note: asOf, suggestions: ['Is SamvadX healthy today?', 'How many AI calls were made yesterday?'],
    }
  }

  if (u.intent === 'lines') {
    // Live state only exists for now, whatever day was asked about.
    const past = isToday ? '' : ` I can only see lines as they are now, not ${on}.`
    const total = s.platform?.total ?? 0
    const used = sum(s.clients, (c) => c.live)
    if (one) {
      return {
        text: `**${one.name}** is using **${count(one.live, 'line')}** right now${one.line_limit !== null ? `, out of a limit of ${one.line_limit}` : ''}. It has ${count(one.numbers, 'phone number')}.${one.calling_on ? '' : ' Calling is switched off for this client.'}${past}`,
        note: asOf, suggestions: ['How many lines are in use?', `${one.name} calls today`],
      }
    }
    const busy = live.filter((c) => c.live > 0)
    const waited = sum(s.clients, (c) => c.waited)
    return {
      text: `**${used} of ${total} lines** are in use right now, so ${Math.max(0, total - used)} are free. ${busy.length ? `${busy[0].name} is using the most, with ${busy[0].live}.` : 'No client is on a call.'}${past}`,
      stats: [
        { label: 'In use', value: `${used} of ${total}` }, { label: 'Incoming', value: String(sum(s.clients, (c) => c.live_inbound)) },
        { label: 'Kept for incoming', value: String(s.platform?.inbound_reserve ?? 0) }, { label: 'Phone numbers given out', value: `${n(s.numbers.assigned ?? 0)} of ${n(sum(Object.values(s.numbers), (x) => x))}` },
      ],
      tables: [{ title: 'By client', columns: ['Client', 'Lines in use', 'Limit', 'Phone numbers'], rows: live.filter((c) => c.live || c.calling_on || c.numbers).map((c) => [c.name, String(c.live), c.line_limit === null ? '—' : String(c.line_limit), String(c.numbers)]) }],
      note: `${asOf}${isToday && waited ? ` Dials were turned away ${count(waited, 'time')} today because no line or number was free.` : ''}`,
      suggestions: ['Which clients are working right now?', 'Is SamvadX healthy today?'],
    }
  }

  if (u.intent === 'agents') {
    const rows = list.filter((c) => c.online || one).sort((a, b) => b.online - a.online)
    return {
      text: `**${count(sum(list, (c) => c.online), 'agent')}**${one ? ` from ${one.name}` : ''} ${sum(list, (c) => c.online) === 1 ? 'is' : 'are'} signed in right now, and ${sum(list, (c) => c.available)} of them are available. The rest are on a break, at lunch or in training.${isToday ? '' : ' I can only see who is signed in now, not on past days.'}`,
      tables: [{ title: 'By client', columns: ['Client', 'Signed in', 'Available', 'All active agents'], rows: rows.map((c) => [c.name, String(c.online), String(c.available), String(c.agents)]) }],
      note: asOf, suggestions: ['Which clients are working right now?'],
    }
  }

  const callRow = (c: Client) => [c.name, n(c.calls), `${n(c.connected)} (${pct(c.connected, c.calls)})`, n(c.inbound), talk(c.talk_seconds), clock(c.last_call_at)]
  const callCols = ['Client', 'Calls', 'Connected', 'Incoming', 'Talk time', 'Last call']

  if (one && !one.calls) {
    return { text: `**${one.name}** made and received no calls ${on}.${isToday ? ` Right now it has ${count(one.online, 'agent')} signed in.` : ''}`, note: asOf, suggestions: isToday ? ['And yesterday?'] : undefined }
  }
  if (one) {
    return {
      text: `**${one.name}** made or received **${count(one.calls, 'call')}** ${on}, and ${n(one.connected)} connected (${pct(one.connected, one.calls)}). ${isToday ? `Right now it has ${count(one.online, 'agent')} signed in and ${count(one.live, 'live call')}.` : ''}${one.blocked ? ' This client is blocked.' : one.closed ? ' This client is closed.' : ''}`,
      stats: [{ label: 'Calls', value: n(one.calls) }, { label: 'Connected', value: n(one.connected) }, { label: 'Talk time', value: talk(one.talk_seconds) }, { label: 'Active agents', value: n(one.agents) }],
      note: asOf, suggestions: ['And yesterday?', `How many lines is ${one.name} using?`],
    }
  }

  if (u.intent === 'clients') {
    const open = s.clients.filter((c) => c.status === 'approved' && !c.blocked && !c.closed)
    const working = open.filter((c) => (isToday ? c.online > 0 || c.live > 0 : c.calls > 0)).sort((a, b) => b.calls - a.calls)
    const idle = open.filter((c) => !working.includes(c))
    return {
      text: `**${count(working.length, 'client')}** ${isToday ? `${working.length === 1 ? 'is' : 'are'} working right now` : `worked ${on}`}, out of ${open.length} approved clients. ${isToday ? 'Working means someone is signed in or on a call.' : 'Worked means at least one call was made or received.'}`,
      stats: [{ label: isToday ? 'Working now' : 'Worked', value: String(working.length) }, { label: 'Approved clients', value: String(open.length) }, { label: `Made calls ${on}`, value: String(open.filter((c) => c.calls > 0).length) }],
      tables: [
        ...(working.length ? [{ title: isToday ? 'Working now' : 'Worked', columns: isToday ? ['Client', 'Agents signed in', 'Live calls', 'Calls today'] : callCols, rows: working.map((c) => (isToday ? [c.name, String(c.online), String(c.live), n(c.calls)] : callRow(c))) }] : []),
        ...(idle.length ? [{ title: isToday ? 'Not working right now' : 'No calls', columns: ['Client', 'Active agents', isToday ? 'Calls today' : 'Calls'], rows: idle.map((c) => [c.name, String(c.agents), n(c.calls)]) }] : []),
      ],
      note: asOf, suggestions: ['How many lines are in use?', 'How many calls were made today?'],
    }
  }

  const total = sum(s.clients, (c) => c.calls)
  const conn = sum(s.clients, (c) => c.connected)
  const active = s.clients.filter((c) => c.calls).sort((a, b) => b.calls - a.calls)
  if (!total) return { text: `No calls were made in SamvadX ${on}.`, note: asOf }
  return {
    text: `There were **${count(total, 'call')}** in SamvadX ${on}, and ${n(conn)} connected (${pct(conn, total)}). ${active[0].name} was the busiest, with ${n(active[0].calls)}.`,
    stats: [{ label: 'Calls', value: n(total) }, { label: 'Connected', value: n(conn) }, { label: 'Incoming', value: n(sum(s.clients, (c) => c.inbound)) }, { label: 'Talk time', value: talk(sum(s.clients, (c) => c.talk_seconds)) }],
    tables: [{ title: 'By client', columns: callCols, rows: active.map(callRow) }],
    note: asOf, suggestions: ['And yesterday?', 'How are the AI calls going today?'],
  }
}
