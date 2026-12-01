// Loss-of-Pay day count — shared by payroll generation, the payroll
// attendance report and HR's adjusted-file upload so all three agree.
//
//   working days  = days from max(period start, joining date) to period end
//                   − week offs (shift schedule) − HRMS holidays
//   paid days     = P / late / WFH / early-departure (pending review) → 1
//                   HD (half day)                                     → 0.5
//                   WO / Holiday marked on a day that is otherwise a
//                   working day (e.g. HR gave a rotated week off)      → 1
//                   L (leave), A (absent), no record                  → 0
//   LOP days      = max(0, working days − paid days)
//
// Days before the employee's joining date are NOT LOP. They are simply not
// part of the employment, reported separately as `preJoinDays` (calendar
// days) so payroll can leave them unpaid under their own line.

import { PAID_OFF_STATUSES } from '@/lib/attendance-codes'
import { getWorkingDaysInPeriod, isWorkingDay, type OffDayRule } from '@/lib/payroll/shift-schedule'

const FULL_DAY_STATUSES = new Set(['present', 'late', 'pending_review', 'wfh'])
const DAY_MS = 86_400_000

const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))

export interface LopInput {
  attendance: { date: Date; status: string }[]
  workingDays: number
  /** Is this date a working day for this employee (schedule + holidays)? */
  isWorkingDay: (date: Date) => boolean
  /** Ignore attendance before this date (the joining date). */
  fromDate?: Date | null
}

export interface LopResult {
  fullDays: number
  halfDays: number
  /** WO / Holiday marks that fell on a scheduled working day — paid, not LOP */
  paidOffDays: number
  effectivePresentDays: number
  lopDays: number
}

export function computeLop({ attendance, workingDays, isWorkingDay, fromDate }: LopInput): LopResult {
  const from = fromDate ? utcDay(fromDate).getTime() : -Infinity
  let fullDays = 0, halfDays = 0, paidOffDays = 0
  for (const a of attendance) {
    const day = utcDay(new Date(a.date))
    if (day.getTime() < from) continue
    if (FULL_DAY_STATUSES.has(a.status)) fullDays++
    else if (a.status === 'half_day') halfDays++
    else if (PAID_OFF_STATUSES.has(a.status) && isWorkingDay(day)) paidOffDays++
  }
  const effectivePresentDays = fullDays + halfDays * 0.5 + paidOffDays
  return {
    fullDays,
    halfDays,
    paidOffDays,
    effectivePresentDays,
    lopDays: Math.max(0, workingDays - effectivePresentDays),
  }
}

/**
 * The joining date payroll should use. Safety net for employees auto-created
 * by an attendance import, whose joining date was saved as the import day:
 * if they actually worked before it, they had clearly joined by then.
 */
export function effectiveJoinDate(
  dateOfJoining: Date | null | undefined,
  attendance: { date: Date; status: string }[],
): Date | null {
  let doj = dateOfJoining ? utcDay(new Date(dateOfJoining)) : null
  if (!doj) return null
  for (const a of attendance) {
    if (!FULL_DAY_STATUSES.has(a.status) && a.status !== 'half_day') continue
    const day = utcDay(new Date(a.date))
    if (day < doj) doj = day
  }
  return doj
}

export interface PeriodLopInput {
  periodStart: Date
  periodEnd: Date
  dateOfJoining?: Date | null
  attendance: { date: Date; status: string }[]
  offDayRules: OffDayRule[] | null | undefined
  weeklyOffs: number[]
  holidays: { date: Date; type: string }[]
}

export interface PeriodLopResult extends LopResult {
  workingDays: number
  /** Calendar days in the period before the joining date (unpaid, not LOP). */
  preJoinDays: number
}

/** Full LOP calculation for one employee over one payroll period. */
export function computePeriodLop(input: PeriodLopInput): PeriodLopResult {
  const start = utcDay(input.periodStart)
  const end = utcDay(input.periodEnd)
  const doj = effectiveJoinDate(input.dateOfJoining, input.attendance)
  const effectiveStart = doj && doj > start ? doj : start

  const preJoinDays = effectiveStart > end
    ? Math.round((end.getTime() - start.getTime()) / DAY_MS) + 1
    : Math.round((effectiveStart.getTime() - start.getTime()) / DAY_MS)

  const holidayDates = new Set(
    input.holidays.filter(h => h.type !== 'working_day').map(h => new Date(h.date).toISOString().slice(0, 10)),
  )
  const overrides = new Set(
    input.holidays.filter(h => h.type === 'working_day').map(h => new Date(h.date).toISOString().slice(0, 10)),
  )

  const workingDays = effectiveStart > end
    ? 0
    : getWorkingDaysInPeriod(effectiveStart, end, input.offDayRules, input.weeklyOffs, input.holidays, overrides)

  const lop = computeLop({
    attendance: input.attendance,
    workingDays,
    fromDate: effectiveStart,
    isWorkingDay: d => isWorkingDay(d, input.offDayRules, input.weeklyOffs, holidayDates, overrides),
  })
  return { ...lop, workingDays, preJoinDays }
}

/** Deduction line name for the unpaid days before joining. */
export const PRE_JOIN_DEDUCTION = 'Before Joining Date'
