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
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { lookupQuery } from '../server/lib/laneway/geo.js'
import { migrate, withTx } from '../server/db.js'
import { createPlan, placesList, plansList, updatePlan } from '../server/lib/laneway/store.js'
import { fetchable, guessCat, isPublicAddress, readPage, unfurl } from '../server/lib/laneway/links.js'
import { weekPayload } from '../server/lib/planner/week.js'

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

  r = await api('PUT', `/api/laneway/places/${tipo.id}`, { token: sam, body: { menu: 'https://tipo00.com.au/menu' } })
  eq('place: menu saved', r.json.place.menu, 'https://tipo00.com.au/menu')
  r = await api('PUT', `/api/laneway/places/${tipo.id}`, { token: sam, body: { menu: 'javascript:alert(1)' } })
  eq('place: a menu must be a web link', r.status, 400)
  eq('place: and the old one stays', (await state(sam)).places.find((p) => p.id === tipo.id).menu, 'https://tipo00.com.au/menu')
  eq('lookup: a floor or shop is left out', ['Level 12/130 Russell St, Melbourne VIC 3000', 'Level 1, 217 Russell Street', 'Ground Floor, 45 Derby Street', '2/161 Spring St', '12-14 Celestial Avenue', '55-57 Gertrude Street'].map((address) => lookupQuery({ address })),
    ['130 Russell St, Melbourne VIC 3000', '217 Russell Street', '45 Derby Street', '161 Spring St', '12-14 Celestial Avenue', '55-57 Gertrude Street'])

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

  /* ---------- changed in the meal plan: Laneway owns the dinner out, so both always agree ---------- */
  const planNow = async (id) => (await state(sam)).plans.find((p) => p.id === id)
  const sync = (mealSync) => api('PUT', '/api/laneway/settings', { token: sam, body: { mealSync } })
  const move = (from, to) => api('POST', '/api/planner/slots/move', { token: chloe, body: { from, to } })
  const addDinner = async (date, title, extra = {}) =>
    (await api('POST', '/api/laneway/plans', { token: sam, body: { date, time: '19:00', title, dinnerOut: true, ...extra } })).json.plan
  const w = (n) => isoDay(30 + n) // a clear stretch of calendar

  const pho = await addDinner(w(0), 'Pho')
  eq('owner: a new dinner out is in the meal plan', pho.inMealPlan, true)
  await api('PUT', `/api/laneway/plans/${pho.id}`, { token: sam, body: { title: 'Pho for two' } })
  eq('owner: renamed in Laneway, renamed in the meal plan', (await dinner(chloe, w(0)))?.raw, 'Out: Pho for two')
  await api('PUT', `/api/planner/slots/${w(0)}`, { token: chloe, body: { kind: 'out', note: '7 pm' } })
  eq('owner: tapping Out again keeps where', [(await dinner(chloe, w(0)))?.raw, (await planNow(pho.id)).inMealPlan], ['Out: Pho for two', true])

  await api('PUT', `/api/planner/slots/${w(0)}/text`, { token: chloe, body: { text: 'Kangaroo chilli' } })
  eq('replaced in the meal plan: Laneway stops saying it is there', (await planNow(pho.id)).inMealPlan, false)
  await api('DELETE', `/api/planner/slots/${w(0)}`, { token: chloe })
  eq('cleared in the meal plan: the night is empty', await dinner(chloe, w(0)), null)
  eq('cleared: still a dinner out on our calendar, not in the meal plan', [(await planNow(pho.id)).dinnerOut, (await planNow(pho.id)).inMealPlan], [true, false])
  await api('PUT', `/api/laneway/plans/${pho.id}`, { token: sam, body: { note: 'Booked nothing yet' } })
  eq('cleared: a new note does not bring it back', await dinner(chloe, w(0)), null)
  await sync(false)
  r = await sync(true)
  eq('cleared: link off and on puts it back', [(await dinner(chloe, w(0)))?.raw, (await planNow(pho.id)).inMealPlan], ['Out: Pho for two', true])
  await api('PUT', `/api/planner/slots/${w(0)}/text`, { token: chloe, body: { text: '' } })
  eq('cleared by emptying the line: the night is empty', await dinner(chloe, w(0)), null)
  r = await api('PUT', `/api/laneway/plans/${pho.id}`, { token: sam, body: { dinnerOut: true } })
  eq('cleared: saving it as a dinner out puts it back', [r.json.meal.status, r.json.plan.inMealPlan], ['set', true])

  r = await move(w(0), w(1))
  eq('moved in the meal plan: our calendar moves too', [r.json.moved, (await planNow(pho.id)).date], [1, w(1)])
  eq('moved: one night out, on the new date', [await dinner(chloe, w(0)), (await dinner(chloe, w(1)))?.raw], [null, 'Out: Pho for two'])
  await api('PUT', `/api/planner/slots/${w(2)}/text`, { token: chloe, body: { text: 'Fish poke bowls' } })
  r = await move(w(2), w(1))
  eq('swapped with a meal', [r.json.swapped, (await dinner(chloe, w(1)))?.raw, (await dinner(chloe, w(2)))?.raw], [true, 'Fish poke bowls', 'Out: Pho for two'])
  r = await api('POST', '/api/planner/week/copy', { token: chloe, body: { from: w(0), to: w(7) } })
  eq('copied week: the meal is copied, the dinner out is not', [(await dinner(chloe, w(8)))?.raw, await dinner(chloe, w(9))], ['Fish poke bowls', null])
  await api('DELETE', `/api/laneway/plans/${pho.id}`, { token: sam })
  eq('moved then deleted in Laneway: no stray night out', (await api('GET', `/api/planner/week?start=${w(0)}&days=7`, { token: sam })).json.week.entries.map((e) => e.raw), ['Fish poke bowls'])

  const booked = await addDinner(w(3), 'Booked table', { label: 'Booking' })
  r = await move(w(3), w(4))
  eq('a booking cannot be dragged to another date', [r.status, (await planNow(booked.id)).date], [409, w(3)])
  r = await move(w(1), w(3))
  eq('nor by dragging a meal onto it: nothing moves', [r.status, (await dinner(chloe, w(1)))?.raw, (await dinner(chloe, w(3)))?.raw], [409, 'Fish poke bowls', 'Out: Booked table'])
  const fair = (await api('POST', '/api/laneway/places', { token: sam, body: { name: 'Night fair', cat: 'event', eventDate: w(5), eventTime: '18:00' } })).json.place
  await addDinner(w(5), undefined, { placeId: fair.id })
  eq('nor an event on its own day', [(await move(w(5), w(6))).status, (await dinner(chloe, w(5)))?.raw], [409, 'Out: Night fair'])
  await sync(false)
  eq('link off: the meal plan shows none of our calendar', [await dinner(chloe, w(3)), (await planNow(booked.id)).inMealPlan], [null, false])
  await sync(true)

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

  // Two phones at once. The address needs a lookup, which is when the second used to slip in.
  const twice = (await api('POST', '/api/laneway/ideas', { token: sam, body: { source: 'claude', title: 'Two phones cafe', cat: 'food' } })).json.idea
  const both = await Promise.all([sam, chloe].map((token) => api('POST', `/api/laneway/ideas/${twice.id}/accept`, { token, body: {} })))
  eq('idea: two phones at once, one is refused', both.map((x) => x.status).sort(), [200, 409])
  eq('idea: and there is one place', (await state(sam)).places.filter((p) => p.name === 'Two phones cafe').length, 1)

  r = await api('POST', '/api/laneway/ideas', {
    token: sam,
    body: { source: 'gmail', kind: 'booking', handle: 'Booking app', subject: 'Your table for 2 is confirmed', title: 'Tipo 00', placeId: tipo.id, date: isoDay(6), time: '19:00', externalKey: 'msg-1' },
  })
  const booking = r.json.idea
  r = await api('POST', `/api/laneway/ideas/${booking.id}/accept`, { token: sam, body: {} })
  eq('gmail: a booking goes on our calendar for our place', [r.json.plan?.date, r.json.plan?.placeId, r.json.plan?.label], [isoDay(6), tipo.id, 'Booking'])
  eq('gmail: and the night is out', r.json.meal?.status, 'set')

  const gig = (await api('POST', '/api/laneway/ideas', { token: sam, body: { source: 'claude', title: 'EP launch', cat: 'event', price: 'Free', date: isoDay(5), time: '19:30' } })).json.idea
  r = await api('POST', `/api/laneway/ideas/${gig.id}/accept`, { token: sam, body: {} })
  eq('idea: an event with a date goes on our list, with its date', [r.json.place?.cat, r.json.place?.eventDate, r.json.place?.eventTime], ['event', isoDay(5), '19:30'])
  eq('idea: and on our calendar, as the same thing', [r.json.plan?.date, r.json.plan?.time, r.json.plan?.placeId === r.json.place?.id, r.json.idea?.placeId === r.json.place?.id], [isoDay(5), '19:30', true, true])
  const pass = (await api('POST', '/api/laneway/ideas', { token: sam, body: { source: 'gmail', kind: 'tickets', title: 'Train to Ballarat', cat: 'activity', date: isoDay(5) } })).json.idea
  r = await api('POST', `/api/laneway/ideas/${pass.id}/accept`, { token: sam, body: {} })
  eq('idea: tickets that are not for an event are only on our calendar', [r.json.plan?.title, r.json.plan?.label, r.json.place], ['Train to Ballarat', 'Tickets', null])

  r = await api('POST', '/api/laneway/ideas', {
    token: sam,
    body: { source: 'gmail', kind: 'offer', title: 'Trattoria on Lygon St', area: 'Carlton', deal: { title: 'Free dessert with any main', days: [0, 1, 2, 3, 4, 5, 6] }, externalKey: 'msg-2' },
  })
  const offer = r.json.idea
  r = await api('POST', `/api/laneway/ideas/${offer.id}/ignore`, { token: chloe })
  eq('gmail: ignore', r.json.idea.status, 'ignored')
  r = await api('POST', `/api/laneway/ideas/${offer.id}/accept`, { token: sam })
  eq('gmail: an ignored idea cannot be saved', r.status, 409)

  /* ---------- ideas: listed, changed, ignored, deleted ---------- */
  const post = (what, body, token = sam) => api('POST', `/api/laneway/${what}`, { token, body })
  const ideasOf = async (status, token = sam) => (await api('GET', `/api/laneway/ideas${status ? `?status=${status}` : ''}`, { token })).json.ideas
  const has = (list, id) => list.some((i) => i.id === id)
  const kept = async () => (({ places, plans, films, sits }) => ({ places, plans, films, sits }))(await state(sam))
  const sql = (q) => JSON.parse(cli('sql', q, '--json').stdout)
  const addOne = async (title, more = {}, token = sam) => (await post('ideas', { source: 'claude', title, ...more }, token)).json.idea

  s = await state(chloe)
  eq('ignored: nowhere in the app but a count', [has(s.ideas, offer.id), s.ignoredIdeas], [false, 1])
  eq('ideas: listed by status', [has(await ideasOf('ignored', chloe), offer.id), has(await ideasOf('saved'), booking.id), has(await ideasOf('new'), offer.id)], [true, true, false])
  eq('ideas: new unless told otherwise', await ideasOf(), await ideasOf('new'))
  eq('ideas: no such status', (await api('GET', '/api/laneway/ideas?status=old', { token: sam })).status, 400)

  const clay = await addOne('Clay class', { caption: 'Two hours, all included', area: 'Collingwood', tags: ['Craft'], price: '$80', days: [5], externalKey: 'clay-1' })
  const put = (id, body, token = sam) => api('PUT', `/api/laneway/ideas/${id}`, { token, body })
  const { votes: _, ...was } = clay
  r = await put(clay.id, { price: '$85' }, chloe)
  const { votes: __, ...now } = r.json.idea
  eq('idea: only what is passed changes', now, { ...was, price: '$85' })
  eq('idea: and nothing passed changes nothing', (await put(clay.id, {})).json.idea, r.json.idea)
  eq('idea: a field can be emptied, the title cannot', [(await put(clay.id, { caption: null, tags: [] })).json.idea.caption, (await put(clay.id, { title: '' })).status, (await put(clay.id, { cat: 'nope' })).status], [null, 400, 400])
  eq('idea: a changed link is still the same find', [(await put(clay.id, { url: 'https://example.com/clay' })).json.idea.externalKey, (await post('ideas', { source: 'claude', title: 'Clay again', externalKey: 'clay-1' })).json.idea.id], ['clay-1', clay.id])
  r = await put(clay.id, { url: 'https://www.google.com/maps/place/Clay/@-37.8001,144.9831,17z' })
  eq('idea: a Maps link moves it', [r.json.idea.lat, r.json.idea.lng], [-37.8001, 144.9831])
  eq('idea: a saved one is changed as a place', (await put(booking.id, { title: 'x' })).status, 409)
  r = await api('POST', `/api/laneway/ideas/${booking.id}/ignore`, { token: chloe })
  eq('idea: what one of us saved, the other cannot ignore', [r.status, has(await ideasOf('saved'), booking.id)], [409, true])

  // Put back
  await api('POST', `/api/laneway/ideas/${clay.id}/ignore`, { token: sam })
  eq('ignored: out of the inbox at once', [has((await state(sam)).ideas, clay.id), has((await state(chloe)).ideas, clay.id)], [false, false])
  r = await api('POST', `/api/laneway/ideas/${clay.id}/restore`, { token: chloe })
  eq('ignored: put back, for both', [r.json.idea?.status, r.json.idea?.resolvedAt, has((await state(sam)).ideas, clay.id)], ['new', null, true])
  eq('ignored: a saved one is not put back', (await api('POST', `/api/laneway/ideas/${booking.id}/restore`, { token: sam })).status, 409)
  await post('types', { name: 'Workshops' })
  const typed = await addOne('Typed idea', { cat: 'Workshops' })
  await api('POST', `/api/laneway/ideas/${typed.id}/ignore`, { token: sam })
  await api('DELETE', '/api/laneway/types/my-workshops', { token: sam })
  eq('ignored: put back after its type went, it gets one that exists', (await api('POST', `/api/laneway/ideas/${typed.id}/restore`, { token: sam })).json.idea.cat, 'activity')
  eq('idea: a new one can be deleted too', [(await api('DELETE', `/api/laneway/ideas/${typed.id}`, { token: sam })).json.removed, has(await ideasOf('new'), typed.id)], [1, false])

  // Outsiders
  const before = await kept()
  const tries = await Promise.all([
    put(clay.id, { title: 'Mine' }, outsider),
    ...['ignore', 'restore', 'accept'].map((w) => api('POST', `/api/laneway/ideas/${clay.id}/${w}`, { token: outsider, body: {} })),
    api('DELETE', `/api/laneway/ideas/${offer.id}`, { token: outsider }),
  ])
  eq('scope: an outsider cannot change, ignore, put back, save or delete our ideas', tries.map((x) => x.status), [404, 404, 404, 404, 404])
  eq('scope: nor see them', [await ideasOf('new', outsider), await ideasOf('ignored', outsider), await ideasOf('saved', outsider)], [[], [], []])
  eq('scope: their clear all clears nothing of ours', [(await api('DELETE', '/api/laneway/ideas?status=ignored', { token: outsider })).json.removed, has(await ideasOf('ignored'), offer.id)], [0, true])
  const nobody = await Promise.all([['GET', 'ideas'], ['PUT', `ideas/${clay.id}`], ['DELETE', `ideas/${clay.id}`], ['DELETE', 'ideas?status=ignored'], ['POST', `ideas/${clay.id}/restore`]].map(([m, p]) => api(m, `/api/laneway/${p}`, {})))
  eq('auth: all of it needs a login', nobody.map((x) => x.status), [401, 401, 401, 401, 401])

  // One deleted: Chloe ignored the offer, Sam deletes it
  await post('swipes', { type: 'idea', id: clay.id, keen: true }, chloe)
  eq('delete: one, by the other of us', (await api('DELETE', `/api/laneway/ideas/${offer.id}`, { token: sam })).json, { ok: true, removed: 1 })
  eq('delete: gone for both', [has(await ideasOf('ignored', chloe), offer.id), (await api('DELETE', `/api/laneway/ideas/${offer.id}`, { token: chloe })).status], [false, 404])
  eq('delete: a delete without its id clears nothing', [(await api('DELETE', '/api/laneway/ideas', { token: sam })).status, (await api('DELETE', '/api/laneway/ideas/', { token: sam })).status, (await api('DELETE', '/api/laneway/ideas?status=new', { token: sam })).status, has(await ideasOf('new'), clay.id)], [400, 400, 400, true])

  // The same find again
  const again = { source: 'gmail', kind: 'offer', title: 'Trattoria on Lygon St', externalKey: 'msg-2' }
  r = await post('ideas', again)
  eq('duplicate: a deleted find stays away', [r.status, r.json], [200, { ok: true, idea: null, created: false, deleted: true }])
  eq('duplicate: and nothing is kept of it but the key', sql("SELECT external_key FROM lw_idea_keys"), [{ external_key: 'msg-2' }])
  r = await post('ideas', again, outsider)
  eq('duplicate: another household can still find it', [r.status, r.json.created], [201, true])
  eq('duplicate: again has to be yes or no', (await post('ideas', { ...again, again: 'yes' })).status, 400)
  r = await post('ideas', { ...again, again: true }, chloe)
  const back = r.json.idea
  eq('duplicate: on purpose it comes back, once', [r.status, r.json.created, back?.status, (await post('ideas', { ...again, again: true })).json.created, (await ideasOf('new')).filter((i) => i.externalKey === 'msg-2').length], [201, true, 'new', false, 1])
  await api('POST', `/api/laneway/ideas/${back.id}/ignore`, { token: sam })
  r = await post('ideas', again)
  eq('duplicate: an ignored find stays ignored', [r.json.created, r.json.idea?.status], [false, 'ignored'])
  r = await post('ideas', { ...again, again: true })
  eq('duplicate: unless asked for', [r.json.created, r.json.restored, r.json.idea?.id, r.json.idea?.status], [false, true, back.id, 'new'])
  const pair = await Promise.all([1, 2].map(() => post('ideas', { source: 'claude', title: 'Found twice at once', area: 'Nowhere', externalKey: 'pair-1' })))
  eq('duplicate: two at once make one', pair.map((x) => x.status).sort(), [200, 201])
  const byUrl = await addOne('Only a link', { url: 'https://example.com/only-a-link' })
  await api('DELETE', `/api/laneway/ideas/${byUrl.id}`, { token: sam })
  eq('duplicate: the link is the key when there is no other', (await post('ideas', { source: 'claude', title: 'Only a link', url: 'https://example.com/only-a-link' })).json.deleted, true)
  eq('duplicate: a place is always ours to add', (await post('places', { name: 'Only a link', link: 'https://example.com/only-a-link' })).status, 201)
  await api('DELETE', `/api/laneway/places/${(await state(sam)).places.find((p) => p.name === 'Only a link').id}`, { token: sam })

  // All the ignored ones, one of them from long ago, and a saved one beside them
  await api('POST', `/api/laneway/ideas/${clay.id}/ignore`, { token: chloe })
  const old = await addOne('Long ago', { externalKey: 'old-1' })
  await api('POST', `/api/laneway/ideas/${old.id}/ignore`, { token: sam })
  cli('sql', `UPDATE lw_ideas SET resolved_at = datetime('now', '-60 days') WHERE id = '${old.id}'`, '--write')
  eq('ignored: still listed long after', (await ideasOf('ignored')).map((i) => i.id), [clay.id, old.id])
  const others = [await ideasOf('new'), await ideasOf('saved')]
  eq('clear all: every ignored one, and only those', [(await api('DELETE', '/api/laneway/ideas?status=ignored', { token: chloe })).json.removed, await ideasOf('ignored'), (await state(sam)).ignoredIdeas, [await ideasOf('new'), await ideasOf('saved')]], [2, [], 0, others])
  eq('clear all: twice is harmless', (await api('DELETE', '/api/laneway/ideas?status=ignored', { token: sam })).json.removed, 0)
  eq('clear all: none of them comes back', [(await post('ideas', { source: 'claude', title: 'Long ago', externalKey: 'old-1' })).json.deleted, (await post('ideas', { source: 'claude', title: 'Clay', externalKey: 'clay-1' })).json.deleted], [true, true])
  eq('delete: our swipes on it go too', sql(`SELECT COUNT(*) AS n FROM lw_votes WHERE target = 'idea:${clay.id}'`), [{ n: 0 }])
  const savedIdea = (await ideasOf('saved')).find((i) => i.placeId === tipo.id)
  eq('delete: a saved idea goes, what it made stays', [(await api('DELETE', `/api/laneway/ideas/${savedIdea.id}`, { token: sam })).json.removed, has(await ideasOf('saved'), savedIdea.id)], [1, false])
  eq('delete: places, plans, films and sits are as they were', await kept(), before)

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

  /* ---------- types of our own, tags, days, price ---------- */
  r = await post('types', { name: 'shops' })
  eq('types: added', [r.status, r.json.type], [201, { key: 'my-shops', name: 'Shops' }])
  eq('types: Chloe has it too', (await state(chloe)).types, [{ key: 'my-shops', name: 'Shops' }])
  eq('types: not twice, nor one of the built-in ones', [(await post('types', { name: 'SHOPS' })).status, (await post('types', { name: 'bars' })).status, (await post('types', { name: ' ' })).status], [409, 409, 400])
  const shop = (await post('places', { name: 'Record store', cat: 'Shops', tags: ['vinyl', ' Vinyl ', '#Gifts'], days: [6, 5, 5], price: 'From $10' })).json.place
  eq('place: our type by name, tags tidied, days in order, price', [shop?.cat, shop?.tags, shop?.days, shop?.price], ['my-shops', ['Vinyl', 'Gifts'], [5, 6], 'From $10'])
  r = await post('places', { name: 'Gorge walk', cat: 'activity', tags: ['HIKING', 'vinyl'], days: [0, 1, 2, 3, 4, 5, 6] }, chloe)
  eq('place: a tag in use keeps its spelling; every day is any day', [r.json.place?.tags, r.json.place?.days], [['HIKING', 'Vinyl'], []])
  eq('place: bad tags and days', [(await post('places', { name: 'X', tags: 'hiking' })).status, (await post('places', { name: 'X', days: [7] })).status, (await post('places', { name: 'X', tags: 'abcdefghi'.split('') })).status], [400, 400, 400])
  r = await api('PUT', `/api/laneway/places/${shop.id}`, { token: chloe, body: { name: 'Record shop' } })
  eq('place: changing one thing leaves the rest', [r.json.place?.tags, r.json.place?.days, r.json.place?.price], [['Vinyl', 'Gifts'], [5, 6], 'From $10'])
  r = await api('DELETE', '/api/laneway/types/my-shops', { token: sam })
  ok('types: one in use stays', r.status === 409 && /1 thing is still in Shops/.test(r.json.error), r.json.error)
  r = await api('PUT', '/api/laneway/types/my-shops', { token: chloe, body: { name: 'Record shops' } })
  eq('types: renamed, its places with it', [r.json.types, (await state(sam)).places.find((p) => p.id === shop.id).cat], [[{ key: 'my-shops', name: 'Record shops' }], 'my-shops'])
  await api('PUT', `/api/laneway/places/${shop.id}`, { token: sam, body: { cat: 'activity', tags: [], days: [], price: null } })
  eq('types: removed once empty', (await api('DELETE', '/api/laneway/types/my-shops', { token: sam })).json.types, [])
  eq('types: a built-in one is not ours to remove', (await api('DELETE', '/api/laneway/types/food', { token: sam })).status, 404)
  const bar = (await post('places', { name: 'Wine room', cat: 'bar' })).json.place
  eq('plan: a bar in the evening is not dinner', (await post('plans', { date: w(6), time: '20:00', placeId: bar.id })).json.plan?.dinnerOut, false)
  const hike = (await post('ideas', { source: 'claude', title: 'Falls walk', cat: 'activity', tags: ['hiking'], days: [5, 6], price: 'Free' })).json.idea
  r = await post(`ideas/${hike.id}/accept`, {})
  eq('idea: its tags, days and price go with it', [r.json.place?.tags, r.json.place?.days, r.json.place?.price], [['HIKING'], [5, 6], 'Free'])

  /* ---------- films ---------- */
  r = await post('films', { title: 'Past Lives', where: 'Netflix' })
  const film = r.json.film
  eq('films: added, Sam keen', [r.status, r.json.created, film?.where, film?.keen.length, film?.watched], [201, true, 'Netflix', 1, false])
  r = await post('films', { title: 'past lives', year: 2023 }, chloe)
  eq('films: Chloe adding it too makes both keen and fills in the year', [r.status, r.json.created, r.json.film?.id === film.id, r.json.film?.keen.length, r.json.film?.year, r.json.film?.where], [200, false, true, 2, 2023, 'Netflix'])
  eq('films: another year is another film', (await post('films', { title: 'Past Lives', year: 1999 })).json.created, true)
  eq('films: bad ones', [(await post('films', { title: '' })).status, (await post('films', { title: 'X', year: 'soon' })).status], [400, 400])
  r = await api('PUT', `/api/laneway/films/${film.id}`, { token: chloe, body: { rating: 5 } })
  eq('films: rated is watched', [r.json.film?.watched, r.json.film?.rating], [true, 5])
  r = await api('PUT', `/api/laneway/films/${film.id}`, { token: sam, body: { watched: false } })
  eq('films: and back', [r.json.film?.watched, r.json.film?.rating], [false, null])
  eq('films: removed', [(await api('DELETE', `/api/laneway/films/${film.id}`, { token: sam })).json.removed, (await state(chloe)).films.length], [true, 1])

  /* ---------- the box for Claude ---------- */
  const jpeg = (size) => { const b = Buffer.alloc(size, 7); b.set([0xff, 0xd8, 0xff, 0xe0]); return b }
  const upload = async (bytes, token = sam, type = 'image/jpeg') => {
    const res = await fetch(`${BASE}/api/laneway/box`, { method: 'POST', headers: { 'content-type': type, authorization: `Bearer ${token}` }, body: bytes })
    return { status: res.status, json: await res.json() }
  }
  eq('box: empty', (await api('GET', '/api/laneway/box/next', { token: sam })).json, { ok: true, item: null, waiting: 0 })
  r = await upload(jpeg(5000))
  const shotId = r.json.item?.id
  eq('box: a screenshot waits', [r.status, r.json.item?.picture, r.json.item?.status], [201, true, 'new'])
  eq('box: not a JPEG, too big for Claude, far too big', [(await upload(Buffer.from('hello'))).status, (await upload(jpeg(110_000))).status, (await upload(jpeg(4_000_000))).status], [400, 413, 413])
  r = await post('box', { url: 'https://example.com/thing', note: 'is this on weekends?' }, chloe)
  const linkId = r.json.item?.id
  eq('box: a link waits too', [r.status, r.json.item?.picture, r.json.item?.url, r.json.item?.note], [201, false, 'https://example.com/thing', 'is this on weekends?'])
  eq('box: the same link is one errand', (await post('box', { url: 'https://example.com/thing' })).json.item?.id, linkId)
  eq('box: only web links', (await post('box', { url: 'javascript:alert(1)' })).status, 400)
  r = await api('GET', '/api/laneway/box/next', { token: chloe })
  eq('box: next is the oldest, with its picture', [r.json.item?.id, r.json.waiting, r.json.image?.mimeType, Buffer.from(r.json.image?.data ?? '', 'base64').equals(jpeg(5000))], [shotId, 2, 'image/jpeg', true])
  const pic = await fetch(`${BASE}/api/laneway/box/${shotId}/picture`, { headers: { authorization: `Bearer ${chloe}` } })
  eq('box: Chloe can see the picture', [pic.status, pic.headers.get('content-type'), (await pic.arrayBuffer()).byteLength], [200, 'image/jpeg', 5000])
  r = await api('PUT', `/api/laneway/box/${shotId}`, { token: sam, body: { status: 'stuck', reply: 'Which suburb?' } })
  eq('box: one Claude can\'t tell is set aside', [r.json.item?.status, r.json.item?.reply, (await api('GET', '/api/laneway/box/next', { token: sam })).json.item?.id], ['stuck', 'Which suburb?', linkId])
  r = await api('PUT', `/api/laneway/box/${shotId}`, { token: sam, body: { note: 'Fitzroy' } })
  eq('box: our answer puts it back', [r.json.item?.status, r.json.item?.reply, r.json.item?.note], ['new', null, 'Fitzroy'])
  eq('box: an idea naming nothing in the box adds nothing', [(await post('ideas', { source: 'claude', title: 'Ghost', boxId: 'nope' })).status, (await state(sam)).ideas.some((i) => i.title === 'Ghost')], [404, false])
  const found = (await post('ideas', { source: 'claude', title: 'Tiny bar', cat: 'bar', boxId: shotId })).json.idea
  await post('films', { title: 'Dune', boxId: shotId })
  eq('box: what was found settles it', [found?.boxId, (({ status, found: f }) => [status, f])((await state(sam)).box.find((b) => b.id === shotId))], [shotId, ['done', ['Tiny bar', 'Dune']]])

  // Looking, stepping past, and several places from one thing
  const boxOf = async (id) => (await state(sam)).box.find((b) => b.id === id)
  const nextAfter = async (after, token = sam) => api('GET', `/api/laneway/box/next${after ? `?after=${after}` : ''}`, { token })
  const second = (await post('box', { url: 'https://example.com/workshops' }, chloe)).json.item.id
  const third = (await post('box', { url: 'https://example.com/nothing' })).json.item.id
  const asItWas = (await state(sam)).box
  eq('box: one after another, to the end', [(await nextAfter()).json.item?.id, (await nextAfter(linkId, chloe)).json.item?.id, (await nextAfter(second)).json.item?.id, (await nextAfter(third)).json.item], [linkId, second, third, null])
  await api('GET', `/api/laneway/box/${second}`, { token: chloe })
  eq('box: looking takes nothing out', [(await state(sam)).box, (await nextAfter()).json.waiting], [asItWas, 3])
  const picks = []
  for (const [name, token] of [['Bonsai workshop', sam], ['Terrarium workshop', chloe], ['Candle workshop', sam]]) picks.push(await post('places', { name, cat: 'activity', source: 'claude', boxId: second }, token))
  eq('box: one thing, three places', [picks.map((x) => x.status), (await boxOf(second)).status, (await boxOf(second)).found], [[201, 201, 201], 'done', ['Bonsai workshop', 'Terrarium workshop', 'Candle workshop']])
  eq('box: on from one that is done', (await nextAfter(second)).json.item?.id, third)
  eq('box: an outsider cannot look, step past, answer or save from it', [
    (await api('GET', `/api/laneway/box/${third}`, { token: outsider })).status, (await nextAfter(third, outsider)).status,
    (await api('PUT', `/api/laneway/box/${third}`, { token: outsider, body: { status: 'done' } })).status, (await post('places', { name: 'Not theirs', boxId: third }, outsider)).status,
  ], [404, 404, 404, 404])
  await api('PUT', `/api/laneway/box/${third}`, { token: chloe, body: { status: 'done', reply: 'Nothing picked' } })
  eq('box: nothing picked closes it', (({ status, reply, found: f }) => [status, reply, f])(await boxOf(third)), ['done', 'Nothing picked', []])
  // What one of us puts in the box is asked for, even if it was turned down before
  const askedFor = (await post('box', { url: 'https://example.com/clay' })).json.item.id
  r = await post('ideas', { source: 'claude', title: 'Clay class', externalKey: 'clay-1', boxId: askedFor })
  eq('box: a deleted find from the box comes back', [r.status, r.json.idea?.boxId], [201, askedFor])
  await api('POST', `/api/laneway/ideas/${r.json.idea.id}/ignore`, { token: chloe })
  eq('box: turned down, the same errand does not bring it back', (await post('ideas', { source: 'claude', title: 'Clay class', externalKey: 'clay-1', boxId: askedFor })).json.idea?.status, 'ignored')
  const askedTwice = (await post('box', { url: 'https://example.com/clay?again' })).json.item.id
  r = await post('ideas', { source: 'claude', title: 'Clay class', externalKey: 'clay-1', boxId: askedTwice })
  eq('box: put in again, it does', [r.json.restored, r.json.idea?.status, r.json.idea?.boxId], [true, 'new', askedTwice])
  for (const id of [second, third, askedFor, askedTwice]) await api('DELETE', `/api/laneway/box/${id}`, { token: sam })
  const photos = () => fs.readdirSync(path.join(dataDir, 'photos'))
  eq('box: the picture is kept with the meal photos', photos(), [`box-${shotId}.jpg`])
  eq('box: removed, picture too', [(await api('DELETE', `/api/laneway/box/${shotId}`, { token: chloe })).status, photos(), (await state(sam)).box.length], [200, [], 1])

  /* ---------- removing ---------- */
  r = await api('DELETE', `/api/laneway/places/${nowhere.id}`, { token: chloe })
  eq('place: removed', r.json.removed, true)
  ok('place: gone from the list', !(await state(sam)).places.some((p) => p.id === nowhere.id))
  ok('plan: its calendar plan stays, with its title', (await state(sam)).plans.some((p) => p.placeId === nowhere.id && p.title === 'Nowhere special'))
  r = await api('DELETE', `/api/laneway/sits/${sit.id}`, { token: sam })
  eq('sit: removed', r.json.removed, true)
}

/** Straight on a database: a failure halfway, and a database from before Laneway owned its dinners out. */
function runOnDatabase() {
  const fresh = () => {
    const db = new DatabaseSync(':memory:')
    migrate(db)
    db.exec("INSERT INTO households (id) VALUES ('h'); INSERT INTO users (id, email, password_hash) VALUES ('u', 'u@example.com', 'x')")
    return db
  }
  const user = { id: 'u' }
  const count = (db, sql) => db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get().n
  const throws = (fn) => {
    try {
      fn()
      return false
    } catch {
      return true
    }
  }

  let db = fresh()
  const note = (body) => db.prepare("INSERT INTO lw_accounts (household_id, handle) VALUES ('h', ?)").run(body)
  withTx(db, () => {
    note('outer')
    throws(() => withTx(db, () => { note('inner'); throw new Error('no') }))
    withTx(db, () => note('inner2'))
  })
  eq('withTx: nests, and an inner failure undoes only the inner part', db.prepare('SELECT handle FROM lw_accounts ORDER BY handle').all().map((x) => x.handle), ['inner2', 'outer'])
  throws(() => withTx(db, () => { withTx(db, () => note('kept?')); throw new Error('no') }))
  eq('withTx: an outer failure undoes the inner part too', count(db, 'lw_accounts'), 2)

  // The meal plan refuses the change: the plan must not be left behind without its night.
  db.exec("INSERT INTO plan_entries (id, household_id, date, raw) VALUES ('meal', 'h', '2027-03-01', 'Curry'); CREATE TRIGGER stuck BEFORE DELETE ON plan_entries BEGIN SELECT RAISE(ABORT, 'stuck'); END")
  const dinnerOn = (date) => ({ date, title: 'Out', dinnerOut: true, replaceMeal: true })
  ok('createPlan: fails as a whole', throws(() => createPlan(db, 'h', user, dinnerOn('2027-03-01'))) && count(db, 'lw_plans') === 0)
  const { plan } = createPlan(db, 'h', user, dinnerOn('2027-03-02'))
  ok('updatePlan: fails as a whole', throws(() => updatePlan(db, 'h', plan.id, { date: '2027-03-01', title: 'Moved', replaceMeal: true })))
  eq('updatePlan: the plan is as it was', plansList(db, 'h').map((p) => [p.date, p.title]), [['2027-03-02', 'Out']])

  // An older database: copies in plan_entries, pointed at by meal_entry_id.
  db = fresh()
  db.exec(`
    ALTER TABLE lw_plans DROP COLUMN meal_cleared;
    ALTER TABLE lw_plans ADD COLUMN meal_entry_id TEXT;
    INSERT INTO lw_plans (id, household_id, date, title, dinner_out, meal_entry_id) VALUES
      ('linked', 'h', '2027-02-01', 'Linked', 1, 'e1'), ('replaced', 'h', '2027-02-02', 'Replaced', 1, 'e2'),
      ('cleared', 'h', '2027-02-03', 'Cleared', 1, 'gone'), ('moved', 'h', '2027-02-04', 'Moved', 1, 'e4');
    INSERT INTO plan_entries (id, household_id, date, kind, raw, note) VALUES
      ('e1', 'h', '2027-02-01', 'out', 'Out: Linked', 'From Laneway'), ('e2', 'h', '2027-02-02', 'dish', 'Curry', NULL),
      ('e4', 'h', '2027-02-05', 'out', 'Out: Moved', 'From Laneway'), ('own', 'h', '2027-02-06', 'out', 'Out: the pub', NULL);
  `)
  const nights = () => weekPayload(db, 'h', '2027-02-01').entries.map((e) => [e.date.slice(8), e.raw])
  migrate(db)
  const want = [['01', 'Out: Linked'], ['02', 'Curry'], ['05', 'Out: Moved'], ['06', 'Out: the pub']]
  eq('migration: the meal plan looks the same', nights(), want)
  eq('migration: the linked copy is gone, nothing else', db.prepare('SELECT id FROM plan_entries ORDER BY id').all().map((x) => x.id), ['e2', 'e4', 'own'])
  eq('migration: only the linked one counts as in the meal plan', plansList(db, 'h').filter((p) => p.inMealPlan).map((p) => p.id), ['linked'])
  migrate(db)
  eq('migration: running it again changes nothing', nights(), want)

  // From before bar was a type: a food place could be ticked "somewhere for a drink".
  db = fresh()
  for (const table of ['lw_places', 'lw_ideas']) for (const col of ['tags', 'days', 'price']) db.exec(`ALTER TABLE ${table} DROP COLUMN ${col}`)
  db.exec(`
    ALTER TABLE lw_ideas DROP COLUMN box_id;
    INSERT INTO lw_places (id, household_id, name, cat, drinks) VALUES ('pub', 'h', 'Pub', 'food', 1), ('cafe', 'h', 'Cafe', 'food', 0), ('walk', 'h', 'Walk', 'activity', 1);
    INSERT INTO lw_ideas (id, household_id, source, title, cat, drinks) VALUES ('i', 'h', 'claude', 'Rooftop', 'food', 1);
  `)
  migrate(db)
  const cats = () => Object.fromEntries(placesList(db, 'h').map((p) => [p.id, p.cat]))
  eq('migration: a place for a drink becomes a bar, nothing else moves', [cats().pub, cats().cafe, cats().walk, db.prepare('SELECT cat FROM lw_ideas').get().cat], ['bar', 'food', 'activity', 'bar'])
  db.exec("UPDATE lw_places SET cat = 'food' WHERE id = 'pub'")
  migrate(db)
  eq('migration: and only once, so changing one back sticks', cats().pub, 'food')
}

/* ---------- reading links: no server, no network ---------- */
async function readLinks() {
  const TODAY = '2027-01-01'
  for (const a of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', '::ffff:10.0.0.1', '::ffff:8.8.8.8', 'fe80::1', 'fd00::1', '64:ff9b::a00:1', '2002:a00:1::', '2001:db8::1', 'nonsense']) {
    ok(`links: ${a} is not public`, !isPublicAddress(a))
  }
  ok('links: ordinary addresses are', isPublicAddress('203.0.114.5') && isPublicAddress('8.8.8.8') && isPublicAddress('2606:4700::1111'))
  const may = (u) => fetchable(new URL(u))
  eq('links: numbers, odd ports, logins and bare names are refused', ['http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'https://example.com:8443/', 'https://me:pw@example.com/', 'http://localhost/', 'ftp://example.com/'].filter(may), [])
  ok('links: a web page is fine', may('https://example.com/x') && may('http://example.com:80/'))

  const page = (ld, head = '', body = '') => `<html><head><title>T</title>${head}${ld ? `<script type="application/ld+json">${typeof ld === 'string' ? ld : JSON.stringify(ld)}</script>` : ''}</head><body>${body}</body></html>`
  const read = (url, html, text) => unfurl(url, text, { today: TODAY, load: async () => ({ url, html, status: 200 }) })

  let d = await read('https://tix.example.com/jazz', page({ '@context': 'https://schema.org', '@graph': [{ '@type': 'Organization', name: 'Tix' }, {
    '@type': 'MusicEvent', name: 'Jazz &amp; Wine', description: 'A night of <b>jazz</b>.', startDate: '2027-02-06T08:30:00Z', endDate: '2027-02-06T11:00:00Z',
    location: { '@type': 'Place', name: 'The Jazzlab', address: { streetAddress: '27 Leslie St', addressLocality: 'Brunswick' }, geo: { latitude: '-37.7689', longitude: '144.9634' } },
    offers: [{ price: '39.00', priceCurrency: 'AUD' }, { '@type': 'AggregateOffer', lowPrice: 25, highPrice: 65.5, priceCurrency: 'AUD' }] }] }))
  eq('links: an event gives its name, type, price range, place and Melbourne time', [d.name, d.cat, d.price, d.address, d.area, d.lat, d.eventDate, d.eventTime, d.more, d.caption, d.read],
    ['Jazz & Wine', 'event', '$25 to $65.50', '27 Leslie St, Brunswick', 'Brunswick', -37.7689, '2027-02-06', '19:30', ['At The Jazzlab'], 'A night of jazz .', 'page'])
  d = await read('https://gallery.example.com/show', page({ '@type': 'ExhibitionEvent', name: 'Big show', startDate: '2026-11-01', endDate: '2027-04-12', isAccessibleForFree: true }))
  eq('links: one already running has no set date, and says when it ends', [d.price, d.eventDate, d.more], ['Free', null, ['On until 12 Apr 2027']])
  d = await read('https://eat.example.com/restaurants/nonna', page({ '@type': ['Restaurant', 'LocalBusiness'], name: 'Nonna', priceRange: '$$', servesCuisine: 'Italian, Pizza', openingHours: ['We-Sa 17:00-22:00', 'Su 12:00-15:00'], address: '1 High St, Northcote' }))
  eq('links: a restaurant gives price range, cuisine as tags and the days it opens', [d.cat, d.price, d.tags, d.days, d.address, d.more], ['food', '$$', ['Italian', 'Pizza'], [2, 3, 4, 5, 6], '1 High St, Northcote', ['Open We-Sa 17:00-22:00, Su 12:00-15:00']])
  d = await read('https://pub.example.com/', page({ '@type': 'BarOrPub', name: 'The Pub', openingHoursSpecification: [{ dayOfWeek: ['https://schema.org/Friday', 'Saturday'], opens: '16:00:00', closes: '01:00:00' }, { dayOfWeek: 'Monday', opens: '00:00', closes: '00:00' }] }))
  eq('links: a bar is a bar, and a closed day is not an open one', [d.cat, d.days, d.more], ['bar', [4, 5], ['Open Fri, Sat 16:00 to 01:00']])
  d = await read('https://letterboxd.com/film/past-lives/', page('/* <![CDATA[ */ {"@type":"Movie","name":"Past Lives","releasedEvent":[{"startDate":"2023"}]} /* ]]> */', '<meta property="og:title" content="Past Lives (2023)">'))
  eq('links: a film is a film', d.film, { title: 'Past Lives', year: 2023 })
  d = await read('https://shop.example.com/class', page(null, '<meta property="og:title" content="Pottery class | Clay Shop"><meta property="product:price:amount" content="95"><meta property="product:price:currency" content="AUD"><meta property="og:description" content="Make a bowl, don\'t &quot;worry&quot;.">'))
  eq('links: preview tags alone give a name, price and note', [d.name, d.price, d.caption], ['Pottery class', '$95', 'Make a bowl, don\'t "worry".'])
  eq('links: a price only in the words', (await read('https://a.example.com/', page(null, '', '<script>var x = "tickets $99"</script><p>Tickets from <b>$25</b> at the door</p>'))).price, 'From $25')
  const priceIn = async (words) => (await read('https://a.example.com/', page(null, '', `<p>${words}</p>`))).price
  eq('links: words that are no price, or not clearly the price', [await priceIn('Win $1000 today'), await priceIn('Adults from $56, children $28'), await priceIn('Free entry for kids')], [null, null, null])
  eq('links: a page listing many events is none of them', readPage(page([{ '@type': 'Event', name: 'A', startDate: '2027-02-01' }, { '@type': 'Event', name: 'B', startDate: '2027-02-02' }]), TODAY).eventDate, undefined)
  eq('links: broken data does no harm', (await read('https://a.example.com/', page('{"@type": "Event", ', '<meta property="og:title" content="Fine">'))).name, 'Fine')
  d = await unfurl('https://a.example.com/x', 'Hot pot place', { today: TODAY, load: async () => { throw new Error('no') } })
  eq('links: a site that says no still leaves the link and our words', [d.read, d.url, d.name], ['blocked', 'https://a.example.com/x', 'Hot pot place'])
  eq('links: guessing', ['Wine bar in Fitzroy', 'Espresso bar', 'Noodle bar', 'Jazz festival', 'Gorge walk'].map(guessCat), ['bar', 'food', 'food', 'event', 'activity'])
}

try {
  runOnDatabase()
  await readLinks()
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
