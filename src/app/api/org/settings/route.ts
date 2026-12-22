import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/app/api/auth/[...nextauth]/route'
import { prisma } from '@/lib/prisma'
import { PROTECTED_SETTINGS_KEYS, visibleSettings } from '@/lib/org-settings'

/**
 * GET /api/org/settings
 * Returns the organisation's settings JSON, limited to what the caller's role
 * may see (see src/lib/org-settings.ts).
 */
export async function GET(_req: NextRequest) {
  try {
    const session = await auth()
    if (!session) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })

    const org = await prisma.organisation.findUnique({
      where: { id: session.user.org_id },
      select: { settings: true, name: true },
    })
    if (!org) return NextResponse.json({ success: false, error: 'Org not found' }, { status: 404 })

    return NextResponse.json({ success: true, data: visibleSettings(org.settings, session.user.role) })
  } catch (err) {
    console.error('GET /api/org/settings error:', err)
    return NextResponse.json({ success: false, error: 'Failed to load settings' }, { status: 500 })
  }
}

/**
 * PATCH /api/org/settings
 * Merges the provided top-level keys into the settings JSON.
 * Only HR admins can call this. Access-control keys are refused: they would let
 * a shared HR login replace the payroll password without knowing it.
 */
export async function PATCH(req: NextRequest) {
  try {
    const session = await auth()
    if (!session) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
    if (session.user.role !== 'hr_admin') {
      return NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 })
    }

    const body = await req.json()
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ success: false, error: 'Expected a settings object' }, { status: 400 })
    }
    const refused = PROTECTED_SETTINGS_KEYS.filter(key => key in body)
    if (refused.length > 0) {
      return NextResponse.json(
        { success: false, error: `These settings cannot be changed here: ${refused.join(', ')}` },
        { status: 400 }
      )
    }

    const org = await prisma.organisation.findUnique({
      where: { id: session.user.org_id },
      select: { settings: true },
    })

    const existing = (org?.settings ?? {}) as Record<string, unknown>
    const updated  = { ...existing, ...body }

    await prisma.organisation.update({
      where: { id: session.user.org_id },
      data: { settings: updated },
    })

    return NextResponse.json({ success: true, data: visibleSettings(updated, session.user.role) })
  } catch (err) {
    console.error('PATCH /api/org/settings error:', err)
    return NextResponse.json({ success: false, error: 'Failed to save settings' }, { status: 500 })
  }
}
