/**
 * Laneway: reading a shared link into a draft — SPEC §6 "Laneway".
 *
 * - `fetchPage`: one public web page. The link is typed by a person, so the
 *   server must not be talked into fetching something only it can reach: every
 *   hop's host is resolved and refused unless all its addresses are public, and
 *   the connection uses the very addresses that were checked.
 * - `readPage`: what a page says about itself: its schema.org data, then its
 *   preview tags. Pure, no network.
 * - `unfurl`: all of it, into one draft the person checks before saving. No AI:
 *   a link that needs more than the page says goes in Claude's box (box.js).
 */
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import zlib from 'node:zlib'
import { coordsFromUrl, decodeURIComponentSafe, validCoords } from './geo.js'

const TZ = 'Australia/Melbourne'
const MAX_HTML = 2_000_000
const PAGE_MS = 9000

/* ---------- guessing the type ---------- */

const EVENT_WORDS = /\b(festival|market night|night market|gig|concert|tickets?|exhibition|triennial|screening|cinema|film|show|season|launch|fireworks|match|test|grand final|comedy|theatre|theater|opening|pop[- ]?up|live music|jazz|dj|parade|on now|this weekend)\b/i
const FOOD_WORDS = /\b(eat|eats|food|restaurant|ristorante|cafe|café|caffe|coffee|espresso|roasters?|bakery|bakehouse|patisserie|pasticceria|croissant(erie)?|pizza|pizzeria|pasta|ramen|pho|dumplings?|bao|buns?|burgers?|tacos?|taqueria|sushi|izakaya|bar|wine|cocktails?|beer|brewery|pub|spritz|gelato|gelateria|ice cream|creamery|soft serve|cakes?|dessert|donuts?|brunch|lunch|dinner|breakfast|menu|chef|kitchen|eatery|canteen|diner|trattoria|osteria|bistro|brasserie|hoppers?|curry|noodles?|bbq|grill|yum cha|banquet|deli|sandwich|bagels?)\b/i
const DRINK_WORDS = /\b(bar|wine bar|cocktails?|rooftop|pub|brewery|spritz|happy hour|beer garden|taproom|negroni)\b/i
const NOT_A_BAR = /\b(restaurants?|dinner|lunch|bakery|cafe|café|espresso|coffee|pasta|noodles?|sushi|salad)\b/i

export function guessCat(text) {
  const s = String(text ?? '')
  if (EVENT_WORDS.test(s)) return 'event'
  if (FOOD_WORDS.test(s)) return DRINK_WORDS.test(s) && !NOT_A_BAR.test(s) ? 'bar' : 'food'
  return 'activity'
}

/* ---------- fetching a page, public addresses only ---------- */

const PRIVATE = new net.BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) PRIVATE.addSubnet(address, bits, 'ipv4')
// IPv6 is only public inside 2000::/3; these parts of it carry or stand for other addresses.
const GLOBAL6 = new net.BlockList()
GLOBAL6.addSubnet('2000::', 3, 'ipv6')
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) PRIVATE.addSubnet(address, bits, 'ipv6')

export function isPublicAddress(address) {
  const v = net.isIP(address)
  if (v === 4) return !PRIVATE.check(address, 'ipv4')
  return v === 6 && GLOBAL6.check(address, 'ipv6') && !PRIVATE.check(address, 'ipv6')
}

/** dns.lookup for http(s).request: the addresses it hands back are the ones connected to. */
function publicLookup(hostname, options, done) {
  dns.lookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return done(err)
    if (!found.length || !found.every((a) => isPublicAddress(a.address))) return done(new Error(`${hostname} is not a public address`))
    return options.all ? done(null, found) : done(null, found[0].address, found[0].family)
  })
}

/** An ordinary web link: http(s), its usual port, a name rather than a number. */
export function fetchable(url) {
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') && !url.port && !url.username && !url.password &&
    !net.isIP(url.hostname.replace(/^\[|\]$/g, '')) && url.hostname.includes('.')
  )
}

function get(url, signal) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        lookup: publicLookup,
        signal,
        agent: false,
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; HealthLog-Laneway/1.0)', accept: 'text/html,application/xhtml+xml', 'accept-language': 'en-AU,en', 'accept-encoding': 'gzip, br' },
      },
      resolve,
    )
    req.on('error', reject)
    req.end()
  })
}

async function readHtml(res) {
  const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase()
  const unzip = encoding === 'gzip' ? zlib.createGunzip() : encoding === 'br' ? zlib.createBrotliDecompress() : null
  if (unzip) res.on('error', (err) => unzip.destroy(err))
  const body = unzip ? res.pipe(unzip) : res
  const chunks = []
  let size = 0
  for await (const chunk of body) {
    chunks.push(chunk)
    size += chunk.length
    if (size >= MAX_HTML) break // the useful parts are near the top
  }
  res.destroy()
  const charset = /charset=["']?([\w-]+)/i.exec(res.headers['content-type'] ?? '')?.[1]
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(Buffer.concat(chunks))
  } catch {
    return Buffer.concat(chunks).toString('utf8')
  }
}

/** A page, following up to five redirects. { url, html, status }; html is '' when it isn't ours to read. */
export async function fetchPage(start) {
  let url = new URL(start)
  const signal = AbortSignal.timeout(PAGE_MS)
  for (let hop = 0; hop < 6 && fetchable(url); hop++) {
    const res = await get(url, signal)
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.destroy()
      url = new URL(res.headers.location, url)
      continue
    }
    const good = res.statusCode < 300 && /html/i.test(res.headers['content-type'] ?? '')
    if (!good) res.destroy()
    return { url: url.toString(), html: good ? await readHtml(res) : '', status: res.statusCode }
  }
  return { url: url.toString(), html: '', status: 0 }
}

/* ---------- what a page says about itself ---------- */

const NAMED = { nbsp: ' ', quot: '"', apos: "'", lt: '<', gt: '>', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', bull: '•', eacute: 'é', egrave: 'è', lrm: '', amp: '&' }
const codePoint = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '')
const decodeEntities = (s) =>
  String(s ?? '').replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (all, hex, dec, name) =>
    hex ? codePoint(parseInt(hex, 16)) : dec ? codePoint(Number(dec)) : (NAMED[name.toLowerCase()] ?? all))
const clean = (s, max) => decodeEntities(String(s ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, max) || null
const list = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v])

function meta(html, ...props) {
  for (const prop of props) {
    const tag = html.match(new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${prop}["'][^>]*>`, 'i'))?.[0]
    const content = tag?.match(/content="([^"]*)"/i)?.[1] ?? tag?.match(/content='([^']*)'/i)?.[1]
    if (content?.trim()) return decodeEntities(content).trim()
  }
  return null
}

/** Every thing described in the page's JSON-LD. Lists are left alone: they are about other pages. */
function described(html) {
  const out = []
  const walk = (v) => {
    for (const x of list(v)) {
      if (!x || typeof x !== 'object') continue
      if (x['@type']) out.push(x)
      walk(x['@graph'])
      walk(x.mainEntity)
    }
  }
  for (const [, body] of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      walk(JSON.parse(body.replace(/\/\*\s*(?:<!\[CDATA\[|\]\]>)\s*\*\//g, '').replace(/[\u0000-\u001f]+/g, ' ')))
    } catch {
      /* not valid JSON: the page still has its preview tags */
    }
  }
  return out
}

const KINDS = [
  ['film', /^Movie$/],
  ['event', /(Event|Festival)$/],
  ['bar', /^(BarOrPub|NightClub|Brewery|Winery|Distillery)$/],
  ['food', /^(Restaurant|FoodEstablishment|CafeOrCoffeeShop|Bakery|FastFoodRestaurant|IceCreamShop)$/],
  ['activity', /^(TouristAttraction|Park|Museum|ArtGallery|Zoo|Aquarium|Beach|AmusementPark|LandmarksOrHistoricalBuildings|Mountain|Waterfall|Campground|BowlingAlley|GolfCourse|StadiumOrArena|SportsActivityLocation|TouristTrip|DaySpa|PerformingArtsTheater)$/],
  ['place', /^(LocalBusiness|Place|EntertainmentBusiness|Store|Hotel|LodgingBusiness|CivicStructure)$/],
  ['thing', /^(Product|Service|Course)$/],
]
const kindOf = (node) => KINDS.findIndex(([, re]) => list(node['@type']).some((t) => re.test(String(t).replace(/^.*[/:]/, ''))))

/** The thing the page is about: the most telling type; of several events, only if they are one event's dates. */
function subject(nodes, today) {
  const ranked = nodes.map((node) => ({ node, k: kindOf(node) })).filter((x) => x.k >= 0).sort((a, b) => a.k - b.k)
  if (!ranked.length) return null
  const kind = KINDS[ranked[0].k][0]
  const all = ranked.filter((x) => x.k === ranked[0].k).map((x) => x.node)
  if (new Set(all.map((n) => clean(n.name, 200))).size > 1) return null // a page of many things
  const coming = all.filter((n) => (moment(n.endDate ?? n.startDate)?.date ?? '') >= today).sort((a, b) => String(a.startDate).localeCompare(String(b.startDate)))
  return { kind, node: coming[0] ?? all[0] }
}

/** "2027-02-06T19:30:00+11:00" -> that day and time in Melbourne. */
function moment(v) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?/.exec(String(v ?? ''))
  if (!m || Number.isNaN(Date.parse(`${m[1]}T00:00:00Z`))) return null
  if (!m[2]) return { date: m[1], time: null }
  const at = m[3] ? new Date(`${m[1]}T${m[2]}:00${m[3] === 'Z' || m[3].includes(':') ? m[3] : `${m[3].slice(0, 3)}:${m[3].slice(3)}`}`) : null
  if (!at || Number.isNaN(at.getTime())) return { date: m[1], time: m[2] }
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` }
}

const money = (n, currency) => {
  if (n === 0) return 'Free'
  const amount = n.toFixed(2).replace(/\.00$/, '')
  return !currency || currency === 'AUD' ? `$${amount}` : `${currency} ${amount}`
}

/** "$39", "$39 to $65", "Free", "$$". */
function priceOf(node) {
  const seen = []
  let currency = ''
  const walk = (o) => {
    for (const x of list(o)) {
      if (!x || typeof x !== 'object') continue
      currency ||= String(x.priceCurrency ?? '').toUpperCase().slice(0, 3)
      for (const key of ['price', 'lowPrice', 'highPrice']) {
        const n = typeof x[key] === 'number' ? x[key] : /^\s*\$?\s*\d/.test(x[key] ?? '') ? Number(String(x[key]).replace(/[$,\s]/g, '')) : NaN
        if (Number.isFinite(n) && n >= 0) seen.push(n)
      }
      walk(x.offers)
      walk(x.priceSpecification)
    }
  }
  walk(node.offers)
  if (seen.length) {
    const [low, high] = [Math.min(...seen), Math.max(...seen)]
    return low === high ? money(low, currency) : `${money(low, currency)} to ${money(high, currency)}`
  }
  if (node.isAccessibleForFree === true || /^true$/i.test(node.isAccessibleForFree ?? '')) return 'Free'
  return clean(node.priceRange, 40)
}

const DAY_NAMES = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su']
const dayIndex = (s) => DAY_NAMES.indexOf(String(s ?? '').replace(/^.*[/#]/, '').slice(0, 2).toLowerCase())

/** The weekdays a place opens, from either of schema.org's two ways of writing hours. Every day: []. */
function openDays(node) {
  const days = new Set()
  for (const spec of list(node.openingHoursSpecification)) {
    if (!spec || typeof spec !== 'object' || (spec.opens && spec.opens === spec.closes)) continue // "00:00 to 00:00" is closed
    for (const d of list(spec.dayOfWeek)) if (dayIndex(d) >= 0) days.add(dayIndex(d))
  }
  for (const line of list(node.openingHours)) {
    for (const [, a, b] of String(line).matchAll(/\b(Mo|Tu|We|Th|Fr|Sa|Su)[a-z]*\b(?:\s*[-–]\s*(Mo|Tu|We|Th|Fr|Sa|Su)[a-z]*\b)?/gi)) {
      for (let i = dayIndex(a); ; i = (i + 1) % 7) {
        days.add(i)
        if (!b || i === dayIndex(b)) break
      }
    }
  }
  return days.size < 7 ? [...days].sort() : []
}

/** "Mon 12:00 to 22:00, Tue 12:00 to 22:00": the hours as the page gives them. */
function hoursLine(node) {
  const written = list(node.openingHours).map((l) => clean(l, 80)).filter(Boolean)
  if (written.length) return written.join(', ').slice(0, 300)
  const hm = (t) => String(t ?? '').slice(0, 5)
  return list(node.openingHoursSpecification)
    .filter((h) => h?.opens && h.closes && h.opens !== h.closes)
    .map((h) => `${list(h.dayOfWeek).map((d) => String(d).replace(/^.*[/#]/, '').slice(0, 3)).join(', ')} ${hm(h.opens)} to ${hm(h.closes)}`.trim())
    .join('; ')
    .slice(0, 300)
}

function addressOf(v) {
  const a = list(v)[0]
  if (!a) return {}
  if (typeof a === 'string') return { address: clean(a, 200) }
  const street = clean(a.streetAddress, 160)
  const area = clean(a.addressLocality, 80)
  return { address: street ? [street, area && !street.toLowerCase().includes(area.toLowerCase()) ? area : null].filter(Boolean).join(', ') : null, area: /^melbourne$/i.test(area ?? '') ? 'CBD' : area }
}

/** "Tipo 00 | Italian Restaurant | Broadsheet" -> "Tipo 00" */
function shortTitle(title, site) {
  const parts = String(title ?? '').split(/\s+[|•·–—-]\s+/).map((p) => p.trim()).filter(Boolean)
  const first = parts.find((p) => !/^(home|homepage|welcome)$/i.test(p)) ?? site
  return first?.slice(0, 120) || null
}

/** What a page says, as draft fields. `today` (YYYY-MM-DD) tells a date that is over from one to come. */
export function readPage(html, today) {
  const out = { more: [], title: null }
  const ogTitle = meta(html, 'og:title', 'twitter:title')
  const title = ogTitle ?? clean(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1], 200)
  out.title = title
  out.name = shortTitle(title, meta(html, 'og:site_name'))
  out.caption = clean(meta(html, 'og:description', 'description', 'twitter:description'), 600)
  const amount = meta(html, 'product:price:amount', 'og:price:amount')
  if (amount && Number(amount) >= 0) out.price = money(Number(amount), meta(html, 'product:price:currency', 'og:price:currency')?.toUpperCase())

  const about = subject(described(html), today)
  if (about?.kind === 'film' || (!about && meta(html, 'og:type') === 'video.movie')) {
    const node = about?.node ?? {}
    const named = /^(.*?)\s*\((\d{4})\)/.exec(ogTitle ?? '')
    const year = Number(named?.[2] ?? /\d{4}/.exec(String(node.datePublished ?? node.dateCreated ?? list(node.releasedEvent)[0]?.startDate ?? ''))?.[0])
    out.film = { title: clean(node.name, 160) ?? named?.[1] ?? out.name, year: year || null }
    out.name = out.film.title
    out.caption = clean(node.description, 600) ?? out.caption
    return out
  }
  if (!about) return out

  const { kind, node } = about
  out.cat = ['event', 'bar', 'food', 'activity'].includes(kind) ? kind : null
  out.name = clean(node.name, 120) ?? out.name
  out.caption = clean(node.description, 600) ?? out.caption
  out.price = priceOf(node) ?? out.price
  const venue = kind === 'event' ? (list(node.location).find((l) => l && typeof l === 'object') ?? {}) : node
  Object.assign(out, addressOf(venue.address ?? (kind === 'event' && typeof node.location === 'string' ? node.location : null)))
  const lat = Number(venue.geo?.latitude ?? NaN)
  const lng = Number(venue.geo?.longitude ?? NaN)
  if (validCoords(lat, lng)) Object.assign(out, { lat, lng })
  if (kind === 'event') {
    if (clean(venue.name, 80)) out.more.push(`At ${clean(venue.name, 80)}`)
    const from = moment(node.startDate)
    const to = moment(node.endDate)
    if (from && from.date >= today) Object.assign(out, { eventDate: from.date, eventTime: from.time })
    if (to && to.date >= today && to.date !== from?.date) out.more.push(`On until ${niceDate(to.date)}`)
  } else {
    out.days = openDays(node)
    const hours = hoursLine(node)
    if (hours) out.more.push(`Open ${hours}`)
    out.tags = list(node.servesCuisine).flatMap((c) => String(c).split(/[,/]/)).map((c) => clean(c, 30)).filter(Boolean).slice(0, 3)
  }
  return out
}

const niceDate = (d) => new Intl.DateTimeFormat('en-AU', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${d}T00:00:00Z`))

/** The page's words, without its menus, scripts and markup. */
export function pageWords(html) {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|svg|template|nav|footer|head)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<\/(p|div|li|h\d|tr|section|article)>|<br\s*\/?>/gi, '\n')
      .replace(/<[^>]*>/g, ' '),
  )
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim()
}

/**
 * A price in plain words ("Tickets from $25"), only when it is the one amount
 * on the page: among several there is no telling which is the one to pay, and
 * "free" is as often about children or parking.
 */
export function priceInWords(words) {
  if (new Set(words.match(/\$\s?\d[\d,]*(?:\.\d{2})?/g)).size !== 1) return null
  const m = /\b(from|tickets?|entry|admission|adults?|costs?|price|general)\b[^$\n]{0,30}\$\s?(\d{1,4}(?:\.\d{2})?)(?![\d,])/i.exec(words)
  return m ? `${/\bfrom\b/i.test(m[0]) ? 'From ' : ''}$${m[2].replace(/\.00$/, '')}` : null
}

/* ---------- a shared or pasted link ---------- */

/** A Maps "place" URL's name: /maps/place/Tipo+00/@-37.81,... */
function nameFromMapsUrl(url) {
  const m = String(url).match(/\/maps\/place\/([^/@?]+)/)
  if (!m) return null
  const parts = decodeURIComponentSafe(m[1]).split(',').map((p) => p.trim())
  return { name: parts[0] || null, address: parts.length > 1 ? parts.slice(1).join(', ') : null }
}

/** Fill only what is still blank. */
function fill(draft, from, keys) {
  for (const k of keys) if ((draft[k] === null || draft[k] === undefined || draft[k]?.length === 0) && from[k] !== undefined && from[k] !== null) draft[k] = from[k]
}

const parseUrl = (s) => {
  try {
    return s ? new URL(s) : null
  } catch {
    return null
  }
}

/**
 * A draft from a shared link and/or the text that came with it. `read` says
 * how it went: page (got the page), blocked (the site answered with a no, or
 * not at all), none (no link to read, or not one to fetch). Instagram often
 * answers with a login page; then the draft is what the share text said.
 */
export async function unfurl(rawUrl, text = '', { today, load = fetchPage }) {
  const draft = {
    url: null, name: null, area: null, address: null, caption: null, handle: null, lat: null, lng: null, cat: null, source: 'link',
    price: null, days: [], tags: [], eventDate: null, eventTime: null, more: [], film: null, read: 'none',
  }
  const shareText = String(text ?? '').trim()
  const parsed = parseUrl(String(rawUrl ?? '').trim() || shareText.match(/https?:\/\/\S+/)?.[0])
  let words = ''
  let hints = '' // the page's headline and its address, such as /melbourne/restaurants/tipo-00
  if (parsed) {
    draft.url = parsed.toString()
    const isInsta = /(^|\.)instagram\.com$/i.test(parsed.hostname)
    const isMaps = /(^|\.)goo\.gl$/i.test(parsed.hostname) || (/(^|\.)google\.[a-z.]+$/i.test(parsed.hostname) && /^\/maps|^maps\./.test(parsed.hostname.startsWith('maps.') ? 'maps.' : parsed.pathname))
    draft.source = isInsta ? 'instagram' : isMaps ? 'maps' : 'link'
    let page = { url: draft.url, html: '' }
    if (fetchable(parsed)) {
      draft.read = 'blocked'
      try {
        page = await load(parsed)
        if (page.html) draft.read = 'page'
      } catch (err) {
        console.warn(`[laneway] could not read a link on ${parsed.hostname}: ${err.message}`)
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
    if (isInsta) {
      const title = meta(page.html, 'og:title')
      const desc = meta(page.html, 'og:description')
      // og:description: '123 likes, 4 comments - lanewayeats on December 1, 2026: "Queue moves fast..."'
      const m = desc?.match(/-\s*([\w.]+)\s+on\s+[^:]+:\s*"?([\s\S]*?)"?\s*$/)
      if (m) {
        draft.handle = `@${m[1]}`
        draft.caption = m[2].trim().slice(0, 600)
      } else if (desc && !/log in|sign up|\bfollowers\b/i.test(desc)) {
        draft.caption = desc.slice(0, 600)
      }
      const who = title?.match(/^(.+?) on Instagram/i)?.[1]
      if (!draft.handle && who) draft.handle = who.startsWith('@') ? who : `@${who}`
      if (!draft.handle) {
        const user = parsed.pathname.match(/^\/([\w.]+)\/?$/)?.[1]
        if (user && !['p', 'reel', 'reels', 'stories', 'explore'].includes(user)) draft.handle = `@${user}`
      }
    } else if (page.html && !isMaps) {
      const said = readPage(page.html, today)
      hints = `${said.title ?? ''} ${parsed.pathname.replace(/[^a-z]+/gi, ' ')}`
      fill(draft, said, ['name', 'caption', 'price', 'cat', 'address', 'area', 'lat', 'lng', 'days', 'tags', 'eventDate', 'eventTime', 'film', 'more'])
      words = pageWords(page.html)
    }
  }
  // Share text without the link: the person's own words or the caption.
  const said = shareText.replace(/https?:\/\/\S+/g, '').trim()
  if (said && !draft.caption) draft.caption = said.slice(0, 600)
  if (!draft.name && said && said.length <= 80 && !/\n/.test(said)) draft.name = said

  draft.price ??= priceInWords([draft.caption, words].filter(Boolean).join('\n'))
  if (!draft.name && draft.caption) {
    // First line or sentence of the caption, as a starting point to edit.
    const first = draft.caption.split(/\n|(?<=[.!?])\s/)[0].replace(/[#@][\w.]+/g, '').trim()
    if (first) draft.name = first.slice(0, 80)
  }
  draft.cat ??= draft.eventDate ? 'event' : guessCat([draft.name, draft.caption, hints].filter(Boolean).join(' '))
  return draft
}
