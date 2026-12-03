// What HR changed in a payslip's deductions, compared with what payroll charged.
//
// Loss of Pay and Late Penalty are compared as ONE amount: HR's adjusted file
// has a single attendance deduction, saved as "Loss of Pay". Comparing them
// separately would call a late penalty "waived" when it only moved into LOP.

type Lines = Record<string, number>

const ATTENDANCE_LINES = ['Loss of Pay', 'Late Penalty']

export interface DeductionChange {
  label: string
  before: number
  after: number
}

export function deductionChanges(original: Lines | null | undefined, current: Lines | null | undefined): DeductionChange[] {
  const before = original ?? {}
  const after = current ?? {}
  const amount = (lines: Lines, keys: string[]) =>
    keys.reduce((total, k) => total + Math.round(Number(lines[k] ?? 0)), 0)

  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]))
  const attendance = ATTENDANCE_LINES.filter(k => keys.includes(k))
  const groups = [
    ...(attendance.length > 0 ? [attendance] : []),
    ...keys.filter(k => !ATTENDANCE_LINES.includes(k)).map(k => [k]),
  ]
  return groups
    .map(g => ({ label: g.join(' + '), before: amount(before, g), after: amount(after, g) }))
    .filter(c => c.before !== c.after)
}
