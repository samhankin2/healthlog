<script lang="ts">
  import { onMount, tick } from 'svelte'
  import Icon from '../lib/components/Icon.svelte'
  import LineChart from '../lib/viz/LineChart.svelte'
  import Barbell from '../lib/review/Barbell.svelte'
  import CountUp from '../lib/review/CountUp.svelte'
  import MonthPanel from '../lib/review/MonthPanel.svelte'
  import NightSky from '../lib/review/NightSky.svelte'
  import YearWheel from '../lib/review/YearWheel.svelte'
  import { HUES, SPORT_COLORS } from '../lib/review/colors'
  import { centred, confetti, reveal } from '../lib/review/motion'
  import { api } from '../lib/api'
  import { today } from '../lib/format'
  import { navigate, subpath } from '../lib/state.svelte'
  import { lift, loadLifting } from '../lib/lifting.svelte'
  import { fmtW } from '../lib/lifting'
  import { fmtClockMin, fmtHM, fmtKm, fmtRace, fmtSigned, isNum } from '../lib/insights'
  import { fmtDayShort } from '../lib/viz/scale'
  import { buildYearReview, pickYear, reviewRange, reviewYears, type ChapterKey, type LiftRow } from '../lib/yearReview'
  import type { EatenFoodCount, InsightsPayload, IntakeHistoryDay } from '../lib/types'

  const todayDay = today()
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

  /** What only the server can total for one year: targets per day, and the most-eaten foods. */
  interface Extras { year: number; intake: IntakeHistoryDay[] | null; foods: EatenFoodCount[] }

  let payload = $state.raw<InsightsPayload | null>(null)
  let extras = $state.raw<Extras | null>(null)
  let loadError = $state('')
  const cache = new Map<number, Extras>()

  const lifting = $derived(lift.loaded ? { exercises: lift.exercises, workouts: lift.workouts } : null)
  const years = $derived(payload ? reviewYears(payload, lifting, todayDay) : [])
  const year = $derived(pickYear(subpath(), years, todayDay))
  const review = $derived(payload && extras?.year === year ? buildYearReview({ payload, lifting, intake: extras.intake, today: todayDay }, year) : null)
  /** Neighbouring years with data (years run newest first). */
  const older = $derived(years[years.indexOf(year) + 1] ?? null)
  const newer = $derived(years[years.indexOf(year) - 1] ?? null)

  async function load(): Promise<void> {
    loadError = ''
    try {
      const [data] = await Promise.all([api.getInsights({ from: '2000-01-01', to: todayDay }), loadLifting().catch(() => {})])
      payload = data
    } catch (cause) {
      loadError = cause instanceof Error ? cause.message : 'Could not load your year.'
    }
  }
  onMount(load)

  async function loadYear(data: InsightsPayload, y: number): Promise<void> {
    const { from, to, days } = reviewRange(y, todayDay)
    const ate = data.intake.some((d) => d.day >= from && d.day <= to)
    // Either call failing costs its own detail, not the page.
    const [intake, foods] = ate
      ? await Promise.all([
          api.getDashboard(days, to).then((r) => r.metrics.intakeHistory).catch(() => null),
          api.getEatenFoods({ from, to, limit: 6 }).then((r) => r.foods).catch(() => []),
        ])
      : [null, []]
    const got = { year: y, intake, foods }
    if (intake || !ate) cache.set(y, got)
    if (y === year) extras = got
  }
  $effect(() => {
    if (!payload) return
    const known = cache.get(year)
    if (known) extras = known
    else void loadYear(payload, year)
  })

  /* ---- moving between years, and playing one again ---- */
  let run = $state(0)
  let title = $state<HTMLElement>()
  async function toTop(): Promise<void> {
    window.scrollTo({ top: 0, behavior: 'instant' })
    await tick()
    title?.focus({ preventScroll: true })
  }
  function show(y: number): void {
    navigate('review', String(y))
    void toTop()
  }
  function replay(): void {
    run++
    void toTop()
  }

  /* ---- the light on the page follows the chapter in view ---- */
  let glow = $state(HUES.training)
  const light = (key: ChapterKey) => (): void => { glow = HUES[key] }
  let month = $state<number | null>(null)

  /* ---- wording ---- */
  const n = (v: number): string => Math.round(v).toLocaleString()
  const count = (v: number, one: string, many = `${one}s`): string => `${n(v)} ${Math.round(v) === 1 ? one : many}`
  const kg = (v: number): string => `${v.toFixed(1)} kg`
  const hours = (v: number): string => `${v >= 10 ? n(v) : v.toFixed(1)} h`
  const before = $derived(review ? (review.range.complete ? `in ${year - 1}` : `by this point in ${year - 1}`) : '')
  const liftText = (l: LiftRow, v: number): string => (l.metric === 'reps' ? count(v, 'rep') : `${fmtW(Math.round(v * 2) / 2)} kg`)
  const sportMax = $derived(Math.max(1, ...(review?.training?.sports.map((s) => s.durationS) ?? [])))
  const foodMax = $derived(Math.max(1, ...(extras?.foods.map((f) => f.days) ?? [])))
</script>

{#snippet fact(label: string, value: string, note = '')}
  <div class="fact"><dt>{label}</dt><dd><b>{value}</b>{#if note}<span>{note}</span>{/if}</dd></div>
{/snippet}

<div class="stage" style:--rev-glow={glow}>
  <div class="lights" aria-hidden="true"><i></i><i></i><i></i></div>

  <div class="inner">
    <nav class="bar" aria-label="Year in review">
      <button class="chip" type="button" onclick={() => navigate('insights')}><Icon name="chevron-left" size={18} /> Insights</button>
      <span class="years">
        {#if older}<button class="chip" type="button" onclick={() => show(older)} aria-label="{older} in review"><Icon name="chevron-left" size={18} /> {older}</button>{/if}
        {#if newer}<button class="chip" type="button" onclick={() => show(newer)} aria-label="{newer} in review">{newer} <Icon name="chevron-right" size={18} /></button>{/if}
      </span>
    </nav>

    {#if loadError}
      <div class="blank" role="alert"><h1>That didn’t load</h1><p>{loadError}</p><button class="go" type="button" onclick={load}>Try again</button></div>
    {:else if !review}
      <div class="blank" role="status"><span class="spinner" aria-hidden="true"></span><p>Gathering your year…</p></div>
    {:else if !review.hasData}
      <div class="blank"><h1>{year} in review</h1><p>Nothing is logged for {year} yet. Log a meal, a weigh-in or a workout, or connect a watch in Settings, and your year builds itself here.</p></div>
    {:else}
      {#key `${year}-${run}`}
        <!-- ======================== THE WHEEL ======================== -->
        <header class="hero" use:centred={light('training')}>
          <YearWheel days={review.wheel.days} kind={review.wheel.kind} active={review.wheel.active}>
            <h1 bind:this={title} tabindex="-1" aria-label="{year} in review"><span class="digits">{#each String(year) as d, i (i)}<i style:--i={i}>{d}</i>{/each}</span> <span class="sub">in review</span></h1>
          </YearWheel>
          <div class="intro">
            {#if review.sentence}<p class="sentence">{#each review.sentence.split(' ') as w, i (i)}<span style:--i={i}>{w}</span>{' '}{/each}</p>{/if}
            <p class="span">1 Jan – {fmtDayShort(review.range.to)} {year}{#if !review.range.complete}{review.range.daysLeft ? `, with ${count(review.range.daysLeft, 'day')} to go` : ', on its last day'}{/if}.</p>
            {#if review.training}
              <ul class="legend" aria-label="Sports on the wheel">
                {#each review.training.sports as s (s.key)}<li><i style:background={SPORT_COLORS[s.key]}></i>{s.label}</li>{/each}
              </ul>
              <p class="hint">The longer the line, the longer you trained that day.</p>
            {/if}
          </div>
        </header>

        {#if review.head.length > 1}
          <dl class="head">
            {#each review.head as s, i (s.key)}
              <div class="reveal rise" use:reveal style:--i={i}>
                <dt>{s.label}</dt>
                <dd><b><CountUp value={s.value} format={s.format} delay={i * 90} /></b>{#if s.note}<span>{s.note}</span>{/if}</dd>
              </div>
            {/each}
          </dl>
        {/if}

        <!-- ======================== TRAINING ======================== -->
        {#if review.training}
          {@const t = review.training}
          <section class="chapter" style:--hue={HUES.training} use:centred={light('training')} aria-labelledby="rev-training">
            <div class="say reveal rise" use:reveal>
              <h2 id="rev-training">Training</h2>
              <p class="giant"><CountUp value={t.hours} format={n} ms={2200} /> <small>hours</small></p>
              <p class="lede">{count(t.sessions, 'session')} on {count(t.activeDays, 'day')}{#if isNum(t.versus.hours) && Math.abs(t.versus.hours) >= 1}. That is {count(Math.abs(t.versus.hours), 'hour')} {t.versus.hours > 0 ? 'more' : 'fewer'} than {before}{/if}.</p>
            </div>
            <ol class="race reveal" use:reveal aria-label="Hours by sport">
              {#each t.sports as s, i (s.key)}
                <li style:--i={i}>
                  <span class="name">{s.label}</span>
                  <span class="lane" aria-hidden="true"><i style:width="{Math.max(1.5, (s.durationS / sportMax) * 100)}%" style:background={SPORT_COLORS[s.key]}></i></span>
                  <span class="num"><b>{hours(s.durationS / 3600)}</b> {count(s.sessions, 'session')}{s.distanceM >= 1000 && s.key !== 'strength' ? `, ${fmtKm(s.distanceM)}` : ''}</span>
                </li>
              {/each}
            </ol>
            <dl class="facts reveal rise" use:reveal>
              {#if t.bigWeek}{@render fact('Biggest week', hours(t.bigWeek.hours), `Week of ${fmtDayShort(t.bigWeek.week)}, ${count(t.bigWeek.sessions, 'session')}`)}{/if}
              {#if t.bigMonth}{@render fact('Biggest month', MONTHS[t.bigMonth.month], hours(t.bigMonth.hours))}{/if}
              {#if t.weekStreak >= 2}{@render fact('Longest streak', count(t.weekStreak, 'week'), 'in a row with a session')}{/if}
              {#if review.steps}{@render fact('Steps a day', n(review.steps.avg), isNum(review.steps.versus) && Math.abs(review.steps.versus) >= 50 ? `${n(Math.abs(review.steps.versus))} ${review.steps.versus > 0 ? 'more' : 'fewer'} than ${before}` : `${n(review.steps.total)} in all`)}{/if}
            </dl>
          </section>
        {/if}

        <!-- ======================== STRENGTH ======================== -->
        {#if review.strength}
          {@const s = review.strength}
          <section class="chapter" style:--hue={HUES.strength} use:centred={light('strength')} aria-labelledby="rev-strength">
            <div class="say reveal rise" use:reveal>
              <h2 id="rev-strength">Strength</h2>
              <p class="giant"><CountUp value={s.volumeKg / 1000} format={(v) => (s.volumeKg >= 1e5 ? n(v) : v.toFixed(1))} ms={2200} /> <small>tonnes lifted</small></p>
              <p class="lede">{count(s.hardSets, 'hard set')} over {count(s.sessions, 'session')}{s.records ? `, with ${count(s.records, 'personal best')}` : ''}.</p>
            </div>
            {#if s.bar}
              <figure>
                <Barbell weightKg={s.bar.weightKg} label="{fmtW(s.bar.weightKg)} kg" />
                <figcaption>Your heaviest barbell set: {s.bar.name.toLowerCase()}, <b>{fmtW(s.bar.weightKg)} kg × {s.bar.reps}</b> on {fmtDayShort(s.bar.day)}.</figcaption>
              </figure>
            {/if}
            {#if s.lifts.length}
              <ul class="lifts reveal" use:reveal aria-label="Best estimated one-rep max, first month to best">
                {#each s.lifts as l, i (l.name)}
                  <li style:--i={i}>
                    <span class="name">{l.name}</span>
                    <span class="lane" aria-hidden="true"><i class="was" style:width="{(l.start / l.best) * 100}%"></i><i class="gain" style:left="{(l.start / l.best) * 100}%" style:width="{100 - (l.start / l.best) * 100}%"></i></span>
                    <span class="num">{#if l.best > l.start}{liftText(l, l.start)} → <b>{liftText(l, l.best)}</b>{:else}<b>{liftText(l, l.best)}</b> held{/if}</span>
                  </li>
                {/each}
              </ul>
              <p class="hint">{s.lifts.some((l) => l.metric === 'e1rm') ? 'Estimated one-rep max: ' : ''}best of each lift’s first four weeks of the year, then its best since.</p>
            {/if}
          </section>
        {/if}

        <!-- ======================== SLEEP ======================== -->
        {#if review.sleep}
          {@const s = review.sleep}
          <section class="chapter" style:--hue={HUES.sleep} use:centred={light('sleep')} aria-labelledby="rev-sleep">
            <div class="say reveal rise" use:reveal>
              <h2 id="rev-sleep">Sleep</h2>
              <p class="giant"><CountUp value={s.avgS} format={(v) => fmtHM(v)} ms={2000} /> <small>a night</small></p>
              <p class="lede">{count(s.totalS / 3600, 'hour')} asleep across {count(s.nights, 'night')}{#if isNum(s.versus) && Math.abs(s.versus) >= 60}. That is {count(Math.abs(s.versus) / 60, 'minute')} a night {s.versus > 0 ? 'more' : 'less'} than {before}{/if}.</p>
            </div>
            {#if s.stars.length >= 20}<div><NightSky stars={s.stars} from={review.range.from} to={review.range.to} /></div>{/if}
            <dl class="facts reveal rise" use:reveal>
              {#if isNum(s.avgBed)}{@render fact('Usually asleep by', fmtClockMin(s.avgBed))}{/if}
              {#if isNum(s.avgWake)}{@render fact('Usually up at', fmtClockMin(s.avgWake))}{/if}
              {#if isNum(s.avgScore)}{@render fact('Average sleep score', n(s.avgScore))}{/if}
              {@render fact('Longest night', fmtHM(s.longest.durationS), fmtDayShort(s.longest.day))}
            </dl>
          </section>
        {/if}

        <!-- ======================== HEART ======================== -->
        {#if review.heart}
          {@const h = review.heart}
          <section class="chapter" style:--hue={HUES.heart} use:centred={light('heart')} aria-labelledby="rev-heart">
            <div class="say reveal rise" use:reveal>
              <h2 id="rev-heart">Heart and fitness</h2>
              {#if isNum(h.avgRhr)}
                <p class="giant"><span class="beat" style:--beat="{60 / h.avgRhr}s" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 21.2 4.2 13.6a5.4 5.4 0 0 1 7.8-7.5 5.4 5.4 0 0 1 7.8 7.5Z" /></svg></span><CountUp value={h.avgRhr} format={n} /> <small>bpm at rest</small></p>
                <p class="lede">The heart beside it is beating at your resting rate{#if isNum(h.versus) && Math.abs(h.versus) >= 0.5}, {Math.abs(h.versus).toFixed(1)} bpm {h.versus < 0 ? 'lower' : 'higher'} than {before}{/if}.</p>
              {/if}
            </div>
            {#if h.line.filter((p) => isNum(p.value)).length >= 14}
              <div class="draw reveal" use:reveal>
                <LineChart label="Resting heart rate" from={review.range.from} to={review.range.to} line={h.line} color="var(--hue)" format={(v) => `${Math.round(v)}`} minStep={1} height={220} />
              </div>
              <p class="hint">Resting heart rate, 7-day average.</p>
            {/if}
            <dl class="facts reveal rise" use:reveal>
              {#if h.lowest}{@render fact('Lowest', `${h.lowest.value} bpm`, `First on ${fmtDayShort(h.lowest.day)}`)}{/if}
              {#if h.vo2}{@render fact('VO₂ max', h.vo2.now === h.vo2.first ? `${h.vo2.now}` : `${h.vo2.first} → ${h.vo2.now}`, h.vo2.peak > Math.max(h.vo2.now, h.vo2.first) ? `Peaked at ${h.vo2.peak}` : '')}{/if}
              {#each h.races as r (r.label)}{@render fact(`Predicted ${r.label.toLowerCase() === 'half marathon' ? 'half marathon' : r.label}`, fmtRace(r.now), Math.abs(r.now - r.first) >= 1 ? `${fmtRace(Math.abs(r.now - r.first))} ${r.now < r.first ? 'faster' : 'slower'} than at the start` : '')}{/each}
            </dl>
          </section>
        {/if}

        <!-- ======================== WEIGHT ======================== -->
        {#if review.weight}
          {@const w = review.weight}
          <section class="chapter" style:--hue={HUES.weight} use:centred={light('weight')} aria-labelledby="rev-weight">
            <div class="say reveal rise" use:reveal>
              <h2 id="rev-weight">Weight</h2>
              <p class="giant"><CountUp value={w.changeKg} format={(v) => fmtSigned(v, 1)} ms={2000} /> <small>kg</small></p>
              <p class="lede">From {kg(w.startKg)} on {fmtDayShort(w.startDay)} to {kg(w.endKg)} on {fmtDayShort(w.endDay)}, by your trend weight.</p>
            </div>
            <div class="draw reveal" use:reveal>
              <LineChart label="Trend weight" from={review.range.from} to={review.range.to} line={w.line} raw={w.raw} lineLabel="Trend" rawLabel="Weigh-in" color="var(--hue)" format={(v) => v.toFixed(1)} height={230} />
            </div>
            <dl class="facts reveal rise" use:reveal>
              {@render fact('Lightest', kg(w.low.kg), fmtDayShort(w.low.day))}
              {@render fact('Heaviest', kg(w.high.kg), fmtDayShort(w.high.day))}
              {@render fact('Weigh-ins', n(w.weighIns))}
            </dl>
          </section>
        {/if}

        <!-- ======================== FOOD ======================== -->
        {#if review.food}
          {@const f = review.food}
          <section class="chapter" style:--hue={HUES.food} use:centred={light('food')} aria-labelledby="rev-food">
            <div class="say reveal rise" use:reveal>
              <h2 id="rev-food">Food</h2>
              <p class="giant"><CountUp value={f.loggedDays} format={n} /> <small>{f.loggedDays === 1 ? 'day' : 'days'} logged</small></p>
              <p class="lede">{#if isNum(f.avgKcal)}About {n(f.avgKcal)} kcal{isNum(f.avgProteinG) ? ` and ${n(f.avgProteinG)} g of protein` : ''} on a logged day{#if f.firstDay > `${year}-01-14`}, since you started on {fmtDayShort(f.firstDay)}{/if}.{:else}Your first full day will show here tomorrow.{/if}</p>
            </div>
            {#if extras?.foods.length}
              <div>
                <h3>What you ate most</h3>
                <ol class="race foods reveal" use:reveal>
                  {#each extras.foods as food, i (food.name)}
                    <li style:--i={i}>
                      <span class="name">{food.name}</span>
                      <span class="lane" aria-hidden="true"><i style:width="{Math.max(1.5, (food.days / foodMax) * 100)}%" style:background="var(--hue)"></i></span>
                      <span class="num"><b>{count(food.days, 'day')}</b></span>
                    </li>
                  {/each}
                </ol>
              </div>
            {/if}
            <dl class="facts reveal rise" use:reveal>
              {#if f.scoredDays}{@render fact('Within 10% of target', count(f.onTargetDays, 'day'), `of ${n(f.scoredDays)} with a target`)}{/if}
              {#if f.longestStreak >= 2}{@render fact('Longest streak', count(f.longestStreak, 'day'), 'logged in a row')}{/if}
            </dl>
          </section>
        {/if}

        <!-- ======================== MONTHS ======================== -->
        {#if review.months.length}
          <section class="chapter" style:--hue="#edf4ef" aria-labelledby="rev-months">
            <div class="say reveal rise" use:reveal><h2 id="rev-months" class="big">Month by month</h2></div>
            <div class="panels">
              {#each review.months as p (p.key)}
                <MonthPanel panel={p} color={HUES[p.key === 'steps' ? 'training' : (p.key as ChapterKey)]} hover={month} onhover={(m) => (month = m)} />
              {/each}
            </div>
          </section>
        {/if}

        <!-- ======================== MOMENTS ======================== -->
        {#if review.moments.length}
          <section class="chapter" style:--hue="#edf4ef" aria-labelledby="rev-moments">
            <div class="say reveal rise" use:reveal><h2 id="rev-moments" class="big">Days that stood out</h2></div>
            <ol class="moments">
              {#each review.moments as m, i (i)}
                <li class="reveal" use:reveal style:--hue={HUES[m.hue]}>
                  <span class="disc" aria-hidden="true"><Icon name={m.icon} size={18} /></span>
                  <div>
                    <time datetime={m.day}>{fmtDayShort(m.day)}</time>
                    <h3>{m.title}</h3>
                    <p><b>{m.value}</b>{#if m.detail}<span>{m.detail}</span>{/if}</p>
                  </div>
                </li>
              {/each}
            </ol>
          </section>
        {/if}

        <!-- ======================== THE END ======================== -->
        <footer class="finale reveal rise" use:reveal={() => confetti(Object.values(HUES))}>
          <p class="bye">{review.range.complete ? `That was ${year}.` : review.range.daysLeft ? `${count(review.range.daysLeft, 'day')} left in ${year}.` : `That’s ${year}.`}</p>
          <div class="ends">
            <button class="go" type="button" onclick={replay}><Icon name="repeat" size={18} /> Play it again</button>
            {#if older}<button class="go quiet" type="button" onclick={() => show(older)}>See {older}</button>{/if}
          </div>
          <p class="hint">Worked out on this device from what you logged and what your watch recorded.</p>
        </footer>
      {/key}
    {/if}
  </div>
</div>

<style>
  /* Registered so the glow can fade from one colour to the next. */
  @property --rev-glow { syntax: '<color>'; inherits: true; initial-value: #7bd8bb; }

  /* A dark stage in both themes. The shared charts read these tokens. */
  .stage {
    --color-bg: #0b120f; --color-surface: #0b120f; --color-surface-raised: #1b2620; --color-surface-sunken: #16201b;
    --color-text: #edf4ef; --color-text-muted: #b4c0b9; --color-text-subtle: #9aa8a0;
    --color-border: #2b3932; --color-border-strong: #73837a; --color-accent: #7bd8bb; --color-on-accent: #09261c;
    --viz-run: #3987e5; --viz-ride: #d95926; --viz-swim: #199e70; --viz-strength: #c98500;
    --viz-tennis: #d55181; --viz-hike: #008300; --viz-pilates: #9085e9; --viz-other: #7d8882;
    --viz-grid: rgb(237 244 239 / 11%); --viz-axis: #9aa8a0; --rev-rest: #4a5b52;
    --focus-ring: 0 0 0 3px #0b120f, 0 0 0 6px #79c7f4;
    position: relative; isolation: isolate; overflow: clip; min-height: inherit;
    background: #0b120f; color: var(--color-text); color-scheme: dark; transition: --rev-glow 1.4s ease;
  }
  .lights { position: sticky; z-index: -1; top: 0; height: 100dvh; margin-bottom: -100dvh; overflow: hidden; pointer-events: none; }
  .lights i { position: absolute; width: 85vmax; height: 85vmax; border-radius: 50%; background: radial-gradient(closest-side, var(--rev-glow), transparent); opacity: 0.2; }
  .lights i:nth-child(1) { top: -45vmax; left: -30vmax; }
  .lights i:nth-child(2) { right: -45vmax; bottom: -40vmax; opacity: 0.15; }
  .lights i:nth-child(3) { top: 20%; left: 35%; width: 45vmax; height: 45vmax; opacity: 0.07; }

  .inner { display: flex; width: min(100%, 66rem); margin-inline: auto; padding: var(--space-3) var(--space-4) calc(var(--tab-bar-height) + var(--space-12) + var(--safe-bottom)); flex-direction: column; }
  h1, h2, h3, p, dl, dd, ol, ul, figure { margin: 0; padding: 0; }
  ol, ul { list-style: none; }
  .bar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
  .years { display: flex; gap: var(--space-2); }
  .chip { display: inline-flex; min-height: 2.75rem; padding: 0 var(--space-4) 0 var(--space-3); align-items: center; gap: var(--space-1); border: 1px solid rgb(237 244 239 / 16%); border-radius: var(--radius-pill); background: rgb(237 244 239 / 6%); color: var(--color-text); font-size: var(--text-sm); font-weight: var(--weight-semibold); font-variant-numeric: tabular-nums; }
  .years .chip:last-child:not(:first-child) { padding: 0 var(--space-3) 0 var(--space-4); }
  .chip:hover { background: rgb(237 244 239 / 14%); }
  .blank { display: grid; min-height: 65dvh; max-width: 30rem; margin-inline: auto; place-content: center; justify-items: center; gap: var(--space-4); text-align: center; }
  .blank p { color: var(--color-text-muted); }

  /* ---- opening ---- */
  .hero { display: grid; padding: var(--space-5) 0 var(--space-12); gap: var(--space-6); align-items: center; }
  h1 { display: grid; justify-items: center; outline: none; line-height: 0.95; }
  .digits { display: flex; font-size: 12.6cqi; font-weight: 800; letter-spacing: -0.06em; font-variant-numeric: tabular-nums; }
  .digits i { font-style: normal; }
  .sub { margin-top: 0.5rem; color: var(--color-text-muted); font-size: max(0.8rem, 3.4cqi); font-weight: var(--weight-semibold); letter-spacing: 0; }
  .intro { display: grid; gap: var(--space-4); }
  .sentence { font-size: clamp(1.6rem, 6.2vw, 2.7rem); font-weight: var(--weight-bold); letter-spacing: -0.035em; line-height: 1.14; text-wrap: balance; }
  .sentence span { display: inline-block; }
  .span, .hint { color: var(--color-text-muted); font-size: var(--text-sm); }
  .legend { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); font-size: var(--text-sm); }
  .legend li { display: inline-flex; align-items: center; gap: var(--space-2); }
  .legend i { width: 0.7rem; height: 0.7rem; border-radius: 50%; }

  dt { color: var(--color-text-muted); font-size: var(--text-sm); }
  dd span { display: block; color: var(--color-text-muted); font-size: var(--text-sm); }
  .head { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-6) var(--space-5); }
  .head div { padding-top: var(--space-3); border-top: 1px solid rgb(237 244 239 / 20%); }
  .head b { font-size: clamp(1.7rem, 7.4vw, 2.5rem); font-weight: 780; letter-spacing: -0.045em; line-height: 1.2; }
  .head dd :global(.count) { color: var(--color-text); font-size: inherit; }

  /* ---- chapters ---- */
  .chapter { display: grid; padding-top: clamp(6rem, 20vh, 11rem); gap: var(--space-8); }
  .chapter > * { min-width: 0; }
  h2 { color: var(--hue); font-size: var(--text-xl); font-weight: var(--weight-bold); letter-spacing: -0.02em; }
  h2.big { font-size: clamp(2rem, 8vw, 3.6rem); letter-spacing: -0.045em; line-height: 1.05; }
  h3 { font-size: var(--text-md); font-weight: var(--weight-semibold); }
  .giant { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 0.16em; font-size: clamp(4.2rem, 21vw, 10.5rem); font-weight: 820; letter-spacing: -0.065em; line-height: 1; }
  .giant :global(.live) { padding-right: 0.08em; margin-right: -0.08em; background: linear-gradient(100deg, #fff 10%, var(--hue) 45%, #fff 80%) 0 0 / 250% 100%; background-clip: text; color: transparent; }
  .giant small { color: var(--color-text); font-size: clamp(1.15rem, 5vw, 2rem); font-weight: var(--weight-semibold); letter-spacing: -0.02em; }
  .lede { max-width: 38rem; margin-top: var(--space-3); color: var(--color-text-muted); font-size: clamp(1.05rem, 4.2vw, 1.3rem); line-height: 1.45; text-wrap: pretty; }
  .facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9.5rem), 1fr)); gap: var(--space-5); }
  .facts:empty { display: none; }
  .fact { padding-top: var(--space-3); border-top: 1px solid color-mix(in srgb, var(--hue) 45%, transparent); }
  .fact b { font-size: var(--text-xl); font-weight: var(--weight-bold); letter-spacing: -0.025em; font-variant-numeric: tabular-nums; }
  figcaption { margin-top: var(--space-3); color: var(--color-text-muted); }
  figcaption b { color: var(--color-text); }

  /* ---- bars that race ---- */
  .race, .lifts { display: grid; gap: var(--space-4); }
  .race li, .lifts li { display: grid; align-items: center; grid-template-columns: 1fr auto; gap: var(--space-1) var(--space-4); }
  .lane { position: relative; display: block; grid-column: 1 / -1; grid-row: 2; height: 14px; border-radius: 4px; background: rgb(237 244 239 / 6%); }
  .lane i { position: absolute; inset: 0 auto 0 0; border-radius: 0 4px 4px 0; }
  .lane .was { border-radius: 0; background: color-mix(in srgb, var(--hue) 42%, var(--color-bg)); }
  .lane .gain { border-left: 2px solid var(--color-bg); background: var(--hue); }
  .name { min-width: 0; font-weight: var(--weight-semibold); overflow-wrap: anywhere; }
  .num { color: var(--color-text-muted); font-size: var(--text-sm); font-variant-numeric: tabular-nums; text-align: right; }
  .num b { color: var(--color-text); font-size: var(--text-md); }
  .foods { margin-top: var(--space-4); }

  .beat { display: inline-grid; width: 0.62em; margin-right: 0.06em; align-self: center; }
  .beat path { fill: var(--hue); }
  .panels { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr)); gap: var(--space-10) var(--space-8); }

  /* ---- days that stood out ---- */
  .moments { position: relative; display: grid; gap: var(--space-8); }
  .moments::before { position: absolute; top: 0.5rem; bottom: 0.5rem; left: calc(1.375rem - 1px); width: 2px; border-radius: 1px; background: linear-gradient(var(--rev-glow), rgb(237 244 239 / 18%)); content: ''; }
  .moments li { position: relative; display: grid; grid-template-columns: 2.75rem 1fr; gap: var(--space-4); }
  .disc { display: grid; width: 2.75rem; height: 2.75rem; place-items: center; border: 2px solid var(--hue); border-radius: 50%; background: var(--color-bg); color: var(--hue); }
  time { color: var(--color-text-muted); font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
  .moments h3 { color: var(--color-text); }
  .moments b { display: block; font-size: clamp(1.4rem, 6vw, 1.9rem); font-weight: 780; letter-spacing: -0.035em; line-height: 1.2; }
  .moments p span { color: var(--color-text-muted); font-size: var(--text-sm); }

  .finale { display: grid; margin-top: clamp(7rem, 24vh, 13rem); padding-bottom: var(--space-8); justify-items: center; gap: var(--space-6); text-align: center; }
  .bye { font-size: clamp(2.4rem, 11vw, 5.5rem); font-weight: 820; letter-spacing: -0.055em; line-height: 1; text-wrap: balance; }
  .ends { display: flex; flex-wrap: wrap; justify-content: center; gap: var(--space-3); }
  .go { display: inline-flex; min-height: var(--touch-target); padding: 0 var(--space-6); align-items: center; gap: var(--space-2); border: 0; border-radius: var(--radius-pill); background: var(--color-text); color: #0b120f; font-weight: var(--weight-bold); }
  .go:hover { background: #fff; }
  .go.quiet { border: 1px solid rgb(237 244 239 / 30%); background: transparent; color: var(--color-text); }
  .go.quiet:hover { background: rgb(237 244 239 / 10%); }

  @media (min-width: 43.75rem) {
    .head { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .race li, .lifts li { grid-template-columns: 11rem 1fr 15rem; }
    .lane { grid-column: 2; grid-row: 1; height: 20px; }
    .num { text-align: left; }
    .foods li { grid-template-columns: 16rem 1fr 6rem; }
    .moments::before { left: calc(50% - 1px); }
    .moments { gap: var(--space-2); }
    .moments li { width: calc(50% + 1.375rem); }
    .moments li:nth-child(even) { margin-left: auto; }
    .moments li:nth-child(odd) { grid-template-columns: 1fr 2.75rem; text-align: right; }
    .moments li:nth-child(odd) .disc { grid-column: 2; grid-row: 1; }
  }
  @media (min-width: 56.25rem) {
    .inner { padding: var(--space-6) var(--space-8) var(--space-16); }
    .hero { min-height: calc(100dvh - 10rem); grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: var(--space-10); }
  }

  /* ---- motion ---- */
  @media (prefers-reduced-motion: no-preference) {
    .lights i { animation: drift 19s ease-in-out infinite alternate; }
    .lights i:nth-child(2) { animation-duration: 25s; animation-direction: alternate-reverse; }
    .lights i:nth-child(3) { animation-duration: 15s; }
    .digits i { animation: drop 900ms cubic-bezier(0.2, 1.5, 0.35, 1) calc(150ms + var(--i) * 110ms) backwards; }
    .sub { animation: appear 700ms ease-out 900ms backwards; }
    .sentence span { animation: word 700ms cubic-bezier(0.2, 0.9, 0.3, 1) calc(900ms + var(--i) * 75ms) backwards; }
    .span, .legend, .intro .hint { animation: appear 800ms ease-out 2400ms backwards; }

    .rise { transition: opacity 800ms ease-out calc(var(--i, 0) * 80ms), transform 1000ms cubic-bezier(0.2, 0.9, 0.25, 1) calc(var(--i, 0) * 80ms); }
    .rise:not(:global(.in)) { opacity: 0; transform: translateY(3.5rem); }
    .giant :global(.live) { animation: shine 7s ease-in-out infinite alternate; }

    :is(.race, .lifts):not(:global(.in)) li { opacity: 0; }
    :is(.race, .lifts):global(.in) li { animation: appear 500ms ease-out calc(var(--i) * 110ms) backwards; }
    .race:global(.in) .lane i { animation: race 1300ms cubic-bezier(0.16, 1, 0.3, 1) calc(120ms + var(--i) * 110ms) backwards; }
    .lifts:global(.in) .was { animation: race 800ms cubic-bezier(0.3, 0, 0.3, 1) calc(120ms + var(--i) * 110ms) backwards; }
    .lifts:global(.in) .gain { animation: race 700ms cubic-bezier(0.16, 1, 0.3, 1) calc(920ms + var(--i) * 110ms) backwards; }

    .draw:not(:global(.in)) { clip-path: inset(-3rem 100% -3rem 0); }
    .draw:global(.in) { animation: draw 2000ms cubic-bezier(0.45, 0, 0.2, 1); }
    .beat svg { transform-origin: 50% 60%; animation: beat var(--beat) ease-in-out infinite; }

    .moments li { transition: opacity 700ms ease-out, transform 900ms cubic-bezier(0.2, 1.2, 0.35, 1); }
    .moments li:not(:global(.in)) { opacity: 0; transform: translateX(3.5rem); }
    .moments li:global(.in) .disc { animation: ping 900ms ease-out 250ms; }
    @supports (animation-timeline: view()) {
      .moments::before { transform-origin: 50% 0; animation: grow linear both; animation-timeline: view(); animation-range: entry 20% exit-crossing 70%; }
    }

    @keyframes drift { to { transform: translate(9vmax, 7vmax) scale(1.18); } }
    @keyframes drop { from { opacity: 0; transform: translateY(-1.1em) rotate(-14deg) scale(1.5); } }
    @keyframes appear { from { opacity: 0; } }
    @keyframes word { from { opacity: 0; transform: translateY(0.7em) rotate(5deg); } }
    @keyframes shine { to { background-position: 100% 0; } }
    @keyframes race { from { width: 0; } }
    @keyframes draw { from { clip-path: inset(-3rem 100% -3rem 0); } to { clip-path: inset(-3rem -1rem -3rem 0); } }
    @keyframes beat { 0%, 45%, 100% { transform: scale(1); } 12% { transform: scale(1.2); } 24% { transform: scale(0.98); } 32% { transform: scale(1.1); } }
    @keyframes ping { from { box-shadow: 0 0 0 0 color-mix(in srgb, var(--hue) 75%, transparent); } to { box-shadow: 0 0 0 1.6rem transparent; } }
    @keyframes grow { from { transform: scaleY(0); } }
  }
  @media (prefers-reduced-motion: no-preference) and (min-width: 43.75rem) {
    .moments li:nth-child(odd):not(:global(.in)) { transform: translateX(-3.5rem); }
  }
</style>
