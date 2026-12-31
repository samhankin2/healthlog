#!/usr/bin/env node
/**
 * Laneway API test — no network, no dependencies.
 *
 * Boots `server/index.js` on a random port with a temp DATA_DIR, a fake
 * Nominatim (GEOCODE_URL) and two linked partners, then walks SPEC §6
 * "Laneway": the list, sits, our calendar and the meal plan's "out" nights,
 * ideas from Instagram / Gmail, swipe to decide, accounts, scoping.
 *
 *   node qa/laneway-api-test.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const SERVER = path.join(ROOT, 'server', 'index.js')
const CLI = path.join(ROOT, 'server', 'cli.js')

let pass = 0
let fail = 0
function ok(name, cond, detail = '') {
  if (cond) {
    pass++
    console.log(`PASS  ${name}`)
  } else {
    fail++
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)

/* ---------- a fake Nominatim: knows two places, counts questions ---------- */
let geoAsks = 0
const geo = http.createServer((req, res) => {
  geoAsks++
  const q = new URL(req.url, 'http://x').searchParams.get('q') ?? ''
  const rows = /lune/i.test(q)
    ? [{ lat: '-37.7987', lon: '144.9784', display_name: 'Lune, Rose St, Fitzroy' }]
    : /sydney rd.*brunswick|brunswick/i.test(q)
      ? [{ lat: '-37.7670', lon: '144.9610', display_name: 'Brunswick VIC' }]
      : []
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(rows))
})
await new Promise((r) => geo.listen(0, '127.0.0.1', r))
const GEO = `http://127.0.0.1:${geo.address().port}`

const port = 22000 + Math.floor(Math.random() * 2000)
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'healthlog-laneway-qa-'))
const BASE = `http://127.0.0.1:${port}`
const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, AI_MOCK: '1', OPENCODE_API_KEY: '', DIST_DIR: '', BACKUPS: 'off', GEOCODE_URL: GEO }

let serverLog = ''
const server = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'pipe', 'pipe'] })
server.stdout.on('data', (b) => (serverLog += b))
server.stderr.on('data', (b) => (serverLog += b))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitForServer() {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`server exited early\n${serverLog}`)
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return
    } catch {
      /* not up yet */
    }
    await sleep(100)
  }
  throw new Error(`server did not start\n${serverLog}`)
}

const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8' })

async function api(method, route, { token, body } = {}) {
  const headers = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(BASE + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* not JSON */
  }
  return { status: res.status, json }
}

async function makeUser(email, name) {
  const r = cli('user', 'create', '--email', email, '--password', 'laneway-pass-1')
  if (r.status !== 0) throw new Error(`user create failed: ${r.stdout}${r.stderr}`)
  cli('sql', `UPDATE users SET display_name = '${name}' WHERE email = '${email}'`, '--write')
  const login = await api('POST', '/api/auth/login', { body: { email, password: 'laneway-pass-1' } })
  if (login.status !== 200) throw new Error(`login failed for ${email}`)
  return login.json.token
}

function isoDay(offset = 0) {
  const d = new Date()
  d.setDate(d.getDate() + offset)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const state = async (token) => (await api('GET', '/api/laneway/state', { token })).json
const dinner = async (token, date) => (await api('GET', `/api/planner/week?start=${date}&days=1`, { token })).json?.week?.entries?.[0] ?? null

async function run() {
  await waitForServer()

  let r = await api('GET', '/api/laneway/state')
  eq('auth: state needs a login', r.status, 401)

  const sam = await makeUser('sam@example.com', 'Sam')
  const chloe = await makeUser('chloe@example.com', 'Chloe')
  const outsider = await makeUser('alex@example.com', 'Alex')
  await api('PUT', '/api/partner', { token: sam, body: { email: 'chloe@example.com' } })
  await api('PUT', '/api/partner', { token: chloe, body: { email: 'sam@example.com' } })

  let s = await state(sam)
  eq('state: both of us are members', s.members.map((m) => m.name).sort(), ['Chloe', 'Sam'])
  eq('state: empty list to start', s.places, [])
  eq('state: meal link on by default', s.settings.mealSync, true)
  const samId = s.members.find((m) => m.me).id
  const chloeId = s.members.find((m) => !m.me).id

  /* ---------- places ---------- */
  r = await api('POST', '/api/laneway/places', { token: sam, body: { name: 'Lune Croissanterie', cat: 'food', area: 'Fitzroy', note: 'Go early' } })
  eq('place: created', r.status, 201)
  const lune = r.json.place
  eq('place: keen defaults to whoever added it', lune.keen, [samId])
  ok('place: located by lookup', Math.abs(lune.lat - -37.7987) < 1e-6 && lune.geo === 'lookup', JSON.stringify(lune))

  r = await api('POST', '/api/laneway/places', {
    token: sam,
    body: { name: 'Tipo 00', cat: 'food', area: 'CBD', link: 'https://www.google.com/maps/place/Tipo+00/@-37.8126,144.9629,17z' },
  })
  eq('place: Maps link gives the coordinates', [r.json.place.lat, r.json.place.lng, r.json.place.geo], [-37.8126, 144.9629, 'link'])
  const tipo = r.json.place

  const asksBefore = geoAsks
  r = await api('POST', '/api/laneway/places', { token: chloe, body: { name: 'Nowhere special', cat: 'activity' } })
  eq('place: no lookup hit leaves no coordinates', [r.json.place.lat, r.json.place.lng], [null, null])
  const nowhere = r.json.place
  await api('POST', '/api/laneway/places', { token: chloe, body: { name: 'Nowhere special', cat: 'activity' } })
  eq('geocode: a miss is cached (asked once)', geoAsks - asksBefore, 1)

  r = await api('POST', '/api/laneway/places', { token: sam, body: { name: '', cat: 'food' } })
  eq('place: name required', r.status, 400)
  r = await api('POST', '/api/laneway/places', { token: sam, body: { name: 'X', cat: 'shopping' } })
  eq('place: bad cat refused', r.status, 400)
  r = await api('POST', '/api/laneway/places', { token: sam, body: { name: 'X', keen: ['someone-else'] } })
  eq('place: keen must be household members', r.status, 400)
  r = await api('POST', '/api/laneway/places', { token: sam, body: { name: 'X', deal: { title: 'Half price', days: [9] } } })
  eq('place: deal days must be weekdays', r.status, 400)

  r = await api('PUT', `/api/laneway/places/${lune.id}`, { token: chloe, body: { keen: [samId, chloeId], rating: 5 } })
  eq('place: Chloe marks both keen', r.json.place.keen.sort(), [samId, chloeId].sort())
  ok('place: a rating marks it tried', r.json.place.tried && r.json.place.rating === 5)
  r = await api('PUT', `/api/laneway/places/${lune.id}`, { token: sam, body: { tried: false } })
  ok('place: untried clears the rating', !r.json.place.tried && r.json.place.rating === null)

  r = await api('PUT', `/api/laneway/places/${tipo.id}`, { token: sam, body: { deal: { title: 'Early table: 40% off food', days: [0, 1, 2, 3], when: 'Mon to Thu, 5:30 pm', source: 'Booking app' } } })
  eq('place: deal saved', r.json.place.deal?.days, [0, 1, 2, 3])

  r = await api('PUT', `/api/laneway/places/${lune.id}`, { token: outsider, body: { note: 'hi' } })
  eq('scope: an outsider cannot touch our list', r.status, 404)
  eq('scope: an outsider sees none of it', (await state(outsider)).places.length, 0)

  /* ---------- sits ---------- */
  r = await api('POST', '/api/laneway/sits', { token: sam, body: { name: 'Brunswick', address: 'Sydney Rd, Brunswick', start: isoDay(-1), end: isoDay(5) } })
  eq('sit: created', r.status, 201)
  ok('sit: located', r.json.sit.lat && Math.abs(r.json.sit.lat - -37.767) < 1e-6, JSON.stringify(r.json.sit))
  const sit = r.json.sit
  r = await api('POST', '/api/laneway/sits', { token: sam, body: { name: 'Bad', start: isoDay(5), end: isoDay(1) } })
  eq('sit: end before start refused', r.status, 400)
  r = await api('PUT', `/api/laneway/sits/${sit.id}`, { token: chloe, body: { end: isoDay(6) } })
  eq('sit: Chloe extends it', r.json.sit.end, isoDay(6))

  /* ---------- the calendar and the meal plan ---------- */
  const d1 = isoDay(2)
  r = await api('POST', '/api/laneway/plans', { token: sam, body: { date: d1, time: '19:00', placeId: tipo.id } })
  eq('plan: created', r.status, 201)
  eq('plan: a food place at dinner time is a dinner out', r.json.plan.dinnerOut, true)
  eq('plan: title from the place', r.json.plan.title, 'Tipo 00')
  eq('meal: the empty night is marked out', r.json.meal.status, 'set')
  let night = await dinner(chloe, d1)
  eq('meal: Chloe sees eating out in the meal plan', [night?.kind, night?.raw], ['out', 'Out: Tipo 00'])
  const tipoPlan = r.json.plan

  // A night with a meal already planned is not overwritten without asking.
  const d2 = isoDay(3)
  await api('PUT', `/api/planner/slots/${d2}/text`, { token: chloe, body: { text: 'Kangaroo burgers' } })
  r = await api('POST', '/api/laneway/plans', { token: sam, body: { date: d2, time: '18:30', title: 'Night market', dinnerOut: true } })
  eq('meal: a planned meal is a conflict', [r.json.meal.status, r.json.meal.planned], ['conflict', 'Kangaroo burgers'])
  eq('meal: the planned meal is untouched', (await dinner(sam, d2))?.raw, 'Kangaroo burgers')
  const marketPlan = r.json.plan
  r = await api('PUT', `/api/laneway/plans/${marketPlan.id}`, { token: sam, body: { replaceMeal: true } })
  eq('meal: replace swaps it for eating out', r.json.meal.status, 'set')
  eq('meal: the night is out now', (await dinner(sam, d2))?.raw, 'Out: Night market')

  // A daytime activity is not dinner.
  r = await api('POST', '/api/laneway/plans', { token: sam, body: { date: d1, time: '11:00', placeId: nowhere.id } })
  eq('plan: an activity is not dinner', [r.json.plan.dinnerOut, r.json.meal.status], [false, 'none'])

  // Two dinners out the same night: deleting one keeps the night out.
  r = await api('POST', '/api/laneway/plans', { token: sam, body: { date: d1, time: '21:00', title: 'Late supper', dinnerOut: true } })
  eq('meal: second dinner the same night joins the out night', r.json.meal.status, 'already')
  const supper = r.json.plan
  await api('DELETE', `/api/laneway/plans/${tipoPlan.id}`, { token: sam })
  night = await dinner(sam, d1)
  eq('meal: deleting one keeps the night out, named for the other', [night?.kind, night?.raw], ['out', 'Out: Late supper'])
  await api('DELETE', `/api/laneway/plans/${supper.id}`, { token: sam })
  eq('meal: deleting the last clears the night', await dinner(sam, d1), null)

  // Moving a dinner out moves the out night.
  r = await api('POST', '/api/laneway/plans', { token: sam, body: { date: d1, time: '19:00', placeId: tipo.id } })
  const moving = r.json.plan
  const d3 = isoDay(4)
  r = await api('PUT', `/api/laneway/plans/${moving.id}`, { token: chloe, body: { date: d3 } })
  eq('meal: moved plan marks the new night', r.json.meal.status, 'set')
  eq('meal: old night freed', await dinner(sam, d1), null)
  eq('meal: new night out', (await dinner(sam, d3))?.kind, 'out')

  // A night someone changed by hand in the meal plan is left alone on delete.
  await api('PUT', `/api/planner/slots/${d3}`, { token: chloe, body: { kind: 'out', raw: 'Out: pho instead' } })
  await api('DELETE', `/api/laneway/plans/${moving.id}`, { token: sam })
  eq('meal: a night edited in the meal plan is kept', (await dinner(sam, d3))?.raw, 'Out: pho instead')

  // The link off: plans don't touch the meal plan; on again marks upcoming dinners.
  r = await api('PUT', '/api/laneway/settings', { token: chloe, body: { mealSync: false } })
  eq('settings: link off', r.json.settings.mealSync, false)
  const d4 = isoDay(5)
  r = await api('POST', '/api/laneway/plans', { token: sam, body: { date: d4, time: '19:00', placeId: tipo.id } })
  eq('meal: link off leaves the meal plan alone', [r.json.meal.status, await dinner(sam, d4)], ['off', null])
  r = await api('PUT', '/api/laneway/settings', { token: chloe, body: { mealSync: true } })
  ok('settings: link on marks upcoming dinners out', r.json.marked >= 1, JSON.stringify(r.json))
  eq('meal: marked after the link came on', (await dinner(sam, d4))?.kind, 'out')

  r = await api('POST', '/api/laneway/plans', { token: sam, body: { date: 'tomorrow', title: 'x' } })
  eq('plan: bad date refused', r.status, 400)
  r = await api('POST', '/api/laneway/plans', { token: sam, body: { date: d4, time: '7pm', title: 'x' } })
  eq('plan: bad time refused', r.status, 400)
  r = await api('POST', '/api/laneway/plans', { token: sam, body: { date: d4 } })
  eq('plan: needs a title or a place', r.status, 400)

  /* ---------- ideas: Instagram, Gmail ---------- */
  r = await api('POST', '/api/laneway/ideas', {
    token: sam,
    body: { source: 'instagram', handle: '@eatdrinkmelb', title: 'Sri Lankan hoppers pop-up', caption: 'Weekend-only hoppers', cat: 'food', area: 'Brunswick', url: 'https://www.instagram.com/p/abc123/' },
  })
  eq('idea: added', r.status, 201)
  const hoppers = r.json.idea
  r = await api('POST', '/api/laneway/ideas', { token: chloe, body: { source: 'instagram', title: 'Same post again', url: 'https://www.instagram.com/p/abc123/' } })
  eq('idea: the same post is not added twice', [r.status, r.json.created, r.json.idea.id], [200, false, hoppers.id])

  r = await api('POST', `/api/laneway/ideas/${hoppers.id}/accept`, { token: chloe, body: {} })
  eq('idea: Save puts it on our list', r.json.place?.name, 'Sri Lankan hoppers pop-up')
  eq('idea: keen is whoever saved it', r.json.place?.keen, [chloeId])
  ok('idea: the note says where it came from', /eatdrinkmelb/.test(r.json.place?.note ?? ''), r.json.place?.note)
  r = await api('POST', `/api/laneway/ideas/${hoppers.id}/accept`, { token: sam, body: {} })
  eq('idea: saving twice is refused', r.status, 409)

  r = await api('POST', '/api/laneway/ideas', {
    token: sam,
    body: { source: 'gmail', kind: 'booking', handle: 'Booking app', subject: 'Your table for 2 is confirmed', title: 'Tipo 00', placeId: tipo.id, date: isoDay(6), time: '19:00', externalKey: 'msg-1' },
  })
  const booking = r.json.idea
  r = await api('POST', `/api/laneway/ideas/${booking.id}/accept`, { token: sam, body: {} })
  eq('gmail: a booking goes on our calendar for our place', [r.json.plan?.date, r.json.plan?.placeId, r.json.plan?.label], [isoDay(6), tipo.id, 'Booking'])
  eq('gmail: and the night is out', r.json.meal?.status, 'set')

  r = await api('POST', '/api/laneway/ideas', {
    token: sam,
    body: { source: 'gmail', kind: 'offer', title: 'Trattoria on Lygon St', area: 'Carlton', deal: { title: 'Free dessert with any main', days: [0, 1, 2, 3, 4, 5, 6] }, externalKey: 'msg-2' },
  })
  const offer = r.json.idea
  r = await api('POST', `/api/laneway/ideas/${offer.id}/ignore`, { token: chloe })
  eq('gmail: ignore', r.json.idea.status, 'ignored')
  r = await api('POST', `/api/laneway/ideas/${offer.id}/accept`, { token: sam })
  eq('gmail: an ignored idea cannot be saved', r.status, 409)

  /* ---------- swipe to decide ---------- */
  r = await api('POST', '/api/laneway/ideas', { token: sam, body: { source: 'claude', title: 'Warehouse mini golf', cat: 'activity', area: 'Brunswick' } })
  const golf = r.json.idea
  r = await api('POST', '/api/laneway/swipes', { token: sam, body: { type: 'idea', id: golf.id, keen: true } })
  eq('swipe: one keen is not a match', r.json.match, false)
  s = await state(chloe)
  eq('swipe: Chloe sees Sam\'s vote on the idea', s.ideas.find((i) => i.id === golf.id)?.votes, [{ userId: samId, keen: true }])
  r = await api('POST', '/api/laneway/swipes', { token: chloe, body: { type: 'idea', id: golf.id, keen: true } })
  eq('swipe: both keen is a match', r.json.match, true)
  eq('swipe: the match is on our list, both keen', r.json.place?.keen.sort(), [samId, chloeId].sort())

  r = await api('POST', '/api/laneway/swipes', { token: sam, body: { type: 'place', id: hoppers.id, keen: true } })
  eq('swipe: unknown place 404', r.status, 404)
  const hopPlace = (await state(sam)).places.find((p) => p.name === 'Sri Lankan hoppers pop-up')
  r = await api('POST', '/api/laneway/swipes', { token: sam, body: { type: 'place', id: hopPlace.id, keen: true } })
  eq('swipe: keen on Chloe\'s place is a match', r.json.match, true)
  s = await state(sam)
  ok('swipe: my vote is remembered', s.myVotes.some((v) => v.target === `place:${hopPlace.id}` && v.keen))

  /* ---------- accounts ---------- */
  r = await api('POST', '/api/laneway/accounts', { token: sam, body: { handle: 'https://www.instagram.com/EatDrinkMelb/' } })
  eq('accounts: a profile link becomes a handle', r.json.accounts, ['@eatdrinkmelb'])
  r = await api('POST', '/api/laneway/accounts', { token: sam, body: { handle: 'not a handle!' } })
  eq('accounts: junk refused', r.status, 400)
  r = await api('DELETE', '/api/laneway/accounts/eatdrinkmelb', { token: chloe })
  eq('accounts: removed', r.json.accounts, [])

  /* ---------- unfurl ---------- */
  r = await api('POST', '/api/laneway/unfurl', { token: sam, body: { url: 'https://www.google.com/maps/place/Pellegrini\'s+Espresso+Bar,+66+Bourke+St/@-37.8113,144.9713,17z' } })
  // The fetch to google.com fails offline; the URL alone still gives the draft.
  eq('unfurl: Maps link gives name and coordinates', [r.json.draft?.name, r.json.draft?.lat], ["Pellegrini's Espresso Bar", -37.8113])
  eq('unfurl: guessed food', r.json.draft?.cat, 'food')
  r = await api('POST', '/api/laneway/unfurl', { token: sam, body: { url: 'http://127.0.0.1:1/secret', text: 'Rooftop cinema summer season' } })
  eq('unfurl: other hosts are not fetched, text still used', [r.json.draft?.name, r.json.draft?.cat], ['Rooftop cinema summer season', 'event'])
  r = await api('POST', '/api/laneway/unfurl', { token: sam, body: {} })
  eq('unfurl: needs a link or text', r.status, 400)

  /* ---------- removing ---------- */
  r = await api('DELETE', `/api/laneway/places/${nowhere.id}`, { token: chloe })
  eq('place: removed', r.json.removed, true)
  ok('place: gone from the list', !(await state(sam)).places.some((p) => p.id === nowhere.id))
  ok('plan: its calendar plan stays, with its title', (await state(sam)).plans.some((p) => p.placeId === nowhere.id && p.title === 'Nowhere special'))
  r = await api('DELETE', `/api/laneway/sits/${sit.id}`, { token: sam })
  eq('sit: removed', r.json.removed, true)
}

try {
  await run()
} catch (err) {
  fail++
  console.log(`FAIL  crashed — ${err.stack}`)
  console.log(serverLog.slice(-3000))
} finally {
  server.kill()
  geo.close()
  if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once('exit', r)) // Windows holds the database until then
  fs.rmSync(dataDir, { recursive: true, force: true })
}
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
