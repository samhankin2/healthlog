<script lang="ts" module>
  // Survives tab switches within a session; the weight chart keeps its own range.
  let rememberedRange = 30
  /** The last ordinary range (not Period), for the stats switch to go back to. */
  let rememberedPlainRange = 30
</script>

<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import Icon from '../lib/components/Icon.svelte'
  import SegmentedControl from '../lib/components/SegmentedControl.svelte'
  import StatTile from '../lib/components/StatTile.svelte'
  import MacroBar from '../lib/components/MacroBar.svelte'
  import IntakeCarousel, { type CarouselSlide } from '../lib/panels/IntakeCarousel.svelte'
  import { actions, app, navigate } from '../lib/state.svelte'
  import { addDays, daysApart, fmtNumber, fmtShort, fmtTime, fmtWithDay, fromDateInputValue, toDateInputValue, today } from '../lib/format'
  import { KCAL_PER_KG, ON_TARGET_TOLERANCE, summarize, trimLeadingEmpty, weekStartOf, weeklyRollups } from '../lib/intakeStats'
  import type { Intake, IntakeHistoryDay } from '../lib/types'

  const RANGES = [
    { value: '7', label: '7d' },
    { value: '30', label: '30d' },
    { value: '90', label: '90d' },
    { value: '365', label: '1y' },
    { value: '0', label: 'All' },
  ]

  /** Range value for "the current dated target period" (SPEC §6 "Target periods"). */
  const PERIOD = -1

  const todayDay = today()
  const thisWeek = weekStartOf(todayDay)
  let range = $state(rememberedRange)
  /** Mirrors rememberedPlainRange reactively for the stats switch label. */
  let rememberedPlainRangeView = $derived(range === PERIOD ? rememberedPlainRange : range)
  let intake = $state<Intake | null>(null)
  let history = $state<IntakeHistoryDay[]>([])
  let loading = $state(true)
  let error = $state('')
  let requestId = 0

  /** The day the summary card and meal list describe; today unless the user steps back. */
  let selectedDay = $state(todayDay)
  let dayLoading = $state(false)
  let dayError = $state('')
  /** Meal loads run one after another, so the last day asked for is the one left in state. */
  let dayLoadChain: Promise<void> = Promise.resolve()

  let profile = $derived(app.profile)
  let isToday = $derived(selectedDay === todayDay)
  /** The history row for the selected day: it carries the target that applied then (SPEC §6 "Target periods"). */
  let selectedRow = $derived(history.find((day) => day.day === selectedDay) ?? null)
  /** A row's own target when the server sent one, else the profile's. */
  function ownOr<T>(own: T | null | undefined, fallback: T | null): T | null {
    return own === undefined ? fallback : own
  }
  let target = $derived(
    isToday
      ? (intake?.kcalTarget ?? profile?.kcalTarget ?? null)
      : ownOr(selectedRow?.kcalTarget, profile?.kcalTarget ?? null),
  )
  let dayMacroTargets = $derived({
    proteinG: isToday ? ownOr(intake?.proteinTargetG, profile?.proteinG ?? null) : ownOr(selectedRow?.proteinTargetG, profile?.proteinG ?? null),
    carbG: isToday ? ownOr(intake?.carbTargetG, profile?.carbG ?? null) : ownOr(selectedRow?.carbTargetG, profile?.carbG ?? null),
    fatG: isToday ? ownOr(intake?.fatTargetG, profile?.fatG ?? null) : ownOr(selectedRow?.fatTargetG, profile?.fatG ?? null),
  })
  /** Today's macro targets, for the history slides' fallback and legend. */
  let todayMacroTargets = $derived({
    proteinG: ownOr(intake?.proteinTargetG, profile?.proteinG ?? null),
    carbG: ownOr(intake?.carbTargetG, profile?.carbG ?? null),
    fatG: ownOr(intake?.fatTargetG, profile?.fatG ?? null),
  })
  let todayTarget = $derived(intake?.kcalTarget ?? profile?.kcalTarget ?? null)
  let activePeriod = $derived(intake?.targetPeriod ?? null)
  let nextPeriod = $derived(intake?.nextTargetPeriod ?? null)
  let dayMeals = $derived(app.meals.filter((meal) => meal.day === selectedDay).sort((a, b) => a.eatenAt.localeCompare(b.eatenAt)))
  /** Today comes from the server's intake; a past day is the sum of its meals. */
  let shown = $derived.by(() => {
    if (isToday && intake) return { kcal: intake.kcal, proteinG: intake.proteinG, carbG: intake.carbG, fatG: intake.fatG }
    return dayMeals.reduce(
      (sum, meal) => ({ kcal: sum.kcal + meal.kcal, proteinG: sum.proteinG + meal.proteinG, carbG: sum.carbG + meal.carbsG, fatG: sum.fatG + meal.fatG }),
      { kcal: 0, proteinG: 0, carbG: 0, fatG: 0 },
    )
  })
  let remaining = $derived(target !== null ? Math.round(target - shown.kcal) : null)
  let todayPct = $derived(target ? Math.round((shown.kcal / target) * 100) : null)
  let dayLabel = $derived(isToday ? `Today · ${fmtWithDay(selectedDay)}` : fmtWithDay(selectedDay))

  /** The window shown: N completed days + today, or everything since the first log. */
  /** The dated target covering today, if any: offered as its own range. */
  let period = $derived(intake?.targetPeriod ?? app.metrics?.intake?.targetPeriod ?? null)
  /** The stats section's own switch: the last ordinary range vs this period. */
  let statsOptions = $derived([
    { value: String(rememberedPlainRangeView), label: rememberedPlainRangeView === 0 ? 'All time' : `Last ${rememberedPlainRangeView} days` },
    { value: String(PERIOD), label: 'This period' },
  ])
  let rangeOptions = $derived(period ? [{ value: String(PERIOD), label: 'Period' }, ...RANGES] : RANGES)
  let series = $derived(
    range === PERIOD && period
      ? history.filter((day) => day.day >= period.startDate && (day.targetPeriodId ?? null) === period.id)
      : range === 0 ? trimLeadingEmpty(history) : history,
  )
  let summary = $derived(summarize(series, todayTarget, todayDay))
  let weeks = $derived(weeklyRollups(series, todayTarget))
  let rangeLabel = $derived(
    range === PERIOD && period ? 'this period so far' : range === 0 ? 'all time' : `the last ${range} days`,
  )

  let slides = $derived<CarouselSlide[]>([
    { metric: 'kcal', label: 'Calories', unit: 'kcal', target: todayTarget, average: summary.avgKcal, colorVar: '--color-accent', softVar: '--color-accent-soft' },
    { metric: 'proteinG', label: 'Protein', unit: 'g', target: todayMacroTargets.proteinG, average: summary.avgProteinG, colorVar: '--color-protein', softVar: '--color-protein-soft' },
    { metric: 'carbsG', label: 'Carbs', unit: 'g', target: todayMacroTargets.carbG, average: summary.avgCarbsG, colorVar: '--color-carb', softVar: '--color-carb-soft' },
    { metric: 'fatG', label: 'Fat', unit: 'g', target: todayMacroTargets.fatG, average: summary.avgFatG, colorVar: '--color-fat', softVar: '--color-fat-soft' },
  ])

  let macroTargets = $derived([
    { key: 'protein', label: 'Protein', eaten: shown.proteinG, goal: dayMacroTargets.proteinG },
    { key: 'carb', label: 'Carbs', eaten: shown.carbG, goal: dayMacroTargets.carbG },
    { key: 'fat', label: 'Fat', eaten: shown.fatG, goal: dayMacroTargets.fatG },
  ])
  let hasMacroTargets = $derived(macroTargets.some((macro) => macro.goal !== null && macro.goal > 0))

  onMount(() => {
    void load()
    void showDay(todayDay)
  })

  // Meals in state are the Chat/History day; hand back today's when leaving a past day.
  onDestroy(() => {
    if (selectedDay !== todayDay) void actions.loadMeals(todayDay).catch(() => {})
  })

  function showDay(day: string): Promise<void> {
    if (day > todayDay) day = todayDay
    selectedDay = day
    dayError = ''
    dayLoading = true
    dayLoadChain = dayLoadChain.then(async () => {
      if (selectedDay !== day) return // a newer day was picked while this one waited
      try {
        await actions.loadMeals(day)
      } catch (cause) {
        // Today still shows the server's totals; a past day needs its meals.
        if (selectedDay === day && day !== todayDay) dayError = cause instanceof Error ? cause.message : 'Could not load that day.'
      } finally {
        if (selectedDay === day) dayLoading = false
      }
    })
    return dayLoadChain
  }

  function pickDay(event: Event): void {
    const day = fromDateInputValue((event.currentTarget as HTMLInputElement).value)
    if (day) void showDay(day)
  }

  async function load(): Promise<void> {
    const id = ++requestId
    loading = true
    error = ''
    try {
      const result = await actions.loadIntakeHistory(daysToLoad())
      if (id !== requestId) return
      intake = result.intake
      history = result.history
      // The remembered period has ended (or was deleted): fall back to 30 days.
      if (range === PERIOD && !result.intake.targetPeriod) {
        range = rememberedRange = 30
        void load()
        return
      }
    } catch (cause) {
      if (id !== requestId) return
      error = cause instanceof Error ? cause.message : 'Could not load your calorie history.'
    } finally {
      if (id === requestId) loading = false
    }
  }

  /** Days of history to ask for: N completed days + today, the whole current period, or everything. */
  function daysToLoad(): number {
    if (range === PERIOD) return period ? Math.max(1, daysApart(period.startDate, todayDay) + 1) : 31
    return range === 0 ? 3650 : range + 1
  }

  function changeRange(value: string): void {
    range = Number(value)
    rememberedRange = range
    if (range !== PERIOD) rememberedPlainRange = range
    void load()
  }

  function signedKcal(value: number | null): string {
    if (value === null) return '—'
    const rounded = Math.round(value)
    return `${rounded > 0 ? '+' : rounded < 0 ? '−' : ''}${fmtNumber(Math.abs(rounded), 0)}`
  }

  function pct(value: number, goal: number | null): number {
    return goal && goal > 0 ? Math.min(100, Math.max(0, (value / goal) * 100)) : 0
  }

  function sourceLabel(source: string): string {
    if (source === 'ai') return 'AI estimate'
    if (source === 'import') return 'Imported'
    if (source === 'saved_food') return 'Saved food'
    if (source === 'cronometer') return 'Cronometer'
    if (source === 'shared') return 'Shared by partner'
    return 'Manual'
  }
</script>

<div class="view view--calories">
  <header class="view-header calories-header">
    <div>
      <h1 class="view-title">Calories</h1>
      <p class="view-subtitle">Today in detail, and how your intake adds up over time.</p>
    </div>
    <button class="button button--primary" type="button" onclick={() => navigate('chat')}><Icon name="chat" size={19} /> Log food</button>
  </header>

  {#if error && !intake}
    <div class="form-error" role="alert"><Icon name="alert" size={19} /><span>{error}</span></div>
    <button class="button button--secondary retry" type="button" onclick={load}>Try again</button>
  {:else if !intake}
    <div class="placeholder-panel loading-panel" role="status"><span class="spinner" aria-hidden="true"></span><span class="sr-only">Loading calories</span></div>
  {:else}
    <!-- ───────────── Today ───────────── -->
    <section class="today-summary" aria-labelledby="today-title" aria-busy={dayLoading}>
      <div class="day-nav">
        <button class="icon-button" type="button" aria-label="Previous day" onclick={() => showDay(addDays(selectedDay, -1))}><Icon name="chevron-left" size={20} /></button>
        <input class="field-input day-input" type="date" aria-label="Day to show" max={toDateInputValue(todayDay)} value={toDateInputValue(selectedDay)} onchange={pickDay} />
        <button class="icon-button" type="button" aria-label="Next day" disabled={isToday} onclick={() => showDay(addDays(selectedDay, 1))}><Icon name="chevron-right" size={20} /></button>
        {#if !isToday}<button class="button button--secondary compact-button" type="button" onclick={() => showDay(todayDay)}>Today</button>{/if}
      </div>
      <div class="today-main">
        <h2 class="summary-label" id="today-title">{dayLabel}</h2>
        {#if dayError}<div class="form-error" role="alert"><Icon name="alert" size={19} /><span>{dayError}</span></div>{/if}
        <strong class="today-kcal">{fmtNumber(shown.kcal, 0)} <span>kcal{target !== null ? ` of ${fmtNumber(target, 0)}` : ''}</span></strong>
        {#if remaining !== null && todayPct !== null}
          <div
            class="progress-track"
            class:over={remaining < 0}
            role="progressbar"
            aria-label={isToday ? "Calories eaten against today's target" : 'Calories eaten against the target'}
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow={Math.min(100, todayPct)}
            aria-valuetext={`${todayPct}% of target`}
          >
            <span style:width={`${Math.min(100, todayPct)}%`}></span>
          </div>
          <p class="summary-note">
            {#if remaining >= 0}
              <strong>{fmtNumber(remaining, 0)} kcal</strong> {isToday ? 'remaining' : 'under target'} · {todayPct}% of target
            {:else}
              <Icon name="alert" size={15} /> <strong>{fmtNumber(Math.abs(remaining), 0)} kcal</strong> over target · {todayPct}%
            {/if}
          </p>
        {:else}
          <p class="summary-note">Set a daily calorie target in Settings to track what remains.</p>
        {/if}
        {#if isToday && activePeriod}
          <p class="summary-note period-note"><Icon name="calendar" size={15} /> {activePeriod.note ? `${activePeriod.note}: ` : ''}{fmtNumber(activePeriod.kcalTarget, 0)} kcal {activePeriod.endDate ? `until ${fmtShort(activePeriod.endDate)}` : 'from ' + fmtShort(activePeriod.startDate)}</p>
        {:else if isToday && nextPeriod}
          <p class="summary-note period-note"><Icon name="calendar" size={15} /> {fmtNumber(nextPeriod.kcalTarget, 0)} kcal from {fmtShort(nextPeriod.startDate)}{nextPeriod.endDate ? ` to ${fmtShort(nextPeriod.endDate)}` : ''}</p>
        {/if}
      </div>

      <div class="today-macros">
        {#if hasMacroTargets}
          <ul class="macro-targets" aria-label={isToday ? "Macros against today's targets" : 'Macros against targets'}>
            {#each macroTargets as macro (macro.key)}
              <li>
                <div class="macro-target-head">
                  <span><span class="macro-dot macro-segment--{macro.key}" aria-hidden="true"></span>{macro.label}</span>
                  <span class="macro-target-value">
                    {fmtNumber(macro.eaten, 0)}{macro.goal ? ` / ${fmtNumber(macro.goal, 0)}` : ''} g
                  </span>
                </div>
                {#if macro.goal}
                  <div class="macro-target-track" aria-hidden="true"><span class="macro-segment--{macro.key}" style:width={`${pct(macro.eaten, macro.goal)}%`}></span></div>
                  <span class="macro-target-note">
                    {macro.eaten >= macro.goal ? `Target reached${macro.eaten > macro.goal ? ` (+${fmtNumber(macro.eaten - macro.goal, 0)} g)` : ''}` : `${fmtNumber(macro.goal - macro.eaten, 0)} g ${isToday ? 'to go' : 'short'}`}
                  </span>
                {/if}
              </li>
            {/each}
          </ul>
        {:else}
          <MacroBar protein={shown.proteinG} carbs={shown.carbG} fat={shown.fatG} />
          <p class="card-note">Add macro targets in Settings to track each one against a goal.</p>
        {/if}
      </div>
    </section>

    <section class="metric-card meals-card" aria-labelledby="today-meals-title">
      <div class="metric-card-header">
        <div class="metric-card-heading"><span class="metric-card-icon"><Icon name="food" size={20} /></span><h2 class="metric-card-title" id="today-meals-title">{isToday ? 'Today’s meals' : `Meals · ${fmtShort(selectedDay)}`}</h2></div>
        <span class="badge">{dayMeals.length} logged</span>
      </div>
      <div class="metric-card-content">
        {#if dayMeals.length === 0}
          <p class="quiet-empty">{dayLoading ? 'Loading…' : isToday ? 'Nothing logged yet today. Describe a meal in Chat and save it to see it here.' : 'Nothing was logged this day.'}</p>
        {:else}
          <ul class="today-meal-list">
            {#each dayMeals as meal (meal.id)}
              <li>
                <span class="meal-time">{fmtTime(meal.eatenAt) || '—'}</span>
                <span class="meal-copy">
                  <strong>{meal.name}</strong>
                  <span>P {fmtNumber(meal.proteinG, 0)} g · C {fmtNumber(meal.carbsG, 0)} g · F {fmtNumber(meal.fatG, 0)} g · {sourceLabel(meal.source)}</span>
                </span>
                <span class="meal-kcal">{fmtNumber(meal.kcal, 0)} <span>kcal</span></span>
              </li>
            {/each}
          </ul>
          <button class="button button--secondary edit-link" type="button" onclick={() => navigate('history')}>Edit meals in History <Icon name="chevron-right" size={17} /></button>
        {/if}
        <button class="button button--secondary edit-link" type="button" onclick={() => navigate('foods')}><Icon name="food" size={17} /> Saved foods <Icon name="chevron-right" size={17} /></button>
      </div>
    </section>

    <!-- ───────────── History ───────────── -->
    <section class="metric-card history-card" aria-labelledby="intake-history-title">
      <div class="metric-card-header chart-header">
        <div class="metric-card-heading"><span class="metric-card-icon"><Icon name="activity" size={20} /></span><h2 class="metric-card-title" id="intake-history-title">Intake history</h2></div>
        <span class="badge">{summary.loggedDays + summary.partialDays} of {summary.windowDays} days logged</span>
      </div>
      <div class="metric-card-content">
        <div class="range-wrap"><SegmentedControl options={rangeOptions} value={String(range)} ariaLabel="Calorie history range" onchange={changeRange} /></div>
        {#if error}<div class="form-error" role="alert"><Icon name="alert" size={19} /><span>{error}</span></div>{/if}
        <div class="chart-wrap" aria-busy={loading}>
          {#if series.length === 0}
            <p class="quiet-empty centered">No meals logged yet. Your history will build up here.</p>
          {:else}
            <IntakeCarousel days={series} {slides} {todayDay} />
          {/if}
        </div>
      </div>
    </section>

    <section class="metrics-section" aria-labelledby="intake-metrics-title">
      {#if period}
        <div class="stats-switch"><SegmentedControl options={statsOptions} value={String(range)} ariaLabel="Stats period" onchange={changeRange} /></div>
      {/if}
      <div class="section-heading"><h2 id="intake-metrics-title">Over {rangeLabel}</h2><span>{range === PERIOD && period ? `${fmtNumber(period.kcalTarget, 0)} kcal · ${fmtShort(period.startDate)}${period.endDate ? ` – ${fmtShort(period.endDate)}` : ' onward'} · ` : ''}Completed days only — today is excluded</span></div>
      {#if range === PERIOD && period && period.startDate === todayDay && intake}
        <div class="stat-grid">
          <StatTile label="Day 1 so far" value={fmtNumber(intake.kcal, 0)} unit="kcal" sublabel={`Target ${fmtNumber(period.kcalTarget, 0)} kcal`} />
          <StatTile label={intake.kcal > period.kcalTarget ? 'Over target' : 'Left today'} value={intake.kcal > period.kcalTarget ? signedKcal(intake.kcal - period.kcalTarget) : fmtNumber(period.kcalTarget - intake.kcal, 0)} unit="kcal" sublabel={intake.kcal > period.kcalTarget ? 'So far today' : `Of ${fmtNumber(period.kcalTarget, 0)} kcal`} />
          <StatTile label="Protein" value={fmtNumber(intake.proteinG, 0)} unit="g" sublabel={`Target ${fmtNumber(intake.proteinTargetG ?? period.proteinG ?? 0, 0)} g`} />
          <StatTile label="Carbs · Fat" value={`${fmtNumber(intake.carbG, 0)} · ${fmtNumber(intake.fatG, 0)}`} unit="g" sublabel={`Targets ${intake.carbTargetG ?? '—'} · ${intake.fatTargetG ?? '—'} g`} />
        </div>
        <p class="quiet-empty">Your new target started today. Averages and on-target days start counting once today is done.</p>
      {:else if summary.loggedDays === 0}
        <p class="quiet-empty">
          {summary.partialDays > 0
            ? `The ${summary.partialDays} logged ${summary.partialDays === 1 ? 'day' : 'days'} in this range look only partly logged, so there is no average yet.`
            : 'No completed days with meals in this range yet.'}
        </p>
      {:else}
        <div class="stat-grid">
          <StatTile
            label="Average intake"
            value={fmtNumber(summary.avgKcal ?? 0, 0)}
            unit="kcal/day"
            sublabel={summary.partialDays > 0 ? `On ${summary.loggedDays} complete days · ${summary.partialDays} partly logged left out` : 'On days you logged'}
            tone="accent"
          />
          {#if summary.avgVsTarget !== null}
            <StatTile label="Versus target" value={signedKcal(summary.avgVsTarget)} unit="kcal/day" sublabel={summary.avgVsTarget <= 0 ? 'Under target on average' : 'Over target on average'} />
          {/if}
          <StatTile
            label="Days logged"
            value={summary.loggedDays + summary.partialDays}
            unit={`of ${summary.windowDays}`}
            sublabel={summary.partialDays > 0
              ? `${summary.loggedDays} complete · ${summary.partialDays} look partial`
              : `${Math.round((summary.loggedDays / Math.max(1, summary.windowDays)) * 100)}% coverage`}
          />
          {#if target !== null}
            <StatTile label="On target" value={summary.onTargetDays} unit={summary.onTargetDays === 1 ? 'day' : 'days'} sublabel={`Within ±${ON_TARGET_TOLERANCE * 100}% · ${summary.overDays} over · ${summary.underDays} under`} />
          {/if}
          {#if summary.netBalanceKcal !== null}
            <StatTile
              label="Net vs target"
              value={signedKcal(summary.netBalanceKcal)}
              unit="kcal"
              sublabel={`≈ ${summary.netBalanceKcal > 0 ? '+' : '−'}${fmtNumber(Math.abs(summary.netBalanceKcal) / KCAL_PER_KG, 2)} kg of body mass`}
            />
          {/if}
          <StatTile
            label="Average protein"
            value={fmtNumber(summary.avgProteinG ?? 0, 0)}
            unit="g/day"
            sublabel={todayMacroTargets.proteinG ? `Target ${fmtNumber(todayMacroTargets.proteinG, 0)} g` : `Carbs ${fmtNumber(summary.avgCarbsG ?? 0, 0)} g · Fat ${fmtNumber(summary.avgFatG ?? 0, 0)} g`}
          />
          {#if todayMacroTargets.proteinG}
            <StatTile label="Carbs · Fat" value={`${fmtNumber(summary.avgCarbsG ?? 0, 0)} · ${fmtNumber(summary.avgFatG ?? 0, 0)}`} unit="g/day" sublabel={`Targets ${todayMacroTargets.carbG ?? '—'} · ${todayMacroTargets.fatG ?? '—'} g`} />
          {/if}
          {#if summary.avgWeekday !== null && summary.avgWeekend !== null}
            <StatTile label="Weekend average" value={fmtNumber(summary.avgWeekend, 0)} unit="kcal" sublabel={`${signedKcal(summary.avgWeekend - summary.avgWeekday)} vs weekdays (${fmtNumber(summary.avgWeekday, 0)})`} />
          {/if}
          {#if summary.highest}
            <StatTile label="Highest day" value={fmtNumber(summary.highest.kcal, 0)} unit="kcal" sublabel={fmtWithDay(summary.highest.day)} />
          {/if}
          {#if summary.lowest && summary.loggedDays > 1}
            <StatTile label="Lowest day" value={fmtNumber(summary.lowest.kcal, 0)} unit="kcal" sublabel={fmtWithDay(summary.lowest.day)} />
          {/if}
          <StatTile label="Logging streak" value={summary.currentStreak} unit={summary.currentStreak === 1 ? 'day' : 'days'} sublabel={`Best ${summary.longestStreak} in this range`} />
        </div>
      {/if}
    </section>

    {#if weeks.length > 0}
      <section class="metric-card weeks-card" aria-labelledby="weeks-title">
        <div class="metric-card-header">
          <div class="metric-card-heading"><span class="metric-card-icon"><Icon name="calendar" size={20} /></span><h2 class="metric-card-title" id="weeks-title">Week by week</h2></div>
          <span class="badge">Mon – Sun</span>
        </div>
        <div class="metric-card-content">
          <div class="table-scroll">
            <table class="weeks-table">
              <caption class="sr-only">Weekly calorie averages for {rangeLabel}, newest first</caption>
              <thead>
                <tr>
                  <th scope="col">Week of</th>
                  <th scope="col" class="num">Avg kcal</th>
                  {#if target !== null}<th scope="col" class="num">vs target</th>{/if}
                  <th scope="col" class="num wide-only">Protein</th>
                  <th scope="col" class="num">Days</th>
                </tr>
              </thead>
              <tbody>
                {#each weeks as week (week.weekStart)}
                  <tr>
                    <th scope="row">{fmtShort(week.weekStart)}{week.weekStart === thisWeek ? ' · this week' : ''}</th>
                    <td class="num">{week.avgKcal === null ? '—' : fmtNumber(week.avgKcal, 0)}</td>
                    {#if target !== null}<td class="num" data-tone={week.avgVsTarget !== null && week.avgVsTarget > 0 ? 'over' : 'under'}>{week.avgVsTarget === null ? '—' : signedKcal(week.avgVsTarget)}</td>{/if}
                    <td class="num wide-only">{week.avgProteinG === null ? '—' : `${fmtNumber(week.avgProteinG, 0)} g`}</td>
                    <td class="num">{week.loggedDays}/7{#if week.partialDays > 0}<span class="partial-note"> +{week.partialDays} partial</span>{/if}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    {/if}
  {/if}
</div>

<style>
  .calories-header { flex-direction: row; align-items: center; justify-content: space-between; gap: var(--space-3); }
  .calories-header .button { flex: 0 0 auto; }
  .view--calories { display: flex; flex-direction: column; gap: var(--space-4); }
  .partial-note { color: var(--color-text-muted); font-size: var(--text-xs); white-space: nowrap; }
  .retry { align-self: flex-start; }
  .loading-panel { min-height: 14rem; }

  .today-summary {
    display: grid;
    gap: var(--space-5);
    padding: var(--space-5);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-card);
    background: linear-gradient(135deg, var(--color-accent-soft), var(--color-surface) 65%);
    box-shadow: var(--shadow-card);
  }
  .day-nav { display: flex; grid-column: 1 / -1; align-items: center; gap: var(--space-2); }
  .day-input { width: auto; min-width: 9.5rem; }
  .day-nav .compact-button { margin-left: auto; }
  .today-summary[aria-busy='true'] .today-main, .today-summary[aria-busy='true'] .today-macros { opacity: 0.55; transition: opacity 120ms; }
  .today-main { display: flex; min-width: 0; flex-direction: column; gap: var(--space-2); }
  .summary-label { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); font-weight: var(--weight-medium); }
  .today-kcal { font-size: var(--text-number); font-variant-numeric: tabular-nums; letter-spacing: -0.045em; line-height: 1.15; }
  .today-kcal span { color: var(--color-text-muted); font-size: var(--text-lg); font-weight: var(--weight-medium); letter-spacing: 0; }
  .summary-note { display: flex; margin: 0; align-items: center; flex-wrap: wrap; gap: var(--space-1); color: var(--color-text-muted); font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
  .summary-note strong { color: var(--color-text); }
  .period-note { margin-top: var(--space-2); }
  .stats-switch { margin-bottom: var(--space-3); }
  .progress-track { height: 0.65rem; overflow: hidden; border-radius: var(--radius-pill); background: var(--color-surface-sunken); }
  .progress-track span { display: block; height: 100%; border-radius: inherit; background: var(--color-accent); }
  .progress-track.over span { background: var(--color-warning); }

  .today-macros { display: flex; min-width: 0; flex-direction: column; justify-content: center; }
  .macro-targets { display: flex; margin: 0; padding: 0; flex-direction: column; gap: var(--space-3); list-style: none; }
  .macro-target-head { display: flex; justify-content: space-between; gap: var(--space-3); font-size: var(--text-sm); font-weight: var(--weight-medium); }
  .macro-target-head > span:first-child { display: inline-flex; align-items: center; gap: var(--space-2); }
  .macro-target-value { font-variant-numeric: tabular-nums; }
  .macro-dot { width: 0.6rem; height: 0.6rem; border-radius: 50%; }
  .macro-target-track { height: 0.45rem; margin: var(--space-1) 0; overflow: hidden; border-radius: var(--radius-pill); background: var(--color-surface-sunken); }
  .macro-target-track span { display: block; height: 100%; border-radius: inherit; }
  .macro-target-note { color: var(--color-text-muted); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }

  .card-note, .quiet-empty { margin: var(--space-3) 0 0; color: var(--color-text-muted); font-size: var(--text-sm); }
  .quiet-empty { margin: 0; }
  .centered { display: flex; min-height: 10rem; align-items: center; justify-content: center; text-align: center; }

  .today-meal-list { display: flex; margin: 0; padding: 0; flex-direction: column; list-style: none; }
  .today-meal-list li { display: flex; min-height: 3.5rem; padding: var(--space-2) 0; align-items: center; gap: var(--space-3); border-top: 1px solid var(--color-border); }
  .today-meal-list li:first-child { border-top: 0; }
  .meal-time { width: 4.25rem; flex: 0 0 auto; color: var(--color-text-muted); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
  .meal-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; }
  .meal-copy strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meal-copy span { color: var(--color-text-muted); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
  .meal-kcal { flex: 0 0 auto; font-variant-numeric: tabular-nums; font-weight: var(--weight-semibold); }
  .meal-kcal span { color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-regular); }
  .edit-link { margin-top: var(--space-3); }

  .chart-header { flex-wrap: wrap; }
  .range-wrap { margin-bottom: var(--space-4); }
  .chart-wrap[aria-busy='true'] { opacity: 0.55; transition: opacity 120ms; }

  .metrics-section { display: flex; min-width: 0; flex-direction: column; gap: var(--space-3); }
  .section-heading { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-3); }
  .section-heading h2 { margin: 0; font-size: var(--text-lg); }
  .section-heading span { color: var(--color-text-muted); font-size: var(--text-xs); }
  .stat-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }

  .table-scroll { overflow-x: auto; }
  .weeks-table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
  .weeks-table th, .weeks-table td { padding: var(--space-2) var(--space-2); border-top: 1px solid var(--color-border); text-align: left; white-space: nowrap; }
  .weeks-table thead th { border-top: 0; color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-medium); }
  .weeks-table tbody th { font-weight: var(--weight-medium); }
  .weeks-table .num { text-align: right; }
  .weeks-table td[data-tone='over'] { color: var(--color-warning); }

  @media (max-width: 30rem) {
    .calories-header { align-items: flex-start; flex-direction: column; }
    .calories-header .button { width: 100%; }
    .section-heading span { display: none; }
    .weeks-table .wide-only { display: none; }
    .weeks-table th, .weeks-table td { padding: var(--space-2) var(--space-1); }
  }
  @media (min-width: 43.75rem) {
    .today-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: center; }
    .stat-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
  @media (min-width: 70rem) {
    .stat-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  }
</style>
