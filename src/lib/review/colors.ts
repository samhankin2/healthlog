import type { SportGroup } from '../insights'
import type { ChapterKey } from '../yearReview'

export const SPORT_COLORS: Record<SportGroup, string> = {
  run: 'var(--viz-run)', ride: 'var(--viz-ride)', swim: 'var(--viz-swim)', strength: 'var(--viz-strength)',
  tennis: 'var(--viz-tennis)', hike: 'var(--viz-hike)', pilates: 'var(--viz-pilates)', other: 'var(--viz-other)',
}

/** The light each chapter is lit by: the page's glow drifts from one to the next. */
export const HUES: Record<ChapterKey, string> = {
  training: '#7bd8bb', strength: '#f0b84a', sleep: '#a79df5', heart: '#f58aa0', weight: '#79b8f7', food: '#f3a06c',
}
