import { NextRequest } from 'next/server'
import { prisma } from '@/lib/prisma'
import { processPunchesBulk, type PunchInput } from '@/lib/punch-processor'

/**
 * ZKTeco / ESSL / AiFace ADMS attendance push endpoint.
 *
 * Devices POST to: /iclock/cdata?SN=SERIAL&table=ATTLOG&Stamp=...
 * Body: EMP\tDATETIME\tSTATUS\tVERIFY\r\n... either raw (what devices send) or
 * form-encoded as data=... (what ZK Bridge sends).
 * Also served at /iclock/cdata.aspx (rewrite in next.config.ts) for ESSL firmware.
 *
 * IMPORTANT: SN and table come from QUERY PARAMS, not the body.
 * Device is identified by serial_no — set it in Settings → Biometric Devices.
 *
 * A 200 tells the device its punches are safe and it may forget them, so any
 * failure to save must return 503 instead: the device then sends them again.
 */

/** Convert device local time string → UTC Date using device's configured timezone */
function parseDeviceTime(datetimeStr: string, timezone: string): Date {
  const normalized = datetimeStr.trim().replace(' ', 'T')
  try {
    const naiveUtc = new Date(normalized + 'Z')
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    })
    const parts   = formatter.formatToParts(naiveUtc)
    const get     = (t: string) => parts.find(p => p.type === t)?.value ?? '0'
    const localStr = `${get('year')}-${get('month')}-${get('day')}T${get('hour').padStart(2,'0')}:${get('minute')}:${get('second')}Z`
    const offsetMs = new Date(localStr).getTime() - naiveUtc.getTime()
    return new Date(naiveUtc.getTime() - offsetMs)
  } catch {
    return new Date(normalized)
  }
}

// GET — heartbeat (device checks server is alive)
export async function GET(req: NextRequest) {
  const sn = req.nextUrl.searchParams.get('SN') ?? req.nextUrl.searchParams.get('sn') ?? ''
  if (sn) {
    const device = await prisma.device.findFirst({ where: { serial_no: sn } }).catch(() => null)
    if (device) {
      prisma.device.update({
        where: { id: device.id },
        data:  { last_heartbeat: new Date(), status: 'online' },
      }).catch(() => {})
    }
  }
  return new Response('OK', { status: 200, headers: { 'Content-Type': 'text/plain' } })
}

// POST — attendance data push from device
export async function POST(req: NextRequest) {
  try {
    // SN and table are QUERY PARAMS — not in the body
    const sn    = req.nextUrl.searchParams.get('SN') ?? req.nextUrl.searchParams.get('sn') ?? ''
    const table = req.nextUrl.searchParams.get('table') ?? ''

    // Parse body for the actual punch data
    const text = await req.text()
    const body = new URLSearchParams(text)
    const data = body.get('data') ?? text

    if (!sn) return new Response('OK: 0', { status: 200, headers: { 'Content-Type': 'text/plain' } })

    // Look up device by serial number. A failed query must reach the outer catch:
    // treating it as "unregistered" would acknowledge punches we never saved.
    const device = await prisma.device.findFirst({ where: { serial_no: sn } })

    // Update heartbeat regardless
    if (device) {
      prisma.device.update({
        where: { id: device.id },
        data:  { last_heartbeat: new Date(), status: 'online' },
      }).catch(() => {})
    } else {
      console.warn(`[iclock/cdata] Unregistered device SN: ${sn} — add serial in Settings → Biometric Devices`)
      // Refuse punches so the device keeps them until its serial is registered.
      if (table === 'ATTLOG' && data.trim()) {
        return new Response('ERROR: device not registered', {
          status: 503,
          headers: { 'Content-Type': 'text/plain', 'Retry-After': '30' },
        })
      }
      return new Response('OK: 0', { status: 200, headers: { 'Content-Type': 'text/plain' } })
    }

    // Only process ATTLOG; ignore OPERLOG, photos, etc.
    if (table !== 'ATTLOG' || !data.trim()) {
      return new Response('OK: 0', { status: 200, headers: { 'Content-Type': 'text/plain' } })
    }

    const lines:   string[]    = data.split(/\r?\n/).filter(l => l.trim())
    const inputs:  PunchInput[] = []
    let   skipped = 0

    for (const line of lines) {
      const fields = line.split('\t')
      if (fields.length < 2) { skipped++; continue }

      const [empCode, datetimeStr, stateStr] = fields
      const state     = parseInt(stateStr ?? '0', 10)
      const punchTime = parseDeviceTime(datetimeStr, device.timezone ?? 'Asia/Kolkata')
      if (isNaN(punchTime.getTime())) { skipped++; continue }

      const direction: 'IN' | 'OUT' = [0, 4].includes(state) ? 'IN' : 'OUT'
      inputs.push({
        org_id:      device.org_id,
        device_id:   device.id,
        device_name: device.name,
        emp_code:    empCode.trim(),
        punch_time:  punchTime,
        direction,
        raw_data:    `SN=${sn}&${line}`,
      })
    }

    // Bulk process — 4 DB round-trips total regardless of batch size
    const result    = await processPunchesBulk(inputs)
    const processed = result.processed
    skipped        += result.skipped

    if (processed > 0) {
      prisma.device.update({
        where: { id: device.id },
        data:  { total_punches: { increment: processed } },
      }).catch(() => {})
    }

    return new Response(`OK: ${processed}`, {
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
    })
  } catch (err) {
    console.error('/iclock/cdata error:', err)
    return new Response('ERROR: punches not saved, retry later', {
      status: 503,
      headers: { 'Content-Type': 'text/plain', 'Retry-After': '30' },
    })
  }
}
