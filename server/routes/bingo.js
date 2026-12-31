/**
 * Bingo routes. SPEC §6 "Bingo".
 *
 * One person's 2027 bingo card (not the household's). The client is the
 * separate bingo frontend. Every change answers with the whole card, so the
 * app never has to work out what a change did elsewhere (a film can move
 * three squares).
 */
import { requireUser } from '../auth.js'
import { getDb } from '../db.js'
import { readJsonBody, sendJson, HttpError } from '../lib/http.js'
import { asObject } from '../lib/validate.js'
import { Limiter } from '../lib/ratelimit.js'
import { publicKey, subscribe } from '../lib/bingo/push.js'
import { syncBingo } from '../lib/bingo/sync.js'
import {
  addEntry, answerMatch, connect, countShelfBook, endStreak, findOnMap, missStreakDay, removeEntry, resumeStreak, saveSettings, setStreakDay,
  settingsRow, startStreak, statePayload, updateEntry, updateSquare, updateStreak, validTz,
} from '../lib/bingo/store.js'

// Each sync reads other people's sites: a few an hour is plenty.
const syncByUser = new Limiter({ max: 12, windowMs: 60 * 60_000, message: 'Synced a lot just now. Try again in a while.' })

export function registerBingoRoutes(router) {
  /** Run a change, then answer with the card as it now stands. */
  const change = (method, path, fn, status = 200) =>
    router.add(method, path, async ({ req, res, params }) => {
      const user = requireUser(req)
      const db = getDb()
      const body = method === 'DELETE' ? {} : asObject(await readJsonBody(req))
      const extra = (await fn({ db, userId: user.id, params, body })) ?? {}
      sendJson(res, status, { ok: true, ...extra, state: statePayload(db, user.id) })
    })

  router.get('/api/bingo/state', async ({ req, res, query }) => {
    const user = requireUser(req)
    const db = getDb()
    const tz = validTz(query.get('tz'))
    if (tz && settingsRow(db, user.id)?.tz !== tz) saveSettings(db, user.id, { tz })
    sendJson(res, 200, { ok: true, state: statePayload(db, user.id) })
  })

  change('PUT', '/api/bingo/squares/:key', ({ db, userId, params, body }) => updateSquare(db, userId, params.key, body))

  change('POST', '/api/bingo/entries', async ({ db, userId, body }) => {
    const id = addEntry(db, userId, body, body.source === 'claude' ? 'claude' : 'hand')
    await findOnMap(db, userId, id)
    return { id }
  }, 201)
  change('PUT', '/api/bingo/entries/:id', async ({ db, userId, params, body }) => {
    updateEntry(db, userId, params.id, body)
    await findOnMap(db, userId, params.id)
  })
  change('DELETE', '/api/bingo/entries/:id', ({ db, userId, params }) => removeEntry(db, userId, params.id))
  change('POST', '/api/bingo/shelf/:key', ({ db, userId, params, body }) => countShelfBook(db, userId, params.key, body), 201)

  change('POST', '/api/bingo/streaks/:key/start', ({ db, userId, params, body }) => startStreak(db, userId, params.key, body), 201)
  change('PUT', '/api/bingo/streaks/:key', ({ db, userId, params, body }) => updateStreak(db, userId, params.key, body))
  change('POST', '/api/bingo/streaks/:key/day', ({ db, userId, params, body }) => setStreakDay(db, userId, params.key, body))
  change('POST', '/api/bingo/streaks/:key/miss', ({ db, userId, params, body }) => missStreakDay(db, userId, params.key, body))
  change('POST', '/api/bingo/streaks/:key/end', ({ db, userId, params }) => endStreak(db, userId, params.key))

  change('POST', '/api/bingo/streaks/:key/resume', ({ db, userId, params }) => resumeStreak(db, userId, params.key))

  change('POST', '/api/bingo/matches/:key/:activity', ({ db, userId, params, body }) => {
    if (typeof body.yes !== 'boolean') throw new HttpError(400, 'yes must be true or false')
    answerMatch(db, userId, params.key, params.activity, body.yes)
  })

  change('PUT', '/api/bingo/settings', async ({ db, userId, body }) => {
    connect(db, userId, body)
    if (body.letterboxd || body.goodreads) {
      syncByUser.consume(userId)
      return { added: await syncBingo(db, userId) }
    }
  })
  change('POST', '/api/bingo/sync', async ({ db, userId }) => {
    syncByUser.consume(userId)
    return { added: await syncBingo(db, userId) }
  })

  router.get('/api/bingo/push-key', async ({ req, res }) => {
    requireUser(req)
    sendJson(res, 200, { ok: true, key: publicKey(getDb()) })
  })
  router.post('/api/bingo/push', async ({ req, res }) => {
    const user = requireUser(req)
    subscribe(getDb(), user.id, asObject(await readJsonBody(req)).endpoint)
    sendJson(res, 200, { ok: true })
  })
}
