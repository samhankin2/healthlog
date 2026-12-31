#!/usr/bin/env node
/**
 * Every suite that needs no browser, network or input file, a few at a time.
 * This is what CI runs before a deploy.   npm test   |   npm test -- planner mcp
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// Paid AI calls, the live site, or a file you have to supply.
const BY_HAND = new Set(['live-ai-test.mjs', 'live-public-test.mjs', 'garmin-export-test.mjs'])
const only = process.argv.slice(2)
const suites = fs
  .readdirSync(HERE)
  .filter((f) => f.endsWith('-test.mjs') && !f.includes('browser') && !BY_HAND.has(f))
  .filter((f) => only.length === 0 || only.some((word) => f.includes(word)))
if (suites.length === 0) {
  console.error('no suite matches')
  process.exit(1)
}

function run(file) {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(process.execPath, ['--no-warnings', path.join(HERE, file)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (b) => (out += b))
    child.stderr.on('data', (b) => (out += b))
    const timer = setTimeout(() => child.kill('SIGKILL'), 180_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      const passed = (out.match(/^PASS /gm) ?? []).length
      const failed = (out.match(/^FAIL .*/gm) ?? [])
      const good = code === 0 && failed.length === 0
      console.log(`${good ? 'ok  ' : 'FAIL'}  ${file.padEnd(28)} ${String(passed).padStart(4)} checks  ${((Date.now() - started) / 1000).toFixed(1)}s`)
      if (!good) console.log(`      exit ${code}\n${failed.length ? failed.join('\n') : out.slice(-3000)}`)
      resolve(good)
    })
  })
}

const queue = [...suites]
const results = []
const workers = Array.from({ length: Math.min(4, os.availableParallelism()) }, async () => {
  while (queue.length) results.push(await run(queue.shift()))
})
await Promise.all(workers)
const bad = results.filter((r) => !r).length
console.log(`\n${results.length - bad} of ${results.length} suites passed`)
process.exit(bad ? 1 : 0)
