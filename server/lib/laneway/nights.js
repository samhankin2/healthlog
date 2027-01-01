/**
 * Laneway's dinners out, as nights of the meal plan — SPEC §6 "Laneway".
 *
 * Laneway owns a dinner out: the meal plan reads it from `lw_plans` and keeps
 * no copy, so the two can't disagree. A night's own `plan_entries` row always
 * wins over it. Only `lw_*` tables here: planner/week.js imports this file.
 */
import { HttpError } from '../http.js'

/** The link between the calendar and the meal plan (on unless switched off). */
export function mealSyncOn(db, householdId) {
  return db.prepare('SELECT meal_sync FROM lw_settings WHERE household_id = ?').get(householdId)?.meal_sync !== 0
}

/** The dinners out the meal plan shows from `start` to `end`, one a night (the first one made), as `plan_entries`-shaped rows. */
export function lanewayNights(db, householdId, start, end) {
  if (!mealSyncOn(db, householdId)) return []
  const plans = db
    .prepare(
      `SELECT * FROM lw_plans WHERE household_id = ? AND dinner_out = 1 AND meal_cleared = 0 AND date BETWEEN ? AND ?
        ORDER BY date, created_at, rowid`,
    )
    .all(householdId, start, end)
  return plans
    .filter((p, i) => p.date !== plans[i - 1]?.date)
    .map((p) => ({
      id: `laneway:${p.id}`,
      plan_id: p.id,
      date: p.date,
      slot: 'dinner',
      kind: 'out',
      status: 'planned',
      raw: `Out: ${p.title}`.slice(0, 200),
      note: 'From Laneway',
      created_at: p.created_at,
      updated_at: p.updated_at,
    }))
}

export const lanewayNight = (db, householdId, date) => lanewayNights(db, householdId, date, date)[0] ?? null

/** The night was cleared in the meal plan: its dinners out stay on our calendar but off the meal plan. */
export function hideLanewayNight(db, householdId, date) {
  db.prepare("UPDATE lw_plans SET meal_cleared = 1, updated_at = datetime('now') WHERE household_id = ? AND date = ? AND dinner_out = 1").run(householdId, date)
}

/** The night was dragged in the meal plan: the plan itself changes date. Not one that is booked, or an event on its own day. */
export function moveLanewayNight(db, night, to) {
  const plan = db
    .prepare('SELECT p.title, p.date, p.label, e.event_date FROM lw_plans p LEFT JOIN lw_places e ON e.id = p.place_id WHERE p.id = ?')
    .get(night.plan_id)
  if (plan.label === 'Booking' || plan.label === 'Tickets' || plan.event_date === plan.date) {
    throw new HttpError(409, `${plan.title} is fixed for that date. If it has changed, move it in Laneway.`)
  }
  db.prepare("UPDATE lw_plans SET date = ?, updated_at = datetime('now') WHERE id = ?").run(to, night.plan_id)
}
