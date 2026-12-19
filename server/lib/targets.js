/**
 * Dated targets — SPEC §6 "Target periods".
 *
 * A target period sets the calorie (and optionally macro) target for a range of
 * days. Periods never overlap, so a day has at most one. Days outside every
 * period use the profile's targets. Past days keep whatever target they had
 * unless a period covering them is added, edited or removed.
 */
import { iso } from './shape.js'

/** DB row → API payload. */
export function targetPeriodPayload(row) {
  if (!row) return null
  return {
    id: row.id,
    startDate: row.start_date,
    endDate: row.end_date ?? null,
    kcalTarget: Number(row.kcal_target),
    proteinG: row.protein_g == null ? null : Number(row.protein_g),
    carbG: row.carb_g == null ? null : Number(row.carb_g),
    fatG: row.fat_g == null ? null : Number(row.fat_g),
    note: row.note ?? null,
    createdAt: iso(row.created_at),
  }
}

/** All of a user's periods, oldest first, as payloads. */
export function loadTargetPeriods(db, userId) {
  return db
    .prepare('SELECT * FROM target_periods WHERE user_id = ? ORDER BY start_date ASC, created_at ASC')
    .all(userId)
    .map(targetPeriodPayload)
}

/** The period covering `day`, or null. */
export function periodForDay(periods, day) {
  for (const p of periods) {
    if (p.startDate <= day && (p.endDate === null || day <= p.endDate)) return p
  }
  return null
}

/**
 * The targets that apply on `day`: the covering period's, with any macro it
 * leaves blank taken from the profile; otherwise the profile's.
 * @returns {{ kcalTarget:number|null, proteinG:number|null, carbG:number|null, fatG:number|null, periodId:string|null }}
 */
export function targetsForDay(periods, profile, day) {
  const base = {
    kcalTarget: profile?.kcalTarget ?? null,
    proteinG: profile?.proteinG ?? null,
    carbG: profile?.carbG ?? null,
    fatG: profile?.fatG ?? null,
  }
  const p = periodForDay(periods, day)
  if (!p) return { ...base, periodId: null }
  return {
    kcalTarget: p.kcalTarget,
    proteinG: p.proteinG ?? base.proteinG,
    carbG: p.carbG ?? base.carbG,
    fatG: p.fatG ?? base.fatG,
    periodId: p.id,
  }
}

/** The first period (other than `exceptId`) that shares a day with [start, end]. */
export function findOverlap(periods, start, end, exceptId = null) {
  const hi = end ?? '9999-12-31'
  return (
    periods.find((p) => p.id !== exceptId && p.startDate <= hi && start <= (p.endDate ?? '9999-12-31')) ?? null
  )
}
