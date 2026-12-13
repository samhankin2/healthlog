/**
 * Laneway: our Melbourne list — SPEC §6 "Laneway".
 *
 * Everything belongs to the meal planner's household (the two linked
 * partners), so the list, the sits and the calendar are shared, and a dinner
 * out on the calendar can mark that night "out" in the same meal plan.
 *
 * Shapes returned to the client are built here (`placeOut`, `planOut`, ...),
 * so routes and the MCP tools see the same thing.
 */
import { randomUUID } from 'node:crypto'
import { withTx } from '../../db.js'
import { HttpError } from '../http.js'
import { shortName } from '../partners.js'
import { clearSlot, requireDay, setSlot, SLOT } from '../planner/week.js'
import { coordsFromUrl, geocode, lookupQuery, validCoords } from './geo.js'

export const CATS = ['food', 'activity', 'event']
const SOURCES = ['app', 'share', 'instagram', 'gmail', 'swipe', 'deal', 'claude']
const IDEA_SOURCES = ['instagram', 'gmail', 'share', 'claude', 'deal']
const IDEA_KINDS = ['post', 'booking', 'tickets', 'newsletter', 'offer']
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

/* ---------- small validators ---------- */

const text = (v, field, max, { required = false } = {}) => {
  if (v === undefined && !required) return undefined
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
    if (required) throw new HttpError(400, `${field} is required`)
    return null
  }
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text`)
  const s = v.replace(/\s+/g, ' ').trim()
  if (s.length > max) throw new HttpError(400, `${field} is too long (max ${max} characters)`)
  return s
}
const longText = (v, field, max) => {
  if (v === undefined) return undefined
  if (v === null || (typeof v === 'string' && !v.trim())) return null
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text`)
  if (v.length > max) throw new HttpError(400, `${field} is too long (max ${max} characters)`)
  return v.trim()
}
const oneOf = (v, field, list, fallback) => {
  if (v === undefined || v === null) return fallback
  if (!list.includes(v)) throw new HttpError(400, `${field} must be one of ${list.join(', ')}`)
  return v
}
const dayOrNull = (v, field) => (v === undefined ? undefined : v === null || v === '' ? null : requireDay(v, field))
const timeOrNull = (v, field) => {
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  if (typeof v !== 'string' || !TIME_RE.test(v)) throw new HttpError(400, `${field} must be a time like 18:30`)
  return v
}
const coord = (v, field, limit) => {
  if (v === undefined) return undefined
  if (v === null) return null
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > limit) throw new HttpError(400, `${field} must be a number`)
  return v
}
const bool01 = (v) => (v === undefined ? undefined : v ? 1 : 0)

/** A deal: { title, when?, days?: 0-6 (Monday first), ends?, until?: YYYY-MM-DD, source?, url? } */
export function cleanDeal(v) {
  if (v === undefined) return undefined
  if (v === null) return null
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'deal must be an object')
  const days = v.days === undefined || v.days === null ? [] : v.days
  if (!Array.isArray(days) || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    throw new HttpError(400, 'deal.days must be weekdays 0 (Monday) to 6 (Sunday)')
  }
  return {
    title: text(v.title, 'deal.title', 120, { required: true }),
    when: text(v.when, 'deal.when', 120) ?? null,
    days: [...new Set(days)].sort(),
    ends: text(v.ends, 'deal.ends', 80) ?? null,
    until: dayOrNull(v.until, 'deal.until') ?? null,
    source: text(v.source, 'deal.source', 80) ?? null,
    url: text(v.url, 'deal.url', 500) ?? null,
  }
}

const parseJson = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback
  } catch {
    return fallback
  }
}

/* ---------- household members ---------- */

export function members(db, householdId, user) {
  return db
    .prepare(
      `SELECT u.* FROM household_members m JOIN users u ON u.id = m.user_id
        WHERE m.household_id = ? ORDER BY m.joined_at, u.id`,
    )
    .all(householdId)
    .map((u) => ({ id: u.id, name: shortName(u), me: u.id === user.id }))
}

const memberSet = (db, householdId) =>
  new Set(db.prepare('SELECT user_id FROM household_members WHERE household_id = ?').all(householdId).map((r) => r.user_id))

function cleanKeen(db, householdId, v) {
  if (v === undefined) return undefined
  if (!Array.isArray(v)) throw new HttpError(400, 'keen must be a list of member ids')
  const ok = memberSet(db, householdId)
  const out = [...new Set(v)].filter((id) => ok.has(id))
  if (out.length !== new Set(v).size) throw new HttpError(400, 'keen names someone outside the household')
  return out
}

/* ---------- settings ---------- */

export function settings(db, householdId) {
  const row = db.prepare('SELECT meal_sync FROM lw_settings WHERE household_id = ?').get(householdId)
  return { mealSync: row ? row.meal_sync === 1 : true }
}

export function setSettings(db, householdId, { mealSync }) {
  if (mealSync !== undefined) {
    db.prepare(
      `INSERT INTO lw_settings (household_id, meal_sync) VALUES (?, ?)
       ON CONFLICT(household_id) DO UPDATE SET meal_sync = excluded.meal_sync`,
    ).run(householdId, mealSync ? 1 : 0)
  }
  return settings(db, householdId)
}

/* ---------- places ---------- */

export function placeOut(row) {
  return {
    id: row.id,
    name: row.name,
    cat: row.cat,
    drinks: row.drinks === 1,
    area: row.area,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    geo: row.geo,
    link: row.link,
    note: row.note,
    source: row.source,
    keen: parseJson(row.keen, []),
    tried: Boolean(row.tried_at),
    triedAt: row.tried_at,
    rating: row.rating,
    deal: parseJson(row.deal, null),
    eventDate: row.event_date,
    eventTime: row.event_time,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function findPlace(db, householdId, id) {
  const row = db.prepare('SELECT * FROM lw_places WHERE id = ? AND household_id = ? AND archived_at IS NULL').get(String(id ?? ''), householdId)
  if (!row) throw new HttpError(404, 'That place is not on our list')
  return row
}

export const placesList = (db, householdId) =>
  db.prepare('SELECT * FROM lw_places WHERE household_id = ? AND archived_at IS NULL ORDER BY created_at DESC, id').all(householdId).map(placeOut)

/** Validated column values from a request body (only the keys given). */
function placeFields(db, householdId, body, { creating }) {
  const f = {
    name: text(body.name, 'name', 120, { required: creating }),
    cat: body.cat === undefined && !creating ? undefined : oneOf(body.cat, 'cat', CATS, 'food'),
    drinks: bool01(body.drinks),
    area: text(body.area, 'area', 120),
    address: text(body.address, 'address', 300),
    lat: coord(body.lat, 'lat', 90),
    lng: coord(body.lng, 'lng', 180),
    link: text(body.link, 'link', 500),
    note: longText(body.note, 'note', 2000),
    source: body.source === undefined && !creating ? undefined : oneOf(body.source, 'source', SOURCES, 'app'),
    keen: cleanKeen(db, householdId, body.keen),
    rating: body.rating === undefined ? undefined : body.rating === null ? null : Number(body.rating),
    deal: cleanDeal(body.deal),
    event_date: dayOrNull(body.eventDate, 'eventDate'),
    event_time: timeOrNull(body.eventTime, 'eventTime'),
  }
  if (f.rating !== undefined && f.rating !== null && (!Number.isInteger(f.rating) || f.rating < 1 || f.rating > 5)) {
    throw new HttpError(400, 'rating must be 1 to 5')
  }
  if ((f.lat === undefined) !== (f.lng === undefined) || (f.lat !== undefined && (f.lat === null) !== (f.lng === null))) {
    throw new HttpError(400, 'lat and lng go together')
  }
  if (f.lat != null && !validCoords(f.lat, f.lng)) throw new HttpError(400, 'lat and lng are not a real place')
  return f
}

/** Where a place is: given coordinates, a Maps link's, or a lookup of its address / name. */
async function locate(db, row) {
  if (row.lat != null && row.lng != null) return null
  const fromLink = row.link ? coordsFromUrl(row.link) : null
  if (fromLink) return { ...fromLink, geo: 'link' }
  const hit = await geocode(db, lookupQuery(row))
  return hit ? { lat: hit.lat, lng: hit.lng, geo: 'lookup' } : null
}

export async function createPlace(db, householdId, user, body) {
  const f = placeFields(db, householdId, body, { creating: true })
  const id = randomUUID()
  const keen = f.keen ?? [user.id]
  const tried = body.tried === true
  db.prepare(
    `INSERT INTO lw_places (id, household_id, name, cat, drinks, area, address, lat, lng, geo, link, note, source, keen, tried_at, rating,
       deal, event_date, event_time, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, householdId, f.name, f.cat, f.drinks ?? 0, f.area ?? null, f.address ?? null, f.lat ?? null, f.lng ?? null,
    f.lat != null ? 'set' : null, f.link ?? null, f.note ?? null, f.source, JSON.stringify(keen),
    tried || f.rating ? new Date().toISOString() : null, f.rating ?? null, f.deal ? JSON.stringify(f.deal) : null,
    f.event_date ?? null, f.event_time ?? null, user.id,
  )
  await relocate(db, householdId, id)
  return placeOut(findPlace(db, householdId, id))
}

/** Fill in coordinates if a place has none (after create, or after its address changed). */
async function relocate(db, householdId, id) {
  const row = findPlace(db, householdId, id)
  const loc = await locate(db, row)
  if (loc) db.prepare('UPDATE lw_places SET lat = ?, lng = ?, geo = ? WHERE id = ?').run(loc.lat, loc.lng, loc.geo, id)
}

export async function updatePlace(db, householdId, id, body) {
  const row = findPlace(db, householdId, id)
  const f = placeFields(db, householdId, body, { creating: false })
  const sets = []
  const vals = []
  const put = (col, v) => {
    if (v === undefined) return
    sets.push(`${col} = ?`)
    vals.push(v)
  }
  for (const col of ['name', 'cat', 'drinks', 'area', 'address', 'link', 'note', 'source', 'rating', 'event_date', 'event_time']) put(col, f[col])
  put('keen', f.keen === undefined ? undefined : JSON.stringify(f.keen))
  put('deal', f.deal === undefined ? undefined : f.deal ? JSON.stringify(f.deal) : null)
  if (f.lat !== undefined) {
    put('lat', f.lat)
    put('lng', f.lng)
    put('geo', f.lat === null ? null : 'set')
  } else if ((f.address !== undefined && f.address !== row.address) || (f.link !== undefined && f.link !== row.link && row.geo !== 'set')) {
    // Moved: look it up again (unless someone placed it by hand).
    if (row.geo !== 'set') {
      put('lat', null)
      put('lng', null)
      put('geo', null)
    }
  }
  if (body.tried !== undefined) put('tried_at', body.tried ? row.tried_at ?? new Date().toISOString() : null)
  if (body.tried === false && body.rating === undefined) put('rating', null)
  // A rating means we've been.
  if (f.rating && !row.tried_at && body.tried === undefined) put('tried_at', new Date().toISOString())
  if (sets.length) {
    sets.push("updated_at = datetime('now')")
    db.prepare(`UPDATE lw_places SET ${sets.join(', ')} WHERE id = ?`).run(...vals, row.id)
  }
  await relocate(db, householdId, row.id)
  return placeOut(findPlace(db, householdId, row.id))
}

/** Take a place off the list. Its calendar plans stay (as plain plans). */
export function archivePlace(db, householdId, id) {
  const row = findPlace(db, householdId, id)
  db.prepare("UPDATE lw_places SET archived_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(row.id)
  return { removed: true }
}

/* ---------- sits ---------- */

export function sitOut(row) {
  return { id: row.id, name: row.name, address: row.address, lat: row.lat, lng: row.lng, start: row.start_date, end: row.end_date, note: row.note }
}

export const sitsList = (db, householdId) =>
  db.prepare('SELECT * FROM lw_sits WHERE household_id = ? ORDER BY start_date, id').all(householdId).map(sitOut)

function findSit(db, householdId, id) {
  const row = db.prepare('SELECT * FROM lw_sits WHERE id = ? AND household_id = ?').get(String(id ?? ''), householdId)
  if (!row) throw new HttpError(404, 'No such sit')
  return row
}

export async function saveSit(db, householdId, user, id, body) {
  const old = id ? findSit(db, householdId, id) : null
  const name = text(body.name, 'name', 80, { required: !old }) ?? old?.name
  const address = body.address === undefined ? old?.address ?? null : text(body.address, 'address', 300)
  const start = dayOrNull(body.start, 'start') ?? old?.start_date
  const end = dayOrNull(body.end, 'end') ?? old?.end_date
  if (!start || !end) throw new HttpError(400, 'start and end are required')
  if (end < start) throw new HttpError(400, 'end must be on or after start')
  const note = body.note === undefined ? old?.note ?? null : longText(body.note, 'note', 1000)
  let lat = coord(body.lat, 'lat', 90)
  let lng = coord(body.lng, 'lng', 180)
  if (lat === undefined) {
    const moved = !old || address !== old.address || name !== old.name
    lat = moved ? null : old.lat
    lng = moved ? null : old.lng
  }
  if (lat == null) {
    const hit = await geocode(db, address || name)
    lat = hit?.lat ?? null
    lng = hit?.lng ?? null
  }
  const sitId = old?.id ?? randomUUID()
  db.prepare(
    `INSERT INTO lw_sits (id, household_id, name, address, lat, lng, start_date, end_date, note, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, address = excluded.address, lat = excluded.lat, lng = excluded.lng,
       start_date = excluded.start_date, end_date = excluded.end_date, note = excluded.note, updated_at = datetime('now')`,
  ).run(sitId, householdId, name, address, lat, lng, start, end, note, user.id)
  return sitOut(findSit(db, householdId, sitId))
}

export function deleteSit(db, householdId, id) {
  findSit(db, householdId, id)
  db.prepare('DELETE FROM lw_sits WHERE id = ? AND household_id = ?').run(id, householdId)
  return { removed: true }
}

/* ---------- plans (our calendar) and the meal plan ---------- */

export function planOut(row) {
  return {
    id: row.id,
    date: row.date,
    time: row.time,
    title: row.title,
    placeId: row.place_id,
    label: row.label,
    dinnerOut: row.dinner_out === 1,
    inMealPlan: Boolean(row.meal_entry_id),
    note: row.note,
    createdBy: row.created_by,
  }
}

export const plansList = (db, householdId) =>
  db.prepare('SELECT * FROM lw_plans WHERE household_id = ? ORDER BY date, time IS NOT NULL, time, created_at').all(householdId).map(planOut)

function findPlan(db, householdId, id) {
  const row = db.prepare('SELECT * FROM lw_plans WHERE id = ? AND household_id = ?').get(String(id ?? ''), householdId)
  if (!row) throw new HttpError(404, 'That plan is not on our calendar')
  return row
}

const dinnerRow = (db, householdId, date) =>
  db.prepare('SELECT * FROM plan_entries WHERE household_id = ? AND slot = ? AND date = ?').get(householdId, SLOT, date)

/**
 * Mark the plan's night "out" in the meal plan.
 * Result: { status: 'set' | 'already' | 'conflict' | 'off' | 'none', planned? } where conflict means a
 * meal is planned that night and was left alone (pass replace to swap it for eating out).
 */
function syncMealFor(db, householdId, planId, { replace = false } = {}) {
  const plan = db.prepare('SELECT * FROM lw_plans WHERE id = ?').get(planId)
  if (!plan || !plan.dinner_out) return { status: 'none' }
  if (!settings(db, householdId).mealSync) return { status: 'off' }
  const night = dinnerRow(db, householdId, plan.date)
  const raw = `Out: ${plan.title}`.slice(0, 200)
  if (night && night.kind === 'out') {
    db.prepare('UPDATE lw_plans SET meal_entry_id = ? WHERE id = ?').run(night.id, plan.id)
    return { status: 'already' }
  }
  if (night && !replace) {
    return { status: 'conflict', planned: night.raw || night.kind }
  }
  const entry = setSlot(db, householdId, plan.date, { kind: 'out', raw, note: 'From Laneway' })
  db.prepare('UPDATE lw_plans SET meal_entry_id = ? WHERE id = ?').run(entry.id, plan.id)
  return { status: 'set' }
}

/**
 * The plan no longer makes that night a dinner out (deleted, moved, or not dinner any more).
 * The night goes back to empty only if it is still the "out" we set and no other plan needs it.
 */
function releaseMeal(db, householdId, plan) {
  if (!plan.meal_entry_id) return
  db.prepare('UPDATE lw_plans SET meal_entry_id = NULL WHERE id = ?').run(plan.id)
  const night = dinnerRow(db, householdId, plan.date)
  if (!night || night.id !== plan.meal_entry_id || night.kind !== 'out') return
  const other = db
    .prepare('SELECT id FROM lw_plans WHERE household_id = ? AND date = ? AND dinner_out = 1 AND id <> ? ORDER BY created_at LIMIT 1')
    .get(householdId, plan.date, plan.id)
  if (other) {
    const title = db.prepare('SELECT title FROM lw_plans WHERE id = ?').get(other.id).title
    db.prepare("UPDATE plan_entries SET raw = ?, updated_at = datetime('now') WHERE id = ?").run(`Out: ${title}`.slice(0, 200), night.id)
    db.prepare('UPDATE lw_plans SET meal_entry_id = ? WHERE id = ?').run(night.id, other.id)
    return
  }
  if (night.note === 'From Laneway') clearSlot(db, householdId, plan.date)
}

function planFields(db, householdId, body, { creating }) {
  const placeId = body.placeId === undefined ? undefined : body.placeId === null ? null : findPlace(db, householdId, body.placeId).id
  return {
    date: creating || body.date !== undefined ? requireDay(body.date) : undefined,
    time: timeOrNull(body.time, 'time'),
    title: text(body.title, 'title', 160, { required: creating && !placeId }),
    place_id: placeId,
    label: text(body.label, 'label', 30),
    dinner_out: bool01(body.dinnerOut),
    note: longText(body.note, 'note', 1000),
  }
}

/** Default: a food place in the evening (or with no time) is dinner. */
function dinnerByDefault(place, time) {
  return place?.cat === 'food' && !place.drinks && (!time || time >= '17:00')
}

export function createPlan(db, householdId, user, body) {
  const f = planFields(db, householdId, body, { creating: true })
  const place = f.place_id ? findPlace(db, householdId, f.place_id) : null
  const title = f.title ?? place.name
  const dinner = f.dinner_out ?? (dinnerByDefault(place, f.time) ? 1 : 0)
  const id = randomUUID()
  // No withTx here: setSlot (meal plan) opens its own transaction, and SQLite can't nest BEGIN.
  {
    db.prepare(
      `INSERT INTO lw_plans (id, household_id, date, time, title, place_id, label, dinner_out, note, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, householdId, f.date, f.time ?? null, title, f.place_id ?? null, f.label ?? null, dinner, f.note ?? null, user.id)
    const meal = syncMealFor(db, householdId, id, { replace: body.replaceMeal === true })
    return { plan: planOut(findPlan(db, householdId, id)), meal }
  }
}

export function updatePlan(db, householdId, id, body) {
  const old = findPlan(db, householdId, id)
  const f = planFields(db, householdId, body, { creating: false })
  {
    const moved = (f.date !== undefined && f.date !== old.date) || (f.dinner_out !== undefined && f.dinner_out !== old.dinner_out)
    if (moved) releaseMeal(db, householdId, old)
    const sets = []
    const vals = []
    for (const [col, v] of Object.entries(f)) {
      if (v === undefined) continue
      sets.push(`${col} = ?`)
      vals.push(v)
    }
    if (sets.length) {
      sets.push("updated_at = datetime('now')")
      db.prepare(`UPDATE lw_plans SET ${sets.join(', ')} WHERE id = ?`).run(...vals, old.id)
    }
    const meal = syncMealFor(db, householdId, old.id, { replace: body.replaceMeal === true })
    return { plan: planOut(findPlan(db, householdId, old.id)), meal }
  }
}

export function deletePlan(db, householdId, id) {
  const plan = findPlan(db, householdId, id)
  withTx(db, () => {
    releaseMeal(db, householdId, plan)
    db.prepare('DELETE FROM lw_plans WHERE id = ?').run(plan.id)
  })
  return { removed: true }
}

/** Turning the link on: mark every upcoming dinner out that isn't marked yet (never over a planned meal). */
export function resyncMeals(db, householdId, fromDate) {
  const rows = db
    .prepare('SELECT id FROM lw_plans WHERE household_id = ? AND dinner_out = 1 AND meal_entry_id IS NULL AND date >= ?')
    .all(householdId, fromDate)
  let set = 0
  for (const r of rows) if (syncMealFor(db, householdId, r.id).status === 'set') set++
  return set
}

/* ---------- ideas (Instagram, Gmail, shared links, deals) ---------- */

export function ideaOut(row, votes = []) {
  return {
    id: row.id,
    source: row.source,
    kind: row.kind,
    handle: row.handle,
    subject: row.subject,
    title: row.title,
    caption: row.caption,
    cat: row.cat,
    drinks: row.drinks === 1,
    area: row.area,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    url: row.url,
    date: row.date,
    time: row.time,
    deal: parseJson(row.deal, null),
    placeId: row.place_id,
    status: row.status,
    externalKey: row.external_key,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    votes: votes.filter((v) => v.target === `idea:${row.id}`).map((v) => ({ userId: v.user_id, keen: v.keen === 1 })),
  }
}

/** Open ideas, plus ones settled in the last 14 days (so "Saved" still shows on the card). */
export function ideasList(db, householdId) {
  const votes = db.prepare('SELECT * FROM lw_votes WHERE household_id = ?').all(householdId)
  return db
    .prepare(
      `SELECT * FROM lw_ideas WHERE household_id = ? AND (status = 'new' OR resolved_at >= datetime('now', '-14 days'))
        ORDER BY created_at DESC, id LIMIT 300`,
    )
    .all(householdId)
    .map((r) => ideaOut(r, votes))
}

function findIdea(db, householdId, id) {
  const row = db.prepare('SELECT * FROM lw_ideas WHERE id = ? AND household_id = ?').get(String(id ?? ''), householdId)
  if (!row) throw new HttpError(404, 'No such idea')
  return row
}

/**
 * Add a suggestion. `externalKey` (a post URL, an email's message id) makes
 * it idempotent: the same find posted twice returns the first one.
 */
export async function addIdea(db, householdId, user, body) {
  const key = text(body.externalKey, 'externalKey', 300) ?? text(body.url, 'url', 500) ?? null
  if (key) {
    const dup = db.prepare('SELECT * FROM lw_ideas WHERE household_id = ? AND external_key = ?').get(householdId, key)
    if (dup) return { idea: ideaOut(dup), created: false }
  }
  const placeId = body.placeId ? findPlace(db, householdId, body.placeId).id : null
  let lat = coord(body.lat, 'lat', 90) ?? null
  let lng = coord(body.lng, 'lng', 180) ?? null
  if ((lat === null) !== (lng === null)) throw new HttpError(400, 'lat and lng go together')
  const url = text(body.url, 'url', 500) ?? null
  const title = text(body.title, 'title', 160, { required: true })
  const area = text(body.area, 'area', 120) ?? null
  const address = text(body.address, 'address', 300) ?? null
  if (lat === null && url) {
    const c = coordsFromUrl(url)
    if (c) ({ lat, lng } = c)
  }
  if (lat === null && (address || area)) {
    const hit = await geocode(db, address || `${title}, ${area}`)
    if (hit) ({ lat, lng } = hit)
  }
  const deal = cleanDeal(body.deal) ?? null
  const id = randomUUID()
  db.prepare(
    `INSERT INTO lw_ideas (id, household_id, source, kind, handle, subject, title, caption, cat, drinks, area, address, lat, lng, url,
       date, time, deal, place_id, external_key, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, householdId, oneOf(body.source, 'source', IDEA_SOURCES, 'claude'), oneOf(body.kind, 'kind', IDEA_KINDS, 'post'),
    text(body.handle, 'handle', 80) ?? null, text(body.subject, 'subject', 200) ?? null, title,
    longText(body.caption, 'caption', 2000) ?? null, oneOf(body.cat, 'cat', CATS, 'food'), body.drinks ? 1 : 0, area, address,
    lat, lng, url, dayOrNull(body.date, 'date') ?? null, timeOrNull(body.time, 'time') ?? null, deal ? JSON.stringify(deal) : null,
    placeId, key, user.id,
  )
  return { idea: ideaOut(findIdea(db, householdId, id)), created: true }
}

const resolveIdea = (db, id, status, user, placeId) =>
  db
    .prepare("UPDATE lw_ideas SET status = ?, resolved_at = datetime('now'), resolved_by = ?, place_id = COALESCE(?, place_id) WHERE id = ?")
    .run(status, user.id, placeId ?? null, id)

/** A place from an idea (or the place it already names). Keen: whoever said yes. */
async function placeFromIdea(db, householdId, user, idea, keen) {
  if (idea.place_id) {
    const existing = db.prepare('SELECT * FROM lw_places WHERE id = ? AND archived_at IS NULL').get(idea.place_id)
    if (existing) {
      const k = new Set([...parseJson(existing.keen, []), ...keen])
      const patch = { keen: [...k] }
      if (idea.deal && !existing.deal) patch.deal = parseJson(idea.deal, null)
      return updatePlace(db, householdId, existing.id, patch)
    }
  }
  const who = idea.handle ? ` ${idea.handle}` : ''
  const note =
    idea.source === 'gmail'
      ? `Found in Gmail${idea.subject ? `: ${idea.subject}` : ''}.`
      : idea.source === 'instagram' || idea.source === 'share'
        ? `From${who || ' Instagram'}${idea.caption ? `: ${idea.caption}` : '.'}`
        : idea.caption
  return createPlace(db, householdId, user, {
    name: idea.title,
    cat: idea.cat,
    drinks: idea.drinks === 1,
    area: idea.area,
    address: idea.address,
    lat: idea.lat ?? undefined,
    lng: idea.lng ?? undefined,
    link: idea.url,
    note: note ? note.slice(0, 2000) : null,
    source: idea.source === 'share' ? 'share' : idea.source === 'deal' ? 'deal' : idea.source === 'gmail' ? 'gmail' : idea.source === 'instagram' ? 'instagram' : 'claude',
    keen,
    deal: parseJson(idea.deal, null) ?? undefined,
  })
}

/**
 * Say yes to an idea. With a date (a booking or tickets) it goes on our
 * calendar; otherwise it goes on our list.
 */
export async function acceptIdea(db, householdId, user, id, body = {}) {
  const idea = findIdea(db, householdId, id)
  if (idea.status !== 'new') throw new HttpError(409, idea.status === 'saved' ? 'Already saved' : 'That idea was ignored')
  const keen = cleanKeen(db, householdId, body.keen) ?? [user.id]
  let place = null
  let plan = null
  let meal = null
  if (idea.date) {
    // A booking for something on our list keeps the list's place; tickets with no place become a plain plan.
    place = idea.place_id ? placeOut(findPlace(db, householdId, idea.place_id)) : null
    if (!place && idea.kind === 'booking') place = await placeFromIdea(db, householdId, user, idea, keen)
    const label = idea.kind === 'tickets' ? 'Tickets' : idea.kind === 'booking' ? 'Booking' : null
    ;({ plan, meal } = createPlan(db, householdId, user, {
      date: idea.date,
      time: idea.time,
      title: place ? undefined : idea.title,
      placeId: place?.id ?? null,
      label,
      replaceMeal: body.replaceMeal === true,
    }))
  } else {
    place = await placeFromIdea(db, householdId, user, idea, keen)
  }
  resolveIdea(db, idea.id, 'saved', user, place?.id)
  return { idea: ideaOut(findIdea(db, householdId, idea.id)), place, plan, meal }
}

export function ignoreIdea(db, householdId, user, id) {
  const idea = findIdea(db, householdId, id)
  resolveIdea(db, idea.id, 'ignored', user, null)
  return { idea: ideaOut(findIdea(db, householdId, idea.id)) }
}

/* ---------- swipe to decide ---------- */

/**
 * One person's swipe. On an idea: keen from both of us saves it with both
 * keen (a match). On a place: keen adds you to its keen list; "not for me"
 * just takes it out of your deck.
 */
export async function swipe(db, householdId, user, body) {
  const type = oneOf(body.type, 'type', ['idea', 'place'], null)
  if (!type) throw new HttpError(400, 'type is required')
  const keen = body.keen === true
  const target = `${type}:${String(body.id ?? '')}`
  if (type === 'idea') {
    const idea = findIdea(db, householdId, body.id)
    if (idea.status !== 'new') throw new HttpError(409, 'That idea is already settled')
  } else {
    findPlace(db, householdId, body.id)
  }
  db.prepare(
    `INSERT INTO lw_votes (household_id, target, user_id, keen) VALUES (?, ?, ?, ?)
     ON CONFLICT(target, user_id) DO UPDATE SET keen = excluded.keen, created_at = datetime('now')`,
  ).run(householdId, target, user.id, keen ? 1 : 0)

  if (type === 'place') {
    const row = findPlace(db, householdId, body.id)
    const k = new Set(parseJson(row.keen, []))
    if (keen) k.add(user.id)
    else k.delete(user.id)
    const place = await updatePlace(db, householdId, row.id, { keen: [...k] })
    const both = memberSet(db, householdId)
    return { match: keen && both.size === 2 && [...both].every((id) => k.has(id)), place }
  }
  const everyone = memberSet(db, householdId)
  const votes = db.prepare('SELECT user_id, keen FROM lw_votes WHERE target = ?').all(target)
  const allKeen = everyone.size === 2 && [...everyone].every((id) => votes.some((v) => v.user_id === id && v.keen === 1))
  if (!allKeen) return { match: false, place: null }
  const { place } = await acceptIdea(db, householdId, user, body.id, { keen: [...everyone] })
  return { match: true, place }
}

/* ---------- Instagram accounts ---------- */

export function accountsList(db, householdId) {
  return db.prepare('SELECT handle, created_at FROM lw_accounts WHERE household_id = ? ORDER BY created_at, handle').all(householdId).map((r) => `@${r.handle}`)
}

export function cleanHandle(v) {
  const h = String(v ?? '')
    .trim()
    .replace(/^https?:\/\/(www\.)?instagram\.com\//i, '')
    .replace(/^@/, '')
    .replace(/\/.*$/, '')
    .toLowerCase()
  if (!/^[a-z0-9._]{1,30}$/.test(h)) throw new HttpError(400, 'That is not an Instagram handle')
  return h
}

export function addAccount(db, householdId, user, handle) {
  db.prepare('INSERT OR IGNORE INTO lw_accounts (household_id, handle, added_by) VALUES (?, ?, ?)').run(householdId, cleanHandle(handle), user.id)
  return accountsList(db, householdId)
}

export function removeAccount(db, householdId, handle) {
  db.prepare('DELETE FROM lw_accounts WHERE household_id = ? AND handle = ?').run(householdId, cleanHandle(handle))
  return accountsList(db, householdId)
}

/* ---------- everything, for the app's first load ---------- */

export function statePayload(db, householdId, user) {
  return {
    members: members(db, householdId, user),
    settings: settings(db, householdId),
    places: placesList(db, householdId),
    sits: sitsList(db, householdId),
    plans: plansList(db, householdId),
    ideas: ideasList(db, householdId),
    accounts: accountsList(db, householdId),
    myVotes: db
      .prepare('SELECT target, keen FROM lw_votes WHERE household_id = ? AND user_id = ?')
      .all(householdId, user.id)
      .map((v) => ({ target: v.target, keen: v.keen === 1 })),
  }
}
