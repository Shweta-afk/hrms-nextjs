import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { Prisma } from '@prisma/client'
import { codeToStatus, statusToCode } from '@/lib/attendance-codes'
import { resolveFilePay } from '@/lib/payroll/adjusted-incentive'
import { computePeriodLop, effectiveJoinDate } from '@/lib/payroll/lop'
import { isWorkingDay, type OffDayRule } from '@/lib/payroll/shift-schedule'
import {
  LATE_LINE, LOP_LINE, applyWaivers, checkWaivers, parseWaivers, readWaiverCell,
  sameWaivers, waiverRequestOf, withoutWaivers, type WaiverRequest,
} from '@/lib/payroll/waivers'
// XLSX loaded lazily inside handler — keeps cold-start lean

export async function POST(
  req: NextRequest,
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
    if (!run) return NextResponse.json({ success: false, error: 'Payroll run not found' }, { status: 404 })
    if (run.status === 'approved') {
      return NextResponse.json({ success: false, error: 'Cannot modify an approved payroll run' }, { status: 400 })
    }

    const formData = await req.formData()
    const file = formData.get('file') as File
    if (!file) return NextResponse.json({ success: false, error: 'No file uploaded' }, { status: 400 })

    const buffer = Buffer.from(await file.arrayBuffer())
    const wb = XLSX.read(buffer, { type: 'buffer', raw: true })
    const ws = wb.Sheets[wb.SheetNames[0]]
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' }) as any[][]

    if (rows.length < 2) return NextResponse.json({ success: false, error: 'File is empty' }, { status: 400 })

    // Find the header row. Most files have headers in row 1, but a common
    // failure mode is HR opening the export in Excel, accidentally inserting
    // a title or blank row, and re-saving — pushing the real headers to row
    // 2 or 3. The importer was rejecting these as "missing Code column"
    // because it only looked at row 1. We now scan the first 5 rows and
    // pick whichever one actually has a `Code`/`Emp Code` cell — that's
    // unambiguous enough to identify the header row even when something
    // else is above it.
    const looksLikeHeaderRow = (row: any[]): boolean => {
      if (!row || row.length < 2) return false
      // Use the same normalization the column detection below uses, just
      // limited here to the employee-code check.
      const cleaned = row
        .map(c => String(c ?? '')
          .replace(/ /g, ' ')   // strip non-breaking spaces Excel sometimes inserts
          .toLowerCase()
          .replace(/[(₹$₨inr).,]/g, '')
          .replace(/[_-]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
        )
      return cleaned.some(c => c === 'code' || c === 'emp code' || c === 'employee code')
    }

    let headerRowIdx = -1
    for (let i = 0; i < Math.min(5, rows.length); i++) {
      if (looksLikeHeaderRow(rows[i])) { headerRowIdx = i; break }
    }
    if (headerRowIdx === -1) {
      return NextResponse.json(
        {
          success: false,
          error: 'File must have an employee-ID column ("Code" or "Emp Code") in the first 5 rows. Use the "Export for Review" button to get a valid template.',
        },
        { status: 400 }
      )
    }
    // Also remember the data rows start AFTER the detected header row, not
    // at row 1 — otherwise the loop below would mis-treat the rows between
    // a title and the headers as data.
    const headers = (rows[headerRowIdx] as string[])
      .map(h => String(h).replace(/ /g, ' ').trim())
    const dataStartIdx = headerRowIdx + 1

    // Header detection — accept BOTH templates HR may use:
    //
    //   1) The simple adjustment template (basic, HRA, PF, etc. as columns)
    //      uses "Emp Code", "Net Salary", "Gross Salary", "Total Deductions",
    //      "LOP Days".
    //
    //   2) The "Export for Review" template (attendance-based payroll report)
    //      uses just "Code" for the employee, and has TWO net-like columns:
    //      "Net Salary" (formula from attendance — doesn't reflect HR's
    //      adjustments) and "To be Credited" (formula AFTER HR's deductions/
    //      advances — the amount they actually want to pay). We prefer "To
    //      be Credited" when present.
    //
    //   3) The attendance-report template uses "Emp Code", "Net Salary (₹)",
    //      etc. with currency suffixes.
    //
    // Regexes use `.test()` against trimmed/lowercased header strings, with
    // generous whitespace tolerance, currency-symbol stripping, and partial
    // matching. Without this, the importer matched no rows on some
    // templates and every row got marked "unchanged" — nothing updated.
    const norm = (s: string) =>
      s.toLowerCase()
        .replace(/[()₹$₨.,]/g, '')       // strip currency symbols / parens / dots
        .replace(/[_-]/g, ' ')           // treat _ and - as space
        .replace(/\s+/g, ' ')            // collapse whitespace
        .trim()
    const findHeader = (predicate: (h: string) => boolean) =>
      headers.findIndex(h => predicate(norm(h)))

    const empCodeIdx  = findHeader(h => h === 'code' || h === 'emp code' || h === 'employee code')
    const toCredIdx   = findHeader(h => /to\s*be\s*credited/.test(h))
    const netSalRaw   = findHeader(h => /^net\s*(salary|pay)$/.test(h) || /^net\s*(salary|pay)\s/.test(h))
    const netSalIdx   = toCredIdx !== -1 ? toCredIdx : netSalRaw
    // Only "Gross Salary" is the earnings boundary — NOT "Total Salary" (which
    // is an attendance-derived intermediate column in the Export-for-Review
    // template). Matching "Total Salary" caused every column between it and
    // "Total Deduction" (Net Salary, To be Credited, etc.) to be treated as
    // deduction line items, storing column headers as deduction keys in the DB.
    const grossIdx    = findHeader(h => /^gross\s*salary/.test(h))
    const lopIdx      = findHeader(h => /^lop\s*days?$/.test(h) || /^loss\s*of\s*pay/.test(h))
    const totalDedIdx = findHeader(h => /^total\s*deductions?$/.test(h) || /^total\s*deductions?\s/.test(h))
    // Export-for-Review uses "Remark Details"; simple template uses "Adjustment Note".
    const adjNoteIdx  = findHeader(h => h === 'adjustment note' || h === 'remark details' || h === 'remarks')
    // Named adjustment columns in the Export-for-Review template
    const dedIfAnyIdx   = findHeader(h => /deductions?\s*if\s*any/.test(h))
    const salAdvIdx     = findHeader(h => /salary\s*advance/.test(h))
    const prevSalIdx    = findHeader(h => /previous\s*salary/.test(h))
    const actualSalIdx  = findHeader(h => /^actual\s*salary/.test(h))
    // Net the system had at export time — tells us whether HR typed a new amount
    const sysNetIdx     = findHeader(h => /^system\s*net/.test(h))
    // Waiver columns. Older files without them keep the waivers already saved.
    const lateWaivedIdx   = findHeader(h => /^late\s*penalty\s*waived/.test(h))
    const lopWaivedIdx    = findHeader(h => /^lop\s*waived/.test(h))
    const waiverReasonIdx = findHeader(h => /^waiver\s*reason/.test(h))
    const hasWaiverCols   = lateWaivedIdx !== -1 || lopWaivedIdx !== -1

    if (empCodeIdx === -1 || netSalIdx === -1) {
      return NextResponse.json(
        {
          success: false,
          error: 'File must have an employee-ID column ("Code" or "Emp Code") and a target-net column ("To be Credited" or "Net Salary"). Use the "Export for Review" button to get a valid template.',
        },
        { status: 400 }
      )
    }

    // Dynamic earning column names: between LOP Days and Gross Salary
    const earnHeaders = (lopIdx !== -1 && grossIdx > lopIdx)
      ? headers.slice(lopIdx + 1, grossIdx)
      : []
    // Dynamic deduction column names: between Gross Salary and Total Deductions
    const dedHeaders = (grossIdx !== -1 && totalDedIdx > grossIdx)
      ? headers.slice(grossIdx + 1, totalDedIdx)
      : []

    const payslips = await prisma.payslip.findMany({
      where: { org_id: session.user.org_id, payroll_run_id: id },
      include: {
        employee: {
          select: {
            id: true, emp_code: true, first_name: true, last_name: true,
            ctc_annual: true, date_of_joining: true,
            shift_group: { select: { weekly_offs: true, off_day_rules: true } },
          },
        },
      },
    })

    // ── Daily attendance codes in the file (HR's adjusted sheet is final) ──
    // Columns like "01-Tue" (Export for Review) or "01 Dec" (attendance
    // report). Each is paired with a date of the run's period by day number,
    // in order, so periods that cross a month (21 Apr–20 May) work too.
    const periodStart = run.period_from
      ? new Date(run.period_from)
      : new Date(Date.UTC(run.year, run.month - 1, 1))
    const periodEnd = run.period_to
      ? new Date(run.period_to)
      : new Date(Date.UTC(run.year, run.month, 0))
    const periodDates: Date[] = []
    for (
      let d = new Date(Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth(), periodStart.getUTCDate()));
      d <= periodEnd;
      d = new Date(d.getTime() + 86_400_000)
    ) periodDates.push(d)
    const calendarDays = periodDates.length

    const dayCols: Array<{ col: number; date: Date; iso: string }> = []
    {
      let cursor = 0
      headers.forEach((h, col) => {
        const m = String(h).trim().match(/^(\d{1,2})[-\s][A-Za-z]{3}$/)
        if (!m) return
        const dayNum = parseInt(m[1], 10)
        while (cursor < periodDates.length && periodDates[cursor].getUTCDate() !== dayNum) cursor++
        if (cursor >= periodDates.length) return
        const date = periodDates[cursor++]
        dayCols.push({ col, date, iso: date.toISOString().slice(0, 10) })
      })
    }

    // Only needed when the file carries daily codes
    let holidays: { date: Date; type: string }[] = []
    let orgWeeklyOffs: number[] = [0, 6]
    const holidayDates = new Set<string>()
    const workingDayOverrides = new Set<string>()
    const attByEmp = new Map<string, Map<string, { date: Date; status: string }>>()
    if (dayCols.length > 0) {
      const org = await prisma.organisation.findUnique({
        where: { id: session.user.org_id },
        select: { settings: true },
      })
      const settings = (org?.settings ?? {}) as Record<string, unknown>
      const workWeekDays = (settings.work_week_days as number) ?? 5
      orgWeeklyOffs = Array.isArray(settings.weekly_offs)
        ? (settings.weekly_offs as number[])
        : workWeekDays >= 6 ? [0] : [0, 6]
      holidays = await prisma.holiday.findMany({
        where: { org_id: session.user.org_id, date: { gte: periodStart, lte: periodEnd } },
        select: { date: true, type: true },
      })
      for (const h of holidays) {
        const ds = new Date(h.date).toISOString().slice(0, 10)
        if (h.type === 'working_day') workingDayOverrides.add(ds)
        else holidayDates.add(ds)
      }
      const att = await prisma.attendanceRecord.findMany({
        where: {
          org_id: session.user.org_id,
          employee_id: { in: payslips.map(p => p.employee.id) },
          date: { gte: periodStart, lte: periodEnd },
        },
        select: { employee_id: true, date: true, status: true },
      })
      for (const a of att) {
        const m = attByEmp.get(a.employee_id) ?? new Map()
        m.set(new Date(a.date).toISOString().slice(0, 10), { date: a.date, status: a.status })
        attByEmp.set(a.employee_id, m)
      }
    }
    let attendanceDaysUpdated = 0
    // Normalize emp_code for lookup: lowercase, strip whitespace and leading
    // zeros. Excel sometimes converts "0001" to integer 1, and HR may copy
    // codes with different casing. Without this normalization a perfectly
    // valid spreadsheet row silently falls through as not_found.
    const normCode = (s: unknown) =>
      String(s ?? '').trim().toLowerCase().replace(/^0+/, '')
    const payslipMap = new Map(payslips.map(p => [normCode(p.employee.emp_code), p]))

    let adjusted = 0
    let unchanged = 0
    let notFound = 0
    const diffs: Array<{ emp_code: string; name: string; original_net: number; adjusted_net: number; days_changed?: number }> = []
    // Per-row reason, so HR can see WHY a row didn't update when the totals
    // surprise them. Capped to avoid blowing up the response on huge files.
    const skipped: Array<{ row: number; emp_code: string; reason: string }> = []
    const noteSkip = (row: number, emp_code: string, reason: string) => {
      if (skipped.length < 100) skipped.push({ row, emp_code, reason })
    }

    for (let i = dataStartIdx; i < rows.length; i++) {
      const row = rows[i] as any[]
      const rawCode = String(row[empCodeIdx] ?? '').trim()
      if (!rawCode) continue   // blank row — silent skip is OK

      const payslip = payslipMap.get(normCode(rawCode))
      if (!payslip) {
        notFound++
        noteSkip(i + 1, rawCode, 'no payslip in this run for this employee code')
        continue
      }

      // Refuse to silently overwrite a payslip that's already been HR-approved.
      // Without this guard, HR could approve Alice's payslip and later upload
      // an adjustments file that mutates Alice's row — the audit trail
      // (hr_approved_at) would still claim "approved at T0" while the numbers
      // had quietly drifted. Force HR to unapprove first if they really want
      // to re-adjust.
      if (payslip.hr_approved_at) {
        unchanged++ // count it under unchanged so it shows up in the modal totals
        noteSkip(i + 1, rawCode, 'payslip already HR-approved — unapprove it from the employee\'s payslip page before re-adjusting')
        continue
      }

      // ── 1. Apply HR's daily codes to attendance (they override the system) ──
      const emp = payslip.employee
      const offRules = (emp.shift_group?.off_day_rules as OffDayRule[] | null | undefined) ?? null
      const offs = (emp.shift_group?.weekly_offs as number[] | undefined) ?? orgWeeklyOffs
      const joinIso = effectiveJoinDate(emp.date_of_joining, [...(attByEmp.get(emp.id)?.values() ?? [])])?.toISOString().slice(0, 10) ?? ''
      const empAtt = attByEmp.get(emp.id) ?? new Map<string, { date: Date; status: string }>()
      const codeChanges: Array<{ date: Date; iso: string; status: string }> = []
      const badCodes: string[] = []
      for (const dc of dayCols) {
        const raw = String(row[dc.col] ?? '').trim()
        if (!raw) continue                      // blank = leave as the system has it
        if (joinIso && dc.iso < joinIso) continue // before joining — ignored
        const status = codeToStatus(raw)
        if (!status) { badCodes.push(raw); continue }
        const rec = empAtt.get(dc.iso)
        const current = rec
          ? codeToStatus(statusToCode(rec.status))   // late/early-departure all read as P
          : isWorkingDay(dc.date, offRules, offs, holidayDates, workingDayOverrides)
            ? 'absent'
            : holidayDates.has(dc.iso) ? 'holiday' : 'weekly_off'
        if (status !== current) codeChanges.push({ date: dc.date, iso: dc.iso, status })
      }
      if (badCodes.length > 0) {
        noteSkip(i + 1, rawCode, `unrecognised day codes ignored: ${[...new Set(badCodes)].join(', ')} (use P, HD, L, A, WO or Holiday)`)
      }

      // Per-day rate, same as payroll: monthly CTC ÷ calendar days in the period
      const ctcMonthly = (emp.ctc_annual ? Number(emp.ctc_annual) : 300_000) / 12   // same default as payroll run
      const rate = calendarDays > 0 ? ctcMonthly / calendarDays : 0

      // LOP before/after HR's codes, using the same rules as payroll
      let lopDelta = 0
      let mergedAtt: Map<string, { date: Date; status: string }> | null = null
      let newDayCounts: { present_days: number; full_days: number; half_days: number; lop_days: number } | null = null
      if (codeChanges.length > 0) {
        const lopFor = (att: { date: Date; status: string }[]) => computePeriodLop({
          periodStart, periodEnd, dateOfJoining: emp.date_of_joining,
          attendance: att, offDayRules: offRules, weeklyOffs: offs, holidays,
        })
        const before = lopFor([...empAtt.values()])
        const merged = new Map(empAtt)
        for (const c of codeChanges) merged.set(c.iso, { date: c.date, status: c.status })
        const after = lopFor([...merged.values()])
        mergedAtt = merged
        lopDelta = Math.round(rate * after.lopDays) - Math.round(rate * before.lopDays)
        newDayCounts = {
          present_days: after.effectivePresentDays,
          full_days: after.fullDays,
          half_days: after.halfDays,
          lop_days: after.lopDays,
        }
      }

      // ── Waivers HR typed in the file — checked before anything is saved ──
      const savedWaivers = parseWaivers(payslip.waivers)
      let waiverReq: WaiverRequest | null = null
      if (hasWaiverCols) {
        waiverReq = {
          latePenalty: lateWaivedIdx !== -1 ? readWaiverCell(row[lateWaivedIdx]) : 0,
          lopDays:     lopWaivedIdx  !== -1 ? readWaiverCell(row[lopWaivedIdx])  : 0,
          reason:      waiverReasonIdx !== -1 ? String(row[waiverReasonIdx] ?? '').trim() : null,
        }
        const curDed = payslip.deductions as Record<string, number>
        // What the system charged, before any HR change
        const sysDed = (payslip.is_manually_adjusted ? payslip.original_deductions : curDed) as Record<string, number> | null
        const problem = checkWaivers(waiverReq, {
          latePenaltyCharged: Math.max(
            Number(sysDed?.[LATE_LINE] ?? 0),
            Number(withoutWaivers(curDed, savedWaivers)[LATE_LINE] ?? 0),
          ),
          lopDays: newDayCounts
            ? newDayCounts.lop_days
            : payslip.lop_days != null ? Number(payslip.lop_days) : null,
        })
        if (problem) {
          unchanged++
          noteSkip(i + 1, rawCode, `nothing changed for this employee: ${problem}`)
          continue
        }
      }
      // Waivers this payslip should carry: the file's, else the ones already saved
      const effWaivers = waiverReq ?? (savedWaivers ? waiverRequestOf(savedWaivers) : null)
      const waiversChanged = waiverReq !== null && !sameWaivers(waiverReq, savedWaivers)

      if (mergedAtt) {
        const merged = mergedAtt
        await prisma.$transaction(codeChanges.map(c => {
          const keepsLate = c.status === 'present'
          return prisma.attendanceRecord.upsert({
            where: { org_id_employee_id_date: { org_id: session.user.org_id, employee_id: emp.id, date: c.date } },
            update: { status: c.status, source: 'hr_payroll_adjustment', ...(keepsLate ? {} : { is_late: false, late_by_minutes: 0 }) },
            create: { org_id: session.user.org_id, employee_id: emp.id, date: c.date, status: c.status, source: 'hr_payroll_adjustment' },
          })
        }))
        attByEmp.set(emp.id, merged)
        attendanceDaysUpdated += codeChanges.length
      }

      // Read named columns from the Export-for-Review template
      const actualSalary = actualSalIdx !== -1 ? Math.round(Number(row[actualSalIdx]) || 0) : 0
      const netSalary    = netSalRaw    !== -1 ? Math.round(Number(row[netSalRaw])    || 0) : 0
      const toCredited   = toCredIdx    !== -1 ? Math.round(Number(row[toCredIdx])    || 0) : 0
      const dedIfAny     = dedIfAnyIdx  !== -1 ? Math.round(Number(row[dedIfAnyIdx])  || 0) : 0
      const salAdv       = salAdvIdx    !== -1 ? Math.round(Number(row[salAdvIdx])    || 0) : 0
      const prevSal      = prevSalIdx   !== -1 ? Math.round(Number(row[prevSalIdx])   || 0) : 0

      // Final net to pay = To be Credited if present, else Net Salary
      const fileNet = Math.round(toCredited || netSalary || Number(row[netSalIdx]) || 0)
      // HR's file excludes incentives, so they are paid on top of its amount
      const filePay = resolveFilePay({
        earnings: payslip.earnings as Record<string, number>,
        originalEarnings: payslip.original_earnings as Record<string, number> | null,
        actualSalary,
        fileNet,
      })
      const newNetSalary = filePay.targetNet
      const oldNetSalary = Math.round(Number(payslip.net_salary))

      const sum = (obj: Record<string, number>) =>
        Math.round(Object.values(obj).reduce((a, b) => a + b, 0))

      // Build earnings: Basic/HRA/Special Allowance and incentives stay exactly
      // as they are on the payslip. If the file's salary (like for like, without
      // incentive) differs from the system's, the gap is its own named line.
      const newEarnings: Record<string, number> = { ...filePay.baseEarnings }
      const grossDiff = filePay.salaryDiff
      if (grossDiff > 0) newEarnings['Salary Adjustment'] = grossDiff

      // Previous Salary addition
      if (prevSal > 0) newEarnings['Previous Salary'] = prevSal

      // Build deductions from what the file explicitly specifies:
      //   Loss of Pay  = Actual Salary − Net Salary (attendance-driven LOP)
      //   Deduction    = "Deductions if any" column (one-off HR deduction)
      //   Salary Advance = self-explanatory
      const newDeductions: Record<string, number> = {}
      // Mirror of the raise above: a lower salary in the file is its own line
      if (grossDiff < 0) newDeductions['Salary Adjustment'] = -grossDiff
      const lop = actualSalary > 0 && netSalary > 0 ? Math.max(0, actualSalary - netSalary) : 0
      if (lop > 0)      newDeductions['Loss of Pay']    = lop
      if (dedIfAny > 0) newDeductions['Deduction']      = dedIfAny
      if (salAdv > 0)   newDeductions['Salary Advance'] = salAdv

      // Also carry over statutory deductions (PF, ESI, PT, TDS) from the
      // payslip if they exist — those are calculated by payroll, not HR.
      const STATUTORY = ['PF (Employee)', 'ESI (Employee)', 'Professional Tax', 'TDS']
      for (const k of STATUTORY) {
        const v = (payslip.deductions as Record<string, number>)[k]
        if (v && v > 0) newDeductions[k] = v
      }

      // Also read dynamic deduction columns from the simple template
      for (let j = 0; j < dedHeaders.length; j++) {
        const val = Math.round(Number(row[grossIdx + 1 + j]) || 0)
        if (dedHeaders[j]) newDeductions[dedHeaders[j]] = val
      }

      // Waivers. The file's Net Salary is before waivers (see the export), so
      // the LOP built from it still holds them and they come off here once.
      let appliedC: ReturnType<typeof applyWaivers> | null = null
      if (effWaivers) {
        appliedC = applyWaivers(newDeductions, effWaivers, rate)
        for (const k of Object.keys(newDeductions)) delete newDeductions[k]
        Object.assign(newDeductions, appliedC.deductions)
      }

      // Bridge the gap between HR's "To be Credited" net and what the
      // computed earnings - deductions produce. This is always non-zero when
      // HR gives a concession by writing a higher net in the spreadsheet
      // without also zeroing the LOP column (the most common workflow).
      // We make the gap explicit so gross - deductions always equals net_salary:
      //   remainder > 0 → HR is paying more than attendance warrants → "HR Concession" earning
      //   remainder < 0 → HR is paying less (extra deduction)         → "HR Deduction" deduction
      // This keeps the payslip math consistent and shows the concession as a
      // named line item in the earnings breakdown.
      const newGross    = sum(newEarnings)
      const newTotalDed = sum(newDeductions)
      const remainder   = newNetSalary - (newGross - newTotalDed)
      if (remainder > 0)      newEarnings['HR Concession']  = remainder
      else if (remainder < 0) newDeductions['HR Deduction'] = -remainder

      const finalGross    = sum(newEarnings)
      const finalTotalDed = sum(newDeductions)
      const adjNote = adjNoteIdx !== -1 ? String(row[adjNoteIdx] ?? '').trim() : ''

      // Did HR type a new amount? Compare against what the file was exported
      // with (so re-uploading the same file after its codes were applied
      // doesn't undo them). Older files without that column fall back to the
      // current payslip net.
      const sysNetCell = sysNetIdx !== -1 ? row[sysNetIdx] : ''
      const amountEdited = sysNetCell !== '' && sysNetCell != null
        ? fileNet !== Math.round(Number(sysNetCell) || 0)
        : newNetSalary !== oldNetSalary

      // ── 2. Amount not edited, but HR changed day codes → re-price LOP ──
      // (If HR also typed a new amount, that amount is final and wins below.)
      if (!amountEdited && (codeChanges.length > 0 || waiversChanged)) {
        if (lopDelta === 0 && !waiversChanged) {
          // e.g. A → L: attendance corrected, pay is the same
          unchanged++
          noteSkip(i + 1, rawCode, `${codeChanges.length} day code${codeChanges.length === 1 ? '' : 's'} updated in attendance; pay unchanged`)
          continue
        }
        // Put earlier waivers back, re-price LOP, then take the waivers off again
        const restored = withoutWaivers(payslip.deductions as Record<string, number>, savedWaivers)
        const lopLine = Math.max(0, (restored[LOP_LINE] || 0) + lopDelta)
        if (lopLine > 0) restored[LOP_LINE] = lopLine
        else delete restored[LOP_LINE]
        const applied = effWaivers ? applyWaivers(restored, effWaivers, rate) : null
        const curDeductions = applied ? applied.deductions : restored
        const curGross   = sum(payslip.earnings as Record<string, number>)
        const curTotDed  = sum(curDeductions)
        const codesNet   = Math.max(0, curGross - curTotDed)

        diffs.push({
          emp_code: emp.emp_code,
          name: `${emp.first_name} ${emp.last_name}`,
          original_net: oldNetSalary,
          adjusted_net: codesNet,
          ...(codeChanges.length > 0 ? { days_changed: codeChanges.length } : {}),
        })
        await prisma.payslip.update({
          where: { id: payslip.id },
          data: {
            deductions:       curDeductions,
            total_deductions: curTotDed,
            net_salary:       codesNet,
            ...(newDayCounts ?? {}),
            ...(applied ? { waivers: applied.waivers as unknown as Prisma.InputJsonValue } : {}),
            is_manually_adjusted: true,
            original_earnings:    (payslip.is_manually_adjusted ? payslip.original_earnings   : payslip.earnings)   ?? Prisma.DbNull,
            original_deductions:  (payslip.is_manually_adjusted ? payslip.original_deductions : payslip.deductions) ?? Prisma.DbNull,
            original_net_salary:  payslip.is_manually_adjusted ? payslip.original_net_salary : payslip.net_salary,
            adjustment_note:      adjNote || (codeChanges.length > 0
              ? `Attendance adjusted by HR (${codeChanges.length} day${codeChanges.length === 1 ? '' : 's'})`
              : payslip.adjustment_note ?? 'Waiver recorded by HR'),
          },
        })
        adjusted++
        continue
      }

      if (!amountEdited || (newNetSalary === oldNetSalary && !waiversChanged)) {
        unchanged++
        noteSkip(i + 1, rawCode, `net unchanged (₹${oldNetSalary}). If you edited the file, make sure the "To be Credited" or "Net Salary" column reflects the new amount — open in Excel to let the formula re-evaluate, or type the new value directly.`)
        continue
      }

      // Preserve the original values on first adjustment
      const origEarnings   = payslip.is_manually_adjusted ? payslip.original_earnings   : payslip.earnings
      const origDeductions = payslip.is_manually_adjusted ? payslip.original_deductions : payslip.deductions
      const origNet        = payslip.is_manually_adjusted ? payslip.original_net_salary : payslip.net_salary

      diffs.push({
        // Use the DB's canonical emp_code for display, not the spreadsheet's
        // raw value — Excel may have stripped leading zeros or changed case.
        emp_code: payslip.employee.emp_code,
        name: `${payslip.employee.first_name} ${payslip.employee.last_name}`,
        original_net: oldNetSalary,
        adjusted_net: newNetSalary,
        ...(codeChanges.length > 0 ? { days_changed: codeChanges.length } : {}),
      })

      await prisma.payslip.update({
        where: { id: payslip.id },
        data: {
          earnings:          newEarnings,
          deductions:        newDeductions,
          gross_salary:      finalGross,
          total_deductions:  finalTotalDed,
          net_salary:        newNetSalary,
          is_manually_adjusted: true,
          original_earnings:    origEarnings   ?? Prisma.DbNull,
          original_deductions:  origDeductions ?? Prisma.DbNull,
          original_net_salary:  origNet,
          ...(newDayCounts ?? {}),
          ...(appliedC ? { waivers: appliedC.waivers as unknown as Prisma.InputJsonValue } : {}),
          adjustment_note:      adjNote || null,
        },
      })
      adjusted++
    }

    // Recalculate PayrollRun totals from actual payslip values so the
    // "Net Payout" header reflects all adjustments (concessions, advances, etc.)
    if (adjusted > 0) {
      const totals = await prisma.payslip.aggregate({
        where: { org_id: session.user.org_id, payroll_run_id: id },
        _sum: { gross_salary: true, total_deductions: true, net_salary: true },
      })
      await prisma.payrollRun.update({
        where: { id },
        data: {
          total_gross:       Number(totals._sum.gross_salary      ?? 0),
          total_deductions:  Number(totals._sum.total_deductions  ?? 0),
          total_net:         Number(totals._sum.net_salary        ?? 0),
        },
      })
    }

    return NextResponse.json({
      success: true,
      data: { adjusted, unchanged, not_found: notFound, diffs, skipped, attendance_days_updated: attendanceDaysUpdated },
    })
  } catch (error) {
    console.error('Import adjustments error:', error)
    return NextResponse.json({ success: false, error: 'Import failed' }, { status: 500 })
  }
}
