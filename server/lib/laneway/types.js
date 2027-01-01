/**
 * Laneway: what kind of thing a place is, and its tags — SPEC §6 "Laneway".
 *
 * Four types are built in; the rest are the household's own (`lw_types`).
 * A place keeps the type's key, so renaming a type renames it everywhere.
 */
import { HttpError } from '../http.js'
import { text } from './fields.js'

export const BUILT_IN = [
  { key: 'food', name: 'Food' },
  { key: 'bar', name: 'Bar' },
  { key: 'activity', name: 'Activity' },
  { key: 'event', name: 'Event' },
]
const PLURALS = { bars: 'bar', activities: 'activity', events: 'event' }
const MAX_TYPES = 20
const MAX_TAGS = 8

const same = (a, b) => a.toLowerCase() === b.toLowerCase()

/** The household's own types, oldest first. */
export const ownTypes = (db, householdId) =>
  db.prepare('SELECT key, name FROM lw_types WHERE household_id = ? ORDER BY created_at, rowid').all(householdId).map((r) => ({ key: r.key, name: r.name }))

/** A type's key from its key or its name ("Bars", "shops"); null when there is no such type. */
export function findCat(types, v) {
  const s = String(v ?? '').trim()
  const hit = [...BUILT_IN, ...types].find((t) => same(t.key, s) || same(t.name, s))
  return hit?.key ?? PLURALS[s.toLowerCase()] ?? null
}

export function catOf(db, householdId, v, fallback = 'food') {
  if (v === undefined || v === null) return fallback
  const types = ownTypes(db, householdId)
  const key = typeof v === 'string' ? findCat(types, v) : null
  if (!key) throw new HttpError(400, `cat must be one of ${[...BUILT_IN.map((t) => t.key), ...types.map((t) => t.name)].join(', ')}`)
  return key
}

function typeName(db, householdId, v, notKey = null) {
  const name = text(v, 'name', 30, { required: true }).replace(/^./, (c) => c.toUpperCase())
  const taken = findCat(ownTypes(db, householdId).filter((t) => t.key !== notKey), name)
  if (taken) throw new HttpError(409, `There is already a type called ${name}`)
  return name
}

export function addType(db, householdId, user, body) {
  const name = typeName(db, householdId, body.name)
  const types = ownTypes(db, householdId)
  if (types.length >= MAX_TYPES) throw new HttpError(409, `That's the limit: ${MAX_TYPES} types of your own`)
  // "my-" keeps a type called "Deal" apart from the app's own words.
  const slug = `my-${name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'type'}`
  let key = slug
  for (let n = 2; types.some((t) => t.key === key); n++) key = `${slug}-${n}`
  db.prepare('INSERT INTO lw_types (household_id, key, name, created_by) VALUES (?, ?, ?, ?)').run(householdId, key, name, user.id)
  return { type: { key, name }, types: ownTypes(db, householdId) }
}

const findType = (db, householdId, key) => {
  const row = db.prepare('SELECT key, name FROM lw_types WHERE household_id = ? AND key = ?').get(householdId, String(key ?? ''))
  if (!row) throw new HttpError(404, 'No such type of your own')
  return row
}

export function renameType(db, householdId, key, body) {
  findType(db, householdId, key)
  db.prepare('UPDATE lw_types SET name = ? WHERE household_id = ? AND key = ?').run(typeName(db, householdId, body.name, key), householdId, key)
  return { types: ownTypes(db, householdId) }
}

/** Only an empty type can go: nothing on the list is left without one. */
export function removeType(db, householdId, key) {
  const { name } = findType(db, householdId, key)
  const used =
    db.prepare('SELECT COUNT(*) AS n FROM lw_places WHERE household_id = ? AND cat = ? AND archived_at IS NULL').get(householdId, key).n +
    db.prepare("SELECT COUNT(*) AS n FROM lw_ideas WHERE household_id = ? AND cat = ? AND status = 'new'").get(householdId, key).n
  if (used) throw new HttpError(409, `${used} ${used === 1 ? 'thing is' : 'things are'} still in ${name}. Change their type first.`)
  db.prepare('DELETE FROM lw_types WHERE household_id = ? AND key = ?').run(householdId, key)
  return { types: ownTypes(db, householdId) }
}

/* ---------- tags ---------- */

export const tagsInUse = (db, householdId) =>
  db
    .prepare('SELECT DISTINCT j.value AS tag FROM lw_places p, json_each(p.tags) j WHERE p.household_id = ? AND p.archived_at IS NULL ORDER BY j.value COLLATE NOCASE')
    .all(householdId)
    .map((r) => r.tag)

/** Tags as a JSON column: a tag we already use keeps its spelling, so "hiking" and "Hiking" are one. */
export function cleanTags(db, householdId, v) {
  if (v === undefined) return undefined
  const list = v ?? []
  if (!Array.isArray(list)) throw new HttpError(400, 'tags must be a list of words')
  const known = tagsInUse(db, householdId)
  const out = []
  for (const raw of list) {
    const tag = text(raw, 'tag', 30)?.replace(/^#/, '')
    if (!tag || out.some((t) => same(t, tag))) continue
    out.push(known.find((t) => same(t, tag)) ?? tag.replace(/^./, (c) => c.toUpperCase()))
  }
  if (out.length > MAX_TAGS) throw new HttpError(400, `At most ${MAX_TAGS} tags`)
  return out
}
