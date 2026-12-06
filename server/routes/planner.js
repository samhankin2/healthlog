/**
 * Meal planner routes — SPEC §6 "Meal planner".
 *
 * Every planner route resolves the caller's household first and scopes all
 * reads and writes to it. The mealplan frontend (its own repo) is the client.
 */
import { getDb } from '../db.js'
import { requireUser } from '../auth.js'
import { readJsonBody, sendJson, HttpError } from '../lib/http.js'
import { asObject } from '../lib/validate.js'
import { ensureHousehold, householdPayload } from '../lib/planner/household.js'
import { addAlias, addNote, createMeal, mealsPayload, setHidden, setRating, updateMeal } from '../lib/planner/meals.js'
import { matchLine, matchWords, parseWeek } from '../lib/planner/match.js'
import { addWant, chatWant, refreshHowTo, removeWant, sortWant, updateWant, wantDetail, wantPayload, wantRow, wantsPayload, wantToMeal } from '../lib/planner/wants.js'
import { clearSlot, copyWeek, linkSlot, moveSlot, requireDay, setSlot, weekDays, weekdayOf, weekPayload } from '../lib/planner/week.js'
import { addFreezer, freezerList, reviewQueue, setFreezerPortions, setReview, updateEntry } from '../lib/planner/review.js'
import { deletePhoto, photoFile, readRawBody, savePhoto } from '../lib/planner/photos.js'
import { historyPayload, parseReviewLine, snooze } from '../lib/planner/insights.js'
import { plansList, setPlanNights, startPlan } from '../lib/planner/plans.js'
import fs from 'node:fs'
import {
  addFlavours, addLunchNote, clearLunch, flavourDetail, lunchesForShopping, lunchesPayload, removeLunchNote, setLunch, setOfficeDays, suggestLunches, suggestSides, updateFlavour,
} from '../lib/planner/chicken.js'
import { addItem, clearChecked, removeItem, setShoppingRange, shoppingLists, shoppingPayload, suggestUsual, updateItem } from '../lib/planner/shopping.js'

/** The caller and their household id; use at the top of every planner route. */
export function plannerContext(req) {
  const user = requireUser(req)
  const db = getDb()
  return { user, db, householdId: ensureHousehold(db, user) }
}

const nullableInt = (value, field) => {
  if (value === undefined || value === null) return value ?? null
  if (!Number.isInteger(value)) throw new HttpError(400, `${field} must be a whole number or null`)
  return value
}

const mealPayload = (db, householdId, id) => mealsPayload(db, householdId).find((m) => m.id === id)

export function registerPlannerRoutes(router) {
  router.get('/api/planner/household', async ({ req, res }) => {
    const { user, db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, household: householdPayload(db, user, householdId) })
  })

  router.put('/api/planner/household', async ({ req, res }) => {
    const { user, db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    if (body.weekStartDay !== undefined) {
      if (!Number.isInteger(body.weekStartDay) || body.weekStartDay < 0 || body.weekStartDay > 6) {
        throw new HttpError(400, 'weekStartDay must be 0 (Monday) to 6 (Sunday)')
      }
      db.prepare('UPDATE households SET week_start_day = ? WHERE id = ?').run(body.weekStartDay, householdId)
    }
    sendJson(res, 200, { ok: true, household: householdPayload(db, user, householdId) })
  })

  /* ---------- meals ---------- */

  router.get('/api/planner/meals', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, meals: mealsPayload(db, householdId) })
  })

  router.post('/api/planner/meals', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const { id, created } = createMeal(db, householdId, body.name)
    sendJson(res, created ? 201 : 200, { ok: true, created, meal: mealPayload(db, householdId, id) })
  })

  router.put('/api/planner/meals/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    updateMeal(db, householdId, params.id, {
      tags: body.tags,
      suggestedTags: body.suggestedTags,
      effort: body.effort === undefined ? undefined : nullableInt(body.effort, 'effort'),
      tips: body.tips,
      neverSuggest: body.neverSuggest,
      regularEveryDays: body.regularEveryDays === undefined ? undefined : nullableInt(body.regularEveryDays, 'regularEveryDays'),
      coverPhotoId: body.coverPhotoId,
      archived: body.archived === undefined ? undefined : Boolean(body.archived),
    })
    // An archived meal drops out of the payload: null.
    sendJson(res, 200, { ok: true, meal: mealPayload(db, householdId, params.id) ?? null })
  })

  router.post('/api/planner/meals/:id/aliases', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, alias: addAlias(db, householdId, params.id, body.alias) })
  })

  router.put('/api/planner/ratings', async ({ req, res }) => {
    const { user, db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    if (typeof body.dishId !== 'string') throw new HttpError(400, 'dishId is required')
    if (typeof body.ratedAs !== 'string') throw new HttpError(400, 'ratedAs is required')
    if (body.want !== undefined) throw new HttpError(400, 'Want to make is a line on the want-to-make list now: POST /api/planner/wants')
    const rating = setRating(db, householdId, user, {
      dishId: body.dishId,
      optionId: typeof body.optionId === 'string' && body.optionId ? body.optionId : null,
      ratedAs: body.ratedAs,
      thumbs: nullableInt(body.thumbs, 'thumbs'),
      stars: nullableInt(body.stars, 'stars'),
    })
    sendJson(res, 200, { ok: true, rating })
  })

  router.put('/api/planner/meals/:id/hidden', async ({ req, res, params }) => {
    const { user, db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, hidden: setHidden(db, householdId, user, params.id, body.optionId, body.hidden !== false) })
  })

  router.post('/api/planner/meals/:id/notes', async ({ req, res, params }) => {
    const { user, db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 201, { ok: true, note: addNote(db, householdId, user, params.id, body.body) })
  })

  /* ---------- want to make: a scratch pad ---------- */

  router.get('/api/planner/wants', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, wants: wantsPayload(db, householdId) })
  })

  // A line typed like a note: saved at once, linked to a meal when code is sure (else pending).
  // With dishId (+ optionIds) it is for that meal: "want to make" from the rating rows.
  router.post('/api/planner/wants', async ({ req, res }) => {
    const { user, db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const given = typeof body.dishId === 'string' && body.dishId
    const line = given
      ? { dishId: body.dishId, optionIds: Array.isArray(body.optionIds) ? body.optionIds : [], confidence: 1 }
      : await matchWords(db, householdId, body.text)
    const sure = Boolean(line.dishId) && line.confidence >= 0.85
    const want = addWant(db, householdId, user, {
      text: body.text,
      level: body.level === undefined ? undefined : nullableInt(body.level, 'level'),
      dishId: sure ? line.dishId : null,
      optionIds: sure ? line.optionIds : [],
    })
    sendJson(res, 201, { ok: true, want, pending: !sure })
  })

  // { text?, level?, dishId?|null, optionIds?, done? }. New words are matched again like a new line.
  router.put('/api/planner/wants/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const before = wantRow(db, householdId, params.id)
    const patch = {
      text: body.text,
      level: body.level === undefined ? undefined : nullableInt(body.level, 'level'),
      dishId: body.dishId,
      optionIds: Array.isArray(body.optionIds) ? body.optionIds : [],
      done: body.done === undefined ? undefined : Boolean(body.done),
      kind: body.kind,
      notes: body.notes,
      howTo: body.howTo,
    }
    let pending = false
    if (body.text !== undefined && body.dishId === undefined && String(body.text).trim() !== before.body) {
      const line = await matchWords(db, householdId, body.text)
      const sure = Boolean(line.dishId) && line.confidence >= 0.85
      if (sure) Object.assign(patch, { dishId: line.dishId, optionIds: line.optionIds })
      pending = !sure
    }
    sendJson(res, 200, { ok: true, want: updateWant(db, householdId, params.id, patch), pending })
  })

  // In the background, after adding or changing words: try harder (AI, with our meals).
  router.post('/api/planner/wants/:id/match', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const row = wantRow(db, householdId, params.id)
    if (row.dish_id) return sendJson(res, 200, { ok: true, matched: true, want: wantPayload(row), candidates: [] })
    const line = await matchWords(db, householdId, row.body, { useAi: true })
    const candidates = line.candidates.slice(0, 2)
    const still = wantRow(db, householdId, params.id)
    if (line.dishId && line.confidence >= 0.7 && still.body === row.body && !still.dish_id) {
      const want = updateWant(db, householdId, params.id, { dishId: line.dishId, optionIds: line.optionIds })
      return sendJson(res, 200, { ok: true, matched: true, by: line.by, want, candidates })
    }
    sendJson(res, 200, { ok: true, matched: false, want: wantPayload(still), candidates })
  })

  // The notepad: one line with its chat, sorting it, a simple method, talking a project through.
  router.get('/api/planner/wants/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, ...wantDetail(db, householdId, params.id) })
  })

  router.post('/api/planner/wants/:id/sort', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, ...(await sortWant(db, householdId, params.id, { kind: body.kind })) })
  })

  router.post('/api/planner/wants/:id/how-to', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, ...(await refreshHowTo(db, householdId, params.id)) })
  })

  router.post('/api/planner/wants/:id/chat', async ({ req, res, params }) => {
    const { user, db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, ...(await chatWant(db, householdId, user, params.id, body.text)) })
  })

  router.post('/api/planner/wants/:id/meal', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, ...wantToMeal(db, householdId, params.id) })
  })

  router.delete('/api/planner/wants/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, deleted: removeWant(db, householdId, params.id) })
  })

  /* ---------- the week ---------- */

  router.get('/api/planner/week', async ({ req, res, query }) => {
    const { db, householdId } = plannerContext(req)
    const start = requireDay(query?.get('start'), 'start')
    const days = Number(query?.get('days') ?? 7)
    sendJson(res, 200, { ok: true, week: weekPayload(db, householdId, start, Number.isInteger(days) ? days : 7) })
  })

  router.put('/api/planner/slots/:date', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const entry = setSlot(db, householdId, params.date, {
      kind: body.kind ?? 'dish',
      dishId: body.dishId ?? null,
      optionIds: body.optionIds ?? [],
      note: body.note ?? null,
      raw: body.raw ?? null,
      freezerItemId: body.freezerItemId ?? null,
    })
    sendJson(res, 200, { ok: true, entry })
  })

  // "This week starts on Thursday": weeks run from that date until another start. `replaces` is the
  // start being moved (this week's own start, if it was one); its shopping list moves along.
  router.put('/api/planner/week-starts', async ({ req, res }) => {
    const { db, householdId, user } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const date = String(body.date ?? '')
    requireDay(date)
    const replaces = body.replaces ? String(body.replaces) : null
    if (replaces) requireDay(replaces, 'replaces')
    db.exec('BEGIN')
    try {
      if (replaces && replaces !== date) {
        db.prepare('DELETE FROM week_starts WHERE household_id = ? AND date = ?').run(householdId, replaces)
        const hasNew = db.prepare('SELECT 1 FROM shopping_lists WHERE household_id = ? AND week_start = ?').get(householdId, date)
        if (!hasNew) db.prepare('UPDATE shopping_lists SET week_start = ? WHERE household_id = ? AND week_start = ?').run(date, householdId, replaces)
      }
      db.prepare('INSERT OR IGNORE INTO week_starts (household_id, date) VALUES (?, ?)').run(householdId, date)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    sendJson(res, 200, { ok: true, household: householdPayload(db, user, householdId) })
  })

  // A night typed like a note: saved as the words at once, linked to a meal when code is sure.
  router.put('/api/planner/slots/:date/text', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const line = await matchLine(db, householdId, String(body.text ?? ''))
    if (line.kind === null) {
      clearSlot(db, householdId, params.date)
      return sendJson(res, 200, { ok: true, entry: null, pending: false })
    }
    const sure = line.kind !== 'dish' || (line.dishId && line.confidence >= 0.85)
    const entry = setSlot(db, householdId, params.date, {
      kind: line.kind,
      dishId: sure ? line.dishId : null,
      optionIds: sure ? line.optionIds : [],
      raw: line.raw,
    })
    sendJson(res, 200, { ok: true, entry, pending: !sure })
  })

  // In the background, after /text: try harder (AI, with our meals) to find the meal.
  router.post('/api/planner/slots/:date/match', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    requireDay(params.date)
    const row = db.prepare("SELECT raw, dish_id, kind FROM plan_entries WHERE household_id = ? AND slot = 'dinner' AND date = ?").get(householdId, params.date)
    if (!row || row.kind !== 'dish' || row.dish_id || !row.raw) return sendJson(res, 200, { ok: true, matched: false, entry: null, candidates: [] })
    const line = await matchLine(db, householdId, row.raw, { useAi: true })
    const candidates = line.candidates.slice(0, 2)
    // Only if the words haven't changed meanwhile.
    const still = db.prepare("SELECT raw, dish_id FROM plan_entries WHERE household_id = ? AND slot = 'dinner' AND date = ?").get(householdId, params.date)
    if (line.dishId && line.confidence >= 0.7 && still?.raw === row.raw && !still.dish_id) {
      const entry = linkSlot(db, householdId, params.date, line.dishId, line.optionIds)
      return sendJson(res, 200, { ok: true, matched: true, by: line.by, entry, candidates })
    }
    sendJson(res, 200, { ok: true, matched: false, entry: null, candidates })
  })

  // "Not this" / "Did you mean": point a typed night at a meal, or at none.
  router.put('/api/planner/slots/:date/link', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const entry = linkSlot(db, householdId, params.date, body.dishId ? String(body.dishId) : null, Array.isArray(body.optionIds) ? body.optionIds : [])
    sendJson(res, 200, { ok: true, entry })
  })

  router.delete('/api/planner/slots/:date', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    clearSlot(db, householdId, params.date)
    sendJson(res, 200, { ok: true, cleared: params.date })
  })

  router.post('/api/planner/slots/move', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, ...moveSlot(db, householdId, String(body.from ?? ''), String(body.to ?? '')) })
  })

  router.post('/api/planner/week/copy', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const from = requireDay(body.from, 'from')
    const to = requireDay(body.to, 'to')
    const copied = copyWeek(db, householdId, from, to)
    sendJson(res, 200, { ok: true, copied, week: weekPayload(db, householdId, to) })
  })

  router.post('/api/planner/parse-week', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const start = requireDay(body.start, 'start')
    const text = String(body.text ?? '')
    if (!text.trim()) throw new HttpError(400, 'Type the week first')
    if (text.length > 2000) throw new HttpError(400, 'That is too long for one week')
    const days = weekDays(start)
    const items = await parseWeek(db, householdId, text, days, days.map(weekdayOf), { useAi: body.ai !== false })
    sendJson(res, 200, { ok: true, items })
  })
  /* ---------- the review (M3) ---------- */

  router.get('/api/planner/review', async ({ req, res, query }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, entries: reviewQueue(db, householdId, requireDay(query?.get('today'), 'today')) })
  })

  router.put('/api/planner/entries/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const entry = updateEntry(db, householdId, params.id, {
      status: body.status,
      swapToDishId: body.swapToDishId,
      swapOptionIds: body.swapOptionIds,
      cookNote: body.cookNote,
      leftovers: body.leftovers,
      frozenPortions: body.frozenPortions,
      tweakRetry: body.tweakRetry,
    })
    sendJson(res, 200, { ok: true, entry })
  })

  router.put('/api/planner/entries/:id/review', async ({ req, res, params }) => {
    const { user, db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    if (typeof body.ratedAs !== 'string') throw new HttpError(400, 'ratedAs is required')
    const entry = setReview(db, householdId, user, params.id, {
      ratedAs: body.ratedAs,
      thumbs: nullableInt(body.thumbs, 'thumbs'),
      stars: nullableInt(body.stars, 'stars'),
    })
    sendJson(res, 200, { ok: true, entry })
  })

  /* ---------- freezer ---------- */

  router.get('/api/planner/freezer', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, items: freezerList(db, householdId) })
  })

  router.post('/api/planner/freezer', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const item = addFreezer(db, householdId, {
      dishId: String(body.dishId ?? ''),
      optionIds: Array.isArray(body.optionIds) ? body.optionIds.map(String) : [],
      portions: body.portions,
      frozenOn: body.frozenOn ?? null,
    })
    sendJson(res, 201, { ok: true, item })
  })

  router.put('/api/planner/freezer/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, item: setFreezerPortions(db, householdId, params.id, body.portions) })
  })

  /* ---------- photos ---------- */

  // Body: the JPEG itself (the phone resizes first). Query: dishId, entryId?
  router.post('/api/planner/photos', async ({ req, res, query }) => {
    const { user, db, householdId } = plannerContext(req)
    const type = String(req.headers['content-type'] ?? '')
    if (!/^image\/jpe?g\b/.test(type)) throw new HttpError(415, 'Send the photo as image/jpeg')
    const bytes = await readRawBody(req)
    const photo = savePhoto(db, householdId, user, { dishId: String(query?.get('dishId') ?? ''), entryId: query?.get('entryId') || null, bytes })
    sendJson(res, 201, { ok: true, photo })
  })

  // Images can't send the bearer token from an <img>, so the app fetches them as blobs.
  router.get('/api/planner/photos/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const file = photoFile(db, householdId, params.id)
    const data = fs.readFileSync(file)
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(data.length), 'cache-control': 'private, max-age=31536000, immutable' })
    res.end(data)
  })

  router.delete('/api/planner/photos/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    deletePhoto(db, householdId, params.id)
    sendJson(res, 200, { ok: true, deleted: params.id })
  })

  /* ---------- one-line review, suggestions ---------- */

  router.post('/api/planner/parse-review', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const today = requireDay(body.today, 'today')
    const text = String(body.text ?? '').trim()
    if (!text) throw new HttpError(400, 'Say how the week went first')
    if (text.length > 1000) throw new HttpError(400, 'That is too long for one line')
    const queue = reviewQueue(db, householdId, today)
    if (queue.length === 0) throw new HttpError(409, 'Nothing to review')
    sendJson(res, 200, { ok: true, ...(await parseReviewLine(db, householdId, queue, text)) })
  })

  router.get('/api/planner/history', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, ...historyPayload(db, householdId) })
  })

  router.put('/api/planner/meals/:id/snooze', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const until = snooze(db, householdId, params.id, { today: String(body.today ?? ''), days: body.days ?? 21 })
    sendJson(res, 200, { ok: true, until })
  })

  /* ---------- shopping (M5) ---------- */

  router.get('/api/planner/shopping', async ({ req, res, query }) => {
    const { user, db, householdId } = plannerContext(req)
    const payload = shoppingPayload(db, householdId, requireDay(query?.get('week'), 'week'))
    sendJson(res, 200, { ok: true, ...payload, lunches: lunchesForShopping(db, householdId, user, payload.week, payload.to) })
  })

  /* ---------- meal plans: start one any night ---------- */
  router.get('/api/planner/plans', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, plans: plansList(db, householdId) })
  })

  router.post('/api/planner/plans', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const plan = startPlan(db, householdId, { start: String(body.start ?? ''), nights: body.nights ?? 7 })
    sendJson(res, 200, { ok: true, plan, plans: plansList(db, householdId) })
  })

  router.put('/api/planner/plans/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const plan = setPlanNights(db, householdId, params.id, body.nights)
    sendJson(res, 200, { ok: true, plan, plans: plansList(db, householdId) })
  })

  router.get('/api/planner/shopping/lists', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, lists: shoppingLists(db, householdId) })
  })

  router.put('/api/planner/shopping/range', async ({ req, res }) => {
    const { db, householdId, user } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, ...setShoppingRange(db, householdId, user, String(body.week ?? ''), String(body.to ?? '')) })
  })

  router.post('/api/planner/shopping/items', async ({ req, res }) => {
    const { user, db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const item = await addItem(db, householdId, user, {
      week: String(body.week ?? ''),
      name: body.name,
      qty: body.qty ?? null,
      dishId: typeof body.dishId === 'string' && body.dishId ? body.dishId : null,
      section: body.section ?? null,
    })
    sendJson(res, 201, { ok: true, item })
  })

  // A meal we've never shopped for: its ingredients from AI, saved as its usual (or what's saved already).
  router.post('/api/planner/shopping/usual/:dishId', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, usual: await suggestUsual(db, householdId, params.dishId, body.optionIds ?? []) })
  })

  router.put('/api/planner/shopping/items/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, item: updateItem(db, householdId, params.id, { checked: body.checked, qty: body.qty, section: body.section }) })
  })

  router.delete('/api/planner/shopping/items/:id', async ({ req, res, params, query }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, item: removeItem(db, householdId, params.id, query?.get('dishId') || null) })
  })

  router.delete('/api/planner/shopping/checked', async ({ req, res, query }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, cleared: clearChecked(db, householdId, requireDay(query?.get('week'), 'week')) })
  })

  /* ---------- the chicken portal: lunches, flavours, sides, experiments ---------- */
  const todayOf = (value) => (value ? requireDay(value, 'today') : null)

  router.get('/api/planner/chicken', async ({ req, res, query }) => {
    const { user, db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, ...lunchesPayload(db, householdId, user, String(query?.get('from') ?? ''), String(query?.get('to') ?? ''), todayOf(query?.get('today'))) })
  })

  router.put('/api/planner/chicken/office-days', async ({ req, res }) => {
    const { user, db } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, officeDays: setOfficeDays(db, user.id, body.days) })
  })

  router.post('/api/planner/chicken/flavours', async ({ req, res }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 201, { ok: true, ids: addFlavours(db, householdId, body.text, body.status ?? 'have') })
  })

  router.get('/api/planner/chicken/flavours/:id', async ({ req, res, params, query }) => {
    const { db, householdId } = plannerContext(req)
    sendJson(res, 200, { ok: true, flavour: flavourDetail(db, householdId, params.id, todayOf(query?.get('today'))) })
  })

  router.put('/api/planner/chicken/flavours/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    const patch = { name: body.name, status: body.status, stars: body.stars, sides: body.sides, archived: body.archived }
    sendJson(res, 200, { ok: true, flavour: updateFlavour(db, householdId, params.id, patch, todayOf(body.today)) })
  })

  router.post('/api/planner/chicken/flavours/:id/sides', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, ...(await suggestSides(db, householdId, params.id, { more: Boolean(body.more), today: todayOf(body.today) })) })
  })

  router.post('/api/planner/chicken/flavours/:id/notes', async ({ req, res, params }) => {
    const { user, db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    addLunchNote(db, householdId, user, params.id, body.body)
    sendJson(res, 201, { ok: true, flavour: flavourDetail(db, householdId, params.id, todayOf(body.today)) })
  })

  router.delete('/api/planner/chicken/notes/:id', async ({ req, res, params }) => {
    const { db, householdId } = plannerContext(req)
    removeLunchNote(db, householdId, params.id)
    sendJson(res, 200, { ok: true })
  })

  router.put('/api/planner/chicken/lunches/:date', async ({ req, res, params }) => {
    const { user, db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, lunch: setLunch(db, householdId, user, params.date, body) })
  })

  router.delete('/api/planner/chicken/lunches/:date', async ({ req, res, params }) => {
    const { user, db } = plannerContext(req)
    clearLunch(db, user, params.date)
    sendJson(res, 200, { ok: true })
  })

  router.post('/api/planner/chicken/suggest', async ({ req, res }) => {
    const { user, db, householdId } = plannerContext(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, ...(await suggestLunches(db, householdId, user, String(body.from ?? ''), String(body.to ?? ''), todayOf(body.today))) })
  })
}
