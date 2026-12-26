#!/usr/bin/env node
/**
 * Year in review (src/lib/yearReview.ts) on synthetic data with known answers
 * — SPEC §8 "Year in review". Bundles the TypeScript with Vite first.
 *   node qa/year-review-test.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'healthlog-review-'))
await build({
  root: ROOT, configFile: false, logLevel: 'silent',
  build: { outDir: out, emptyOutDir: true, minify: false, lib: { entry: { y: path.join(ROOT, 'src/lib/yearReview.ts') }, formats: ['es'] } },
})
const Y = await import(pathToFileURL(path.join(out, 'y.js')).href)

let pass = 0
let fail = 0
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${name}`) } else { fail++; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
const eq = (name, a, e) => ok(name, JSON.stringify(a) === JSON.stringify(e), `expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`)
const near = (name, a, e, tol = 0.01) => ok(name, typeof a === 'number' && Math.abs(a - e) <= tol, `expected ${e}, got ${a}`)

const shift = (day, n) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const range = (from, n) => Array.from({ length: n }, (_, i) => shift(from, i))
const empty = () => ({ from: '2000-01-01', to: '2026-12-31', coverage: { first: null, last: null }, days: [], sleep: [], metrics: [], activities: [], intake: [], weights: [], records: [], meta: {} })
const dayRow = (day, x = {}) => ({ day, steps: null, restingHr: null, ...x })
const night = (day, hours, score = 80) => ({ day, startLocal: `${shift(day, -1)}T23:00:00`, endLocal: `${day}T07:00:00`, deepS: 3600, lightS: (hours - 2) * 3600, remS: 3600, awakeS: 0, score })
const act = (day, type, minutes, x = {}) => ({ id: `${day}-${type}`, startLocal: `${day}T08:00:00`, day, name: `A ${type}`, type, durationS: minutes * 60, movingS: null, distanceM: null, kcal: null, elevationGainM: null, avgHr: null, maxHr: null, hrZonesS: null, trainingLoad: null, ...x })
const make = (payload, year, today, more = {}) => Y.buildYearReview({ payload, lifting: null, intake: null, today, ...more }, year)

/* ---------- which year, and which days ---------- */
{
  const r = Y.reviewRange(2026, '2026-12-26')
  eq('running year ends today', [r.from, r.to, r.complete, r.daysLeft, r.days], ['2026-01-01', '2026-12-26', false, 5, 360])
  eq('compared with the same dates a year earlier', [r.prevFrom, r.prevTo], ['2025-01-01', '2025-12-26'])
  const last = Y.reviewRange(2026, '2026-12-31')
  eq('31 December is still the running year', [last.complete, last.daysLeft], [false, 0])
  const done = Y.reviewRange(2025, '2026-03-01')
  eq('past year is whole', [done.to, done.complete, done.daysLeft, done.days], ['2025-12-31', true, 0, 365])
  eq('29 February compares with 28 February', Y.reviewRange(2028, '2028-02-29').prevTo, '2027-02-28')
  eq('a leap year has 366 days', Y.reviewRange(2024, '2026-01-01').days, 366)

  eq('January reviews the year that just ended', Y.currentReviewYear('2027-01-31'), 2026)
  eq('from February it is this year', Y.currentReviewYear('2027-02-01'), 2027)

  const p = { ...empty(), weights: [{ day: '2024-05-01', weightKg: 80 }], intake: [{ day: '2026-02-01', kcal: 2000, proteinG: 100 }, { day: '2027-05-01', kcal: 1, proteinG: 1 }] }
  const years = Y.reviewYears(p, null, '2026-12-26')
  eq('years with data, newest first, none in the future', years, [2026, 2024])
  eq('an asked-for year with data is shown', Y.pickYear('2024', years, '2026-12-26'), 2024)
  eq('a year with no data falls back to the current one', Y.pickYear('2025', years, '2026-12-26'), 2026)
  eq('nonsense in the address falls back too', Y.pickYear('20x6', years, '2026-12-26'), 2026)
  eq('no current data: the newest year with some', Y.pickYear('', [2024], '2026-12-26'), 2024)
  eq('no data at all: the current year', Y.pickYear('', [], '2026-12-26'), 2026)
}

/* ---------- nothing logged ---------- */
{
  const v = make(empty(), 2026, '2026-12-26')
  ok('empty: no data', v.hasData === false)
  ok('empty: every chapter is null, never zeros', ['training', 'steps', 'strength', 'sleep', 'heart', 'weight', 'food'].every((k) => v[k] === null))
  eq('empty: no sentence, stats, months or moments', [v.sentence, v.head.length, v.months.length, v.moments.length], ['', 0, 0, 0])
  eq('empty: the wheel still has every day', [v.wheel.days.length, v.wheel.active], [365, 0])
}

/* ---------- a full year with a year before it ---------- */
{
  // 2025: 30 min run every other day. 2026: 45 min every other day, plus three long rides and three swims.
  const runs = (year, min) => range(`${year}-01-01`, 360).filter((_, i) => i % 2 === 0).map((d) => act(d, 'running', min, { distanceM: 5000 }))
  const rides = [['2026-03-07', 60], ['2026-06-06', 240], ['2026-09-05', 90]].map(([d, m]) => act(d, 'cycling', m, { id: `ride-${d}`, distanceM: m * 400, elevationGainM: m * 4 }))
  const payload = {
    ...empty(),
    activities: [...runs(2025, 30), ...runs(2026, 45), ...rides].sort((a, b) => a.day.localeCompare(b.day)),
    days: [
      ...range('2025-01-01', 365).map((d) => dayRow(d, { steps: 8000, restingHr: 55 })),
      ...range('2026-01-01', 360).map((d) => dayRow(d, { steps: d === '2026-07-04' ? 30000 : 9000, restingHr: d === '2026-05-10' || d === '2026-08-10' ? 44 : 52 })),
    ],
    sleep: [...range('2025-01-01', 365).map((d) => night(d, 7)), ...range('2026-01-01', 360).map((d) => night(d, d === '2026-04-19' ? 9 : 7.5, d === '2026-04-19' ? 97 : 80))],
    weights: range('2025-12-20', 370).map((d) => ({ day: d, weightKg: d < '2026-01-10' ? 82 : 78 })).filter((w) => w.day <= '2026-12-26'),
    records: [
      { type: 'Best 5km', value: 1287, achievedAt: '2026-05-16T07:00:00', externalId: null },
      { type: 'Best 10km', value: 2700, achievedAt: '2025-04-01T07:00:00', externalId: null },
    ],
  }
  const v = make(payload, 2026, '2026-12-26')
  const activeDays = new Set(payload.activities.filter((a) => a.day >= '2026-01-01').map((a) => a.day)).size
  eq('training: days counted once', v.training.activeDays, activeDays)
  eq('training: every session counted', v.training.sessions, 183)
  near('training: hours', v.training.hours, (180 * 45 + 390) / 60)
  near('training: hours against the same dates last year', v.training.versus.hours, (180 * 45 + 390 - 180 * 30) / 60)
  eq('training: sports by time, longest first', v.training.sports.map((s) => s.key), ['run', 'ride'])
  eq('training: a session every other day is an unbroken run of weeks', v.training.weekStreak, 52)
  eq('training: June has the 4 h ride', v.training.bigMonth.month, 5)

  near('steps: average', v.steps.avg, (9000 * 359 + 30000) / 360)
  eq('steps: best day', v.steps.best, { day: '2026-07-04', steps: 30000 })
  near('sleep: average', v.sleep.avgS / 3600, (7.5 * 359 + 9) / 360, 0.001)
  near('sleep: half an hour more than last year', v.sleep.versus / 60, 30, 0.5)
  eq('sleep: longest night', v.sleep.longest, { day: '2026-04-19', durationS: 32400 })
  eq('sleep: 23:00 is 11 hours after noon', v.sleep.stars[0].bed, 660)
  eq('heart: lowest, on the first day it was reached', v.heart.lowest, { day: '2026-05-10', value: 44 })
  near('heart: three beats lower', v.heart.versus, 52 - 16 / 360 - 55, 0.01)
  near('weight: starts from the trend on 1 January', v.weight.startKg, 82, 0.01)
  ok('weight: change follows the trend, about −4 kg', Math.abs(v.weight.changeKg + 4) < 0.05, String(v.weight.changeKg))
  ok('sentence covers training, sleep and weight', /^You trained on \d+ days, mostly running, slept 7h 30m a night and are now 4\.0 kg lighter\.$/.test(v.sentence), v.sentence)

  eq('wheel: one spoke per day of the year', v.wheel.days.length, 365)
  eq('wheel: agrees with days trained', v.wheel.active, activeDays)
  eq('wheel: the last five days are still to come', v.wheel.days.filter((d) => d.future).map((d) => d.day), range('2026-12-27', 5))
  const both = v.wheel.days.find((d) => d.day === '2026-06-06')
  eq('wheel: the longer sport colours the day, the length is all of it', [both.sport, both.minutes, both.detail], ['ride', 285, 'Ride 4h 00m, Run 45m'])

  const one = v.moments.filter((m) => m.day === '2026-06-06')
  eq('moments: one ride with three firsts is one moment', one.map((m) => m.title), ['Longest session, farthest ride and biggest climb'])
  ok('moments: in date order', v.moments.every((m, i) => i === 0 || v.moments[i - 1].day <= m.day))
  eq('moments: only this year’s personal records', v.moments.filter((m) => /personal record/.test(m.title)).map((m) => m.day), ['2026-05-16'])

  eq('months: panels with data, in order', v.months.map((m) => m.key), ['training', 'steps', 'sleep', 'heart', 'weight'])
  ok('months: every panel has twelve slots', v.months.every((m) => m.values.length === 12))
  near('months: training adds up to the year', v.months[0].values.reduce((a, b) => a + b, 0), v.training.hours)

  // Last year, once it is over: nothing before it to compare with.
  const w = make(payload, 2025, '2026-12-26')
  eq('first year on record: no comparisons', [w.training.versus.hours, w.steps.versus, w.sleep.versus, w.heart.versus], [null, null, null, null])
  ok('finished year: no days to come', w.wheel.days.every((d) => !d.future))
}

/* ---------- comparisons need enough to compare ---------- */
{
  // Tracking began in September 2025: totals must not claim a huge jump.
  const payload = {
    ...empty(),
    days: [...range('2025-09-01', 20), ...range('2026-01-01', 300)].map((d) => dayRow(d, { steps: 9000, restingHr: 50 })),
    activities: [...range('2025-09-01', 20), ...range('2026-01-01', 100)].map((d) => act(d, 'running', 30)),
  }
  const v = make(payload, 2026, '2026-12-26')
  eq('tracking began mid-year: totals not compared', [v.training.versus.hours, v.training.versus.activeDays], [null, null])
  eq('20 readings last year: averages not compared', [v.steps.versus, v.heart.versus], [null, null])
  const months = make({ ...empty(), activities: range('2026-03-10', 40).map((d) => act(d, 'running', 30)) }, 2026, '2026-05-15').months
  eq('months before tracking began are blank, not zero', months[0].values.slice(0, 2), [null, null])
  eq('a month still to come is blank', months[0].values[5], null)
  near('a month under way counts so far', months[0].values[3], 9, 0.01)
}

/* ---------- food and scale only ---------- */
{
  const intake = range('2026-11-02', 40).map((day, i) => ({ day, kcal: i === 10 ? 0 : 2000, proteinG: 120, carbsG: 0, fatG: 0, kcalTarget: i < 20 ? 2050 : 3000 }))
  const payload = { ...empty(), intake: intake.map(({ day, kcal, proteinG }) => ({ day, kcal, proteinG })), weights: [{ day: '2026-11-02', weightKg: 80 }, { day: '2026-12-10', weightKg: 78 }] }
  const v = make(payload, 2026, '2026-12-26', { intake })
  eq('no watch: the wheel shows days logged', [v.wheel.kind, v.wheel.active], ['logged', 39])
  eq('food: logged days, first day, streak', [v.food.loggedDays, v.food.firstDay, v.food.longestStreak], [39, '2026-11-02', 29])
  eq('food: scored against each day’s own target', [v.food.onTargetDays, v.food.scoredDays], [19, 39])
  near('food: average skips the empty day', v.food.avgKcal, 2000)
  eq('weight: starts at the first weigh-in, not a guess for 1 January', v.weight.startDay, '2026-11-02')
  ok('sentence says what there is', /^You logged food on 39 days and are now \d\.\d kg lighter\.$/.test(v.sentence), v.sentence)
  const plain = make(payload, 2026, '2026-12-26')
  eq('targets not loaded: days still counted, none scored', [plain.food.loggedDays, plain.food.scoredDays], [39, 0])
  eq('one weigh-in is not a weight chapter', make({ ...empty(), weights: [{ day: '2026-05-01', weightKg: 80 }] }, 2026, '2026-12-26').weight, null)
}

/* ---------- lifting ---------- */
{
  const ex = (id, name, equipment) => ({ id, name, equipment, muscles: { chest: 1 }, archived: false })
  const lifting = {
    exercises: [ex('b', 'Bench press', 'barbell'), ex('d', 'Dumbbell press', 'dumbbell')],
    workouts: range('2026-01-05', 200).filter((_, i) => i % 7 === 0).map((day, w) => ({
      id: day, day, name: 'Push', notes: null, startedAt: null, endedAt: `${day}T10:00:00Z`,
      sets: [
        ...[5, 6].map((reps, j) => ({ id: `${day}-${j}`, exerciseId: 'b', weightKg: Math.min(100, 80 + w * 2.5), reps, rpe: null, kind: 'working', doneAt: null })),
        { id: `${day}-w`, exerciseId: 'b', weightKg: 140, reps: 1, rpe: null, kind: 'warmup', doneAt: null },
        { id: `${day}-d`, exerciseId: 'd', weightKg: 150, reps: 5, rpe: null, kind: 'working', doneAt: null },
      ],
    })),
  }
  const v = make(empty(), 2026, '2026-12-26', { lifting })
  eq('strength: sessions', v.strength.sessions, 29)
  eq('strength: the bar is a barbell working set, most reps on a tie', [v.strength.bar.name, v.strength.bar.weightKg, v.strength.bar.reps, v.strength.bar.day], ['Bench press', 100, 6, '2026-03-02'])
  const bench = v.strength.lifts.find((l) => l.name === 'Bench press')
  ok('strength: best is above the first four weeks', bench.best > bench.start && bench.set === '100 kg × 6', JSON.stringify(bench))
  eq('strength: lifting alone fills the wheel', [v.wheel.kind, v.wheel.active], ['training', 29])

  eq('plates: 100 kg', Y.platesFor(100), [25, 15])
  eq('plates: 142.5 kg', Y.platesFor(142.5), [25, 25, 10, 1.25])
  eq('plates: an empty bar has none', Y.platesFor(20), null)
  eq('plates: a weight no plates make', Y.platesFor(61), null)
}

fs.rmSync(out, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
