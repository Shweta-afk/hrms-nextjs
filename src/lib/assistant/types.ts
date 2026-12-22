export const AREAS = ['attendance', 'payroll', 'samvadx'] as const
export type Area = (typeof AREAS)[number]

export const INTENTS = [
  'attendance', 'first_in', 'last_in', 'late', 'not_in', 'inside', 'on_leave', 'pending_leave',
  'headcount', 'holidays', 'devices', 'hr_queue', 'jobs',
  'payroll', 'salary',
  'lines', 'clients', 'health', 'ai_calls', 'calls', 'agents',
] as const
export type Intent = (typeof INTENTS)[number]

/** Inclusive range of IST calendar days, as YYYY-MM-DD. */
export interface DayRange { from: string; to: string; label: string }

/** What a question was understood as. Sent back so "and yesterday?" can build on it. */
export interface Understood {
  intent: Intent
  range: DayRange
  /** A month was named or implied, e.g. "November payroll". */
  month?: { year: number; month: number }
  person?: string
  department?: string
  company?: string
}

export interface Answer {
  text: string
  stats?: { label: string; value: string }[]
  tables?: { title: string; columns: string[]; rows: string[][] }[]
  note?: string
  suggestions?: string[]
  context?: Understood
}
