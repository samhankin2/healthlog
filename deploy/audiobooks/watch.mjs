// Watch add-on: sits between Audiobookshelf (ABS) and the Connect IQ app
// "Audiobooks Green". No dependencies, no accounts of its own.
//
// A Garmin watch plays one file at a time, shows the position inside that file
// and knows nothing about chapters. So the app is told that a book has one file
// per chapter, and each "file" is cut from the untouched original when the watch
// downloads it. The library is mounted read-only. Cut chapters live in a cache
// and are deleted once sent.
//
// The app has two addresses, "server" and "proxy" (its helper for things a watch
// cannot do). Both point here, so nothing goes through the app developer's
// server. ABS checks the watch's key on every request.

import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const ABS = (process.env.ABS_URL || 'http://127.0.0.1:13378').replace(/\/+$/, '');
const PORT = Number(process.env.PORT || 8081);
const CACHE = process.env.CACHE_DIR || '/cache';
// auto: keep the book's own audio when a watch can play it, else convert to m4a.
// m4a / mp3: always convert.
const AUDIO = process.env.WATCH_AUDIO || 'auto';
const PAGE = 30;                       // the app's own page size
const AHEAD = 3;                       // chapters prepared before they are asked for
const KEEP_MS = 72 * 60 * 60 * 1000;   // unsent chapters, for the next sync
const WAIT_MS = 25 * 1000;             // a watch drops a request after about 30 s
const FINISHED_WITHIN_S = 10;

const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);
const fault = (status, message) => Object.assign(new Error(message), { status });

// ------------------------------------------------------------------- chapters

// Whole-second boundaries: the app drops the fraction of each file's length when
// it adds them up, so anything finer would drift further off with every chapter.
// Rounding down replays a moment rather than clipping the first word.
export function planChapters(chapters, total) {
  const end = Math.floor(total);
  const starts = [];
  for (const c of [...(chapters || [])].sort((a, b) => a.start - b.start)) {
    const start = starts.length ? Math.floor(c.start) : 0;
    const prev = starts[starts.length - 1];
    if (start >= end - 1 || (prev && start - prev.start < 2)) { continue; }   // slivers join their neighbour
    starts.push({ start, title: plain(c.title) });
  }
  if (!starts.length) { starts.push({ start: 0, title: 'Whole book' }); }
  return starts.map((c, i) => ({
    index: i,
    start: c.start,
    length: (starts[i + 1]?.start ?? end) - c.start,
    title: c.title || `Chapter ${i + 1}`,
  }));
}

// Typographic quotes and dashes are missing from some watch fonts.
export function plain(s) {
  return String(s ?? '').normalize('NFC').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...').replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// A Garmin bug can stop an MP3 from playing if its tags hold characters such as
// curly quotes or (c), so MP3 tags are plain ASCII.
export function ascii(s, fallback) {
  return s.normalize('NFD').replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim() || fallback;
}

export const chapterId = (c, ext) => `c${c.index}-${c.start}-${c.length}-${ext}`;
export function parseChapterId(id) {
  const m = /^c(\d{1,4})-(\d{1,7})-(\d{1,7})-(m4a|mp3)$/.exec(id || '');
  return m && { index: Number(m[1]), start: Number(m[2]), length: Number(m[3]), ext: m[4] };
}

// What the watch's chapter list shows. The app reads the format from the last
// three letters.
export function chapterFile(c, count, ext) {
  const n = String(c.index + 1).padStart(String(count).length, '0');
  return `${n} ${c.title.replace(/[\\/]/g, '-').slice(0, 40).trim()}.${ext}`;
}

// ----------------------------------------------------------------- ABS client

async function abs(path, { token, method = 'GET', body, headers } = {}) {
  let res;
  try {
    res = await fetch(ABS + path, {
      method,
      headers: { ...headers, ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) { throw fault(502, `the library did not answer: ${e.message}`); }
  if (!res.ok) { throw fault(res.status, `library: ${res.status}`); }
  return res;
}
const absJson = async (path, opts) => (await abs(path, opts)).json();

async function getBook(id, token) {
  const item = await absJson(`/api/items/${id}?expanded=1`, { token });
  if (!item.media?.audioFiles?.length) { throw fault(404, 'no audio in this book'); }
  const files = item.media.audioFiles.filter((f) => !f.exclude).sort((a, b) => a.index - b.index);
  const duration = files.reduce((s, f) => s + f.duration, 0);
  return {
    id, duration, files,
    title: plain(item.media.metadata.title) || 'Audiobook',
    author: plain(item.media.metadata.authorName) || 'Unknown author',
    plan: planChapters(item.media.chapters, duration),
  };
}

// ----------------------------------------------------------- cutting chapters

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd}: ${err.trim().slice(-300) || code}`))));
  });
}
const probe = async (file, entries) =>
  JSON.parse(await run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', entries, '-of', 'json', file]));

// An M4B with plain AAC (nearly all of them) or a book of ordinary MP3s can be
// cut without converting: about a second per chapter, and no loss of quality.
const formats = new Map();
function formatOf(book) {
  if (AUDIO !== 'auto') { return { ext: AUDIO, copy: false }; }
  const key = JSON.stringify(book.files.map((f) => [f.metadata.path, f.metadata.size, f.metadata.mtimeMs]));
  if (!formats.has(key)) {
    if (formats.size > 200) { formats.clear(); }
    formats.set(key, detectFormat(book).catch((e) => { formats.delete(key); throw e; }));
  }
  return formats.get(key);
}

async function detectFormat(book) {
  const convert = { ext: 'm4a', copy: false };
  const { codec } = book.files[0];
  if (codec !== 'mp3' && !(codec === 'aac' && book.files.length === 1)) { return convert; }
  let first;
  for (let i = 0; i < book.files.length; i += 4) {
    const found = await Promise.all(book.files.slice(i, i + 4).map((f) =>
      probe(f.metadata.path, 'stream=codec_name,profile,sample_rate,channels,bit_rate')));
    for (const { streams: [s] } of found) {
      const plays = s && s.codec_name === codec && (codec === 'mp3' || s.profile === 'LC')
        && Number(s.sample_rate) >= 22050 && Number(s.sample_rate) <= 48000 && s.channels <= 2 && Number(s.bit_rate) <= 160000;
      first ??= s;
      // Joined without converting, every file must be of one kind.
      if (!plays || s.sample_rate !== first.sample_rate || s.channels !== first.channels) { return convert; }
    }
  }
  return { ext: codec === 'mp3' ? 'mp3' : 'm4a', copy: true };
}

async function cut(book, c, out) {
  await mkdir(join(CACHE, book.id), { recursive: true });
  const tmp = `${out}.part`, list = `${out}.txt`;
  let input = ['-i', book.files[0].metadata.path];
  if (book.files.length > 1) {
    await writeFile(list, book.files.map((f) => `file '${f.metadata.path.replaceAll("'", "'\\''")}'\nduration ${f.duration}\n`).join(''));
    input = ['-f', 'concat', '-safe', '0', '-i', list];
  }
  const format = await formatOf(book);
  const copy = format.copy && format.ext === c.ext;
  const mp3 = c.ext === 'mp3';
  // The app crashes on a missing title, artist or album.
  const tags = {
    title: mp3 ? ascii(c.title, `Chapter ${c.index + 1}`) : c.title,
    album: mp3 ? ascii(book.title, 'Audiobook') : book.title,
    artist: mp3 ? ascii(book.author, 'Unknown author') : book.author,
    track: `${c.index + 1}/${book.plan.length}`,
  };
  const encode = [
    ...(copy ? ['-c:a', 'copy'] : ['-c:a', ...(mp3 ? ['libmp3lame'] : ['aac', '-aac_coder', 'fast']), '-b:a', '64k', '-ac', '1', '-ar', '44100']),
    ...(mp3 ? ['-id3v2_version', '3', '-f', 'mp3'] : ['-movflags', '+faststart', '-f', 'ipod']),
  ];
  try {
    // No "-ss 0": on joined files it drops the first second.
    await run('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...(c.start ? ['-ss', String(c.start)] : []), '-t', String(c.length), ...input,
      '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
      ...Object.entries(tags).flatMap(([k, v]) => ['-metadata', `${k}=${v}`]), ...encode, tmp]);
    const got = Number((await probe(tmp, 'format=duration')).format.duration);
    if (!(Math.abs(got - c.length) <= 0.5)) { throw new Error(`came out ${got}s long instead of ${c.length}s`); }
    await rename(tmp, out);
    log(`"${book.title}" ${c.index + 1}/${book.plan.length} ready${copy ? '' : ' (converted)'}`);
  } finally {
    await rm(tmp, { force: true });
    await rm(list, { force: true });
  }
}

// One at a time, so HealthLog keeps the processor. A chapter the watch is
// waiting for goes ahead of those prepared in advance.
const jobs = new Map();
const queue = [];
let busy = false;

async function work() {
  if (busy) { return; }
  busy = true;
  while (queue.length) {
    const job = queue.shift();
    try {
      if (!(await stat(job.out).catch(() => null))) { await cut(job.book, job.chapter, job.out); }
      job.resolve(job.out);
    } catch (e) { job.reject(e); }
    jobs.delete(job.out);
  }
  busy = false;
}

function prepare(book, chapter, urgent = false) {
  const name = createHash('sha256').update(JSON.stringify([chapter, book.title, book.author, AUDIO])).digest('hex').slice(0, 24);
  const out = join(CACHE, book.id, `${name}.${chapter.ext}`);
  let job = jobs.get(out);
  if (!job) {
    job = { out, book, chapter };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    job.promise.catch((e) => log(`"${book.title}" chapter ${chapter.index + 1} failed: ${e.message}`));
    jobs.set(out, job);
    queue.push(job);
  }
  const at = queue.indexOf(job);
  if (urgent && at > 0) { queue.unshift(...queue.splice(at, 1)); }
  work();
  return job.promise;
}
const prepareAhead = (book, from, ext, count = AHEAD) => {
  for (const c of book.plan.slice(from, from + count)) { prepare(book, { ...c, ext }).catch(() => {}); }
};
// The app asks for a book's chapter list once, just before downloading it.
// Converting can be slower than the download, so give it the longest head start.
async function prepareBook(book) {
  const { ext, copy } = await formatOf(book);
  prepareAhead(book, 0, ext, copy ? AHEAD : Infinity);
}

async function sweep() {
  for (const dir of await readdir(CACHE).catch(() => [])) {
    const names = await readdir(join(CACHE, dir)).catch(() => []);
    let left = names.length;
    for (const n of names) {
      const file = join(CACHE, dir, n);
      const s = await stat(file).catch(() => null);
      if (s && Date.now() - s.mtimeMs > KEEP_MS) { await rm(file, { force: true }); left -= 1; }
    }
    if (!left && !jobs.size) { await rm(join(CACHE, dir), { recursive: true, force: true }); }
  }
}

// ------------------------------------------------------------------ positions

// The app sends a position without saying when it was heard, and it also sends
// one when it could not read ours. Accept it only if the app has just read the
// saved position and nobody has moved it since; otherwise a slow sync could undo
// what was heard on the phone. A refused position stays on the watch and is
// sorted out at the next sync.
const lastRead = new Map();
const READ_VALID_MS = 10 * 60 * 1000;
const readKey = (token, id) => `${createHash('sha256').update(token).digest('hex')}:${id}`;

async function savedPosition(id, token) {
  try { return await absJson(`/api/me/progress/${id}`, { token }); } catch (e) {
    if (e.status === 404) { return null; }
    throw e;
  }
}

async function readPosition(id, token) {
  lastRead.delete(readKey(token, id));
  const saved = await savedPosition(id, token);
  for (const [k, v] of lastRead) { if (Date.now() - v.at > READ_VALID_MS) { lastRead.delete(k); } }
  lastRead.set(readKey(token, id), { at: Date.now(), lastUpdate: saved?.lastUpdate ?? null });
  if (!saved) { throw fault(404, 'not started'); }
  // The app ignores a position at or past the end, then sends its own older one.
  const { plan } = await getBook(id, token);
  const last = plan[plan.length - 1];
  return { currentTime: Math.min(Math.floor(saved.currentTime), last.start + last.length - 1), lastUpdate: saved.lastUpdate };
}

async function writePosition({ libraryItemId, currentTime }, token) {
  const id = needId(libraryItemId);
  if (!Number.isFinite(currentTime) || currentTime < 0) { throw fault(400, 'bad position'); }
  const read = lastRead.get(readKey(token, id));
  const saved = await savedPosition(id, token);
  if (!read || Date.now() - read.at > READ_VALID_MS || (saved?.lastUpdate ?? null) !== read.lastUpdate) {
    log(`position for ${id} not taken: the saved one is newer or was not read first`);
    return;
  }
  lastRead.delete(readKey(token, id));
  const { duration } = await getBook(id, token);
  const at = Math.min(currentTime, duration);
  await abs(`/api/me/progress/${id}`, {
    token, method: 'PATCH',
    body: { currentTime: at, duration, progress: at / duration, isFinished: duration - at <= FINISHED_WITHIN_S },
  });
}

// ----------------------------------------------------------------------- HTTP

const needId = (v) => { if (!/^[A-Za-z0-9_-]{1,64}$/.test(v || '')) { throw fault(400, 'bad id'); } return v; };
const bearer = (req) => {
  const t = /^Bearer ([A-Za-z0-9._~+/=-]{1,4096})$/.exec(req.headers.authorization || '')?.[1];
  if (!t) { throw fault(401, 'no key'); }
  return t;
};
async function readBody(req) {
  let s = '';
  for await (const d of req) { s += d; if (s.length > 65536) { throw fault(413, 'too large'); } }
  try { return JSON.parse(s) ?? {}; } catch { throw fault(400, 'bad JSON'); }
}

async function login(req, username, password) {
  const forwarded = req.headers['x-forwarded-for'];   // so ABS limits password guessing per visitor
  const { user } = await absJson('/login', {
    method: 'POST', body: { username: String(username ?? ''), password: String(password ?? '') },
    headers: forwarded && { 'x-forwarded-for': forwarded },
  });
  // Lasts an hour. ABS also returns an older kind of key that never expires, but
  // it outlives a password change, so a lost watch would keep access. For syncs
  // on pause the readme has the app use an API key, which can be deleted.
  return { accessToken: user.accessToken };
}
const playlists = async (token) =>
  (await absJson('/api/playlists', { token })).playlists.map((p) => ({ id: p.id, name: p.name }));
const playlistBooks = async (id, token) =>
  (await absJson(`/api/playlists/${needId(id)}`, { token })).items.filter((i) => i.libraryItem && !i.episodeId).map(({ libraryItem: b }) => ({
    id: b.id,
    title: plain(b.media.metadata.title) || 'Audiobook',
    author: plain(b.media.metadata.authorName ?? b.media.metadata.authors?.map((a) => a.name).join(', ')) || 'Unknown author',
  }));
async function listChapters(book) {
  const { ext } = await formatOf(book);
  return book.plan.map((c) => ({ id: chapterId(c, ext), filename: chapterFile(c, book.plan.length, ext), duration: c.length }));
}

async function sendChapter(req, res, id, fileId) {
  const token = bearer(req);
  const want = parseChapterId(fileId);
  if (!want) { throw fault(404, 'no such chapter'); }
  const [book, me] = await Promise.all([getBook(id, token), absJson('/api/me', { token })]);
  if (me.permissions?.download === false) { throw fault(403, 'this account may not download'); }
  if (want.length < 1 || want.start + want.length > book.duration + 1) { throw fault(404, 'no such chapter'); }
  // The watch keeps the lengths it was given, so they win over later edits.
  const now = book.plan.find((c) => c.start === want.start);
  let file, timer;
  try {
    const job = prepare(book, { index: want.index, start: want.start, length: want.length, title: now?.title ?? `Chapter ${want.index + 1}`, ext: want.ext }, true);
    file = await Promise.race([job, new Promise((resolve) => { timer = setTimeout(resolve, WAIT_MS); })]);
  } catch { throw fault(500, 'could not prepare this chapter'); } finally { clearTimeout(timer); }
  if (now) { prepareAhead(book, now.index + 1, want.ext); }
  // Still converting: the app moves on, and fetches this one at the next sync.
  if (!file) { throw fault(503, 'still preparing, sync again shortly'); }
  const { size } = await stat(file);
  res.writeHead(200, { 'content-type': want.ext === 'mp3' ? 'audio/mpeg' : 'audio/mp4', 'content-length': size, 'cache-control': 'no-store' });
  await pipeline(createReadStream(file), res);
  await rm(file, { force: true });
  log(`"${book.title}" ${want.index + 1}/${book.plan.length} sent, ${(size / 1e6).toFixed(1)} MB`);
}

const routes = [
  ['GET', /^\/(?:health)?$/, () => ({ ok: true })],

  // As the app expects ABS to answer, cut down to what a watch can hold.
  ['POST', /^\/login$/, async (req) => { const b = await readBody(req); return { user: await login(req, b.username, b.password) }; }],
  ['GET', /^\/api\/playlists$/, async (req) => ({ playlists: await playlists(bearer(req)) })],
  ['GET', /^\/api\/playlists\/([^/]+)$/, async (req, [id]) => ({
    items: (await playlistBooks(id, bearer(req))).map((b) => ({
      libraryItem: { id: b.id, media: { metadata: { title: b.title, authors: [{ name: b.author }] } } },
    })),
  })],
  ['GET', /^\/api\/items\/([^/]+)$/, async (req, [id]) => {
    const book = await getBook(needId(id), bearer(req));
    if (book.plan.length > PAGE) { throw fault(413, 'use the paged list'); }   // the app then asks for pages
    await prepareBook(book);
    return { media: { audioFiles: (await listChapters(book)).map((f) => ({ ino: f.id, metadata: { filename: f.filename }, duration: f.duration })) } };
  }],
  ['GET', /^\/api\/me\/progress\/([^/]+)$/, (req, [id]) => readPosition(needId(id), bearer(req))],

  // The app's helper-server requests.
  ['POST', /^\/audiobookshelf\/login$/, async (req) => { const b = await readBody(req); return login(req, b.login, b.password); }],
  ['GET', /^\/audiobookshelf\/playlists$/, (req) => playlists(bearer(req))],
  ['GET', /^\/audiobookshelf\/playlist$/, (req, _m, q) => playlistBooks(q.get('playlist_id'), bearer(req))],
  ['GET', /^\/audiobookshelf\/book$/, async (req, _m, q) => {
    const book = await getBook(needId(q.get('book_id')), bearer(req));
    const skip = Math.max(0, Number.parseInt(q.get('skip'), 10) || 0);
    if (!skip) { await prepareBook(book); }
    return { skip, limit: PAGE, total: book.plan.length, files: (await listChapters(book)).slice(skip, skip + PAGE) };
  }],
  ['POST', /^\/audiobookshelf\/set_progress$/, async (req) => {
    const token = bearer(req);
    const { items } = await readBody(req);
    if (!Array.isArray(items) || items.length > 200) { throw fault(400, 'bad items'); }
    for (const i of items) { await writePosition(i ?? {}, token); }
    return 'ok';
  }],
];

async function handle(req, res) {
  const url = new URL(req.url, 'http://watch');
  const file = /^\/api\/items\/([^/]+)\/file\/([^/]+)\/download$/.exec(url.pathname);
  if (req.method === 'GET' && file) { await sendChapter(req, res, needId(file[1]), file[2]); return; }
  const cover = /^\/api\/items\/([^/]+)\/cover$/.exec(url.pathname);
  if (req.method === 'GET' && cover) {   // the app sends no key here; ABS serves covers without one
    const width = Math.min(400, Math.max(16, Number.parseInt(url.searchParams.get('width'), 10) || 100));
    const image = await abs(`/api/items/${needId(cover[1])}/cover?width=${width}&format=jpeg`);
    const bytes = Buffer.from(await image.arrayBuffer());
    res.writeHead(200, { 'content-type': image.headers.get('content-type') || 'image/jpeg', 'content-length': bytes.length });
    res.end(bytes);
    return;
  }
  for (const [method, path, answer] of routes) {
    const m = req.method === method && path.exec(url.pathname);
    if (!m) { continue; }
    const body = await answer(req, m.slice(1), url.searchParams);
    const text = typeof body === 'string';
    res.writeHead(200, { 'content-type': text ? 'text/plain' : 'application/json', 'cache-control': 'no-store' });
    res.end(text ? body : JSON.stringify(body));
    return;
  }
  throw fault(404, 'not found');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await rm(CACHE, { recursive: true, force: true }).catch(() => {});   // a mount point stays, its contents go
  await sweep();
  setInterval(sweep, 60 * 60 * 1000).unref();
  http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    handle(req, res).then(() => { if (path !== '/health') { log(req.method, path, res.statusCode); } }, (e) => {
      log(req.method, path, e.status || 500, e.message);
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(e.status || 500, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: e.status ? e.message : 'internal error' }));
    });
  }).listen(PORT, () => log(`watch add-on on ${PORT}, library ${ABS}, audio ${AUDIO}`));
}
