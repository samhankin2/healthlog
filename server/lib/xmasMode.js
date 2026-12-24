/**
 * Christmas mode — SPEC §6 "Christmas mode".
 *
 * A per-account switch (`profile.xmas_mode`). While it is on, the days in XMAS
 * take no logging, and nothing recorded on them counts in any stat: not in
 * averages, streaks, the maintenance estimate or Insights. Nothing is deleted:
 * entries already there stay listed, and switching it off counts them again.
 *
 * The dates live here only. The app reads them from the profile payload.
 * (Unrelated to routes/xmas.js, the shared Christmas cooking list.)
 */
import { HttpError } from './http.js'

/** First and last day, both inclusive, on the user's calendar. */
export const XMAS = { from: '2026-12-24', to: '2026-12-27' }

const none = () => false
const inXmas = (day) => day >= XMAS.from && day <= XMAS.to

/** `(day) => boolean`: is this a day that does not count for this user? */
export function xmasDays(db, userId) {
  return db.prepare('SELECT xmas_mode FROM profile WHERE user_id = ?').get(userId)?.xmas_mode ? inXmas : none
}

/** Throw a 409 if `day` is closed for logging for this user. */
export function assertCanLog(db, userId, day) {
  if (xmasDays(db, userId)(day)) {
    throw new HttpError(409, 'Christmas mode is on: nothing is logged for 24–27 December. You can switch it off in Settings.')
  }
}
