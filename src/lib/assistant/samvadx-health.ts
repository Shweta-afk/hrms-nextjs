// The limits SamvadX's own Superadmin > Health page uses to turn counts into "fine", "watch" or
// "problem". Copied from recovery-karma src/lib/health-checks.ts (2026-12-22): change both together.
// The Insights price check is left out because it needs SamvadX's supplier price list.
export interface HealthRow { check_id: string; client_id: string | null; subject: string | null; n: number; total: number | null }
export interface HealthResult { title: string; level: 'ok' | 'warn' | 'bad'; details: string[] }

const pct = (n: number, t: number) => (t > 0 ? Math.round((100 * n) / t) : 0)
type Level = 'warn' | 'bad' | null
interface Check { id: string; title: string; judge: (r: HealthRow) => Level; say: (r: HealthRow) => string }

const share = (min: number, warn: number, bad: number) => (r: HealthRow): Level => {
  const p = pct(r.n, r.total ?? 0)
  return (r.total ?? 0) >= min && p > warn ? (p > bad ? 'bad' : 'warn') : null
}
const atLeast = (warn: number, bad: number) => (r: HealthRow): Level => (r.n >= bad ? 'bad' : r.n >= warn ? 'warn' : null)
const ofTotal = (r: HealthRow) => `${r.n} of ${r.total} (${pct(r.n, r.total ?? 0)}%)`

export const CHECKS: Check[] = [
  { id: 'cross_company', title: 'Data crossing between companies', judge: atLeast(1, 1), say: (r) => `${r.n} records` },
  { id: 'wrong_recording', title: 'Recordings attached to the wrong call', judge: atLeast(1, 1), say: (r) => `${r.n} calls` },
  { id: 'ended_but_talked', title: 'Calls ended on screen while the agent was talking', judge: atLeast(5, 20), say: (r) => `${r.n} calls` },
  { id: 'stuck_open', title: 'Calls stuck open', judge: atLeast(1, 10), say: (r) => `${r.n} calls` },
  { id: 'no_end_records', title: 'Extensions with no end-of-call record', judge: (r) => ((r.total ?? 0) >= 20 && r.n === 0 ? 'bad' : null), say: (r) => `extension ${r.subject}, ${r.total} calls` },
  { id: 'phone_offline', title: 'Agents whose phone keeps going offline', judge: atLeast(5, 15), say: (r) => `extension ${r.subject}, refused ${r.n} times` },
  { id: 'calls_failed', title: 'High share of failed calls', judge: share(100, 30, 45), say: ofTotal },
  { id: 'no_callid', title: 'Calls with no SkyCRM call id', judge: share(50, 20, 50), say: ofTotal },
  { id: 'talk_not_copied', title: 'Talk time missing on connected calls', judge: atLeast(5, Infinity), say: (r) => `${r.n} calls` },
  { id: 'recording_missing', title: 'Answered calls with no recording', judge: (r) => (r.n >= 5 ? share(0, 5, 20)(r) : null), say: ofTotal },
  { id: 'insights_errors', title: 'Insights lookups failing', judge: share(10, 30, 70), say: (r) => `${(r.subject ?? '').replace(/_/g, ' ')}: ${ofTotal(r)}` },
  { id: 'profilex_wallet_empty', title: 'ProfileX wallet ran out', judge: atLeast(1, 1), say: (r) => `${r.n} lookups refused` },
  { id: 'insights_pending', title: 'Insights lookups stuck in progress', judge: atLeast(1, Infinity), say: (r) => `${r.n} lookups` },
]

export function judgeHealth(rows: HealthRow[], company: (id: string | null) => string | null): HealthResult[] {
  return CHECKS.map((c) => {
    const hits = rows.filter((r) => r.check_id === c.id).map((r) => ({ r, level: c.judge(r) })).filter((x) => x.level)
    return {
      title: c.title,
      level: hits.some((h) => h.level === 'bad') ? 'bad' : hits.length ? 'warn' : 'ok',
      details: hits.map(({ r }) => [company(r.client_id), c.say(r)].filter(Boolean).join(': ')),
    }
  })
}
