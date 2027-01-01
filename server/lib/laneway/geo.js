/**
 * Laneway: where things are — SPEC §6 "Laneway".
 *
 * - `coordsFromUrl`: a Google Maps link already carries the coordinates.
 * - `geocode`: an address or "name, area" looked up on OpenStreetMap's
 *   Nominatim (GEOCODE_URL; "off" turns lookups off). Its usage policy allows
 *   one request a second with an identifying User-Agent, so lookups queue one
 *   at a time and every answer (hits and misses) is cached in lw_geocache.
 */

const USER_AGENT = 'HealthLog-Laneway/1.0 (personal app)'
const MELBOURNE_VIEWBOX = '144.4,-37.45,145.6,-38.25' // left,top,right,bottom

const geocodeBase = () => (process.env.GEOCODE_URL ?? 'https://nominatim.openstreetmap.org').replace(/\/+$/, '')

/** Coordinates in a Maps URL: `@lat,lng`, `!3dlat!4dlng`, `q=lat,lng` or `ll=`. */
export function coordsFromUrl(url) {
  const s = decodeURIComponentSafe(String(url ?? ''))
  const tries = [/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/, /@(-?\d+\.\d+),(-?\d+\.\d+)/, /[?&](?:q|ll|query|destination)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/]
  for (const re of tries) {
    const m = s.match(re)
    if (m) {
      const lat = Number(m[1])
      const lng = Number(m[2])
      if (validCoords(lat, lng)) return { lat, lng }
    }
  }
  return null
}

export function validCoords(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)
}

export function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '))
  } catch {
    return s
  }
}

let queue = Promise.resolve()
let lastAsk = 0

/** One Nominatim request at a time, at least 1.1 s apart. */
function throttled(fn) {
  const run = queue.then(async () => {
    const wait = lastAsk + 1100 - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    lastAsk = Date.now()
    return fn()
  })
  queue = run.catch(() => {})
  return run
}

/**
 * Look a place up. Biased to Melbourne; returns { lat, lng, label } or null.
 * Never throws: a lookup that fails just leaves the place without a distance.
 */
export async function geocode(db, query) {
  const q = String(query ?? '').replace(/\s+/g, ' ').trim()
  if (q.length < 3 || geocodeBase() === 'off') return null
  const key = q.toLowerCase()
  const cached = db.prepare('SELECT lat, lng, label, created_at FROM lw_geocache WHERE query = ?').get(key)
  if (cached) {
    // A miss is retried after a week (the place may be on the map by then).
    const fresh = cached.lat !== null || Date.now() - Date.parse(`${cached.created_at}Z`) < 7 * 86400_000
    if (fresh) return cached.lat === null ? null : { lat: cached.lat, lng: cached.lng, label: cached.label }
  }
  const withCity = /melbourne|victoria|\bvic\b/i.test(q) ? q : `${q}, Melbourne, Victoria`
  const params = new URLSearchParams({ format: 'jsonv2', limit: '1', countrycodes: 'au', viewbox: MELBOURNE_VIEWBOX, q: withCity })
  let hit = null
  try {
    const rows = await throttled(async () => {
      const res = await fetch(`${geocodeBase()}/search?${params}`, {
        headers: { 'user-agent': USER_AGENT, accept: 'application/json', 'accept-language': 'en-AU' },
        signal: AbortSignal.timeout(6000),
      })
      if (!res.ok) throw new Error(`geocode ${res.status}`)
      return res.json()
    })
    const row = Array.isArray(rows) ? rows[0] : null
    if (row && validCoords(Number(row.lat), Number(row.lon))) {
      hit = { lat: Number(row.lat), lng: Number(row.lon), label: String(row.display_name ?? '').slice(0, 300) }
    }
  } catch (err) {
    console.warn(`[laneway] geocode failed: ${err.message}`)
    return null // not cached: try again next time
  }
  db.prepare(
    `INSERT INTO lw_geocache (query, lat, lng, label, created_at) VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(query) DO UPDATE SET lat = excluded.lat, lng = excluded.lng, label = excluded.label, created_at = excluded.created_at`,
  ).run(key, hit?.lat ?? null, hit?.lng ?? null, hit?.label ?? null)
  return hit
}

/** "Level 12/130 Russell St", "Level 1, 217 Russell St", "Ground Floor, 45 Derby St": the map only knows the street number. */
const withoutFloor = (address) => address.replace(/^(?:(?:level|lvl|floor|shop|suite|unit)\s*\w+|(?:ground|first|second|third|top)\s+floor|basement|rooftop)\s*[,/]\s*(?=\d)/i, '').replace(/^\d+\/(?=\d)/, '')

/** The words to look a place up by: its address, else its name and area. */
export function lookupQuery({ name, area, address: written }) {
  const address = written && withoutFloor(written)
  if (address) {
    // "12 High Street" is in many suburbs: name this one. "CBD" isn't a place the lookup knows.
    const suburb = (area ?? '').split(',')[0].trim()
    return !suburb || /^(cbd|city)$/i.test(suburb) || address.toLowerCase().includes(suburb.toLowerCase()) ? address : `${address}, ${suburb}`
  }
  return [name, area].filter(Boolean).join(', ')
}
