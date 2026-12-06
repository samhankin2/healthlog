/**
 * The want-to-make list (SPEC §6 "Meal planner", "Want to make"): a scratch
 * pad of lines typed like notes, each with how much we want it. A line is
 * linked to a meal when code is sure, or later in the background; until then
 * the words are the want. Cooking the meal ticks it off.
 */
import { randomUUID } from 'node:crypto'
import { askJson } from '../../ai.js'
import { withTx } from '../../db.js'
import { HttpError } from '../http.js'
import { createMeal, findDish } from './meals.js'
import { cleanOptionIds } from './week.js'

export const LEVELS = [1, 2, 3] // some day | keen | really want
export const KINDS = ['simple', 'project', 'variation']
const MAX_BODY = 500
const MAX_NOTES = 6000
const MAX_MESSAGE = 2000
const MAX_OPEN = 200

const parseIds = (text) => {
  try {
    const v = JSON.parse(text ?? '[]')
    return Array.isArray(v) ? v.map(String) : []
  } catch {
    return []
  }
}

export function wantPayload(row) {
  return {
    id: row.id,
    text: row.body,
    level: row.level,
    dishId: row.dish_id ?? null,
    optionIds: parseIds(row.option_ids),
    // What kind of line: a simple new dish, a project to talk through, or a variation of a meal we make.
    kind: kindOf(row),
    kindBy: row.kind ? (row.kind_by ?? 'ai') : row.dish_id ? 'meal' : null,
    title: row.title ?? null,
    howTo: row.how_to ?? null,
    notes: row.notes ?? '',
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    done: Boolean(row.done_at),
  }
}

/** Sorted: as stored. Not sorted but linked to a meal we make: a variation of it. */
const kindOf = (row) => row.kind ?? (row.dish_id ? 'variation' : null)

export function cleanBody(value) {
  const text = String(value ?? '').replace(/\r/g, '').trim().slice(0, MAX_BODY)
  if (!text) throw new HttpError(400, 'Type what you want to make')
  return text
}

export function cleanLevel(value, fallback = 2) {
  if (value === undefined || value === null) return fallback
  if (!LEVELS.includes(value)) throw new HttpError(400, 'level must be 1 (some day), 2 (keen) or 3 (really want)')
  return value
}

export function wantRow(db, householdId, id) {
  const row = db.prepare('SELECT * FROM want_list WHERE id = ? AND household_id = ?').get(String(id), householdId)
  if (!row) throw new HttpError(404, 'Not on the want-to-make list')
  return row
}

/** Open lines in the order they were typed. */
export function wantsPayload(db, householdId) {
  return db
    .prepare('SELECT * FROM want_list WHERE household_id = ? AND done_at IS NULL ORDER BY position, created_at')
    .all(householdId)
    .map(wantPayload)
}

export function addWant(db, householdId, user, { text, level, dishId = null, optionIds = [] }) {
  const body = cleanBody(text)
  const lvl = cleanLevel(level)
  if (dishId) findDish(db, householdId, dishId)
  const options = dishId ? cleanOptionIds(db, dishId, optionIds) : []
  return withTx(db, () => {
    if (dishId) {
      // Already on the list (the same meal and variation): that line, not a second one.
      const same = db
        .prepare('SELECT * FROM want_list WHERE household_id = ? AND dish_id = ? AND done_at IS NULL ORDER BY position')
        .all(householdId, dishId)
        .find((r) => {
          const ids = parseIds(r.option_ids)
          return ids.length === options.length && ids.every((o) => options.includes(o))
        })
      if (same) return wantPayload(same)
    }
    const open = db.prepare('SELECT COUNT(*) AS n, MAX(position) AS top FROM want_list WHERE household_id = ? AND done_at IS NULL').get(householdId)
    if (open.n >= MAX_OPEN) throw new HttpError(400, 'The list is full: tick some off first')
    const id = randomUUID()
    db.prepare(
      `INSERT INTO want_list (id, household_id, body, level, dish_id, option_ids, position, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, householdId, body, lvl, dishId || null, JSON.stringify(options), (open.top ?? -1) + 1, user.id)
    return wantPayload(wantRow(db, householdId, id))
  })
}

/**
 * Change a line. New words drop the old meal unless `dishId` comes with them
 * (the caller re-matches); `dishId` alone is "did you mean" / "not this".
 */
export function updateWant(db, householdId, id, patch) {
  const row = wantRow(db, householdId, id)
  const sets = []
  const values = []
  if (patch.text !== undefined) {
    const body = cleanBody(patch.text)
    sets.push('body = ?')
    values.push(body)
    if (body !== row.body && patch.dishId === undefined) sets.push("dish_id = NULL, option_ids = '[]'")
    // Different words may be a different dish: sort again, unless we chose the kind ourselves.
    if (body !== row.body && row.kind_by !== 'set' && patch.kind === undefined) sets.push('kind = NULL, kind_by = NULL, title = NULL, how_to = NULL')
  }
  if (patch.kind !== undefined) {
    if (patch.kind !== null && !KINDS.includes(patch.kind)) throw new HttpError(400, `kind must be one of ${KINDS.join(', ')}, or null`)
    sets.push('kind = ?', 'kind_by = ?')
    values.push(patch.kind, patch.kind ? 'set' : null)
  }
  if (patch.notes !== undefined) {
    sets.push('notes = ?')
    values.push(String(patch.notes ?? '').replace(/\r/g, '').slice(0, MAX_NOTES).trim() || null)
  }
  if (patch.howTo !== undefined) {
    sets.push('how_to = ?')
    values.push(String(patch.howTo ?? '').replace(/\r/g, '').slice(0, MAX_NOTES).trim() || null)
  }
  if (patch.level !== undefined) {
    sets.push('level = ?')
    values.push(cleanLevel(patch.level))
  }
  if (patch.dishId !== undefined) {
    const dishId = patch.dishId ? String(patch.dishId) : null
    if (dishId) findDish(db, householdId, dishId)
    sets.push('dish_id = ?', 'option_ids = ?')
    values.push(dishId, JSON.stringify(dishId ? cleanOptionIds(db, dishId, patch.optionIds ?? []) : []))
    // Pointed at a meal we make: a variation of it now, unless we chose the kind ourselves.
    if (dishId && row.kind_by === 'ai' && patch.kind === undefined) sets.push('kind = NULL, kind_by = NULL')
  }
  if (patch.done !== undefined) {
    sets.push(patch.done ? "done_at = COALESCE(done_at, datetime('now'))" : 'done_at = NULL')
  }
  if (sets.length) {
    db.prepare(`UPDATE want_list SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...values, row.id)
  }
  return wantPayload(wantRow(db, householdId, id))
}

export function removeWant(db, householdId, id) {
  const row = wantRow(db, householdId, id)
  db.prepare('DELETE FROM want_list WHERE id = ?').run(row.id)
  return row.id
}

/**
 * Cooked it: ticks off open lines for that meal. A line naming a variation is
 * ticked only when what we cooked includes it ("Dirty cabbage (Korean)" stays
 * after a Chinese one).
 */
export function tickOffCooked(db, householdId, dishId, cookedOptionIds) {
  const cooked = new Set(cookedOptionIds)
  const rows = db.prepare('SELECT id, option_ids FROM want_list WHERE household_id = ? AND dish_id = ? AND done_at IS NULL').all(householdId, dishId)
  const tick = db.prepare("UPDATE want_list SET done_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
  let n = 0
  for (const r of rows) {
    if (parseIds(r.option_ids).every((o) => cooked.has(o))) {
      tick.run(r.id)
      n++
    }
  }
  return n
}

/* ------------------------------------------------------------------ */
/* The notepad: sorting a line, a simple method, a project's chat      */
/* ------------------------------------------------------------------ */

const SORT_SYSTEM = `You help a home cook in Melbourne, cooking for two, sort their "want to make" list.
Each line is something they want to cook, in their own words. Decide what kind it is:
- "simple": one dish a home cook can make on a normal night from a short method, even if they have never made it (e.g. Korean braised tofu, kimchi pancake, miso eggplant).
- "project": a big or unfamiliar undertaking: several components, a long day, special ingredients or equipment, or research first (e.g. lamprais, croissants, a hot-smoked brisket, homemade ramen from scratch).
Return {"kind":"simple"|"project","name":string,"howTo":string|null,"opener":string|null}.
name: the dish's plain name, 2-5 words, sentence case, no brand or book names.
howTo (simple only, else null): how to make it simply for two, plain text, under 130 words: one line starting "You need:" listing the main ingredients, then 4-7 short numbered steps ("1. ..."), each on its own line.
opener (project only, else null): one or two short sentences saying what it involves, then one question to get them started.`

const mockSort = (text, decided = null) => {
  const project = decided ? decided === 'project' : /lampra|croissant|brisket|from scratch|project/i.test(text)
  const name = text.split(/\s*(?:[,;:(\n]|\s[-–—]\s)/)[0].trim().slice(0, 60).replace(/^./, (c) => c.toUpperCase())
  return project
    ? { kind: 'project', name, howTo: null, opener: `${name} is a big one. What do you already know about how you want it?` }
    : { kind: 'simple', name, howTo: 'You need: the main things\n1. Prep\n2. Cook\n3. Serve', opener: null }
}

const cleanMulti = (value, max) => String(value ?? '').replace(/\r/g, '').trim().slice(0, max)

function addChat(db, householdId, wantId, role, body, userId = null) {
  db.prepare('INSERT INTO want_chat (id, household_id, want_id, role, body, created_by) VALUES (?, ?, ?, ?, ?, ?)').run(randomUUID(), householdId, wantId, role, body, userId)
}

export function wantChat(db, householdId, wantId) {
  return db
    .prepare('SELECT * FROM want_chat WHERE household_id = ? AND want_id = ? ORDER BY created_at, rowid')
    .all(householdId, wantId)
    .map((r) => ({ id: r.id, role: r.role, text: r.body, createdBy: r.created_by ?? null, createdAt: r.created_at }))
}

/** One line with its chat, for its page. */
export function wantDetail(db, householdId, id) {
  const row = wantRow(db, householdId, id)
  return { want: wantPayload(row), chat: wantChat(db, householdId, row.id) }
}

/**
 * Sort a line (SPEC §6 "Want to make"): a variation of a meal we make needs
 * nothing; otherwise AI says simple (and how to make it, simply) or project
 * (and opens the conversation). `kind` given is our choice: it is kept, and
 * AI only fills what that kind is missing. AI unavailable: nothing changes.
 */
export async function sortWant(db, householdId, id, { kind } = {}) {
  let row = wantRow(db, householdId, id)
  if (kind !== undefined) {
    if (!KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${KINDS.join(', ')}`)
    db.prepare("UPDATE want_list SET kind = ?, kind_by = 'set', updated_at = datetime('now') WHERE id = ?").run(kind, row.id)
    row = wantRow(db, householdId, id)
  }
  const current = kindOf(row)
  const hasChat = () => Boolean(db.prepare('SELECT 1 FROM want_chat WHERE want_id = ? LIMIT 1').get(row.id))
  const needs = current === null || (current === 'simple' && !row.how_to) || (current === 'project' && !hasChat())
  if (current === 'variation' || !needs) return { ...wantDetail(db, householdId, id), sorted: true }

  const lines = [`The line: ${row.body}`]
  if (current) lines.push(`They have decided it is "${current}": answer for that kind.`)
  const res = await askJson({ system: SORT_SYSTEM, user: lines.join('\n'), mock: () => mockSort(row.body, current), timeoutMs: 30000, sessionId: `planner-want-${row.id}` })
  const data = res.ok && res.data && typeof res.data === 'object' ? res.data : null
  const aiKind = current ?? (data && ['simple', 'project'].includes(data.kind) ? data.kind : null)
  if (!data || !aiKind) return { ...wantDetail(db, householdId, id), sorted: false, error: 'Could not sort it right now. Choose simple or project yourself.' }

  const still = wantRow(db, householdId, id)
  if (still.body !== row.body) return { ...wantDetail(db, householdId, id), sorted: false } // the words changed meanwhile
  const title = cleanMulti(data.name, 80).replace(/\s+/g, ' ') || null
  const howTo = aiKind === 'simple' ? cleanMulti(data.howTo, 1500) || null : null
  withTx(db, () => {
    db.prepare(
      `UPDATE want_list SET kind = ?, kind_by = COALESCE(kind_by, 'ai'), title = COALESCE(title, ?), how_to = COALESCE(how_to, ?),
         updated_at = datetime('now') WHERE id = ?`,
    ).run(aiKind, title, howTo, row.id)
    const opener = aiKind === 'project' ? cleanMulti(data.opener, MAX_MESSAGE) : ''
    if (opener && !hasChat()) addChat(db, householdId, row.id, 'ai', opener)
  })
  return { ...wantDetail(db, householdId, id), sorted: true }
}

/** Ask again for a simple line's method (a fresh one replaces it). */
export async function refreshHowTo(db, householdId, id) {
  const row = wantRow(db, householdId, id)
  db.prepare('UPDATE want_list SET how_to = NULL WHERE id = ?').run(row.id)
  const out = await sortWant(db, householdId, id, { kind: kindOf(row) === 'simple' ? undefined : 'simple' })
  if (!out.want.howTo && row.how_to) {
    db.prepare('UPDATE want_list SET how_to = ? WHERE id = ?').run(row.how_to, row.id) // AI failed: keep the old one
    return { ...wantDetail(db, householdId, id), sorted: false, error: out.error ?? 'No new method right now.' }
  }
  return out
}

const CHAT_SYSTEM = `You are a thinking partner and note-taker for a home cook in Melbourne (cooking for two) planning a cooking project.
They talk ideas through with you; you keep their notes.
Return {"reply":string,"notes":string}.
reply: short and conversational, 1-4 sentences. Answer what they asked, or add one useful idea, or ask one question that moves the plan on. No lists unless they ask.
notes: the WHOLE notepad, rewritten to include what they just said. Plain text: short sections, each a heading line ending in ":" then "- " bullets (e.g. "What it is:", "Components:", "Ingredients to find:", "Decisions:", "Open questions:", "Ideas to try:"). Keep everything already in the notes unless they changed their mind (then update it). Record their decisions and ideas in their own words, briefly; add a fact from your reply only when they agreed with it or it answers one of their open questions. Under 400 words.`

/**
 * Talk a line through: our message is saved at once (it is a note), then AI
 * replies and rewrites the notepad with it. AI unavailable: the message is
 * added to the notes as a bullet, so nothing said is lost.
 */
export async function chatWant(db, householdId, user, id, text) {
  const row = wantRow(db, householdId, id)
  const message = cleanMulti(text, MAX_MESSAGE)
  if (!message) throw new HttpError(400, 'Say something first')
  addChat(db, householdId, row.id, 'me', message, user.id)
  const history = wantChat(db, householdId, row.id).slice(-24)
  const notes = row.notes ?? ''
  const prompt = [
    `The project: ${row.title ? `${row.title} (they wrote: "${row.body}")` : row.body}`,
    `Notes so far:\n${notes || '(none yet)'}`,
    `Conversation (oldest first):\n${history.map((m) => `${m.role === 'me' ? 'Them' : 'You'}: ${m.text}`).join('\n')}`,
  ].join('\n\n')
  const mock = { reply: 'Noted.', notes: `${notes ? `${notes}\n` : 'Notes:\n'}- ${message}` }
  const res = await askJson({ system: CHAT_SYSTEM, user: prompt, mock, timeoutMs: 40000, sessionId: `planner-want-${row.id}` })
  const reply = res.ok ? cleanMulti(res.data?.reply, MAX_MESSAGE) : ''
  const newNotes = res.ok ? cleanMulti(res.data?.notes, MAX_NOTES) : ''
  const fresh = wantRow(db, householdId, id) // someone may have edited the notes meanwhile
  withTx(db, () => {
    if (reply) addChat(db, householdId, row.id, 'ai', reply)
    const merged = newNotes && (fresh.notes ?? '') === notes ? newNotes : `${fresh.notes ? `${fresh.notes}\n` : ''}- ${message}`
    db.prepare("UPDATE want_list SET notes = ?, updated_at = datetime('now') WHERE id = ?").run(merged.slice(0, MAX_NOTES), row.id)
  })
  return { ...wantDetail(db, householdId, id), ...(reply ? {} : { error: 'Saved to your notes. No reply right now.' }) }
}

/**
 * A simple dish we'll cook like any other: it becomes a meal (or links to the
 * one with that name), so Ideas suggests it. Its method becomes the meal's
 * tips when the meal has none.
 */
export function wantToMeal(db, householdId, id) {
  const row = wantRow(db, householdId, id)
  if (row.dish_id) return wantDetail(db, householdId, id)
  const name = (row.title || row.body.split(/\s*(?:[,;:(\n]|\s[-–—]\s)/)[0]).trim().slice(0, 80).replace(/^./, (c) => c.toUpperCase())
  withTx(db, () => {
    const meal = createMeal(db, householdId, name)
    if (row.how_to) db.prepare("UPDATE dishes SET tips = ?, updated_at = datetime('now') WHERE id = ? AND (tips IS NULL OR tips = '')").run(row.how_to, meal.id)
    // Keep the kind it was sorted as: linking alone would read as a variation.
    db.prepare("UPDATE want_list SET dish_id = ?, option_ids = '[]', kind = COALESCE(kind, 'simple'), kind_by = COALESCE(kind_by, 'ai'), updated_at = datetime('now') WHERE id = ?").run(meal.id, row.id)
  })
  return wantDetail(db, householdId, id)
}
