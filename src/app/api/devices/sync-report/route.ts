import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0

/**
 * Called by ZK Bridge after each sync to record the result.
 * POST /api/devices/sync-report
 * Body: { serial: string, sent: number, matched: number, skipped: number }
 * No auth required — identified by serial number (same as /iclock/cdata), and
 * listed as public in src/proxy.ts. Accepts nothing but the three counts.
 */
export async function POST (req: NextRequest) {
  try {
    const { serial, sent, matched, skipped } = await req.json()
    if (typeof serial !== 'string' || !serial) {
      return NextResponse.json({ error: 'serial required' }, { status: 400 })
    }
    if (![sent, matched, skipped].every(isCount)) {
      return NextResponse.json({ error: 'sent, matched and skipped must be counts' }, { status: 400 })
    }

    const device = await prisma.device.findFirst({ where: { serial_no: serial } })
    if (!device) return NextResponse.json({ error: 'device not found' }, { status: 404 })

    // Update last_sync on the device
    await prisma.device.update({
      where: { id: device.id },
      data:  { last_sync: new Date() },
    })

    // Prepend to org settings sync_log (keep last 20 entries). Done in one SQL
    // statement so it can't overwrite a settings change HR saves at the same time.
    const entry = JSON.stringify([{
      time:   new Date().toISOString(),
      device: device.name,
      sent,
      matched,
      skipped,
    }])
    await prisma.$executeRaw`
      UPDATE organisations
      SET settings = jsonb_set(
        settings,
        '{sync_log}',
        ${entry}::jsonb || jsonb_path_query_array(settings, '$.sync_log[0 to 18]')
      )
      WHERE id = ${device.org_id}`

    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('/api/devices/sync-report error:', err)
    return NextResponse.json({ error: 'internal error' }, { status: 500 })
  }
}
