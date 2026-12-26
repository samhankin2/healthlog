/**
 * Year in review — the numbers behind `#/review/<year>`. Pure and
 * framework-agnostic: it re-slices the same payloads the Insights, Weight,
 * Calories and Lifting views use, with the same definitions. SPEC §8
 * "Year in review".
 *
 * Conventions:
 *   - A year runs 1 January to 31 December, or to today while it is running.
 *   - Comparisons are with the same dates a year earlier, and only appear when
 *     that year holds enough to compare: an average needs 30 readings and at
 *     least half as many as this year; a total needs tracking to have started
 *     within the first two weeks of that year.
 *   - A chapter with no data is null, never zeros.
 */
import {
  buildInsights, dayNum, fmtHM, fmtKm, fmtRecord, fmtSigned, isNum, mean, shiftDay, sleepTotal, sportGroup,
  type Insights, type Point, type SportGroup,
} from './insights'
import { allExerciseStats, bodyweightLookup, e1rm, fmtTonnage, fmtW, isHard, mergeLifting, setLoad, strengthInsight, workoutSummary } from './lifting'
import { buildTrend, monthlyPeriods, trendOn } from './weightTrend'
import { summarize } from './intakeStats'
import type { IconName } from './icons'
import type { InsightActivity, InsightsPayload, IntakeHistoryDay, LiftingPayload } from './types'

/* ------------------------------------------------------------------ */
/* Which year                                                          */
/* ------------------------------------------------------------------ */

export interface ReviewRange {
  year: number
  from: string
  /** The last day covered: 31 December, or today while the year is running. */
  to: string
  /** 31 December. */
  end: string
  complete: boolean
  daysLeft: number
  /** Days covered so far. */
  days: number
  /** The same dates a year earlier. */
  prevFrom: string
  prevTo: string
}

export function reviewRange(year: number, today: string): ReviewRange {
  const from = `${year}-01-01`
  const end = `${year}-12-31`
  const to = end < today ? end : today
  const sameDay = `${year - 1}${to.slice(4)}`
  return {
    year, from, to, end,
    complete: today > end,
    daysLeft: Math.max(0, dayNum(end) - dayNum(today)),
    days: dayNum(to) - dayNum(from) + 1,
    prevFrom: `${year - 1}-01-01`,
    prevTo: sameDay.endsWith('-02-29') ? `${year - 1}-02-28` : sameDay,
  }
}

/** In January the year worth reviewing is the one that just ended. */
export function currentReviewYear(today: string): number {
  const year = +today.slice(0, 4)
  return today.slice(5, 7) === '01' ? year - 1 : year
}

/** Years that hold any data, newest first. */
export function reviewYears(payload: InsightsPayload, lifting: LiftingPayload | null, today: string): number[] {
  const years = new Set<number>()
  const add = (rows: { day: string }[]): void => { for (const r of rows) if (r.day <= today) years.add(+r.day.slice(0, 4)) }
  add(payload.days)
  add(payload.sleep)
  add(payload.activities)
  add(payload.intake)
  add(payload.weights)
  add((lifting?.workouts ?? []).filter((w) => w.sets.length > 0))
  return [...years].sort((a, b) => b - a)
}

/** The asked-for year when it has data, else the year worth reviewing, else the newest with data. */
export function pickYear(asked: string, years: number[], today: string): number {
  const n = /^\d{4}$/.test(asked) ? +asked : NaN
  if (years.includes(n)) return n
  const current = currentReviewYear(today)
  return years.includes(current) ? current : years[0] ?? current
}

/* ------------------------------------------------------------------ */
/* Shapes                                                              */
/* ------------------------------------------------------------------ */

/** Change on the same dates a year earlier; null when that year cannot be compared. */
export type Versus = number | null

export interface WheelDay {
  day: string
  /** Minutes trained. */
  minutes: number
  /** The sport most of them went to. */
  sport: SportGroup | null
  /** Trained; on the food-and-scale wheel: logged something. */
  active: boolean
  /** Still to come. */
  future: boolean
  detail: string
}

export interface HeadStat { key: string; label: string; value: number; format: (v: number) => string; note: string | null }

export interface SportRow { key: SportGroup; label: string; sessions: number; durationS: number; distanceM: number }

export interface LiftRow {
  name: string
  metric: 'e1rm' | 'reps'
  sessions: number
  /** Best of the lift's first four weeks this year. */
  start: number
  best: number
  bestDay: string
  /** The set behind `best`, e.g. "95 kg × 3". */
  set: string
}

export interface MonthPanel {
  key: string
  label: string
  /** Bars start at zero; dots show a level on its own scale. */
  kind: 'bar' | 'dot'
  /** Dots only: the smallest range the panel may fill, so noise doesn't look like a trend. */
  minSpan?: number
  /** January to December; null = not enough readings. */
  values: (number | null)[]
  format: (v: number) => string
  /** What the year's figure is ("average", "total"). */
  yearLabel: string
  year: number
}

export interface Moment { day: string; icon: IconName; hue: ChapterKey; title: string; value: string; detail: string | null }

export type ChapterKey = 'training' | 'strength' | 'sleep' | 'heart' | 'weight' | 'food'

export interface NightStar { day: string; bed: number; durationS: number | null; score: number | null }

export interface YearReview {
  range: ReviewRange
  hasData: boolean
  /** One sentence for the whole year; '' when there is too little to say. */
  sentence: string
  wheel: { kind: 'training' | 'logged'; days: WheelDay[]; active: number }
  head: HeadStat[]
  training: {
    activeDays: number
    sessions: number
    hours: number
    distanceM: number
    climbM: number
    sports: SportRow[]
    bigWeek: { week: string; hours: number; sessions: number } | null
    bigMonth: { month: number; hours: number } | null
    /** Most Monday-start weeks in a row with a session. */
    weekStreak: number
    versus: { activeDays: Versus; hours: Versus }
  } | null
  steps: { total: number; avg: number; days: number; best: { day: string; steps: number }; versus: Versus } | null
  strength: {
    sessions: number
    hardSets: number
    volumeKg: number
    records: number
    lifts: LiftRow[]
    /** Heaviest barbell set, drawn as a loaded bar. */
    bar: { name: string; weightKg: number; reps: number; day: string } | null
  } | null
  sleep: {
    nights: number
    totalS: number
    avgS: number
    avgScore: number | null
    avgBed: number | null
    avgWake: number | null
    longest: { day: string; durationS: number }
    stars: NightStar[]
    versus: Versus
  } | null
  heart: {
    avgRhr: number | null
    line: Point[]
    lowest: { day: string; value: number } | null
    versus: Versus
    vo2: { first: number; now: number; peak: number } | null
    races: { label: string; first: number; now: number }[]
  } | null
  weight: {
    startKg: number
    endKg: number
    changeKg: number
    startDay: string
    endDay: string
    weighIns: number
    low: { day: string; kg: number }
    high: { day: string; kg: number }
    line: Point[]
    raw: Point[]
  } | null
  food: {
    loggedDays: number
    firstDay: string
    avgKcal: number | null
    avgProteinG: number | null
    onTargetDays: number
    /** Logged days that had a target to compare with. */
    scoredDays: number
    longestStreak: number
  } | null
  months: MonthPanel[]
  moments: Moment[]
}

export interface ReviewInput {
  payload: InsightsPayload
  lifting: LiftingPayload | null
  /** The year's days with their targets (`intakeHistory`); null falls back to the payload's totals. */
  intake: IntakeHistoryDay[] | null
  today: string
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const within = <T extends { day: string }>(rows: T[], from: string, to: string): T[] => rows.filter((r) => r.day >= from && r.day <= to)
const sum = (xs: (number | null | undefined)[]): number => xs.filter(isNum).reduce((a, b) => a + b, 0)
const whole = (v: number): string => Math.round(v).toLocaleString()
const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString()} ${n === 1 ? one : many}`

/** Readings an average needs before it stands for a year or for a month. */
const MIN_YEAR = 30
const MIN_MONTH = 5

function versusMean(now: (number | null)[], before: (number | null)[]): Versus {
  const a = now.filter(isNum)
  const b = before.filter(isNum)
  if (a.length < MIN_YEAR || b.length < MIN_YEAR || b.length < a.length / 2) return null
  return (mean(a) as number) - (mean(b) as number)
}

/** The row with the largest value (the earliest on a tie). */
function top<T>(rows: T[], pick: (r: T) => number | null): T | null {
  let best: T | null = null
  let bestV = -Infinity
  for (const r of rows) {
    const v = pick(r)
    if (isNum(v) && v > bestV) { best = r; bestV = v }
  }
  return best
}

const minutesText = (min: number): string => fmtHM(min * 60)
const kg = (v: number): string => `${v.toFixed(1)} kg`

const SPORT_VERB: Record<SportGroup, string> = {
  run: 'running', ride: 'riding', swim: 'swimming', strength: 'lifting', tennis: 'playing racket sports',
  hike: 'hiking and walking', pilates: 'doing Pilates and yoga', other: 'doing cardio',
}

/* ------------------------------------------------------------------ */
/* Chapters                                                            */
/* ------------------------------------------------------------------ */

function trainingChapter(all: InsightsPayload, ins: Insights, r: ReviewRange): YearReview['training'] {
  const t = ins.training
  if (!t.sessions) return null
  const prev = within(all.activities, r.prevFrom, r.prevTo)
  const firstTracked = [all.days[0]?.day, all.activities[0]?.day].filter((d): d is string => Boolean(d)).sort()[0]
  const comparable = prev.length > 0 && firstTracked !== undefined && firstTracked <= shiftDay(r.prevFrom, 14)
  const hours = t.durationS / 3600

  const byMonth = Array.from({ length: 12 }, () => 0)
  for (const a of t.activities) byMonth[+a.day.slice(5, 7) - 1] += (a.durationS ?? 0) / 3600
  const month = byMonth.indexOf(Math.max(...byMonth))
  const week = top(t.weeks, (w) => (w.total > 0 ? w.total : null))
  let streak = 0
  let run = 0
  for (const w of t.weeks) {
    run = w.sessions > 0 ? run + 1 : 0
    streak = Math.max(streak, run)
  }
  return {
    activeDays: t.activeDays,
    sessions: t.sessions,
    hours,
    distanceM: t.distanceM,
    climbM: sum(t.activities.map((a) => a.elevationGainM)),
    sports: t.totals.filter((s) => s.sessions > 0).sort((a, b) => b.durationS - a.durationS || b.sessions - a.sessions),
    bigWeek: week ? { week: week.week, hours: week.total, sessions: week.sessions } : null,
    bigMonth: byMonth[month] > 0 ? { month, hours: byMonth[month] } : null,
    weekStreak: streak,
    versus: {
      activeDays: comparable ? t.activeDays - new Set(prev.map((a) => a.day)).size : null,
      hours: comparable ? hours - sum(prev.map((a) => a.durationS)) / 3600 : null,
    },
  }
}

function stepsChapter(all: InsightsPayload, r: ReviewRange): YearReview['steps'] {
  const rows = within(all.days, r.from, r.to).filter((d) => isNum(d.steps) && d.steps > 0)
  const best = top(rows, (d) => d.steps)
  if (rows.length < 7 || !best) return null
  const steps = rows.map((d) => d.steps)
  return {
    total: sum(steps),
    avg: mean(steps) as number,
    days: rows.length,
    best: { day: best.day, steps: best.steps as number },
    versus: versusMean(steps, within(all.days, r.prevFrom, r.prevTo).map((d) => (isNum(d.steps) && d.steps > 0 ? d.steps : null))),
  }
}

function strengthChapter(lifting: LiftingPayload | null, all: InsightsPayload, r: ReviewRange): YearReview['strength'] {
  if (!lifting) return null
  const bw = bodyweightLookup(all.weights)
  const s = strengthInsight(lifting, r.from, r.to, bw)
  if (!s) return null
  const lifts: LiftRow[] = []
  let bar: NonNullable<YearReview['strength']>['bar'] = null
  for (const st of allExerciseStats(lifting.exercises, lifting.workouts, bw).values()) {
    const sessions = within(st.sessions, r.from, r.to)
    if (st.exercise.equipment === 'barbell') {
      for (const x of sessions) {
        for (const set of x.hard) {
          // At the same weight, the set with more reps is the better one to show.
          if (set.weightKg > (bar?.weightKg ?? 0) || (bar && set.weightKg === bar.weightKg && set.reps > bar.reps)) bar = { name: st.exercise.name, weightKg: set.weightKg, reps: set.reps, day: x.day }
        }
      }
    }
    const scored = sessions.filter((x) => isNum(x.best))
    const best = top(scored, (x) => x.best)
    if (scored.length < 3 || !best) continue
    const start = top(scored.filter((x) => dayNum(x.day) - dayNum(scored[0].day) < 28), (x) => x.best)
    const set = top(best.hard, (h) => (st.metric === 'reps' ? h.reps : e1rm(setLoad(h, st.exercise, bw(best.day)), h.reps)))
    lifts.push({
      name: st.exercise.name, metric: st.metric, sessions: sessions.length,
      start: (start ?? best).best as number, best: best.best as number, bestDay: best.day,
      set: !set ? '' : st.metric === 'reps' ? plural(set.reps, 'rep') : st.exercise.equipment === 'bodyweight'
        ? `${set.weightKg > 0 ? `+${fmtW(set.weightKg)} kg` : 'Bodyweight'} × ${set.reps}` : `${fmtW(set.weightKg)} kg × ${set.reps}`,
    })
  }
  lifts.sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name))
  return { sessions: s.sessions, hardSets: Math.round(s.hardSets), volumeKg: s.volume, records: s.prs, lifts: lifts.slice(0, 5), bar }
}

function sleepChapter(all: InsightsPayload, ins: Insights, r: ReviewRange): YearReview['sleep'] {
  const nights = ins.sleep.nights.flatMap((n) => {
    const s = sleepTotal(n)
    return isNum(s) && s > 0 ? [{ n, s }] : []
  })
  const longest = top(nights, (x) => x.s)
  if (nights.length < 7 || !longest) return null
  const stars: NightStar[] = []
  for (const { n, s } of nights) {
    if (!n.startLocal || n.startLocal.length < 16) continue
    // Minutes after noon, so an evening and a small-hours bedtime sit on one scale.
    stars.push({ day: n.day, bed: (+n.startLocal.slice(11, 13) * 60 + +n.startLocal.slice(14, 16) + 720) % 1440, durationS: s, score: n.score })
  }
  return {
    nights: nights.length,
    totalS: sum(nights.map((x) => x.s)),
    avgS: mean(nights.map((x) => x.s)) as number,
    avgScore: ins.sleep.avgScore,
    avgBed: ins.sleep.avgBed,
    avgWake: ins.sleep.avgWake,
    longest: { day: longest.n.day, durationS: longest.s },
    stars,
    versus: versusMean(nights.map((x) => x.s), within(all.sleep, r.prevFrom, r.prevTo).map(sleepTotal)),
  }
}

function heartChapter(all: InsightsPayload, ins: Insights, r: ReviewRange): YearReview['heart'] {
  const rows = within(all.days, r.from, r.to).filter((d) => isNum(d.restingHr))
  const enough = rows.length >= 14
  const low = enough ? top(rows, (d) => -(d.restingHr as number)) : null
  const vo2 = ins.fitness.vo2.map((p) => p.value).filter(isNum)
  const races = ins.fitness.races.filter((x) => x.key !== 'raceMarathonS' && x.series.length >= 2 && isNum(x.now))
    .map((x) => ({ label: x.label, first: x.series[0].value as number, now: x.now as number }))
  if (!enough && vo2.length < 2 && !races.length) return null
  return {
    avgRhr: enough ? ins.heart.avg : null,
    line: enough ? ins.heart.rhr7 : [],
    lowest: low ? { day: low.day, value: low.restingHr as number } : null,
    versus: versusMean(rows.map((d) => d.restingHr), within(all.days, r.prevFrom, r.prevTo).map((d) => d.restingHr)),
    vo2: vo2.length >= 2 ? { first: vo2[0], now: vo2[vo2.length - 1], peak: Math.max(...vo2) } : null,
    races,
  }
}

function weightChapter(all: InsightsPayload, r: ReviewRange): YearReview['weight'] {
  const entries = all.weights.map((w) => ({ date: w.day, weightKg: w.weightKg }))
  const inYear = within(all.weights, r.from, r.to)
  if (inYear.length < 2) return null
  const trend = buildTrend(entries, r.to)
  // Start on 1 January only when the scale was in use around then: otherwise
  // that day's trend is a guess across a gap.
  const recent = all.weights.some((w) => w.day >= shiftDay(r.from, -14) && w.day <= r.from)
  const startDay = recent ? r.from : inYear[0].day
  const endDay = inYear[inYear.length - 1].day
  if (dayNum(endDay) - dayNum(startDay) < 14) return null
  const startKg = trendOn(trend, startDay)
  const endKg = trendOn(trend, endDay)
  const low = top(inYear, (w) => -w.weightKg)
  const high = top(inYear, (w) => w.weightKg)
  if (!isNum(startKg) || !isNum(endKg) || !low || !high) return null
  return {
    startKg, endKg, changeKg: endKg - startKg, startDay, endDay,
    weighIns: inYear.length,
    low: { day: low.day, kg: low.weightKg },
    high: { day: high.day, kg: high.weightKg },
    line: trend.days.filter((d) => d.day >= startDay && d.day <= endDay).map((d) => ({ day: d.day, value: d.trendKg })),
    raw: inYear.map((w) => ({ day: w.day, value: w.weightKg })),
  }
}

/** The payload's daily totals in the shape `summarize` takes (no targets, no carbs or fat). */
function plainIntake(all: InsightsPayload, r: ReviewRange): IntakeHistoryDay[] {
  const map = new Map(all.intake.map((i) => [i.day, i]))
  return Array.from({ length: r.days }, (_, i) => {
    const day = shiftDay(r.from, i)
    const row = map.get(day)
    return { day, kcal: row?.kcal ?? 0, proteinG: row?.proteinG ?? 0, carbsG: 0, fatG: 0, kcalTarget: null }
  })
}

function foodChapter(days: IntakeHistoryDay[], today: string): YearReview['food'] {
  const logged = days.filter((d) => d.kcal > 0)
  if (!logged.length) return null
  const s = summarize(days, null, today)
  return {
    loggedDays: logged.length, firstDay: logged[0].day,
    avgKcal: s.avgKcal, avgProteinG: s.avgProteinG,
    onTargetDays: s.onTargetDays, scoredDays: s.onTargetDays + s.overDays + s.underDays,
    longestStreak: s.longestStreak,
  }
}

/* ------------------------------------------------------------------ */
/* The wheel                                                           */
/* ------------------------------------------------------------------ */

function wheelOf(all: InsightsPayload, ins: Insights, intake: IntakeHistoryDay[], r: ReviewRange): YearReview['wheel'] {
  const total = dayNum(r.end) - dayNum(r.from) + 1
  const calendar = Array.from({ length: total }, (_, i) => shiftDay(r.from, i))
  if (ins.training.activeDays > 0) {
    const daily = new Map(ins.training.daily.map((d) => [d.day, d]))
    const active = new Set(ins.training.activities.map((a) => a.day))
    const labels = new Map(ins.training.totals.map((t) => [t.key, t.label]))
    const days = calendar.map((day): WheelDay => {
      const d = daily.get(day)
      const parts = d ? (Object.entries(d.minutes) as [SportGroup, number][]).filter(([, m]) => m > 0).sort((a, b) => b[1] - a[1]) : []
      const on = active.has(day)
      // A session with no duration still counts as a day trained.
      const fallback = on && !parts.length ? sportGroup(ins.training.activities.find((a) => a.day === day)?.type ?? null) : null
      return {
        day, minutes: d?.total ?? 0, sport: parts[0]?.[0] ?? fallback, active: on, future: day > r.to,
        detail: parts.length ? parts.map(([k, m]) => `${labels.get(k) ?? k} ${minutesText(m)}`).join(', ') : fallback ? labels.get(fallback) ?? '' : 'Rest day',
      }
    })
    return { kind: 'training', days, active: active.size }
  }
  // No training recorded: the wheel shows the days something was logged.
  const kcal = new Map(intake.filter((d) => d.kcal > 0).map((d) => [d.day, d.kcal]))
  const weights = new Map(all.weights.map((w) => [w.day, w.weightKg]))
  const days = calendar.map((day): WheelDay => {
    const k = kcal.get(day)
    const w = weights.get(day)
    const detail = [isNum(k) ? `${whole(k)} kcal` : '', isNum(w) ? kg(w) : ''].filter(Boolean).join(', ')
    return { day, minutes: 0, sport: null, active: detail !== '' && day <= r.to, future: day > r.to, detail: detail || 'Nothing logged' }
  })
  return { kind: 'logged', days, active: days.filter((d) => d.active).length }
}

/* ------------------------------------------------------------------ */
/* Month by month                                                      */
/* ------------------------------------------------------------------ */

function monthPanels(all: InsightsPayload, ins: Insights, intake: IntakeHistoryDay[], review: Pick<YearReview, 'training' | 'steps' | 'sleep' | 'heart' | 'weight' | 'food'>, r: ReviewRange, today: string): MonthPanel[] {
  const starts = Array.from({ length: 12 }, (_, i) => `${r.year}-${String(i + 1).padStart(2, '0')}`)
  const average = <T extends { day: string }>(rows: T[], pick: (row: T) => number | null): (number | null)[] =>
    starts.map((m) => {
      const v = rows.filter((x) => x.day.startsWith(m)).map(pick).filter(isNum)
      return v.length >= MIN_MONTH ? mean(v) : null
    })
  const days = within(all.days, r.from, r.to)
  const out: MonthPanel[] = []
  const push = (p: Omit<MonthPanel, 'year'> & { year: number | null | undefined }): void => {
    if (isNum(p.year) && p.values.filter(isNum).length >= 2) out.push({ ...p, year: p.year })
  }

  if (review.training) {
    // A month without a session is a real zero, but only once tracking had begun.
    const first = [all.days[0]?.day, all.activities[0]?.day].filter((d): d is string => Boolean(d)).sort()[0] ?? r.from
    push({
      key: 'training', label: 'Training', kind: 'bar', yearLabel: 'total', year: review.training.hours,
      values: starts.map((m) => (m > r.to.slice(0, 7) || m < first.slice(0, 7) ? null : sum(ins.training.activities.filter((a) => a.day.startsWith(m)).map((a) => a.durationS)) / 3600)),
      format: (v) => `${v >= 10 ? whole(v) : v.toFixed(1)} h`,
    })
  }
  push({ key: 'steps', label: 'Steps a day', kind: 'bar', yearLabel: 'average', year: review.steps?.avg, values: average(days, (d) => (isNum(d.steps) && d.steps > 0 ? d.steps : null)), format: whole })
  push({ key: 'sleep', label: 'Sleep a night', kind: 'dot', minSpan: 1800, yearLabel: 'average', year: review.sleep?.avgS, values: average(ins.sleep.nights, (n) => sleepTotal(n)), format: (v) => fmtHM(v) })
  push({ key: 'heart', label: 'Resting heart rate', kind: 'dot', minSpan: 4, yearLabel: 'average', year: review.heart?.avgRhr, values: average(days, (d) => d.restingHr), format: (v) => `${v.toFixed(0)} bpm` })
  if (review.weight) {
    const entries = all.weights.map((w) => ({ date: w.day, weightKg: w.weightKg }))
    const months = new Map(monthlyPeriods(entries, buildTrend(entries, r.to)).map((p) => [p.key.slice(0, 7), p]))
    push({
      key: 'weight', label: 'Weight', kind: 'dot', minSpan: 2, yearLabel: 'latest', year: review.weight.endKg,
      values: starts.map((m) => { const p = months.get(m); return p && p.weighIns > 0 ? p.trendEndKg : null }), format: kg,
    })
  }
  push({ key: 'food', label: 'Calories a day', kind: 'bar', yearLabel: 'average', year: review.food?.avgKcal, values: average(intake.filter((d) => d.day < today), (d) => (d.kcal > 0 ? d.kcal : null)), format: whole })
  return out
}

/* ------------------------------------------------------------------ */
/* Days that stood out                                                 */
/* ------------------------------------------------------------------ */

function momentsOf(all: InsightsPayload, ins: Insights, lifting: LiftingPayload | null, review: Pick<YearReview, 'steps' | 'strength' | 'sleep' | 'heart'>, r: ReviewRange): Moment[] {
  const out: Moment[] = []
  const acts = ins.training.activities

  // One activity can be the longest, the farthest and the hilliest: it is one moment.
  const feats = new Map<string, { a: InsightActivity; titles: string[]; values: string[] }>()
  const feat = (a: InsightActivity | null, title: string, value: (a: InsightActivity) => string): void => {
    if (!a) return
    const f = feats.get(a.id) ?? { a, titles: [], values: [] }
    f.titles.push(title)
    f.values.push(value(a))
    feats.set(a.id, f)
  }
  if (acts.length >= 5) feat(top(acts, (a) => a.durationS), 'Longest session', (a) => fmtHM(a.durationS))
  for (const [key, title] of [['run', 'Farthest run'], ['ride', 'Farthest ride'], ['swim', 'Farthest swim'], ['hike', 'Farthest hike']] as const) {
    const list = acts.filter((a) => sportGroup(a.type) === key && isNum(a.distanceM) && a.distanceM > 0)
    if (list.length >= 3) feat(top(list, (a) => a.distanceM), title, (a) => (key === 'swim' ? `${whole(a.distanceM as number)} m` : fmtKm(a.distanceM)))
  }
  feat(top(acts.filter((a) => (a.elevationGainM ?? 0) >= 200), (a) => a.elevationGainM), 'Biggest climb', (a) => `${whole(a.elevationGainM as number)} m up`)
  for (const { a, titles, values } of feats.values()) {
    const [head, ...rest] = titles
    out.push({
      day: a.day, icon: 'activity', hue: 'training', value: values.join(' · '), detail: a.name,
      title: rest.length ? `${[head, ...rest.slice(0, -1).map((t) => t.toLowerCase())].join(', ')} and ${rest[rest.length - 1].toLowerCase()}` : head,
    })
  }

  for (const rec of all.records) {
    const day = rec.achievedAt?.slice(0, 10)
    if (!day || day < r.from || day > r.to || !/^best /i.test(rec.type)) continue
    const v = fmtRecord(rec)
    out.push({ day, icon: 'award', hue: 'training', title: `${v.label} personal record`, value: v.value, detail: v.pace })
  }

  if (review.steps && review.steps.days >= MIN_YEAR) out.push({ day: review.steps.best.day, icon: 'trending-up', hue: 'training', title: 'Most steps in a day', value: whole(review.steps.best.steps), detail: null })
  const best = ins.sleep.best
  if (best && ins.sleep.nights.filter((n) => isNum(n.score)).length >= MIN_YEAR) {
    out.push({ day: best.day, icon: 'moon', hue: 'sleep', title: 'Best night’s sleep', value: `Score ${best.score}`, detail: isNum(sleepTotal(best)) ? `${fmtHM(sleepTotal(best))} asleep` : null })
  }
  if (review.heart?.lowest && review.heart.line.length && within(all.days, r.from, r.to).filter((d) => isNum(d.restingHr)).length >= MIN_YEAR) {
    out.push({ day: review.heart.lowest.day, icon: 'heart', hue: 'heart', title: 'Lowest resting heart rate', value: `${review.heart.lowest.value} bpm`, detail: null })
  }
  const vo2 = review.heart?.vo2
  if (vo2 && vo2.peak > vo2.first) {
    const day = ins.fitness.vo2.find((p) => p.value === vo2.peak)?.day
    if (day) out.push({ day, icon: 'zap', hue: 'heart', title: 'VO₂ max peak', value: `${vo2.peak}`, detail: `Up from ${vo2.first} at the start of the year` })
  }
  for (const l of (review.strength?.lifts ?? []).filter((x) => x.best > x.start).slice(0, 3)) {
    out.push({ day: l.bestDay, icon: 'dumbbell', hue: 'strength', title: `Best ${l.name.toLowerCase()}`, value: l.set, detail: l.metric === 'e1rm' ? `Estimated max ${fmtW(Math.round(l.best * 2) / 2)} kg` : null })
  }
  if (lifting && review.strength && review.strength.sessions >= 5) {
    const exMap = new Map(lifting.exercises.map((e) => [e.id, e]))
    const bw = bodyweightLookup(all.weights)
    const big = top(within(lifting.workouts, r.from, r.to).filter((w) => w.sets.some(isHard)).map((w) => ({ w, v: workoutSummary(w, exMap, bw).volume })), (x) => (x.v > 0 ? x.v : null))
    if (big) out.push({ day: big.w.day, icon: 'dumbbell', hue: 'strength', title: 'Most weight moved in a session', value: fmtTonnage(big.v), detail: big.w.name })
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.title.localeCompare(b.title))
}

/* ------------------------------------------------------------------ */
/* Headline                                                            */
/* ------------------------------------------------------------------ */

function sentenceOf(v: Pick<YearReview, 'training' | 'sleep' | 'weight' | 'food'>, r: ReviewRange): string {
  const parts: string[] = []
  if (v.training) {
    const [first] = v.training.sports
    const share = first && v.training.hours > 0 ? first.durationS / 3600 / v.training.hours : 0
    parts.push(`trained on ${plural(v.training.activeDays, 'day')}${share >= 0.5 ? `, mostly ${SPORT_VERB[first.key]}` : ''}`)
  }
  if (v.sleep) parts.push(`slept ${fmtHM(v.sleep.avgS)} a night`)
  if (v.food && (!v.training || !v.sleep)) parts.push(`logged food on ${plural(v.food.loggedDays, 'day')}`)
  if (v.weight && Math.abs(v.weight.changeKg) >= 0.5) {
    parts.push(`${r.complete ? 'finished' : 'are now'} ${kg(Math.abs(v.weight.changeKg))} ${v.weight.changeKg < 0 ? 'lighter' : 'heavier'}`)
  }
  if (!parts.length) return ''
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
  return `You ${list}.`
}

function headOf(v: Pick<YearReview, 'training' | 'steps' | 'strength' | 'sleep' | 'weight' | 'food'>, r: ReviewRange): HeadStat[] {
  const out: HeadStat[] = []
  const vs = `on ${r.year - 1}`
  const t = v.training
  if (t) {
    out.push({ key: 'days', label: 'Days trained', value: t.activeDays, format: whole, note: isNum(t.versus.activeDays) && t.versus.activeDays !== 0 ? `${fmtSigned(t.versus.activeDays)} ${vs}` : `of ${r.days}` })
    out.push({ key: 'hours', label: 'Hours moving', value: t.hours, format: whole, note: isNum(t.versus.hours) && Math.abs(t.versus.hours) >= 1 ? `${fmtSigned(t.versus.hours)} ${vs}` : plural(t.sessions, 'session') })
    if (t.distanceM >= 10_000) out.push({ key: 'distance', label: 'Kilometres covered', value: t.distanceM / 1000, format: whole, note: t.climbM >= 100 ? `${whole(t.climbM)} m climbed` : null })
  }
  if (v.steps) {
    const big = v.steps.total >= 1e6
    out.push({ key: 'steps', label: big ? 'Million steps' : 'Steps', value: big ? v.steps.total / 1e6 : v.steps.total, format: big ? (x) => x.toFixed(2) : whole, note: `${whole(v.steps.avg)} a day` })
  }
  if (v.sleep) out.push({ key: 'sleep', label: 'Asleep a night', value: v.sleep.avgS, format: (x) => fmtHM(x), note: isNum(v.sleep.versus) && Math.abs(v.sleep.versus) >= 60 ? `${fmtSigned(v.sleep.versus / 60)} min ${vs}` : plural(v.sleep.nights, 'night') })
  if (v.strength) out.push({ key: 'lifted', label: 'Tonnes lifted', value: v.strength.volumeKg / 1000, format: (x) => (x >= 100 ? whole(x) : x.toFixed(1)), note: plural(v.strength.hardSets, 'hard set') })
  if (v.weight) out.push({ key: 'weight', label: 'Weight change', value: v.weight.changeKg, format: (x) => `${fmtSigned(x, 1)} kg`, note: `${r.complete ? 'ending at' : 'now'} ${kg(v.weight.endKg)}` })
  if (v.food) out.push({ key: 'food', label: 'Days of food logged', value: v.food.loggedDays, format: whole, note: isNum(v.food.avgKcal) ? `${whole(v.food.avgKcal)} kcal a day` : null })
  return out
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

export function buildYearReview({ payload, lifting, intake, today }: ReviewInput, year: number): YearReview {
  const range = reviewRange(year, today)
  // Logged lifting sessions join the watch's activities, as in Insights.
  const all = mergeLifting(payload, lifting)
  const ins = buildInsights(all, range.from, range.to)
  const days = intake ? within(intake, range.from, range.to) : plainIntake(all, range)

  const chapters = {
    training: trainingChapter(all, ins, range),
    steps: stepsChapter(all, range),
    strength: strengthChapter(lifting, all, range),
    sleep: sleepChapter(all, ins, range),
    heart: heartChapter(all, ins, range),
    weight: weightChapter(all, range),
    food: foodChapter(days, today),
  }
  return {
    range,
    hasData: Object.values(chapters).some((c) => c !== null) || within(all.weights, range.from, range.to).length > 0,
    sentence: sentenceOf(chapters, range),
    wheel: wheelOf(all, ins, days, range),
    head: headOf(chapters, range),
    ...chapters,
    months: monthPanels(all, ins, days, chapters, range, today),
    moments: momentsOf(all, ins, lifting, chapters, range),
  }
}

/** Plates for one side of a 20 kg bar, heaviest first; null when it cannot be loaded from standard plates. */
export function platesFor(weightKg: number): number[] | null {
  let side = Math.round(((weightKg - 20) / 2) * 100) / 100
  if (side <= 0) return null
  const out: number[] = []
  for (const p of [25, 20, 15, 10, 5, 2.5, 1.25]) {
    while (side >= p - 1e-9) { out.push(p); side = Math.round((side - p) * 100) / 100 }
  }
  return side > 0.3 || out.length > 9 ? null : out
}
