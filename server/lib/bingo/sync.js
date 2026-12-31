/**
 * Keeps the bingo card in step with Letterboxd and Goodreads, and sends the
 * evening reminders. SPEC §6 "Bingo". Garmin needs nothing here: HealthLog
 * already syncs the watch and the card reads those rows.
 *
 * Env: BINGO_SYNC=off, BINGO_SYNC_INTERVAL_HOURS (3, minimum 1).
 */
import { FeedError, filmCountries, readGoodreads, readLetterboxd } from './feeds.js'
import { sendReminders } from './push.js'
import { filmsWithoutCountry, localNow, saveSettings, setCountries, settingsRow, storeFilms, storeShelf } from './store.js'

const isOff = (v) => ['0', 'off', 'false', 'no'].includes((v || '').trim().toLowerCase())
const running = new Set()

const explain = (site, e) =>
  e instanceof FeedError
    ? e.message === 'not found'
      ? `${site} has no public profile at that address. Check the name, and that the profile isn’t private.`
      : `${site} ${e.message}. It will try again by itself.`
    : `${site} sent something unexpected. It will try again by itself.`

/** Read both feeds for one user. Failures are saved and shown, never thrown. Returns what is new. */
export async function syncBingo(db, userId) {
  if (running.has(userId)) return { films: 0, books: 0, busy: true }
  running.add(userId)
  const out = { films: 0, books: 0 }
  try {
    const before = settingsRow(db, userId)
    if (before?.letterboxd) {
      saveSettings(db, userId, { lb_tried_at: new Date().toISOString() })
      try {
        const films = await readLetterboxd(before.letterboxd)
        // Disconnected or changed while it was being read: leave it alone.
        if (settingsRow(db, userId)?.letterboxd === before.letterboxd) {
          out.films = storeFilms(db, userId, films)
          saveSettings(db, userId, { lb_synced_at: new Date().toISOString(), lb_error: null })
        }
      } catch (e) {
        console.error(`[bingo] letterboxd failed for ${userId}: ${e.message}`)
        saveSettings(db, userId, { lb_error: explain('Letterboxd', e) })
      }
    }
    if (before?.goodreads) {
      saveSettings(db, userId, { gr_tried_at: new Date().toISOString() })
      try {
        const books = await readGoodreads(before.goodreads)
        if (settingsRow(db, userId)?.goodreads === before.goodreads) {
          out.books = storeShelf(db, userId, books)
          saveSettings(db, userId, { gr_synced_at: new Date().toISOString(), gr_error: null })
        }
      } catch (e) {
        console.error(`[bingo] goodreads failed for ${userId}: ${e.message}`)
        saveSettings(db, userId, { gr_error: explain('Goodreads', e) })
      }
    }
    const blank = filmsWithoutCountry(db, userId)
    if (blank.length) {
      try {
        setCountries(db, userId, blank, await filmCountries(blank.map((f) => f.tmdb)))
      } catch (e) {
        console.error(`[bingo] film countries failed for ${userId}: ${e.message}`) // next sync tries again
      }
    }
    return out
  } finally {
    running.delete(userId)
  }
}

/** Is it time to read this user's feeds again? Quiet overnight. Pure, for tests. */
export function dueForBingoSync(row, now = new Date(), intervalHours = 3) {
  if (!row.letterboxd && !row.goodreads) return false
  const hour = row.tz ? localNow(row.tz, now).hour : now.getHours()
  if (hour < 6) return false
  const tried = [row.letterboxd ? (row.lb_tried_at ?? '') : null, row.goodreads ? (row.gr_tried_at ?? '') : null].filter((x) => x !== null).sort()[0]
  return !tried || now.getTime() - Date.parse(tried) >= Math.max(1, intervalHours) * 3600_000
}

/** Scheduled sync and reminders inside the server process. Returns a stop function. */
export function scheduleBingoSync(db) {
  if (isOff(process.env.BINGO_SYNC)) return () => {}
  const hours = Number(process.env.BINGO_SYNC_INTERVAL_HOURS) || 3
  const tick = async () => {
    try {
      for (const row of db.prepare('SELECT * FROM bg_settings').all()) if (dueForBingoSync(row, new Date(), hours)) await syncBingo(db, row.user_id)
      await sendReminders(db)
    } catch (e) {
      console.error('[bingo] scheduled run failed:', e)
    }
  }
  const first = setTimeout(tick, 45_000)
  const timer = setInterval(tick, 15 * 60_000)
  first.unref()
  timer.unref()
  return () => {
    clearTimeout(first)
    clearInterval(timer)
  }
}
