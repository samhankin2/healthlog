/**
 * Letterboxd, Goodreads and Wikidata readers for the bingo card. SPEC §6 "Bingo".
 *
 * - Letterboxd: the member's public RSS feed (watch date, rating, TMDB id).
 * - Goodreads: the public shelf widget. Its RSS feeds were retired in late
 *   2026 and shelf pages need a sign-in; the widget still answers, with up to
 *   100 books and no read dates.
 * - Wikidata: a film's country of origin from its TMDB id. Needs no key.
 *
 * Nothing about the user goes out except the profile being read.
 */
const LETTERBOXD = () => process.env.LETTERBOXD_URL || 'https://letterboxd.com'
const GOODREADS = () => process.env.GOODREADS_URL || 'https://www.goodreads.com'
const WD_SPARQL = () => process.env.WIKIDATA_SPARQL_URL || 'https://query.wikidata.org/sparql'
const WD_API = () => process.env.WIKIDATA_API_URL || 'https://www.wikidata.org/w/api.php'
const UA = 'Mozilla/5.0 (compatible; bingo-card/1.0)'

export class FeedError extends Error {}

async function getText(url, { accept, limit = 3_000_000 } = {}) {
  let res
  try {
    res = await fetch(url, { headers: { 'user-agent': UA, ...(accept ? { accept } : {}) }, signal: AbortSignal.timeout(20_000) })
  } catch {
    throw new FeedError('did not answer')
  }
  if (res.status === 404) throw new FeedError('not found')
  if (!res.ok) throw new FeedError(`answered with an error (${res.status})`)
  const text = await res.text()
  if (text.length > limit) throw new FeedError('sent too much')
  return text
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
export const decode = (s) =>
  String(s ?? '')
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (all, dec, hex, name) => {
      const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : 0
      if (code) return code <= 0x10ffff ? String.fromCodePoint(code) : ''
      return NAMED[name?.toLowerCase()] ?? all
    })
    .trim()

/* ---------- profile links and names ---------- */

/** "dave", "@dave" or a letterboxd.com link -> "dave"; null when it isn't one. */
export function letterboxdName(input) {
  const s = String(input ?? '').trim()
  const m = /letterboxd\.com\/([A-Za-z0-9_]+)/i.exec(s) || /^@?([A-Za-z0-9_]{2,40})$/.exec(s)
  return m ? m[1].toLowerCase() : null
}

/** A goodreads.com profile or shelf link, or the bare number -> the user id. */
export function goodreadsId(input) {
  const s = String(input ?? '').trim()
  const m = /goodreads\.com\/(?:user\/show|review\/list|author\/show)\/(\d+)/i.exec(s) || /^(\d{1,14})(?:-[\w-]*)?$/.exec(s)
  return m ? m[1] : null
}

/* ---------- Letterboxd ---------- */

export function parseLetterboxd(xml) {
  const out = []
  for (const [, item] of String(xml).matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const tag = (name) => decode(new RegExp(`<${name}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${name}>`).exec(item)?.[1])
    const day = tag('letterboxd:watchedDate')
    const title = tag('letterboxd:filmTitle')
    // Adding a review turns letterboxd-watch-N into letterboxd-review-N: the number is the viewing.
    const id = /letterboxd-(?:watch|review)-(\d+)/.exec(tag('guid'))?.[1]
    if (!id || !title || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue // lists, or a review with no watch date
    const rating = Number(tag('letterboxd:memberRating'))
    out.push({
      key: `lb:${id}`,
      day,
      title: title.slice(0, 200),
      year: Number(tag('letterboxd:filmYear')) || null,
      rating: rating > 0 ? rating : null,
      tmdb: /^\d+$/.test(tag('tmdb:movieId')) ? tag('tmdb:movieId') : null,
      rewatch: tag('letterboxd:rewatch') === 'Yes',
    })
  }
  return out
}

export async function readLetterboxd(name) {
  const xml = await getText(`${LETTERBOXD()}/${encodeURIComponent(name)}/rss/`)
  if (!/<rss[\s>]/.test(xml)) throw new FeedError('sent something unexpected')
  return parseLetterboxd(xml)
}

/* ---------- Goodreads ---------- */

const STARS = { 'did not like it': 1, 'it was ok': 2, 'liked it': 3, 'really liked it': 4, 'it was amazing': 5 }

export function parseGoodreads(js) {
  const code = /var widget_code = '([\s\S]*?)'\s*\n\s*var /.exec(js)?.[1] ?? ''
  const html = code.replace(/\\(n|.)/g, (_, c) => (c === 'n' ? '\n' : c))
  if (/widget is not correct/i.test(html)) throw new FeedError('not found')
  if (!/gr_custom_container/.test(html)) throw new FeedError('sent something unexpected')
  const out = []
  for (const part of html.split(/<div class="gr_custom_each_container_/).slice(1)) {
    const book = /\/review\/show\/(\d+)[^>]*>([\s\S]*?)<\/a>/.exec(part)
    if (!book) continue
    out.push({
      key: `gr:${book[1]}`,
      title: decode(book[2]).slice(0, 200),
      author: decode(/\/author\/show\/[^>]*>([\s\S]*?)<\/a>/.exec(part)?.[1]).slice(0, 120) || null,
      rating: STARS[/staticStars[^>]*title="([^"]*)"/.exec(part)?.[1]] ?? null,
    })
  }
  return out
}

/** The read shelf, newest first. Two orders, because a book moved over from "want to read" keeps its old added date. */
export async function readGoodreads(id) {
  const q = 'cover_size=small&num_books=100&order=d&shelf=read&show_author=1&show_cover=0&show_rating=1&show_review=0&show_title=1&widget_id=1'
  const seen = new Map()
  for (const sort of ['date_read', 'date_updated']) {
    const js = await getText(`${GOODREADS()}/review/custom_widget/${encodeURIComponent(id)}.read?${q}&sort=${sort}`)
    for (const b of parseGoodreads(js)) if (!seen.has(b.key)) seen.set(b.key, b)
  }
  return [...seen.values()]
}

/* ---------- Wikidata: where a film is from ---------- */

/** Other names for a country -> the one the app lists, so no country counts twice. */
const TIDY = {
  "People's Republic of China": 'China', 'Kingdom of the Netherlands': 'Netherlands', 'Kingdom of Denmark': 'Denmark', 'United States of America': 'United States', USA: 'United States', UK: 'United Kingdom',
  'Republic of Ireland': 'Ireland', Turkey: 'Türkiye', 'Czech Republic': 'Czechia', 'Ivory Coast': 'Côte d’Ivoire', 'The Gambia': 'Gambia', 'The Bahamas': 'Bahamas', 'Cape Verde': 'Cabo Verde', 'East Timor': 'Timor-Leste',
  'State of Palestine': 'Palestine', 'Democratic Republic of the Congo': 'Congo, Democratic Republic', 'Republic of the Congo': 'Congo, Republic', Swaziland: 'Eswatini', Burma: 'Myanmar', Korea: 'South Korea',
}
export const tidyCountry = (name) => TIDY[name] ?? name
const qid = (uri) => String(uri ?? '').split('/').pop()

/** TMDB ids -> Map(id -> countries, the film's main one first). Ids Wikidata doesn't know are left out. */
export async function filmCountries(tmdbIds) {
  const ids = [...new Set(tmdbIds)].filter((x) => /^\d+$/.test(x)).slice(0, 60)
  if (!ids.length) return new Map()
  const query = `SELECT ?id ?film ?country ?countryLabel WHERE { VALUES ?id { ${ids.map((i) => `"${i}"`).join(' ')} } ?film wdt:P4947 ?id; wdt:P495 ?country. SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } }`
  const text = await getText(`${WD_SPARQL()}?query=${encodeURIComponent(query)}`, { accept: 'application/sparql-results+json' })
  const films = new Map()
  for (const b of JSON.parse(text).results?.bindings ?? []) {
    const f = films.get(b.id.value) ?? { film: qid(b.film.value), countries: new Map() }
    f.countries.set(qid(b.country.value), tidyCountry(b.countryLabel.value))
    films.set(b.id.value, f)
  }
  const out = new Map()
  for (const [id, f] of films) {
    let order = [...f.countries.keys()]
    if (order.length > 1) {
      // The query has no order; the item lists the main country first.
      try {
        const j = JSON.parse(await getText(`${WD_API()}?action=wbgetclaims&entity=${f.film}&property=P495&format=json`))
        const listed = (j.claims?.P495 ?? []).map((c) => c.mainsnak?.datavalue?.value?.id).filter((q) => f.countries.has(q))
        order = [...new Set([...listed, ...order])]
      } catch {
        /* any order will do */
      }
    }
    out.set(id, order.map((q) => f.countries.get(q)))
  }
  return out
}
