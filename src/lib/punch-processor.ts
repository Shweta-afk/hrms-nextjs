/**
 * Shared punch-to-attendance processing logic.
 * Used by: device-push (real-time), sync (batch pull), CSV import (legacy).
 * Handles: employee lookup, PunchLog creation, AttendanceRecord upsert,
 *           first_in/last_out recalculation, late detection.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { notifyLateArrival } from '@/lib/notifications'
import { istDateOnly } from '@/lib/ist-date'

// ── Org-level shift settings cache (1 min TTL per org) ───────────────────────
export interface ShiftSettings {
  shiftStartHour:   number
  shiftStartMin:    number
  shiftEndHour:     number
  shiftEndMin:      number
  lateThreshold:    number
  // Half-day cutoff: arriving after this time (IST HH:MM) → half_day
  halfDayCutoffHour: number
  halfDayCutoffMin:  number
  // Afternoon half-day: arriving at or after this time (IST HH:MM) counts as half_day
  // (employee works PM session only — still half day, not absent)
  afternoonHalfDayHour: number
  afternoonHalfDayMin:  number
  // Minimum hours for full-day (if total_hours < this after checkout → half_day)
  minFullDayHours: number
  fetchedAt:        number
}
const shiftCache = new Map<string, ShiftSettings>()
const CACHE_TTL_MS = 60_000

export async function getShiftSettings(org_id: string): Promise<ShiftSettings> {
  const cached = shiftCache.get(org_id)
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached

  const org = await prisma.organisation.findUnique({
    where: { id: org_id },
    select: { settings: true },
  })
  const s = (org?.settings ?? {}) as Record<string, unknown>
  const attendance = (s.attendance ?? {}) as Record<string, unknown>

  const parseTime = (val: unknown, envKey: string, defaultH: number, defaultM: number) => {
    const str = (val as string | undefined) ?? process.env[envKey] ?? `${defaultH}:${String(defaultM).padStart(2,'0')}`
    const [h, m] = str.split(':').map(Number)
    return { h: isNaN(h) ? defaultH : h, m: isNaN(m) ? defaultM : m }
  }

  const start       = parseTime(attendance.shift_start,          'SHIFT_START_TIME',         9,  0)
  const end         = parseTime(attendance.shift_end,            'SHIFT_END_TIME',           18,  0)
  // half_day_cutoff: first_in after this → half_day (default 14:00 IST)
  const halfCutoff  = parseTime(attendance.half_day_cutoff,      'HALF_DAY_CUTOFF_TIME',     14,  0)
  // afternoon_half_day_start: employees arriving at or after this treated as afternoon half-day
  // Default = same as half_day_cutoff (12:00 is a common split point)
  const afternoon   = parseTime(attendance.afternoon_half_day_start, 'AFTERNOON_HALF_DAY_START', 12, 0)

  const settings: ShiftSettings = {
    shiftStartHour:      start.h,
    shiftStartMin:       start.m,
    shiftEndHour:        end.h,
    shiftEndMin:         end.m,
    lateThreshold:       Number(attendance.late_threshold ?? process.env.LATE_THRESHOLD_MINUTES ?? 15),
    halfDayCutoffHour:   halfCutoff.h,
    halfDayCutoffMin:    halfCutoff.m,
    afternoonHalfDayHour: afternoon.h,
    afternoonHalfDayMin:  afternoon.m,
    minFullDayHours:     Number(attendance.min_full_day_hours ?? process.env.MIN_FULL_DAY_HOURS ?? 5),
    fetchedAt:           Date.now(),
  }
  shiftCache.set(org_id, settings)
  return settings
}

export interface PunchInput {
  org_id:     string
  device_id:  string
  device_name: string
  emp_code:   string
  punch_time: Date
  direction:  'IN' | 'OUT'
  raw_data?:  string
}

export interface PunchResult {
  punch_log_id:         string
  attendance_record_id: string | null
  employee_id:          string | null
  skipped:              boolean
  reason?:              string
}

/** Extract the IST calendar date from a punch timestamp (date portion only). */
const dateOnly = istDateOnly

export function lateCalc(firstIn: Date, s: ShiftSettings): { isLate: boolean; lateByMinutes: number } {
  const istOffsetMs = 5.5 * 60 * 60_000
  const firstInIST = new Date(firstIn.getTime() + istOffsetMs)
  const shiftStartMinutes = s.shiftStartHour * 60 + s.shiftStartMin
  const firstInMinutes    = firstInIST.getUTCHours() * 60 + firstInIST.getUTCMinutes()
  const graceMinutes      = shiftStartMinutes + s.lateThreshold

  if (firstInMinutes <= graceMinutes) return { isLate: false, lateByMinutes: 0 }

  const lateByMinutes = firstInMinutes - shiftStartMinutes
  return { isLate: true, lateByMinutes }
}

/**
 * Determine attendance status from punch data.
 *
 * Rules (in priority order):
 * 1. No punch at all → 'absent'
 * 2. total_hours is known (day is closed out, i.e. there's a checkout):
 *    decide half_day purely on total_hours < min_full_day_hours (default 5h).
 *    A late arrival that still completes a full shift is NOT half_day.
 * 3. total_hours is unknown (still clocked in, no checkout yet) and
 *    first_in >= half_day_cutoff (default 14:00 IST) → 'half_day'
 *    (came very late — flag as half_day for real-time display while the
 *    day is still in progress; re-evaluated against actual hours once
 *    they check out, via rule 2 above)
 * 4. is_late → 'late'
 * 5. Otherwise → 'present'
 *
 * Note: rules 2–3 are checked regardless of the late flag; half_day takes
 * precedence over late so the monthly summary half-day count is accurate.
 */
export function statusCalc(
  firstIn: Date | null,
  lastOut: Date | null,
  totalHours: number | null,
  s: ShiftSettings,
): 'present' | 'late' | 'half_day' | 'absent' {
  if (!firstIn) return 'absent'

  const istOffsetMs = 5.5 * 60 * 60_000
  const firstInIST  = new Date(firstIn.getTime() + istOffsetMs)
  const firstInMins = firstInIST.getUTCHours() * 60 + firstInIST.getUTCMinutes()

  const halfCutoffMins = s.halfDayCutoffHour * 60 + s.halfDayCutoffMin

  if (totalHours !== null) {
    // Day is closed out — actual hours worked are the source of truth.
    if (totalHours < s.minFullDayHours) return 'half_day'
  } else if (!lastOut && firstInMins >= halfCutoffMins) {
    // Still clocked in and arrived very late — flag now, hours will
    // confirm/override this once they check out.
    return 'half_day'
  }

  const { isLate } = lateCalc(firstIn, s)
  return isLate ? 'late' : 'present'
}

/** Store the raw punch, reusing the existing row when a device re-sends one. */
async function savePunchLog(input: PunchInput, processed: boolean): Promise<{ id: string }> {
  const { org_id, device_id, emp_code, punch_time, direction, raw_data } = input
  const stored = await prisma.punchLog.findFirst({
    where: { org_id, device_id, emp_code, punch_time },
    select: { id: true, processed: true },
  })
  if (!stored) {
    return prisma.punchLog.create({
      data: { org_id, device_id, emp_code, punch_time, direction, raw_data, processed },
    })
  }
  if (processed && !stored.processed) {
    await prisma.punchLog.update({ where: { id: stored.id }, data: { processed: true } })
  }
  return stored
}

/**
 * Process a single punch: save PunchLog + upsert AttendanceRecord.
 * Safe to call concurrently — uses upsert semantics throughout.
 */
export async function processPunch(input: PunchInput): Promise<PunchResult> {
  const { org_id, device_id, device_name, emp_code, punch_time } = input

  // Load org shift settings (cached 1 min)
  const shiftSettings = await getShiftSettings(org_id)

  // Resolve employee by emp_code OR legacy essl_device_id
  const employee = await prisma.employee.findFirst({
    where: {
      org_id,
      OR: [{ emp_code }, { essl_device_id: emp_code }],
    },
    select: { id: true },
  })

  if (!employee) {
    // Still persist the raw punch so it can be replayed after the employee is added
    const log = await savePunchLog(input, false)
    return {
      punch_log_id: log.id,
      attendance_record_id: null,
      employee_id: null,
      skipped: true,
      reason: `Unknown emp_code: ${emp_code}`,
    }
  }

  // Persist the punch log (processed = true because we will create the record)
  const log = await savePunchLog(input, true)

  const recordDate = dateOnly(punch_time)

  // Load existing attendance record for this employee+date
  const existing = await prisma.attendanceRecord.findUnique({
    where: {
      org_id_employee_id_date: { org_id, employee_id: employee.id, date: recordDate },
    },
    select: { first_in: true, last_out: true },
  })

  // first_in  = EARLIEST punch of the day (regardless of IN/OUT direction)
  // last_out  = LATEST punch of the day   (regardless of IN/OUT direction)
  // This is robust against direction mis-assignment from AiFace alternating logic.
  let firstIn: Date | null = existing?.first_in ?? null
  let lastOut: Date | null = existing?.last_out ?? null

  if (!firstIn || punch_time < firstIn) firstIn = punch_time
  if (!lastOut || punch_time > lastOut) lastOut  = punch_time

  // Only set last_out when there is a meaningful gap — a single punch means
  // the employee just arrived (or only tapped once), so keep last_out null.
  const effectiveLastOut: Date | null =
    lastOut && firstIn && lastOut.getTime() > firstIn.getTime() ? lastOut : null

  // Derived fields
  const totalHours: number | null =
    firstIn && effectiveLastOut
      ? (effectiveLastOut.getTime() - firstIn.getTime()) / 3_600_000
      : null

  const { isLate, lateByMinutes } = firstIn
    ? lateCalc(firstIn, shiftSettings)
    : { isLate: false, lateByMinutes: 0 }

  const status = statusCalc(firstIn, effectiveLastOut, totalHours, shiftSettings)

  const record = await prisma.attendanceRecord.upsert({
    where: {
      org_id_employee_id_date: { org_id, employee_id: employee.id, date: recordDate },
    },
    update: {
      first_in:        firstIn,
      last_out:        effectiveLastOut,
      total_hours:     totalHours,
      status,
      is_late:         isLate,
      late_by_minutes: lateByMinutes,
      device_id,
      device_name,
      source:          'device',
    },
    create: {
      org_id,
      employee_id:     employee.id,
      date:            recordDate,
      first_in:        firstIn,
      last_out:        effectiveLastOut,
      total_hours:     totalHours,
      status,
      is_late:         isLate,
      late_by_minutes: lateByMinutes,
      device_id,
      device_name,
      source:          'device',
    },
  })

  // Fire late notification on first arrival of the day
  const isFirstArrival = !existing?.first_in || punch_time < existing.first_in
  if (isFirstArrival && isLate) {
    notifyLateArrival(org_id, employee.id, lateByMinutes).catch(() => {})
  }

  return {
    punch_log_id:         log.id,
    attendance_record_id: record.id,
    employee_id:          employee.id,
    skipped:              false,
  }
}

/**
 * Bulk-process an array of punches. Returns per-item results.
 * Processes sequentially to avoid unique-constraint races on AttendanceRecord.
 */
export async function processPunches(inputs: PunchInput[]): Promise<{
  processed: number
  skipped:   number
  errors:    string[]
}> {
  let processed = 0
  let skipped   = 0
  const errors: string[] = []

  for (const input of inputs) {
    try {
      const result = await processPunch(input)
      if (result.skipped) {
        skipped++
        if (result.reason) errors.push(result.reason)
      } else {
        processed++
      }
    } catch (err) {
      skipped++
      errors.push(`${input.emp_code} @ ${input.punch_time.toISOString()}: ${String(err)}`)
    }
  }

  return { processed, skipped, errors }
}

/** Prisma codes that mean the row itself is bad, so sending it again cannot help. */
const BAD_DATA_CODES = new Set([
  'P2000', 'P2002', 'P2003', 'P2005', 'P2006', 'P2007', 'P2011', 'P2012', 'P2019', 'P2020', 'P2023', 'P2033',
])

/**
 * Could the same punches succeed later? True for anything not known to be bad
 * data (database down, wrong password, pool timeout, missing migration), so an
 * unrecognised failure is retried rather than silently dropped.
 */
export function isRetryableSaveError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientValidationError) return false
  if (err instanceof Prisma.PrismaClientKnownRequestError) return !BAD_DATA_CODES.has(err.code)
  return true
}

/**
 * High-performance bulk processor — processes a batch of punches in a few
 * DB round-trips instead of 4 × N.
 *
 * 1. ONE query  — batch employee lookup by emp_code
 * 2. ONE query + ONE insert — createMany the punch logs not already stored
 * 3. ONE query  — load existing AttendanceRecords for affected employee+days
 * 4. U upserts  — one per unique employee+day  (U << N for typical batches)
 *
 * All inputs must belong to the same org_id.
 *
 * Throws if punches could not be saved but a retry may work. Re-sending the same
 * batch is safe: stored logs are skipped and attendance upserts are idempotent.
 */
export async function processPunchesBulk(inputs: PunchInput[]): Promise<{
  processed: number
  skipped:   number
  errors:    string[]
}> {
  if (inputs.length === 0) return { processed: 0, skipped: 0, errors: [] }

  const org_id        = inputs[0].org_id
  const shiftSettings = await getShiftSettings(org_id)

  // ── 1. Batch employee lookup ────────────────────────────────────────────
  const empCodes = [...new Set(inputs.map(i => i.emp_code))]
  const employees = await prisma.employee.findMany({
    where: {
      org_id,
      OR: [
        { emp_code:        { in: empCodes } },
        { essl_device_id:  { in: empCodes } },
      ],
    },
    select: { id: true, emp_code: true, essl_device_id: true },
  })

  const empMap = new Map<string, string>() // emp_code → employee_id
  for (const emp of employees) {
    if (emp.emp_code)       empMap.set(emp.emp_code,       emp.id)
    if (emp.essl_device_id) empMap.set(emp.essl_device_id, emp.id)
  }

  // ── 2. Batch insert punch logs ──────────────────────────────────────────
  // Skip punches already logged, so a device re-sending a batch adds no duplicates.
  const punchKey = (p: { emp_code: string; punch_time: Date }) => `${p.emp_code}_${p.punch_time.getTime()}`
  const times    = inputs.map(i => i.punch_time.getTime())
  const stored   = await prisma.punchLog.findMany({
    where: {
      org_id,
      device_id:  inputs[0].device_id,
      emp_code:   { in: empCodes },
      punch_time: { gte: new Date(Math.min(...times)), lte: new Date(Math.max(...times)) },
    },
    select: { emp_code: true, punch_time: true },
  })
  const storedKeys = new Set(stored.map(punchKey))

  await prisma.punchLog.createMany({
    data: inputs.filter(i => !storedKeys.has(punchKey(i))).map(i => ({
      org_id:     i.org_id,
      device_id:  i.device_id,
      emp_code:   i.emp_code,
      punch_time: i.punch_time,
      direction:  i.direction,
      raw_data:   i.raw_data ?? null,
      processed:  empMap.has(i.emp_code),
    })),
  }).catch(err => {
    if (isRetryableSaveError(err)) throw err
    console.error('[punch-processor] punch logs rejected:', err)
  })

  // ── 3. Group matched inputs by employee + date ──────────────────────────
  type DayData = {
    employee_id: string
    date:        Date
    firstIn:     Date | null
    lastOut:     Date | null
    device_id:   string
    device_name: string
  }

  const dayMap  = new Map<string, DayData>()
  let   skipped = 0
  const errors: string[] = []

  for (const input of inputs) {
    const employee_id = empMap.get(input.emp_code)
    if (!employee_id) { skipped++; continue }

    const date = dateOnly(input.punch_time)
    const key  = `${employee_id}_${date.toISOString()}`

    if (!dayMap.has(key)) {
      dayMap.set(key, {
        employee_id,
        date,
        firstIn:     null,
        lastOut:     null,
        device_id:   input.device_id,
        device_name: input.device_name,
      })
    }
    const d = dayMap.get(key)!
    // first_in = earliest punch, last_out = latest punch — direction-independent
    if (!d.firstIn || input.punch_time < d.firstIn) d.firstIn = input.punch_time
    if (!d.lastOut || input.punch_time > d.lastOut) d.lastOut  = input.punch_time
  }

  if (dayMap.size === 0) return { processed: 0, skipped, errors }

  // ── 4. Load existing attendance records (ONE query) ─────────────────────
  const dayEntries = [...dayMap.values()]
  const existing   = await prisma.attendanceRecord.findMany({
    where: {
      org_id,
      OR: dayEntries.map(d => ({ employee_id: d.employee_id, date: d.date })),
    },
    select: { employee_id: true, date: true, first_in: true, last_out: true },
  })

  for (const ex of existing) {
    const key = `${ex.employee_id}_${ex.date.toISOString()}`
    const d   = dayMap.get(key)
    if (!d) continue
    if (ex.first_in && (!d.firstIn || ex.first_in < d.firstIn)) d.firstIn = ex.first_in
    if (ex.last_out && (!d.lastOut || ex.last_out > d.lastOut)) d.lastOut = ex.last_out
  }

  // ── 4b. Merge ALL punch logs for these employees/dates ──────────────────
  // Unprocessed punches (employee not mapped at sync time) live in PunchLog
  // but never made it into AttendanceRecord.  Re-scan them here so first_in
  // always reflects the true earliest tap, not just the current batch.
  if (dayEntries.length > 0) {
    const minDate = new Date(Math.min(...dayEntries.map(d => d.date.getTime())))
    const maxDate = new Date(Math.max(...dayEntries.map(d => d.date.getTime())) + 86_400_000)
    const allLogs = await prisma.punchLog.findMany({
      where: {
        org_id,
        emp_code: { in: empCodes },
        punch_time: { gte: minDate, lt: maxDate },
      },
      select: { emp_code: true, punch_time: true },
    })
    for (const log of allLogs) {
      const employee_id = empMap.get(log.emp_code)
      if (!employee_id) continue
      const date = dateOnly(log.punch_time)
      const key  = `${employee_id}_${date.toISOString()}`
      const d    = dayMap.get(key)
      if (!d) continue  // only touch days already in this batch
      if (!d.firstIn || log.punch_time < d.firstIn) d.firstIn = log.punch_time
      if (!d.lastOut  || log.punch_time > d.lastOut) d.lastOut  = log.punch_time
    }
  }

  // ── 5. Upsert one record per unique employee+day ────────────────────────
  let retryableError: unknown = null
  for (const d of dayMap.values()) {
    try {
      const { isLate, lateByMinutes } = d.firstIn
        ? lateCalc(d.firstIn, shiftSettings)
        : { isLate: false, lateByMinutes: 0 }

      // Only treat lastOut as a real checkout if it's strictly later than firstIn.
      // A single punch (or double-tap at the same second) must not set last_out.
      const effectiveLastOut =
        d.lastOut && d.firstIn && d.lastOut.getTime() > d.firstIn.getTime()
          ? d.lastOut : null

      const totalHours = d.firstIn && effectiveLastOut
        ? (effectiveLastOut.getTime() - d.firstIn.getTime()) / 3_600_000
        : null

      const status = statusCalc(d.firstIn, effectiveLastOut, totalHours, shiftSettings)

      await prisma.attendanceRecord.upsert({
        where:  { org_id_employee_id_date: { org_id, employee_id: d.employee_id, date: d.date } },
        update: {
          first_in:        d.firstIn,
          last_out:        effectiveLastOut,
          total_hours:     totalHours,
          status,
          is_late:         isLate,
          late_by_minutes: lateByMinutes,
          device_id:       d.device_id,
          device_name:     d.device_name,
          source:          'device',
        },
        create: {
          org_id,
          employee_id:     d.employee_id,
          date:            d.date,
          first_in:        d.firstIn,
          last_out:        effectiveLastOut,
          total_hours:     totalHours,
          status,
          is_late:         isLate,
          late_by_minutes: lateByMinutes,
          device_id:       d.device_id,
          device_name:     d.device_name,
          source:          'device',
        },
      })
    } catch (err) {
      if (isRetryableSaveError(err)) retryableError ??= err
      skipped++
      errors.push(`${d.employee_id} @ ${d.date.toISOString()}: ${String(err)}`)
    }
  }

  // Thrown only after every day was attempted, so one failure doesn't block the rest.
  if (retryableError) throw retryableError

  const processed = inputs.length - skipped
  return { processed, skipped, errors }
}
