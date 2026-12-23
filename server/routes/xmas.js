/**
 * Christmas list sync — SPEC §6 "Christmas list". Disposable.
 *
 * The one endpoint anyone may write to without signing in: two phones share a
 * cooking checklist (mealplan's public/xmas/). It is deliberately walled off:
 *
 * - No database. This file must never import db.js: its state is one small
 *   JSON file, $DATA_DIR/xmas.json, whose path is fixed here and never built
 *   from anything in the request.
 * - Input is only ever stored as data. Every field is whitelisted by name, type
 *   and length; anything else is dropped. Nothing is executed or interpolated.
 * - Bounded: body, ops per request, items and file size all have a ceiling, and
 *   the file is replaced, never appended to.
 * - It closes itself on CLOSES (410 from then on).
 *
 * The client holds the task list; the server only holds what differs from it:
 * `items` maps a task id to its changed fields.
 *
 * To remove: delete this file, its two lines in index.js, qa/xmas-api-test.mjs,
 * the SPEC section and $DATA_DIR/xmas.json.
 */
import fs from 'node:fs'
import path from 'node:path'
import { readJsonBody, sendJson, HttpError } from '../lib/http.js'
import { Limiter, clientIp } from '../lib/ratelimit.js'

const FILE = path.resolve(process.env.DATA_DIR || './data', 'xmas.json')
const CLOSES = Date.parse(process.env.XMAS_CLOSES || '2027-01-08T00:00:00Z')

const MAX_BODY = 64 * 1024
const MAX_OPS = 50
const MAX_ITEMS = 200
const MAX_FILE = 128 * 1024
const MAX_SEEN = 200

const writesByIp = new Limiter({ max: 200, windowMs: 5 * 60_000 })

// e1, d12: the built-in tasks. u…: one added on a phone.
const TASK_ID = /^[edu][a-z0-9]{1,16}$/
const OP_ID = /^[a-z0-9]{6,24}$/
const TIME = /^(?:(?:[01]\d|2[0-3]):[0-5]\d)?$/

const text = (value, max) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : undefined

/** Only known fields, only the expected types. Null when nothing is left. */
function cleanFields(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {}
  if (typeof raw.done === 'boolean') out.done = raw.done
  if (raw.deleted === true) out.deleted = true
  if (raw.section === 'eve' || raw.section === 'day') out.section = raw.section
  if (text(raw.title, 200)) out.title = text(raw.title, 200)
  if (typeof raw.note === 'string') out.note = text(raw.note, 500)
  if (typeof raw.time === 'string' && TIME.test(raw.time)) out.time = raw.time
  if (Number.isSafeInteger(raw.order) && raw.order >= 0) out.order = raw.order
  return Object.keys(out).length ? out : null
}

/** Apply one op to a Map of items. Junk is ignored. */
function applyOp(items, op) {
  if (op.op === 'reset' && op.mode === 'all') {
    items.clear()
  } else if (op.op === 'reset' && op.mode === 'ticks') {
    for (const [id, { done, ...rest }] of items) {
      if (Object.keys(rest).length) items.set(id, rest)
      else items.delete(id)
    }
  } else if (op.op === 'set' && typeof op.task === 'string' && TASK_ID.test(op.task)) {
    const fields = cleanFields(op.fields)
    const current = items.get(op.task)
    if (!fields || current?.deleted || (!current && items.size >= MAX_ITEMS)) return
    items.set(op.task, fields.deleted ? { deleted: true } : { ...current, ...fields })
  }
}

let state = null

function load() {
  if (state) return state
  state = { rev: 0, items: new Map(), seen: [] }
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    state = { rev: Number(saved.rev) || 0, items: new Map(saved.items), seen: [...saved.seen] }
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[xmas] starting again, could not read the list:', err.message)
  }
  return state
}

/** Write to a temporary file and rename, so a crash never leaves half a list. */
function save(next) {
  const body = JSON.stringify({ rev: next.rev, items: [...next.items], seen: next.seen })
  if (Buffer.byteLength(body) > MAX_FILE) throw new HttpError(400, 'The list is full')
  fs.mkdirSync(path.dirname(FILE), { recursive: true })
  fs.writeFileSync(`${FILE}.tmp`, body, { mode: 0o600 })
  fs.renameSync(`${FILE}.tmp`, FILE)
  state = next
}

const payload = (s) => ({ ok: true, rev: s.rev, items: Object.fromEntries(s.items) })

function checkOpen() {
  if (Date.now() >= CLOSES) throw new HttpError(410, 'Christmas is over')
}

export function registerXmasRoutes(router) {
  router.get('/api/xmas', async ({ res, query }) => {
    checkOpen()
    const s = load()
    sendJson(res, 200, query.get('rev') === String(s.rev) ? { ok: true, rev: s.rev, same: true } : payload(s))
  })

  router.post('/api/xmas', async ({ req, res }) => {
    checkOpen()
    writesByIp.consume(`ip:${clientIp(req)}`)
    const { ops } = await readJsonBody(req, { limit: MAX_BODY })
    if (!Array.isArray(ops)) throw new HttpError(400, 'ops must be an array')

    // No awaits from here on, so two phones cannot interleave.
    const s = load()
    const items = new Map(s.items)
    const seen = new Set(s.seen)
    for (const op of ops.slice(0, MAX_OPS)) {
      // A phone that lost the reply sends the same op again: apply it once.
      if (!op || typeof op !== 'object' || typeof op.id !== 'string' || !OP_ID.test(op.id) || seen.has(op.id)) continue
      seen.add(op.id)
      applyOp(items, op)
    }
    if (seen.size > s.seen.length) {
      // Clock-based, so a rev is never reused even if the file is deleted.
      save({ rev: Math.max(Date.now(), s.rev + 1), items, seen: [...seen].slice(-MAX_SEEN) })
    }
    sendJson(res, 200, payload(load()))
  })
}
