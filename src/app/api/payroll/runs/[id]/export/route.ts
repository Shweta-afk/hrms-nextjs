import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { parseWaivers, withoutWaivers } from '@/lib/payroll/waivers'
import { prisma } from '@/lib/prisma'
import { safeDecrypt } from '@/lib/encryption'
import { ATTENDANCE_CODE } from '@/lib/attendance-codes'
import { isScheduledOffDay, type OffDayRule } from '@/lib/payroll/shift-schedule'
import { effectiveJoinDate } from '@/lib/payroll/lop'

// Convert 0-based column index to Excel column letter (A, B, ..., Z, AA, AB, ...)
function colLetter(idx: number): string {
  let result = ''
  let n = idx + 1
  while (n > 0) {
    const rem = (n - 1) % 26
    result = String.fromCharCode(65 + rem) + result
    n = Math.floor((n - 1) / 26)
  }
  return result
}

const DAY_ABBREV = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    const XLSX = await import('xlsx')
    const guard = await requireAdmin()
    if (guard instanceof NextResponse) return guard
    const session = guard

    const run = await prisma.payrollRun.findFirst({
      where: { id, org_id: session.user.org_id },
    })
    if (!run) return NextResponse.json({ success: false, error: 'Not found' }, { status: 404 })

    // Period boundaries
    const periodStart: Date = run.period_from ?? new Date(Date.UTC(run.year, run.month - 1, 1))
    const periodEnd: Date   = run.period_to   ?? new Date(Date.UTC(run.year, run.month, 0))

    // All dates in period
    const allDates: Date[] = []
    const cur = new Date(periodStart)
    while (cur <= periodEnd) {
      allDates.push(new Date(cur))
      cur.setUTCDate(cur.getUTCDate() + 1)
    }
    const dateStrings = allDates.map(d => d.toISOString().slice(0, 10))
    // Total days = actual calendar days in the payroll period (e.g. 1–31 Dec = 31)
    const totalDays = dateStrings.length

    // Daily column headers: "21-Tue", "22-Wed", ...
    const dailyHeaders = allDates.map(d => {
      const dd  = String(d.getUTCDate()).padStart(2, '0')
      const dow = DAY_ABBREV[d.getUTCDay()]
      return `${dd}-${dow}`
    })

    // Payslips + employee data — skip employees excluded from payroll
    const payslips = await prisma.payslip.findMany({
      where: { payroll_run_id: id, org_id: session.user.org_id, employee: { exclude_from_payroll: false } },
      include: {
        employee: {
          select: {
            id: true, emp_code: true, first_name: true, last_name: true,
            bank_details: true,
            date_of_joining: true,
            designation: { select: { name: true } },
            department:  { select: { name: true } },
            shift_group: { select: { weekly_offs: true, off_day_rules: true } },
          },
        },
      },
      orderBy: { employee: { emp_code: 'asc' } },
    })

    // Org settings — for late penalty policy
    const org = await prisma.organisation.findUnique({
      where: { id: session.user.org_id },
      select: { settings: true },
    })
    const settings = (org?.settings ?? {}) as Record<string, unknown>
    // Late penalty — the same settings and rule payroll uses (Settings → Payroll →
    // Late Penalty): lates under the grace period are ignored, and every N
    // qualifying lates deducts half a day.
    const latePenaltyCfg = settings.late_penalty as
      { enabled?: boolean; min_minutes?: number; marks_per_half_day?: number } | undefined
    const latePenaltyEnabled = latePenaltyCfg?.enabled === true
    const lateGraceMinutes = latePenaltyCfg?.min_minutes ?? 15
    const lateMarksPerHalfDay = latePenaltyCfg?.marks_per_half_day ?? 3

    // Week offs + HRMS holidays, so days with no attendance record show
    // WO / Holiday instead of being guessed from Sat/Sun.
    const workWeekDays = (settings.work_week_days as number) ?? 5
    const orgWeeklyOffs: number[] = Array.isArray(settings.weekly_offs)
      ? (settings.weekly_offs as number[])
      : workWeekDays >= 6 ? [0] : [0, 6]
    const holidays = await prisma.holiday.findMany({
      where: { org_id: session.user.org_id, date: { gte: periodStart, lte: periodEnd } },
      select: { date: true, type: true },
    })
    const holidayDates = new Set<string>()
    const workingDayOverrides = new Set<string>()
    for (const h of holidays) {
      const ds = new Date(h.date).toISOString().slice(0, 10)
      if (h.type === 'working_day') workingDayOverrides.add(ds)
      else holidayDates.add(ds)
    }

    // Load all attendance in one query
    const employeeIds = payslips.map(p => p.employee.id)
    const allAttendance = await prisma.attendanceRecord.findMany({
      where: {
        org_id: session.user.org_id,
        employee_id: { in: employeeIds },
        date: { gte: periodStart, lte: periodEnd },
      },
      select: { employee_id: true, date: true, status: true, is_late: true, late_by_minutes: true },
    })
    const attByEmp = new Map<string, typeof allAttendance>()
    for (const a of allAttendance) {
      const list = attByEmp.get(a.employee_id) ?? []
      list.push(a)
      attByEmp.set(a.employee_id, list)
    }

    // ── Column index map ──────────────────────────────────────────────────────
    const C = {
      SR:          0,
      CODE:        1,
      NAME:        2,
      DESIG:       3,
      DAILY_START: 4,
    } as Record<string, number>
    C.DAILY_END      = C.DAILY_START + dailyHeaders.length - 1
    C.TOT_PRESENT    = C.DAILY_END + 1
    C.TOT_ABSENT     = C.TOT_PRESENT + 1
    C.TOT_HALF_DAY   = C.TOT_ABSENT + 1
    C.TOT_PAID_LEAVE = C.TOT_HALF_DAY + 1
    C.TOT_WFH        = C.TOT_PAID_LEAVE + 1
    C.TOT_HD         = C.TOT_WFH + 1
    C.SALARY_DAYS    = C.TOT_HD + 1
    C.TOTAL_DAYS     = C.SALARY_DAYS + 1
    C.CIRCLE_COUNT   = C.TOTAL_DAYS + 1
    C.LATE_MARK      = C.CIRCLE_COUNT + 1
    C.ACT_SALARY     = C.LATE_MARK + 1
    C.PER_DAY        = C.ACT_SALARY + 1
    C.TOT_SALARY     = C.PER_DAY + 1
    C.ACT_HALF_DAY   = C.TOT_SALARY + 1
    C.HD_LATE_DED    = C.ACT_HALF_DAY + 1
    C.LATE_DED       = C.HD_LATE_DED + 1
    C.NET_SALARY     = C.LATE_DED + 1
    C.DEDUCTIONS     = C.NET_SALARY + 1
    C.SAL_ADVANCE    = C.DEDUCTIONS + 1
    C.PREV_SAL       = C.SAL_ADVANCE + 1
    // Waivers HR grants — read on upload and saved on the payslip
    C.LATE_WAIVED    = C.PREV_SAL + 1
    C.LOP_WAIVED     = C.LATE_WAIVED + 1
    C.WAIVER_REASON  = C.LOP_WAIVED + 1
    C.TO_CREDIT      = C.WAIVER_REASON + 1
    C.TOT_DEDUCTION  = C.TO_CREDIT + 1
    C.ADJUSTMENT     = C.TOT_DEDUCTION + 1
    C.BENE_NAME      = C.ADJUSTMENT + 1
    C.ACCOUNT_NO     = C.BENE_NAME + 1
    C.IFSC           = C.ACCOUNT_NO + 1
    C.FINAL_REMARK   = C.IFSC + 1
    C.REMARK_DETAILS = C.FINAL_REMARK + 1
    // What the system had when this file was exported. The upload compares
    // "To be Credited" against it to tell whether HR typed a new amount.
    C.SYSTEM_NET     = C.REMARK_DETAILS + 1
    const TOTAL_COLS = C.SYSTEM_NET + 1

    // ── Period label for sheet name and header ─────────────────────────────
    const fmtShort = (d: Date) =>
      d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    const periodLabel = `${fmtShort(periodStart)} - ${fmtShort(periodEnd)}`
    const safeSheetName = periodLabel.slice(0, 31)

    // ── Build worksheet manually for formula support ───────────────────────
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ws: any = {}

    // Helper: set cell value
    const setNum = (col: number, row: number, v: number) => {
      ws[`${colLetter(col)}${row}`] = { t: 'n', v }
    }
    const setStr = (col: number, row: number, v: string) => {
      ws[`${colLetter(col)}${row}`] = { t: 's', v }
    }
    const setFormula = (col: number, row: number, f: string) => {
      ws[`${colLetter(col)}${row}`] = { t: 'n', f }
    }

    // ── Header row (row 1) ─────────────────────────────────────────────────
    const headers = [
      'Sr. No',
      'Code',
      `Employee Name (${periodLabel})`,
      'Designation',
      ...dailyHeaders,
      'Total Present', 'Total Absent', 'Total Half Day', 'Total Paid Leave', 'Total WFH', 'Total HD',
      'Salary Days', 'Total Days', 'Circle Count', 'Total Late Mark',
      'Actual Salary', 'Per Day', 'Total Salary',
      'Actual Half Day', 'Half Day for Late Mark', 'Late Mark', 'Net Salary',
      'Deductions if any', 'Salary Advance', 'Previous Salary add',
      'Late Penalty Waived (₹)', 'LOP Waived (days)', 'Waiver Reason',
      'To be Credited', 'Total Deduction', 'Adjustment',
      'Beneficiary Name', 'Account No.', 'IFSC Code', 'Final Remark', 'Remark Details',
      'System Net (do not edit)',
    ]
    for (let c = 0; c < headers.length; c++) {
      ws[`${colLetter(c)}1`] = { t: 's', v: headers[c] }
    }

    // ── Data rows ──────────────────────────────────────────────────────────
    payslips.forEach((ps, idx) => {
      const row = idx + 2
      const emp = ps.employee
      const bank = safeDecrypt(emp.bank_details) as {
        account_number?: string; account_holder_name?: string; ifsc_code?: string
      } | null

      // Attendance counts for this employee
      const empAtt = attByEmp.get(emp.id) ?? []
      const attMap = new Map(empAtt.map(a => [new Date(a.date).toISOString().slice(0, 10), a]))

      // Only count as "Late Mark" if it meets the first penalty tier threshold

      let presentCount = 0, absentCount = 0, halfDayCount = 0, paidLeaveCount = 0, wfhCount = 0

      const joinIso = effectiveJoinDate(emp.date_of_joining, empAtt)?.toISOString().slice(0, 10) ?? ''
      const dailyVals = dateStrings.map(ds => {
        if (joinIso && ds < joinIso) return ''   // before joining — not counted, not LOP
        const rec = attMap.get(ds)
        if (!rec) {
          if (!workingDayOverrides.has(ds)) {
            if (holidayDates.has(ds)) return ATTENDANCE_CODE.HOLIDAY
            const offRules = emp.shift_group?.off_day_rules as OffDayRule[] | null | undefined
            const offs = (emp.shift_group?.weekly_offs as number[] | undefined) ?? orgWeeklyOffs
            if (isScheduledOffDay(new Date(ds + 'T00:00:00Z'), offRules, offs)) return ATTENDANCE_CODE.WEEK_OFF
          }
          absentCount++
          return ATTENDANCE_CODE.ABSENT
        }
        switch (rec.status) {
          case 'present':
          case 'late':
            presentCount++
            return ATTENDANCE_CODE.PRESENT
          case 'pending_review':
            presentCount++
            return ATTENDANCE_CODE.PRESENT
          case 'half_day':
            halfDayCount++
            return ATTENDANCE_CODE.HALF_DAY
          case 'wfh':
            wfhCount++
            return ATTENDANCE_CODE.WFH
          case 'leave':
            paidLeaveCount++
            return ATTENDANCE_CODE.LEAVE
          case 'absent':
            absentCount++
            return ATTENDANCE_CODE.ABSENT
          case 'holiday':
            return ATTENDANCE_CODE.HOLIDAY
          case 'weekly_off':
          case 'weekend':
            return ATTENDANCE_CODE.WEEK_OFF
          default:
            return rec.status.toUpperCase()
        }
      })

      // Salary days: full present + wfh + paid leave + half days (half days then lose 0.5 via ACT_HALF_DAY deduction)
      const salaryDays = presentCount + wfhCount + paidLeaveCount + halfDayCount

      const actualSalary = Number(ps.gross_salary)

      // Late marks — counted exactly as payroll counts them
      //   Total Late Mark = lates at or above the grace period
      //   Circle Count    = half days deducted for them (every N marks → 1),
      //                     0 when the late penalty is switched off
      const lateCount = empAtt.filter(r => r.is_late && (r.late_by_minutes ?? 0) >= lateGraceMinutes).length
      const circleCount = latePenaltyEnabled && lateMarksPerHalfDay > 0
        ? Math.floor(lateCount / lateMarksPerHalfDay)
        : 0
      // The amount payroll deducted, before any waiver (waivers have their own columns)
      const latePenaltyAmount = Math.round(Number(
        withoutWaivers((ps.deductions ?? {}) as Record<string, number>, parseWaivers(ps.waivers))['Late Penalty'] ?? 0
      ))

      // Column letters for formulas
      const Rn = row
      const cPerDay    = colLetter(C.PER_DAY)
      const cTotSalary = colLetter(C.TOT_SALARY)
      const cActSalary = colLetter(C.ACT_SALARY)
      const cTotDays   = colLetter(C.TOTAL_DAYS)
      const cSalDays   = colLetter(C.SALARY_DAYS)
      const cHdCount   = colLetter(C.TOT_HALF_DAY)
      const cActHD     = colLetter(C.ACT_HALF_DAY)
      const cHDLateDed = colLetter(C.HD_LATE_DED)
      const cLateDed   = colLetter(C.LATE_DED)
      const cNetSal    = colLetter(C.NET_SALARY)
      const cDeds      = colLetter(C.DEDUCTIONS)
      const cSalAdv    = colLetter(C.SAL_ADVANCE)
      const cPrevSal   = colLetter(C.PREV_SAL)

      setNum(C.SR, row, idx + 1)
      setStr(C.CODE, row, emp.emp_code ?? '')
      setStr(C.NAME, row, `${emp.first_name} ${emp.last_name}`)
      setStr(C.DESIG, row, emp.designation?.name ?? '')

      dailyVals.forEach((v, di) => setStr(C.DAILY_START + di, row, v))

      setNum(C.TOT_PRESENT,    row, presentCount)
      setNum(C.TOT_ABSENT,     row, absentCount)
      setNum(C.TOT_HALF_DAY,   row, halfDayCount)
      setNum(C.TOT_PAID_LEAVE, row, paidLeaveCount)
      setNum(C.TOT_WFH,        row, wfhCount)
      setNum(C.TOT_HD,         row, halfDayCount)
      setNum(C.SALARY_DAYS,    row, salaryDays)
      setNum(C.TOTAL_DAYS,     row, totalDays)
      setNum(C.CIRCLE_COUNT,   row, circleCount)
      setNum(C.LATE_MARK,      row, lateCount)
      setNum(C.ACT_SALARY,     row, actualSalary)

      // Per Day, Total Salary, Half Day computations remain as formulas so
      // HR can see how the attendance-driven base salary is derived. These
      // are intermediate display columns, not the values the importer reads.
      setFormula(C.PER_DAY, row, `${cActSalary}${Rn}/${cTotDays}${Rn}`)
      setFormula(C.TOT_SALARY, row, `${cPerDay}${Rn}*${cSalDays}${Rn}`)
      setFormula(C.ACT_HALF_DAY, row, `${cPerDay}${Rn}*${cHdCount}${Rn}*0.5`)
      setNum(C.HD_LATE_DED, row, latePenaltyAmount)
      setNum(C.LATE_DED, row, 0)   // payroll has no per-minute late deduction

      // Net Salary: write the ACTUAL payslip net as a value, not a formula.
      //
      // Why this matters: the previous formula only subtracted
      // attendance-side penalties (half day + late mark) from Total Salary
      // — it ignored PF, ESI, Professional Tax, TDS and LOP, which is
      // typically 80%+ of the actual deductions. The formula result was
      // therefore much higher than the payslip's real net. When HR
      // re-uploaded the file without editing anything, the importer treated
      // that wrong number as the new target net and silently rewrote
      // the payslip. From HR's perspective the salary just changed for no
      // reason after an "adjustment" upload.
      //
      // Writing the actual net as a value means: what HR sees in the file
      // matches what's actually on the payslip, and re-uploading without
      // edits is a true no-op.
      // Before HR's waivers (they are listed in their own columns), so the
      // upload can rebuild the deductions without taking a waiver off twice.
      const savedWaivers = parseWaivers(ps.waivers)
      const waivedOff = Object.values(savedWaivers?.taken_from ?? {}).reduce((a, b) => a + b, 0)
      setNum(C.NET_SALARY, row, Math.round(Number(ps.net_salary)) - waivedOff)

      // Manual columns (HR fills these in if applying ad-hoc deductions
      // or advances on top of payroll-calculated values).
      setNum(C.DEDUCTIONS,  row, 0)
      setNum(C.SAL_ADVANCE, row, 0)
      setNum(C.PREV_SAL,    row, 0)

      // Waivers already on the payslip, so re-uploading keeps them. HR types
      // a waiver here instead of changing To be Credited; the upload takes
      // it off Late Penalty / Loss of Pay and raises the pay itself.
      setNum(C.LATE_WAIVED, row, savedWaivers?.late_penalty ?? 0)
      setNum(C.LOP_WAIVED,  row, savedWaivers?.lop_days ?? 0)
      setStr(C.WAIVER_REASON, row, savedWaivers?.reason ?? '')

      // To be Credited: same logic — write the actual net as a value, not
      // a formula. With Deductions/Salary Advance/Previous Sal at 0 by
      // default, To be Credited == Net Salary minus any waivers. HR types a
      // waiver in its own column, or overrides this to pay a different amount.
      setNum(C.TO_CREDIT, row, Math.round(Number(ps.net_salary)))
      // Total Deduction = Deductions + Salary Advance (manual columns,
      // formula is harmless because both feeders default to 0).
      setFormula(C.TOT_DEDUCTION, row, `${cDeds}${Rn}+${cSalAdv}${Rn}`)

      // Adjustment (manual) or from payslip adjustment note
      setStr(C.ADJUSTMENT, row, ps.adjustment_note ?? '')

      // Banking
      setStr(C.BENE_NAME,      row, bank?.account_holder_name ?? `${emp.first_name} ${emp.last_name}`)
      // Account number stored as text to preserve leading zeros
      ws[`${colLetter(C.ACCOUNT_NO)}${row}`] = { t: 's', v: bank?.account_number ?? '', z: '@' }
      setStr(C.IFSC,           row, bank?.ifsc_code ?? '')
      setStr(C.FINAL_REMARK,   row, ps.is_manually_adjusted ? 'Adjusted' : '')
      setStr(C.REMARK_DETAILS, row, ps.adjustment_note ?? '')
      setNum(C.SYSTEM_NET,     row, Math.round(Number(ps.net_salary)))
    })

    // Sheet dimensions
    const lastRow = payslips.length + 1
    ws['!ref'] = `A1:${colLetter(TOTAL_COLS - 1)}${lastRow}`

    // Column widths
    ws['!cols'] = [
      { wch: 6 },   // Sr. No
      { wch: 8 },   // Code
      { wch: 24 },  // Name
      { wch: 18 },  // Designation
      ...dailyHeaders.map(() => ({ wch: 8 })), // daily columns (fits "Holiday")
      { wch: 11 },  // Total Present
      { wch: 11 },  // Total Absent
      { wch: 13 },  // Total Half Day
      { wch: 14 },  // Total Paid Leave
      { wch: 10 },  // Total WFH
      { wch: 10 },  // Total HD
      { wch: 12 },  // Salary Days
      { wch: 11 },  // Total Days
      { wch: 12 },  // Circle Count
      { wch: 13 },  // Total Late Mark
      { wch: 14 },  // Actual Salary
      { wch: 12 },  // Per Day
      { wch: 14 },  // Total Salary
      { wch: 14 },  // Actual Half Day
      { wch: 21 },  // Half Day for Late Mark
      { wch: 12 },  // Late Mark
      { wch: 14 },  // Net Salary
      { wch: 16 },  // Deductions if any
      { wch: 14 },  // Salary Advance
      { wch: 18 },  // Previous Salary add
      { wch: 22 },  // Late Penalty Waived (₹)
      { wch: 17 },  // LOP Waived (days)
      { wch: 24 },  // Waiver Reason
      { wch: 16 },  // To be Credited
      { wch: 15 },  // Total Deduction
      { wch: 14 },  // Adjustment
      { wch: 22 },  // Beneficiary Name
      { wch: 18 },  // Account No.
      { wch: 14 },  // IFSC Code
      { wch: 14 },  // Final Remark
      { wch: 20 },  // Remark Details
      { wch: 22 },  // System Net (do not edit)
    ]

    // Freeze first row + first 4 columns (Sr, Code, Name, Designation)
    ws['!freeze'] = { xSplit: 4, ySplit: 1 }

    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, safeSheetName)

    const monthName = new Date(run.year, run.month - 1, 1).toLocaleString('en-IN', { month: 'long' })
    const filename = `Payroll_${monthName}_${run.year}.xlsx`
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })

    return new Response(buf, {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    })
  } catch (error) {
    console.error('Payroll export error:', error)
    return NextResponse.json({ success: false, error: 'Export failed' }, { status: 500 })
  }
}
