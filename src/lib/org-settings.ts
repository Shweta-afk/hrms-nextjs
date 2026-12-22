/**
 * What of `organisation.settings` may leave or enter through the settings API.
 *
 * The settings JSON mixes ordinary configuration with access-control data
 * (the payroll step-up password hash, who may use the assistant). Any handler
 * that returns settings must go through `visibleSettings`, and any handler that
 * merges a request body into them must refuse `PROTECTED_SETTINGS_KEYS`.
 */

type JsonRecord = Record<string, unknown>

/**
 * Access-control keys: never sent to a browser and never writable through the
 * settings API, whatever the role. Each has its own dedicated writer
 * (payroll_access → src/lib/payroll-lock.ts).
 */
export const PROTECTED_SETTINGS_KEYS: readonly string[] = ['payroll_access', 'assistant_access']

/**
 * The only keys a non-HR login receives. An allow-list, so a newly added
 * setting stays private until an employee page needs it.
 */
const EMPLOYEE_SETTINGS_KEYS: readonly string[] = [
  // /portal/policy
  'leave_policy_text', 'attendance_policy_text',
  // /payslip — company header on the printed payslip
  'company_name', 'logo_url', 'address', 'gst_number', 'tan_number', 'phone',
]

/** The part of the org's settings that a login with this role may see. */
export function visibleSettings(settings: unknown, role: string | undefined): JsonRecord {
  const entries = Object.entries((settings ?? {}) as JsonRecord)
  return Object.fromEntries(
    entries.filter(([key]) =>
      !PROTECTED_SETTINGS_KEYS.includes(key) &&
      (role === 'hr_admin' || EMPLOYEE_SETTINGS_KEYS.includes(key))
    )
  )
}
