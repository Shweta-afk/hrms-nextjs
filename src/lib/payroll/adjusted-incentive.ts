// HR's adjusted payroll file does not include incentives: they are added in
// the system (employee profile or payslip edit) and paid ON TOP of the file.
//
// The exception is a file made from our own "Export for Review", whose Actual
// Salary already contains the incentive. That is recognised per row, by
// Actual Salary matching the payslip's full gross, so it is never paid twice.

type Lines = Record<string, number>

/** Earnings lines the upload itself creates; rebuilt from scratch each time. */
const UPLOAD_LINES = new Set(['HR Concession', 'Previous Salary', 'Salary Adjustment'])

const sum = (o: Lines) => Math.round(Object.values(o).reduce((a, b) => a + Number(b || 0), 0))
const withoutUploadLines = (o: Lines): Lines =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !UPLOAD_LINES.has(k)))

/** Total of all incentive lines ("Incentive", "Incentive Aug2026", …). */
export const incentiveTotal = (o: Lines) =>
  sum(Object.fromEntries(Object.entries(o).filter(([k]) => /incentive/i.test(k))))

export interface FilePayInput {
  earnings: Lines
  /** Earnings before HR's first adjustment, if any */
  originalEarnings?: Lines | null
  /** "Actual Salary" from the file; 0 when the template has no such column */
  actualSalary: number
  /** "To be Credited" / "Net Salary" from the file */
  fileNet: number
}

export function resolveFilePay({ earnings, originalEarnings, actualSalary, fileNet }: FilePayInput) {
  const base = withoutUploadLines(earnings)
  const incentive = incentiveTotal(base)

  // Incentive already inside the file's salary. Both snapshots are checked
  // because the export may predate a change to the incentive.
  let included = 0
  if (actualSalary > 0) {
    for (const snap of [earnings, base, originalEarnings ?? {}]) {
      const inc = incentiveTotal(snap)
      if (inc > 0 && Math.abs(sum(snap) - actualSalary) <= 1) { included = inc; break }
    }
  }

  // No Actual Salary column → the net is the full net. No pay → no incentive.
  const toAdd = actualSalary > 0 && fileNet > 0 ? incentive - included : 0
  return {
    /** Payslip earnings to build on (incentives kept, old upload lines removed) */
    baseEarnings: base,
    /** Incentive paid on top of the file's amount */
    incentiveAdded: toAdd,
    targetNet: Math.max(0, fileNet + toAdd),
    /** File salary vs system salary, like for like. + raise, − cut, 0 same */
    salaryDiff: actualSalary > 0 ? actualSalary + incentive - included - sum(base) : 0,
  }
}
