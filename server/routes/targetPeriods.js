/** Target period routes — SPEC §6 "Target periods". */
import { randomUUID } from 'node:crypto'
import { getDb } from '../db.js'
import { requireUser } from '../auth.js'
import { readJsonBody, sendJson, HttpError } from '../lib/http.js'
import { alias, asObject, optionalNumber, optionalString, requireNumber } from '../lib/validate.js'
import { isISODate } from '../lib/metrics.js'
import { findOverlap, loadTargetPeriods, targetPeriodPayload } from '../lib/targets.js'

const KCAL = { min: 0, max: 20000, integer: true }
const GRAMS = { min: 0, max: 2000, integer: true, nullable: true }

function readDate(value, field) {
  if (typeof value !== 'string' || !isISODate(value.trim())) {
    throw new HttpError(400, `${field} must be a calendar date (YYYY-MM-DD)`)
  }
  return value.trim()
}

function readEnd(value) {
  return value === null || value === '' ? null : readDate(value, 'endDate')
}

function findPeriod(db, userId, id) {
  return db.prepare('SELECT * FROM target_periods WHERE id = ? AND user_id = ?').get(id, userId) ?? null
}

function assertNoOverlap(db, userId, start, end, exceptId = null) {
  if (end && end < start) throw new HttpError(400, 'endDate cannot be before startDate')
  const clash = findOverlap(loadTargetPeriods(db, userId), start, end, exceptId)
  if (clash) {
    const until = clash.endDate ? `to ${clash.endDate}` : 'with no end date'
    throw new HttpError(409, `That overlaps your ${clash.kcalTarget} kcal target from ${clash.startDate} ${until}. Change or delete that one first.`)
  }
}

export function registerTargetPeriodRoutes(router) {
  router.get('/api/target-periods', async ({ req, res }) => {
    const user = requireUser(req)
    sendJson(res, 200, { ok: true, periods: loadTargetPeriods(getDb(), user.id) })
  })

  router.post('/api/target-periods', async ({ req, res }) => {
    const user = requireUser(req)
    const body = asObject(await readJsonBody(req))
    const startDate = readDate(alias(body, 'startDate', 'start_date'), 'startDate')
    const rawEnd = alias(body, 'endDate', 'end_date')
    const endDate = rawEnd === undefined ? null : readEnd(rawEnd)
    const kcal = requireNumber(alias(body, 'kcalTarget', 'kcal_target'), 'kcalTarget', KCAL)
    const protein = optionalNumber(alias(body, 'proteinG', 'protein_g'), 'proteinG', GRAMS) ?? null
    const carb = optionalNumber(alias(body, 'carbG', 'carb_g'), 'carbG', GRAMS) ?? null
    const fat = optionalNumber(alias(body, 'fatG', 'fat_g'), 'fatG', GRAMS) ?? null
    const note = optionalString(alias(body, 'note'), 'note', { max: 200 }) || null

    const db = getDb()
    assertNoOverlap(db, user.id, startDate, endDate)
    const id = randomUUID()
    db.prepare(
      `INSERT INTO target_periods (id, user_id, start_date, end_date, kcal_target, protein_g, carb_g, fat_g, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, user.id, startDate, endDate, kcal, protein, carb, fat, note)
    sendJson(res, 201, { ok: true, period: targetPeriodPayload(findPeriod(db, user.id, id)) })
  })

  router.put('/api/target-periods/:id', async ({ req, res, params }) => {
    const user = requireUser(req)
    const db = getDb()
    const existing = findPeriod(db, user.id, params.id)
    if (!existing) throw new HttpError(404, 'Target period not found')
    const body = asObject(await readJsonBody(req))

    const sets = []
    const values = []
    const set = (column, value) => {
      sets.push(`${column} = ?`)
      values.push(value)
    }

    let startDate = existing.start_date
    let endDate = existing.end_date ?? null
    const rawStart = alias(body, 'startDate', 'start_date')
    if (rawStart !== undefined) set('start_date', (startDate = readDate(rawStart, 'startDate')))
    const rawEnd = alias(body, 'endDate', 'end_date')
    if (rawEnd !== undefined) set('end_date', (endDate = readEnd(rawEnd)))

    const kcal = optionalNumber(alias(body, 'kcalTarget', 'kcal_target'), 'kcalTarget', KCAL)
    if (kcal !== undefined) set('kcal_target', kcal)
    for (const [key, snake, column] of [['proteinG', 'protein_g', 'protein_g'], ['carbG', 'carb_g', 'carb_g'], ['fatG', 'fat_g', 'fat_g']]) {
      const v = optionalNumber(alias(body, key, snake), key, GRAMS)
      if (v !== undefined) set(column, v)
    }
    const note = alias(body, 'note')
    if (note !== undefined) set('note', optionalString(note, 'note', { max: 200 }) || null)

    if (sets.length === 0) throw new HttpError(400, 'Nothing to update')
    assertNoOverlap(db, user.id, startDate, endDate, existing.id)
    db.prepare(`UPDATE target_periods SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).run(...values, existing.id, user.id)
    sendJson(res, 200, { ok: true, period: targetPeriodPayload(findPeriod(db, user.id, existing.id)) })
  })

  router.delete('/api/target-periods/:id', async ({ req, res, params }) => {
    const user = requireUser(req)
    const db = getDb()
    const existing = findPeriod(db, user.id, params.id)
    if (!existing) throw new HttpError(404, 'Target period not found')
    db.prepare('DELETE FROM target_periods WHERE id = ? AND user_id = ?').run(existing.id, user.id)
    sendJson(res, 200, { ok: true, deleted: existing.id })
  })
}
