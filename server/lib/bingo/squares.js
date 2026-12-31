/**
 * The 2027 bingo card: 36 squares, in card order (six rows of six).
 *
 * kind:
 *   once    crossed off by hand (practice: true also keeps a log of tries)
 *   count   crosses itself off when `count` of `of` reaches `goal`
 *   streak  `goal` days in a row, once it has been started
 *   garmin  a watch activity that beats `target`; asks before crossing off
 *
 * `card` is the wording on the square (\n = line break), `rule` the default
 * "what counts", which the user can edit.
 */
export const YEAR = 2027
export const YEAR_START = `${YEAR}-01-01`
export const YEAR_END = `${YEAR}-12-31`

export const SQUARES = [
  { key: 'muscle-up', card: 'Muscle\nup', name: 'Muscle up', kind: 'once', practice: true, rule: 'One clean rep.' },
  { key: 'bakes', card: 'Bake\n5 new things', name: 'Bake 5 new things', kind: 'count', of: 'bake', goal: 5, unit: 'bakes', rule: 'Something I haven’t baked before.' },
  { key: 'films', card: 'Watch 100 films', name: '100 films', kind: 'count', of: 'film', goal: 100, unit: 'films', rule: 'Every film I watch to the end. Rewatches count.' },
  { key: 'drive', card: 'Learn to drive', name: 'Learn to drive', kind: 'once', rule: 'Pass the driving test.' },
  { key: 'l-sit', card: 'L-sit\n30 secs', name: 'L-sit for 30 seconds', kind: 'once', practice: true, rule: '30 seconds in one go.' },
  { key: 'camping', card: 'Go\ncamping', name: 'Go camping', kind: 'once', rule: 'At least one night in a tent.' },

  { key: 'afl', card: 'Play one AFL game', name: 'Play one AFL game', kind: 'once', rule: 'A proper game, not just a kick.' },
  { key: '75-hard', card: '75\nHard', name: '75 Hard', kind: 'streak', goal: 75, tasks: ['Workout one', 'Workout two, outdoors', 'Stick to the diet', 'Drink 3.8 litres of water', 'Read 10 pages', 'Progress photo'], rule: 'All six, every day, for 75 days.' },
  { key: 'books', card: 'Read 25 books', name: '25 books', kind: 'count', of: 'book', goal: 25, unit: 'books', rule: 'Finished in 2027. Audiobooks count.' },
  { key: 'no-social', card: '30 days\nno social media', name: '30 days no social media', kind: 'streak', goal: 30, rule: 'No scrolling, on any device.' },
  { key: 'ride-100', card: '100 km bike ride', name: '100 km bike ride', kind: 'garmin', sport: 'ride', minM: 100_000, rule: 'One ride of 100 km or more on Garmin.' },
  { key: '45-days', card: '45 days of something', name: '45 days of something', kind: 'streak', goal: 45, habit: true, rule: 'The same thing every day.' },

  { key: 'veg', card: 'New veg each month', name: 'New vegetable each month', kind: 'count', of: 'veg', goal: 12, unit: 'new veg', rule: 'One I’ve never cooked before, eaten in that month.' },
  { key: 'flags', card: 'Flags and capitals', name: 'Flags and capitals', kind: 'count', of: 'flag', goal: 195, unit: 'flags and capitals', rule: 'I can name the country from its flag, and its capital.' },
  { key: 'cinema', card: '25 cinema trips', name: '25 cinema trips', kind: 'count', of: 'cinema', goal: 25, unit: 'cinema trips', rule: 'Films I log as seen at the cinema.' },
  { key: 'hike', card: 'Multi-day\nhike', name: 'Multi-day hike', kind: 'once', rule: 'Two days or more, carrying my own gear.' },
  { key: 'handstand', card: 'Handstand', name: 'Handstand', kind: 'once', practice: true, rule: 'Hold it for 10 seconds, away from a wall.' },
  { key: 'bikepacking', card: 'Bike-\npacking trip', name: 'Bikepacking trip', kind: 'once', rule: 'At least one night away, everything on the bike.' },

  { key: 'cuisines', card: 'Try 10 new cuisines', name: '10 new cuisines', kind: 'count', of: 'cuisine', goal: 10, unit: 'new cuisines', rule: 'One I haven’t eaten before. Eating out or cooking it both count.' },
  { key: 'bbq', card: 'BBQ in the park', name: 'BBQ in the park', kind: 'once', rule: 'Cooked and eaten in a park.' },
  { key: 'sew', card: 'Sew something', name: 'Sew something', kind: 'once', rule: 'Something finished that gets used or worn.' },
  { key: 'teeth', card: 'Sort\nteeth', name: 'Sort teeth', kind: 'once', rule: 'Dentist visit and any treatment finished.' },
  { key: 'run-5k', card: 'Sub 18:30\n5 km', name: '5 km under 18:30', kind: 'garmin', sport: 'run', minM: 4950, perM: 5000, target: 1110, rule: 'A run of 5 km or more on Garmin, at an average pace under 3:42 per km.' },
  { key: 'brick-phone', card: '30 days brick phone', name: 'Brick phone', kind: 'streak', goal: 30, rule: 'Calls and texts only.' },

  { key: 'scuba', card: 'Scuba\ndive', name: 'Scuba dive', kind: 'once', rule: 'One dive in open water.' },
  { key: 'run-10k', card: 'Sub 40:00\n10 km', name: '10 km under 40:00', kind: 'garmin', sport: 'run', minM: 9900, perM: 10_000, target: 2400, rule: 'A run of 10 km or more on Garmin, at an average pace under 4:00 per km.' },
  { key: 'restaurants', card: 'Try 5 new restaurants', name: '5 new restaurants', kind: 'count', of: 'restaurant', goal: 5, unit: 'new restaurants', rule: 'The five on my list, in any order.' },
  { key: 'marathon', card: 'Marathon', name: 'Marathon', kind: 'garmin', sport: 'run', minM: 42_000, maxM: 45_000, rule: 'A marathon, finished, recorded on Garmin.' },
  { key: 'promoted', card: 'Get\npromoted', name: 'Get promoted', kind: 'once', rule: 'New title or new level, in writing.' },
  { key: 'pasta', card: 'Pasta from scratch', name: 'Pasta from scratch', kind: 'once', rule: 'Dough made and shaped by hand.' },

  { key: 'dates', card: '25 proper dates', name: '25 proper dates', kind: 'count', of: 'date', goal: 25, unit: 'proper dates', rule: 'Planned, out of the house, phones away.' },
  { key: 'no-screens', card: 'Weekend\nno screens', name: 'Full weekend, no screens', kind: 'once', rule: 'Friday night to Sunday night.' },
  { key: 'train-lines', card: 'End of every train line', name: 'End of every train line', kind: 'count', of: 'line', goal: 17, unit: 'train line ends', rule: 'The last station on each Metro line.' },
  { key: 'film-countries', card: '15 films, 15 countries', name: '15 films from 15 countries', kind: 'count', of: 'film-country', goal: 15, unit: 'film countries', rule: 'Each film counts for one country.' },
  { key: 'ultra', card: 'Ultra-\nmarathon', name: 'Ultramarathon', kind: 'garmin', sport: 'run', minM: 45_000, rule: 'One run of 45 km or more on Garmin.' },
  { key: 'journal', card: 'Weekly journal', name: 'Weekly journal', kind: 'count', of: 'journal', goal: 52, unit: 'weekly journals', rule: 'One entry a week, with goals for the week.' },
]

export const SQUARE_BY_KEY = new Map(SQUARES.map((s) => [s.key, s]))

/** The 14 lines: rows, columns, then the two diagonals. Each is six card positions. */
export const LINES = (() => {
  const six = [0, 1, 2, 3, 4, 5]
  const words = ['one', 'two', 'three', 'four', 'five', 'six']
  return [
    ...six.map((r) => ({ id: `row-${r + 1}`, name: `Row ${words[r]}`, cells: six.map((c) => r * 6 + c) })),
    ...six.map((c) => ({ id: `col-${c + 1}`, name: `Column ${words[c]}`, cells: six.map((r) => r * 6 + c) })),
    { id: 'diag-down', name: 'Diagonal down', cells: six.map((i) => i * 7) },
    { id: 'diag-up', name: 'Diagonal up', cells: six.map((i) => 30 - i * 5) },
  ]
})()
