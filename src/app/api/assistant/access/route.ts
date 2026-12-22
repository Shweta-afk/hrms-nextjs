import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { areasForOrg, getAccessMap, setAccess } from '@/lib/assistant/access'
import { AREAS } from '@/lib/assistant/types'

/** GET: employee logins of this org and what each may ask about. HR admin only. */
export async function GET() {
  const session = await requireAdmin()
  if (session instanceof NextResponse) return session
  try {
    const { org_id } = session.user
    const users = await prisma.user.findMany({
      where: { org_id, is_active: true, role: { not: 'hr_admin' } },
      select: { id: true, email: true, employee: { select: { first_name: true, last_name: true } } },
    })
    const map = await getAccessMap(org_id)
    const people = users
      .map((u) => ({
        id: u.id, email: u.email,
        name: u.employee ? `${u.employee.first_name} ${u.employee.last_name}`.trim() : u.email,
        areas: map[u.id] ?? [],
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
    return NextResponse.json({ success: true, data: { available: areasForOrg(org_id), people } })
  } catch (error) {
    console.error('GET /api/assistant/access error:', error)
    return NextResponse.json({ success: false, error: 'Could not load the list' }, { status: 500 })
  }
}

/** PUT { userId, areas }: set what one person may ask about. HR admin only. */
export async function PUT(req: NextRequest) {
  const session = await requireAdmin()
  if (session instanceof NextResponse) return session
  const body = z.object({ userId: z.string().min(1), areas: z.array(z.enum(AREAS)) }).safeParse(await req.json().catch(() => null))
  if (!body.success) return NextResponse.json({ success: false, error: 'Invalid request' }, { status: 400 })
  try {
    const { org_id } = session.user
    const user = await prisma.user.findFirst({ where: { id: body.data.userId, org_id }, select: { id: true } })
    if (!user) return NextResponse.json({ success: false, error: 'Person not found' }, { status: 404 })
    const areas = areasForOrg(org_id).filter((a) => body.data.areas.includes(a))
    await setAccess(org_id, user.id, areas)
    return NextResponse.json({ success: true, data: { areas } })
  } catch (error) {
    console.error('PUT /api/assistant/access error:', error)
    return NextResponse.json({ success: false, error: 'Could not save' }, { status: 500 })
  }
}
