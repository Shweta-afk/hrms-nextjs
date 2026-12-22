import type { AuthenticatedSession } from '@/lib/auth'
import { readOnlyForOrg } from '@/lib/prisma'
import { todayIST } from '@/lib/ist-date'
import { answerHrms } from './hrms'
import { answerCompany, answerSamvadx } from './samvadx'
import { AREA_OF, findDepartment, isEditRequest, understand } from './understand'
import type { Answer, Area, Understood } from './types'

export const STARTERS: Record<Area, string[]> = {
  attendance: ['How many people are present today?', 'Who came first today?', 'Who is on leave today?'],
  payroll: ['Which payrolls have been run?'],
  samvadx: ['How many lines are in use?', 'Which clients are working right now?', 'Is SamvadX healthy today?'],
}
const AREA_NAME: Record<Area, string> = { attendance: 'attendance and staff', payroll: 'payroll', samvadx: 'SamvadX' }

export async function answerQuestion(
  session: AuthenticatedSession, areas: Area[], question: string, prev: Understood | undefined, payrollUnlocked: boolean,
): Promise<Answer> {
  const starters = areas.flatMap((a) => STARTERS[a].slice(0, 2)).slice(0, 5)
  if (isEditRequest(question)) {
    return { text: "I can only answer questions. I can't change anything in the HRMS or SamvadX, so please make that change in the app itself.", suggestions: starters }
  }
  const today = todayIST()
  const org_id = session.user.org_id
  const hr = areas.includes('attendance') || areas.includes('payroll')

  // Names are only loaded for people allowed to ask about staff, so nobody else can probe for them.
  const early = understand(question, { people: [], departments: [] }, today, prev).understood
  if (early && AREA_OF[early.intent] === 'samvadx' && areas.includes('samvadx')) {
    const answer = await answerSamvadx(question, early, today)
    return { ...answer, context: early }
  }

  const denied = (area: Area): Answer => ({
    text: session.user.role === 'hr_admin' ? `${AREA_NAME[area]} questions aren't available for your organisation.` : `You don't have access to ${AREA_NAME[area]} questions. HR can switch it on for you.`,
    suggestions: starters,
  })
  const byCompany = async (): Promise<Answer> => {
    if (!areas.includes('samvadx')) return unknown(starters)
    const day = today.toISOString().slice(0, 10)
    const u: Understood = prev && AREA_OF[prev.intent] === 'samvadx' ? { ...prev } : { intent: 'calls', range: { from: day, to: day, label: 'today' } }
    const answer = await answerCompany(question, u, today)
    return answer ? { ...answer, context: u } : unknown(starters)
  }

  if (!hr) return early ? denied(AREA_OF[early.intent]) : byCompany()

  const answer = await readOnlyForOrg(org_id, async (tx): Promise<Answer | null> => {
    const canStaff = areas.includes('attendance')
    const staff = canStaff
      ? await tx.employee.findMany({ where: { org_id, status: 'active' }, select: { id: true, first_name: true, last_name: true } })
      : []
    const departments = canStaff ? (await tx.department.findMany({ where: { org_id }, select: { name: true } })).map((d) => d.name) : []
    const nameOf = (e: { first_name: string; last_name: string }) => `${e.first_name} ${e.last_name}`.trim()
    // "Sales" or "Accountant" is a department before it is anyone's name.
    const department = findDepartment(question, departments)
    const { understood, people } = understand(question, { people: department ? [] : staff.map(nameOf), departments }, today, prev)
    if (!understood) return null
    const area = AREA_OF[understood.intent]
    if (!areas.includes(area)) return denied(area)
    if (understood.range.from > today.toISOString().slice(0, 10) && understood.intent !== 'on_leave') {
      return { text: "That date hasn't happened yet, so there is nothing recorded for it.", suggestions: starters }
    }
    if (people.length > 1 && area === 'attendance') {
      return { text: `Which person do you mean: ${people.slice(0, 8).join(', ')}?`, suggestions: people.slice(0, 4).map((p) => `${p} ${understood.range.label}`), context: understood }
    }
    const matches = understood.person ? staff.filter((e) => nameOf(e) === understood.person) : []
    if (matches.length > 1) return { text: `Two or more people are called ${understood.person}, so I can't tell them apart here. Please look them up under Employees.` }
    const showAmounts = session.user.role === 'hr_admin' && payrollUnlocked
    const answer = await answerHrms({ tx, orgId: org_id, today, u: understood, showAmounts }, matches[0]?.id)
    return { ...answer, context: understood }
  })
  return answer ?? byCompany()
}

const unknown = (suggestions: string[]): Answer => ({
  text: "I didn't understand that one. I can answer about attendance, leave, staff numbers, payroll status and SamvadX, depending on what you have access to. Try one of these:",
  suggestions,
})
