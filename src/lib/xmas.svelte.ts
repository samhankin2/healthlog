/**
 * Christmas mode — SPEC §6 "Christmas mode". While the account's switch is on,
 * the days in `profile.xmas` take no logging and count for nothing. The server
 * enforces both; this module lets the views hide the logging buttons and leave
 * those days out of what they work out on the device.
 */
import { today } from './format'
import { app } from './state.svelte'

/** Today, kept current while the app stays open, so logging returns by itself afterwards. */
const clock = $state({ day: today() })
const tick = (): void => { clock.day = today() }
window.setInterval(tick, 60_000)
document.addEventListener('visibilitychange', tick)

/** Is `day` one that does not count? */
export function onXmas(day: string): boolean {
  const xmas = app.profile?.xmas
  return Boolean(xmas?.on && day >= xmas.from && day <= xmas.to)
}

/** Is logging off right now? */
export const xmasNow = (): boolean => onXmas(clock.day)

/** The rows (weigh-ins, workouts, daily numbers) that count. */
export function counted<T extends { day: string } | { date: string }>(rows: T[]): T[] {
  return app.profile?.xmas?.on ? rows.filter((row) => !onXmas('day' in row ? row.day : row.date)) : rows
}
