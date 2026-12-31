#!/usr/bin/env node
/** Snapshot retention: deploy and pre-write snapshots never push the daily ones out.   node qa/backup-test.mjs */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'healthlog-backup-qa-'))
process.env.DATA_DIR = dataDir
process.env.BACKUP_KEEP = '3'
const { backupDir, backupNow, listBackups } = await import('../server/lib/backup.js')

let pass = 0
let fail = 0
const eq = (name, a, b) => {
  const good = JSON.stringify(a) === JSON.stringify(b)
  good ? pass++ : fail++
  console.log(`${good ? 'PASS' : 'FAIL'}  ${name}${good ? '' : ` — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`}`)
}

fs.mkdirSync(backupDir(), { recursive: true })
const seed = (day, label = '') => {
  const file = `healthlog-202612${day}T000000Z${label}.db`
  fs.writeFileSync(path.join(backupDir(), file), 'x')
  const at = new Date(`2026-12-${day}T00:00:00Z`)
  fs.utimesSync(path.join(backupDir(), file), at, at)
  return file
}
seed('01')
const daily = [seed('02'), seed('03'), seed('04')]
seed('05', '-pre-sql')
const labelled = [seed('06', '-pre-deploy'), seed('07', '-manual')]

const db = new DatabaseSync(':memory:')
db.exec('CREATE TABLE t (n); INSERT INTO t VALUES (7)')
const made = backupNow(db, { label: 'pre-deploy' })
db.close()

const kept = listBackups().map((b) => b.file)
eq('newest three daily snapshots kept', kept.filter((f) => daily.includes(f)).sort(), daily)
eq('oldest daily pruned', kept.includes('healthlog-20261201T000000Z.db'), false)
eq('newest three labelled kept', kept.filter((f) => /Z-/.test(f)).sort(), [...labelled, made.file].sort())
const copy = new DatabaseSync(made.path, { readOnly: true })
eq('the snapshot opens and holds the data', copy.prepare('SELECT n FROM t').get().n, 7)
copy.close()

fs.rmSync(dataDir, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
