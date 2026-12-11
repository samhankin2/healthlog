/**
 * The MCP connector's tools — SPEC §6 "MCP connector".
 *
 * Every tool is a thin wrapper over the existing HTTP API: `call(method, path,
 * { query, body })` runs the real route handler with the caller's own token
 * (server/routes/mcp.js), so validation, household scoping, rate limits and the
 * AI pipeline are exactly the app's. `call` throws a ToolError on a 4xx/5xx.
 * Add a tool here, not a second implementation of a route.
 */
import { today } from './metrics.js'

export class ToolError extends Error {}

const e = encodeURIComponent

/* ---------- schema shorthands ---------- */
const S = (description, extra = {}) => ({ type: 'string', description, ...extra })
const N = (description, extra = {}) => ({ type: 'number', description, ...extra })
const I = (description, extra = {}) => ({ type: 'integer', description, ...extra })
const B = (description) => ({ type: 'boolean', description })
const DATE = (description) => S(`${description} (YYYY-MM-DD, the user's local calendar)`, { pattern: '^\\d{4}-\\d{2}-\\d{2}$' })
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })

const READ = { readOnlyHint: true, openWorldHint: false }
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
const DELETE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false }

/** Drop undefined keys so a partial update only sends what was given. */
function pick(args, keys) {
  const out = {}
  for (const k of keys) if (args[k] !== undefined) out[k] = args[k]
  return out
}

/** The current meal plan (the newest one), or null when there is none. */
async function currentPlan(call) {
  const { plans } = await call('GET', '/api/planner/plans')
  return plans?.[0] ?? null
}

const MEAL_ITEM = obj(
  {
    name: S('Food name'),
    quantity: S('Amount, e.g. "150 g" or "1 cup"'),
    kcal: N('Calories'),
    proteinG: N('Protein, grams'),
    carbsG: N('Carbohydrate, grams'),
    fatG: N('Fat, grams'),
  },
  ['name'],
)

/** @type {{name:string,title:string,description:string,inputSchema:object,annotations:object,run:Function}[]} */
export const TOOLS = [
  /* ================= Food ================= */
  {
    name: 'log_food',
    title: 'Log food from a description',
    description:
      'Log what the user ate, described in plain words ("two eggs on toast and a flat white"). HealthLog asks two AI models, ' +
      'reconciles their estimates and saves the meal (kcal + macros) to the given day. Use this rather than add_meal unless ' +
      'the user gave exact numbers. Set save=false to only estimate. Returns the saved meal, the analysis and an assistant reply.',
    inputSchema: obj(
      {
        text: S('What was eaten, in the user\'s words (portion sizes help)'),
        day: DATE('Day to log it on; defaults to today'),
        save: B('false = estimate only, do not save (default true)'),
      },
      ['text'],
    ),
    annotations: WRITE,
    run: (a, call) => call('POST', '/api/chat', { body: { message: a.text, day: a.day, save: a.save } }),
  },
  {
    name: 'list_meals',
    title: 'List logged meals',
    description: 'Meals logged on a day (or the most recent ones), with kcal, macros and items.',
    inputSchema: obj({ day: DATE('Only this day'), limit: I('Max meals (default 50)', { minimum: 1, maximum: 200 }) }),
    annotations: READ,
    run: (a, call) => call('GET', '/api/meals', { query: { day: a.day, limit: a.limit } }),
  },
  {
    name: 'add_meal',
    title: 'Add a meal with known numbers',
    description: 'Save a meal whose calories and macros are already known (e.g. from a label). For a description, use log_food.',
    inputSchema: obj(
      {
        name: S('Meal name'),
        kcal: N('Calories'),
        proteinG: N('Protein, grams'),
        carbsG: N('Carbohydrate, grams'),
        fatG: N('Fat, grams'),
        day: DATE('Day; defaults to today'),
        eatenAt: S('When it was eaten, ISO 8601 timestamp (optional)'),
        description: S('Optional note'),
        items: { type: 'array', items: MEAL_ITEM, description: 'Optional breakdown' },
      },
      ['name', 'kcal', 'proteinG', 'carbsG', 'fatG'],
    ),
    annotations: WRITE,
    run: (a, call) => call('POST', '/api/meals', { body: a }),
  },
  {
    name: 'update_meal',
    title: 'Edit a logged meal',
    description: 'Change a logged meal (by id from list_meals). Only the fields given change.',
    inputSchema: obj(
      {
        id: S('Meal id'),
        name: S('Meal name'),
        kcal: N('Calories'),
        proteinG: N('Protein, grams'),
        carbsG: N('Carbohydrate, grams'),
        fatG: N('Fat, grams'),
        day: DATE('Move it to this day'),
        description: S('Note'),
        items: { type: 'array', items: MEAL_ITEM },
      },
      ['id'],
    ),
    annotations: WRITE,
    run: (a, call) => call('PUT', `/api/meals/${e(a.id)}`, { body: pick(a, ['name', 'kcal', 'proteinG', 'carbsG', 'fatG', 'day', 'description', 'items']) }),
  },
  {
    name: 'delete_meal',
    title: 'Delete a logged meal',
    description: 'Delete a logged meal by id. Confirm with the user first.',
    inputSchema: obj({ id: S('Meal id') }, ['id']),
    annotations: DELETE,
    run: (a, call) => call('DELETE', `/api/meals/${e(a.id)}`),
  },
  {
    name: 'list_saved_foods',
    title: 'List saved foods',
    description: 'The user\'s saved foods (their own quick-add items with per-serving macros).',
    inputSchema: obj({}),
    annotations: READ,
    run: (a, call) => call('GET', '/api/foods'),
  },
  {
    name: 'get_profile',
    title: 'Get profile and targets',
    description: 'Height, start and goal weight, daily kcal target and macro targets (grams).',
    inputSchema: obj({}),
    annotations: READ,
    run: (a, call) => call('GET', '/api/profile'),
  },
  {
    name: 'update_profile',
    title: 'Update profile and targets',
    description:
      'Change profile fields. Without kcalTarget, the target is recomputed from height/weight/age/sex/activity; an explicit kcalTarget always wins.',
    inputSchema: obj({
      goalWeightKg: N('Goal weight, kg'),
      kcalTarget: I('Daily calorie target'),
      proteinG: I('Daily protein target, grams'),
      carbG: I('Daily carbohydrate target, grams'),
      fatG: I('Daily fat target, grams'),
      heightCm: N('Height, cm'),
      age: I('Age'),
      sex: S('Sex', { enum: ['male', 'female', 'other'] }),
      activityLevel: S('Activity level', { enum: ['sedentary', 'light', 'moderate', 'active', 'very_active'] }),
    }),
    annotations: WRITE,
    run: (a, call) => call('PUT', '/api/profile', { body: a }),
  },

  /* ================= Weight + dashboard ================= */
  {
    name: 'get_dashboard',
    title: 'Dashboard summary',
    description:
      'Current weight, 7-day average, weekly rate, goal progress, streaks, today\'s intake vs target, intake history, ' +
      'observed maintenance (adaptive TDEE) and recent Garmin activity.',
    inputSchema: obj({ days: I('History window in days (default 90)', { minimum: 7, maximum: 730 }) }),
    annotations: READ,
    run: (a, call) => call('GET', '/api/dashboard', { query: { days: a.days } }),
  },
  {
    name: 'list_weights',
    title: 'List weigh-ins',
    description: 'Weigh-ins (kg), oldest first, optionally between two dates.',
    inputSchema: obj({ from: DATE('From'), to: DATE('To') }),
    annotations: READ,
    run: (a, call) => call('GET', '/api/weights', { query: { from: a.from, to: a.to } }),
  },
  {
    name: 'log_weight',
    title: 'Log a weigh-in',
    description: 'Record a weigh-in in kg. One per day: logging the same date again replaces it.',
    inputSchema: obj({ date: DATE('Date; defaults to today'), weightKg: N('Weight, kg', { minimum: 1, maximum: 700 }), note: S('Optional note') }, ['weightKg']),
    annotations: WRITE,
    run: (a, call) => call('POST', '/api/weights', { body: { date: a.date || today(), weightKg: a.weightKg, note: a.note } }),
  },
  {
    name: 'delete_weight',
    title: 'Delete a weigh-in',
    description: 'Delete a weigh-in by id (from list_weights). Confirm with the user first.',
    inputSchema: obj({ id: S('Weigh-in id') }, ['id']),
    annotations: DELETE,
    run: (a, call) => call('DELETE', `/api/weights/${e(a.id)}`),
  },

  /* ================= Lifting (read-only) ================= */
  {
    name: 'get_lifting',
    title: 'Lifting log',
    description: 'Exercises, workouts (with sets: weightKg, reps, rpe) and routines, optionally limited to a date range. Read-only.',
    inputSchema: obj({ from: DATE('Workouts from'), to: DATE('Workouts to') }),
    annotations: READ,
    run: (a, call) => call('GET', '/api/lifting', { query: { from: a.from, to: a.to } }),
  },
  {
    name: 'get_workout',
    title: 'One workout',
    description: 'A single workout with all its sets, by id.',
    inputSchema: obj({ id: S('Workout id') }, ['id']),
    annotations: READ,
    run: (a, call) => call('GET', `/api/lifting/workouts/${e(a.id)}`),
  },

  /* ================= Garmin / activity (read-only) ================= */
  {
    name: 'list_activities',
    title: 'Garmin activities',
    description: 'Recorded activities (runs, rides, gym…) newest first: duration, distance, kcal, heart rate, training effect.',
    inputSchema: obj({
      limit: I('Max activities (default 50)', { minimum: 1, maximum: 200 }),
      before: S('Only activities that started before this local timestamp (for paging)'),
    }),
    annotations: READ,
    run: (a, call) => call('GET', '/api/activities', { query: { limit: a.limit, before: a.before } }),
  },
  {
    name: 'get_daily_activity',
    title: 'Daily activity (steps, sleep, calories)',
    description: 'Per-day watch data: steps, active/total kcal, resting heart rate, sleep, intensity minutes.',
    inputSchema: obj({ from: DATE('From'), to: DATE('To') }),
    annotations: READ,
    run: (a, call) => call('GET', '/api/activity/daily', { query: { from: a.from, to: a.to } }),
  },
  {
    name: 'get_garmin_status',
    title: 'Garmin sync status',
    description: 'Whether Garmin is connected, when it last synced, and any sync error.',
    inputSchema: obj({}),
    annotations: READ,
    run: (a, call) => call('GET', '/api/garmin'),
  },

  /* ================= Meal plan ================= */
  {
    name: 'get_household',
    title: 'Meal-plan household',
    description: 'The household sharing the meal plan: members (ids for rate_meal\'s ratedAs) and the partner link.',
    inputSchema: obj({}),
    annotations: READ,
    run: (a, call) => call('GET', '/api/planner/household'),
  },
  {
    name: 'get_meal_plan',
    title: 'Get the meal plan',
    description:
      'Dinners planned night by night. Without start, returns the current plan (the newest one) in full. Each night has a kind ' +
      '(dish, out, leftovers, takeaway), the linked meal (dishId) if known, and the words typed (raw).',
    inputSchema: obj({ start: DATE('First night'), days: I('Number of nights (1-42, default 7)', { minimum: 1, maximum: 42 }) }),
    annotations: READ,
    run: async (a, call) => {
      let { start, days } = a
      let plan = null
      if (!start) {
        plan = await currentPlan(call)
        start = plan?.start || today()
        days = days || plan?.nights || 7
      }
      const { week } = await call('GET', '/api/planner/week', { query: { start, days: days || 7 } })
      return { plan, week }
    },
  },
  {
    name: 'list_meal_plans',
    title: 'List meal plans',
    description: 'Meal plans (start night, number of nights, end), newest first. The newest is the current plan.',
    inputSchema: obj({}),
    annotations: READ,
    run: (a, call) => call('GET', '/api/planner/plans'),
  },
  {
    name: 'start_meal_plan',
    title: 'Start a meal plan',
    description: 'Start a new plan on any night, for 1-28 nights. A plan running past that night ends the night before.',
    inputSchema: obj({ start: DATE('First night'), nights: I('Nights (default 7)', { minimum: 1, maximum: 28 }) }, ['start']),
    annotations: WRITE,
    run: (a, call) => call('POST', '/api/planner/plans', { body: { start: a.start, nights: a.nights ?? 7 } }),
  },
  {
    name: 'set_dinner',
    title: 'Plan a night\'s dinner',
    description:
      'Set one night\'s dinner. Usually pass text, written as the user would ("chicken curry, rice") - HealthLog links it to a ' +
      'known meal when it can (code first, then AI). Or pass dishId (from list_planner_meals) to link exactly, or kind ' +
      'out/leftovers/takeaway for a night without cooking. Replaces whatever was planned that night.',
    inputSchema: obj(
      {
        date: DATE('The night'),
        text: S('The dinner in words'),
        dishId: S('A meal id from list_planner_meals'),
        optionIds: { type: 'array', items: S('Variation id'), description: 'With dishId: chosen variations' },
        kind: S('dish (default), out, leftovers or takeaway', { enum: ['dish', 'out', 'leftovers', 'takeaway'] }),
        note: S('Optional note for the night'),
      },
      ['date'],
    ),
    annotations: WRITE,
    run: async (a, call) => {
      const slot = `/api/planner/slots/${e(a.date)}`
      if ((a.kind && a.kind !== 'dish') || a.dishId) {
        return call('PUT', slot, { body: { kind: a.kind || 'dish', dishId: a.dishId, optionIds: a.optionIds, note: a.note } })
      }
      if (!a.text) throw new ToolError('Give text, dishId, or a kind of out/leftovers/takeaway.')
      const set = await call('PUT', `${slot}/text`, { body: { text: a.text } })
      if (!set.pending) return set
      // The app does this in the background; here, wait for it so the answer is final.
      const match = await call('POST', `${slot}/match`)
      return { entry: match.entry ?? set.entry, linked: Boolean(match.matched), didYouMean: match.candidates }
    },
  },
  {
    name: 'clear_dinner',
    title: 'Clear a night',
    description: 'Remove whatever is planned for a night.',
    inputSchema: obj({ date: DATE('The night') }, ['date']),
    annotations: DELETE,
    run: (a, call) => call('DELETE', `/api/planner/slots/${e(a.date)}`),
  },
  {
    name: 'move_dinner',
    title: 'Move a dinner to another night',
    description: 'Move a planned dinner to another night. If that night is taken, the two swap.',
    inputSchema: obj({ from: DATE('From night'), to: DATE('To night') }, ['from', 'to']),
    annotations: WRITE,
    run: (a, call) => call('POST', '/api/planner/slots/move', { body: { from: a.from, to: a.to } }),
  },
  {
    name: 'list_planner_meals',
    title: 'Household meals',
    description:
      'Every meal the household cooks: id, name, tags, effort, variations (options), how often and when last cooked, ' +
      'ratings and notes. Use it to suggest dinners and to find a dishId.',
    inputSchema: obj({}),
    annotations: READ,
    run: (a, call) => call('GET', '/api/planner/meals'),
  },
  {
    name: 'add_planner_meal',
    title: 'Add a household meal',
    description: 'Add a meal to the household\'s list. If the name (or an alias) already exists, that meal is returned instead.',
    inputSchema: obj({ name: S('Meal name') }, ['name']),
    annotations: WRITE,
    run: (a, call) => call('POST', '/api/planner/meals', { body: { name: a.name } }),
  },
  {
    name: 'rate_meal',
    title: 'Rate a meal',
    description: 'Thumbs and/or stars for a meal (optionally one variation), for both of the household or one member. All empty clears it.',
    inputSchema: obj(
      {
        dishId: S('Meal id'),
        optionId: S('Variation id (optional)'),
        ratedAs: S('"both", "me", or a member id from get_household'),
        thumbs: I('1 = up, -1 = down', { enum: [1, -1] }),
        stars: I('1-5', { minimum: 1, maximum: 5 }),
      },
      ['dishId', 'ratedAs'],
    ),
    annotations: WRITE,
    run: (a, call) => call('PUT', '/api/planner/ratings', { body: a }),
  },
  {
    name: 'get_meal_history',
    title: 'What we have eaten',
    description: 'Dinner history: what was cooked when, for spotting what has not been had in a while.',
    inputSchema: obj({}),
    annotations: READ,
    run: (a, call) => call('GET', '/api/planner/history'),
  },

  /* ---------- want to make ---------- */
  {
    name: 'list_wants',
    title: 'Want-to-make list',
    description: 'Open want-to-make lines: dishes the household wants to cook, with how much (level 1-3).',
    inputSchema: obj({}),
    annotations: READ,
    run: (a, call) => call('GET', '/api/planner/wants'),
  },
  {
    name: 'add_want',
    title: 'Add to want-to-make',
    description: 'Add a line to the want-to-make list, in words. It is linked to a known meal when one matches.',
    inputSchema: obj({ text: S('The dish, in words (max 500 chars)'), level: I('How much: 1 a little, 2 (default), 3 a lot', { minimum: 1, maximum: 3 }) }, ['text']),
    annotations: WRITE,
    run: async (a, call) => {
      const r = await call('POST', '/api/planner/wants', { body: { text: a.text, level: a.level } })
      if (!r.pending) return r
      const m = await call('POST', `/api/planner/wants/${e(r.want.id)}/match`)
      return { want: m.want ?? r.want, linked: Boolean(m.matched), didYouMean: m.candidates }
    },
  },
  {
    name: 'update_want',
    title: 'Edit or tick off a want',
    description: 'Change a want-to-make line\'s words or level, or mark it done.',
    inputSchema: obj({ id: S('Want id'), text: S('New words'), level: I('1-3', { minimum: 1, maximum: 3 }), done: B('true ticks it off') }, ['id']),
    annotations: WRITE,
    run: (a, call) => call('PUT', `/api/planner/wants/${e(a.id)}`, { body: pick(a, ['text', 'level', 'done']) }),
  },
  {
    name: 'delete_want',
    title: 'Remove a want',
    description: 'Delete a want-to-make line.',
    inputSchema: obj({ id: S('Want id') }, ['id']),
    annotations: DELETE,
    run: (a, call) => call('DELETE', `/api/planner/wants/${e(a.id)}`),
  },

  /* ---------- shopping ---------- */
  {
    name: 'get_shopping_list',
    title: 'Shopping list',
    description:
      'The shopping list for a plan, keyed by its first night. Without week, the current plan\'s list. Items have name, qty, ' +
      'section, checked, and which meals need them.',
    inputSchema: obj({ week: DATE('First night of the plan the list is for') }),
    annotations: READ,
    run: async (a, call) => {
      const week = a.week || (await currentPlan(call))?.start || today()
      return call('GET', '/api/planner/shopping', { query: { week } })
    },
  },
  {
    name: 'add_shopping_item',
    title: 'Add to the shopping list',
    description: 'Add an item to a plan\'s shopping list. Without week, the current plan\'s list.',
    inputSchema: obj(
      { name: S('Item'), qty: S('Quantity, e.g. "2" or "500 g"'), section: S('Shop section, e.g. "produce"'), week: DATE('First night of the plan') },
      ['name'],
    ),
    annotations: WRITE,
    run: async (a, call) => {
      const week = a.week || (await currentPlan(call))?.start || today()
      return call('POST', '/api/planner/shopping/items', { body: { week, name: a.name, qty: a.qty, section: a.section } })
    },
  },
  {
    name: 'update_shopping_item',
    title: 'Tick or edit a shopping item',
    description: 'Tick an item off (checked) or change its quantity or section, by id from get_shopping_list.',
    inputSchema: obj({ id: S('Item id'), checked: B('Ticked off'), qty: S('Quantity'), section: S('Shop section') }, ['id']),
    annotations: WRITE,
    run: (a, call) => call('PUT', `/api/planner/shopping/items/${e(a.id)}`, { body: pick(a, ['checked', 'qty', 'section']) }),
  },
  {
    name: 'remove_shopping_item',
    title: 'Remove a shopping item',
    description: 'Remove an item from the shopping list.',
    inputSchema: obj({ id: S('Item id') }, ['id']),
    annotations: DELETE,
    run: (a, call) => call('DELETE', `/api/planner/shopping/items/${e(a.id)}`),
  },
]

export const INSTRUCTIONS =
  'HealthLog is the user\'s own weight, food and meal-plan tracker. Dates are YYYY-MM-DD in the user\'s local calendar - ' +
  'pass today\'s date explicitly when you know it. To log food from a description use log_food (it runs HealthLog\'s ' +
  'two-model estimate); use add_meal only for exact numbers. The meal plan is shared with the user\'s partner, so changes ' +
  'to dinners, wants and the shopping list are visible to both. Ask before deleting anything.'
