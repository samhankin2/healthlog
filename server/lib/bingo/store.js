/**
 * The bingo card's data and rules. SPEC §6 "Bingo".
 *
 * One person's card. A square is crossed off by hand, or by itself: a count
 * reaching its goal, a streak finished, a watch activity the user said yes to.
 * `settle` is the only place squares cross themselves off, and runs after
 * every change.
 *
 * The five restaurants are places on the household's Laneway list: the entry
 * points at one (`place_id`), and its name, area, address and map position are
 * kept only there. What is Bingo's own (the card's details, the day) stays here.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { withTx } from '../../db.js'
import { HttpError } from '../http.js'
import { addDays, daysBetween, isISODate, today as serverToday } from '../metrics.js'
import { lookupQuery, validCoords } from '../laneway/geo.js'
import { insertPlace, patchPlace, relocate } from '../laneway/store.js'
import { ensureHousehold } from '../planner/household.js'
import { optionalString, requireString } from '../validate.js'
import { goodreadsId, letterboxdName, tidyCountry } from './feeds.js'
import { LINES, SQUARES, SQUARE_BY_KEY, YEAR, YEAR_END, YEAR_START } from './squares.js'

const ENTRY_KINDS = ['film', 'book', 'bake', 'restaurant', 'cuisine', 'date', 'veg', 'journal', 'flag', 'line', 'practice']
const nowIso = () => new Date().toISOString()
const parse = (s, fallback) => {
  try {
    return JSON.parse(s) ?? fallback
  } catch {
    return fallback
  }
}

/* ------------------------------------------------------------------ */
/* The user's day                                                      */
/* ------------------------------------------------------------------ */

export function validTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 60) return null
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return tz
  } catch {
    return null
  }
}

/** { day, hour } on the user's phone now. The server may well run on UTC. */
export function localNow(tz, now = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((x) => [x.type, x.value]),
  )
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) }
}

/** BINGO_TODAY pins the day, for tests and for trying the card early: a date, or @file holding one. */
function pinnedDay() {
  const v = process.env.BINGO_TODAY
  if (!v) return null
  const day = v.startsWith('@') ? fs.readFileSync(v.slice(1), 'utf8').trim() : v
  return isISODate(day) ? day : null
}

export function userToday(db, userId) {
  const pinned = pinnedDay()
  if (pinned) return pinned
  const tz = settingsRow(db, userId)?.tz
  return tz ? localNow(tz).day : serverToday()
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

export const settingsRow = (db, userId) => db.prepare('SELECT * FROM bg_settings WHERE user_id = ?').get(userId)

export function saveSettings(db, userId, fields) {
  db.prepare('INSERT OR IGNORE INTO bg_settings (user_id) VALUES (?)').run(userId)
  const keys = Object.keys(fields)
  if (keys.length) db.prepare(`UPDATE bg_settings SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE user_id = ?`).run(...keys.map((k) => fields[k]), userId)
}

/** Connect or disconnect a feed. A new Goodreads account starts from a fresh picture of its shelf. */
export function connect(db, userId, body) {
  const fields = {}
  if (body.letterboxd !== undefined) {
    const name = body.letterboxd ? letterboxdName(body.letterboxd) : null
    if (body.letterboxd && !name) throw new HttpError(400, 'That isn’t a Letterboxd username or profile link')
    if (name !== (settingsRow(db, userId)?.letterboxd ?? null)) Object.assign(fields, { letterboxd: name, lb_synced_at: null, lb_tried_at: null, lb_error: null })
  }
  if (body.goodreads !== undefined) {
    const id = body.goodreads ? goodreadsId(body.goodreads) : null
    if (body.goodreads && !id) throw new HttpError(400, 'Paste the link to your Goodreads profile. It has a number in it.')
    if (id !== (settingsRow(db, userId)?.goodreads ?? null)) {
      Object.assign(fields, { goodreads: id, gr_synced_at: null, gr_tried_at: null, gr_error: null })
      db.prepare('DELETE FROM bg_shelf WHERE user_id = ?').run(userId)
    }
  }
  saveSettings(db, userId, fields)
}

/* ------------------------------------------------------------------ */
/* Squares                                                             */
/* ------------------------------------------------------------------ */

const squareRow = (db, userId, key) => db.prepare('SELECT * FROM bg_squares WHERE user_id = ? AND year = ? AND key = ?').get(userId, YEAR, key)

function saveSquare(db, userId, key, fields) {
  db.prepare('INSERT OR IGNORE INTO bg_squares (user_id, year, key) VALUES (?, ?, ?)').run(userId, YEAR, key)
  const keys = Object.keys(fields)
  if (keys.length) db.prepare(`UPDATE bg_squares SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE user_id = ? AND year = ? AND key = ?`).run(...keys.map((k) => fields[k]), userId, YEAR, key)
}

export function square(key) {
  const s = SQUARE_BY_KEY.get(key)
  if (!s) throw new HttpError(404, 'No such square')
  return s
}

/** A day on the card that has already happened. */
function cardDay(value, today, field = 'day') {
  if (!isISODate(value)) throw new HttpError(400, `${field} must be a date (YYYY-MM-DD)`)
  if (today < YEAR_START) throw new HttpError(400, `The card starts on 1 January ${YEAR}`)
  if (value < YEAR_START || value > YEAR_END) throw new HttpError(400, `The card only covers ${YEAR}`)
  if (value > today) throw new HttpError(400, 'That day hasn’t happened yet')
  return value
}

export function updateSquare(db, userId, key, body) {
  const s = square(key)
  const today = userToday(db, userId)
  const row = squareRow(db, userId, key)
  const fields = {}
  if (body.rule !== undefined) fields.rule = optionalString(body.rule, 'What counts', { max: 500 })
  if (body.note !== undefined) fields.note = optionalString(body.note, 'Notes', { max: 5000 })
  if (body.done !== undefined && typeof body.done !== 'boolean') throw new HttpError(400, 'done must be true or false')
  if (body.done === true || (body.day !== undefined && row?.done_on)) {
    fields.done_on = cardDay(body.day ?? row?.done_on ?? (today > YEAR_END ? YEAR_END : today), today)
    if (!row?.done_on) Object.assign(fields, { done_how: 'hand', held_open: 0 })
  }
  withTx(db, () => {
    if (body.done === false && row?.done_on) {
      Object.assign(fields, { done_on: null, done_how: null, held_open: 1 })
      // Taking back a run the watch found: that activity isn't it after all.
      if (s.kind === 'garmin') db.prepare("UPDATE bg_matches SET status = 'no' WHERE user_id = ? AND key = ? AND status = 'yes'").run(userId, key)
    }
    saveSquare(db, userId, key, fields)
    settle(db, userId)
  })
}

/* ------------------------------------------------------------------ */
/* Entries                                                             */
/* ------------------------------------------------------------------ */

const PLACE_FIELDS = ['area', 'address', 'lat', 'lng']
const ENTRIES = `SELECT b.*, p.household_id AS p_household, p.name AS p_name, p.area AS p_area, p.address AS p_address, p.lat AS p_lat, p.lng AS p_lng
  FROM bg_entries b LEFT JOIN lw_places p ON p.id = b.place_id`

/** A row as it reads: a restaurant's name and whereabouts come from its place. */
function filled(row) {
  if (!row?.p_name) return row
  const data = parse(row.data, {})
  for (const k of PLACE_FIELDS) if (row[`p_${k}`] !== null) data[k] = row[`p_${k}`]
  return { ...row, title: row.p_name, data: JSON.stringify(data) }
}
const withoutPlace = (data) => Object.fromEntries(Object.entries(data).filter(([k]) => !PLACE_FIELDS.includes(k)))

const entryRows = (db, userId) =>
  db.prepare(`${ENTRIES} WHERE b.user_id = ? AND b.deleted_at IS NULL AND b.day BETWEEN ? AND ? ORDER BY b.day DESC, b.created_at DESC, b.id`).all(userId, YEAR_START, YEAR_END).map(filled)

const entryPayload = (r) => {
  const { fed, lookups, ...data } = parse(r.data, {})
  return { id: r.id, kind: r.kind, day: r.day, title: r.title, note: r.note, source: r.source, ...data }
}

export const mondayOf = (day) => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7))
const titleKey = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '')

const oneOf = (v, field, list) => {
  if (v === undefined || v === null || list.includes(v)) return v
  throw new HttpError(400, `${field} must be ${list.join(' or ')}`)
}
const rating = (v) => {
  if (v === undefined || v === null || v === '') return v === undefined ? undefined : null
  const n = Number(v)
  if (!(n >= 0.5 && n <= 5)) throw new HttpError(400, 'rating must be between 0.5 and 5')
  return n
}
const country = (v) => {
  const name = optionalString(v, 'country', { max: 60 })
  return name ? tidyCountry(name) : name
}
const slug = (v, field) => {
  if (typeof v !== 'string' || !/^[a-z0-9-]{1,40}$/.test(v)) throw new HttpError(400, `${field} is required`)
  return v
}
function goals(v) {
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.length > 20) throw new HttpError(400, 'goals must be a list of up to 20')
  return v.map((g) => ({ text: String(g?.text ?? '').trim().slice(0, 200), done: Boolean(g?.done) })).filter((g) => g.text)
}

function dishes(v) {
  if (v === undefined || v === null) return v
  if (!Array.isArray(v) || v.length > 20) throw new HttpError(400, 'dishes must be a list of up to 20')
  const list = v.map((d) => String(d ?? '').trim().slice(0, 140)).filter(Boolean)
  return list.length ? list : null
}
/** A web address (https:// is added if it was left off) or a phone number to book on. */
function webLink(v, field) {
  const s = optionalString(v, field, { max: 500 })
  if (!s) return s
  if (/^tel:[+\d ()-]{6,24}$/.test(s)) return s.replace(/[^\d+tel:]/g, '')
  const url = URL.parse(/^[a-z][a-z\d+.-]*:/i.test(s) ? s : `https://${s}`)
  if (!url || !/^https?:$/.test(url.protocol) || !url.hostname.includes('.')) throw new HttpError(400, `${field} must be a web address`)
  return url.href
}
function pin(body) {
  if (body.lat === undefined && body.lng === undefined) return {}
  if (body.lat === null && body.lng === null) return { lat: null, lng: null }
  if (!validCoords(body.lat, body.lng)) throw new HttpError(400, 'lat and lng must be a real place')
  return { lat: body.lat, lng: body.lng }
}

/** The per-kind fields a client may set, checked. Undefined ones are left as they were. */
function entryData(kind, body, day, today) {
  switch (kind) {
    case 'film':
      return { place: oneOf(body.place, 'place', ['cinema', 'home']), country: country(body.country), rating: rating(body.rating) }
    case 'book':
      return { author: optionalString(body.author, 'author', { max: 120 }), rating: rating(body.rating), check: body.check === false ? null : undefined }
    case 'restaurant': // one of the five on the list; its cuisine too, when that was new as well
      if (body.been !== undefined && typeof body.been !== 'boolean') throw new HttpError(400, 'been must be true or false')
      return {
        cuisine: optionalString(body.cuisine, 'cuisine', { max: 60 }),
        area: optionalString(body.area, 'area', { max: 80 }),
        todo: body.been === undefined ? undefined : body.been ? null : true,
        address: optionalString(body.address, 'address', { max: 160 }),
        about: optionalString(body.about, 'about', { max: 400 }),
        hours: optionalString(body.hours, 'hours', { max: 300 }),
        dishes: dishes(body.dishes),
        menu: webLink(body.menu, 'menu'),
        book: webLink(body.book, 'book'),
        site: webLink(body.site, 'site'),
        seen: body.dishes || body.hours ? today : undefined, // menus and hours go out of date
        ...pin(body),
      }
    case 'veg': {
      const month = body.month ?? (day ? day.slice(0, 7) : undefined)
      if (month !== undefined && (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !month.startsWith(`${YEAR}-`) || month > today.slice(0, 7))) throw new HttpError(400, 'month must be a month of the card so far (YYYY-MM)')
      return { month }
    }
    case 'journal':
      return { goals: goals(body.goals) }
    default:
      return {}
  }
}

const merge = (old, next) => {
  const out = { ...old }
  for (const [k, v] of Object.entries(next)) if (v === null) delete out[k]
  else if (v !== undefined) out[k] = v
  return out
}

function insertEntry(db, userId, e) {
  const id = randomUUID()
  db.prepare('INSERT INTO bg_entries (id, user_id, kind, day, title, note, data, source, external_key, place_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, userId, e.kind, e.day, e.title ?? '', e.note ?? null, JSON.stringify(merge({}, e.data ?? {})), e.source ?? 'hand', e.key ?? null, e.placeId ?? null, nowIso(),
  )
  return id
}

const byKey = (db, userId, key) => db.prepare('SELECT * FROM bg_entries WHERE user_id = ? AND external_key = ?').get(userId, key)

const vegInMonth = (db, userId, month, notId = '') =>
  db.prepare("SELECT title FROM bg_entries WHERE user_id = ? AND kind = 'veg' AND deleted_at IS NULL AND id <> ? AND json_extract(data, '$.month') = ?").get(userId, notId, month)

function checkVeg(db, userId, month, notId) {
  const taken = vegInMonth(db, userId, month, notId)
  if (taken) throw new HttpError(409, `That month already has ${taken.title}`)
}

const titleMax = (kind) => (kind === 'restaurant' ? 120 : 200) // as long as a Laneway place's name

/** Add an entry. Flags, train lines and journal weeks are one of each: adding one again updates it. */
export function addEntry(db, userId, body, source = 'hand') {
  const today = userToday(db, userId)
  const kind = body.kind
  if (!ENTRY_KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${ENTRY_KINDS.join(', ')}`)
  // A restaurant can go on the list before it has been eaten at, and before the card starts.
  const day = kind === 'restaurant' && body.been === false ? YEAR_START : cardDay(body.day ?? today, today)
  const e = { kind, day, source, note: optionalString(body.note, 'note', { max: 20_000 }) ?? null, data: entryData(kind, body, day, today) }

  if (kind === 'journal') {
    const week = mondayOf(isISODate(body.week) ? body.week : day)
    if (week > today || addDays(week, 6) < YEAR_START) throw new HttpError(400, 'week must be a week of the card so far')
    e.key = `week:${week}`
    e.day = week < YEAR_START ? YEAR_START : week
    e.data.week = week
  } else if (kind === 'flag' || kind === 'line') {
    e.key = `${kind}:${slug(body.code, 'code')}`
    e.data.code = body.code
    e.title = requireString(body.title, 'title', { max: 120 })
  } else {
    e.title = requireString(body.title, 'title', { max: titleMax(kind) })
  }
  if (kind === 'practice') {
    if (!square(body.square).practice) throw new HttpError(400, 'That square has no practice log')
    e.data.square = body.square
  }
  if (kind === 'veg') checkVeg(db, userId, e.data.month)
  if (kind === 'restaurant') {
    const five = db.prepare(`${ENTRIES} WHERE b.user_id = ? AND b.kind = 'restaurant' AND b.deleted_at IS NULL ORDER BY json_extract(b.data, '$.n')`).all(userId)
      .map((r) => ({ id: r.id, title: filled(r).title, n: parse(r.data, {}).n }))
    const listed = five.find((r) => titleKey(r.title) === titleKey(e.title))
    // Claude can fill in the details of one that is there; in the app it is a slip.
    if (listed && body.been === false && source === 'claude') {
      updateEntry(db, userId, listed.id, { ...body, title: undefined, been: undefined, day: undefined })
      return listed.id
    }
    if (listed && body.been === false) throw new HttpError(409, `${listed.title} is already on your list`)
    if (listed) {
      updateEntry(db, userId, listed.id, { ...body, title: undefined, been: true, day })
      return listed.id
    }
    const size = square('restaurants').goal
    if (five.length >= size) throw new HttpError(409, `Your list is full: ${five.map((r) => r.title).join(', ')}. Remove one to swap it.`)
    e.data.n = Array.from({ length: size }, (_, i) => i + 1).find((n) => !five.some((r) => r.n === n))
  }

  return withTx(db, () => {
    const old = e.key ? byKey(db, userId, e.key) : null
    let id = old?.id
    if (old) {
      const data = merge(parse(old.data, {}), e.data)
      db.prepare('UPDATE bg_entries SET note = ?, data = ?, deleted_at = NULL WHERE id = ?').run(body.note === undefined ? old.note : e.note, JSON.stringify(data), id)
    } else {
      if (kind === 'restaurant') Object.assign(e, { placeId: placeFor(db, userId, e.title, e.data), data: withoutPlace(e.data) })
      id = insertEntry(db, userId, e)
    }
    settle(db, userId)
    return id
  })
}

/** The household's Laneway place for a restaurant: the one of that name on our list (its blanks filled in), else a new one. */
function placeFor(db, userId, name, { area, address, lat, lng }) {
  const user = { id: userId }
  const householdId = ensureHousehold(db, user)
  const listed = db
    .prepare("SELECT * FROM lw_places WHERE household_id = ? AND cat IN ('food', 'bar') AND archived_at IS NULL ORDER BY created_at, id")
    .all(householdId)
    .find((p) => titleKey(p.name) === titleKey(name))
  if (!listed) return insertPlace(db, householdId, user, { name, area, address, lat, lng, cat: 'food', source: 'bingo' })
  return patchPlace(db, householdId, listed.id, {
    keen: [...new Set([...parse(listed.keen, []), userId])],
    ...(listed.area ? {} : { area }),
    ...(listed.address ? {} : { address }),
    ...(listed.lat === null ? { lat, lng } : {}),
  })
}

/**
 * Restaurants from before they were Laneway places, or whose owner has since
 * changed household, get a place. Run at every start; normally there are none.
 */
export async function linkRestaurants(db) {
  const rows = db
    .prepare(
      `${ENTRIES} WHERE b.kind = 'restaurant' AND b.deleted_at IS NULL AND NOT EXISTS (
         SELECT 1 FROM household_members m WHERE m.user_id = b.user_id AND m.household_id = p.household_id)
        ORDER BY b.created_at, b.id`,
    )
    .all()
    .map(filled)
  withTx(db, () => {
    for (const r of rows) {
      const data = parse(r.data, {})
      db.prepare('UPDATE bg_entries SET place_id = ?, data = ? WHERE id = ?').run(placeFor(db, r.user_id, r.title.slice(0, 120), data), JSON.stringify(withoutPlace(data)), r.id)
    }
  })
  for (const r of rows) await findOnMap(db, r.user_id, r.id)
  return rows.length
}

function ownEntry(db, userId, id) {
  const row = db.prepare(`${ENTRIES} WHERE b.id = ? AND b.user_id = ? AND b.deleted_at IS NULL`).get(id, userId)
  if (!row) throw new HttpError(404, 'That entry is gone')
  return filled(row)
}

/** Put a restaurant on the map if it isn't yet. A miss just leaves it off. */
export async function findOnMap(db, userId, id) {
  const row = ownEntry(db, userId, id)
  if (row.place_id && row.p_lat === null) await relocate(db, row.p_household, row.place_id)
}

export function updateEntry(db, userId, id, body) {
  const row = ownEntry(db, userId, id)
  const today = userToday(db, userId)
  let day = body.day === undefined ? row.day : cardDay(body.day, today)
  if (row.kind === 'restaurant' && body.been === true && parse(row.data, {}).todo) day = cardDay(body.day ?? today, today)
  if (row.kind === 'restaurant' && body.been === false) day = YEAR_START // no day until it has been eaten at
  const fresh = entryData(row.kind, row.kind === 'veg' && body.month === undefined ? { ...body, month: parse(row.data, {}).month } : body, day, today)
  const data = merge(parse(row.data, {}), fresh)
  if (row.kind === 'veg') checkVeg(db, userId, data.month, id)
  // A country the user picked stays picked: the lookup only fills blanks.
  if (row.kind === 'film' && body.country !== undefined) data.countryBy = 'hand'
  const title = body.title === undefined ? row.title : requireString(body.title, 'title', { max: titleMax(row.kind) })
  const note = body.note === undefined ? row.note : optionalString(body.note, 'note', { max: 20_000 })
  withTx(db, () => {
    if (row.kind === 'restaurant') savePlace(db, userId, row, title, data, fresh)
    db.prepare('UPDATE bg_entries SET day = ?, title = ?, note = ?, data = ? WHERE id = ?').run(day, title, note, JSON.stringify(row.kind === 'restaurant' ? withoutPlace(data) : data), id)
    settle(db, userId)
  })
}

/** A restaurant's changed name or whereabouts, saved on its place. */
function savePlace(db, userId, row, title, data, fresh) {
  const householdId = ensureHousehold(db, { id: userId })
  if (row.p_household !== householdId) {
    db.prepare('UPDATE bg_entries SET place_id = ? WHERE id = ?').run(placeFor(db, userId, title, data), row.id)
    return
  }
  const patch = Object.fromEntries(PLACE_FIELDS.filter((k) => fresh[k] !== undefined).map((k) => [k, fresh[k]]))
  if (title !== row.title) patch.name = title
  // Somewhere else now, with no pin given: findOnMap looks again.
  if (fresh.lat === undefined && lookupQuery({ name: title, ...data }) !== lookupQuery({ name: row.title, ...parse(row.data, {}) })) Object.assign(patch, { lat: null, lng: null })
  if (Object.keys(patch).length) patchPlace(db, householdId, row.place_id, patch)
}

/** Take an entry off the card. A restaurant's place stays on the Laneway list, as any other. */
export function removeEntry(db, userId, id) {
  const row = ownEntry(db, userId, id)
  withTx(db, () => {
    if (/^(lb|gr):/.test(row.external_key ?? '')) db.prepare('UPDATE bg_entries SET deleted_at = ? WHERE id = ?').run(nowIso(), id)
    else db.prepare('DELETE FROM bg_entries WHERE id = ?').run(id)
    settle(db, userId)
  })
}

/* ---------- rows from the feeds ---------- */

/** An entry added by hand or by Claude for the same thing, so a feed links to it rather than doubling it. */
function twin(db, userId, kind, title, day, within) {
  const t = titleKey(title)
  return db
    .prepare('SELECT * FROM bg_entries WHERE user_id = ? AND kind = ? AND external_key IS NULL AND deleted_at IS NULL')
    .all(userId, kind)
    .find((r) => titleKey(r.title) === t && Math.abs(daysBetween(r.day, day)) <= within)
}

/** Letterboxd viewings -> films. Returns how many are new. */
export function storeFilms(db, userId, films) {
  let added = 0
  withTx(db, () => {
    for (const f of films) {
      if (f.day < YEAR_START || f.day > YEAR_END) continue
      // `fed` is what the feed last said, so a date or title corrected here isn't put back by the next sync.
      const fed = `${f.day}|${f.title}`
      const fresh = { year: f.year ?? undefined, rating: f.rating ?? undefined, tmdb: f.tmdb ?? undefined, rewatch: f.rewatch || undefined, fed }
      const old = byKey(db, userId, f.key) ?? twin(db, userId, 'film', f.title, f.day, 3)
      if (old) {
        const data = parse(old.data, {})
        const [day, title] = data.fed === fed ? [old.day, old.title] : [f.day, f.title]
        db.prepare('UPDATE bg_entries SET external_key = ?, day = ?, title = ?, data = ? WHERE id = ?').run(f.key, day, title, JSON.stringify(merge(data, fresh)), old.id)
      } else {
        insertEntry(db, userId, { kind: 'film', day: f.day, title: f.title, data: fresh, source: 'letterboxd', key: f.key })
        added++
      }
    }
    settle(db, userId)
  })
  return added
}

export const filmsWithoutCountry = (db, userId) =>
  entryRows(db, userId)
    .filter((r) => r.kind === 'film')
    .map((r) => ({ id: r.id, ...parse(r.data, {}) }))
    .filter((f) => f.tmdb && !f.country && f.countryBy !== 'hand' && (f.lookups ?? 0) < 6)

export function setCountries(db, userId, films, found) {
  withTx(db, () => {
    for (const f of films) {
      const row = db.prepare('SELECT data FROM bg_entries WHERE id = ?').get(f.id)
      if (!row) continue
      const list = found.get(f.tmdb)
      const next = list?.length ? { country: list[0], countries: list.slice(0, 12), lookups: null } : { lookups: (f.lookups ?? 0) + 1 }
      db.prepare('UPDATE bg_entries SET data = ? WHERE id = ?').run(JSON.stringify(merge(parse(row.data, {}), next)), f.id)
    }
    settle(db, userId)
  })
}

/**
 * The Goodreads read shelf. The widget has no read dates, so the first read is
 * a picture of what was already there; a book that turns up later was finished
 * around then, and the app asks to check the date.
 */
export function storeShelf(db, userId, books) {
  const today = userToday(db, userId)
  const first = !settingsRow(db, userId)?.gr_synced_at
  let added = 0
  withTx(db, () => {
    const known = new Set(db.prepare('SELECT key FROM bg_shelf WHERE user_id = ?').all(userId).map((r) => r.key))
    const keep = db.prepare('INSERT OR IGNORE INTO bg_shelf (user_id, key, title, author, rating, position) VALUES (?, ?, ?, ?, ?, ?)')
    books.forEach((b, i) => {
      if (known.has(b.key)) return
      const old = byKey(db, userId, b.key)
      if (old) {
        if (b.rating) db.prepare('UPDATE bg_entries SET data = ? WHERE id = ?').run(JSON.stringify(merge(parse(old.data, {}), { rating: b.rating })), old.id)
        return
      }
      const same = twin(db, userId, 'book', b.title, today, 400)
      if (same) {
        db.prepare('UPDATE bg_entries SET external_key = ?, data = ? WHERE id = ?').run(b.key, JSON.stringify(merge(parse(same.data, {}), { author: b.author ?? undefined, rating: b.rating ?? undefined })), same.id)
        return
      }
      if (first || today < YEAR_START || today > YEAR_END) {
        keep.run(userId, b.key, b.title, b.author, b.rating, i)
        return
      }
      insertEntry(db, userId, { kind: 'book', day: today, title: b.title, data: { author: b.author, rating: b.rating, check: true }, source: 'goodreads', key: b.key })
      added++
    })
    settle(db, userId)
  })
  return added
}

/** "I read that one this year": a book that was already on the shelf when Goodreads was connected. */
export function countShelfBook(db, userId, key, body) {
  const today = userToday(db, userId)
  const day = cardDay(body.day ?? today, today)
  const b = db.prepare('SELECT * FROM bg_shelf WHERE user_id = ? AND key = ?').get(userId, key)
  if (!b) throw new HttpError(404, 'That book isn’t on the shelf list')
  withTx(db, () => {
    db.prepare('DELETE FROM bg_shelf WHERE user_id = ? AND key = ?').run(userId, key)
    insertEntry(db, userId, { kind: 'book', day, title: b.title, data: { author: b.author, rating: b.rating }, source: 'goodreads', key })
    settle(db, userId)
  })
}

/* ------------------------------------------------------------------ */
/* Streaks                                                             */
/* ------------------------------------------------------------------ */

const activeRun = (db, userId, key) => db.prepare("SELECT * FROM bg_runs WHERE user_id = ? AND key = ? AND status = 'active'").get(userId, key)

function streakSquare(key) {
  const s = square(key)
  if (s.kind !== 'streak') throw new HttpError(400, 'That square isn’t a streak')
  return s
}

const doneDays = (db, runId) => new Set(db.prepare('SELECT day FROM bg_days WHERE run_id = ? AND done = 1').all(runId).map((r) => r.day))

/** Days in a row from the start of a run. */
function inARow(start, days) {
  let n = 0
  while (days.has(addDays(start, n))) n++
  return n
}

export function startStreak(db, userId, key, body) {
  const s = streakSquare(key)
  const today = userToday(db, userId)
  const day = cardDay(body.day ?? today, today)
  if (activeRun(db, userId, key)) throw new HttpError(409, 'That one is already running')
  if (squareRow(db, userId, key)?.done_on) throw new HttpError(409, 'That square is already crossed off')
  const last = db.prepare('SELECT MAX(ended_on) AS d FROM bg_runs WHERE user_id = ? AND key = ?').get(userId, key).d
  if (last && day < last) throw new HttpError(400, 'Your last run was still going then')
  const habit = s.habit ? requireString(body.habit, 'What you’ll do every day', { max: 120 }) : null
  withTx(db, () => {
    db.prepare('INSERT INTO bg_runs (id, user_id, key, habit, started_on, reminder) VALUES (?, ?, ?, ?, ?, ?)').run(randomUUID(), userId, key, habit, day, body.reminder ? 1 : 0)
    saveSquare(db, userId, key, { held_open: 0 })
  })
}

export function updateStreak(db, userId, key, body) {
  const s = streakSquare(key)
  const run = activeRun(db, userId, key)
  if (!run) throw new HttpError(409, 'That streak isn’t running')
  if (body.reminder !== undefined) db.prepare('UPDATE bg_runs SET reminder = ? WHERE id = ?').run(body.reminder ? 1 : 0, run.id)
  if (s.habit && body.habit !== undefined) db.prepare('UPDATE bg_runs SET habit = ? WHERE id = ?').run(requireString(body.habit, 'What you’ll do every day', { max: 120 }), run.id)
}

/** The run a day belongs to: the active one, or the finished one so its last day can be taken back. */
function runFor(db, userId, key) {
  return activeRun(db, userId, key) ?? db.prepare("SELECT * FROM bg_runs WHERE user_id = ? AND key = ? AND status = 'done' ORDER BY ended_on DESC").get(userId, key)
}

/** Cross off a day (or several with `through`), take it back, or set 75 Hard's tasks for it. */
export function setStreakDay(db, userId, key, body) {
  const s = streakSquare(key)
  const today = userToday(db, userId)
  const day = cardDay(body.day ?? today, today)
  const through = body.through === undefined ? day : cardDay(body.through, today, 'through')
  const run = runFor(db, userId, key)
  if (!run) throw new HttpError(409, 'Start it first')
  if (day < run.started_on || through < day) throw new HttpError(400, 'That day is before this run started')
  let tasks = null
  let done = body.done !== false
  if (s.tasks) {
    if (body.tasks !== undefined) {
      if (!Array.isArray(body.tasks) || body.tasks.some((t) => !Number.isInteger(t) || t < 0 || t >= s.tasks.length)) throw new HttpError(400, `tasks must list the finished ones, 0 to ${s.tasks.length - 1}`)
      tasks = [...new Set(body.tasks)].sort((a, b) => a - b)
      done = tasks.length === s.tasks.length
    } else tasks = done ? s.tasks.map((_, i) => i) : []
  }
  withTx(db, () => {
    const put = db.prepare('INSERT INTO bg_days (run_id, day, done, tasks) VALUES (?, ?, ?, ?) ON CONFLICT (run_id, day) DO UPDATE SET done = excluded.done, tasks = excluded.tasks')
    for (let d = day; d <= through; d = addDays(d, 1)) put.run(run.id, d, done ? 1 : 0, tasks ? JSON.stringify(tasks) : null)
    settle(db, userId)
  })
}

/** "No, I missed that day": the run ends there. Days crossed off after it become a new run. */
export function missStreakDay(db, userId, key, body) {
  streakSquare(key)
  const today = userToday(db, userId)
  const day = cardDay(body.day, today)
  const run = activeRun(db, userId, key)
  if (!run) throw new HttpError(409, 'That streak isn’t running')
  if (day < run.started_on) throw new HttpError(400, 'That day is before this run started')
  withTx(db, () => {
    const days = doneDays(db, run.id)
    days.delete(day)
    db.prepare("UPDATE bg_runs SET status = 'missed', ended_on = ?, length = ? WHERE id = ?").run(day, Math.min(inARow(run.started_on, days), daysBetween(run.started_on, day)), run.id)
    const next = [...days].filter((d) => d > day).sort()[0]
    if (next) {
      const id = randomUUID()
      db.prepare('INSERT INTO bg_runs (id, user_id, key, habit, started_on, reminder) VALUES (?, ?, ?, ?, ?, ?)').run(id, userId, key, run.habit, next, run.reminder)
      db.prepare('UPDATE bg_days SET run_id = ? WHERE run_id = ? AND day >= ?').run(id, run.id, next)
    }
    settle(db, userId)
  })
}

/** Stop a run on purpose. Its length still counts as a best. */
export function endStreak(db, userId, key) {
  const run = activeRun(db, userId, key)
  if (!run) throw new HttpError(409, 'That streak isn’t running')
  const length = inARow(run.started_on, doneDays(db, run.id))
  if (length) db.prepare("UPDATE bg_runs SET status = 'missed', ended_on = ?, length = ? WHERE id = ?").run(addDays(run.started_on, length - 1), length, run.id)
  else db.prepare('DELETE FROM bg_runs WHERE id = ?').run(run.id) // never got going: leave no trace
}

/** Undo a miss or a stop: the last run carries on, with any days crossed off since. */
export function resumeStreak(db, userId, key) {
  streakSquare(key)
  const last = db.prepare("SELECT * FROM bg_runs WHERE user_id = ? AND key = ? AND status = 'missed' ORDER BY ended_on DESC, started_on DESC").get(userId, key)
  if (!last) throw new HttpError(409, 'There’s no earlier run to go back to')
  const now = activeRun(db, userId, key)
  withTx(db, () => {
    if (now) {
      db.prepare('UPDATE OR REPLACE bg_days SET run_id = ? WHERE run_id = ?').run(last.id, now.id)
      db.prepare('DELETE FROM bg_runs WHERE id = ?').run(now.id)
    }
    db.prepare("UPDATE bg_runs SET status = 'active', ended_on = NULL, length = 0 WHERE id = ?").run(last.id)
    settle(db, userId)
  })
}

function streakPayload(db, userId, s, today) {
  const runs = db.prepare('SELECT * FROM bg_runs WHERE user_id = ? AND key = ? ORDER BY started_on DESC').all(userId, s.key)
  const run = runs.find((r) => r.status === 'active') ?? runs.find((r) => r.status === 'done') ?? null
  const past = runs.filter((r) => r !== run && r.length > 0).map((r) => ({ from: r.started_on, days: r.length }))
  if (!run) return { run: null, best: past.sort((a, b) => b.days - a.days)[0] ?? null }
  const rows = db.prepare('SELECT * FROM bg_days WHERE run_id = ?').all(run.id)
  const days = new Set(rows.filter((r) => r.done).map((r) => r.day))
  const length = inARow(run.started_on, days)
  const missing = []
  if (run.status === 'active') for (let d = run.started_on; d < today; d = addDays(d, 1)) if (!days.has(d)) missing.push(d)
  return {
    run: {
      startedOn: run.started_on, status: run.status, habit: run.habit, reminder: Boolean(run.reminder), length, days: [...days].sort(),
      dayNumber: Math.min(s.goal, daysBetween(run.started_on, today) + 1), finishOn: addDays(run.started_on, s.goal - 1), todayDone: days.has(today), missing,
      ...(s.tasks ? { tasksToday: parse(rows.find((r) => r.day === today)?.tasks, []) } : {}),
    },
    best: [...past, ...(length ? [{ from: run.started_on, days: length }] : [])].sort((a, b) => b.days - a.days)[0] ?? null,
  }
}

/* ------------------------------------------------------------------ */
/* The watch                                                           */
/* ------------------------------------------------------------------ */

const SPORT = { run: (t) => /running|(^|_)run(_|$)/.test(t), ride: (t) => /cycling|biking|(^|_)ride(_|$)/.test(t) && !/motor/.test(t) }

/** Runs or rides since `from`, newest first; the same outing from two watches counts once. */
function outings(db, userId, sport, from) {
  const rows = db
    .prepare('SELECT id, source, name, type, start_local, day, duration_s, distance_m, avg_hr FROM activities WHERE user_id = ? AND day BETWEEN ? AND ? AND distance_m > 0 AND duration_s > 0 ORDER BY start_local DESC')
    .all(userId, from, YEAR_END)
    .filter((r) => SPORT[sport](r.type ?? ''))
  const out = []
  for (const r of rows) {
    const last = out[out.length - 1]
    if (last && Math.abs(Date.parse(`${last.start_local}Z`) - Date.parse(`${r.start_local}Z`)) < 10 * 60_000) {
      // Both copies' ids, so an answer about one is an answer about the outing.
      const ids = [...last.ids, r.id]
      out[out.length - 1] = { ...(last.source !== 'garmin' && r.source === 'garmin' ? r : last), ids }
    } else out.push({ ...r, ids: [r.id] })
  }
  return out
}

/** Seconds for the square's distance at the run's average pace. */
const timeFor = (s, r) => (r.duration_s * s.perM) / r.distance_m
const fits = (s, r) => r.distance_m >= s.minM && (!s.maxM || r.distance_m < s.maxM)
const beats = (s, r) => fits(s, r) && (!s.target || timeFor(s, r) < s.target)

const outingPayload = (s, r) => ({
  id: r.id, name: r.name, day: r.day, distanceM: Math.round(r.distance_m), durationS: Math.round(r.duration_s), avgHr: r.avg_hr ? Math.round(r.avg_hr) : null,
  ...(s.perM && r.distance_m >= s.minM ? { timeS: Math.round(timeFor(s, r)) } : {}),
})

function garminPayload(db, userId, s) {
  const all = outings(db, userId, s.sport, addDays(YEAR_START, -90))
  const matches = new Map(db.prepare('SELECT activity_id, status FROM bg_matches WHERE user_id = ? AND key = ?').all(userId, s.key).map((m) => [m.activity_id, m.status]))
  const score = s.perM ? (r) => -timeFor(s, r) : (r) => r.distance_m // bigger is better
  const usable = s.perM ? all.filter((r) => fits(s, r)) : all
  const bestOf = (rows) => rows.reduce((a, r) => (!a || score(r) > score(a) ? r : a), null)
  const year = usable.filter((r) => r.day >= YEAR_START)
  const months = {}
  for (const r of year) (months[r.day.slice(0, 7)] ??= []).push(r)
  // For a time square, the latest runs of about that distance; otherwise just the latest.
  const about = s.perM ? year.filter((r) => r.distance_m <= s.perM * 1.1) : year
  const pick = (r) => (r ? outingPayload(s, r) : null)
  const answered = (r, status) => r.ids.find((id) => matches.get(id) === status)
  const yes = all.find((r) => answered(r, 'yes'))
  return {
    target: s.target ?? null, perM: s.perM ?? null, minM: s.minM,
    best: pick(bestOf(year)),
    before: pick(bestOf(usable.filter((r) => r.day < YEAR_START))), // the last three months of 2026: where this started from
    months: Object.keys(months).sort().map((month) => [month, months[month]]).map(([month, rows]) => ({ month, ...pick(bestOf(rows)) })),
    latest: about.slice(0, 5).map(pick),
    pending: all.filter((r) => answered(r, 'pending')).map((r) => ({ ...pick(r), id: answered(r, 'pending') })),
    match: yes ? { ...pick(yes), id: answered(yes, 'yes') } : null,
  }
}

/** Look for activities that finish an open square, and ask about each once. */
function findMatches(db, userId) {
  const add = db.prepare('INSERT OR IGNORE INTO bg_matches (user_id, key, activity_id) VALUES (?, ?, ?)')
  for (const s of SQUARES) {
    if (s.kind !== 'garmin' || squareRow(db, userId, s.key)?.done_on) continue
    const asked = new Set(db.prepare('SELECT activity_id FROM bg_matches WHERE user_id = ? AND key = ?').all(userId, s.key).map((m) => m.activity_id))
    for (const r of outings(db, userId, s.sport, YEAR_START)) if (beats(s, r) && !r.ids.some((id) => asked.has(id))) add.run(userId, s.key, r.id)
  }
}

export function answerMatch(db, userId, key, activityId, yes) {
  const s = square(key)
  const m = db.prepare('SELECT * FROM bg_matches WHERE user_id = ? AND key = ? AND activity_id = ?').get(userId, key, activityId)
  const a = db.prepare('SELECT day FROM activities WHERE id = ? AND user_id = ?').get(activityId, userId)
  if (s.kind !== 'garmin' || !m || !a) throw new HttpError(404, 'That activity isn’t waiting for an answer')
  withTx(db, () => {
    if (yes) {
      db.prepare("UPDATE bg_matches SET status = 'no' WHERE user_id = ? AND key = ? AND status = 'yes'").run(userId, key)
      saveSquare(db, userId, key, { done_on: a.day, done_how: 'garmin', held_open: 0 })
    }
    db.prepare('UPDATE bg_matches SET status = ? WHERE user_id = ? AND key = ? AND activity_id = ?').run(yes ? 'yes' : 'no', userId, key, activityId)
  })
}

/* ------------------------------------------------------------------ */
/* Counting and crossing off                                           */
/* ------------------------------------------------------------------ */

/** For each count: the day each one was earned, oldest first. Its length is the count. */
function earned(rows) {
  const out = { film: [], cinema: [], 'film-country': [], book: [], bake: [], restaurant: [], cuisine: [], date: [], veg: [], flag: [], line: [], journal: [] }
  const seen = { country: new Set(), month: new Set(), cuisine: new Set() }
  for (const r of [...rows].reverse()) {
    const d = parse(r.data, {})
    if (d.todo) continue
    const cuisine = titleKey(r.kind === 'cuisine' ? r.title : (d.cuisine ?? ''))
    if (cuisine && !seen.cuisine.has(cuisine)) {
      seen.cuisine.add(cuisine)
      out.cuisine.push(r.day)
    }
    if (r.kind === 'film') {
      out.film.push(r.day)
      if (d.place === 'cinema') out.cinema.push(r.day)
      if (d.country && !seen.country.has(d.country.toLowerCase())) {
        seen.country.add(d.country.toLowerCase())
        out['film-country'].push(r.day)
      }
    } else if (r.kind === 'veg') {
      if (!seen.month.has(d.month)) out.veg.push(r.day)
      seen.month.add(d.month)
    } else if (r.kind === 'journal') {
      if (r.note) out.journal.push(r.day) // goals alone are a plan, not an entry
    } else if (r.kind !== 'cuisine' && out[r.kind]) out[r.kind].push(r.day)
  }
  return out
}

function settle(db, userId) {
  const got = earned(entryRows(db, userId))
  for (const s of SQUARES) {
    const row = squareRow(db, userId, s.key)
    if (s.kind === 'count') {
      const days = got[s.of]
      if (days.length >= s.goal && !row?.done_on && !row?.held_open) saveSquare(db, userId, s.key, { done_on: days[s.goal - 1], done_how: 'goal' })
      else if (days.length < s.goal && (row?.done_how === 'goal' || row?.held_open)) saveSquare(db, userId, s.key, { ...(row.done_how === 'goal' ? { done_on: null, done_how: null } : {}), held_open: 0 })
    }
    if (s.kind === 'streak') {
      const run = runFor(db, userId, s.key)
      if (!run) continue
      const n = inARow(run.started_on, doneDays(db, run.id))
      if (run.status === 'active' && n >= s.goal) {
        const last = addDays(run.started_on, s.goal - 1)
        db.prepare("UPDATE bg_runs SET status = 'done', ended_on = ?, length = ? WHERE id = ?").run(last, s.goal, run.id)
        if (!row?.done_on) saveSquare(db, userId, s.key, { done_on: last, done_how: 'streak', held_open: 0 })
      } else if (run.status === 'done' && n < s.goal) {
        db.prepare("UPDATE bg_runs SET status = 'active', ended_on = NULL, length = 0 WHERE id = ?").run(run.id)
        if (row?.done_how === 'streak') saveSquare(db, userId, s.key, { done_on: null, done_how: null })
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* The whole card                                                      */
/* ------------------------------------------------------------------ */

export function statePayload(db, userId) {
  const today = userToday(db, userId)
  findMatches(db, userId)
  const rows = entryRows(db, userId)
  const got = earned(rows)
  const saved = new Map(db.prepare('SELECT * FROM bg_squares WHERE user_id = ? AND year = ?').all(userId, YEAR).map((r) => [r.key, r]))
  const squares = SQUARES.map((s) => {
    const r = saved.get(s.key)
    return {
      key: s.key, card: s.card, name: s.name, kind: s.kind, goal: s.goal ?? null, unit: s.unit ?? null, of: s.of ?? null,
      practice: Boolean(s.practice), habit: Boolean(s.habit), tasks: s.tasks ?? null,
      rule: r?.rule ?? s.rule, note: r?.note ?? '', doneOn: r?.done_on ?? null, doneHow: r?.done_how ?? null,
      count: s.kind === 'count' ? got[s.of].length : null,
      ...(s.kind === 'streak' ? streakPayload(db, userId, s, today) : {}),
      ...(s.kind === 'garmin' ? { watch: garminPayload(db, userId, s) } : {}),
    }
  })
  const set = settingsRow(db, userId)
  const watch = db.prepare("SELECT provider, status, last_success_at, last_error FROM integrations WHERE user_id = ? AND provider IN ('garmin', 'coros') ORDER BY last_success_at DESC").all(userId)
  return {
    year: YEAR, today, squares,
    lines: LINES.map((l) => ({ ...l, done: l.cells.every((i) => squares[i].doneOn) })),
    entries: rows.map(entryPayload),
    shelf: db.prepare('SELECT key, title, author FROM bg_shelf WHERE user_id = ? ORDER BY position LIMIT 15').all(userId),
    sync: {
      letterboxd: { name: set?.letterboxd ?? null, syncedAt: set?.lb_synced_at ?? null, error: set?.lb_error ?? null },
      goodreads: { id: set?.goodreads ?? null, syncedAt: set?.gr_synced_at ?? null, error: set?.gr_error ?? null },
      watch: watch.map((w) => ({ name: w.provider === 'coros' ? 'COROS' : 'Garmin', status: w.status, syncedAt: w.last_success_at, error: w.last_error })),
    },
  }
}
