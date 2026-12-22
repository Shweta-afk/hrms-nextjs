// Run: node --test scripts/assistant/understand.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { understand, isEditRequest } from '../../src/lib/assistant/understand.ts'

const today = new Date('2026-12-22T00:00:00Z') // a Tuesday
const known = { people: ['Rahul Sharma', 'Rahul Verma', 'Priya Nair', 'May Thomas'], departments: ['Sales', 'IT', 'HR', 'Collections'] }
const ask = (q, prev) => understand(q, known, today, prev)

const INTENT = [
  ['How many people were present today?', 'attendance'], ['when did they log in today', 'attendance'],
  ['who came first', 'first_in'], ['Who logged in first today?', 'first_in'], ['who came last today', 'last_in'],
  ['who is late today', 'late'], ['who was late most this month', 'late'], ['who has not come in yet', 'not_in'],
  ["who didn't come yesterday", 'not_in'], ['who is absent today', 'not_in'], ['who is in the office right now', 'inside'],
  ['who is on leave today', 'on_leave'], ['how many leave requests are pending', 'pending_leave'],
  ['how many employees do we have', 'headcount'], ['when is the next holiday', 'holidays'],
  ['what is the payroll right now where is it standing', 'payroll'], ['which payroll has been run yet', 'payroll'],
  ['which payroll has not been run yet', 'payroll'], ["what about last month's payroll?", 'payroll'],
  ["what is Priya's salary", 'salary'], ['how many lines have been used', 'lines'],
  ['how many clients are working right now', 'clients'], ['what is the AI health check right now', 'health'],
  ['is samvadx healthy today', 'health'], ['Is SamvadX health ok', 'health'], ['how many ai calls were made today', 'ai_calls'],
  ['how many calls were made yesterday', 'calls'], ['how many agents are online', 'agents'],
  ['aaj kitne log aaye', 'attendance'], ['is the biometric device online', 'devices'],
  ['How are the AI calls going today?', 'ai_calls'], ['is Priya in today', 'attendance'],
  ['when did the last person come in', 'last_in'], ['how many staff came today', 'attendance'],
]
for (const [q, want] of INTENT) test(q, () => assert.equal(ask(q).understood?.intent, want))

test('dates', () => {
  const r = (q) => { const u = ask(q).understood; return [u.range.from, u.range.to] }
  assert.deepEqual(r('present yesterday'), ['2026-12-21', '2026-12-21'])
  assert.deepEqual(r('present on 5 december'), ['2026-12-05', '2026-12-05'])
  assert.deepEqual(r('present on dec 25'), ['2025-12-25', '2025-12-25'])
  assert.deepEqual(r('present on 21/12/2026'), ['2026-12-21', '2026-12-21'])
  assert.deepEqual(r('present on monday'), ['2026-12-21', '2026-12-21'])
  assert.deepEqual(r('who was present this week'), ['2026-12-21', '2026-12-22'])
  assert.deepEqual(r('late last month'), ['2026-11-01', '2026-11-30'])
  assert.deepEqual(ask('november payroll').understood?.month, { year: 2026, month: 11 })
  assert.deepEqual(ask("last month's payroll").understood?.month, { year: 2026, month: 11 })
  assert.equal(ask('may i know who is present').understood?.month, undefined)
})
test('tomorrow', () => assert.equal(ask('who is on leave tomorrow').understood.range.from, '2026-12-23'))
test('people', () => {
  assert.deepEqual(ask('is rahul in').people, ['Rahul Sharma', 'Rahul Verma'])
  assert.deepEqual(ask("rahul sharma's attendance").people, ['Rahul Sharma'])
})
test('departments', () => {
  assert.equal(ask('who is present in Sales today').understood?.department, 'Sales')
  assert.equal(ask('is it a holiday').understood?.department, undefined)
  assert.equal(ask('who is present in the IT team').understood?.department, 'IT')
})
test('follow-ups', () => {
  const a = ask('who is late today').understood
  const b = ask('and yesterday?', a).understood
  assert.deepEqual([b.intent, b.range.from], ['late', '2026-12-21'])
  assert.deepEqual([ask('what about sales', b).understood.intent, ask('what about sales', b).understood.department], ['late', 'Sales'])
  assert.equal(ask('what about priya', a).understood.person, 'Priya Nair')
})
test('a new subject does not inherit the old topic', () => {
  const pending = ask('how many leave requests are pending').understood
  assert.equal(ask('is priya in today', pending).understood.intent, 'attendance')
  assert.equal(ask('tell me a joke', pending).understood, null)
})
test('edits are refused, questions about past edits are not', () => {
  for (const q of ['run payroll for december', 'Please approve his leave', 'can you mark Priya present', 'delete rahul']) assert.ok(isEditRequest(q), q)
  for (const q of ['which payroll has been run', 'how many leaves were approved', 'can you tell me who is late', 'who is present']) assert.ok(!isEditRequest(q), q)
})
test('nonsense is not guessed', () => assert.equal(ask('tell me a joke').understood, null))
