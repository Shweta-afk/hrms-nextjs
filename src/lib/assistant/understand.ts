// Turns a typed question into one of the fixed lookups. Pure code: no AI, no network, no cost.
// Tested in scripts/assistant/understand.test.mjs. To teach it a new wording, add it to RULES.
import type { Area, DayRange, Intent, Understood } from './types'

export const AREA_OF: Record<Intent, Area> = {
  attendance: 'attendance', first_in: 'attendance', last_in: 'attendance', late: 'attendance',
  not_in: 'attendance', inside: 'attendance', on_leave: 'attendance', pending_leave: 'attendance',
  headcount: 'attendance', holidays: 'attendance', devices: 'attendance', hr_queue: 'attendance',
  jobs: 'attendance',
  payroll: 'payroll', salary: 'payroll',
  lines: 'samvadx', clients: 'samvadx', health: 'samvadx', ai_calls: 'samvadx', calls: 'samvadx',
  agents: 'samvadx',
}

// The highest total wins; ties go to the rule listed first.
const RULES: [Intent, RegExp, number][] = [
  ['salary', /\b(salary|salaries|ctc|payslips?|net pay|in[- ]hand|incentives?)\b/, 4],
  ['payroll', /\b(payrolls?|pay ?run)\b/, 5],
  ['payroll', /\b(total|overall|whole)\b.*\b(salary|salaries)\b|\bsalar(y|ies)\b.*\b(run|processed|status)\b/, 6],
  ['first_in', /\b(first|earliest|pehle|sabse pehle)\b/, 3],
  ['first_in', /\b(first|earliest)\b.*\b(came|come|in|arrive\w*|log\w*|reach\w*|punch\w*)\b|\b(came|arrive\w*|log\w*|reach\w*|punch\w*)\b.*\b(first|earliest)\b/, 3],
  ['last_in', /\b(came|come|arrive\w*|logged|reached|punched)\b.*\b(last|latest)\b|\b(last|latest)\b.*\b(to come|to arrive|to log|came|arrive\w*|person (in|come|to come))\b/, 6],
  ['late', /\b(late|delayed|der se)\b/, 5],
  ['not_in', /\b(absent|absentees?|missing|not (yet )?(in|here|come|came|present|arrived|logged)|did ?n[o']?t (come|log|arrive|show)|has ?n[o']?t (come|arrived|logged)|have ?n[o']?t (come|arrived|logged)|nahi aa\w*)\b/, 6],
  ['inside', /\b(inside|in (the )?office|still (here|in|working)|currently (in|here))\b/, 5],
  ['pending_leave', /\b(pending|waiting|unapproved|to approve)\b.*\bleaves?\b|\bleaves?\b.*\b(pending|waiting|unapproved|approval)\b/, 7],
  ['on_leave', /\b(leaves?|chutti|vacation|time off)\b/, 4],
  ['attendance', /\b(present|attendance|attended|came in|come in|logged? ?in|log ?in|login|punch\w*|check\w* in|aaye|aaya|turned up|showed up)\b/, 4],
  ['attendance', /\bwho (came|is in|was in|all came)\b|\bhow many (people|employees|staff|persons?|members?) (came|are in|were in|are here)\b/, 4],
  ['headcount', /\b(headcount|head count|how many (employees|staff|people|members)|total (employees|staff)|departments?|designation|joined|new joiners?|joining)\b/, 3],
  ['holidays', /\b(holidays?|festivals?)\b/, 6],
  ['devices', /\b(devices?|biometric|punch(ing)? machine|attendance machine)\b/, 6],
  ['hr_queue', /\b(hr requests?|open requests?|reimbursements?|expense claims?)\b/, 6],
  ['jobs', /\b(jobs?|openings?|vacanc\w+|candidates?|recruit\w*|hiring)\b/, 5],
  ['lines', /\b(lines?|channels?|trunk|phone numbers?|dids)\b/, 5],
  ['health', /\bhealth(y)?\b|\bsystem status\b|\b(any|is there a) (problem|issue)s?\b|\bis samvad ?x? (ok|fine|down|working|up)\b/, 7],
  ['ai_calls', /\bai\b/, 4],
  ['ai_calls', /\bai\b.*\b(calls?|calling|agent|bot|queue)\b|\bvoice (bot|agent)\b/, 4],
  ['agents', /\bagents?\b|\bcallers?\b|\btelecallers?\b/, 5],
  ['clients', /\b(clients?|compan(y|ies)|customers?)\b/, 5],
  ['calls', /\b(calls?|calling|dial\w*|talk ?time|connected)\b/, 4],
  ['clients', /\bsa[mn][bv]h?a[dt]h?(a?[kx]|ex|e?x)?\b/, 2],
]

// Asking the assistant to change something. Only at the start of a sentence, so "which payroll has
// been run" or "how many leaves were approved" stay questions.
const EDIT = /^(?:(?:please|pls|kindly|hey|ok|okay|now|just|go ahead and|i want you to|i need you to|can you|could you|will you)[\s,]+)*(edit|change|update|delete|remove|add|create|approve|reject|mark|set|assign|run|process|send|cancel|fix|correct|make|increase|decrease|raise|reduce|block|unblock|stop|start|pay|publish|insert|drop|reset|transfer|move)\b/

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december']
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)'
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const DAY_MS = 86_400_000

export const dayKey = (d: Date) => d.toISOString().slice(0, 10)
export const dayDate = (key: string) => new Date(`${key}T00:00:00.000Z`)
export const niceDay = (key: string) =>
  dayDate(key).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
export const monthName = (m: number, y: number) =>
  `${MONTHS[m - 1][0].toUpperCase()}${MONTHS[m - 1].slice(1)} ${y}`

export function normalise(q: string): string {
  return q.toLowerCase().replace(/[’‘]/g, "'").replace(/[^\p{L}\p{N}'\-/ ]+/gu, ' ').replace(/\s+/g, ' ').trim()
}

export const isEditRequest = (question: string) => EDIT.test(normalise(question))

const monthIndex = (word: string) => MONTHS.findIndex((m) => m.startsWith(word.slice(0, 3)))

function valid(y: number, m: number, d: number): string | null {
  const date = new Date(Date.UTC(y, m, d))
  return date.getUTCMonth() === m && date.getUTCDate() === d ? dayKey(date) : null
}

/** The days a question is about, or null when it names none. `today` is an IST day as UTC midnight. */
export function parseWhen(q: string, today: Date): { range: DayRange; month?: { year: number; month: number } } | null {
  const y = today.getUTCFullYear()
  const m = today.getUTCMonth()
  const one = (key: string, label = niceDay(key)) => ({ range: { from: key, to: key, label } })
  const back = (n: number) => dayKey(new Date(today.getTime() - n * DAY_MS))
  // A date without a year means the latest one that isn't in the future.
  const past = (mo: number, d: number) => {
    const k = valid(y, mo, d)
    return k && k > dayKey(today) ? valid(y - 1, mo, d) : k
  }
  const wholeMonth = (yr: number, mo: number) => {
    const first = new Date(Date.UTC(yr, mo, 1))
    const last = new Date(Date.UTC(yr, mo + 1, 0))
    const month = { year: first.getUTCFullYear(), month: first.getUTCMonth() + 1 }
    const to = last > today && first <= today ? today : last
    return { range: { from: dayKey(first), to: dayKey(to), label: monthName(month.month, month.year) }, month }
  }

  let r: RegExpMatchArray | null
  if ((r = q.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/))) {
    const k = valid(+r[1], +r[2] - 1, +r[3])
    if (k) return one(k)
  }
  if ((r = q.match(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/))) {
    const k = r[3] ? valid(+r[3] < 100 ? 2000 + +r[3] : +r[3], +r[2] - 1, +r[1]) : past(+r[2] - 1, +r[1])
    if (k) return one(k)
  }
  r = q.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?: of)? ${MONTH_RE}\\b(?: (\\d{4}))?`))
  const r2 = r ? null : q.match(new RegExp(`\\b${MONTH_RE} (\\d{1,2})(?:st|nd|rd|th)?\\b(?: (\\d{4}))?`))
  if (r || r2) {
    const [d, mo, yr] = r ? [r[1], r[2], r[3]] : [r2![2], r2![1], r2![3]]
    const k = yr ? valid(+yr, monthIndex(mo), +d) : past(monthIndex(mo), +d)
    if (k) return one(k)
  }
  if (/\bday before yesterday\b/.test(q)) return one(back(2))
  if (/\b(yesterday|kal)\b/.test(q)) return one(back(1), 'yesterday')
  if (/\btomorrow\b/.test(q)) return one(back(-1))
  if (/\b(today|aaj|right now|currently|this morning)\b/.test(q)) return one(back(0), 'today')

  const mondayBack = (today.getUTCDay() + 6) % 7
  if (/\bthis week\b/.test(q)) return { range: { from: back(mondayBack), to: back(0), label: 'this week' } }
  if (/\b(last|previous) week\b/.test(q)) return { range: { from: back(mondayBack + 7), to: back(mondayBack + 1), label: 'last week' } }
  if ((r = q.match(/\b(?:last|past) (\d{1,2}) days\b/))) {
    const n = Math.min(Math.max(+r[1], 1), 62)
    return { range: { from: back(n - 1), to: back(0), label: `the last ${n} days` } }
  }
  if (/\b(this|current) month\b/.test(q)) return wholeMonth(y, m)
  if (/\b(last|previous) month\b/.test(q)) return wholeMonth(y, m - 1)

  if ((r = q.match(new RegExp(`\\b${MONTH_RE}\\b(?: (\\d{4}))?`)))) {
    // "may" is also a verb: only a month next to a word that makes it one, or with a year.
    const mo = monthIndex(r[1])
    if (r[1] !== 'may' || r[2] || /\b(in|for|of|during) may\b|\bmay('s)? (payroll|month|attendance)\b|^may$/.test(q)) {
      return wholeMonth(r[2] ? +r[2] : mo > m ? y - 1 : y, mo)
    }
  }
  const wd = DAYS.findIndex((d) => new RegExp(`\\b${d}\\b`).test(q))
  if (wd >= 0) return one(back((today.getUTCDay() - wd + 7) % 7 || 7))
  return null
}

const NOT_NAMES = new Set(['and', 'the', 'for', 'who', 'how', 'all', 'late', 'first', 'last', 'present', 'today', 'may',
  'team', 'test', 'user', 'agent', 'leave', 'line', 'call', 'client', 'health', 'home', 'office', 'kal', 'aaj', 'can', 'did'])

/**
 * Names from `names` that the question mentions. The best match wins ("Rahul Sharma" beats every
 * other Rahul); several equally good ones are all returned so the caller can ask which.
 */
export function findNames(q: string, names: string[]): string[] {
  const words = new Set(normalise(q).split(/[ \-/]/).map((w) => w.replace(/'s?$/, '')))
  let best = 0
  let found: string[] = []
  for (const name of new Set(names)) {
    const hits = normalise(name).split(' ').filter((t) => t.length >= 3 && !NOT_NAMES.has(t) && words.has(t)).length
    if (hits > best) { best = hits; found = [] }
    if (hits && hits === best) found.push(name)
  }
  return found
}

/** Longest department name that appears in the question as whole words. */
export function findDepartment(q: string, departments: string[]): string | undefined {
  const padded = ` ${normalise(q)} `
  return [...new Set(departments)]
    .sort((a, b) => b.length - a.length)
    // "it" and "hr" are ordinary words too: need "it team", "hr department", "in hr"…
    .find((d) => {
      const n = normalise(d)
      if (!n) return false
      return n.length > 2
        ? padded.includes(` ${n} `)
        : new RegExp(` (?:in|from|of) (?:the )?${n} $| ${n} (?:team|dept|department) `).test(padded)
    })
}

/** Topics that can be answered for one named person. */
export const PERSON_INTENTS = new Set<Intent>(['attendance', 'first_in', 'last_in', 'late', 'not_in', 'inside', 'on_leave', 'headcount'])

export function detectIntent(q: string): Intent | null {
  const score = new Map<Intent, number>()
  for (const [intent, re, w] of RULES) if (re.test(q)) score.set(intent, (score.get(intent) ?? 0) + w)
  let best: Intent | null = null
  for (const [intent, n] of score) if (best === null || n > score.get(best)!) best = intent
  return best
}

export function understand(
  question: string,
  known: { people: string[]; departments: string[] },
  today: Date,
  prev?: Understood,
): { understood: Understood | null; people: string[] } {
  const q = normalise(question)
  const when = parseWhen(q, today)
  const people = findNames(q, known.people)
  const department = findDepartment(q, known.departments)
  let intent = detectIntent(q)

  // "and yesterday?", "what about Priya?", "for Sales": keep the last topic, change the detail.
  // A name only carries over to topics that have an answer for one person.
  const followUp = !intent && !!prev && (people.length ? PERSON_INTENTS.has(prev.intent) : !!when || !!department)
  if (followUp) intent = prev!.intent
  // "Is Priya in?" / "Priya yesterday": a name on its own is about that person's attendance.
  if (!intent && people.length) intent = 'attendance'
  if (!intent) return { understood: null, people }

  const todayKey = dayKey(today)
  return {
    people,
    understood: {
      intent,
      range: when?.range ?? (followUp ? prev!.range : { from: todayKey, to: todayKey, label: 'today' }),
      month: when ? when.month : followUp ? prev!.month : undefined,
      person: people.length === 1 ? people[0] : followUp && !department ? prev!.person : undefined,
      department: department ?? (followUp && !people.length ? prev!.department : undefined),
      company: followUp ? prev!.company : undefined,
    },
  }
}
