import type { Prisma } from '@prisma/client'
import type { AuthenticatedSession } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { AREAS, type Area } from './types'

/**
 * Who may ask the assistant about what. Off by default: an employee login sees nothing until HR
 * ticks an area for them. Stored in organisation.settings.assistant_access as { userId: Area[] }.
 */
export type AccessMap = Record<string, Area[]>

/**
 * SamvadX is one company's platform, but anyone can sign up here and become hr_admin of their own
 * org. Its answers therefore exist only for the org named in ASSISTANT_SAMVADX_ORG_ID.
 */
export function orgHasSamvadx(orgId: string): boolean {
  return !!process.env.ASSISTANT_SAMVADX_ORG_ID && process.env.ASSISTANT_SAMVADX_ORG_ID === orgId
}

export function areasForOrg(orgId: string): Area[] {
  return AREAS.filter((a) => a !== 'samvadx' || orgHasSamvadx(orgId))
}

function readMap(settings: Prisma.JsonValue | undefined): AccessMap {
  const raw = (settings as Record<string, unknown> | null)?.assistant_access
  if (!raw || typeof raw !== 'object') return {}
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).map(([id, list]) => [
      id, AREAS.filter((a) => Array.isArray(list) && list.includes(a)),
    ]),
  )
}

export async function getAccessMap(orgId: string): Promise<AccessMap> {
  const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { settings: true } })
  return readMap(org?.settings)
}

/** Read from the database on every question, so taking access away works at once. */
export async function areasFor(session: AuthenticatedSession): Promise<Area[]> {
  const { id, org_id } = session.user
  const user = await prisma.user.findFirst({ where: { id, org_id, is_active: true }, select: { role: true } })
  if (!user) return []
  const available = areasForOrg(org_id)
  if (user.role === 'hr_admin') return available
  const mine = (await getAccessMap(org_id))[id] ?? []
  return available.filter((a) => mine.includes(a))
}

export async function setAccess(orgId: string, userId: string, areas: Area[]): Promise<void> {
  // One atomic statement: the settings JSON is shared with payroll and attendance settings, and
  // reading it, changing it and writing it back could undo someone else's save.
  await prisma.$executeRaw`
    UPDATE organisations
       SET settings = jsonb_set(
             settings::jsonb, '{assistant_access}',
             coalesce(settings::jsonb -> 'assistant_access', '{}'::jsonb)
               || jsonb_build_object(${userId}::text, ${JSON.stringify(areas)}::jsonb)),
           updated_at = now()
     WHERE id = ${orgId}`
}
