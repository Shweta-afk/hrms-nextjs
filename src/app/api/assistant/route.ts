import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth'
import { isPayrollUnlocked } from '@/lib/payroll-lock'
import { checkRateLimit } from '@/lib/rateLimit'
import { areasFor } from '@/lib/assistant/access'
import { answerQuestion, STARTERS } from '@/lib/assistant/answer'
import { INTENTS } from '@/lib/assistant/types'

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !Number.isNaN(Date.parse(s)))
const Body = z.object({
  question: z.string().trim().min(1).max(300),
  // What the last answer was about. It comes back from the browser, so it is only ever used to
  // choose a lookup and is checked against the caller's access again like any other question.
  context: z.object({
    intent: z.enum(INTENTS),
    range: z.object({ from: day, to: day, label: z.string().max(60) }),
    month: z.object({ year: z.number().int().min(2000).max(2100), month: z.number().int().min(1).max(12) }).optional(),
    person: z.string().max(200).optional(),
    department: z.string().max(200).optional(),
    company: z.string().max(200).optional(),
  }).optional(),
})

/** GET /api/assistant: what this person may ask about. */
export async function GET() {
  const session = await requireAuth()
  if (session instanceof NextResponse) return session
  try {
    const areas = await areasFor(session)
    return NextResponse.json({
      success: true,
      data: { areas, starters: areas.flatMap((a) => STARTERS[a]), canManage: session.user.role === 'hr_admin' },
    })
  } catch (error) {
    console.error('GET /api/assistant error:', error)
    return NextResponse.json({ success: false, error: 'Could not open the assistant' }, { status: 500 })
  }
}

/** POST /api/assistant { question, context? }: read-only answer. Questions are not stored. */
export async function POST(req: NextRequest) {
  const session = await requireAuth()
  if (session instanceof NextResponse) return session
  const body = Body.safeParse(await req.json().catch(() => null))
  if (!body.success) {
    return NextResponse.json({ success: false, error: 'Please type a question of up to 300 characters.' }, { status: 400 })
  }
  try {
    const areas = await areasFor(session)
    if (!areas.length) return NextResponse.json({ success: false, error: 'You do not have access to the assistant.' }, { status: 403 })
    const limit = await checkRateLimit(`assistant:${session.user.id}`, { max: 30, windowMs: 60_000 })
    if (!limit.allowed) {
      return NextResponse.json({ success: false, error: `Too many questions. Try again in ${limit.retryAfterSeconds} seconds.` }, { status: 429 })
    }
    const unlocked = isPayrollUnlocked(req, session.user.org_id, session.user.login_id)
    const data = await answerQuestion(session, areas, body.data.question, body.data.context, unlocked)
    return NextResponse.json({ success: true, data })
  } catch (error) {
    console.error('POST /api/assistant error:', error)
    return NextResponse.json({ success: false, error: "I couldn't look that up just now. Please try again." }, { status: 500 })
  }
}
