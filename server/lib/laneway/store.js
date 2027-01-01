/**
 * Laneway: our Melbourne list — SPEC §6 "Laneway".
 *
 * Everything belongs to the meal planner's household (the two linked
 * partners), so the list, the sits and the calendar are shared, and the same
 * meal plan shows a dinner out on the calendar as that night (nights.js).
 *
 * Shapes returned to the client are built here (`placeOut`, `planOut`, ...),
 * so routes and the MCP tools see the same thing.
 */
import { randomUUID } from 'node:crypto'
import { withTx } from '../../db.js'
import { HttpError } from '../http.js'
import { shortName } from '../partners.js'
import { dropSlot, requireDay, slotRow, SLOT } from '../planner/week.js'
import { boxList, foundIn } from './box.js'
import { bool01, coord, dayOrNull, longText, oneOf, parseJson, stars, text, timeOrNull, webLink, weekdays } from './fields.js'
import { filmsList } from './films.js'
import { coordsFromUrl, geocode, lookupQuery, validCoords } from './geo.js'
import { lanewayNight, mealSyncOn } from './nights.js'
import { catOf, cleanTags, findCat, ownTypes } from './types.js'

const SOURCES = ['app', 'share', 'instagram', 'gmail', 'swipe', 'deal', 'claude', 'bingo']
const IDEA_SOURCES = ['instagram', 'gmail', 'share', 'claude', 'deal']
const IDEA_KINDS = ['post', 'booking', 'tickets', 'newsletter', 'offer']
const IDEA_STATUSES = ['new', 'saved', 'ignored']

/** A deal: { title, when?, days?: 0-6 (Monday first), ends?, until?: YYYY-MM-DD, source?, url? } */
export function cleanDeal(v) {
  if (v === undefined) return undefined
  if (v === null) return null
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'deal must be an object')
  return {
    title: text(v.title, 'deal.title', 120, { required: true }),
    when: text(v.when, 'deal.when', 120) ?? null,
    days: weekdays(v.days ?? [], 'deal.days'),
    ends: text(v.ends, 'deal.ends', 80) ?? null,
    until: dayOrNull(v.until, 'deal.until') ?? null,
    source: text(v.source, 'deal.source', 80) ?? null,
    url: text(v.url, 'deal.url', 500) ?? null,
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

export function cleanKeen(db, householdId, v) {
  if (v === undefined) return undefined
  if (!Array.isArray(v)) throw new HttpError(400, 'keen must be a list of member ids')
  const ok = memberSet(db, householdId)
  const out = [...new Set(v)].filter((id) => ok.has(id))
  if (out.length !== new Set(v).size) throw new HttpError(400, 'keen names someone outside the household')
  return out
}

/* ---------- settings ---------- */

export const settings = (db, householdId) => ({ mealSync: mealSyncOn(db, householdId) })

/**
 * Turning the meal plan link on also puts back upcoming dinners out that were
 * cleared there. `marked`: how many more nights from `today` on it now shows as out.
 */
export function setSettings(db, householdId, { mealSync }, today) {
  return withTx(db, () => {
    const shown = () => plansList(db, householdId).filter((p) => p.date >= today && p.inMealPlan).length
    const before = shown()
    if (mealSync !== undefined) {
      db.prepare(
        `INSERT INTO lw_settings (household_id, meal_sync) VALUES (?, ?)
         ON CONFLICT(household_id) DO UPDATE SET meal_sync = excluded.meal_sync`,
      ).run(householdId, mealSync ? 1 : 0)
    }
    if (mealSync) db.prepare('UPDATE lw_plans SET meal_cleared = 0 WHERE household_id = ? AND date >= ?').run(householdId, today)
    return { settings: settings(db, householdId), marked: Math.max(0, shown() - before) }
  })
}

/* ---------- places ---------- */

/**
 * Places with `bingo`: who has it among the five restaurants on their Bingo card, and the day they went
 * (null: not yet). Bingo keeps no name, address or map position of its own (lib/bingo/store.js).
 */
const PLACES = `SELECT p.*, (
    SELECT json_group_array(json_object('userId', b.user_id, 'day', CASE WHEN json_extract(b.data, '$.todo') THEN NULL ELSE b.day END))
      FROM bg_entries b JOIN household_members m ON m.user_id = b.user_id AND m.household_id = p.household_id
     WHERE b.place_id = p.id AND b.deleted_at IS NULL) AS bingo
  FROM lw_places p`

/** Crossed off on a Bingo card counts as tried, without being stored here: uncrossing it there is enough to undo it. */
export function placeOut(row) {
  const bingo = parseJson(row.bingo, [])
  const went = bingo.map((b) => b.day).filter(Boolean).sort()[0] ?? null
  return {
    id: row.id,
    name: row.name,
    cat: row.cat,
    tags: parseJson(row.tags, []),
    days: parseJson(row.days, []),
    price: row.price,
    area: row.area,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    geo: row.geo,
    link: row.link,
    menu: row.menu,
    note: row.note,
    source: row.source,
    keen: parseJson(row.keen, []),
    tried: Boolean(row.tried_at || went),
    triedAt: row.tried_at ?? went,
    bingo,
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
  const row = db.prepare(`${PLACES} WHERE p.id = ? AND p.household_id = ? AND p.archived_at IS NULL`).get(String(id ?? ''), householdId)
  if (!row) throw new HttpError(404, 'That place is not on our list')
  return row
}

export const placesList = (db, householdId) =>
  db.prepare(`${PLACES} WHERE p.household_id = ? AND p.archived_at IS NULL ORDER BY p.created_at DESC, p.id`).all(householdId).map(placeOut)

/** A change that would contradict someone's Bingo card is refused, naming them. */
function checkBingo(db, row, onlyIfBeen, what) {
  const hit = placeOut(row).bingo.find((b) => !onlyIfBeen || b.day)
  if (!hit) return
  const who = shortName(db.prepare('SELECT * FROM users WHERE id = ?').get(hit.userId))
  throw new HttpError(409, `${row.name} is ${onlyIfBeen ? 'crossed off' : 'one of the five'} on ${who}'s Bingo card. ${what} there first.`)
}

/** Columns a place and an idea share, as JSON where they are lists. On every day of the week is the same as on any day. */
const sortFields = (db, householdId, body) => {
  const tags = cleanTags(db, householdId, body.tags)
  const days = weekdays(body.days, 'days')
  return { tags: tags && JSON.stringify(tags), days: days && JSON.stringify(days.length === 7 ? [] : days), price: text(body.price, 'price', 60) }
}

/** Validated column values from a request body (only the keys given). */
function placeFields(db, householdId, body, { creating }) {
  const f = {
    name: text(body.name, 'name', 120, { required: creating }),
    cat: body.cat === undefined && !creating ? undefined : catOf(db, householdId, body.cat),
    ...sortFields(db, householdId, body),
    area: text(body.area, 'area', 120),
    address: text(body.address, 'address', 300),
    lat: coord(body.lat, 'lat', 90),
    lng: coord(body.lng, 'lng', 180),
    link: text(body.link, 'link', 500),
    menu: webLink(body.menu, 'menu'),
    note: longText(body.note, 'note', 2000),
    source: body.source === undefined && !creating ? undefined : oneOf(body.source, 'source', SOURCES, 'app'),
    keen: cleanKeen(db, householdId, body.keen),
    rating: stars(body.rating),
    deal: cleanDeal(body.deal),
    event_date: dayOrNull(body.eventDate, 'eventDate'),
    event_time: timeOrNull(body.eventTime, 'eventTime'),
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

export function insertPlace(db, householdId, user, body) {
  const f = placeFields(db, householdId, body, { creating: true })
  const id = randomUUID()
  const keen = f.keen ?? [user.id]
  const tried = body.tried === true
  db.prepare(
    `INSERT INTO lw_places (id, household_id, name, cat, tags, days, price, area, address, lat, lng, geo, link, menu, note, source, keen, tried_at, rating,
       deal, event_date, event_time, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, householdId, f.name, f.cat, f.tags ?? '[]', f.days ?? '[]', f.price ?? null, f.area ?? null, f.address ?? null, f.lat ?? null, f.lng ?? null,
    f.lat != null ? 'set' : null, f.link ?? null, f.menu ?? null, f.note ?? null, f.source, JSON.stringify(keen),
    tried || f.rating ? new Date().toISOString() : null, f.rating ?? null, f.deal ? JSON.stringify(f.deal) : null,
    f.event_date ?? null, f.event_time ?? null, user.id,
  )
  if (body.boxId) foundIn(db, householdId, body.boxId, f.name)
  return id
}

export const createPlace = (db, householdId, user, body) => relocate(db, householdId, withTx(db, () => insertPlace(db, householdId, user, body)))

/** Fill in coordinates if a place has none (after create, or after its address changed). Returns the place. */
export async function relocate(db, householdId, id) {
  const row = findPlace(db, householdId, id)
  const loc = await locate(db, row)
  if (loc) {
    // Only if nobody placed or changed it while we waited.
    db.prepare('UPDATE lw_places SET lat = ?, lng = ?, geo = ? WHERE id = ? AND lat IS NULL AND name = ? AND area IS ? AND address IS ? AND link IS ?')
      .run(loc.lat, loc.lng, loc.geo, id, row.name, row.area, row.address, row.link)
  }
  return placeOut(findPlace(db, householdId, id))
}

/** Try again for the places that aren't on the map. Run at every start; the lookup's own cache keeps it to once a week each. */
export async function locateMissing(db) {
  const rows = db.prepare('SELECT id, household_id FROM lw_places WHERE lat IS NULL AND archived_at IS NULL').all()
  for (const r of rows) {
    await relocate(db, r.household_id, r.id).catch((err) => console.warn(`[laneway] ${r.id} not located: ${err.message}`))
  }
}

export const updatePlace = (db, householdId, id, body) => relocate(db, householdId, patchPlace(db, householdId, id, body))

export function patchPlace(db, householdId, id, body) {
  const row = findPlace(db, householdId, id)
  if (body.tried === false) checkBingo(db, row, true, 'Undo it')
  const f = placeFields(db, householdId, body, { creating: false })
  const sets = []
  const vals = []
  const put = (col, v) => {
    if (v === undefined) return
    sets.push(`${col} = ?`)
    vals.push(v)
  }
  for (const col of ['name', 'cat', 'tags', 'days', 'price', 'area', 'address', 'link', 'menu', 'note', 'source', 'rating', 'event_date', 'event_time']) put(col, f[col])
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
  return row.id
}

/** Take a place off the list. Its calendar plans stay (as plain plans). */
export function archivePlace(db, householdId, id) {
  const row = findPlace(db, householdId, id)
  checkBingo(db, row, false, 'Take it off')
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

/** Plans with `night`, the kind of the meal plan's own entry for that dinner (null: it has none). */
const PLANS = `SELECT p.*, e.kind AS night FROM lw_plans p
  LEFT JOIN plan_entries e ON e.household_id = p.household_id AND e.slot = '${SLOT}' AND e.date = p.date`

/** `inMealPlan` is worked out, never stored: the link is on and the meal plan has that night as out. */
function planOut(row, mealSync) {
  return {
    id: row.id,
    date: row.date,
    time: row.time,
    title: row.title,
    placeId: row.place_id,
    label: row.label,
    dinnerOut: row.dinner_out === 1,
    inMealPlan: mealSync && row.dinner_out === 1 && (row.night === 'out' || (row.night === null && row.meal_cleared === 0)),
    note: row.note,
    createdBy: row.created_by,
  }
}

export function plansList(db, householdId) {
  const mealSync = mealSyncOn(db, householdId)
  return db
    .prepare(`${PLANS} WHERE p.household_id = ? ORDER BY p.date, p.time IS NOT NULL, p.time, p.created_at`)
    .all(householdId)
    .map((r) => planOut(r, mealSync))
}

function findPlan(db, householdId, id) {
  const row = db.prepare(`${PLANS} WHERE p.id = ? AND p.household_id = ?`).get(String(id ?? ''), householdId)
  if (!row) throw new HttpError(404, 'That plan is not on our calendar')
  return row
}

/**
 * How a saved plan stands with the meal plan, which shows a dinner out by itself when the night is free.
 * { status: 'set' | 'already' | 'conflict' | 'off' | 'none', planned? }: already = the night was out anyway;
 * conflict = a meal is planned that night and was left alone (pass replace to drop it for eating out).
 */
function mealFor(db, householdId, planId, { replace = false } = {}) {
  const plan = findPlan(db, householdId, planId)
  if (!plan.dinner_out) return { status: 'none' }
  if (!mealSyncOn(db, householdId)) return { status: 'off' }
  const night = slotRow(db, householdId, plan.date)
  if (night?.kind === 'out') return { status: 'already' }
  if (night && !replace) return { status: 'conflict', planned: night.raw || night.kind }
  if (night) dropSlot(db, householdId, plan.date)
  return { status: lanewayNight(db, householdId, plan.date)?.plan_id === plan.id ? 'set' : 'already' }
}

const planResult = (db, householdId, id, body) => {
  const meal = mealFor(db, householdId, id, { replace: body.replaceMeal === true })
  return { plan: planOut(findPlan(db, householdId, id), mealSyncOn(db, householdId)), meal }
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
  return place?.cat === 'food' && (!time || time >= '17:00')
}

export function createPlan(db, householdId, user, body) {
  const f = planFields(db, householdId, body, { creating: true })
  const place = f.place_id ? findPlace(db, householdId, f.place_id) : null
  const title = f.title ?? place.name
  const dinner = f.dinner_out ?? (dinnerByDefault(place, f.time) ? 1 : 0)
  const id = randomUUID()
  return withTx(db, () => {
    db.prepare(
      `INSERT INTO lw_plans (id, household_id, date, time, title, place_id, label, dinner_out, note, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, householdId, f.date, f.time ?? null, title, f.place_id ?? null, f.label ?? null, dinner, f.note ?? null, user.id)
    return planResult(db, householdId, id, body)
  })
}

export function updatePlan(db, householdId, id, body) {
  const old = findPlan(db, householdId, id)
  const f = planFields(db, householdId, body, { creating: false })
  // Saying it is a dinner out, or moving it, puts a night cleared in the meal plan back.
  if (f.dinner_out === 1 || body.replaceMeal === true || (f.date !== undefined && f.date !== old.date)) f.meal_cleared = 0
  return withTx(db, () => {
    const set = Object.entries(f).filter(([, v]) => v !== undefined)
    if (set.length) {
      db.prepare(`UPDATE lw_plans SET ${set.map(([col]) => `${col} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...set.map(([, v]) => v), old.id)
    }
    return planResult(db, householdId, old.id, body)
  })
}

/** Off our calendar, and so out of the meal plan. A night changed by hand there is its own and stays. */
export function deletePlan(db, householdId, id) {
  db.prepare('DELETE FROM lw_plans WHERE id = ?').run(findPlan(db, householdId, id).id)
  return { removed: true }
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
    tags: parseJson(row.tags, []),
    days: parseJson(row.days, []),
    price: row.price,
    boxId: row.box_id,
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

const votesIn = (db, householdId) => db.prepare('SELECT * FROM lw_votes WHERE household_id = ?').all(householdId)

/** Open ideas, plus ones saved in the last 14 days (so "Saved" still shows on the card). Ignored ones are only in `ideasBy`. */
export function ideasList(db, householdId) {
  const votes = votesIn(db, householdId)
  return db
    .prepare(
      `SELECT * FROM lw_ideas WHERE household_id = ? AND (status = 'new' OR (status = 'saved' AND resolved_at >= datetime('now', '-14 days')))
        ORDER BY created_at DESC, id LIMIT 300`,
    )
    .all(householdId)
    .map((r) => ideaOut(r, votes))
}

/** Every idea that is new, saved or ignored, however old; the latest first. */
export function ideasBy(db, householdId, status) {
  const votes = votesIn(db, householdId)
  return db
    .prepare('SELECT * FROM lw_ideas WHERE household_id = ? AND status = ? ORDER BY COALESCE(resolved_at, created_at) DESC, id')
    .all(householdId, oneOf(status, 'status', IDEA_STATUSES, 'new'))
    .map((r) => ideaOut(r, votes))
}

function findIdea(db, householdId, id) {
  const row = db.prepare('SELECT * FROM lw_ideas WHERE id = ? AND household_id = ?').get(String(id ?? ''), householdId)
  if (!row) throw new HttpError(404, 'No such idea')
  return row
}

/** Validated column values from a request body (only the keys given), as for a place. */
function ideaFields(db, householdId, body, { creating }) {
  const needed = (v) => creating || v !== undefined
  const deal = cleanDeal(body.deal)
  const f = {
    kind: needed(body.kind) ? oneOf(body.kind, 'kind', IDEA_KINDS, 'post') : undefined,
    handle: text(body.handle, 'handle', 80),
    subject: text(body.subject, 'subject', 200),
    title: needed(body.title) ? text(body.title, 'title', 160, { required: true }) : undefined,
    caption: longText(body.caption, 'caption', 2000),
    cat: needed(body.cat) ? catOf(db, householdId, body.cat) : undefined,
    ...sortFields(db, householdId, body),
    area: text(body.area, 'area', 120),
    address: text(body.address, 'address', 300),
    lat: coord(body.lat, 'lat', 90),
    lng: coord(body.lng, 'lng', 180),
    url: text(body.url, 'url', 500),
    date: dayOrNull(body.date, 'date'),
    time: timeOrNull(body.time, 'time'),
    deal: deal && JSON.stringify(deal),
    place_id: body.placeId === undefined ? undefined : body.placeId ? findPlace(db, householdId, body.placeId).id : null,
  }
  if ((f.lat === undefined) !== (f.lng === undefined) || (f.lat === null) !== (f.lng === null)) throw new HttpError(400, 'lat and lng go together')
  return Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined))
}

/** Where an idea is: a Maps link's coordinates, or a lookup of its address / name. */
async function locateIdea(db, { url, title, area, address }) {
  const at = (url && coordsFromUrl(url)) || (address || area ? await geocode(db, address || `${title}, ${area}`) : null)
  return { lat: at?.lat ?? null, lng: at?.lng ?? null }
}

/**
 * The same find, from before: still an idea, or deleted with only its key kept.
 * Asking for it on purpose (`again`, or one of us put it in the box) brings back
 * an ignored one and lets a deleted one in; otherwise it stays away.
 */
function seenBefore(db, householdId, key, { again, boxId }) {
  if (!key) return null
  const dup = db.prepare('SELECT * FROM lw_ideas WHERE household_id = ? AND external_key = ?').get(householdId, key)
  if (!dup) {
    const deleted = db.prepare('SELECT 1 FROM lw_idea_keys WHERE household_id = ? AND external_key = ?').get(householdId, key)
    return deleted && !again && !boxId ? { idea: null, created: false, deleted: true } : null
  }
  // From the very thing in the box it came from: that one was already turned down.
  const restored = dup.status === 'ignored' && (again === true || Boolean(boxId && boxId !== dup.box_id))
  return withTx(db, () => {
    if (boxId) foundIn(db, householdId, boxId, dup.title)
    if (restored) {
      restoreIdea(db, householdId, dup.id)
      if (boxId) db.prepare('UPDATE lw_ideas SET box_id = ? WHERE id = ?').run(boxId, dup.id)
    }
    return { idea: ideaOut(findIdea(db, householdId, dup.id)), created: false, restored: restored || undefined }
  })
}

/**
 * Add a suggestion. `externalKey` (a post URL, an email's message id) makes
 * it idempotent: the same find posted twice returns the first one.
 */
export async function addIdea(db, householdId, user, body) {
  if (body.again !== undefined && typeof body.again !== 'boolean') throw new HttpError(400, 'again must be true or false')
  const key = text(body.externalKey, 'externalKey', 300) ?? text(body.url, 'url', 500) ?? null
  const before = seenBefore(db, householdId, key, body)
  if (before) return before
  const f = ideaFields(db, householdId, body, { creating: true })
  const source = oneOf(body.source, 'source', IDEA_SOURCES, 'claude')
  if (f.lat == null) Object.assign(f, await locateIdea(db, f))
  return withTx(db, () => {
    // Asked again after the lookup: the same find can arrive twice at once.
    const since = seenBefore(db, householdId, key, body)
    if (since) return since
    const id = randomUUID()
    const row = { id, household_id: householdId, source, ...f, external_key: key, created_by: user.id, box_id: body.boxId ? foundIn(db, householdId, body.boxId, f.title) : null }
    const cols = Object.keys(row)
    db.prepare(`INSERT INTO lw_ideas (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(row))
    if (key) db.prepare('DELETE FROM lw_idea_keys WHERE household_id = ? AND external_key = ?').run(householdId, key) // the idea holds it again
    return { idea: ideaOut(findIdea(db, householdId, id)), created: true }
  })
}

/** Correct an idea before anyone says yes: only the fields given change. Its key stays, so it is still the same find. */
export async function updateIdea(db, householdId, id, body) {
  const open = () => {
    const row = findIdea(db, householdId, id)
    if (row.status === 'saved') throw new HttpError(409, 'Already saved: change the place or the plan instead')
    return row
  }
  const row = open()
  const f = ideaFields(db, householdId, body, { creating: false })
  const moved = ['address', 'area'].some((c) => c in f && f[c] !== row[c]) || (f.url && f.url !== row.url && coordsFromUrl(f.url))
  if (moved && !('lat' in f)) {
    Object.assign(f, await locateIdea(db, { ...row, ...f }))
    open() // one of us may have saved or deleted it while we looked
  }
  const cols = Object.keys(f)
  if (cols.length) db.prepare(`UPDATE lw_ideas SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(f), row.id)
  return { idea: ideaOut(findIdea(db, householdId, row.id), votesIn(db, householdId)) }
}

const resolveIdea = (db, id, status, user, placeId) =>
  db
    .prepare("UPDATE lw_ideas SET status = ?, resolved_at = datetime('now'), resolved_by = ?, place_id = COALESCE(?, place_id) WHERE id = ?")
    .run(status, user.id, placeId ?? null, id)

/** A place from an idea (or the place it already names); its id. Keen: whoever said yes. */
function placeFromIdea(db, householdId, user, idea, keen) {
  if (idea.place_id) {
    const existing = db.prepare('SELECT * FROM lw_places WHERE id = ? AND archived_at IS NULL').get(idea.place_id)
    if (existing) {
      const k = new Set([...parseJson(existing.keen, []), ...keen])
      const patch = { keen: [...k] }
      if (idea.deal && !existing.deal) patch.deal = parseJson(idea.deal, null)
      if (idea.price && !existing.price) patch.price = idea.price
      return patchPlace(db, householdId, existing.id, patch)
    }
  }
  const who = idea.handle ? ` ${idea.handle}` : ''
  const note =
    idea.source === 'gmail'
      ? `Found in Gmail${idea.subject ? `: ${idea.subject}` : ''}.`
      : idea.source === 'instagram' || idea.source === 'share'
        ? `From${who || ' Instagram'}${idea.caption ? `: ${idea.caption}` : '.'}`
        : idea.caption
  return insertPlace(db, householdId, user, {
    name: idea.title,
    cat: idea.cat,
    tags: parseJson(idea.tags, []),
    days: parseJson(idea.days, []),
    price: idea.price,
    area: idea.area,
    address: idea.address,
    lat: idea.lat ?? undefined,
    lng: idea.lng ?? undefined,
    link: idea.url,
    note: note ? note.slice(0, 2000) : null,
    source: idea.source === 'share' ? 'share' : idea.source === 'deal' ? 'deal' : idea.source === 'gmail' ? 'gmail' : idea.source === 'instagram' ? 'instagram' : 'claude',
    keen,
    deal: parseJson(idea.deal, null) ?? undefined,
    eventDate: idea.cat === 'event' ? idea.date : undefined,
    eventTime: idea.cat === 'event' ? idea.time : undefined,
  })
}

/**
 * Say yes to an idea. It goes on our list, and with a date on our calendar
 * too (tickets that are not for an event: the calendar only). All of it happens in one go, so two
 * phones saying yes at once make one place (the second gets a 409); only then
 * is the address looked up.
 */
export async function acceptIdea(db, householdId, user, id, body = {}) {
  const done = withTx(db, () => {
    const idea = findIdea(db, householdId, id)
    if (idea.status !== 'new') throw new HttpError(409, idea.status === 'saved' ? 'Already saved' : 'That idea was ignored')
    const keen = cleanKeen(db, householdId, body.keen) ?? [user.id]
    let placeId = null
    let made = {}
    if (idea.date) {
      // Something already on our list keeps its place. Otherwise it goes on the list as well as the
      // calendar, except tickets that are not for an event: those become a plain plan.
      placeId = idea.place_id ? findPlace(db, householdId, idea.place_id).id : null
      if (!placeId && (idea.kind !== 'tickets' || idea.cat === 'event')) placeId = placeFromIdea(db, householdId, user, idea, keen)
      made = createPlan(db, householdId, user, {
        date: idea.date,
        time: idea.time,
        title: placeId ? undefined : idea.title,
        placeId,
        label: idea.kind === 'tickets' ? 'Tickets' : idea.kind === 'booking' ? 'Booking' : null,
        replaceMeal: body.replaceMeal === true,
      })
    } else {
      placeId = placeFromIdea(db, householdId, user, idea, keen)
    }
    resolveIdea(db, idea.id, 'saved', user, placeId)
    return { id: idea.id, placeId, plan: made.plan ?? null, meal: made.meal ?? null }
  })
  const place = done.placeId ? await relocate(db, householdId, done.placeId) : null
  return { idea: ideaOut(findIdea(db, householdId, done.id)), place, plan: done.plan, meal: done.meal }
}

export function ignoreIdea(db, householdId, user, id) {
  const idea = findIdea(db, householdId, id)
  if (idea.status === 'saved') throw new HttpError(409, 'Already saved')
  if (idea.status === 'new') resolveIdea(db, idea.id, 'ignored', user, null)
  return { idea: ideaOut(findIdea(db, householdId, idea.id)) }
}

/** An ignored idea waits for a yes again. */
export function restoreIdea(db, householdId, id) {
  const idea = findIdea(db, householdId, id)
  if (idea.status === 'saved') throw new HttpError(409, 'Already saved')
  // Its type may have been removed since: only ideas still waiting hold on to one.
  const cat = findCat(ownTypes(db, householdId), idea.cat) ?? 'activity'
  db.prepare("UPDATE lw_ideas SET status = 'new', resolved_at = NULL, resolved_by = NULL, cat = ? WHERE id = ?").run(cat, idea.id)
  return { idea: ideaOut(findIdea(db, householdId, idea.id), votesIn(db, householdId)) }
}

/**
 * Delete ideas for good, and our swipes on them. Only the key is kept. A place,
 * plan or film made from an idea is its own thing and is never touched.
 */
function forget(db, householdId, user, rows) {
  const keep = db.prepare(
    `INSERT INTO lw_idea_keys (household_id, external_key, deleted_by) VALUES (?, ?, ?)
     ON CONFLICT(household_id, external_key) DO UPDATE SET deleted_by = excluded.deleted_by, deleted_at = datetime('now')`,
  )
  const votes = db.prepare('DELETE FROM lw_votes WHERE household_id = ? AND target = ?')
  const idea = db.prepare('DELETE FROM lw_ideas WHERE household_id = ? AND id = ?')
  for (const row of rows) {
    if (row.external_key) keep.run(householdId, row.external_key, user.id)
    votes.run(householdId, `idea:${row.id}`)
    idea.run(householdId, row.id)
  }
  return { removed: rows.length }
}

export const deleteIdea = (db, householdId, user, id) => withTx(db, () => forget(db, householdId, user, [findIdea(db, householdId, id)]))

/** Everything we said no to, however long ago. */
export const deleteIgnored = (db, householdId, user) =>
  withTx(db, () => forget(db, householdId, user, db.prepare("SELECT id, external_key FROM lw_ideas WHERE household_id = ? AND status = 'ignored'").all(householdId)))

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
    types: ownTypes(db, householdId),
    places: placesList(db, householdId),
    sits: sitsList(db, householdId),
    plans: plansList(db, householdId),
    ideas: ideasList(db, householdId),
    ignoredIdeas: db.prepare("SELECT COUNT(*) AS n FROM lw_ideas WHERE household_id = ? AND status = 'ignored'").get(householdId).n,
    films: filmsList(db, householdId),
    box: boxList(db, householdId),
    accounts: accountsList(db, householdId),
    myVotes: db
      .prepare('SELECT target, keen FROM lw_votes WHERE household_id = ? AND user_id = ?')
      .all(householdId, user.id)
      .map((v) => ({ target: v.target, keen: v.keen === 1 })),
  }
}
