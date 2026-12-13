/**
 * Laneway: where things are — SPEC §6 "Laneway".
 *
 * - `coordsFromUrl`: a Google Maps link already carries the coordinates.
 * - `geocode`: an address or "name, area" looked up on OpenStreetMap's
 *   Nominatim (GEOCODE_URL; "off" turns lookups off). Its usage policy allows
 *   one request a second with an identifying User-Agent, so lookups queue one
 *   at a time and every answer (hits and misses) is cached in lw_geocache.
 * - `unfurl`: read a shared link (Instagram post, Maps link) into a draft
 *   place. Only those hosts are fetched, so a typed link cannot make the
 *   server call anything else (no SSRF into the box or the local network).
 * - `guessCat`: food / activity / event from the words, for the Type chips.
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

function decodeURIComponentSafe(s) {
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

/** The words to look a place up by: its address, else its name and area. */
export function lookupQuery({ name, area, address }) {
  if (address) return address
  return [name, area].filter(Boolean).join(', ')
}

/* ---------- guessing the type ---------- */

const EVENT_WORDS = /\b(festival|market night|night market|gig|concert|tickets?|exhibition|triennial|screening|cinema|film|show|season|launch|fireworks|match|test|grand final|comedy|theatre|theater|opening|pop[- ]?up|live music|jazz|dj|parade|on now|this weekend)\b/i
const FOOD_WORDS = /\b(eat|eats|food|restaurant|ristorante|cafe|café|caffe|coffee|espresso|roasters?|bakery|bakehouse|patisserie|pasticceria|croissant(erie)?|pizza|pizzeria|pasta|ramen|pho|dumplings?|bao|buns?|burgers?|tacos?|taqueria|sushi|izakaya|bar|wine|cocktails?|beer|brewery|pub|spritz|gelato|gelateria|ice cream|creamery|soft serve|cakes?|dessert|donuts?|brunch|lunch|dinner|breakfast|menu|chef|kitchen|eatery|canteen|diner|trattoria|osteria|bistro|brasserie|hoppers?|curry|noodles?|bbq|grill|yum cha|banquet|deli|sandwich|bagels?)\b/i
const DRINK_WORDS = /\b(bar|wine bar|cocktails?|rooftop|pub|brewery|spritz|happy hour|beer garden|taproom|negroni)\b/i

export function guessCat(text) {
  const s = String(text ?? '')
  if (EVENT_WORDS.test(s)) return 'event'
  if (FOOD_WORDS.test(s)) return 'food'
  return 'activity'
}

export function guessDrinks(text) {
  return DRINK_WORDS.test(String(text ?? '')) && !/\b(restaurant|dinner|lunch|bakery|cafe|café)\b/i.test(String(text ?? ''))
}

/* ---------- reading a shared link ---------- */

const FETCH_HOSTS = [/^(www\.)?instagram\.com$/i, /^maps\.app\.goo\.gl$/i, /^goo\.gl$/i, /^(www\.)?google\.com(\.au)?$/i, /^maps\.google\.com(\.au)?$/i]
const fetchable = (u) => (u.protocol === 'https:' || u.protocol === 'http:') && FETCH_HOSTS.some((re) => re.test(u.hostname))

const decodeEntities = (s) =>
  String(s ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')

function meta(html, prop) {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*>`, 'i')
  const tag = html.match(re)?.[0]
  const content = tag?.match(/content=["']([^"']*)["']/i)?.[1]
  return content ? decodeEntities(content).trim() : null
}

/** Fetch a page, following redirects only to allowed hosts. Returns { url, html } or null. */
async function fetchPage(start) {
  let url = new URL(start)
  for (let hop = 0; hop < 5; hop++) {
    if (!fetchable(url)) return { url: url.toString(), html: '' }
    const res = await fetch(url, {
      redirect: 'manual',
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; HealthLog-Laneway/1.0)', accept: 'text/html', 'accept-language': 'en-AU,en' },
      signal: AbortSignal.timeout(6000),
    })
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = new URL(res.headers.get('location'), url)
      continue
    }
    if (!res.ok) return { url: url.toString(), html: '' }
    const reader = res.body?.getReader()
    let html = ''
    const dec = new TextDecoder()
    while (reader && html.length < 400_000) {
      const { done, value } = await reader.read()
      if (done) break
      html += dec.decode(value, { stream: true })
    }
    reader?.cancel().catch(() => {})
    return { url: url.toString(), html }
  }
  return { url: url.toString(), html: '' }
}

/** A Maps "place" URL's name: /maps/place/Tipo+00/@-37.81,... */
function nameFromMapsUrl(url) {
  const m = String(url).match(/\/maps\/place\/([^/@?]+)/)
  if (!m) return null
  const parts = decodeURIComponentSafe(m[1]).split(',').map((p) => p.trim())
  return { name: parts[0] || null, address: parts.length > 1 ? parts.slice(1).join(', ') : null }
}

/**
 * A draft from a shared link and/or the text that came with it.
 * Instagram often answers logged-out requests with a login page; then the
 * draft is just what the share text said, and the person fills the rest in.
 */
export async function unfurl(rawUrl, text = '') {
  const draft = { url: null, name: null, area: null, address: null, caption: null, handle: null, lat: null, lng: null, cat: null, drinks: false, source: 'link' }
  const shareText = String(text ?? '').trim()
  const urlInText = shareText.match(/https?:\/\/\S+/)?.[0]
  const given = String(rawUrl ?? '').trim() || urlInText || ''
  let parsed = null
  try {
    parsed = given ? new URL(given) : null
  } catch {
    parsed = null
  }
  if (parsed) {
    draft.url = parsed.toString()
    const isInsta = /instagram\.com$/i.test(parsed.hostname)
    draft.source = isInsta ? 'instagram' : /goo\.gl|google\./i.test(parsed.hostname) ? 'maps' : 'link'
    let page = { url: draft.url, html: '' }
    if (fetchable(parsed)) {
      try {
        page = (await fetchPage(parsed)) ?? page
      } catch (err) {
        console.warn(`[laneway] unfurl failed: ${err.message}`)
      }
    }
    const coords = coordsFromUrl(page.url) ?? coordsFromUrl(draft.url)
    if (coords) Object.assign(draft, coords)
    const fromMaps = nameFromMapsUrl(page.url) ?? nameFromMapsUrl(draft.url)
    if (fromMaps) {
      draft.name = fromMaps.name
      draft.address = fromMaps.address
      // "299 Lygon St, Carlton VIC 3053, Australia" -> area "Carlton"
      const suburb = fromMaps.address?.split(',').map((p) => p.replace(/\b(VIC|Victoria|Australia|\d{4})\b/gi, '').trim()).filter(Boolean)
      if (suburb && suburb.length > 1) draft.area = suburb[suburb.length - 1]
    }
    if (page.html) {
      const title = meta(page.html, 'og:title')
      const desc = meta(page.html, 'og:description')
      if (isInsta) {
        // og:description: '123 likes, 4 comments - lanewayeats on December 1, 2026: "Queue moves fast..."'
        const m = desc?.match(/-\s*([\w.]+)\s+on\s+[^:]+:\s*"?([\s\S]*?)"?\s*$/)
        if (m) {
          draft.handle = `@${m[1]}`
          draft.caption = m[2].trim().slice(0, 600)
        } else if (desc && !/log in|sign up/i.test(desc)) {
          draft.caption = desc.slice(0, 600)
        }
        const who = title?.match(/^(.+?) on Instagram/i)?.[1]
        if (!draft.handle && who) draft.handle = who.startsWith('@') ? who : `@${who}`
      } else if (!draft.name && title) {
        draft.name = title.replace(/\s*[-·|]\s*Google Maps\s*$/i, '').slice(0, 120)
      }
    }
    if (isInsta && !draft.handle) {
      const user = parsed.pathname.match(/^\/([\w.]+)\/?$/)?.[1]
      if (user && !['p', 'reel', 'reels', 'stories', 'explore'].includes(user)) draft.handle = `@${user}`
    }
  }
  // Share text without the link: the person's own words or the caption.
  const words = shareText.replace(/https?:\/\/\S+/g, '').trim()
  if (words && !draft.caption) draft.caption = words.slice(0, 600)
  if (!draft.name && words && words.length <= 80 && !/\n/.test(words)) draft.name = words
  if (!draft.name && draft.caption) {
    // First line or sentence of the caption, as a starting point to edit.
    const first = draft.caption.split(/\n|(?<=[.!?])\s/)[0].replace(/[#@][\w.]+/g, '').trim()
    if (first) draft.name = first.slice(0, 80)
  }
  const all = [draft.name, draft.caption].filter(Boolean).join(' ')
  draft.cat = guessCat(all)
  draft.drinks = draft.cat === 'food' && guessDrinks(all)
  return draft
}
