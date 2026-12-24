#!/usr/bin/env node
/**
 * Christmas mode — SPEC §6 "Christmas mode". No network, no dependencies.
 *
 * Checks the streak and maintenance maths with closed days, then boots the API
 * with a temp DATA_DIR: every way of logging is refused for 24–27 December,
 * nothing on those days reaches a stat, other days and other accounts are
 * untouched, and switching it off brings everything back.
 *
 *   node qa/xmas-mode-test.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { addDays, computeAdaptiveTdee, computeOverallStats, computeStreaks } from '../server/lib/metrics.js'
import { storeServings } from '../server/lib/cronometer.js'

let pass = 0
let fail = 0
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`) } else { fail++; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
const eq = (name, a, e) => ok(name, JSON.stringify(a) === JSON.stringify(e), `expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`)

/* ---------- pure maths ---------- */
const closed = (d) => d >= '2026-12-24' && d <= '2026-12-27'
eq('streak carries over the closed days', computeStreaks(['2026-12-22', '2026-12-23', '2026-12-28', '2026-12-29'], '2026-12-29', closed), { streak: 4, longest: 4 })
eq('streak is held during them, and an entry on one adds nothing', computeStreaks(['2026-12-22', '2026-12-23', '2026-12-24'], '2026-12-26', closed), { streak: 2, longest: 2 })
eq('streak still waits for today right after them', computeStreaks(['2026-12-22', '2026-12-23'], '2026-12-28', closed), { streak: 2, longest: 2 })
eq('a real gap still breaks it', computeStreaks(['2026-12-22', '2026-12-28'], '2026-12-28', closed), { streak: 1, longest: 1 })
eq('without closed days the gap breaks it', computeStreaks(['2026-12-22', '2026-12-23', '2026-12-28'], '2026-12-28'), { streak: 1, longest: 2 })
eq('adherence ignores closed days', computeOverallStats([{ date: '2026-12-23', weightKg: 70 }, { date: '2026-12-28', weightKg: 70 }], {}, '2026-12-28', closed).adherence, 1)

// Steady 70 kg on 2500 kcal, then 1.5 kg heavier after four unlogged days.
const days = Array.from({ length: 28 }, (_, i) => addDays('2026-12-08', i)) // to 2027-01-04
const intake = days.map((day) => ({ day, kcal: closed(day) ? 6000 : 2500 }))
const weights = days.map((date) => ({ date, weightKg: date > '2026-12-27' ? 71.5 : closed(date) ? 73 : 70 }))
const t = computeAdaptiveTdee(intake, weights, '2027-01-05', { closed })
eq('maintenance: closed days are out of food, weigh-ins and window', [t.kcal, t.avgIntakeKcal, t.weightSlopeKgPerWeek, t.loggedDays, t.weighIns, t.windowDays, t.confidence], [2500, 2500, 0, 24, 24, 24, 'high'])

/* ---------- API ---------- */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const port = 26000 + Math.floor(Math.random() * 2000)
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'healthlog-xmasmode-qa-'))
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
  return { status: res.status, json: await res.json().catch(() => null) }
}
async function register(email) {
  const invite = spawnSync(process.execPath, [path.join(ROOT, 'server', 'cli.js'), 'invite', 'create'], { env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8' }).stdout.trim()
  return (await api('POST', '/api/auth/register', { body: { email, password: 'christmas-pass-123', inviteCode: invite } })).json.token
}
const meal = (day, kcal = 2000) => ({ day, name: 'Food', kcal, proteinG: 100, carbsG: 200, fatG: 60 })

async function main() {
  const deadline = Date.now() + 20000
  for (;;) {
    if (server.exitCode !== null) throw new Error(`server exited\n${serverLog}`)
    try { if ((await fetch(`${BASE}/api/health`)).ok) break } catch { /* not up */ }
    if (Date.now() > deadline) throw new Error(`server did not start\n${serverLog}`)
    await sleep(100)
  }
  const T = await register('sam@example.com')
  const P = await register('partner@example.com')

  // Logged before the switch goes on, including on the 24th itself.
  for (const day of ['2026-12-22', '2026-12-23']) await api('POST', '/api/meals', { token: T, body: meal(day) })
  const eveMeal = (await api('POST', '/api/meals', { token: T, body: meal('2026-12-24', 303) })).json.meal
  for (const [date, weightKg] of [['2026-12-22', 70.7], ['2026-12-23', 71.2]]) await api('POST', '/api/weights', { token: T, body: { date, weightKg } })
  const eveWeight = (await api('POST', '/api/weights', { token: T, body: { date: '2026-12-24', weightKg: 75 } })).json.entry
  const db = new DatabaseSync(path.join(dataDir, 'healthlog.db'))
  const uid = db.prepare("SELECT id FROM users WHERE email = 'sam@example.com'").get().id
  for (const [day, steps] of [['2026-12-23', 10000], ['2026-12-25', 100], ['2026-12-28', 12000]]) {
    db.prepare("INSERT INTO daily_activity (user_id, day, steps, total_kcal, source, synced_at) VALUES (?, ?, ?, 2500, 'garmin', '2026-12-28T00:00:00Z')").run(uid, day, steps)
  }
  db.close()

  let r = await api('GET', '/api/profile', { token: T })
  eq('off by default, dates in the profile', r.json.profile.xmas, { on: false, from: '2026-12-24', to: '2026-12-27' })
  r = await api('GET', '/api/dashboard?day=2026-12-24&days=7', { token: T })
  eq('off: the 24th counts', [r.json.metrics.intake.kcal, r.json.metrics.currentWeightKg, r.json.metrics.streakDays], [303, 75, 3])

  eq('xmasMode must be a boolean', (await api('PUT', '/api/profile', { token: T, body: { xmasMode: 'yes' } })).status, 400)
  r = await api('PUT', '/api/profile', { token: T, body: { xmasMode: true } })
  eq('switched on', [r.status, r.json.profile.xmas.on], [200, true])

  /* nothing can be logged */
  for (const day of ['2026-12-24', '2026-12-25', '2026-12-27']) {
    eq(`meal on ${day} refused`, (await api('POST', '/api/meals', { token: T, body: meal(day) })).status, 409)
    eq(`weigh-in on ${day} refused`, (await api('POST', '/api/weights', { token: T, body: { date: day, weightKg: 72 } })).status, 409)
  }
  r = await api('POST', '/api/chat', { token: T, body: { message: 'mince pies', day: '2026-12-25', save: false } })
  eq('chat refused, with a reason', [r.status, /Christmas mode/.test(r.json.error)], [409, true])
  eq('chat left no message behind', (await api('GET', '/api/chat/messages', { token: T })).json.messages.length, 0)
  const workout = (day) => api('PUT', '/api/lifting/workouts/xmas-workout-1', { token: T, body: { day, sets: [] } })
  eq('workout refused', (await workout('2026-12-26')).status, 409)
  eq('editing a meal on a closed day refused', (await api('PUT', `/api/meals/${eveMeal.id}`, { token: T, body: { kcal: 1 } })).status, 409)
  eq('editing a weigh-in on a closed day refused', (await api('PUT', `/api/weights/${eveWeight.id}`, { token: T, body: { weightKg: 70 } })).status, 409)
  const other = (await api('GET', '/api/weights?from=2026-12-23&to=2026-12-23', { token: T })).json.entries[0]
  eq('moving a weigh-in onto a closed day refused', (await api('PUT', `/api/weights/${other.id}`, { token: T, body: { date: '2026-12-25' } })).status, 409)
  r = await api('POST', '/api/import/food-csv/commit', { token: T, body: { csv: 'name,kcal,date\nTurkey,900,2026-12-25\nToast,200,2026-12-21\n', mapping: { name: 'name', kcal: 'kcal', date: 'date' } } })
  eq('CSV import skips closed days', [r.json.imported, r.json.skipped], [1, 1])
  r = await api('POST', '/api/import/weight-json', { token: T, body: { entries: [{ date: '2026-12-25', weightKg: 72 }, { date: '2026-12-21', weightKg: 70.9 }] } })
  eq('weight import skips closed days', [r.status, r.json.imported?.entries, r.json.skipped?.entries], [200, 1, 1])

  // A partner's meal from Christmas Day cannot be added to it either.
  await api('PUT', '/api/partner', { token: T, body: { email: 'partner@example.com' } })
  await api('PUT', '/api/partner', { token: P, body: { email: 'sam@example.com' } })
  r = await api('POST', '/api/meals', { token: P, body: meal('2026-12-25', 1500) })
  eq('the other account can still log', r.status, 201)
  await api('POST', `/api/meals/${r.json.meal.id}/share`, { token: P })
  const share = (await api('GET', '/api/shared-meals', { token: T })).json.shares[0]
  eq('accepting a shared meal refused', (await api('POST', `/api/shared-meals/${share.id}/accept`, { token: T, body: {} })).status, 409)

  /* nothing counts */
  r = await api('GET', '/api/dashboard?day=2026-12-24&days=7', { token: T })
  eq('today on the 24th: nothing', [r.json.metrics.intake.kcal, r.json.metrics.currentWeightKg, r.json.metrics.streakDays], [0, 71.2, 3])
  for (const day of ['2026-12-28', '2026-12-29']) {
    eq(`logging works again on ${day}`, [(await api('POST', '/api/meals', { token: T, body: meal(day) })).status, (await api('POST', '/api/weights', { token: T, body: { date: day, weightKg: 71 } })).status], [201, 201])
  }
  eq('workouts work again', (await workout('2026-12-28')).status, 201)
  r = await api('GET', '/api/dashboard?day=2026-12-29&days=10', { token: T })
  const m = r.json.metrics
  eq('streak runs across: 21-23 and 28-29', [m.streakDays, m.bestStreakDays, m.adherence], [5, 5, 1])
  eq('closed days flagged and empty in the history', m.intakeHistory.filter((d) => d.xmas).map((d) => [d.day, d.kcal]), [['2026-12-24', 0], ['2026-12-25', 0], ['2026-12-26', 0], ['2026-12-27', 0]])
  eq('maintenance estimate leaves them out', [m.adaptiveTdee.windowDays, m.adaptiveTdee.weighIns, m.adaptiveTdee.watchDays], [24, 4, 2])
  eq('average steps leave them out', m.activity.avgSteps7d, 11000)
  r = await api('GET', '/api/insights?from=2026-12-20&to=2026-12-29', { token: T })
  const seen = ['days', 'intake', 'weights'].map((k) => r.json[k].map((d) => d.day))
  ok('insights leave them out', seen.every((list) => list.length && !list.some(closed)), JSON.stringify(seen))

  // A Cronometer sync over the break stores its other days only, and drops nothing already there.
  const store = new DatabaseSync(path.join(dataDir, 'healthlog.db'))
  const add = store.prepare("INSERT INTO meals (id, user_id, eaten_at, day, name, kcal, protein_g, carbs_g, fat_g, source) VALUES (?, ?, ?, ?, 'Old', 100, 0, 0, 0, 'cronometer')")
  for (const day of ['2026-12-24', '2026-12-29']) add.run(`cron-${day}`, uid, `${day}T12:00:00.000Z`, day)
  const csv = 'Day,Group,Food Name,Amount,Energy (kcal)\n2026-12-25,Dinner,Pudding,1 slice,500\n2026-12-29,Dinner,Soup,1 bowl,300\n'
  const synced = storeServings(store, uid, '2026-12-23', '2026-12-29', csv)
  eq('Cronometer sync', [synced.meals, synced.replaced], [1, 1])
  eq('Cronometer: closed days untouched', store.prepare("SELECT day, name FROM meals WHERE user_id = ? AND source = 'cronometer' ORDER BY day").all(uid).map((x) => `${x.day} ${x.name}`), ['2026-12-24 Old', '2026-12-29 Dinner'])
  store.exec("DELETE FROM meals WHERE source = 'cronometer'")
  store.close()

  /* nothing is lost */
  eq('the earlier meal is still listed', (await api('GET', '/api/meals?day=2026-12-24', { token: T })).json.meals.length, 1)
  eq('the earlier weigh-in is still listed', (await api('GET', '/api/weights?from=2026-12-24&to=2026-12-24', { token: T })).json.entries.length, 1)
  await api('PUT', '/api/profile', { token: T, body: { xmasMode: false } })
  r = await api('GET', '/api/dashboard?day=2026-12-24&days=7', { token: T })
  eq('switched off: the 24th counts again', [r.json.metrics.intake.kcal, r.json.metrics.streakDays], [303, 4])
  eq('switched off: logging works', (await api('POST', '/api/meals', { token: T, body: meal('2026-12-25') })).status, 201)
}

try {
  await main()
} catch (err) {
  fail++
  console.log(`FAIL  crashed — ${err.stack}`)
} finally {
  server.kill()
  await new Promise((r) => (server.exitCode !== null ? r() : server.once('exit', r)))
  fs.rmSync(dataDir, { recursive: true, force: true })
}
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
