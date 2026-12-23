import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { getToken } from 'next-auth/jwt'
import { isPayrollUnlocked } from '@/lib/payroll-lock'

// Pages that don't require auth.
// IMPORTANT: '/' must be exact-match (not prefix) — startsWith('/') would match every URL.
// Legal pages (/privacy, /terms) MUST be public — they're linked from the footer of
// every marketing surface AND referenced as legal documents from signup. Gating them
// behind auth would also break payment-processor / DPDP-Act compliance checks that
// expect a publicly-readable Privacy Policy and ToS URL.
const PUBLIC_PAGE_EXACT = new Set(['/', '/demo', '/verify-email', '/privacy', '/terms'])
const PUBLIC_PAGE_PREFIXES = ['/login', '/signup', '/forgot-password', '/reset-password']

// Routes only HR admins can access (employees are redirected to /portal)
const HR_ONLY_PREFIXES = [
  '/dashboard', '/employees', '/attendance', '/payroll',
  '/leave', '/recruitment', '/analytics', '/settings', '/onboarding',
]

const API_PUBLIC = [
  '/api/auth',
  '/api/attendance/device-push', // ZKTeco device PUSH — identified by push_token in URL
  '/iclock',                      // ZKTeco/ESSL ADMS standard endpoint (AiFace Magnum, F18, etc.)
  '/api/devices/sync-report',     // ZK Bridge sync results — identified by device serial, counts only
  '/api/admin/run-migrations',   // One-shot migration — protected by MIGRATION_SECRET header
]

// These sub-paths under /api/devices/* are device-initiated (no JWT possible).
// The route handler must still verify the device's push_token in the request — these
// are NOT trusted just because the path is public.
const DEVICE_SUBPATHS_PUBLIC = ['/heartbeat']

function isPublicPage(pathname: string): boolean {
  if (PUBLIC_PAGE_EXACT.has(pathname)) return true
  return PUBLIC_PAGE_PREFIXES.some(p => pathname === p || pathname.startsWith(p + '/'))
}

export default async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl

  if (isPublicPage(pathname)) return NextResponse.next()
  if (API_PUBLIC.some(p => pathname === p || pathname.startsWith(p + '/'))) return NextResponse.next()
  if (DEVICE_SUBPATHS_PUBLIC.some(p => pathname.endsWith(p))) return NextResponse.next()

  const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET })

  if (!token) {
    // API routes should return 401, not redirect
    if (pathname.startsWith('/api/')) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
    }
    // The assistant is shared as a link, so bring people back to it after they sign in.
    const login = pathname === '/assistant' ? '/login?redirect=/assistant' : '/login'
    return NextResponse.redirect(new URL(login, req.url))
  }

  // Role-based page guards (page routes only)
  if (!pathname.startsWith('/api/')) {
    const role = token.role as string | undefined

    // Employees must not reach HR-only pages
    if (role === 'employee') {
      const isHrRoute = HR_ONLY_PREFIXES.some(p => pathname === p || pathname.startsWith(p + '/'))
      if (isHrRoute) {
        return NextResponse.redirect(new URL('/portal', req.url))
      }
    }

    // HR admins landing directly on /portal → dashboard
    if (role === 'hr_admin' && (pathname === '/portal' || pathname.startsWith('/portal/'))) {
      return NextResponse.redirect(new URL('/dashboard', req.url))
    }
  }

  // Trial-expiry hard-lock removed along with the in-app billing page: plans are
  // now handled by contacting sales directly. The trial banner (AppLayout) still
  // shows remaining days when trial_ends_at is set.

  // Payroll step-up lock: the HR login here is shared by more than one person,
  // and only some of them should see salary/CTC data. Employees fetching their
  // OWN approved payslip go through this same API and must stay unaffected —
  // this gate only concerns the shared admin view of payroll data.
  if ((pathname === '/api/payroll' || pathname.startsWith('/api/payroll/')) && token.role !== 'employee') {
    const orgId = token.org_id as string | undefined
    const loginId = token.login_id as string | undefined
    if (!orgId || !loginId || !isPayrollUnlocked(req, orgId, loginId)) {
      return NextResponse.json({ success: false, error: 'Payroll access is locked', code: 'PAYROLL_LOCKED' }, { status: 403 })
    }
  }

  return NextResponse.next()
}

export const config = {
  // Exclude:
  //   - Next.js internals (_next/static, _next/image)
  //   - favicon.ico
  //   - Any path ending in a static asset extension (png/jpg/svg/webp/ico/font/etc.)
  //
  // Why the extension list: files in `public/` are served from the ROOT URL
  // (e.g. /lightmodelogo.png, not /public/lightmodelogo.png). The previous
  // `|public` exclusion did nothing because no request actually starts with
  // `/public`. Without this, the auth middleware would redirect logo / icon
  // PNG requests to /login, the browser would receive HTML in place of an
  // image, and <img> tags would fall back to their alt text.
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|gif|svg|webp|ico|avif|woff|woff2|ttf|otf|eot|map)$).*)',
  ],
}
