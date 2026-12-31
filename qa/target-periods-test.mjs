#!/usr/bin/env node
/**
 * Target periods — SPEC §6 "Target periods". No network, no dependencies.
 *
 * Unit-checks server/lib/targets.js, then boots the API with a temp DATA_DIR
 * and checks the routes, overlap rules, and that the dashboard scores each day
 * against the target it had (history untouched by a forward-dated period).
 *
 *   node qa/target-periods-test.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findOverlap, periodForDay, targetsForDay } from '../server/lib/targets.js'

let pass = 0
let fail = 0
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`) } else { fail++; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
const eq = (name, a, e) => ok(name, JSON.stringify(a) === JSON.stringify(e), `expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`)

/* ---------- pure helpers ---------- */
const profile = { kcalTarget: 2700, proteinG: 165, carbG: 315, fatG: 90 }
const periods = [
  { id: 'a', startDate: '2026-12-20', endDate: '2027-01-31', kcalTarget: 2400, proteinG: 180, carbG: null, fatG: null },
  { id: 'b', startDate: '2027-03-01', endDate: null, kcalTarget: 3000, proteinG: null, carbG: null, fatG: null },
]
eq('before any period: profile target', targetsForDay(periods, profile, '2026-12-19'), { ...profile, periodId: null })
eq('first day of period', targetsForDay(periods, profile, '2026-12-20').kcalTarget, 2400)
eq('last day of period is inclusive', targetsForDay(periods, profile, '2027-01-31').kcalTarget, 2400)
eq('day after period: back to profile', targetsForDay(periods, profile, '2027-02-01').kcalTarget, 2700)
eq('blank macros fall back to profile', targetsForDay(periods, profile, '2027-01-01'), { kcalTarget: 2400, proteinG: 180, carbG: 315, fatG: 90, periodId: 'a' })
eq('open-ended period runs on', periodForDay(periods, '2030-01-01')?.id, 'b')
ok('overlap at the edge is caught', findOverlap(periods, '2027-01-31', '2027-02-10')?.id === 'a')
ok('adjacent range is not an overlap', findOverlap(periods, '2027-02-01', '2027-02-28') === null)
ok('overlap with open-ended period', findOverlap(periods, '2028-01-01', null)?.id === 'b')
ok('an edit does not clash with itself', findOverlap(periods, '2026-12-21', '2027-01-31', 'a') === null)

/* ---------- API ---------- */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const port = 24000 + Math.floor(Math.random() * 2000)
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'healthlog-targets-qa-'))
const BASE = `http://127.0.0.1:${port}`
const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, AI_MOCK: '1', OPENCODE_API_KEY: '', DIST_DIR: '', BACKUPS: 'off', RATE_LIMIT: 'off' }
let serverLog = ''
const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
server.stdout.on('data', (b) => (serverLog += b))
server.stderr.on('data', (b) => (serverLog += b))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function api(method, route, { token, body } = {}) {
  const headers = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(BASE + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* not JSON */ }
  return { status: res.status, json }
}

async function main() {
  const deadline = Date.now() + 20000
  for (;;) {
    if (server.exitCode !== null) throw new Error(`server exited\n${serverLog}`)
    try { if ((await fetch(`${BASE}/api/health`)).ok) break } catch { /* not up */ }
    if (Date.now() > deadline) throw new Error(`server did not start\n${serverLog}`)
    await sleep(100)
  }
  const invite = spawnSync(process.execPath, [path.join(ROOT, 'server', 'cli.js'), 'invite', 'create'], { env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8' }).stdout.trim()
  const reg = await api('POST', '/api/auth/register', { body: { email: 'targets@example.com', password: 'targets-pass-123', inviteCode: invite } })
  const T = reg.json?.token
  ok('registered', Boolean(T), JSON.stringify(reg.json))
  await api('PUT', '/api/profile', { token: T, body: { kcalTarget: 2700, proteinG: 165, carbG: 315, fatG: 90 } })

  const TODAY = '2026-12-19'
  for (const day of ['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']) {
    await api('POST', '/api/meals', { token: T, body: { day, name: 'Food', kcal: 2500, proteinG: 150, carbsG: 300, fatG: 80 } })
  }

  let r = await api('POST', '/api/target-periods', { token: T, body: { startDate: '2026-12-20', endDate: '2027-01-31', kcalTarget: 2400, note: 'Summer cut' } })
  eq('POST -> 201', r.status, 201)
  const id = r.json?.period?.id
  eq('period saved', { k: r.json?.period?.kcalTarget, e: r.json?.period?.endDate, p: r.json?.period?.proteinG }, { k: 2400, e: '2027-01-31', p: null })

  r = await api('POST', '/api/target-periods', { token: T, body: { startDate: '2027-01-15', kcalTarget: 2000 } })
  eq('overlapping POST -> 409', r.status, 409)
  r = await api('POST', '/api/target-periods', { token: T, body: { startDate: '2027-02-01', endDate: '2027-01-01', kcalTarget: 2000 } })
  eq('end before start -> 400', r.status, 400)
  r = await api('POST', '/api/target-periods', { token: T, body: { startDate: '2027-02-01' } })
  eq('missing kcalTarget -> 400', r.status, 400)

  // Dashboard on the day before: today is still the profile target; history keeps it.
  r = await api('GET', `/api/dashboard?day=${TODAY}&days=7`, { token: T })
  const m = r.json?.metrics
  eq('today before the period: profile target', m?.intake?.kcalTarget, 2700)
  eq('next period announced', m?.intake?.nextTargetPeriod?.id, id)
  ok('past days keep the profile target', m?.intakeHistory?.every((d) => d.kcalTarget === 2700 && d.targetPeriodId === null))

  r = await api('GET', '/api/dashboard?day=2026-12-21&days=7', { token: T })
  const m2 = r.json?.metrics
  eq('inside the period: period target', m2?.intake?.kcalTarget, 2400)
  eq('macros fall back to the profile', m2?.intake?.proteinTargetG, 165)
  eq('active period reported', m2?.intake?.targetPeriod?.id, id)
  const byDay = Object.fromEntries((m2?.intakeHistory ?? []).map((d) => [d.day, d]))
  eq('history: day before still 2700', byDay['2026-12-19']?.kcalTarget, 2700)
  eq('history: first period day 2400', byDay['2026-12-20']?.kcalTarget, 2400)
  eq('history: period day tagged', byDay['2026-12-20']?.targetPeriodId, id)
  eq('TDEE card shows today\'s target', m2?.adaptiveTdee?.kcalTarget, 2400)

  r = await api('PUT', `/api/target-periods/${id}`, { token: T, body: { endDate: null, kcalTarget: 2300 } })
  eq('PUT -> 200, open-ended', [r.status, r.json?.period?.endDate, r.json?.period?.kcalTarget], [200, null, 2300])
  r = await api('POST', '/api/target-periods', { token: T, body: { startDate: '2027-06-01', kcalTarget: 2900 } })
  eq('open-ended period blocks later ones', r.status, 409)

  r = await api('GET', '/api/target-periods', { token: T })
  eq('GET lists one', r.json?.periods?.length, 1)

  // Another user cannot see or touch it.
  const invite2 = spawnSync(process.execPath, [path.join(ROOT, 'server', 'cli.js'), 'invite', 'create'], { env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8' }).stdout.trim()
  const T2 = (await api('POST', '/api/auth/register', { body: { email: 'other@example.com', password: 'other-pass-123', inviteCode: invite2 } })).json?.token
  eq('other user: empty list', (await api('GET', '/api/target-periods', { token: T2 })).json?.periods, [])
  eq('other user: cannot delete', (await api('DELETE', `/api/target-periods/${id}`, { token: T2 })).status, 404)

  r = await api('DELETE', `/api/target-periods/${id}`, { token: T })
  eq('DELETE -> 200', r.status, 200)
  r = await api('GET', '/api/dashboard?day=2026-12-21&days=7', { token: T })
  eq('after delete: profile target again', r.json?.metrics?.intake?.kcalTarget, 2700)
}

try {
  await main()
} catch (err) {
  fail++
  console.log(`FAIL  crashed — ${err.stack}`)
} finally {
  server.kill()
  if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once('exit', r)) // Windows holds the database until then
  fs.rmSync(dataDir, { recursive: true, force: true })
}
console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
