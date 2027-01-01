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
import { readRawBody } from '../lib/planner/photos.js'
import { addLink, addPicture, itemForClaude, pictureBytes, removeItem, updateItem } from '../lib/laneway/box.js'
import { addFilm, removeFilm, updateFilm } from '../lib/laneway/films.js'
import { unfurl } from '../lib/laneway/links.js'
import {
  acceptIdea, addAccount, addIdea, archivePlace, cleanKeen, createPlace, createPlan, deleteIdea, deleteIgnored, deletePlan, deleteSit, ideasBy,
  ignoreIdea, removeAccount, restoreIdea, saveSit, setSettings, statePayload, swipe, updateIdea, updatePlace, updatePlan,
} from '../lib/laneway/store.js'
import { addType, removeType, renameType } from '../lib/laneway/types.js'

function ctx(req) {
  const user = requireUser(req)
  const db = getDb()
  return { user, db, householdId: ensureHousehold(db, user) }
}

const MIN = 60_000
// Reading a link fetches someone's page: keep it gentle.
const unfurlByUser = new Limiter({ max: 30, windowMs: 15 * MIN })
const boxByUser = new Limiter({ max: 120, windowMs: 15 * MIN })

export function registerLanewayRoutes(router) {
  router.get('/api/laneway/state', async ({ req, res }) => {
    const { user, db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...statePayload(db, householdId, user) })
  })

  router.put('/api/laneway/settings', async ({ req, res }) => {
    const { db, householdId } = ctx(req)
    const body = asObject(await readJsonBody(req))
    if (body.mealSync !== undefined && typeof body.mealSync !== 'boolean') throw new HttpError(400, 'mealSync must be true or false')
    sendJson(res, 200, { ok: true, ...setSettings(db, householdId, { mealSync: body.mealSync }, today()) })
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

  /* ---------- our own types ---------- */

  router.post('/api/laneway/types', async ({ req, res }) => {
    const { user, db, householdId } = ctx(req)
    sendJson(res, 201, { ok: true, ...addType(db, householdId, user, asObject(await readJsonBody(req))) })
  })

  router.put('/api/laneway/types/:key', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...renameType(db, householdId, params.key, asObject(await readJsonBody(req))) })
  })

  router.delete('/api/laneway/types/:key', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...removeType(db, householdId, params.key) })
  })

  /* ---------- films to watch ---------- */

  router.post('/api/laneway/films', async ({ req, res }) => {
    const { user, db, householdId } = ctx(req)
    const out = addFilm(db, householdId, user, asObject(await readJsonBody(req)), (v) => cleanKeen(db, householdId, v))
    sendJson(res, out.created ? 201 : 200, { ok: true, ...out })
  })

  router.put('/api/laneway/films/:id', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, film: updateFilm(db, householdId, params.id, asObject(await readJsonBody(req)), (v) => cleanKeen(db, householdId, v)) })
  })

  router.delete('/api/laneway/films/:id', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...removeFilm(db, householdId, params.id) })
  })

  /* ---------- the box: screenshots and links for Claude to look up ---------- */

  // Body: the JPEG itself (the phone shrinks it first), or { url, note? } for a link.
  router.post('/api/laneway/box', async ({ req, res }) => {
    const { user, db, householdId } = ctx(req)
    boxByUser.consume(user.id)
    const picture = /^image\//.test(String(req.headers['content-type'] ?? ''))
    const item = picture ? addPicture(db, householdId, user, await readRawBody(req)) : addLink(db, householdId, user, asObject(await readJsonBody(req)))
    sendJson(res, 201, { ok: true, item })
  })

  // For the connector: one item (or "next", or the next one ?after= another) with its picture in the JSON.
  router.get('/api/laneway/box/:id', async ({ req, res, params, query }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...itemForClaude(db, householdId, params.id, query?.get('after')) })
  })

  router.get('/api/laneway/box/:id/picture', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    const data = pictureBytes(db, householdId, params.id)
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(data.length), 'cache-control': 'private, max-age=31536000, immutable' })
    res.end(data)
  })

  router.put('/api/laneway/box/:id', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, item: updateItem(db, householdId, params.id, asObject(await readJsonBody(req))) })
  })

  router.delete('/api/laneway/box/:id', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...removeItem(db, householdId, params.id) })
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
    const out = await addIdea(db, householdId, user, asObject(await readJsonBody(req)))
    sendJson(res, out.created ? 201 : 200, { ok: true, ...out })
  })

  router.get('/api/laneway/ideas', async ({ req, res, query }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ideas: ideasBy(db, householdId, query?.get('status')) })
  })

  router.put('/api/laneway/ideas/:id', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...(await updateIdea(db, householdId, params.id, asObject(await readJsonBody(req)))) })
  })

  router.delete('/api/laneway/ideas/:id', async ({ req, res, params }) => {
    const { user, db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...deleteIdea(db, householdId, user, params.id) })
  })

  // All the ignored ones. It has to say so: a delete that lost its id must not clear anything.
  router.delete('/api/laneway/ideas', async ({ req, res, query }) => {
    const { user, db, householdId } = ctx(req)
    if (query?.get('status') !== 'ignored') throw new HttpError(400, 'Only ignored ideas can be cleared together: status=ignored')
    sendJson(res, 200, { ok: true, ...deleteIgnored(db, householdId, user) })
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

  router.post('/api/laneway/ideas/:id/restore', async ({ req, res, params }) => {
    const { db, householdId } = ctx(req)
    sendJson(res, 200, { ok: true, ...restoreIdea(db, householdId, params.id) })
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
    sendJson(res, 200, { ok: true, draft: await unfurl(url, text, { today: today() }) })
  })
}
