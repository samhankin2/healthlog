#!/usr/bin/env node
/**
 * Admin CLI. Runs against the same DATA_DIR as the server.
 *
 *   node server/cli.js stats                          overview: users, activity, AI, DB, backups
 *   node server/cli.js users                          one line per account
 *   node server/cli.js sql "SELECT * FROM meals LIMIT 5"
 *   node server/cli.js sql -                          read the query from stdin
 *   node server/cli.js sql                            interactive prompt (when stdin is a TTY)
 *   node server/cli.js backup [list | --label <why>]
 *   node server/cli.js garmin login --email <healthlog email>   one-time interactive Garmin login
 *   node server/cli.js garmin sync --email <email> [--days N]  sync now (saved tokens only)
 *   node server/cli.js garmin status
 *   node server/cli.js coros status                   COROS connection + last sync per user
 *   node server/cli.js coros sync --email <email> [--days N]   sync COROS now
 *   node server/cli.js coros dump --email <email> [--days N]   raw COROS MCP replies (for tuning the parsers)
 *   node server/cli.js coros last --email <email>     the raw replies of that user's latest sync (no COROS call)
 *   node server/cli.js bench status                   model benchmark: runs per model, meals still missing panel answers
 *   node server/cli.js bench backfill [--dry-run] [--email E] [--days N] [--limit N]   ask the panel about earlier meals
 *   node server/cli.js mcp list | mcp revoke --email <email>   MCP connector sign-ins
 *   node server/cli.js invite create --note "sam"
 *   node server/cli.js invite list
 *   node server/cli.js user create --email me@example.com --password "hunter22"
 *
 * `sql` opens the database READ-ONLY unless --write is given; --write takes a
 * backup first. Never prints password hashes or token hashes: those columns
 * are masked in every result.
 */
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { getDb, closeDb, ensureProfile, dbFile, dataDir } from './db.js'
import {
  createInvite,
  findUserByEmail,
  insertUser,
  listInvites,
  normaliseInviteCode,
  publicUser,
  validateCredentials,
} from './auth.js'
import { backupNow, listBackups } from './lib/backup.js'
import { spawnSync } from 'node:child_process'
import { garminAvailable, garminStatus, markLoggedIn, pythonBin, scriptPath, syncUser, tokensDir } from './lib/garmin.js'
import { backfillBench, backfillTargets, benchConfig } from './lib/modelBench.js'
import { isMocked, userTextFromPrompt } from './ai.js'
import { corosStatus, dumpRaw as corosDump, readLastSync as corosLastSync, syncUser as corosSync } from './lib/coros.js'
import { addEntry, findOnMap, statePayload } from './lib/bingo/store.js'
import { ensureHousehold } from './lib/planner/household.js'
import { importDraft, listNotes, replyToNote, splitOptions } from './lib/planner/meals.js'
import { rememberSections } from './lib/planner/shopping.js'
import { revokeMcpAccess } from './lib/oauth.js'

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        args[key] = next
        i++
      } else {
        args[key] = true
      }
    } else {
      args._.push(token)
    }
  }
  return args
}

function usage() {
  const lines = [
    'HealthLog admin CLI',
    '',
    '  node server/cli.js stats [--days 30]              users, activity, AI, DB size, backups',
    '  node server/cli.js users                          list accounts with activity',
    '  node server/cli.js sql "<query>" [--json] [--wide] [--write]',
    '  node server/cli.js sql -                          read the query from stdin',
    '  node server/cli.js sql                            interactive prompt (.tables, .schema, .quit)',
    '  node server/cli.js backup [--label <why>]         take a snapshot now',
    '  node server/cli.js backup list                    list snapshots',
    '  node server/cli.js garmin login --email <email>   one-time interactive Garmin login (MFA ok)',
    '  node server/cli.js garmin sync --email <email> [--days N]   sync now with saved tokens',
    '  node server/cli.js garmin status                  connection + last sync per user',
    '  node server/cli.js coros status                   COROS connection + last sync per user',
    '  node server/cli.js coros sync --email <email> [--days N]   sync COROS now',
    '  node server/cli.js coros dump --email <email> [--days N]   raw COROS MCP replies, for tuning the parsers',
    '  node server/cli.js coros last --email <email>     raw replies of the latest sync (no COROS call)',
    '  node server/cli.js bench status                   model benchmark: runs per model + meals missing panel answers',
    '  node server/cli.js bench backfill [--dry-run] [--email <email>] [--days N] [--limit N]',
    '                       [--models a,b] [--retry-failed] [--delay ms]   ask the panel about earlier meals',
    '  node server/cli.js planner import --email <email> [--dry-run] [file|-]',
    '                       load a Notes-import draft (JSON, stdin by default) into that user\'s household',
    '  node server/cli.js planner split --email <email> --meal "<name>" [--family "<section>"] [--rest "<new name>"] [--dry-run]',
    '                       turn each option of a meal into its own meal',
    '  node server/cli.js bingo add --email <email> < entries.json   put a list of entries on that account\'s bingo card',
    '  node server/cli.js planner sections --email <email> < items.json   remember shopping sections [{name, section}]',
    '  node server/cli.js planner notes [--all]          notes to Claude about meals (open ones by default)',
    '  node server/cli.js planner reply --id <note id> [--resolve] [-]   reply text from stdin',
    '  node server/cli.js mcp list                       MCP clients (Claude connectors) signed in, per account',
    '  node server/cli.js mcp revoke --email <email>     sign every MCP client out of that account',
    '  node server/cli.js invite create [--note "who"]   print a new invite code',
    '  node server/cli.js invite list                    list invite codes',
    '  node server/cli.js invite revoke --code <code>',
    '  node server/cli.js user create --email <email> --password <password>',
    '                                                    create an account without an invite',
    '',
    'sql is read-only unless --write (which takes a backup first).',
    'Env: DATA_DIR (default ./data)',
  ]
  console.log(lines.join('\n'))
}

function fail(message) {
  console.error(`error: ${message}`)
  process.exitCode = 1
}

/* ------------------------------------------------------------------ */
/* Output                                                              */
/* ------------------------------------------------------------------ */

const SECRET_COLUMNS = new Set(['password_hash', 'token_hash'])

function maskRow(row) {
  const out = {}
  for (const [k, v] of Object.entries(row)) out[k] = SECRET_COLUMNS.has(k) && v != null ? '<hidden>' : v
  return out
}

function cell(v, wide) {
  if (v === null || v === undefined) return 'NULL'
  if (v instanceof Uint8Array) return `<blob ${v.length} bytes>`
  let s = typeof v === 'number' && !Number.isInteger(v) ? String(Math.round(v * 100) / 100) : String(v)
  s = s.replace(/\s+/g, ' ')
  if (!wide && s.length > 60) s = `${s.slice(0, 57)}...`
  return s
}

/** Print rows as an aligned text table. */
function printTable(rows, { wide = false } = {}) {
  if (rows.length === 0) {
    console.log('(no rows)')
    return
  }
  const cols = Object.keys(rows[0])
  const body = rows.map((r) => cols.map((c) => cell(r[c], wide)))
  const widths = cols.map((c, i) => Math.max(c.length, ...body.map((r) => r[i].length)))
  const line = (vals) => vals.map((v, i) => v.padEnd(widths[i])).join('  ').trimEnd()
  console.log(line(cols))
  console.log(widths.map((w) => '-'.repeat(w)).join('  '))
  for (const r of body) console.log(line(r))
  console.log(`(${rows.length} row${rows.length === 1 ? '' : 's'})`)
}

function bytes(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function fileSize(file) {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

function heading(text) {
  console.log(`\n== ${text} ==`)
}

/* ------------------------------------------------------------------ */
/* Read-only access                                                    */
/* ------------------------------------------------------------------ */

function openReadOnly() {
  if (!fs.existsSync(dbFile())) throw new Error(`no database at ${dbFile()}`)
  const db = new DatabaseSync(dbFile(), { readOnly: true })
  db.exec('PRAGMA busy_timeout = 5000')
  return db
}

/* ------------------------------------------------------------------ */
/* stats                                                               */
/* ------------------------------------------------------------------ */

function cmdStats(args) {
  const days = Number.isInteger(Number(args.days)) && Number(args.days) > 0 ? Number(args.days) : 30
  const db = openReadOnly()
  const since = `-${days} days`
  try {
    let commit = null
    try {
      commit = fs.readFileSync(process.env.COMMIT_FILE || path.join(dataDir(), 'commit.txt'), 'utf8').trim()
    } catch {
      /* not deployed */
    }

    heading('Database')
    const backups = listBackups()
    console.log(`file      ${dbFile()}`)
    console.log(`size      ${bytes(fileSize(dbFile()))} (+ wal ${bytes(fileSize(`${dbFile()}-wal`))})`)
    console.log(`commit    ${commit ?? 'unknown'}`)
    console.log(
      `backups   ${backups.length}${backups[0] ? `, newest ${backups[0].file} (${bytes(backups[0].bytes)}, ${backups[0].mtime.toISOString()})` : ' - none yet'}`,
    )

    heading('Rows per table')
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
    printTable(tables.map((t) => ({ table: t.name, rows: db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get().n })))

    heading(`Activity, last ${days} days`)
    const count = (sql) => db.prepare(sql).get(since).n
    printTable([
      { what: 'meals logged', n: count("SELECT COUNT(*) AS n FROM meals WHERE created_at >= datetime('now', ?)") },
      { what: 'weigh-ins', n: count("SELECT COUNT(*) AS n FROM weight_entries WHERE created_at >= datetime('now', ?)") },
      { what: 'workouts logged', n: count("SELECT COUNT(*) AS n FROM workouts WHERE created_at >= datetime('now', ?)") },
      { what: 'chat messages', n: count("SELECT COUNT(*) AS n FROM chat_messages WHERE created_at >= datetime('now', ?)") },
      { what: 'AI analyses', n: count("SELECT COUNT(*) AS n FROM analyses WHERE created_at >= datetime('now', ?)") },
      {
        what: 'AI analyses with error',
        n: count("SELECT COUNT(*) AS n FROM analyses WHERE error IS NOT NULL AND error <> '' AND created_at >= datetime('now', ?)"),
      },
      { what: 'logins (sessions created)', n: count("SELECT COUNT(*) AS n FROM sessions WHERE created_at >= datetime('now', ?)") },
    ])

    heading(`Meals per day, last 14 days`)
    printTable(
      db
        .prepare(
          `SELECT day, COUNT(*) AS meals, ROUND(SUM(kcal)) AS kcal
             FROM meals WHERE day >= date('now', '-14 days')
            GROUP BY day ORDER BY day DESC`,
        )
        .all(),
    )

    heading(`AI models used, last ${days} days`)
    printTable(
      db
        .prepare(
          `SELECT model_a, model_b, COUNT(*) AS calls,
                  SUM(CASE WHEN error IS NOT NULL AND error <> '' THEN 1 ELSE 0 END) AS errors,
                  MAX(created_at) AS last_used
             FROM analyses WHERE created_at >= datetime('now', ?)
            GROUP BY model_a, model_b ORDER BY calls DESC`,
        )
        .all(since),
    )

    const recentErrors = db
      .prepare(
        `SELECT created_at, error FROM analyses
          WHERE error IS NOT NULL AND error <> '' ORDER BY created_at DESC LIMIT 5`,
      )
      .all()
    if (recentErrors.length) {
      heading('Most recent AI errors')
      printTable(recentErrors, { wide: true })
    }

    heading('Users')
    printTable(usersRows(db))
  } finally {
    db.close()
  }
}

function usersRows(db) {
  return db
    .prepare(
      `SELECT u.email,
              substr(u.created_at, 1, 10) AS joined,
              CASE WHEN u.disabled_at IS NULL THEN '' ELSE 'disabled' END AS status,
              (SELECT COUNT(*) FROM meals m WHERE m.user_id = u.id) AS meals,
              (SELECT COUNT(*) FROM weight_entries w WHERE w.user_id = u.id) AS weights,
              (SELECT COUNT(*) FROM foods f WHERE f.user_id = u.id) AS foods,
              (SELECT MAX(day) FROM meals m WHERE m.user_id = u.id) AS last_meal,
              (SELECT MAX(date) FROM weight_entries w WHERE w.user_id = u.id) AS last_weight,
              (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > datetime('now')) AS sessions
         FROM users u ORDER BY u.created_at`,
    )
    .all()
}

function cmdUsers() {
  const db = openReadOnly()
  try {
    printTable(usersRows(db))
  } finally {
    db.close()
  }
}

/* ------------------------------------------------------------------ */
/* sql                                                                 */
/* ------------------------------------------------------------------ */

function runQuery(db, sql, opts) {
  const stmt = db.prepare(sql)
  const rows = stmt.all().map(maskRow)
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2))
    return
  }
  // A statement that returns no columns (an UPDATE with --write) has no table.
  if (rows.length === 0 && !/^\s*(select|with|pragma|explain)/i.test(sql)) {
    console.log('ok')
    return
  }
  printTable(rows, opts)
}

function dotCommand(db, line, opts) {
  const [cmd, arg] = line.trim().split(/\s+/)
  if (cmd === '.quit' || cmd === '.exit') return 'quit'
  if (cmd === '.tables') {
    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name)
    console.log(names.join('  '))
  } else if (cmd === '.schema') {
    const rows = db
      .prepare(
        `SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
           AND (? IS NULL OR tbl_name = ?) ORDER BY type DESC, name`,
      )
      .all(arg ?? null, arg ?? null)
    console.log(rows.map((r) => `${r.sql};`).join('\n'))
  } else if (cmd === '.json') {
    opts.json = !opts.json
    console.log(`json output ${opts.json ? 'on' : 'off'}`)
  } else if (cmd === '.wide') {
    opts.wide = !opts.wide
    console.log(`wide output ${opts.wide ? 'on' : 'off'}`)
  } else {
    console.log('.tables  .schema [table]  .json  .wide  .quit')
  }
  return null
}

function repl(db, opts) {
  console.log(`HealthLog SQL (${opts.write ? 'READ-WRITE' : 'read-only'}) - ${dbFile()}`)
  console.log('End statements with ";". Try .tables, .schema meals, .quit')
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'sql> ' })
  let buffer = ''
  rl.prompt()
  return new Promise((resolve) => {
    rl.on('line', (line) => {
      if (!buffer && line.trim().startsWith('.')) {
        if (dotCommand(db, line, opts) === 'quit') {
          rl.close()
          return
        }
        rl.prompt()
        return
      }
      buffer += `${line}\n`
      if (buffer.trim().endsWith(';')) {
        try {
          runQuery(db, buffer, opts)
        } catch (err) {
          console.error(`error: ${err?.message || err}`)
        }
        buffer = ''
        rl.setPrompt('sql> ')
      } else if (buffer.trim()) {
        rl.setPrompt('...> ')
      }
      rl.prompt()
    })
    rl.on('close', resolve)
  })
}

async function cmdSql(args) {
  const opts = { json: Boolean(args.json), wide: Boolean(args.wide), write: Boolean(args.write) }
  let sql = args._[0]
  if (sql === '-') sql = fs.readFileSync(0, 'utf8')

  let db
  if (opts.write) {
    db = getDb()
    const snap = backupNow(db, { label: 'pre-sql' })
    console.error(`backup taken first: ${snap.file}`)
  } else {
    db = openReadOnly()
  }
  try {
    if (sql === undefined) {
      if (!process.stdin.isTTY) {
        fail('no query given (pass one, or "-" to read stdin)')
        return
      }
      await repl(db, opts)
      return
    }
    try {
      runQuery(db, sql, opts)
    } catch (err) {
      fail(err?.message || String(err))
    }
  } finally {
    if (!opts.write) db.close()
  }
}

/* ------------------------------------------------------------------ */
/* backup                                                              */
/* ------------------------------------------------------------------ */

function cmdBackup(action, args) {
  if (action === 'list') {
    printTable(listBackups().map((b) => ({ file: b.file, size: bytes(b.bytes), taken: b.mtime.toISOString() })))
    return
  }
  const made = backupNow(getDb(), { label: typeof args.label === 'string' ? args.label : 'manual' })
  console.log(`${made.path} (${bytes(made.bytes)})`)
}

/* ------------------------------------------------------------------ */
/* Meal planner                                                        */
/* ------------------------------------------------------------------ */

/** `bingo add`: the same entries POST /api/bingo/entries takes, as a list. Sending a listed restaurant again updates it. */
async function cmdBingo(action, args) {
  if (action !== 'add') throw new Error('usage: node server/cli.js bingo add --email <email> < entries.json')
  const db = getDb()
  const user = userByEmailArg(db, args)
  const list = JSON.parse(fs.readFileSync(0, 'utf8'))
  if (!Array.isArray(list)) throw new Error('expected a list of entries')
  console.error(`backup taken first: ${backupNow(db, { label: 'pre-bingo-add' }).file}`)
  const ids = []
  for (const body of list) {
    const id = addEntry(db, user.id, body, 'claude')
    await findOnMap(db, user.id, id)
    ids.push(id)
  }
  const now = statePayload(db, user.id).entries
  for (const id of ids) {
    const e = now.find((x) => x.id === id)
    console.log(`  ${e.kind}${e.n ? ` ${e.n}` : ''}: ${e.title}${e.kind === 'restaurant' ? `, ${e.todo ? 'not been yet' : e.day}, ${e.lat == null ? 'NOT on the map' : 'on the map'}` : `, ${e.day}`}`)
  }
}

async function cmdPlanner(action, args) {
  if (action === 'import') {
    const db = getDb()
    const user = userByEmailArg(db, args)
    const file = args._[1] // args._[0] is the action itself
    const text = !file || file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8')
    const draft = JSON.parse(text)
    const dryRun = Boolean(args['dry-run'])
    if (!dryRun) {
      const snap = backupNow(db, { label: 'pre-planner-import' })
      console.error(`backup taken first: ${snap.file}`)
    }
    const householdId = ensureHousehold(db, user)
    const stats = importDraft(db, householdId, draft, { dryRun })
    console.log(`${dryRun ? 'DRY RUN (nothing saved): ' : ''}household ${householdId}`)
    for (const [k, v] of Object.entries(stats)) if (k !== 'problems') console.log(`  ${k}: ${v}`)
    for (const p of stats.problems) console.log(`  problem: ${p}`)
    if (stats.problems.length) process.exitCode = 1
    return
  }
  if (action === 'split') {
    const db = getDb()
    const user = userByEmailArg(db, args)
    if (typeof args.meal !== 'string') throw new Error('--meal "<name>" is required')
    const dryRun = Boolean(args['dry-run'])
    if (!dryRun) console.error(`backup taken first: ${backupNow(db, { label: 'pre-planner-split' }).file}`)
    const r = splitOptions(db, ensureHousehold(db, user), args.meal, {
      family: typeof args.family === 'string' ? args.family : null,
      restName: typeof args.rest === 'string' ? args.rest : null,
      dryRun,
    })
    console.log(`${dryRun ? 'DRY RUN (nothing saved): ' : ''}split "${args.meal}"`)
    for (const name of r.created) console.log(`  new meal: ${name}`)
    console.log(`  kept as: ${r.rest}`)
    console.log(`  history moved: ${r.historyMoved}, ratings moved: ${r.ratingsMoved}, aliases moved: ${r.aliasesMoved}`)
    return
  }
  if (action === 'sections') {
    const db = getDb()
    const user = userByEmailArg(db, args)
    const items = JSON.parse(fs.readFileSync(0, 'utf8'))
    if (!Array.isArray(items)) throw new Error('stdin must be a JSON list of { name, section }')
    console.log(`remembered ${rememberSections(db, ensureHousehold(db, user), items)} item sections`)
    return
  }
  if (action === 'notes') {
    const rows = listNotes(openReadOnly(), { all: Boolean(args.all) })
    if (rows.length === 0) {
      console.log(args.all ? 'No notes yet.' : 'No open notes.')
      return
    }
    if (args.json) {
      console.log(JSON.stringify(rows, null, 2))
      return
    }
    for (const n of rows) {
      console.log(`${n.id}  [${n.meal ?? '-'}]  ${n.by_user ?? '?'}  ${n.created_at}${n.resolved_at ? '  (resolved)' : ''}`)
      console.log(`  ${n.body.replace(/\n/g, '\n  ')}`)
      if (n.reply) console.log(`  reply: ${n.reply.replace(/\n/g, '\n         ')}`)
    }
    return
  }
  if (action === 'reply') {
    if (typeof args.id !== 'string') throw new Error('--id <note id> is required')
    const text = args._[1] === '-' || !process.stdin.isTTY ? fs.readFileSync(0, 'utf8').trim() : ''
    replyToNote(getDb(), args.id, { reply: text || null, resolve: Boolean(args.resolve) })
    console.log(`note ${args.id} updated${args.resolve ? ' and resolved' : ''}`)
    return
  }
  usage()
  process.exitCode = 1
}

/* ------------------------------------------------------------------ */
/* Garmin                                                              */
/* ------------------------------------------------------------------ */

function userByEmailArg(db, args) {
  const email = typeof args.email === 'string' ? args.email.trim() : ''
  if (!email) throw new Error('--email <healthlog account email> is required')
  const user = findUserByEmail(db, email)
  if (!user) throw new Error(`no HealthLog account with email ${email}`)
  return user
}

async function cmdGarmin(action, args) {
  const db = getDb()
  if (action === 'status') {
    const users = db.prepare('SELECT id, email FROM users ORDER BY created_at').all()
    console.log(`python: ${pythonBin()} (${garminAvailable() ? 'ok' : 'missing - run deploy/garmin-setup.sh'})`)
    for (const u of users) {
      const s = garminStatus(db, u.id)
      console.log(`${u.email}  ${s.status}${s.lastSuccessAt ? `  last ok ${s.lastSuccessAt}` : ''}${s.backoffUntil ? `  paused until ${s.backoffUntil}` : ''}${s.lastError ? `  (${s.lastError.slice(0, 120)})` : ''}`)
    }
    return
  }
  if (action === 'login') {
    const user = userByEmailArg(db, args)
    if (!garminAvailable()) throw new Error(`Garmin Python environment missing at ${pythonBin()} - run deploy/garmin-setup.sh`)
    const argv = [scriptPath(), 'login', '--tokens', tokensDir(user.id)]
    if (args.force) argv.push('--force')
    // stdio inherited: the password prompt and MFA go straight to the terminal.
    const r = spawnSync(pythonBin(), argv, { stdio: 'inherit', env: { ...process.env, GARMINTOKENS: '' } })
    if (r.status !== 0) {
      fail(r.status === 4 ? 'Garmin is rate-limiting logins from this IP. Wait several hours before trying again.' : 'Garmin login did not complete.')
      return
    }
    markLoggedIn(db, user.id)
    console.log(`Connected Garmin for ${user.email}. The server syncs every few hours during the day; run "garmin sync" for a first backfill.`)
    return
  }
  if (action === 'sync') {
    const user = userByEmailArg(db, args)
    const days = args.days !== undefined ? Number(args.days) : undefined
    const result = await syncUser(db, user.id, { days, trigger: 'cli' })
    if (result.ok) console.log(`synced ${result.days} days and ${result.activities} activities (${result.from}..${result.to})`)
    else fail(`${result.error}: ${result.message}`)
    return
  }
  fail('usage: node server/cli.js garmin login|sync|status [--email <email>] [--days N] [--force]')
}

/** MCP connector access: who has Claude (or another MCP client) signed in, and sign it out. */
function cmdMcp(action, args) {
  const db = getDb()
  if (action === 'list' || !action) {
    const rows = db
      .prepare(
        `SELECT u.email, s.user_agent AS client, s.created_at AS since, s.expires_at AS expires
           FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.user_agent LIKE 'mcp:%' AND s.expires_at > datetime('now')
          ORDER BY u.email, s.created_at`,
      )
      .all()
    if (rows.length === 0) console.log('No MCP clients signed in.')
    else printTable(rows)
    return
  }
  if (action === 'revoke') {
    const user = userByEmailArg(db, args)
    const n = revokeMcpAccess(db, user.id)
    console.log(`signed ${user.email} out of MCP: ${n} session${n === 1 ? '' : 's'} ended, refresh tokens dropped`)
    return
  }
  fail('usage: node server/cli.js mcp list | mcp revoke --email <email>')
}

async function cmdCoros(action, args) {
  const db = getDb()
  if (action === 'status') {
    for (const u of db.prepare('SELECT id, email FROM users ORDER BY created_at').all()) {
      const s = corosStatus(db, u.id)
      console.log(`${u.email}  ${s.status}${s.lastSuccessAt ? `  last ok ${s.lastSuccessAt}` : ''}${s.backoffUntil ? `  paused until ${s.backoffUntil}` : ''}${s.lastError ? `  (${s.lastError.slice(0, 160)})` : ''}`)
    }
    return
  }
  if (action === 'sync') {
    const user = userByEmailArg(db, args)
    const days = args.days !== undefined ? Number(args.days) : undefined
    const result = await corosSync(db, user.id, { days, trigger: 'cli' })
    if (result.ok) console.log(`synced ${result.days} days, ${result.sleep} nights, ${result.activities} activities (${result.from}..${result.to})${result.warnings?.length ? `\nskipped: ${result.warnings.join('; ')}` : ''}`)
    else fail(`${result.error}: ${result.message}`)
    return
  }
  if (action === 'dump') {
    // Read-only. Prints the user's own health data, nothing else: no tokens.
    const user = userByEmailArg(db, args)
    const days = args.days !== undefined ? Math.max(1, Math.min(7, Number(args.days) || 3)) : 3
    for (const [title, text] of await corosDump(db, user.id, { days })) console.log(`===== ${title}\n${text}\n`)
    return
  }
  if (action === 'last') {
    // Read-only, from disk. The user's own health data; no tokens are in the file.
    const user = userByEmailArg(db, args)
    const text = corosLastSync(user.id)
    if (!text) fail('no COROS sync has been recorded for this user yet')
    console.log(text)
    return
  }
  fail('usage: node server/cli.js coros status|sync|dump|last [--email <email>] [--days N]')
}

/* ------------------------------------------------------------------ */
/* Model benchmark                                                     */
/* ------------------------------------------------------------------ */

async function cmdBench(action, args) {
  const db = getDb()
  const cfg = benchConfig()
  if (action === 'status') {
    console.log(`panel: ${cfg.enabled ? cfg.models.join(', ') : 'off (AI_BENCH_MODELS=off)'}`)
    console.log(`primary: A ${cfg.modelA}, B ${cfg.modelB}${isMocked() ? '   [AI is MOCKED here - no OPENCODE_API_KEY in this environment]' : ''}`)
    printTable(db.prepare(
      `SELECT model, role, COUNT(*) AS runs, SUM(error IS NULL) AS ok, SUM(error IS NOT NULL) AS failed,
              CAST(AVG(latency_ms) AS INTEGER) AS avg_ms, MAX(created_at) AS latest
         FROM model_runs GROUP BY model, role ORDER BY role, model`,
    ).all())
    const pending = backfillTargets(db, { models: cfg.models })
    console.log(`\n${pending.length} meals are missing panel answers (${pending.reduce((n, t) => n + t.missing.length, 0)} calls). Run "bench backfill --dry-run" for details.`)
    return
  }
  if (action === 'backfill') {
    if (!cfg.enabled && !args.models) throw new Error('the panel is off (AI_BENCH_MODELS=off); pass --models a,b to choose models')
    // Without the key every answer would be the canned mock - refuse unless asked for.
    if (isMocked() && !args.mock) throw new Error('OPENCODE_API_KEY is not set (or AI_MOCK is on), so this would only record mock answers. Load the server env first, or pass --mock to do it on purpose.')
    const user = args.email ? userByEmailArg(db, args) : null
    const opts = {
      userId: user?.id ?? null,
      days: args.days !== undefined ? Math.max(1, Number(args.days) || 0) : null,
      limit: args.limit !== undefined ? Math.max(1, Number(args.limit) || 0) : null,
      models: typeof args.models === 'string' ? args.models.split(',').map((s) => s.trim()).filter(Boolean) : null,
      retryFailed: Boolean(args['retry-failed']),
      delayMs: args.delay !== undefined ? Math.max(0, Number(args.delay) || 0) : 1000,
    }
    const plan = await backfillBench(db, { ...opts, dryRun: true })
    console.log(`${plan.meals} meals, ${plan.calls} model calls${user ? ` for ${user.email}` : ''}${opts.days ? ` in the last ${opts.days} days` : ''}.`)
    if (args['dry-run'] || !plan.meals) {
      for (const t of backfillTargets(db, { ...opts, models: opts.models ?? cfg.models }).slice(0, 20)) {
        console.log(`  ${t.created_at}  ${userTextFromPrompt(t.prompt_text).slice(0, 50).padEnd(50)}  needs ${t.missing.join(', ')}`)
      }
      if (plan.meals > 20) console.log(`  … and ${plan.meals - 20} more`)
      return
    }
    const snap = backupNow(db, { label: 'pre-bench' })
    console.log(`backup: ${snap.file ?? snap}`)
    const started = Date.now()
    const result = await backfillBench(db, {
      ...opts,
      onProgress: ({ index, total, target, tally }) => {
        const text = userTextFromPrompt(target.prompt_text).slice(0, 44)
        console.log(`[${String(index).padStart(String(total).length)}/${total}] ${target.created_at.slice(0, 10)}  ${text.padEnd(44)}  ${tally.ok} ok${tally.failed ? `, ${tally.failed} failed` : ''}${tally.limited ? '  (usage limit)' : ''}`)
      },
    })
    console.log(`\ndone in ${Math.round((Date.now() - started) / 1000)} s: ${result.done}/${result.meals} meals, ${result.ok} answers, ${result.failed} failed.`)
    if (result.stoppedOnLimit) fail('Stopped: the AI usage limit was hit. Run the same command again later - it carries on where it stopped.')
    return
  }
  fail('usage: node server/cli.js bench status | bench backfill [--email <email>] [--days N] [--limit N] [--models a,b] [--retry-failed] [--delay ms] [--dry-run]')
}

async function main() {
  const [group, action] = process.argv.slice(2)
  const args = parseArgs(process.argv.slice(3))

  if (!group || group === 'help' || group === '--help' || group === '-h') {
    usage()
    return
  }

  if (group === 'stats') return cmdStats(args)
  if (group === 'users') return cmdUsers()
  if (group === 'sql') return cmdSql(args)
  if (group === 'backup') return cmdBackup(action, args)
  if (group === 'garmin') return cmdGarmin(action, args)
  if (group === 'coros') return cmdCoros(action, args)
  if (group === 'bench') return cmdBench(action, args)
  if (group === 'planner') return cmdPlanner(action, args)
  if (group === 'bingo') return cmdBingo(action, args)
  if (group === 'mcp') return cmdMcp(action, args)

  const db = getDb()

  if (group === 'invite' && action === 'create') {
    const note = typeof args.note === 'string' ? args.note : null
    const invite = createInvite(db, { note })
    process.stdout.write(`${invite.code}\n`)
    return
  }

  if (group === 'invite' && action === 'list') {
    const rows = listInvites(db)
    if (rows.length === 0) {
      console.log('No invite codes yet. Create one with: node server/cli.js invite create --note "sam"')
      return
    }
    for (const row of rows) {
      const status = row.used_by ? `used ${row.used_at ?? ''}`.trim() : 'unused'
      console.log(`${row.code}  ${status}${row.note ? `  (${row.note})` : ''}`)
    }
    return
  }

  if (group === 'invite' && action === 'revoke' && typeof args.code === 'string') {
    const code = normaliseInviteCode(args.code)
    const result = db.prepare('DELETE FROM invite_codes WHERE code = ? AND used_by IS NULL').run(code)
    if (Number(result.changes) === 0) {
      fail(`no unused invite with code ${code}`)
      return
    }
    console.log(`revoked ${code}`)
    return
  }

  if (group === 'user' && action === 'create') {
    const password = typeof args.password === 'string' ? args.password : ''
    const email = typeof args.email === 'string' ? args.email : ''
    try {
      validateCredentials(email, password)
      if (findUserByEmail(db, email)) {
        fail('that email is already registered')
        return
      }
      const user = insertUser(db, { email: email.trim(), password })
      ensureProfile(db, user.id)
      console.log(`created user ${publicUser(user).email} (${user.id})`)
    } catch (err) {
      fail(err?.message || String(err))
    }
    return
  }

  usage()
  process.exitCode = 1
}

try {
  await main()
} catch (err) {
  fail(err?.message || String(err))
} finally {
  closeDb()
}
