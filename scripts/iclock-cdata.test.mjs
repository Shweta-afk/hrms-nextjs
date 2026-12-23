// Run: node --test scripts/iclock-cdata.test.mjs
// Calls the real route handler against a fake Prisma client; no database needed.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { Prisma } from '@prisma/client'

registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith('@/')) return next(new URL(`../src/${spec.slice(2)}.ts`, import.meta.url).href, ctx)
    if (spec === 'next/server') return next('next/server.js', ctx)
    return next(spec, ctx)
  },
})

const down = () => new Prisma.PrismaClientInitializationError("Can't reach database server", 'test', 'P1001')
const badRow = () => new Prisma.PrismaClientKnownRequestError('value too long', { code: 'P2000', clientVersion: 'test' })

let logs, records, fail
const run = (name, fn) => async (args) => {
  if (fail[name]) throw fail[name]()
  return fn(args)
}
globalThis.prisma = {
  device: {
    findFirst: run('device', ({ where }) =>
      where.serial_no === 'SN1' ? { id: 'd1', org_id: 'o1', name: 'Gate', timezone: 'Asia/Kolkata' } : null),
    update: async () => ({}),
  },
  organisation: { findUnique: async () => ({ settings: {} }) },
  employee: { findMany: async () => ['E1', 'E2'].map(c => ({ id: c, emp_code: c, essl_device_id: null })) },
  punchLog: {
    findMany: async () => logs,
    createMany: run('logs', ({ data }) => { logs.push(...data) }),
  },
  attendanceRecord: {
    findMany: async () => [],
    upsert: async ({ create }) => {
      if (fail.upsertFor === create.employee_id) throw down()
      records.set(create.employee_id, create)
    },
  },
}

const { POST } = await import('../src/app/iclock/cdata/route.ts')
const { NextRequest } = await import('next/server.js')

const FORM = new URLSearchParams({ data: 'E1\t2026-12-23 08:55:00\t0\nE2\t2026-12-23 08:56:00\t0' })
const send = (sn = 'SN1', body = FORM) => POST(new NextRequest(`http://localhost/iclock/cdata?SN=${sn}&table=ATTLOG`, {
  method: 'POST',
  body,
}))

beforeEach(() => { logs = []; records = new Map(); fail = {} })

test('saved punches are acknowledged', async () => {
  const res = await send()
  assert.equal(res.status, 200)
  assert.equal(await res.text(), 'OK: 2')
  assert.equal(logs.length, 2)
  assert.equal(records.size, 2)
})

test('database down at device lookup → 503', async () => {
  fail.device = down
  assert.equal((await send()).status, 503)
})

test('database down while saving logs → 503', async () => {
  fail.logs = down
  assert.equal((await send()).status, 503)
  assert.equal(records.size, 0)
})

test('one attendance save fails → 503, and the retry completes without duplicate logs', async () => {
  fail.upsertFor = 'E1'
  assert.equal((await send()).status, 503)
  assert.deepEqual([...records.keys()], ['E2'])
  fail = {}
  assert.equal((await send()).status, 200)
  assert.equal(records.size, 2)
  assert.equal(logs.length, 2)
})

test('bad data is not retried forever', async () => {
  fail.logs = badRow
  assert.equal((await send()).status, 200)
})

test('unregistered device must keep its punches', async () => {
  assert.equal((await send('OTHER')).status, 503)
})

test('raw tab-separated body, as devices send it, is saved', async () => {
  const res = await send('SN1', 'E1\t2026-12-23 08:55:00\t0\t1\nE2\t2026-12-23 08:56:00\t0\t1\n')
  assert.equal(await res.text(), 'OK: 2')
  assert.equal(logs.length, 2)
})
