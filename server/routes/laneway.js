/**
 * Laneway routes — SPEC §6 "Laneway".
 *
 * Sam and Chloe's Melbourne list: places to try, house sits, our own calendar
 * and ideas waiting for a yes. Scoped to the meal planner's household, so the
 * two linked partners share it and a dinner out reaches the meal plan. The
 * client is the separate laneway frontend (its own repo and Pages site).
 */
import { requireUser } from '../auth.js'
import { getDb } from '../db.js'
import { readJsonBody, sendJson, HttpError } from '../lib/http.js'
import { asObject } from '../lib/validate.js'
import { today } from '../lib/metrics.js'
import { ensureHousehold } from '../lib/planner/household.js'
import { Limiter } from '../lib/ratelimit.js'
import { unfurl } from '../lib/laneway/geo.js'
import {
  acceptIdea, addAccount, addIdea, archivePlace, createPlace, createPlan, deletePlan, deleteSit, ignoreIdea, removeAccount,
  resyncMeals, saveSit, setSettings, statePayload, swipe, updatePlace, updatePlan,
} from '../lib/laneway/store.js'

function ctx(req) {
  const user = requireUser(req)
  const db = getDb()
  return { user, db, householdId: ensureHousehold(db, user) }
}

const MIN = 60_000
// Reading a link fetches a page from Instagram / Google: keep it gentle.
const unfurlByUser = new Limiter({ max: 30, windowMs: 15 * MIN })

export function registerLanewayRoutes(router) {
  router.get('/api/laneway/state', async ({ req, res }) => {
    const { user, db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...statePayload(db, householdId, user) })
  })

  router.put('/api/laneway/settings', async ({ req, res }) => {
    const { db, householdId } = ctx(req)
    const body = asObject(await readJsonBody(req))
    if (body.mealSync !== undefined && typeof body.mealSync !== 'boolean') throw new HttpError(400, 'mealSync must be true or false')
    const settings = setSettings(db, householdId, { mealSync: body.mealSync })
    const marked = body.mealSync === true ? resyncMeals(db, householdId, today()) : 0
    sendJson(res, 200, { ok: true, settings, marked })
  })

  /* ---------- places on our list ---------- */

  router.post('/api/laneway/places', async ({ req, res }) => {
    const { user, db, householdId } = ctx(req)
    const place = await createPlace(db, householdId, user, asObject(await readJsonBody(req)))
    sendJson(res, 201, { ok: true, place })
  })

  router.put('/api/laneway/places/:id', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    const place = await updatePlace(db, householdId, params.id, asObject(await readJsonBody(req)))
    sendJson(res, 200, { ok: true, place })
  })

  router.delete('/api/laneway/places/:id', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...archivePlace(db, householdId, params.id) })
  })

  /* ---------- house sits ---------- */

  router.post('/api/laneway/sits', async ({ req, res }) => {
    const { user, db, householdId } = ctx(req)
    const sit = await saveSit(db, householdId, user, null, asObject(await readJsonBody(req)))
    sendJson(res, 201, { ok: true, sit })
  })

  router.put('/api/laneway/sits/:id', async ({ req, res, params }) => {
    const { user, db, householdId } = ctx(req)
    const sit = await saveSit(db, householdId, user, params.id, asObject(await readJsonBody(req)))
    sendJson(res, 200, { ok: true, sit })
  })

  router.delete('/api/laneway/sits/:id', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...deleteSit(db, householdId, params.id) })
  })

  /* ---------- our calendar ---------- */

  router.post('/api/laneway/plans', async ({ req, res }) => {
    const { user, db, householdId } = ctx(req)
    const out = createPlan(db, householdId, user, asObject(await readJsonBody(req)))
    sendJson(res, 201, { ok: true, ...out })
  })

  router.put('/api/laneway/plans/:id', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    const out = updatePlan(db, householdId, params.id, asObject(await readJsonBody(req)))
    sendJson(res, 200, { ok: true, ...out })
  })

  router.delete('/api/laneway/plans/:id', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...deletePlan(db, householdId, params.id) })
  })

  /* ---------- ideas waiting for a yes ---------- */

  router.post('/api/laneway/ideas', async ({ req, res }) => {
    const { user, db, householdId } = ctx(req)
    const { idea, created } = await addIdea(db, householdId, user, asObject(await readJsonBody(req)))
    sendJson(res, created ? 201 : 200, { ok: true, idea, created })
  })

  router.post('/api/laneway/ideas/:id/accept', async ({ req, res, params }) => {
    const { user, db, householdId } = ctx(req)
    const out = await acceptIdea(db, householdId, user, params.id, asObject(await readJsonBody(req)))
    sendJson(res, 200, { ok: true, ...out })
  })

  router.post('/api/laneway/ideas/:id/ignore', async ({ req, res, params }) => {
    const { user, db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...ignoreIdea(db, householdId, user, params.id) })
  })

  router.post('/api/laneway/swipes', async ({ req, res }) => {
    const { user, db, householdId } = ctx(req)
    const out = await swipe(db, householdId, user, asObject(await readJsonBody(req)))
    sendJson(res, 200, { ok: true, ...out })
  })

  /* ---------- Instagram accounts we follow ---------- */

  router.post('/api/laneway/accounts', async ({ req, res }) => {
    const { user, db, householdId } = ctx(req)
    const body = asObject(await readJsonBody(req))
    sendJson(res, 200, { ok: true, accounts: addAccount(db, householdId, user, body.handle) })
  })

  router.delete('/api/laneway/accounts/:handle', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, accounts: removeAccount(db, householdId, params.handle) })
  })

  /* ---------- a shared or pasted link, read into a draft ---------- */

  router.post('/api/laneway/unfurl', async ({ req, res }) => {
    const { user } = ctx(req)
    unfurlByUser.consume(user.id)
    const body = asObject(await readJsonBody(req))
    if (body.url !== undefined && typeof body.url !== 'string') throw new HttpError(400, 'url must be text')
    if (body.text !== undefined && typeof body.text !== 'string') throw new HttpError(400, 'text must be text')
    const url = String(body.url ?? '').slice(0, 1000)
    const text = String(body.text ?? '').slice(0, 3000)
    if (!url.trim() && !text.trim()) throw new HttpError(400, 'Give a link or some text')
    sendJson(res, 200, { ok: true, draft: await unfurl(url, text) })
  })
}
