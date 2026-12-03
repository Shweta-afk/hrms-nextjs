// Waivers HR records explicitly, instead of the payslip guessing them from the
// difference between what payroll charged and what HR finally paid.
//
// HR enters them in the "Export for Review" file (Late Penalty Waived ₹,
// LOP Waived days, Waiver Reason) or on the Edit Payslip screen. The amount
// is taken off the Late Penalty / Loss of Pay lines and saved on the payslip,
// together with which lines it came off, so a later change can put it back
// first (uploading the same file twice never waives twice).

import { deductionChanges } from '@/lib/payroll/deduction-changes'

type Lines = Record<string, number>

export const LATE_LINE = 'Late Penalty'
export const LOP_LINE = 'Loss of Pay'

export interface PayslipWaivers {
  /** Late penalty waived, ₹ */
  late_penalty: number
  /** LOP days waived (half days allowed) */
  lop_days: number
  /** ₹ for those LOP days */
  lop: number
  reason: string | null
  /** Deduction line → ₹ taken off it */
  taken_from: Lines
}

export interface WaiverRequest {
  latePenalty: number
  lopDays: number
  reason?: string | null
}

const positive = (x: unknown) => {
  const n = Number(x)
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function parseWaivers(value: unknown): PayslipWaivers | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const o = value as Record<string, unknown>
  const taken: Lines = {}
  if (o.taken_from && typeof o.taken_from === 'object') {
    for (const [k, v] of Object.entries(o.taken_from as Record<string, unknown>)) {
      if (positive(v) > 0) taken[k] = Math.round(positive(v))
    }
  }
  return {
    late_penalty: Math.round(positive(o.late_penalty)),
    lop_days: positive(o.lop_days),
    lop: Math.round(positive(o.lop)),
    reason: typeof o.reason === 'string' && o.reason.trim() ? o.reason.trim() : null,
    taken_from: taken,
  }
}

export const waiverRequestOf = (w: PayslipWaivers): WaiverRequest =>
  ({ latePenalty: w.late_penalty, lopDays: w.lop_days, reason: w.reason })

/** Same waivers as already saved? (so re-uploading a file is a no-op) */
export function sameWaivers(req: WaiverRequest, saved: PayslipWaivers | null): boolean {
  const late = Math.round(req.latePenalty)
  const reason = req.reason?.trim() || null
  if (!saved) return late === 0 && req.lopDays === 0
  return late === saved.late_penalty && req.lopDays === saved.lop_days && reason === saved.reason
}

/** Deductions as they were before the saved waivers were taken off. */
export function withoutWaivers(deductions: Lines, saved: PayslipWaivers | null): Lines {
  const out: Lines = { ...deductions }
  for (const [k, v] of Object.entries(saved?.taken_from ?? {})) out[k] = Math.round(Number(out[k] ?? 0) + v)
  return out
}

/** Read a waiver cell: '', '468', '₹1,354' → number; NaN when it isn't a number. */
export function readWaiverCell(cell: unknown): number {
  const s = String(cell ?? '').replace(/[₹,\s]/g, '')
  if (s === '') return 0
  return Number(s)
}

export interface WaiverLimits {
  /** Late penalty the system charged, ₹ */
  latePenaltyCharged: number
  /** LOP days on the payslip (null on old payslips without day counts) */
  lopDays: number | null
}

const fmtRs = (n: number) => '₹' + Math.round(n).toLocaleString('en-IN')
const fmtDays = (d: number) => `${d} day${d === 1 ? '' : 's'}`

/** Why these waivers can't be accepted, or null when they can. */
export function checkWaivers(req: WaiverRequest, limits: WaiverLimits): string | null {
  const late = req.latePenalty
  const days = req.lopDays
  if (!Number.isFinite(late) || late < 0) return 'Late Penalty Waived must be an amount in ₹ (0 or more)'
  if (!Number.isFinite(days) || days < 0) return 'LOP Waived must be a number of days (0 or more)'
  if (Math.round(days * 2) !== days * 2) return `LOP Waived must be in half days (0.5, 1, 1.5…), not ${days}`
  if (Math.round(late) > Math.round(limits.latePenaltyCharged)) {
    return `Late Penalty Waived ${fmtRs(late)} is more than the ${fmtRs(limits.latePenaltyCharged)} late penalty the system charged`
  }
  if (limits.lopDays != null && days > limits.lopDays) {
    return `LOP Waived ${fmtDays(days)} is more than the ${fmtDays(limits.lopDays)} of LOP on the payslip`
  }
  return null
}

/**
 * Take the waivers off the deductions. `base` must be the deductions WITHOUT
 * any earlier waivers (see withoutWaivers). Late penalty comes off the Late
 * Penalty line first, then Loss of Pay (HR's file merges the two into LOP);
 * LOP comes off Loss of Pay first. Never takes off more than is there.
 *
 * The waiver is recorded as HR stated it (checkWaivers caps it at what the
 * system charged), even when an older HR adjustment had already removed that
 * deduction: then nothing more comes off and pay doesn't change.
 */
export function applyWaivers(
  base: Lines,
  req: WaiverRequest,
  dailyRate: number,
): { deductions: Lines; waivers: PayslipWaivers } {
  const deductions: Lines = { ...base }
  const taken: Lines = {}
  const takeOff = (wanted: number, lines: string[]) => {
    let left = Math.round(wanted)
    for (const line of lines) {
      const have = Math.round(Number(deductions[line] ?? 0))
      const t = Math.min(have, left)
      if (t <= 0) continue
      deductions[line] = have - t
      if (deductions[line] === 0) delete deductions[line]
      taken[line] = (taken[line] ?? 0) + t
      left -= t
    }
  }
  const late = Math.round(req.latePenalty)
  const lop = Math.round(dailyRate * req.lopDays)
  takeOff(late, [LATE_LINE, LOP_LINE])
  takeOff(lop, [LOP_LINE, LATE_LINE])
  return {
    deductions,
    waivers: {
      late_penalty: late,
      lop_days: req.lopDays,
      lop,
      reason: req.reason?.trim() || null,
      taken_from: taken,
    },
  }
}

export interface ReliefLine {
  label: string
  amount: number
  /** waived = HR's recorded waiver; reduced = any other drop (e.g. attendance corrected) */
  kind: 'waived' | 'reduced'
}

/**
 * What to show under "Deductions Waived / Reduced". With recorded waivers,
 * only those are called waived; the rest of a drop in LOP + late penalty is
 * HR correcting attendance. Payslips adjusted before waivers were recorded
 * keep the old comparison.
 */
export function deductionRelief(
  original: Lines | null | undefined,
  current: Lines | null | undefined,
  savedWaivers: unknown,
): ReliefLine[] {
  const w = parseWaivers(savedWaivers)
  const changes = deductionChanges(original, current).filter(c => c.before > c.after)
  if (!w) return changes.map(c => ({ label: c.label, amount: c.before - c.after, kind: 'waived' as const }))

  const out: ReliefLine[] = []
  if (w.late_penalty > 0) out.push({ label: LATE_LINE, amount: w.late_penalty, kind: 'waived' })
  if (w.lop > 0) out.push({ label: `${LOP_LINE} (${fmtDays(w.lop_days)})`, amount: w.lop, kind: 'waived' })
  for (const c of changes) {
    const isAttendance = c.label.split(' + ').some(l => l === LATE_LINE || l === LOP_LINE)
    if (isAttendance) {
      const corrected = c.before - c.after - w.late_penalty - w.lop
      if (corrected > 0) out.push({ label: 'Attendance corrected by HR', amount: corrected, kind: 'reduced' })
    } else {
      out.push({ label: c.label, amount: c.before - c.after, kind: 'reduced' })
    }
  }
  return out
}
