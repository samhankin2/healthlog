/**
 * Evening reminders for running streaks, by Web Push. SPEC §6 "Bingo".
 *
 * The push carries no message, so there is nothing to encrypt and nothing about
 * the user passes through the push service: the app's service worker shows a
 * fixed line. Only the VAPID signature is needed (RFC 8292), from node:crypto.
 */
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'
import { HttpError } from '../http.js'
import { localNow, saveSettings, settingsRow, statePayload } from './store.js'

const b64 = (x) => Buffer.from(x).toString('base64url')
export const REMIND_HOUR = 20

// Where browsers' push services live. The endpoint comes from the client, so
// anything else would let an account point the server at an address it likes.
const HOSTS = /(^|\.)(googleapis\.com|mozilla\.com|push\.apple\.com|notify\.windows\.com)$/
const extraHost = () => process.env.BINGO_PUSH_TEST_HOST || null

/** The signing key, made once and kept in the database. */
function key(db) {
  const row = db.prepare("SELECT value FROM bg_meta WHERE key = 'vapid'").get()
  if (row) return JSON.parse(row.value)
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' })
  db.prepare("INSERT OR IGNORE INTO bg_meta (key, value) VALUES ('vapid', ?)").run(JSON.stringify(jwk))
  return JSON.parse(db.prepare("SELECT value FROM bg_meta WHERE key = 'vapid'").get().value)
}

/** The public key a browser subscribes with (uncompressed point, base64url). */
export function publicKey(db) {
  const k = key(db)
  return b64(Buffer.concat([Buffer.from([4]), Buffer.from(k.x, 'base64url'), Buffer.from(k.y, 'base64url')]))
}

export function subscribe(db, userId, endpoint) {
  let url
  try {
    url = new URL(endpoint)
  } catch {
    throw new HttpError(400, 'endpoint must be a push address')
  }
  if (url.host !== extraHost() && (url.protocol !== 'https:' || !HOSTS.test(url.hostname))) throw new HttpError(400, 'That push service isn’t supported')
  db.prepare('INSERT INTO bg_push (endpoint, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id').run(url.href, userId, new Date().toISOString())
}

function authorization(db, endpoint, now = Date.now()) {
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: process.env.BINGO_PUSH_SUBJECT || 'https://github.com' } // has to be a URL; nothing personal by default
  const head = `${b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64(JSON.stringify(claims))}`
  const sig = sign('sha256', Buffer.from(head), { key: createPrivateKey({ key: key(db), format: 'jwk' }), dsaEncoding: 'ieee-p1363' })
  return `vapid t=${head}.${b64(sig)}, k=${publicKey(db)}`
}

/** One push to each of the user's phones. Dead subscriptions are dropped. */
export async function push(db, userId) {
  let sent = 0
  for (const { endpoint } of db.prepare('SELECT endpoint FROM bg_push WHERE user_id = ?').all(userId)) {
    try {
      const res = await fetch(endpoint, { method: 'POST', redirect: 'error', headers: { ttl: '14400', urgency: 'normal', topic: 'streak', authorization: authorization(db, endpoint) }, signal: AbortSignal.timeout(15_000) })
      if (res.ok) sent++
      else if (res.status === 404 || res.status === 410) db.prepare('DELETE FROM bg_push WHERE endpoint = ?').run(endpoint)
      else console.error(`[bingo] push refused: ${res.status}`)
    } catch (e) {
      console.error(`[bingo] push failed: ${e.message}`)
    }
  }
  return sent
}

/** Once an evening, only for streaks with the reminder on and today not crossed off. */
export async function sendReminders(db, now = new Date()) {
  const users = db.prepare("SELECT DISTINCT r.user_id FROM bg_runs r JOIN bg_push p ON p.user_id = r.user_id WHERE r.status = 'active' AND r.reminder = 1").all()
  for (const { user_id: userId } of users) {
    const set = settingsRow(db, userId)
    if (!set?.tz || localNow(set.tz, now).hour < REMIND_HOUR) continue
    const state = statePayload(db, userId)
    if (set.reminded_on === state.today) continue
    const waiting = state.squares.some((s) => s.kind === 'streak' && s.run?.status === 'active' && s.run.reminder && !s.run.todayDone)
    if (!waiting) continue
    saveSettings(db, userId, { reminded_on: state.today })
    await push(db, userId)
  }
}

