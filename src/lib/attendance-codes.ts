// Single source of truth for the attendance codes HR uses in sheets.
//
// Every attendance file the system reads (SmartOffice / device exports,
// HR's adjusted sheets) and every file it writes (payroll export, attendance
// report, range/detail reports) uses these codes:
//
//   P        → present
//   HD       → half day (0.5 paid day)
//   L/LEAVE  → leave
//   A        → absent
//   WO       → week off
//   Holiday  → holiday (festivals — the ones added in HRMS → Holidays)
//
// WFH is kept as an extra code because the app also records work-from-home.

export const ATTENDANCE_CODE = {
  PRESENT: 'P',
  HALF_DAY: 'HD',
  LEAVE: 'L',
  ABSENT: 'A',
  WEEK_OFF: 'WO',
  HOLIDAY: 'Holiday',
  WFH: 'WFH',
} as const

/** DB status → code shown in exported files and reports. */
export function statusToCode(status: string): string {
  switch (status) {
    case 'present':
    case 'late':
    case 'pending_review':
      return ATTENDANCE_CODE.PRESENT
    case 'half_day':
      return ATTENDANCE_CODE.HALF_DAY
    case 'leave':
      return ATTENDANCE_CODE.LEAVE
    case 'absent':
      return ATTENDANCE_CODE.ABSENT
    case 'weekly_off':
    case 'weekend':
      return ATTENDANCE_CODE.WEEK_OFF
    case 'holiday':
      return ATTENDANCE_CODE.HOLIDAY
    case 'wfh':
      return ATTENDANCE_CODE.WFH
    default:
      return status.toUpperCase()
  }
}

/**
 * Code read from an uploaded sheet → DB status. Returns null for blanks and
 * codes the system doesn't recognise, so callers can skip or report them.
 * Matching is case-insensitive and ignores spaces ("Half Day" = "HALFDAY").
 */
export function codeToStatus(raw: unknown): string | null {
  const code = String(raw ?? '').trim().toUpperCase().replace(/[\s_-]+/g, '')
  switch (code) {
    case 'P':
    case 'PRESENT':
      return 'present'
    case 'HD':
    case 'HALFDAY':
      return 'half_day'
    case 'L':
    case 'LV':
    case 'LEAVE':
      return 'leave'
    case 'A':
    case 'AB':
    case 'ABSENT':
      return 'absent'
    case 'WO':
    case 'WEEKOFF':
    case 'WEEKLYOFF':
      return 'weekly_off'
    case 'H':
    case 'HOL':
    case 'HOLIDAY':
      return 'holiday'
    case 'WFH':
      return 'wfh'
    default:
      return null
  }
}

/** Statuses that are a paid day off (never Loss of Pay). */
export const PAID_OFF_STATUSES = new Set(['weekly_off', 'weekend', 'holiday'])
