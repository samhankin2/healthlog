/**
 * The chicken portal — SPEC §6 "Meal planner", "Chicken and lunches".
 *
 * Lunch every day, one person's. Leftovers is just a label (a note says
 * which, if we like). Office days are kept but no longer drive the planner.
 * Most are
 * chicken and rice in one of our flavours ("Harissa", "Bulgogi") plus a side:
 * a salad or any veg dish that suits it (chicken tikka goes with a
 * cauliflower curry). A flavour's sides come from AI the first time and are
 * saved; we add and remove our own. Each flavour keeps an experiment log
 * (notes), a rating and whether we make it already or want to try it.
 */
import { randomUUID } from 'node:crypto'
import { askJson } from '../../ai.js'
import { withTx } from '../../db.js'
import { HttpError } from '../http.js'
import { normaliseName } from './meals.js'
import { addDays, requireDay, weekdayOf } from './week.js'

export const LUNCH_KINDS = ['chicken', 'leftovers', 'other']
export const FLAVOUR_STATUSES = ['have', 'try']
const MAX_SIDES = 20

const keyOf = (name) => normaliseName(name).replace(/[^a-z0-9 ]+/g, '').replace(/\s+/g, ' ').trim()
const cleanText = (value, max) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max)
const capital = (t) => t.replace(/^./, (c) => c.toUpperCase())
const parse = (text, fallback) => {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/* ------------------------------------------------------------------ */
/* Office days (per person)                                            */
/* ------------------------------------------------------------------ */

export function officeDays(db, userId) {
  const row = db.prepare('SELECT office_days FROM lunch_settings WHERE user_id = ?').get(userId)
  return row ? parse(row.office_days, []) : []
}

export function setOfficeDays(db, userId, days) {
  if (!Array.isArray(days) || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new HttpError(400, 'days must be weekday numbers 0 (Monday) to 6')
  const clean = [...new Set(days)].sort()
  db.prepare(
    `INSERT INTO lunch_settings (user_id, office_days) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET office_days = excluded.office_days, updated_at = datetime('now')`,
  ).run(userId, JSON.stringify(clean))
  return clean
}

/* ------------------------------------------------------------------ */
/* Flavours                                                            */
/* ------------------------------------------------------------------ */

function flavourRow(db, householdId, id) {
  const row = db.prepare('SELECT * FROM lunch_flavours WHERE id = ? AND household_id = ?').get(id, householdId)
  if (!row) throw new HttpError(404, 'Flavour not found')
  return row
}

function flavourPayload(db, row, today = null) {
  const had = db
    .prepare("SELECT date, side FROM lunch_entries WHERE flavour_id = ? AND kind = 'chicken' ORDER BY date DESC")
    .all(row.id)
  const past = today ? had.filter((h) => h.date <= today) : had
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    stars: row.stars ?? null,
    sides: parse(row.sides, []),
    archived: Boolean(row.archived_at),
    made: past.length,
    lastDate: past[0]?.date ?? null,
    nextDate: today ? (had.filter((h) => h.date > today).at(-1)?.date ?? null) : null,
  }
}

export function flavoursPayload(db, householdId, today = null) {
  return db
    .prepare('SELECT * FROM lunch_flavours WHERE household_id = ? AND archived_at IS NULL ORDER BY name COLLATE NOCASE')
    .all(householdId)
    .map((r) => flavourPayload(db, r, today))
}

/** One flavour with its experiment log and every lunch it was. */
export function flavourDetail(db, householdId, id, today = null) {
  const row = flavourRow(db, householdId, id)
  const notes = db
    .prepare('SELECT id, body, created_by, created_at FROM lunch_notes WHERE flavour_id = ? ORDER BY created_at DESC, id')
    .all(id)
    .map((n) => ({ id: n.id, body: n.body, createdBy: n.created_by, createdAt: n.created_at }))
  const lunches = db
    .prepare("SELECT date, side, user_id FROM lunch_entries WHERE flavour_id = ? AND kind = 'chicken' ORDER BY date DESC LIMIT 60")
    .all(id)
    .map((l) => ({ date: l.date, side: l.side ?? null, userId: l.user_id }))
  return { ...flavourPayload(db, row, today), notes, lunches }
}

/**
 * Add flavours: one per line (or comma), as typed. One we already have
 * (same words) is left as it is; one we'd archived comes back.
 */
export function addFlavours(db, householdId, text, status = 'have') {
  if (!FLAVOUR_STATUSES.includes(status)) throw new HttpError(400, `status must be one of ${FLAVOUR_STATUSES.join(', ')}`)
  const names = String(text ?? '')
    .split(/[\n,;]+/)
    .map((t) => cleanText(t.replace(/^[-*•\d.)\s]+/, ''), 60))
    .filter(Boolean)
  if (!names.length) throw new HttpError(400, 'Type a flavour')
  if (names.length > 60) throw new HttpError(400, 'At most 60 flavours at once')
  const added = []
  withTx(db, () => {
    for (const name of names) {
      const key = keyOf(name)
      if (!key) continue
      const existing = db.prepare('SELECT * FROM lunch_flavours WHERE household_id = ? AND name_key = ?').get(householdId, key)
      if (existing) {
        if (existing.archived_at) db.prepare('UPDATE lunch_flavours SET archived_at = NULL WHERE id = ?').run(existing.id)
        added.push(existing.id)
        continue
      }
      const id = randomUUID()
      db.prepare('INSERT INTO lunch_flavours (id, household_id, name, name_key, status) VALUES (?, ?, ?, ?, ?)').run(id, householdId, capital(name), key, status)
      added.push(id)
    }
  })
  return added
}

function cleanSides(list) {
  if (!Array.isArray(list)) throw new HttpError(400, 'sides must be a list')
  const seen = new Set()
  const out = []
  for (const s of list) {
    const name = capital(cleanText(typeof s === 'string' ? s : s?.name, 60))
    const key = keyOf(name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push({ name, ai: typeof s === 'object' && s ? Boolean(s.ai) : false })
    if (out.length >= MAX_SIDES) break
  }
  return out
}

/** Rename, have / try, stars, the sides (in order; ours replace AI's), archive. */
export function updateFlavour(db, householdId, id, patch, today = null) {
  const row = flavourRow(db, householdId, id)
  const sets = []
  const values = []
  if (patch.name !== undefined) {
    const name = capital(cleanText(patch.name, 60))
    const key = keyOf(name)
    if (!key) throw new HttpError(400, 'Type a name')
    const clash = db.prepare('SELECT id FROM lunch_flavours WHERE household_id = ? AND name_key = ? AND id != ?').get(householdId, key, id)
    if (clash) throw new HttpError(409, 'There is already a flavour called that')
    sets.push('name = ?', 'name_key = ?')
    values.push(name, key)
  }
  if (patch.status !== undefined) {
    if (!FLAVOUR_STATUSES.includes(patch.status)) throw new HttpError(400, `status must be one of ${FLAVOUR_STATUSES.join(', ')}`)
    sets.push('status = ?')
    values.push(patch.status)
  }
  if (patch.stars !== undefined) {
    if (patch.stars !== null && (!Number.isInteger(patch.stars) || patch.stars < 1 || patch.stars > 5)) throw new HttpError(400, 'stars must be 1 to 5 or null')
    sets.push('stars = ?')
    values.push(patch.stars)
  }
  if (patch.sides !== undefined) {
    sets.push('sides = ?')
    values.push(JSON.stringify(cleanSides(patch.sides)))
  }
  if (patch.archived !== undefined) {
    sets.push('archived_at = ?')
    values.push(patch.archived ? new Date().toISOString() : null)
  }
  if (sets.length) db.prepare(`UPDATE lunch_flavours SET ${sets.join(', ')} WHERE id = ?`).run(...values, row.id)
  return flavourDetail(db, householdId, id, today)
}

export function addLunchNote(db, householdId, user, flavourId, body) {
  flavourRow(db, householdId, flavourId)
  const text = String(body ?? '').trim().slice(0, 1000)
  if (!text) throw new HttpError(400, 'Type a note')
  const id = randomUUID()
  db.prepare('INSERT INTO lunch_notes (id, household_id, flavour_id, body, created_by) VALUES (?, ?, ?, ?, ?)').run(id, householdId, flavourId, text, user.id)
  return id
}

export function removeLunchNote(db, householdId, noteId) {
  const done = db.prepare('DELETE FROM lunch_notes WHERE id = ? AND household_id = ?').run(noteId, householdId)
  if (!Number(done.changes)) throw new HttpError(404, 'Note not found')
}

/* ------------------------------------------------------------------ */
/* Sides from AI: the first time, then saved                           */
/* ------------------------------------------------------------------ */

const SIDES_SYSTEM = [
  'You suggest sides for a packed office lunch in Melbourne, Australia: chicken in a given flavour with rice.',
  'Suggest sides that suit the flavour. A side is a salad or any vegetable dish, warm or cold, that keeps in a lunch box:',
  'it need not be a salad (with chicken tikka, a cauliflower curry; with bulgogi, quick pickled cucumber or kimchi slaw).',
  'Mix fresh and cooked. Short names (2 to 5 words), Australian names, no recipes, no brand names, nothing that is mostly bread or rice.',
  'JSON: {"sides":["Smashed cucumber salad","Charred corn and lime"]}',
].join('\n')

function mockSides(user) {
  const t = String(user).toLowerCase()
  if (/tikka|curry|indian/.test(t)) return { sides: ['Cauliflower curry', 'Cucumber raita salad', 'Spiced chickpea salad'] }
  return { sides: ['Crunchy slaw', 'Roast pumpkin and spinach', 'Cucumber and herb salad'] }
}

/**
 * Sides for a flavour. None yet (or `more`): ask AI for ideas we don't have
 * and save them, marked as AI's. AI unavailable: nothing changes.
 */
export async function suggestSides(db, householdId, id, { more = false, today = null } = {}) {
  const row = flavourRow(db, householdId, id)
  const have = parse(row.sides, [])
  if (have.length && !more) return { flavour: flavourDetail(db, householdId, id, today), added: 0 }
  const lines = [`Flavour: ${row.name} chicken, with rice`, 'Suggest 6 sides.']
  if (have.length) lines.push(`We already have (suggest different ones): ${have.map((s) => s.name).join(', ')}`)
  const notes = db.prepare('SELECT body FROM lunch_notes WHERE flavour_id = ? ORDER BY created_at DESC LIMIT 5').all(id).map((n) => n.body)
  if (notes.length) lines.push(`Our notes on it: ${notes.join(' | ').slice(0, 500)}`)
  const res = await askJson({ system: SIDES_SYSTEM, user: lines.join('\n'), mock: mockSides, timeoutMs: 25000 })
  if (!res.ok || !Array.isArray(res.data?.sides)) return { flavour: flavourDetail(db, householdId, id, today), added: 0, error: 'No suggestions right now. Try again, or add your own.' }
  const before = parse(flavourRow(db, householdId, id).sides, []) // re-read: someone may have edited meanwhile
  const merged = cleanSides([...before, ...res.data.sides.map((name) => ({ name, ai: true }))])
  db.prepare('UPDATE lunch_flavours SET sides = ? WHERE id = ?').run(JSON.stringify(merged), id)
  return { flavour: flavourDetail(db, householdId, id, today), added: merged.length - before.length }
}

/* ------------------------------------------------------------------ */
/* Lunches                                                             */
/* ------------------------------------------------------------------ */

function lunchPayload(row) {
  return { date: row.date, kind: row.kind, flavourId: row.flavour_id ?? null, side: row.side ?? null, note: row.note ?? null }
}

function requireRange(from, to) {
  requireDay(from, 'from')
  requireDay(to, 'to')
  if (to < from || to > addDays(from, 41)) throw new HttpError(400, 'Lunches are planned 1 to 42 days at a time')
}

/** Everything the portal needs for some days: office days, flavours and this person's lunches. */
export function lunchesPayload(db, householdId, user, from, to, today = null) {
  requireRange(from, to)
  const lunches = db
    .prepare('SELECT * FROM lunch_entries WHERE user_id = ? AND date BETWEEN ? AND ? ORDER BY date')
    .all(user.id, from, to)
    .map(lunchPayload)
  return { from, to, officeDays: officeDays(db, user.id), flavours: flavoursPayload(db, householdId, today), lunches }
}

export function setLunch(db, householdId, user, date, body) {
  requireDay(date)
  const kind = body.kind ?? 'chicken'
  if (!LUNCH_KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${LUNCH_KINDS.join(', ')}`)
  let flavourId = null
  let side = null
  let note = body.note === undefined || body.note === null ? null : cleanText(body.note, 200) || null
  if (kind === 'chicken') {
    if (body.flavourId) flavourId = flavourRow(db, householdId, body.flavourId).id
    side = body.side === undefined || body.side === null ? null : capital(cleanText(body.side, 60)) || null
  } else if (kind === 'other' && !note) throw new HttpError(400, 'Say what the lunch is')
  db.prepare(
    `INSERT INTO lunch_entries (id, household_id, user_id, date, kind, flavour_id, side, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, date) DO UPDATE SET kind = excluded.kind, flavour_id = excluded.flavour_id, side = excluded.side,
       note = excluded.note, updated_at = datetime('now')`,
  ).run(randomUUID(), householdId, user.id, date, kind, flavourId, side, note)
  // A side we typed for a flavour joins its sides, so it's offered next time.
  if (flavourId && side) {
    const row = flavourRow(db, householdId, flavourId)
    const sides = parse(row.sides, [])
    if (!sides.some((s) => keyOf(s.name) === keyOf(side))) {
      db.prepare('UPDATE lunch_flavours SET sides = ? WHERE id = ?').run(JSON.stringify(cleanSides([...sides, { name: side, ai: false }])), flavourId)
    }
  }
  return lunchPayload(db.prepare('SELECT * FROM lunch_entries WHERE user_id = ? AND date = ?').get(user.id, date))
}

export function clearLunch(db, user, date) {
  requireDay(date)
  db.prepare('DELETE FROM lunch_entries WHERE user_id = ? AND date = ?').run(user.id, date)
}

/**
 * Fill the empty office days between `from` and `to` with chicken: the
 * flavour we've gone longest without (never had first; poorly rated last;
 * at most one want-to-try a week), not the same as the lunch before, and the
 * side for that flavour we've had least lately. Sides come from AI for a
 * flavour that has none yet. Saved straight away; every lunch can be changed.
 */
export async function suggestLunches(db, householdId, user, from, to, today = null) {
  requireRange(from, to)
  const days = officeDays(db, user.id)
  const taken = new Set(db.prepare('SELECT date FROM lunch_entries WHERE user_id = ? AND date BETWEEN ? AND ?').all(user.id, from, to).map((r) => r.date))
  const empty = []
  for (let d = from; d <= to; d = addDays(d, 1)) if (days.includes(weekdayOf(d)) && !taken.has(d)) empty.push(d)
  const flavours = db.prepare('SELECT * FROM lunch_flavours WHERE household_id = ? AND archived_at IS NULL').all(householdId)
  if (!empty.length || !flavours.length) return { filled: 0, ...lunchesPayload(db, householdId, user, from, to, today) }

  const lastUsed = new Map()
  for (const r of db.prepare("SELECT flavour_id, MAX(date) AS last FROM lunch_entries WHERE user_id = ? AND kind = 'chicken' AND flavour_id IS NOT NULL GROUP BY flavour_id").all(user.id)) {
    lastUsed.set(r.flavour_id, r.last)
  }
  // A steady order for ties, different each run of days.
  const tie = (id) => [...`${from}${id}`].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)
  const rank = (f) => [f.stars !== null && f.stars <= 2 ? 1 : 0, lastUsed.get(f.id) ?? '', tie(f.id)]
  const cmp = (a, b) => {
    const x = rank(a)
    const y = rank(b)
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
    return 0
  }

  const picks = []
  let previous = db.prepare("SELECT flavour_id FROM lunch_entries WHERE user_id = ? AND date < ? AND kind = 'chicken' ORDER BY date DESC LIMIT 1").get(user.id, empty[0])?.flavour_id ?? null
  const tryWeeks = new Set()
  for (const date of empty) {
    const week = addDays(date, -weekdayOf(date))
    const order = [...flavours].sort(cmp)
    const pick =
      order.find((f) => f.id !== previous && !(f.status === 'try' && tryWeeks.has(week))) ?? order.find((f) => f.id !== previous) ?? order[0]
    if (pick.status === 'try') tryWeeks.add(week)
    lastUsed.set(pick.id, date)
    previous = pick.id
    picks.push({ date, flavour: pick })
  }

  // Sides: AI for any picked flavour that has none yet (slow: before writing).
  for (const id of new Set(picks.map((p) => p.flavour.id))) {
    if (!parse(flavourRow(db, householdId, id).sides, []).length) await suggestSides(db, householdId, id)
  }
  withTx(db, () => {
    for (const { date, flavour } of picks) {
      if (db.prepare('SELECT 1 FROM lunch_entries WHERE user_id = ? AND date = ?').get(user.id, date)) continue // filled meanwhile
      const sides = parse(flavourRow(db, householdId, flavour.id).sides, [])
      const recent = db
        .prepare("SELECT side, MAX(date) AS last FROM lunch_entries WHERE flavour_id = ? AND user_id = ? AND side IS NOT NULL GROUP BY side")
        .all(flavour.id, user.id)
      const lastSide = new Map(recent.map((r) => [keyOf(r.side), r.last]))
      const side = [...sides].sort((a, b) => (lastSide.get(keyOf(a.name)) ?? '').localeCompare(lastSide.get(keyOf(b.name)) ?? ''))[0]?.name ?? null
      db.prepare("INSERT INTO lunch_entries (id, household_id, user_id, date, kind, flavour_id, side) VALUES (?, ?, ?, ?, 'chicken', ?, ?)").run(
        randomUUID(), householdId, user.id, date, flavour.id, side,
      )
    }
  })
  return { filled: picks.length, ...lunchesPayload(db, householdId, user, from, to, today) }
}

/** This person's lunches between two days, as words, for the shopping list builder. */
export function lunchesForShopping(db, householdId, user, from, to) {
  return db
    .prepare(
      `SELECT l.date, l.kind, l.side, l.note, f.name AS flavour FROM lunch_entries l
         LEFT JOIN lunch_flavours f ON f.id = l.flavour_id
        WHERE l.user_id = ? AND l.household_id = ? AND l.date BETWEEN ? AND ? ORDER BY l.date`,
    )
    .all(user.id, householdId, from, to)
    .map((l) => ({ date: l.date, kind: l.kind, flavour: l.flavour ?? null, side: l.side ?? null, note: l.note ?? null }))
}
