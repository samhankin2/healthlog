#!/usr/bin/env node
/**
 * Bingo API test: no network, no dependencies.
 *
 * Boots `server/index.js` with a temp DATA_DIR, a day it can move (BINGO_TODAY=@file)
 * and one fake site standing in for Letterboxd, Goodreads, Wikidata and a push
 * service, then walks SPEC §6 "Bingo".
 *
 *   node qa/bingo-api-test.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import { createPublicKey, verify } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0
let fail = 0
const ok = (name, cond, detail = '') => {
  cond ? pass++ : fail++
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && detail ? `: ${detail}` : ''}`)
}
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)

/* ---------- the fake outside world ---------- */
const world = { films: [], shelf: [], down: false, lookups: [], pushes: [], pushStatus: 201 }
const film = (id, day, title, tmdb, extra = '') =>
  `<item><title>${title}</title><guid isPermaLink="false">letterboxd-watch-${id}</guid><letterboxd:watchedDate>${day}</letterboxd:watchedDate><letterboxd:rewatch>No</letterboxd:rewatch><letterboxd:filmTitle>${title}</letterboxd:filmTitle><letterboxd:filmYear>2019</letterboxd:filmYear><letterboxd:memberRating>4.5</letterboxd:memberRating>${tmdb ? `<tmdb:movieId>${tmdb}</tmdb:movieId>` : ''}${extra}</item>`
const book = (id, title, author) => `  <div class="gr_custom_each_container_1">\n <div class="gr_custom_rating_1"><span class=" staticStars notranslate" title="really liked it"><img /></span></div><div class="gr_custom_title_1"><a rel="nofollow" href="https://www.goodreads.com/review/show/${id}?utm_medium=api">${title}</a></div><div class="gr_custom_author_1">by <a href="https://www.goodreads.com/author/show/1.X">${author}</a></div></div>`
const COUNTRIES = { 496243: [['Q884', 'South Korea']], 976893: [['Q183', 'Germany'], ['Q17', 'Japan']] }
const fake = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const send = (body, status = 200) => res.writeHead(status).end(body)
  if (u.pathname.startsWith('/push/')) {
    world.pushes.push({ path: u.pathname, auth: req.headers.authorization, length: req.headers['content-length'] ?? '0' })
    return send('', world.pushStatus)
  }
  if (world.down) return send('no', 503)
  if (u.pathname === '/filmfan/rss/') return send(`<?xml version="1.0"?><rss version="2.0"><channel>${world.films.join('')}<item><guid>letterboxd-list-9</guid><title>A list</title></item></channel></rss>`)
  if (u.pathname.startsWith('/review/custom_widget/77.')) {
    const html = `<div class="gr_custom_container_1">${world.shelf.join('')}</div>`
    return send(`  var widget_code = '${html.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"').replace(/\//g, '\\/').replace(/\n/g, '\\n')}'\n  var widget_div = document.getElementById('x')`)
  }
  if (u.pathname.startsWith('/review/custom_widget/')) return send("  var widget_code = '  widget is not correct.\\n'\n  var widget_div = 1")
  if (u.pathname === '/sparql') {
    const ids = [...u.searchParams.get('query').matchAll(/"(\d+)"/g)].map((m) => m[1])
    return send(JSON.stringify({ results: { bindings: ids.flatMap((id) => (COUNTRIES[id] ?? []).map(([q, name]) => ({ id: { value: id }, film: { value: `http://w/Q${id}` }, country: { value: `http://w/${q}` }, countryLabel: { value: name } }))) } }))
  }
  if (u.pathname === '/search') {
    world.lookups.push(u.searchParams.get('q'))
    return send(JSON.stringify(/High Street/.test(u.searchParams.get('q')) ? [{ lat: '-37.8', lon: '145.03', display_name: '12 High Street, Kew' }] : []))
  }
  if (u.pathname === '/wdapi') return send(JSON.stringify({ claims: { P495: ['Q17', 'Q183'].map((id) => ({ mainsnak: { datavalue: { value: { id } } } })) } }))
  send('nope', 404)
})
await new Promise((r) => fake.listen(0, '127.0.0.1', r))
const FAKE = `http://127.0.0.1:${fake.address().port}`

/* ---------- the server ---------- */
const port = 26000 + Math.floor(Math.random() * 2000)
const BASE = `http://127.0.0.1:${port}`
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'healthlog-bingo-qa-'))
const dayFile = path.join(dataDir, 'today.txt')
const setDay = (d) => fs.writeFileSync(dayFile, d)
setDay('2026-12-31')
const env = {
  ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, DIST_DIR: '', AI_MOCK: '1', OPENCODE_API_KEY: '', BACKUPS: 'off', GARMIN: 'off', ACCESS_LOG: 'off', RATE_LIMIT: 'off',
  BINGO_SYNC: 'off', BINGO_TODAY: `@${dayFile}`, GEOCODE_URL: FAKE, LETTERBOXD_URL: FAKE, GOODREADS_URL: FAKE, WIKIDATA_SPARQL_URL: `${FAKE}/sparql`, WIKIDATA_API_URL: `${FAKE}/wdapi`, BINGO_PUSH_TEST_HOST: new URL(FAKE).host,
}
Object.assign(process.env, env) // the modules imported at the end read the same settings
let log = ''
const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
for (const s of [server.stdout, server.stderr]) s.on('data', (b) => (log += b))
for (let i = 0; ; i++) {
  if (await fetch(`${BASE}/api/health`).then((r) => r.ok, () => false)) break
  if (i > 150 || server.exitCode !== null) throw new Error(`server did not start\n${log}`)
  await new Promise((r) => setTimeout(r, 100))
}
async function http_(method, route, token, body) {
  const res = await fetch(BASE + route, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, json: await res.json().catch(() => null) }
}
async function user(email) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'server', 'cli.js'), 'user', 'create', '--email', email, '--password', 'bingo-pass-1'], { env, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stdout + r.stderr)
  const l = await http_('POST', '/api/auth/login', null, { email, password: 'bingo-pass-1' })
  return { token: l.json.token, id: l.json.user.id }
}

let db
let S // the card after the last call
let T
async function call(method, route, body, token = T) {
  const r = await http_(method, `/api/bingo${route}`, token, body)
  if (r.json?.state && token === T) S = r.json.state
  return { status: r.status, error: r.json?.error, ...r.json }
}
const sq = (key) => S.squares.find((s) => s.key === key)

try {
  const [a, b] = await Promise.all([user('a@example.com'), user('b@example.com')])
  T = a.token
  db = new DatabaseSync(path.join(dataDir, 'healthlog.db'))
  db.exec('PRAGMA busy_timeout = 5000')
  let actN = 0
  const activity = (day, type, km, seconds, time = '08:00:00', source = 'garmin') => {
    const id = `act-${++actN}`
    db.prepare('INSERT INTO activities (id, user_id, source, external_id, name, type, start_local, day, duration_s, distance_m, avg_hr, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 150, ?)').run(id, a.id, source, id, 'Melbourne Running', type, `${day}T${time}`, day, seconds, km * 1000, day)
    return id
  }

  /* ---------- the empty card ---------- */
  eq('signed out: 401', (await http_('GET', '/api/bingo/state')).status, 401)
  await call('GET', '/state?tz=Australia/Melbourne')
  eq('36 squares, 14 lines', [S.squares.length, S.lines.length], [36, 14])
  ok('every square key is its own', new Set(S.squares.map((s) => s.key)).size === 36)
  ok('nothing crossed off or running', S.squares.every((s) => !s.doneOn && !s.run))
  ok('each line is six different squares', S.lines.every((l) => new Set(l.cells).size === 6))
  const ember = await call('POST', '/entries', { kind: 'restaurant', title: 'Ember & Rye', area: 'Kew', cuisine: 'Burmese', been: false })
  eq('a restaurant can go on the list early, not counted yet', [ember.status, S.entries.map((e) => [e.n, e.title, e.area, e.todo]), sq('restaurants').count, sq('cuisines').count], [201, [[1, 'Ember & Rye', 'Kew', true]], 0, 0])
  const about = () => S.entries.find((e) => e.id === ember.id)
  eq('unknown by name: listed, just not on the map', [about().lat, world.lookups], [undefined, ['Ember & Rye, Kew, Melbourne, Victoria']])
  await call('PUT', `/entries/${ember.id}`, { address: '12 High Street', about: 'Wood fire.', dishes: ['Tea leaf salad $18', ' ', 'Mohinga'], hours: 'Tue to Sun 5pm to late', menu: 'ember.example/menu', book: 'tel:03 9000 0000' })
  eq('its address puts it on the map', [about().lat, about().lng, world.lookups.at(-1)], [-37.8, 145.03, '12 High Street, Kew, Melbourne, Victoria'])
  eq('and its card has the details', [about().about, about().dishes, about().hours, about().menu, about().book, about().seen], ['Wood fire.', ['Tea leaf salad $18', 'Mohinga'], 'Tue to Sun 5pm to late', 'https://ember.example/menu', 'tel:0390000000', '2026-12-31'])
  eq('a link has to be a web address', [(await call('PUT', `/entries/${ember.id}`, { menu: 'javascript:alert(1)' })).status, (await call('PUT', `/entries/${ember.id}`, { menu: 'nope' })).status, about().menu], [400, 400, 'https://ember.example/menu'])
  eq('half a place on the map: 400', (await call('PUT', `/entries/${ember.id}`, { lat: -37.8 })).status, 400)
  await call('PUT', `/entries/${ember.id}`, { address: '1 Nowhere Lane' })
  eq('a new address drops the old pin', [about().lat, about().about], [undefined, 'Wood fire.'])
  await call('PUT', `/entries/${ember.id}`, { address: '1 Nowhere Lane', lat: -37.81, lng: 145.02 })
  await call('PUT', `/entries/${ember.id}`, { note: 'Ask for the counter' })
  eq('a pin set by hand stays', [about().lat, about().lng], [-37.81, 145.02])
  await call('POST', '/entries', { kind: 'restaurant', title: 'ember & rye', been: false, about: 'Burmese over wood fire.', source: 'claude' })
  eq('Claude can fill in the details of one on the list', [S.entries.length, about().about, about().todo, about().dishes.length], [1, 'Burmese over wood fire.', true, 2])
  eq('but not ticked off early', (await call('PUT', `/entries/${ember.id}`, { been: true })).status, 400)
  eq('before 1 January nothing can be logged', (await call('POST', '/entries', { kind: 'film', title: 'Early' })).status, 400)

  /* ---------- crossing off ---------- */
  setDay('2027-01-05')
  await call('PUT', '/squares/pasta', { done: true })
  eq('cross off by hand', [sq('pasta').doneOn, sq('pasta').doneHow], ['2027-01-05', 'hand'])
  await call('PUT', '/squares/pasta', { day: '2027-01-03' })
  eq('change the day', sq('pasta').doneOn, '2027-01-03')
  await call('PUT', '/squares/pasta', { done: false })
  eq('undo', sq('pasta').doneOn, null)
  eq('a day that hasn’t happened: 400', (await call('PUT', '/squares/pasta', { done: true, day: '2027-02-01' })).status, 400)
  eq('last year: 400', (await call('PUT', '/squares/pasta', { done: true, day: '2026-12-31' })).status, 400)
  eq('no such square: 404', (await call('PUT', '/squares/nope', { done: true })).status, 404)
  await call('PUT', '/squares/pasta', { rule: 'Ravioli only', note: 'Buy semolina' })
  eq('what counts and notes', [sq('pasta').rule, sq('pasta').note], ['Ravioli only', 'Buy semolina'])
  await call('PUT', '/squares/pasta', { rule: '' })
  eq('clearing the rule brings the default back', sq('pasta').rule, 'Dough made and shaped by hand.')
  for (const i of S.lines.find((l) => l.id === 'row-4').cells) await call('PUT', `/squares/${S.squares[i].key}`, { done: true })
  eq('a full row is a line', S.lines.filter((l) => l.done).map((l) => l.id), ['row-4'])
  for (const i of S.lines.find((l) => l.id === 'row-4').cells) await call('PUT', `/squares/${S.squares[i].key}`, { done: false })

  /* ---------- counts ---------- */
  for (let i = 1; i <= 4; i++) await call('POST', '/entries', { kind: 'bake', title: `Bake ${i}`, day: `2027-01-0${i}` })
  eq('four bakes: still open', [sq('bakes').count, sq('bakes').doneOn], [4, null])
  const fifth = await call('POST', '/entries', { kind: 'bake', title: 'Focaccia' })
  eq('the fifth crosses it off, on its day', [sq('bakes').doneOn, sq('bakes').doneHow], ['2027-01-05', 'goal'])
  await call('PUT', '/squares/bakes', { done: false })
  await call('POST', '/entries', { kind: 'bake', title: 'Sixth' })
  eq('uncrossed by hand: stays open', [sq('bakes').count, sq('bakes').doneOn], [6, null])
  await call('PUT', '/squares/bakes', { done: true })
  await call('PUT', '/squares/bakes', { done: false })
  for (const e of S.entries.filter((e) => e.kind === 'bake').slice(0, 2)) await call('DELETE', `/entries/${e.id}`)
  await call('POST', '/entries', { kind: 'bake', title: 'Again' })
  eq('below the goal and back up: crosses off again', sq('bakes').doneHow, 'goal')
  await call('DELETE', `/entries/${S.entries.find((e) => e.kind === 'bake').id}`)
  eq('taking one away uncrosses it', sq('bakes').doneOn, null)
  eq('a removed entry can’t be edited', (await call('PUT', `/entries/${fifth.id}`, { title: 'x' })).status, 404)

  await call('POST', '/entries', { kind: 'cuisine', title: 'Ethiopian' })
  const soi = await call('POST', '/entries', { kind: 'restaurant', title: 'Soi 38', cuisine: 'Thai' })
  await call('POST', '/entries', { kind: 'restaurant', title: 'ember & rye', day: '2027-01-02' })
  const five = () => S.entries.filter((e) => e.kind === 'restaurant').sort((x, y) => x.n - y.n).map((e) => [e.n, e.title, e.todo ? null : e.day])
  eq('logging one on the list ticks that one', five(), [[1, 'Ember & Rye', '2027-01-02'], [2, 'Soi 38', '2027-01-05']])
  eq('and its cuisine now counts', sq('cuisines').count, 3)
  await call('PUT', `/entries/${ember.id}`, { been: false })
  eq('untick: back on the list with no day', [five()[0], sq('restaurants').count, sq('cuisines').count], [[1, 'Ember & Rye', null], 1, 2])
  await call('PUT', `/entries/${ember.id}`, { been: true })
  eq('ticked again, today', [five()[0], sq('restaurants').count], [[1, 'Ember & Rye', '2027-01-05'], 2])
  await call('PUT', `/entries/${ember.id}`, { cuisine: null })
  eq('the same one twice: 409', (await call('POST', '/entries', { kind: 'restaurant', title: 'Ember & Rye', been: false })).status, 409)
  for (const t of ['Embla', 'Tipo 00', 'Bar Liberty']) await call('POST', '/entries', { kind: 'restaurant', title: t, been: false })
  const six = await call('POST', '/entries', { kind: 'restaurant', title: 'Napier Quarter' })
  ok('a sixth is refused, naming the five', six.status === 409 && /Ember & Rye, Soi 38, Embla, Tipo 00, Bar Liberty/.test(six.error), six.error)
  await call('DELETE', `/entries/${S.entries.find((e) => e.title === 'Embla').id}`)
  await call('POST', '/entries', { kind: 'restaurant', title: 'Saba’s', been: false })
  eq('a swap takes the free place', five().map((x) => x[1]), ['Ember & Rye', 'Soi 38', 'Saba’s', 'Tipo 00', 'Bar Liberty'])
  eq('a restaurant with a new cuisine moves both squares', [sq('restaurants').count, sq('cuisines').count], [2, 2])
  await call('POST', '/entries', { kind: 'cuisine', title: ' thai ' })
  eq('the same cuisine counts once', sq('cuisines').count, 2)
  await call('PUT', `/entries/${soi.id}`, { title: 'Soi 38, Melbourne' })
  eq('changing the name keeps the cuisine', S.entries.find((e) => e.id === soi.id).cuisine, 'Thai')

  /* ---------- the five are places on the Laneway list ---------- */
  for (const [me, other] of [[a, 'b@example.com'], [b, 'a@example.com']]) await http_('PUT', '/api/partner', me.token, { email: other })
  const lane = (method, route, body, token = b.token) => http_(method, `/api/laneway${route}`, token, body)
  const places = async () => (await lane('GET', '/state')).json.places
  const placeOf = async (name) => (await places()).find((p) => p.name === name)
  const entryOf = (title) => S.entries.find((e) => e.title === title)
  eq('laneway: the partner sees the five, as Bingo’s', (await places()).filter((p) => p.bingo.length).map((p) => p.name).sort(), ['Bar Liberty', 'Ember & Rye', 'Saba’s', 'Soi 38, Melbourne', 'Tipo 00'])
  const emberPlace = await placeOf('Ember & Rye')
  eq('laneway: with where it is, and who picked it', [emberPlace.area, emberPlace.address, emberPlace.lat, emberPlace.bingo, emberPlace.keen], ['Kew', '1 Nowhere Lane', -37.81, [{ userId: a.id, day: '2027-01-05' }], [a.id]])
  eq('laneway: crossed off on the card is tried, the rest are not', [emberPlace.tried, (await placeOf('Tipo 00')).tried], [true, false])
  ok('laneway: one taken off the five stays on the list, as any other', (await placeOf('Embla'))?.bingo.length === 0)
  eq('stored once: the card’s own row has no address', Object.keys(JSON.parse(db.prepare('SELECT data FROM bg_entries WHERE id = ?').get(ember.id).data)).filter((k) => ['area', 'address', 'lat', 'lng'].includes(k)), [])

  await lane('PUT', `/places/${emberPlace.id}`, { name: 'Ember and Rye', address: '12 High Street' , lat: -37.8, lng: 145.03 })
  await call('GET', '/state')
  eq('edited in Laneway: the card follows', [entryOf('Ember and Rye')?.address, entryOf('Ember and Rye')?.lat, entryOf('Ember and Rye')?.about], ['12 High Street', -37.8, 'Burmese over wood fire.'])
  await call('PUT', `/entries/${ember.id}`, { title: 'Ember & Rye', area: 'Kew East' })
  eq('edited on the card: Laneway follows', [(await placeOf('Ember & Rye'))?.area, (await placeOf('Ember & Rye'))?.id], ['Kew East', emberPlace.id])

  const no = await lane('PUT', `/places/${emberPlace.id}`, { tried: false })
  ok('laneway: cannot say untried while the card says been', no.status === 409 && /crossed off on A's Bingo card/.test(no.json.error), JSON.stringify(no.json))
  await call('PUT', `/entries/${ember.id}`, { been: false })
  eq('uncrossed on the card: to try again in Laneway', (await placeOf('Ember & Rye')).tried, false)
  await call('PUT', `/entries/${ember.id}`, { been: true })
  const gone = await lane('DELETE', `/places/${emberPlace.id}`)
  ok('laneway: one of the five cannot be taken off the list', gone.status === 409 && /one of the five on A's Bingo card/.test(gone.json.error), JSON.stringify(gone.json))
  await lane('PUT', `/places/${(await placeOf('Tipo 00')).id}`, { tried: true })
  await call('GET', '/state')
  eq('tried in Laneway does not cross it off the card', entryOf('Tipo 00').todo, true)

  await lane('POST', '/places', { name: 'Gimlet', cat: 'food', area: 'CBD', address: '33 Russell St', note: 'Chloe found it' })
  await call('DELETE', `/entries/${entryOf('Bar Liberty').id}`)
  await call('POST', '/entries', { kind: 'restaurant', title: 'gimlet', area: 'Melbourne', been: false })
  const gimlet = (await places()).filter((p) => /gimlet/i.test(p.name))
  eq('choosing one already on the list uses that place', [gimlet.length, gimlet[0].note, gimlet[0].area, gimlet[0].keen.length, entryOf('Gimlet')?.address], [1, 'Chloe found it', 'CBD', 2, '33 Russell St'])

  // Restaurants from before: everything in the entry itself. This is what the server does at its next start.
  const { linkRestaurants } = await import(pathToFileURL(path.join(ROOT, 'server', 'lib', 'bingo', 'store.js')).href)
  db.exec('PRAGMA foreign_keys = ON')
  await lane('POST', '/places', { name: 'Old Place', cat: 'food', note: 'Already here' }, a.token)
  const old = db.prepare("INSERT INTO bg_entries (id, user_id, kind, day, title, data, created_at) VALUES (?, ?, 'restaurant', '2027-01-01', ?, ?, '2026-12-01')")
  old.run('old1', b.id, 'Old place', JSON.stringify({ n: 1, todo: true, area: 'Carlton', address: '9 Elgin St', lat: -37.79, lng: 144.97, about: 'Pasta' }))
  old.run('old2', b.id, 'Older Place', JSON.stringify({ n: 2, todo: true, address: '5 High Street', hours: 'Late' }))
  const before = (await places()).length
  eq('older restaurants get their places at the next start', await linkRestaurants(db), 2)
  const cardB = (await call('GET', '/state', undefined, b.token)).state.entries.filter((e) => e.kind === 'restaurant').sort((x, y) => x.n - y.n)
  eq('their card reads the same', cardB.map((e) => [e.title, e.area, e.address, e.lat, e.about, e.hours]), [['Old Place', 'Carlton', '9 Elgin St', -37.79, 'Pasta', null], ['Older Place', null, '5 High Street', -37.8, null, 'Late']])
  eq('one matched by name, one new', [(await places()).length - before, (await placeOf('Old Place')).note, (await placeOf('Older Place')).keen], [1, 'Already here', [b.id]])
  eq('and only once', await linkRestaurants(db), 0)
  for (const id of ['old1', 'old2']) await call('DELETE', `/entries/${id}`, undefined, b.token)

  for (let i = 3; i <= 10; i++) await call('POST', '/entries', { kind: 'cuisine', title: `Cuisine ${i}` })
  eq('the tenth crosses it off', [sq('cuisines').count, sq('cuisines').doneHow], [10, 'goal'])

  await call('POST', '/entries', { kind: 'veg', title: 'Kohlrabi' })
  eq('one vegetable a month', (await call('POST', '/entries', { kind: 'veg', title: 'Okra' })).status, 409)
  eq('not for a month to come', (await call('POST', '/entries', { kind: 'veg', title: 'Okra', month: '2027-03' })).status, 400)
  await call('PUT', `/entries/${S.entries.find((e) => e.kind === 'veg').id}`, { note: 'Like a sweet radish' })
  eq('vegetable note keeps its month', S.entries.filter((e) => e.kind === 'veg').map((e) => [e.month, e.note]), [['2027-01', 'Like a sweet radish']])
  await call('POST', '/entries', { kind: 'flag', code: 'fr', title: 'France' })
  await call('POST', '/entries', { kind: 'flag', code: 'fr', title: 'France' })
  eq('a flag counts once', sq('flags').count, 1)
  await call('POST', '/entries', { kind: 'journal', goals: [{ text: 'Run three times' }, { text: ' ' }] })
  eq('goals alone aren’t a journal entry', sq('journal').count, 0)
  await call('POST', '/entries', { kind: 'journal', note: 'Good week.' })
  eq('same week: one entry, goals kept', [sq('journal').count, S.entries.filter((e) => e.kind === 'journal').map((e) => [e.week, e.goals])], [1, [['2027-01-04', [{ text: 'Run three times', done: false }]]]])
  await call('POST', '/entries', { kind: 'journal', week: '2027-01-01', note: 'First days.' })
  eq('the week of 1 January starts in December', S.entries.filter((e) => e.kind === 'journal').map((e) => [e.week, e.day]), [['2027-01-04', '2027-01-04'], ['2026-12-28', '2027-01-01']])
  await call('POST', '/entries', { kind: 'practice', square: 'handstand', title: '4 seconds' })
  eq('practice needs a practice square', (await call('POST', '/entries', { kind: 'practice', square: 'pasta', title: 'x' })).status, 400)

  /* ---------- Letterboxd ---------- */
  eq('not a username: 400', (await call('PUT', '/settings', { letterboxd: 'https://example.com/x y' })).status, 400)
  const mine = await call('POST', '/entries', { kind: 'film', title: 'Parasite', day: '2027-01-02', place: 'cinema', country: 'South Korea' })
  world.films = [film(1, '2027-01-03', 'Parasite', 496243), film(2, '2027-01-04', 'Perfect Days &amp; Nights', 976893), film(3, '2026-12-30', 'Last year', 1)]
  let r = await call('PUT', '/settings', { letterboxd: 'https://letterboxd.com/FilmFan/' })
  eq('connects and reads straight away', [S.sync.letterboxd.name, r.added.films, S.sync.letterboxd.error], ['filmfan', 1, null])
  const films = () => S.entries.filter((e) => e.kind === 'film')
  eq('the film logged by hand is linked, not doubled', films().map((f) => [f.title, f.day, f.place ?? null]), [['Perfect Days & Nights', '2027-01-04', null], ['Parasite', '2027-01-03', 'cinema']])
  eq('main country first', films().map((f) => f.country), ['Japan', 'South Korea'])
  eq('one film moves three squares', ['films', 'cinema', 'film-countries'].map((k) => sq(k).count), [2, 1, 2])
  const pd = films()[0]
  await call('PUT', `/entries/${pd.id}`, { place: 'home', country: 'Germany', day: '2027-01-02' })
  world.films[0] = world.films[0].replace('letterboxd-watch-1', 'letterboxd-review-1')
  await call('POST', '/sync', {})
  eq('a sync keeps corrections, and a review isn’t a second viewing', films().filter((f) => f.id === pd.id).map((f) => [f.place, f.country, f.day]).concat([[films().length]]), [['home', 'Germany', '2027-01-02'], [2]])
  await call('DELETE', `/entries/${pd.id}`)
  await call('POST', '/sync', {})
  eq('a removed film stays removed', films().map((f) => f.title), ['Parasite'])
  world.down = true
  await call('POST', '/sync', {})
  ok('a site that is down shows as an error, films stay', /Letterboxd answered with an error/.test(S.sync.letterboxd.error) && films().length === 1, S.sync.letterboxd.error)
  world.down = false
  await call('POST', '/sync', {})
  eq('and clears itself', S.sync.letterboxd.error, null)
  ok('mine is the same entry', films()[0].id === mine.id)

  /* ---------- Goodreads ---------- */
  world.shelf = [book(11, 'The Long Ships', 'Frans Bengtsson'), book(10, 'Emma\'s "War"', 'D. Scroggins')]
  await call('PUT', '/settings', { goodreads: 'https://www.goodreads.com/user/show/77-someone' })
  eq('books already there aren’t counted', [sq('books').count, S.shelf.map((s) => s.title)], [0, ['The Long Ships', 'Emma\'s "War"']])
  await call('POST', '/shelf/gr:11', { day: '2027-01-02' })
  eq('"I read that this year"', [sq('books').count, S.shelf.length], [1, 1])
  setDay('2027-01-09')
  world.shelf.unshift(book(12, 'Piranesi', 'Susanna Clarke'))
  r = await call('POST', '/sync', {})
  const piranesi = S.entries.find((e) => e.title === 'Piranesi')
  eq('a new book on the shelf counts, and asks about the date', [r.added.books, piranesi?.day, piranesi?.check, piranesi?.rating, piranesi?.author], [1, '2027-01-09', true, 4, 'Susanna Clarke'])
  await call('PUT', `/entries/${piranesi.id}`, { check: false, day: '2027-01-08' })
  await call('POST', '/sync', {})
  eq('answered once', S.entries.filter((e) => e.title === 'Piranesi').map((e) => [e.day, e.check ?? null]), [['2027-01-08', null]])
  await call('PUT', '/settings', { goodreads: '12345' })
  ok('a profile that isn’t there says so', /no public profile/.test(S.sync.goodreads.error))
  await call('PUT', '/settings', { goodreads: null })
  eq('disconnect: the books stay', [S.sync.goodreads.id, sq('books').count, S.shelf.length], [null, 2, 0])

  /* ---------- streaks ---------- */
  setDay('2027-02-01')
  eq('nothing to tick before starting', (await call('POST', '/streaks/brick-phone/day', {})).status, 409)
  await call('POST', '/streaks/brick-phone/start', {})
  eq('day 1, not done yet', [sq('brick-phone').run.dayNumber, sq('brick-phone').run.length, sq('brick-phone').run.finishOn], [1, 0, '2027-03-02'])
  eq('only one run at a time', (await call('POST', '/streaks/brick-phone/start', {})).status, 409)
  await call('POST', '/streaks/brick-phone/day', {})
  setDay('2027-02-04')
  await call('GET', '/state')
  eq('two days not answered', sq('brick-phone').run.missing, ['2027-02-02', '2027-02-03'])
  await call('POST', '/streaks/brick-phone/day', { day: '2027-02-02', through: '2027-02-03' })
  eq('yes to both: three in a row', [sq('brick-phone').run.length, sq('brick-phone').run.missing], [3, []])
  setDay('2027-02-06')
  await call('POST', '/streaks/brick-phone/day', {})
  await call('POST', '/streaks/brick-phone/miss', { day: '2027-02-05' })
  eq('Thursday unanswered is still asked first', sq('brick-phone').best.days, 3)
  eq('no: the run ends, days after it carry on as a new one', [sq('brick-phone').run?.startedOn, sq('brick-phone').run?.length], ['2027-02-06', 1])
  await call('POST', '/streaks/brick-phone/resume', {})
  eq('undo a miss: one run again, the day still to answer', [sq('brick-phone').run.startedOn, sq('brick-phone').run.days.length, sq('brick-phone').run.missing], ['2027-02-01', 4, ['2027-02-04', '2027-02-05']])
  await call('POST', '/streaks/brick-phone/miss', { day: '2027-02-05' })
  await call('POST', '/streaks/brick-phone/miss', { day: '2027-02-06' })
  eq('a miss with nothing after it: back to not started', [sq('brick-phone').run, sq('brick-phone').best.days], [null, 3])
  await call('POST', '/streaks/brick-phone/start', { day: '2027-02-06' })
  await call('POST', '/streaks/brick-phone/day', { day: '2027-02-06' })
  await call('POST', '/streaks/brick-phone/end', {})
  eq('stopped on purpose, and can start again that day', [(await call('POST', '/streaks/brick-phone/start', {})).status, sq('brick-phone').best.days], [201, 3])
  setDay('2027-03-07')
  await call('POST', '/streaks/brick-phone/day', { day: '2027-02-06', through: '2027-03-06' })
  eq('29 days: not yet', [sq('brick-phone').run.length, sq('brick-phone').doneOn], [29, null])
  await call('POST', '/streaks/brick-phone/day', {})
  eq('30 in a row crosses it off', [sq('brick-phone').doneOn, sq('brick-phone').doneHow, sq('brick-phone').run.status], ['2027-03-07', 'streak', 'done'])
  await call('POST', '/streaks/brick-phone/day', { done: false })
  eq('taking the last day back reopens it', [sq('brick-phone').doneOn, sq('brick-phone').run.status, sq('brick-phone').run.length], [null, 'active', 29])

  eq('45 days needs a habit', (await call('POST', '/streaks/45-days/start', {})).status, 400)
  await call('POST', '/streaks/45-days/start', { habit: 'Stretch' })
  eq('habit', sq('45-days').run.habit, 'Stretch')
  await call('POST', '/streaks/75-hard/start', {})
  await call('POST', '/streaks/75-hard/day', { tasks: [0, 2, 4] })
  eq('three of six isn’t a day', [sq('75-hard').run.tasksToday, sq('75-hard').run.todayDone], [[0, 2, 4], false])
  await call('POST', '/streaks/75-hard/day', { tasks: [0, 1, 2, 3, 4, 5] })
  eq('all six is', [sq('75-hard').run.todayDone, sq('75-hard').run.length], [true, 1])
  eq('no such task: 400', (await call('POST', '/streaks/75-hard/day', { tasks: [6] })).status, 400)

  /* ---------- the watch ---------- */
  activity('2026-11-30', 'running', 5.013, 1356)
  activity('2027-02-10', 'running', 5.01, 1200)
  activity('2027-02-11', 'running', 10.02, 2500)
  activity('2027-02-12', 'strength_training', 0, 2000)
  await call('GET', '/state')
  eq('before 2027 is a starting point, not a result', [sq('run-5k').watch.before.timeS, sq('run-5k').watch.best.timeS], [1352, 1198])
  eq('nothing to ask about yet', S.squares.flatMap((s) => s.watch?.pending ?? []).length, 0)
  const fast = activity('2027-03-05', 'track_running', 5.02, 1112)
  activity('2027-03-05', 'running', 5.03, 1113, '08:02:00', 'coros')
  await call('GET', '/state')
  eq('a fast enough 5 km is asked about once, not crossed off', [sq('run-5k').watch.pending.map((p) => p.id), sq('run-5k').doneOn], [[fast], null])
  await call('POST', `/matches/run-5k/${fast}`, { yes: false })
  await call('GET', '/state')
  eq('no: not asked again', sq('run-5k').watch.pending, [])
  const faster = activity('2027-03-06', 'running', 5.0, 1100)
  await call('GET', '/state')
  await call('POST', `/matches/run-5k/${faster}`, { yes: true })
  eq('yes crosses it off on the day of the run', [sq('run-5k').doneOn, sq('run-5k').doneHow, sq('run-5k').watch.match.id], ['2027-03-06', 'garmin', faster])
  activity('2027-03-07', 'running', 42.4, 13268)
  activity('2027-03-07', 'road_biking', 101, 14400, '15:00:00')
  await call('GET', '/state')
  eq('marathon and ride asked, ultra not', ['marathon', 'ride-100', 'ultra'].map((k) => sq(k).watch.pending.length), [1, 1, 0])
  await call('PUT', '/squares/run-5k', { done: false })
  eq('undo forgets that run', [sq('run-5k').doneOn, sq('run-5k').watch.match, sq('run-5k').watch.pending], [null, null, []])

  /* ---------- one person's card ---------- */
  const other = (await http_('GET', '/api/bingo/state', b.token)).json.state
  ok('someone else’s card is empty', other.entries.length === 0 && other.squares.every((s) => !s.doneOn && !s.run && !s.watch?.best))
  eq('and can’t touch mine', [(await call('DELETE', `/entries/${mine.id}`, undefined, b.token)).status, (await call('POST', `/matches/marathon/act-1`, { yes: true }, b.token)).status], [404, 404])

  /* ---------- Claude ---------- */
  const tool = async (name, args = {}) => {
    const x = await http_('POST', '/api/mcp', T, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    const text = x.json.result.content[0].text
    return x.json.result.isError ? { error: text } : JSON.parse(text)
  }
  r = await tool('bingo_log', { kind: 'film', title: 'The Castle', place: 'cinema', country: 'Australia' })
  eq('bingo_log says what moved', r.progress?.map((x) => x.progress), ['2 of 100', '2 of 25', '2 of 15'])
  eq('and marks who added it', r.logged?.source, 'claude')
  eq('bingo_log: a restaurant and its cuisine', (await tool('bingo_log', { kind: 'restaurant', title: 'Saba’s', cuisine: 'Eritrean' })).progress?.map((x) => x.progress), ['11 of 10', '3 of 5'])
  eq('bingo_cross_off', (await tool('bingo_cross_off', { square: 'scuba', day: '2027-03-01' })).square, { name: 'Scuba dive', doneOn: '2027-03-01' })
  eq('bingo_streak_day', (await tool('bingo_streak_day', { square: '45-days' })).daysInARow, 1)
  ok('a streak that isn’t running is refused', /Start it first/.test((await tool('bingo_streak_day', { square: 'no-social' })).error))
  r = await tool('bingo_card')
  ok('bingo_card', r.squares?.length === 36 && r.crossedOff === 2, JSON.stringify(r).slice(0, 200))
  eq('bingo_card for one square', (await tool('bingo_card', { square: 'cinema' })).entries?.length, 2)

  /* ---------- reminders ---------- */
  eq('push only to push services', (await http_('POST', '/api/bingo/push', T, { endpoint: 'https://internal.example/x' })).status, 400)
  eq('subscribe', (await http_('POST', '/api/bingo/push', T, { endpoint: `${FAKE}/push/phone` })).status, 200)
  const pub = (await http_('GET', '/api/bingo/push-key', T)).json.key
  const mod = (f) => import(pathToFileURL(path.join(ROOT, 'server', 'lib', 'bingo', f)).href)
  const { sendReminders } = await mod('push.js')
  const { dueForBingoSync } = await mod('sync.js')
  const { localNow } = await mod('store.js')
  const evening = new Date('2027-03-07T09:30:00Z') // 20:30 in Melbourne
  await sendReminders(db, evening)
  eq('reminders are off unless asked for', world.pushes.length, 0)
  await call('PUT', '/streaks/brick-phone', { reminder: true })
  await sendReminders(db, new Date('2027-03-07T05:00:00Z'))
  eq('not in the afternoon', world.pushes.length, 0)
  await sendReminders(db, evening)
  await sendReminders(db, evening)
  eq('one in the evening, with nothing in it', world.pushes.map((p) => [p.path, p.length]), [['/push/phone', '0']])
  const [, t, k] = /^vapid t=([^,]+), k=(.+)$/.exec(world.pushes[0].auth)
  const [h, c, sig] = t.split('.')
  const raw = Buffer.from(k, 'base64url')
  const jwk = { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }
  ok('signed with the key the phone was given', k === pub && verify('sha256', Buffer.from(`${h}.${c}`), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')))
  await call('POST', '/streaks/brick-phone/day', { done: false })
  setDay('2027-03-08')
  await call('POST', '/streaks/brick-phone/day', {})
  await sendReminders(db, evening)
  eq('not on a day already crossed off', world.pushes.length, 1)
  await call('POST', '/streaks/brick-phone/day', { done: false })
  world.pushStatus = 410
  await sendReminders(db, evening)
  eq('a phone that is gone is dropped', db.prepare('SELECT COUNT(*) AS n FROM bg_push').get().n, 0)

  /* ---------- timing ---------- */
  eq('the day is the phone’s, not the server’s', localNow('Australia/Melbourne', new Date('2027-01-01T14:00:00Z')), { day: '2027-01-02', hour: 1 })
  const row = { tz: 'Australia/Melbourne', letterboxd: 'x', goodreads: null, lb_tried_at: '2027-01-01T00:00:00Z' }
  eq('sync: every three hours, not overnight, only when connected', [
    dueForBingoSync(row, new Date('2027-01-01T02:00:00Z')), dueForBingoSync(row, new Date('2027-01-01T03:30:00Z')), dueForBingoSync(row, new Date('2027-01-01T16:00:00Z')), dueForBingoSync({ ...row, letterboxd: null }, new Date('2027-01-01T03:30:00Z')),
  ], [false, true, false, false])
  ok('no server errors', !/failed:/.test(log), log.slice(-800))
} catch (e) {
  fail++
  console.log(`FAIL  crashed: ${e.stack}\n${log.slice(-1500)}`)
} finally {
  db?.close()
  server.kill()
  fake.close()
  await new Promise((r) => (server.exitCode !== null ? r() : server.once('exit', r)))
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 })
}
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
