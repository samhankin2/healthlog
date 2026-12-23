#!/usr/bin/env node
/**
 * Christmas list API test — no network, no dependencies.
 *
 * Boots `server/index.js` on a random port with a temp DATA_DIR and checks
 * SPEC §6 "Christmas list": two phones syncing, hostile input to an endpoint
 * that needs no sign-in, and that none of it reaches the database.
 *
 *   node qa/xmas-api-test.mjs
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'healthlog-xmas-qa-'))
const LIST = path.join(dataDir, 'xmas.json')

let pass = 0
let fail = 0
function ok(name, cond, detail = '') {
  cond ? pass++ : fail++
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !detail ? '' : ` — ${detail}`}`)
}
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)

let server
let base
let log = ''
async function boot(extra = {}) {
  const port = 24000 + Math.floor(Math.random() * 2000)
  base = `http://127.0.0.1:${port}`
  server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, AI_MOCK: '1', OPENCODE_API_KEY: '', DIST_DIR: '', BACKUPS: 'off', XMAS_CLOSES: '2999-01-01', ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.on('data', (b) => (log += b))
  server.stderr.on('data', (b) => (log += b))
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('server did not start')
}
const stop = () => new Promise((r) => { server.once('exit', r); server.kill() })

async function call(method, route, body, headers = {}) {
  const res = await fetch(base + route, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) }
}
let n = 0
const opId = () => `op${String(++n).padStart(8, '0')}`
const send = (...ops) => call('POST', '/api/xmas', { ops: ops.map((op) => ({ id: opId(), ...op })) })
const set = (task, fields) => ({ op: 'set', task, fields })
const items = async () => (await call('GET', '/api/xmas')).json.items

/** Every row of every table, so any write at all shows up. */
function databaseDump() {
  const db = new DatabaseSync(path.join(dataDir, 'healthlog.db'), { readOnly: true })
  const objects = db.prepare('SELECT name, type, sql FROM sqlite_master ORDER BY name').all()
  const data = objects.filter((o) => o.type === 'table').map((o) => [o.name, db.prepare(`SELECT * FROM "${o.name}"`).all()])
  db.close()
  return JSON.stringify([objects, data])
}

async function run() {
  await boot()
  const before = databaseDump()

  /* ---------- two phones ---------- */
  let r = await call('GET', '/api/xmas')
  eq('starts empty, no sign-in needed', [r.status, r.json.items], [200, {}])
  r = await send(set('e2', { done: true }), set('d5', { time: '08:15' }))
  const rev = r.json.rev
  eq('ticks and edits are shared', await items(), { e2: { done: true }, d5: { time: '08:15' } })
  eq('nothing new: a short answer', (await call('GET', `/api/xmas?rev=${rev}`)).json, { ok: true, rev, same: true })
  await Promise.all([send(set('d5', { done: true })), send(set('d5', { note: 'Taste one' }))])
  eq('two phones on one task both land', (await items()).d5, { time: '08:15', done: true, note: 'Taste one' })
  await send(set('uabc123', { section: 'day', title: 'Ring Nan', time: '10:00', note: '', order: 5 }))
  eq('added task', (await items()).uabc123.title, 'Ring Nan')
  await send(set('uabc123', { deleted: true }))
  await send(set('uabc123', { done: true, title: 'Back again' }))
  eq('deleted stays deleted', (await items()).uabc123, { deleted: true })
  const retry = { ops: [{ id: opId(), op: 'reset', mode: 'ticks' }] }
  await call('POST', '/api/xmas', retry)
  eq('reset ticks keeps edits', await items(), { d5: { time: '08:15', note: 'Taste one' }, uabc123: { deleted: true } })
  await send(set('e1', { done: true }))
  await call('POST', '/api/xmas', retry)
  eq('a resent op is applied once', (await items()).e1, { done: true })
  await stop()
  await boot()
  eq('survives a restart', (await items()).e1, { done: true })
  await send({ op: 'reset', mode: 'all' })
  eq('reset all clears everything', await items(), {})

  /* ---------- hostile input ---------- */
  await send(
    set('../../healthlog.db', { done: true }), set('__proto__', { done: true }), set('constructor', { done: true }),
    set("e1'; DROP TABLE users; --", { done: true }), set({ a: 1 }, { done: true }), set('e1', null), set('e1', 'done'),
    set('e3', { done: 'yes', section: 'admin', time: '25:99', order: -1, title: 42, evil: 1, __proto__: { x: 1 } }),
    { op: 'drop' }, null, 7,
  )
  eq('junk is dropped', await items(), {})
  const nasty = "<img src=x onerror=alert(1)>'; DROP TABLE users; -- $(reboot) `id`"
  await send(set('e1', { title: nasty }))
  eq('nasty text is stored as plain text', (await items()).e1.title, nasty)
  await send(set('e1', { title: 'x'.repeat(5000), note: 'y'.repeat(5000) }))
  eq('long text is cut', [(await items()).e1.title.length, (await items()).e1.note.length], [200, 500])
  eq('not JSON', (await call('POST', '/api/xmas', '{oops')).status, 400)
  eq('no ops', (await call('POST', '/api/xmas', {})).status, 400)
  eq('oversized body', (await call('POST', '/api/xmas', { ops: ['z'.repeat(70 * 1024)] })).status, 400)
  eq('only GET and POST', [(await call('PUT', '/api/xmas', {})).status, (await call('DELETE', '/api/xmas')).status, (await call('GET', '/api/xmas/healthlog.db')).status], [404, 404, 404])

  await send({ op: 'reset', mode: 'all' })
  const big = (i) => set(`u${i}`, { section: 'eve', title: '\u{1F384}'.repeat(100), note: '\u{1F384}'.repeat(250) })
  for (let i = 0; i < 300; i += 25) await send(...Array.from({ length: 25 }, (_, k) => big(i + k)))
  ok('cannot fill the disk', fs.statSync(LIST).size <= 128 * 1024, `${fs.statSync(LIST).size} bytes`)
  ok('cannot add endless tasks', Object.keys(await items()).length <= 200)
  r = await send({ op: 'reset', mode: 'all' })
  eq('a full list can still be reset', [r.status, r.json.items], [200, {}])

  /* ---------- walls ---------- */
  eq('everything else still needs a sign-in', (await Promise.all(['/api/dashboard', '/api/meals?date=2026-12-25', '/api/laneway/state', '/api/planner/week'].map((p) => call('GET', p)))).map((x) => x.status), [401, 401, 401, 401])
  eq('only our site may call it from a browser', [
    (await call('GET', '/api/xmas', undefined, { origin: 'https://samhankin2.github.io' })).headers.get('access-control-allow-origin'),
    (await call('GET', '/api/xmas', undefined, { origin: 'https://evil.example' })).headers.get('access-control-allow-origin'),
  ], ['https://samhankin2.github.io', null])
  let limited = 0
  for (let i = 0; i < 230; i++) if ((await call('POST', '/api/xmas', { ops: [] }, { 'x-forwarded-for': '203.0.113.9' })).status === 429) limited++
  ok('writes are rate limited', limited > 0)
  ok('the database is untouched, row for row', databaseDump() === before)
  eq('xmas.json is the only new file', fs.readdirSync(dataDir).filter((f) => !f.startsWith('healthlog.db')), ['xmas.json'])
  ok('the route does not import the database', !/from '.*db\.js'|node:sqlite|child_process/.test(fs.readFileSync(path.join(ROOT, 'server/routes/xmas.js'), 'utf8')))

  await stop()
  fs.writeFileSync(LIST, '{half a fi')
  await boot()
  eq('a damaged file starts again', [(await call('GET', '/api/xmas')).status, await items()], [200, {}])
  await stop()
  await boot({ XMAS_CLOSES: '2020-01-01' })
  eq('closes itself after Christmas', [(await call('GET', '/api/xmas')).status, (await send(set('e1', { done: true }))).status], [410, 410])
}

try {
  await run()
} catch (err) {
  fail++
  console.log(`FAIL  crashed — ${err.stack}\n${log.slice(-3000)}`)
} finally {
  server.kill()
  fs.rmSync(dataDir, { recursive: true, force: true })
}
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
