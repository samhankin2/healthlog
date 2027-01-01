/**
 * Laneway: films to watch — SPEC §6 "Laneway". A list of its own: a film has
 * no address, distance or night out. What was watched, for the Bingo card,
 * still comes from Letterboxd; ticking one off here only takes it off the list.
 */
import { randomUUID } from 'node:crypto'
import { withTx } from '../../db.js'
import { HttpError } from '../http.js'
import { longText, parseJson, stars, text } from './fields.js'
import { foundIn } from './box.js'

export const filmOut = (r) => ({
  id: r.id,
  title: r.title,
  year: r.year,
  where: r.where_on,
  note: r.note,
  link: r.link,
  keen: parseJson(r.keen, []),
  watched: Boolean(r.watched_at),
  watchedAt: r.watched_at,
  rating: r.rating,
  createdBy: r.created_by,
  createdAt: r.created_at,
})

export const filmsList = (db, householdId) =>
  db.prepare('SELECT * FROM lw_films WHERE household_id = ? ORDER BY created_at DESC, rowid DESC').all(householdId).map(filmOut)

function findFilm(db, householdId, id) {
  const row = db.prepare('SELECT * FROM lw_films WHERE id = ? AND household_id = ?').get(String(id ?? ''), householdId)
  if (!row) throw new HttpError(404, 'That film is not on our list')
  return row
}

const titleKey = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').replace(/^(the|a|an) /, '').trim()

function fields(body, keenOf, { creating }) {
  const year = body.year
  if (year !== undefined && year !== null && (!Number.isInteger(year) || year < 1880 || year > 2100)) throw new HttpError(400, 'year must be a year like 2023')
  return {
    title: body.title === undefined && !creating ? undefined : text(body.title, 'title', 160, { required: true }),
    year,
    where_on: text(body.where, 'where', 60),
    note: longText(body.note, 'note', 1000),
    link: text(body.link, 'link', 500),
    keen: body.keen === undefined ? undefined : JSON.stringify(keenOf(body.keen)),
    rating: stars(body.rating),
  }
}

/** Adding one that is already waiting to be watched says you're keen on it too, and fills in its blanks. */
export function addFilm(db, householdId, user, body, keenOf) {
  const f = fields(body, keenOf, { creating: true })
  return withTx(db, () => {
    const key = titleKey(f.title)
    const old = db
      .prepare('SELECT * FROM lw_films WHERE household_id = ? AND watched_at IS NULL')
      .all(householdId)
      .find((r) => key && titleKey(r.title) === key && (!r.year || !f.year || r.year === f.year))
    const keen = f.keen ?? JSON.stringify([...new Set([...parseJson(old?.keen, []), user.id])])
    let id = old?.id
    if (old) {
      db.prepare(
        `UPDATE lw_films SET keen = ?, year = COALESCE(year, ?), where_on = COALESCE(where_on, ?), note = COALESCE(note, ?), link = COALESCE(link, ?) WHERE id = ?`,
      ).run(keen, f.year ?? null, f.where_on ?? null, f.note ?? null, f.link ?? null, id)
    } else {
      id = randomUUID()
      db.prepare('INSERT INTO lw_films (id, household_id, title, year, where_on, note, link, keen, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        id, householdId, f.title, f.year ?? null, f.where_on ?? null, f.note ?? null, f.link ?? null, keen, user.id,
      )
    }
    if (body.boxId) foundIn(db, householdId, body.boxId, f.title)
    return { film: filmOut(findFilm(db, householdId, id)), created: !old }
  })
}

export function updateFilm(db, householdId, id, body, keenOf) {
  const row = findFilm(db, householdId, id)
  const f = fields(body, keenOf, { creating: false })
  if (body.watched !== undefined) f.watched_at = body.watched ? (row.watched_at ?? new Date().toISOString()) : null
  else if (f.rating && !row.watched_at) f.watched_at = new Date().toISOString() // a rating means we've seen it
  if (body.watched === false && body.rating === undefined) f.rating = null
  const set = Object.entries(f).filter(([, v]) => v !== undefined)
  if (set.length) db.prepare(`UPDATE lw_films SET ${set.map(([col]) => `${col} = ?`).join(', ')} WHERE id = ?`).run(...set.map(([, v]) => v), row.id)
  return filmOut(findFilm(db, householdId, row.id))
}

export function removeFilm(db, householdId, id) {
  db.prepare('DELETE FROM lw_films WHERE id = ?').run(findFilm(db, householdId, id).id)
  return { removed: true }
}
