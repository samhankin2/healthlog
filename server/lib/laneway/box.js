/**
 * Laneway: the box of things for Claude to look up — SPEC §6 "Laneway".
 *
 * A screenshot or a link waits here until Claude works through the box over the
 * MCP connector, which runs on our own Claude plan: nothing on this server reads
 * the picture. What Claude finds comes back as an idea, place or film with
 * `boxId`, which takes it out of the box; more can still follow from the same
 * one. Reading it doesn't.
 *
 * Pictures sit beside the meal photos (DATA_DIR/photos), so the same backup
 * takes them. Settled ones are deleted after two weeks.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { HttpError } from '../http.js'
import { photosDir } from '../planner/photos.js'
import { longText, oneOf, parseJson, text } from './fields.js'

/** Claude takes a tool result of about 150,000 characters, and a picture grows by a third as base64. */
export const MAX_PICTURE_BYTES = 104_000
const MAX_WAITING = 100
const KEEP = '-14 days'

const fileOf = (id) => path.join(photosDir(), `box-${id}.jpg`)

const boxOut = (r) => ({
  id: r.id,
  picture: r.url === null,
  url: r.url,
  note: r.note,
  status: r.status,
  reply: r.reply,
  found: parseJson(r.found, []),
  createdBy: r.created_by,
  createdAt: r.created_at,
})

/** Everything in the box, oldest first, then what was settled in the last two weeks. */
export const boxList = (db, householdId) =>
  db
    .prepare(`SELECT * FROM lw_box WHERE household_id = ? AND (status <> 'done' OR done_at >= datetime('now', '${KEEP}')) ORDER BY status = 'done', created_at, rowid`)
    .all(householdId)
    .map(boxOut)

const waitingIn = (db, householdId) => db.prepare("SELECT COUNT(*) AS n FROM lw_box WHERE household_id = ? AND status = 'new'").get(householdId).n

function findItem(db, householdId, id) {
  const row = db.prepare('SELECT * FROM lw_box WHERE id = ? AND household_id = ?').get(String(id ?? ''), householdId)
  if (!row) throw new HttpError(404, 'That is no longer in the box')
  return row
}

const drop = (db, id) => {
  db.prepare('DELETE FROM lw_box WHERE id = ?').run(id)
  fs.rmSync(fileOf(id), { force: true })
}

function put(db, householdId, user, { url = null, note = null, bytes = null }) {
  for (const r of db.prepare(`SELECT id FROM lw_box WHERE household_id = ? AND status = 'done' AND done_at < datetime('now', '${KEEP}')`).all(householdId)) drop(db, r.id)
  if (waitingIn(db, householdId) >= MAX_WAITING) throw new HttpError(409, `The box is full (${MAX_WAITING}). Ask Claude to go through it first.`)
  const id = randomUUID()
  if (bytes) {
    fs.mkdirSync(photosDir(), { recursive: true })
    fs.writeFileSync(fileOf(id), bytes)
  }
  db.prepare('INSERT INTO lw_box (id, household_id, url, note, created_by) VALUES (?, ?, ?, ?, ?)').run(id, householdId, url, note, user.id)
  return boxOut(findItem(db, householdId, id))
}

export function addPicture(db, householdId, user, bytes) {
  if (!(bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw new HttpError(400, 'Send the screenshot as a JPEG')
  if (bytes.length > MAX_PICTURE_BYTES) throw new HttpError(413, `Screenshot too large (max ${Math.floor(MAX_PICTURE_BYTES / 1000)} KB, so Claude can open it)`)
  return put(db, householdId, user, { bytes })
}

/** A link already waiting is the same errand: it isn't added twice. */
export function addLink(db, householdId, user, body) {
  const url = text(body.url, 'url', 1000, { required: true })
  if (!/^https?:\/\/\S+$/i.test(url)) throw new HttpError(400, 'url must be a web link')
  const note = longText(body.note, 'note', 500) ?? null
  const old = db.prepare("SELECT * FROM lw_box WHERE household_id = ? AND url = ? AND status <> 'done'").get(householdId, url)
  return old ? boxOut(old) : put(db, householdId, user, { url, note })
}

export function pictureBytes(db, householdId, id) {
  const file = fileOf(findItem(db, householdId, id).id)
  if (!fs.existsSync(file)) throw new HttpError(404, 'There is no picture for that')
  return fs.readFileSync(file)
}

/**
 * One thing to look up, with its picture as base64: this one, or the oldest still
 * waiting (`next`). Looking changes nothing, so `after` is how to go on to the
 * one behind it while it waits for our picks.
 */
export function itemForClaude(db, householdId, id, after = null) {
  const waiting = waitingIn(db, householdId)
  const past = after ? findItem(db, householdId, after).id : null
  const row =
    id === 'next'
      ? db
          .prepare(
            `SELECT * FROM lw_box WHERE household_id = ? AND status = 'new'
                AND (? IS NULL OR (created_at, rowid) > (SELECT created_at, rowid FROM lw_box WHERE id = ?)) ORDER BY created_at, rowid LIMIT 1`,
          )
          .get(householdId, past, past)
      : findItem(db, householdId, id)
  if (!row) return { item: null, waiting }
  const image = row.url === null ? { mimeType: 'image/jpeg', data: pictureBytes(db, householdId, row.id).toString('base64') } : undefined
  return { item: boxOut(row), waiting, image }
}

/** `stuck` is Claude saying it can't tell. New words from us put it back in line. */
export function updateItem(db, householdId, id, body) {
  const row = findItem(db, householdId, id)
  const note = body.note === undefined ? row.note : longText(body.note, 'note', 500)
  const reworded = note !== row.note && row.status === 'stuck'
  const status = oneOf(body.status, 'status', ['new', 'stuck', 'done'], reworded ? 'new' : row.status)
  const reply = status === 'new' ? null : body.reply === undefined ? row.reply : longText(body.reply, 'reply', 500)
  db.prepare("UPDATE lw_box SET note = ?, reply = ?, status = ?, done_at = CASE WHEN ? = 'done' THEN COALESCE(done_at, datetime('now')) END WHERE id = ?").run(note, reply, status, status, row.id)
  return boxOut(findItem(db, householdId, row.id))
}

/** Something it led to was added: it is out of the box, and says what was found. */
export function foundIn(db, householdId, id, name) {
  const row = findItem(db, householdId, id)
  const found = [...new Set([...parseJson(row.found, []), name])]
  db.prepare("UPDATE lw_box SET found = ?, reply = NULL, status = 'done', done_at = COALESCE(done_at, datetime('now')) WHERE id = ?").run(JSON.stringify(found), row.id)
  return row.id
}

export function removeItem(db, householdId, id) {
  drop(db, findItem(db, householdId, id).id)
  return { removed: true }
}
