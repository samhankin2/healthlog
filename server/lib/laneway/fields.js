/**
 * Laneway: checking what a request body says. Each returns undefined for a
 * field that wasn't given (leave it alone) and null for one that was emptied.
 */
import { HttpError } from '../http.js'
import { requireDay } from '../planner/week.js'

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

export const text = (v, field, max, { required = false } = {}) => {
  if (v === undefined && !required) return undefined
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
    if (required) throw new HttpError(400, `${field} is required`)
    return null
  }
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text`)
  const s = v.replace(/\s+/g, ' ').trim()
  if (s.length > max) throw new HttpError(400, `${field} is too long (max ${max} characters)`)
  return s
}
/** A web address that is safe to open from a button. */
export const webLink = (v, field) => {
  const s = text(v, field, 500)
  if (s && !(/^https?:\/\//i.test(s) && URL.canParse(s))) throw new HttpError(400, `${field} must be a web link`)
  return s
}
export const longText = (v, field, max) => {
  if (v === undefined) return undefined
  if (v === null || (typeof v === 'string' && !v.trim())) return null
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text`)
  if (v.length > max) throw new HttpError(400, `${field} is too long (max ${max} characters)`)
  return v.trim()
}
export const oneOf = (v, field, list, fallback) => {
  if (v === undefined || v === null) return fallback
  if (!list.includes(v)) throw new HttpError(400, `${field} must be one of ${list.join(', ')}`)
  return v
}
export const dayOrNull = (v, field) => (v === undefined ? undefined : v === null || v === '' ? null : requireDay(v, field))
export const timeOrNull = (v, field) => {
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  if (typeof v !== 'string' || !TIME_RE.test(v)) throw new HttpError(400, `${field} must be a time like 18:30`)
  return v
}
export const coord = (v, field, limit) => {
  if (v === undefined) return undefined
  if (v === null) return null
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > limit) throw new HttpError(400, `${field} must be a number`)
  return v
}
export const bool01 = (v) => (v === undefined ? undefined : v ? 1 : 0)
export const stars = (v) => {
  if (v === undefined || v === null) return v
  if (!Number.isInteger(v) || v < 1 || v > 5) throw new HttpError(400, 'rating must be 1 to 5')
  return v
}

/** Weekdays, 0 = Monday, sorted. */
export const weekdays = (v, field) => {
  if (v === undefined) return undefined
  const days = v ?? []
  if (!Array.isArray(days) || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    throw new HttpError(400, `${field} must be weekdays 0 (Monday) to 6 (Sunday)`)
  }
  return [...new Set(days)].sort()
}

export const parseJson = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback
  } catch {
    return fallback
  }
}
