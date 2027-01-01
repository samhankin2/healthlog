#!/usr/bin/env node
/**
 * MCP connector test — SPEC §5/§6 "MCP connector". No network, no dependencies.
 *
 * Boots `server/index.js` on a random port with a temp DATA_DIR and AI_MOCK=1,
 * then does what Claude does when the connector is added: discovery, dynamic
 * client registration, the sign-in page, the code + PKCE exchange, MCP
 * initialize / tools/list / tools/call across every area, refresh-token
 * rotation, and per-user scoping.
 *
 *   node qa/mcp-test.mjs
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const SERVER = path.join(ROOT, 'server', 'index.js')
const CLI = path.join(ROOT, 'server', 'cli.js')

let passCount = 0
let failCount = 0
function ok(name, condition, detail = '') {
  if (condition) {
    passCount++
    console.log(`PASS  ${name}`)
  } else {
    failCount++
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const port = 22000 + Math.floor(Math.random() * 2000)
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'healthlog-mcp-qa-'))
const BASE = `http://127.0.0.1:${port}`
const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, AI_MOCK: '1', OPENCODE_API_KEY: '', DIST_DIR: '', BACKUPS: 'off', RATE_LIMIT: 'off' }
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const PASSWORD = 'mcp-pass-123'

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

function cli(...args) {
  return spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8' })
}

async function json(method, route, { token, body, form } = {}) {
  const headers = {}
  let payload
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    payload = new URLSearchParams(form).toString()
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(BASE + route, { method, headers, body: payload, redirect: 'manual' })
  const text = await res.text()
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    /* HTML or empty */
  }
  return { status: res.status, json: parsed, text, headers: res.headers }
}

let rpcId = 0
async function rpc(token, method, params) {
  const r = await json('POST', '/api/mcp', { token, body: { jsonrpc: '2.0', id: ++rpcId, method, params } })
  return r
}
/** tools/call -> { isError, data (parsed JSON text) or text } */
async function tool(token, name, args = {}) {
  const r = await rpc(token, 'tools/call', { name, arguments: args })
  if (r.json?.error) return { rpcError: r.json.error }
  const res = r.json?.result
  const text = res?.content?.[0]?.text ?? ''
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    /* error text */
  }
  return { isError: Boolean(res?.isError), data, text }
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

const pickOf = (o, keys) => Object.fromEntries(keys.map((k) => [k, o?.[k]]))

async function signIn(clientId, email, { password = PASSWORD, challenge } = {}) {
  return json('POST', '/api/oauth/authorize', {
    form: {
      client_id: clientId,
      redirect_uri: REDIRECT,
      response_type: 'code',
      state: 'st-123',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      email,
      password,
      decision: 'allow',
    },
  })
}

/** The whole connector sign-in; returns { access_token, refresh_token }. */
async function connect(clientId, email) {
  const { verifier, challenge } = pkce()
  const r = await signIn(clientId, email, { challenge })
  const code = new URL(r.headers.get('location')).searchParams.get('code')
  const t = await json('POST', '/api/oauth/token', {
    form: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier },
  })
  return t.json
}

function makeUser(email) {
  const r = cli('user', 'create', '--email', email, '--password', PASSWORD)
  if (r.status !== 0) throw new Error(`user create failed: ${r.stdout}${r.stderr}`)
}

async function run() {
  await waitForServer()
  makeUser('sam@example.com')
  makeUser('chloe@example.com')
  makeUser('other@example.com')

  /* ---------- discovery ---------- */
  let r = await json('POST', '/api/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } })
  eq('mcp: no token -> 401', r.status, 401)
  const wwwAuth = r.headers.get('www-authenticate') || ''
  ok('mcp: 401 points at resource metadata', wwwAuth.includes(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/api/mcp"`), wwwAuth)

  r = await json('GET', '/.well-known/oauth-protected-resource/api/mcp')
  eq('discovery: resource', r.json?.resource, `${BASE}/api/mcp`)
  eq('discovery: authorization server', r.json?.authorization_servers, [BASE])
  r = await json('GET', '/.well-known/oauth-authorization-server')
  eq('discovery: issuer', r.json?.issuer, BASE)
  eq('discovery: PKCE S256', r.json?.code_challenge_methods_supported, ['S256'])
  ok('discovery: registration endpoint', r.json?.registration_endpoint === `${BASE}/api/oauth/register`)

  /* ---------- registration ---------- */
  r = await json('POST', '/api/oauth/register', { body: { client_name: 'Claude', redirect_uris: ['http://evil.example/cb'] } })
  eq('register: plain http elsewhere refused', r.json?.error, 'invalid_redirect_uri')
  r = await json('POST', '/api/oauth/register', { body: { client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' } })
  eq('register: 201', r.status, 201)
  const clientId = r.json?.client_id
  ok('register: client_id issued', typeof clientId === 'string' && clientId.length > 10)

  /* ---------- sign-in page ---------- */
  const p1 = pkce()
  const authQuery = new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', state: 'st-123', code_challenge: p1.challenge, code_challenge_method: 'S256' })
  r = await json('GET', `/api/oauth/authorize?${authQuery}`)
  eq('authorize: page 200', r.status, 200)
  ok('authorize: page has the form and the client name', r.text.includes('name="password"') && r.text.includes('<strong>Claude</strong>') && r.text.includes('claude.ai'))
  r = await json('GET', `/api/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(authQuery), redirect_uri: 'https://evil.example/cb' })}`)
  ok('authorize: unregistered redirect is shown, not followed', r.status === 400 && !r.headers.get('location'))
  r = await json('GET', `/api/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(authQuery), code_challenge_method: 'plain' })}`)
  ok('authorize: no S256 -> redirect with invalid_request', r.status === 302 && new URL(r.headers.get('location')).searchParams.get('error') === 'invalid_request')
  r = await json('GET', `/api/oauth/authorize?${new URLSearchParams({ client_id: 'nope', redirect_uri: REDIRECT })}`)
  eq('authorize: unknown client -> 400 page', r.status, 400)

  r = await signIn(clientId, 'sam@example.com', { password: 'wrong-password', challenge: p1.challenge })
  ok('authorize: wrong password re-shows the page', r.status === 401 && r.text.includes('incorrect'))
  r = await json('POST', '/api/oauth/authorize', { form: { ...Object.fromEntries(authQuery), decision: 'deny' } })
  eq('authorize: cancel -> access_denied', new URL(r.headers.get('location') || 'http://x').searchParams.get('error'), 'access_denied')

  r = await signIn(clientId, 'sam@example.com', { challenge: p1.challenge })
  eq('authorize: sign in -> 302', r.status, 302)
  const loc = new URL(r.headers.get('location'))
  eq('authorize: back to the registered redirect', `${loc.origin}${loc.pathname}`, REDIRECT)
  eq('authorize: state kept', loc.searchParams.get('state'), 'st-123')
  eq('authorize: iss', loc.searchParams.get('iss'), BASE)
  const code1 = loc.searchParams.get('code')

  /* ---------- token ---------- */
  r = await json('POST', '/api/oauth/token', { form: { grant_type: 'authorization_code', code: code1, redirect_uri: REDIRECT, client_id: clientId, code_verifier: pkce().verifier } })
  eq('token: wrong PKCE verifier -> invalid_grant', r.json?.error, 'invalid_grant')
  r = await json('POST', '/api/oauth/token', { form: { grant_type: 'authorization_code', code: code1, redirect_uri: REDIRECT, client_id: clientId, code_verifier: p1.verifier } })
  eq('token: a code is burned by a failed attempt', r.json?.error, 'invalid_grant')

  const p2 = pkce()
  r = await signIn(clientId, 'sam@example.com', { challenge: p2.challenge })
  const code2 = new URL(r.headers.get('location')).searchParams.get('code')
  r = await json('POST', '/api/oauth/token', { form: { grant_type: 'authorization_code', code: code2, redirect_uri: REDIRECT, client_id: clientId, code_verifier: p2.verifier } })
  eq('token: 200', r.status, 200)
  ok('token: bearer + refresh', r.json?.token_type === 'Bearer' && r.json?.access_token && r.json?.refresh_token && r.json?.expires_in > 0)
  let tokens = r.json
  r = await json('POST', '/api/oauth/token', { form: { grant_type: 'authorization_code', code: code2, redirect_uri: REDIRECT, client_id: clientId, code_verifier: p2.verifier } })
  eq('token: code replay refused', r.json?.error, 'invalid_grant')
  r = await json('POST', '/api/oauth/token', { body: { grant_type: 'authorization_code', code: 'x', client_id: 'nope' } })
  eq('token: unknown client -> 401 invalid_client', [r.status, r.json?.error], [401, 'invalid_client'])

  const T = tokens.access_token
  r = await json('GET', '/api/auth/me', { token: T })
  eq('token: works on the ordinary API too', r.json?.user?.email, 'sam@example.com')

  /* ---------- MCP protocol ---------- */
  r = await rpc(T, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qa', version: '1' } })
  eq('initialize: version echoed', r.json?.result?.protocolVersion, '2025-06-18')
  ok('initialize: tools capability + instructions', r.json?.result?.capabilities?.tools && r.json?.result?.instructions?.includes('log_food'))
  r = await rpc(T, 'initialize', { protocolVersion: '1999-01-01' })
  eq('initialize: unknown version -> 2025-06-18', r.json?.result?.protocolVersion, '2025-06-18')
  r = await json('POST', '/api/mcp', { token: T, body: { jsonrpc: '2.0', method: 'notifications/initialized' } })
  eq('notification -> 202', r.status, 202)
  r = await rpc(T, 'ping')
  eq('ping', r.json?.result, {})
  r = await rpc(T, 'tools/list')
  const names = (r.json?.result?.tools || []).map((t) => t.name)
  for (const n of ['log_food', 'list_meals', 'get_dashboard', 'log_weight', 'get_lifting', 'list_activities', 'get_daily_activity', 'get_meal_plan', 'set_dinner', 'add_want', 'get_shopping_list', 'laneway_overview', 'laneway_add_idea', 'laneway_add_place', 'laneway_plan']) {
    ok(`tools/list: ${n}`, names.includes(n))
  }
  ok('tools/list: every tool has a schema and hints', (r.json?.result?.tools || []).every((t) => t.inputSchema?.type === 'object' && typeof t.annotations?.readOnlyHint === 'boolean'))
  r = await rpc(T, 'nope/nothing')
  eq('unknown method -> -32601', r.json?.error?.code, -32601)
  r = await json('POST', '/api/mcp', { token: T, body: [{ jsonrpc: '2.0', id: 'a', method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }] })
  ok('batch: one reply for the one request', Array.isArray(r.json) && r.json.length === 1 && r.json[0].id === 'a')
  r = await json('GET', '/api/mcp', { token: T })
  eq('GET /api/mcp -> 405', r.status, 405)

  /* ---------- tools: argument checks ---------- */
  let t = await tool(T, 'nope')
  eq('unknown tool -> -32602', t.rpcError?.code, -32602)
  t = await tool(T, 'log_weight', {})
  ok('missing argument -> tool error', t.isError && t.text.includes('weightKg'))
  t = await tool(T, 'log_weight', { weightKg: '80' })
  ok('wrong type -> tool error', t.isError && t.text.includes('number'))
  t = await tool(T, 'list_meals', { day: '11/12/2026' })
  ok('bad date -> tool error', t.isError && t.text.includes('YYYY-MM-DD'))
  t = await tool(T, 'list_meals', { surprise: 1 })
  ok('unknown argument -> tool error', t.isError && t.text.includes('surprise'))

  /* ---------- weight + dashboard ---------- */
  t = await tool(T, 'log_weight', { date: '2026-12-10', weightKg: 82.4 })
  eq('log_weight', t.data?.entry?.weightKg, 82.4)
  t = await tool(T, 'log_weight', { date: '2026-12-11', weightKg: 82.1, note: 'after run' })
  const weightId = t.data?.entry?.id
  t = await tool(T, 'list_weights', { from: '2026-12-01' })
  eq('list_weights', t.data?.entries?.map((e) => e.weightKg), [82.4, 82.1])
  t = await tool(T, 'get_dashboard', { days: 30 })
  ok('get_dashboard: metrics', t.data?.metrics && 'currentWeightKg' in t.data.metrics && t.data.metrics.intake)
  t = await tool(T, 'delete_weight', { id: weightId })
  eq('delete_weight', t.data?.deleted, weightId)
  t = await tool(T, 'delete_weight', { id: weightId })
  ok('delete_weight again -> 404 as a tool error', t.isError)

  /* ---------- food ---------- */
  t = await tool(T, 'log_food', { text: 'two eggs on toast', day: '2026-12-11' })
  ok('log_food: meal saved with kcal', !t.isError && t.data?.meal?.id && t.data.meal.kcal > 0 && t.data.meal.day === '2026-12-11', t.text.slice(0, 300))
  ok('log_food: analysis returned', Boolean(t.data?.analysis?.reconciled))
  const loggedId = t.data?.meal?.id
  t = await tool(T, 'log_food', { text: 'a banana', day: '2026-12-11', save: false })
  ok('log_food save=false: no meal', !t.isError && t.data?.meal === null)
  t = await tool(T, 'add_meal', { name: 'Protein bar', kcal: 210, proteinG: 20, carbsG: 22, fatG: 7, day: '2026-12-11' })
  const barId = t.data?.meal?.id
  eq('add_meal', t.data?.meal?.kcal, 210)
  t = await tool(T, 'update_meal', { id: barId, kcal: 200 })
  eq('update_meal', t.data?.meal?.kcal, 200)
  t = await tool(T, 'list_meals', { day: '2026-12-11' })
  eq('list_meals: both meals', t.data?.meals?.map((m) => m.id).sort(), [loggedId, barId].sort())
  t = await tool(T, 'delete_meal', { id: barId })
  eq('delete_meal', t.data?.deleted, barId)
  t = await tool(T, 'get_profile')
  ok('get_profile', t.data?.profile && 'kcalTarget' in t.data.profile)
  t = await tool(T, 'update_profile', { kcalTarget: 2300, proteinG: 170 })
  eq('update_profile', [t.data?.profile?.kcalTarget, t.data?.profile?.proteinG], [2300, 170])
  t = await tool(T, 'update_profile', { activityLevel: 'lazy' })
  ok('update_profile: enum checked', t.isError)
  t = await tool(T, 'list_saved_foods')
  ok('list_saved_foods', Array.isArray(t.data?.foods))

  /* ---------- lifting + garmin (read-only) ---------- */
  t = await tool(T, 'get_lifting', { from: '2026-11-01' })
  ok('get_lifting', Array.isArray(t.data?.workouts) && Array.isArray(t.data?.exercises))
  t = await tool(T, 'get_workout', { id: 'missing' })
  ok('get_workout missing -> tool error', t.isError)
  t = await tool(T, 'list_activities', { limit: 5 })
  ok('list_activities', Array.isArray(t.data?.activities))
  t = await tool(T, 'get_daily_activity', { from: '2026-12-01', to: '2026-12-11' })
  ok('get_daily_activity', Array.isArray(t.data?.days))
  t = await tool(T, 'get_garmin_status')
  ok('get_garmin_status', t.data?.garmin && 'connected' in t.data.garmin)

  /* ---------- meal plan ---------- */
  t = await tool(T, 'get_household')
  ok('get_household', Array.isArray(t.data?.household?.members))
  t = await tool(T, 'add_planner_meal', { name: 'Chicken curry' })
  const curryId = t.data?.meal?.id
  ok('add_planner_meal', Boolean(curryId))
  t = await tool(T, 'start_meal_plan', { start: '2026-12-12', nights: 5 })
  eq('start_meal_plan', [t.data?.plan?.start, t.data?.plan?.nights], ['2026-12-12', 5])
  t = await tool(T, 'set_dinner', { date: '2026-12-12', text: 'Chicken curry' })
  eq('set_dinner text: linked to the known meal', t.data?.entry?.dishId, curryId)
  t = await tool(T, 'set_dinner', { date: '2026-12-13', kind: 'takeaway', note: 'pizza night' })
  eq('set_dinner kind', t.data?.entry?.kind, 'takeaway')
  t = await tool(T, 'set_dinner', { date: '2026-12-14', text: 'something entirely new and odd' })
  ok('set_dinner unknown words: saved, not linked', !t.isError && t.data?.entry?.raw && !t.data.entry.dishId, t.text.slice(0, 300))
  t = await tool(T, 'set_dinner', { date: '2026-12-15' })
  ok('set_dinner with nothing -> tool error', t.isError)
  t = await tool(T, 'move_dinner', { from: '2026-12-13', to: '2026-12-15' })
  ok('move_dinner', !t.isError)
  t = await tool(T, 'get_meal_plan')
  ok('get_meal_plan: defaults to the current plan', t.data?.plan?.start === '2026-12-12' && t.data?.week?.start === '2026-12-12')
  const nights = Object.fromEntries((t.data?.week?.entries || []).map((x) => [x.date, x.kind]))
  eq('get_meal_plan: nights', [nights['2026-12-12'], nights['2026-12-13'], nights['2026-12-15']], ['dish', undefined, 'takeaway'])
  t = await tool(T, 'clear_dinner', { date: '2026-12-14' })
  ok('clear_dinner', !t.isError)
  t = await tool(T, 'list_planner_meals')
  ok('list_planner_meals', t.data?.meals?.some((m) => m.id === curryId))
  t = await tool(T, 'rate_meal', { dishId: curryId, ratedAs: 'both', thumbs: 1, stars: 5 })
  ok('rate_meal', !t.isError, t.text)
  t = await tool(T, 'list_meal_plans')
  eq('list_meal_plans', t.data?.plans?.length, 1)
  t = await tool(T, 'get_meal_history')
  ok('get_meal_history', !t.isError)

  t = await tool(T, 'add_want', { text: 'Chicken curry', level: 3 })
  const wantId = t.data?.want?.id
  ok('add_want: linked', t.data?.want?.dishId === curryId, t.text.slice(0, 300))
  t = await tool(T, 'update_want', { id: wantId, level: 1 })
  eq('update_want', t.data?.want?.level, 1)
  t = await tool(T, 'list_wants')
  eq('list_wants', t.data?.wants?.map((w) => w.id), [wantId])
  t = await tool(T, 'delete_want', { id: wantId })
  ok('delete_want', !t.isError)

  /* Laneway */
  t = await tool(T, 'laneway_add_idea', { source: 'gmail', kind: 'tickets', title: 'Rooftop cinema', date: '2026-12-18', time: '20:30', externalKey: 'msg-qa-1' })
  ok('laneway_add_idea: added', t.data?.created === true && t.data?.idea?.kind === 'tickets', t.text.slice(0, 300))
  t = await tool(T, 'laneway_add_idea', { source: 'gmail', title: 'Rooftop cinema again', externalKey: 'msg-qa-1' })
  eq('laneway_add_idea: same message not added twice', t.data?.created, false)
  t = await tool(T, 'laneway_add_place', { name: 'Hosier Lane street art', cat: 'activity', area: 'CBD' })
  const lwPlace = t.data?.place?.id
  ok('laneway_add_place', Boolean(lwPlace) && t.data?.place?.source === 'claude', t.text.slice(0, 300))
  t = await tool(T, 'laneway_update_place', { id: lwPlace, tags: ['Street art'], price: 'Free' })
  ok('laneway_update_place: changes what is passed and nothing else', t.data?.place?.price === 'Free' && t.data.place.tags[0] === 'Street art' && t.data.place.name === 'Hosier Lane street art' && t.data.place.area === 'CBD' && t.data.place.cat === 'activity', t.text.slice(0, 300))
  t = await tool(T, 'laneway_update_place', { id: lwPlace, menu: 'https://example.com/menu', lat: -37.8164, lng: 144.9691 })
  ok('laneway_update_place: a menu and a position', t.data?.place?.menu === 'https://example.com/menu' && t.data.place.lat === -37.8164, t.text.slice(0, 300))
  t = await tool(T, 'laneway_overview')
  ok('laneway_overview: says what has a menu and is on the map', t.data?.places?.some((p) => p.id === lwPlace && p.menu && p.onMap === true), t.text.slice(0, 300))
  t = await tool(T, 'laneway_update_place', { id: 'nope', price: 'Free' })
  ok('laneway_update_place: an unknown place is an error', t.isError)
  t = await tool(T, 'laneway_plan', { date: '2026-12-19', time: '11:00', placeId: lwPlace })
  ok('laneway_plan: on the calendar, not dinner', t.data?.plan?.title === 'Hosier Lane street art' && t.data?.meal?.status === 'none', t.text.slice(0, 300))
  t = await tool(T, 'laneway_overview')
  ok('laneway_overview: notes and addresses too, so an edit can keep them', t.data?.places?.every((p) => 'note' in p && 'address' in p), t.text.slice(0, 300))
  ok('laneway_overview', t.data?.places?.some((p) => p.id === lwPlace) && t.data?.ideas?.some((i) => i.externalKey === 'msg-qa-1'), t.text.slice(0, 300))
  t = await tool(T, 'laneway_add_idea', { source: 'nowhere', title: 'x' })
  ok('laneway_add_idea: bad source is an error', t.isError)

  /* Laneway's box: the picture reaches Claude as a picture */
  const shot = Buffer.alloc(104_000, 9)
  shot.set([0xff, 0xd8, 0xff, 0xe0])
  const put = await fetch(`${BASE}/api/laneway/box`, { method: 'POST', headers: { 'content-type': 'image/jpeg', authorization: `Bearer ${T}` }, body: shot })
  eq('box: the largest screenshot allowed goes in', put.status, 201)
  r = await rpc(T, 'tools/call', { name: 'laneway_box_next', arguments: {} })
  const parts = r.json?.result?.content ?? []
  eq('laneway_box_next: words, then a picture', parts.map((p) => p.type), ['text', 'image'])
  ok('laneway_box_next: the very picture, and no copy of it in the words', parts[1]?.mimeType === 'image/jpeg' && Buffer.from(parts[1]?.data ?? '', 'base64').equals(shot) && parts[0].text.length < 1000)
  ok('laneway_box_next: fits what Claude takes (150,000 characters)', JSON.stringify(r.json.result).length < 150_000, String(JSON.stringify(r.json.result).length))
  const boxId = JSON.parse(parts[0]?.text ?? '{}').item?.id
  t = await tool(T, 'laneway_add_idea', { source: 'claude', title: 'Gorge walk', cat: 'activity', tags: ['Hiking'], days: [5, 6], price: 'Free', boxId })
  ok('laneway_add_idea: from the box, with tags, days and price', t.data?.idea?.boxId === boxId && t.data?.idea?.price === 'Free' && t.data?.idea?.days?.length === 2, t.text.slice(0, 300))
  t = await tool(T, 'laneway_box_next')
  ok('laneway_box_next: nothing left', t.data?.item === null && t.data?.waiting === 0, t.text.slice(0, 300))
  t = await tool(T, 'laneway_box_reply', { id: boxId, message: 'Already on the list', done: true })
  ok('laneway_box_reply', t.data?.item?.reply === 'Already on the list' && t.data?.item?.status === 'done', t.text.slice(0, 300))
  t = await tool(T, 'laneway_add_film', { title: 'Past Lives', year: 2023 })
  ok('laneway_add_film', t.data?.created === true, t.text.slice(0, 300))

  /* A chat about the box: look at all of it, show the finds, save the picks */
  const inBox = async (url) => (await json('POST', '/api/laneway/box', { token: T, body: { url } })).json?.item?.id
  const [one, two] = [await inBox('https://example.com/workshops'), await inBox('https://example.com/other')]
  t = await tool(T, 'laneway_box_next')
  const seen = [t.data?.item?.id]
  t = await tool(T, 'laneway_box_next', { after: one })
  seen.push(t.data?.item?.id)
  t = await tool(T, 'laneway_box_next', { after: two })
  eq('box in chat: one after another, then nothing, and all of it still there', [seen, t.data?.item, t.data?.waiting], [[one, two], null, 2])
  const deal = { title: '2 for 1', when: 'Mondays', days: [0] }
  const picks = [
    await tool(T, 'laneway_add_place', { name: 'Bonsai workshop', cat: 'activity', tags: ['Craft'], price: '$89', days: [5], note: 'Two hours, tree included', boxId: one }),
    await tool(T, 'laneway_add_place', { name: 'Terrarium workshop', cat: 'activity', deal, boxId: one }),
  ]
  const boxed = async (id) => (await tool(T, 'laneway_box_next', { id })).data?.item
  eq('box in chat: two picks from one thing', [picks.map((p) => p.data?.place?.name), (await boxed(one))?.status, (await boxed(one))?.found, (await boxed(two))?.status], [['Bonsai workshop', 'Terrarium workshop'], 'done', ['Bonsai workshop', 'Terrarium workshop'], 'new'])
  ok('laneway_add_place: with its deal', picks[1].data?.place?.deal?.title === '2 for 1' && picks[1].data.place.deal.days?.[0] === 0, picks[1].text.slice(0, 300))
  t = await tool(T, 'laneway_box_reply', { id: two, message: 'Nothing picked', done: true })
  eq('box in chat: none picked closes it', [(await boxed(two))?.status, (await boxed(two))?.found, (await tool(T, 'laneway_box_next')).data?.item], ['done', [], null])

  t = await tool(T, 'laneway_add_idea', { source: 'claude', title: 'x', cat: 'shops' })
  ok('laneway_add_idea: an unknown type says which there are', t.isError && /food, bar, activity, event/.test(t.text), t.text)
  t = await tool(T, 'laneway_overview')
  ok('laneway_overview: types, films and what is waiting', t.data?.types?.includes('bar') && t.data?.films?.[0]?.title === 'Past Lives' && t.data?.boxWaiting === 0, t.text.slice(0, 300))

  t = await tool(T, 'add_shopping_item', { name: 'Coconut milk', qty: '2 tins' })
  const itemId = t.data?.item?.id
  ok('add_shopping_item: current plan', Boolean(itemId), t.text.slice(0, 300))
  t = await tool(T, 'get_shopping_list')
  ok('get_shopping_list: current plan, has the item', t.data?.week === '2026-12-12' && t.data?.items?.some((i) => i.id === itemId), t.text.slice(0, 300))
  t = await tool(T, 'update_shopping_item', { id: itemId, checked: true })
  eq('update_shopping_item', t.data?.item?.checked, true)
  t = await tool(T, 'remove_shopping_item', { id: itemId })
  ok('remove_shopping_item', !t.isError)

  /* ---------- scoping ---------- */
  const other = await connect(clientId, 'other@example.com')
  t = await tool(other.access_token, 'list_meals', { day: '2026-12-11' })
  eq('scoping: another account sees none of these meals', t.data?.meals, [])
  t = await tool(other.access_token, 'delete_meal', { id: loggedId })
  ok('scoping: cannot delete another account\'s meal', t.isError)

  /* ---------- Laneway ideas: both of us, and nobody else ---------- */
  const C = (await connect(clientId, 'chloe@example.com')).access_token
  const X = other.access_token
  for (const [token, email] of [[T, 'chloe@example.com'], [C, 'sam@example.com']]) await json('PUT', '/api/partner', { token, body: { email } })
  const list = async (token, status) => (await tool(token, 'laneway_list_ideas', status ? { status } : {})).data
  const ignore = (id) => json('POST', `/api/laneway/ideas/${id}/ignore`, { token: T })
  const addIdea = async (title, externalKey) => (await tool(T, 'laneway_add_idea', { source: 'claude', title, externalKey })).data?.idea?.id
  const before = await tool(T, 'laneway_overview')
  const [i1, i2, i3] = [await addIdea('Kiln night', 'k-1'), await addIdea('Net class', 'k-2'), await addIdea('Loom class', 'k-3')]
  let l = await list(C)
  ok('laneway_list_ideas: new ones, for Chloe too', l?.status === 'new' && l.total === l.ideas.length && [i1, i2, i3].every((id) => l.ideas.some((i) => i.id === id && i.status === 'new')), JSON.stringify(l)?.slice(0, 300))
  t = await tool(C, 'laneway_update_idea', { id: i1, caption: 'Glaze and fire a pot', price: '$45' })
  eq('laneway_update_idea: what is passed, and nothing else', pickOf(t.data?.idea, ['title', 'caption', 'price', 'externalKey', 'status']), { title: 'Kiln night', caption: 'Glaze and fire a pot', price: '$45', externalKey: 'k-1', status: 'new' })
  for (const args of [{ id: 'nope', price: 'Free' }, { price: 'Free' }, { id: i1, status: 'saved' }]) ok(`laneway_update_idea: refuses ${JSON.stringify(args)}`, (await tool(T, 'laneway_update_idea', args)).isError)
  for (const id of [i1, i2, i3]) await ignore(id)
  l = await list(C, 'ignored')
  eq('laneway_list_ideas: ignored', l?.ideas.map((i) => i.id).sort(), [i1, i2, i3].sort())
  ok('laneway_list_ideas: a status there is not', (await tool(T, 'laneway_list_ideas', { status: 'old' })).isError)
  ok('laneway_overview: ignored ones are not in it', !(await tool(T, 'laneway_overview')).data.ideas.some((i) => [i1, i2, i3].includes(i.id)))

  ok('scoping: others cannot change or delete our ideas', (await tool(X, 'laneway_update_idea', { id: i1, title: 'x' })).isError && (await tool(X, 'laneway_delete_idea', { id: i1 })).isError)
  eq('scoping: nor see them, nor clear them', [(await list(X, 'ignored')).total, (await tool(X, 'laneway_delete_idea', { allIgnored: true })).data?.removed, (await list(T, 'ignored')).total], [0, 0, 3])

  for (const args of [{}, { id: i1, allIgnored: true }, { allIgnored: false }, { id: '' }]) ok(`laneway_delete_idea: refuses ${JSON.stringify(Object.keys(args))}`, (await tool(T, 'laneway_delete_idea', args)).isError)
  eq('laneway_delete_idea: and deleted nothing', (await list(T, 'ignored')).total, 3)
  eq('laneway_delete_idea: one, by Chloe', [(await tool(C, 'laneway_delete_idea', { id: i1 })).data?.removed, (await list(T, 'ignored')).total], [1, 2])
  eq('laneway_delete_idea: all ignored', [(await tool(T, 'laneway_delete_idea', { allIgnored: true })).data?.removed, (await list(C, 'ignored')).total], [2, 0])
  t = await tool(C, 'laneway_add_idea', { source: 'claude', title: 'Kiln night', externalKey: 'k-1' })
  eq('laneway_add_idea: a deleted find stays away, for both', [t.data?.created, t.data?.deleted, t.data?.idea], [false, true, null])
  t = await tool(C, 'laneway_add_idea', { source: 'claude', title: 'Kiln night', externalKey: 'k-1', again: true })
  eq('laneway_add_idea: again on purpose', [t.data?.created, t.data?.idea?.status], [true, 'new'])
  await tool(T, 'laneway_delete_idea', { id: t.data?.idea?.id })
  const after = await tool(T, 'laneway_overview')
  const lists = ['places', 'plans', 'films', 'ideas']
  eq('laneway_delete_idea: places, plans, films and other ideas are as they were', pickOf(after.data, lists), pickOf(before.data, lists))

  /* What Claude is told */
  const tools = (await rpc(T, 'tools/list')).json.result.tools
  const told = (n) => tools.find((x) => x.name === n)
  ok('laneway_delete_idea: says to ask first, and is marked as deleting', /Ask the user first/.test(told('laneway_delete_idea').description) && told('laneway_delete_idea').annotations.destructiveHint === true)
  ok('laneway_box_next: waits for picks in chat, inbox only when unattended', /numbered list[\s\S]*wait for their picks[\s\S]*unattended run[\s\S]*laneway_add_idea/.test(told('laneway_box_next').description))
  for (const n of ['laneway_add_idea', 'laneway_update_idea', 'laneway_add_place', 'laneway_update_place']) ok(`${n}: has the entry format`, /one entry per venue or activity[\s\S]*80 characters[\s\S]*one or two/.test(told(n).description))

  /* ---------- refresh ---------- */
  r = await json('POST', '/api/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId } })
  ok('refresh: new tokens', r.status === 200 && r.json?.access_token && r.json.access_token !== T && r.json.refresh_token !== tokens.refresh_token)
  const fresh = r.json
  r = await rpc(T, 'ping')
  eq('refresh: old access token ended', r.status, 401)
  r = await rpc(fresh.access_token, 'ping')
  eq('refresh: new access token works', r.status, 200)
  r = await json('POST', '/api/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId } })
  eq('refresh: old refresh token refused', r.json?.error, 'invalid_grant')

  /* ---------- admin revoke ---------- */
  r = cli('mcp', 'revoke', '--email', 'sam@example.com')
  ok('cli mcp revoke', r.status === 0 && /1 session/.test(r.stdout), r.stdout + r.stderr)
  r = await rpc(fresh.access_token, 'ping')
  eq('revoke: access token ended', r.status, 401)
  r = await json('POST', '/api/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: fresh.refresh_token, client_id: clientId } })
  eq('revoke: refresh token ended', r.json?.error, 'invalid_grant')

  ok('server logged no 500s', !/\[(healthlog|mcp)\].*failed/.test(serverLog), serverLog.slice(-1500))
}

try {
  await run()
} catch (err) {
  failCount++
  console.log(`FAIL  crashed — ${err.stack}`)
  console.log(serverLog.slice(-3000))
} finally {
  server.kill()
  try {
    fs.rmSync(dataDir, { recursive: true, force: true })
  } catch {
    /* Windows may hold the WAL briefly */
  }
}
console.log(`\n${passCount} passed, ${failCount} failed`)
process.exit(failCount ? 1 : 0)
