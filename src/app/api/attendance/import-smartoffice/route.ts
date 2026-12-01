import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import * as XLSX from 'xlsx' // server-side only — helper fns use XLSX.WorkSheet types
import { codeToStatus } from '@/lib/attendance-codes'

// Collects status codes the sheet used that we don't recognise, so HR is told
// instead of those days silently disappearing (and turning into LOP).
function unknownCodeCollector() {
  const counts = new Map<string, number>()
  return {
    note(code: string) { counts.set(code, (counts.get(code) ?? 0) + 1) },
    messages(): string[] {
      if (counts.size === 0) return []
      const list = [...counts].map(([c, n]) => `"${c}" (${n})`).join(', ')
      return [`Unrecognised status codes skipped: ${list}. Use P, HD, L, A, WO or Holiday.`]
    },
  }
}

const MONTH_MAP: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
}

function parseDate(d: number, m: number, y: number): Date {
  return new Date(Date.UTC(y, m, d))
}

function findPeriod(rows: any[][]): { startDate: Date } | null {
  for (let i = 0; i < Math.min(8, rows.length); i++) {
    const rowStr = (rows[i] ?? []).join(' ')
    const m = rowStr.match(/(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+[Tt]o/)
    if (m) {
      const mon = MONTH_MAP[m[2].slice(0, 3)]
      if (mon !== undefined) {
        return { startDate: parseDate(parseInt(m[1]), mon, parseInt(m[3])) }
      }
    }
  }
  return null
}

// Build column→Date map from a row of "DD-DDD" labels and a known start date
function buildColDateMap(headerRow: any[], startDate: Date): Map<number, Date> {
  const map = new Map<number, Date>()
  let prevDay = 0
  let year = startDate.getFullYear()
  let month = startDate.getMonth()

  for (let col = 0; col < headerRow.length; col++) {
    const cell = String(headerRow[col] ?? '').trim()
    const m = cell.match(/^(\d{1,2})-[A-Za-z]{2,3}$/)
    if (!m) continue
    const day = parseInt(m[1])
    if (prevDay > 0 && day < prevDay) {
      month++
      if (month > 11) { month = 0; year++ }
    }
    map.set(col, new Date(Date.UTC(year, month, day)))
    prevDay = day
  }
  return map
}

function parseHHMM(str: string | null | undefined): number {
  const s = String(str ?? '').trim()
  if (!s || s === '00:00' || s === '00:00:00') return 0
  const parts = s.split(':').map(Number)
  if (parts.length < 2 || isNaN(parts[0])) return 0
  return parts[0] + parts[1] / 60
}

function buildDateTime(date: Date, timeStr: string | null | undefined): Date | null {
  const s = String(timeStr ?? '').trim()
  if (!s || s === '00:00:00' || s === '00:00') return null
  const parts = s.split(':').map(Number)
  if (parts.length < 2 || isNaN(parts[0]) || isNaN(parts[1])) return null
  // SmartOffice times are in IST — convert to UTC by subtracting 5h30m (330 min)
  const istMs = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), parts[0], parts[1], parts[2] ?? 0)
  return new Date(istMs - 330 * 60 * 1000)
}

interface UpsertData {
  employeeId: string   // '' means needs auto-create
  empCode: string
  empName: string      // best-effort name for auto-create
  date: Date
  status: string
  first_in: Date | null
  last_out: Date | null
  total_hours: number | null
  overtime_hours: number | null
  is_late: boolean
  late_by_minutes: number
  source: string
}

// ─── Monthly Basic ────────────────────────────────────────────────────────────
// Sheet: Monthly_BasicReportForEmployee
// Rows 0-5: headers | Row 6+: emp rows
// Col 1: emp_code | Col 2: name | Col 3+: daily P/A
async function parseMonthlyBasic(
  ws: XLSX.WorkSheet,
  empMap: Map<string, string>,
): Promise<{ records: UpsertData[]; errors: string[] }> {
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' }) as any[][]
  const errors: string[] = []
  const records: UpsertData[] = []
  const unknown = unknownCodeCollector()

  const period = findPeriod(rows)
  if (!period) return { records: [], errors: ['Period not found in Monthly Basic report'] }

  let colDateMap = new Map<number, Date>()
  let dataStart = 6

  for (let i = 0; i < 10; i++) {
    const row = rows[i] ?? []
    const hasDayLabels = row.some(c => /^\d{1,2}-[A-Za-z]{2,3}$/.test(String(c ?? '')))
    if (hasDayLabels) {
      colDateMap = buildColDateMap(row, period.startDate)
      dataStart = i + 2
      break
    }
  }

  if (colDateMap.size === 0) return { records: [], errors: ['Could not parse date columns'] }

  for (let i = dataStart; i < rows.length; i++) {
    const row = rows[i] ?? []
    const empCode = String(row[1] ?? '').trim()
    if (!empCode || /^(S\.?No|EmployeeCode|Total|Sl\.?No)/i.test(empCode)) continue

    const empName = String(row[2] ?? '').trim() || empCode
    const employeeId = empMap.get(empCode.toUpperCase()) ?? ''

    for (const [col, date] of colDateMap) {
      const val = String(row[col] ?? '').trim()
      if (!val) continue
      const status = codeToStatus(val)
      if (!status) { unknown.note(val); continue }

      records.push({
        employeeId,
        empCode,
        empName,
        date,
        status,
        first_in: null,
        last_out: null,
        total_hours: null,
        overtime_hours: null,
        is_late: false,
        late_by_minutes: 0,
        source: 'smartoffice_monthly_basic',
      })
    }
  }

  errors.push(...unknown.messages())
  return { records, errors }
}

// ─── Monthly Details ──────────────────────────────────────────────────────────
// Block format: 12 rows per employee
// Block row offsets (0-indexed from block start):
//   0: EmployeeCode: XX, EmployeeName: YY
//   1: date labels
//   2: summary
//   3: Shift
//   4: In Time
//   5: Out Time
//   6: Late By
//   7: Early By
//   8: Total OT
//   9: T Duration
//  10: Status (P/A)
//  11: blank
async function parseMonthlyDetails(
  ws: XLSX.WorkSheet,
  empMap: Map<string, string>,
): Promise<{ records: UpsertData[]; errors: string[] }> {
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' }) as any[][]
  const errors: string[] = []
  const records: UpsertData[] = []
  const unknown = unknownCodeCollector()

  const period = findPeriod(rows)
  if (!period) return { records: [], errors: ['Period not found in Monthly Details report'] }

  for (let i = 0; i < rows.length; i++) {
    const rowStr = (rows[i] ?? []).join(' ')
    if (!rowStr.includes('EmployeeCode:')) continue

    const empRow = rows[i] ?? []
    let empCode = ''
    let empName = ''
    for (const cell of empRow) {
      const mCode = String(cell ?? '').match(/EmployeeCode:\s*(\S+)/)
      if (mCode) empCode = mCode[1].trim()
      const mName = String(cell ?? '').match(/EmployeeName:\s*(.+)/)
      if (mName) empName = mName[1].trim()
    }
    if (!empCode) continue

    const employeeId = empMap.get(empCode.toUpperCase()) ?? ''

    const dateHeaderRow = rows[i + 1] ?? []
    const colDateMap = buildColDateMap(dateHeaderRow, period.startDate)

    const inRow    = rows[i + 4] ?? []
    const outRow   = rows[i + 5] ?? []
    const lateRow  = rows[i + 6] ?? []
    const otRow    = rows[i + 8] ?? []
    const statRow  = rows[i + 10] ?? []

    for (const [col, date] of colDateMap) {
      const rawStatus = String(statRow[col] ?? '').trim()
      if (!rawStatus) continue
      const statusStr = codeToStatus(rawStatus)
      if (!statusStr) { unknown.note(rawStatus); continue }

      const firstIn = buildDateTime(date, String(inRow[col] ?? ''))
      const lastOut = buildDateTime(date, String(outRow[col] ?? ''))
      const lateByMinutes = Math.round(parseHHMM(String(lateRow[col] ?? '')) * 60)
      const otHours = parseHHMM(String(otRow[col] ?? ''))
      const totalHours = firstIn && lastOut
        ? (lastOut.getTime() - firstIn.getTime()) / 3_600_000
        : null

      records.push({
        employeeId,
        empCode,
        empName: empName || empCode,
        date,
        status: statusStr,
        first_in: firstIn,
        last_out: lastOut,
        total_hours: totalHours,
        overtime_hours: otHours > 0 ? otHours : null,
        is_late: lateByMinutes > 0,
        late_by_minutes: lateByMinutes,
        source: 'smartoffice_monthly_details',
      })
    }

    i += 11  // advance past this block
  }

  errors.push(...unknown.messages())
  return { records, errors }
}

// ─── Daily Basic ──────────────────────────────────────────────────────────────
// Rows 0-11: metadata | Row 12: column headers | Row 13+: employee data
// Col 2: emp_code | Col 8: InTime | Col 9: OutTime | Col 14: OT | Col 17: Status
async function parseDailyBasic(
  ws: XLSX.WorkSheet,
  empMap: Map<string, string>,
  filename: string,
  shiftStartIST = '09:00',   // configurable shift start, default 9:00 AM IST
): Promise<{ records: UpsertData[]; errors: string[] }> {
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' }) as any[][]
  const errors: string[] = []
  const records: UpsertData[] = []
  const unknown = unknownCodeCollector()

  // Find report date from header rows
  let reportDate: Date | null = null
  for (let i = 0; i < 12; i++) {
    const rowStr = (rows[i] ?? []).join(' ')
    const m = rowStr.match(/(\d{1,2})-([A-Za-z]{3})-(\d{4})/)
    if (m) {
      const mon = MONTH_MAP[m[2].slice(0, 3)]
      if (mon !== undefined) {
        reportDate = parseDate(parseInt(m[1]), mon, parseInt(m[3]))
        break
      }
    }
  }

  // Fall back: parse from filename e.g. "20th May 2026" or "20 May 2026"
  if (!reportDate) {
    const m = filename.match(/(\d{1,2})\s*(?:th|st|nd|rd)?\s*([A-Za-z]+)\s*(\d{4})/i)
    if (m) {
      const mon = MONTH_MAP[m[2].slice(0, 3)]
      if (mon !== undefined) reportDate = parseDate(parseInt(m[1]), mon, parseInt(m[3]))
    }
  }

  if (!reportDate) return { records: [], errors: ['Could not determine report date'] }

  // Find data start row (row after column header row)
  let dataStart = 13
  for (let i = 10; i < 16; i++) {
    const row = rows[i] ?? []
    if (row.some(c => /employeecode/i.test(String(c ?? '')))) {
      dataStart = i + 1
      break
    }
  }

  for (let i = dataStart; i < rows.length; i++) {
    const row = rows[i] ?? []
    const empCode = String(row[2] ?? '').trim()
    if (!empCode || /employeecode/i.test(empCode)) continue

    // Col 3 is usually employee name in Daily Basic
    const empName = String(row[3] ?? '').trim() || empCode
    const employeeId = empMap.get(empCode.toUpperCase()) ?? ''

    const rawStatus = String(row[17] ?? '').trim()
    let status = codeToStatus(rawStatus)
    if (!status) {
      // Daily report: a row with no/unknown status is still a working day → absent
      if (rawStatus) unknown.note(rawStatus)
      status = 'absent'
    }

    const firstIn = buildDateTime(reportDate, String(row[8] ?? ''))
    const lastOut = buildDateTime(reportDate, String(row[9] ?? ''))
    const otHours = parseHHMM(String(row[14] ?? ''))
    const totalHours = firstIn && lastOut
      ? (lastOut.getTime() - firstIn.getTime()) / 3_600_000
      : null

    let isLate = false
    let lateByMinutes = 0
    if (firstIn) {
      // Convert org's IST shift start → UTC for comparison with stored UTC timestamps
      const [shH, shM] = shiftStartIST.split(':').map(Number)
      const shiftUTCMins = shH * 60 + shM - 330  // subtract 5h30m IST offset
      const shiftStart = new Date(firstIn)
      shiftStart.setUTCHours(Math.floor(shiftUTCMins / 60), shiftUTCMins % 60, 0, 0)
      if (firstIn > shiftStart) {
        isLate = true
        lateByMinutes = Math.floor((firstIn.getTime() - shiftStart.getTime()) / 60_000)
      }
    }

    records.push({
      employeeId,
      empCode,
      empName,
      date: reportDate,
      status,
      first_in: firstIn,
      last_out: lastOut,
      total_hours: totalHours,
      overtime_hours: otHours > 0 ? otHours : null,
      is_late: isLate,
      late_by_minutes: lateByMinutes,
      source: 'smartoffice_daily',
    })
  }

  errors.push(...unknown.messages())
  return { records, errors }
}

// ─── Main handler ─────────────────────────────────────────────────────────────
export async function POST(req: NextRequest) {
  try {
    const guard = await requireAdmin()
    if (guard instanceof NextResponse) return guard
    const session = guard

    const formData = await req.formData()
    const file = formData.get('file') as File
    if (!file) return NextResponse.json({ success: false, error: 'No file uploaded' }, { status: 400 })

    const buffer = Buffer.from(await file.arrayBuffer())
    const wb = XLSX.read(buffer, { type: 'buffer', raw: false })
    const sheetNames = wb.SheetNames
    const filename = file.name

    const employees = await prisma.employee.findMany({
      where: { org_id: session.user.org_id },
      select: { id: true, emp_code: true },
    })
    // Case-insensitive lookup: normalise all codes to uppercase so
    // "E001" in file == "e001" in DB, etc.
    const empMap = new Map(employees.map(e => [e.emp_code.toUpperCase(), e.id]))
    function lookupEmpId(code: string): string {
      return empMap.get(code.toUpperCase()) ?? ''
    }

    // ── Load org settings first (needed for shift start and half-day cutoff) ──
    const orgData = await prisma.organisation.findUnique({
      where: { id: session.user.org_id },
      select: { settings: true },
    })
    const orgSettings = (orgData?.settings ?? {}) as Record<string, unknown>
    const attendanceSettings = (orgSettings.attendance ?? {}) as Record<string, unknown>
    const shiftStartIST = (attendanceSettings.shift_start as string | undefined) ?? '09:00'
    const halfDayCutoffStr = (orgSettings.half_day_cutoff as string | undefined) ?? '14:00'

    let records: UpsertData[] = []
    let errors: string[] = []
    let format = ''
    const fn = filename.toLowerCase()

    // Detect format: filename first, then sheet names, then content sniff
    const isMonthlyBasicByName  = fn.includes('monthly') && (fn.includes('basic') || fn.includes('basicreport')) && !fn.includes('detail')
    const isMonthlyDetailByName = fn.includes('monthly') && fn.includes('detail')
    const isDailyByName         = fn.includes('daily')
    const isMonthlyBasicBySheet = sheetNames.some(n => /monthly.*basic/i.test(n) || n === 'Monthly_BasicReportForEmployee')
    const isMonthlyDetailBySheet = sheetNames.some(n => /monthly.*detail/i.test(n))
    const isDailyBySheet         = sheetNames.some(n => /daily/i.test(n))

    // Content sniff: peek at first sheet for EmployeeCode: (monthly details pattern)
    const firstSheetRows = XLSX.utils.sheet_to_json(
      wb.Sheets[sheetNames[0]], { header: 1, raw: false, defval: '' }
    ) as any[][]
    const sampleText = firstSheetRows.slice(0, 30).flat().join(' ')
    const isMonthlyDetailByContent = sampleText.includes('EmployeeCode:')
    const isMonthlyBasicByContent  = !isMonthlyDetailByContent &&
      firstSheetRows.some(r => r.some((c: any) => /^\d{1,2}-[A-Za-z]{3}$/.test(String(c ?? ''))))

    if (isMonthlyDetailByName || isMonthlyDetailBySheet || isMonthlyDetailByContent) {
      format = 'Monthly Details'
      ;({ records, errors } = await parseMonthlyDetails(wb.Sheets[sheetNames[0]], empMap))
    } else if (isMonthlyBasicByName || isMonthlyBasicBySheet || isMonthlyBasicByContent) {
      format = 'Monthly Basic'
      const sheet = wb.Sheets[sheetNames.find(n => /basic/i.test(n)) ?? sheetNames[0]]
      ;({ records, errors } = await parseMonthlyBasic(sheet, empMap))
    } else if (isDailyByName || isDailyBySheet) {
      format = 'Daily Basic'
      const sheet = wb.Sheets[sheetNames.find(n => /daily/i.test(n)) ?? sheetNames[0]]
      ;({ records, errors } = await parseDailyBasic(sheet, empMap, filename, shiftStartIST))
    } else {
      // Last resort: try Monthly Basic anyway (most common format)
      format = 'Monthly Basic (auto-detected)'
      const sheet = wb.Sheets[sheetNames[0]]
      ;({ records, errors } = await parseMonthlyBasic(sheet, empMap))
    }

    if (records.length === 0 && errors.length > 0) {
      return NextResponse.json({ success: false, error: errors[0] }, { status: 400 })
    }
    const [cutHour, cutMin] = halfDayCutoffStr.split(':').map(Number)
    // Cutoff is in IST — convert to UTC (subtract 5h30m) for comparison with stored UTC timestamps
    const cutoffUTCMins = cutHour * 60 + cutMin - 330
    const cutUTCHour = Math.floor(((cutoffUTCMins % 1440) + 1440) / 60) % 24
    const cutUTCMin  = ((cutoffUTCMins % 60) + 60) % 60

    // ── Auto-create employees whose emp_code wasn't in the HR master ──
    // Collect unique unknown codes with best-effort names (deduplicated).
    const unknownCodes = new Map<string, string>() // empCode.toUpperCase() → empName
    const firstDateByCode = new Map<string, Date>() // earliest date in the file per unknown code
    for (const rec of records) {
      if (rec.employeeId) continue
      const key = rec.empCode.toUpperCase()
      if (!unknownCodes.has(key)) unknownCodes.set(key, rec.empName)
      const prev = firstDateByCode.get(key)
      if (!prev || rec.date < prev) firstDateByCode.set(key, rec.date)
    }

    let autoCreated = 0
    if (unknownCodes.size > 0) {
      // Count existing employees to generate sequential EMP codes correctly
      const existingCount = await prisma.employee.count({ where: { org_id: session.user.org_id } })
      let seq = existingCount

      for (const [empCode, fullName] of unknownCodes) {
        seq++
        // Split "Firstname Lastname" into parts; default last name to 'User' if only one word
        const parts = fullName.trim().split(/\s+/)
        const firstName = parts[0] || empCode
        const lastName  = parts.slice(1).join(' ') || 'User'

        try {
          const newEmp = await prisma.employee.create({
            data: {
              org_id: session.user.org_id,
              emp_code: empCode,
              first_name: firstName,
              last_name: lastName,
              email: `${empCode.toLowerCase()}@imported.local`,
              // Earliest day in the file, not "today" — otherwise payroll would
              // treat every earlier day as before-joining.
              date_of_joining: firstDateByCode.get(empCode) ?? new Date(),
              employment_type: 'full_time',
              status: 'active',
            },
          })
          empMap.set(empCode.toUpperCase(), newEmp.id)
          autoCreated++
        } catch {
          // Duplicate or constraint error — employee already exists, just fetch them
          const existing = await prisma.employee.findFirst({
            where: { org_id: session.user.org_id, emp_code: empCode },
          })
          if (existing) empMap.set(empCode.toUpperCase(), existing.id)
        }
      }

      // Patch records that had empty employeeId now that empMap is updated
      for (const rec of records) {
        if (!rec.employeeId) rec.employeeId = empMap.get(rec.empCode.toUpperCase()) ?? ''
      }
    }

    let processed = 0
    let skipped = 0
    let earlyFlagged = 0

    for (const rec of records) {
      if (!rec.employeeId) { skipped++; continue }

      // Early-departure flag: present/late but punched out before the half-day cutoff
      let effectiveStatus = rec.status
      if (rec.status === 'present' && rec.last_out) {
        const outHour = rec.last_out.getUTCHours()
        const outMin  = rec.last_out.getUTCMinutes()
        if (outHour < cutUTCHour || (outHour === cutUTCHour && outMin < cutUTCMin)) {
          effectiveStatus = 'pending_review'
          earlyFlagged++
        }
      }

      try {
        await prisma.attendanceRecord.upsert({
          where: {
            org_id_employee_id_date: {
              org_id: session.user.org_id,
              employee_id: rec.employeeId,
              date: rec.date,
            },
          },
          update: {
            status: effectiveStatus,
            first_in: rec.first_in,
            last_out: rec.last_out,
            total_hours: rec.total_hours,
            overtime_hours: rec.overtime_hours,
            is_late: rec.is_late,
            late_by_minutes: rec.late_by_minutes,
            source: rec.source,
          },
          create: {
            org_id: session.user.org_id,
            employee_id: rec.employeeId,
            date: rec.date,
            status: effectiveStatus,
            first_in: rec.first_in,
            last_out: rec.last_out,
            total_hours: rec.total_hours,
            overtime_hours: rec.overtime_hours,
            is_late: rec.is_late,
            late_by_minutes: rec.late_by_minutes,
            source: rec.source,
          },
        })
        processed++
      } catch {
        skipped++
      }
    }

    // Determine the month/year of the imported data so the UI can navigate there
    const importedDates = records.filter(r => r.date).map(r => r.date)
    const latestDate = importedDates.length
      ? importedDates.reduce((a, b) => a > b ? a : b)
      : new Date()
    const imported_month = latestDate.getMonth() + 1
    const imported_year  = latestDate.getFullYear()

    const messageParts = [`${format} import complete — ${processed} records saved`]
    if (autoCreated > 0) messageParts.push(`${autoCreated} new employee${autoCreated > 1 ? 's' : ''} created from attendance data`)
    if (earlyFlagged > 0) messageParts.push(`${earlyFlagged} early-departure record${earlyFlagged > 1 ? 's' : ''} flagged for HR review`)

    return NextResponse.json({
      success: true,
      data: {
        format,
        processed,
        skipped,
        auto_created: autoCreated,
        early_flagged: earlyFlagged,
        imported_month,
        imported_year,
        errors: errors.slice(0, 10),
        message: messageParts.join(' · '),
      },
    })
  } catch (error) {
    console.error('Smart Office import error:', error)
    return NextResponse.json({ success: false, error: 'Import failed' }, { status: 500 })
  }
}
