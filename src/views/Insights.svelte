<script lang="ts">
  import { onMount } from 'svelte'
  import Icon from '../lib/components/Icon.svelte'
  import SegmentedControl from '../lib/components/SegmentedControl.svelte'
  import GarminImportPanel from '../lib/panels/GarminImportPanel.svelte'
  import LineChart from '../lib/viz/LineChart.svelte'
  import StackedBars from '../lib/viz/StackedBars.svelte'
  import RangeBars from '../lib/viz/RangeBars.svelte'
  import Calendar from '../lib/viz/Calendar.svelte'
  import Ring from '../lib/viz/Ring.svelte'
  import Sparkline from '../lib/viz/Sparkline.svelte'
  import SegmentBar from '../lib/viz/SegmentBar.svelte'
  import BalanceBars from '../lib/viz/BalanceBars.svelte'
  import Sheet from '../lib/components/Sheet.svelte'
  import { api } from '../lib/api'
  import { today } from '../lib/format'
  import { app, navigate } from '../lib/state.svelte'
  import { lift, loadLifting } from '../lib/lifting.svelte'
  import { MUSCLE_LABEL, STATUS_LABEL, VOLUME_BAND, bodyweightLookup, fmtTonnage, mergeLifting, strengthInsight } from '../lib/lifting'
  import { activityTypeLabel } from '../lib/activity'
  import { fmtDayLong, fmtDayShort } from '../lib/viz/scale'
  import {
    DEFAULT_RECORDS, RANGES, SPORTS, buildInsights, dayNum, fmtClockMin, fmtHM, fmtKm, fmtPaceSec, fmtRace, fmtRecord, fmtSigned, isNum,
    shiftDay, sportGroup, statusLabel, weekStart, type Finding, type RangeKey, type RecordView, type Vital,
  } from '../lib/insights'
  import { currentReviewYear } from '../lib/yearReview'
  import type { InsightsPayload } from '../lib/types'

  const RANGE_KEY = 'healthlog.insights.range'
  const todayDay = today()

  let raw = $state<InsightsPayload | null>(null)
  // Logged lifting sessions join the watch's activities (SPEC §6 "Lifting").
  const liftingData = $derived(lift.loaded ? { exercises: lift.exercises, workouts: lift.workouts } : null)
  const data = $derived(raw ? mergeLifting(raw, liftingData) : null)
  let loading = $state(true)
  let loadError = $state('')
  let range = $state<RangeKey>((localStorage.getItem(RANGE_KEY) as RangeKey | null) ?? '90d')

  const first = $derived(data?.coverage.first ?? todayDay)
  const span = $derived(RANGES.find((r) => r.key === range)?.days ?? null)
  const from = $derived(span === null ? first : (() => { const f = shiftDay(todayDay, -(span - 1)); return f < first ? first : f })())
  const ins = $derived(data ? buildInsights(data, from, todayDay) : null)
  const daily = $derived(dayNum(todayDay) - dayNum(from) <= 120)

  function setRange(next: string): void {
    range = next as RangeKey
    localStorage.setItem(RANGE_KEY, range)
  }

  /** COROS connected (even before its first sync has landed anything). */
  let corosConnected = $state(false)
  /** Which watch the tab speaks for: the data decides, then a COROS connection. */
  const watch = $derived.by(() => {
    const s = data?.sources
    if (s?.garmin && s?.coros) return 'both'
    if (s?.coros) return 'coros'
    if (s?.garmin) return 'garmin'
    return corosConnected ? 'coros' : 'garmin'
  })
  const watchName = $derived(watch === 'coros' ? 'COROS' : watch === 'garmin' ? 'Garmin' : 'Watch')

  async function load(): Promise<void> {
    loading = !data
    loadError = ''
    try {
      const [payload] = await Promise.all([
        api.getInsights({ from: '2000-01-01', to: todayDay }),
        loadLifting().catch(() => {}),
        api.getCoros().then((r) => { corosConnected = r.coros.connected }).catch(() => {}),
      ])
      raw = payload
    } catch (cause) {
      loadError = cause instanceof Error ? cause.message : 'Could not load your insights.'
    } finally {
      loading = false
    }
  }
  onMount(load)

  /* ---------------- presentation helpers ---------------- */

  const SPORT_COLORS: Record<string, string> = {
    run: 'var(--viz-run)', ride: 'var(--viz-ride)', swim: 'var(--viz-swim)', strength: 'var(--viz-strength)',
    tennis: 'var(--viz-tennis)', hike: 'var(--viz-hike)', pilates: 'var(--viz-pilates)', other: 'var(--viz-other)',
  }
  const STAGES = [
    { key: 'deepS', label: 'Deep', color: 'var(--viz-deep)' },
    { key: 'remS', label: 'REM', color: 'var(--viz-rem)' },
    { key: 'lightS', label: 'Light', color: 'var(--viz-light)' },
    { key: 'awakeS', label: 'Awake', color: 'var(--viz-awake)' },
  ] as const
  const STATUS_COLORS: Record<string, string> = {
    PRODUCTIVE: 'var(--color-accent)', PEAKING: 'var(--viz-deep)', MAINTAINING: 'var(--viz-run)', RECOVERY: 'var(--viz-swim)',
    UNPRODUCTIVE: 'var(--viz-ride)', OVERREACHING: 'var(--color-danger)', STRAINED: 'var(--color-danger)', DETRAINING: 'var(--viz-strength)', NO_STATUS: 'var(--color-surface-sunken)',
  }
  const CATEGORY: Record<Finding['category'], { label: string; icon: 'moon' | 'zap' | 'heart' | 'activity' | 'trending-up' }> = {
    sleep: { label: 'Sleep', icon: 'moon' }, training: { label: 'Training', icon: 'zap' }, recovery: { label: 'Recovery', icon: 'heart' },
    stress: { label: 'Stress', icon: 'activity' }, trend: { label: 'Trend', icon: 'trending-up' },
  }
  const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

  function deltaTone(v: Vital): 'good' | 'bad' | 'flat' {
    if (!isNum(v.delta) || Math.abs(v.delta) < (v.key === 'rhr' ? 1 : 2)) return 'flat'
    return (v.delta > 0) === v.higherIsBetter ? 'good' : 'bad'
  }
  function deltaText(v: Vital): string {
    if (!isNum(v.delta)) return 'Not enough history yet'
    if (deltaTone(v) === 'flat') return 'In line with your norm'
    return `${fmtSigned(v.delta, v.key === 'rhr' ? 1 : 0)}${v.unit ? ` ${v.unit}` : ''} vs 30-day norm`
  }

  const hrsFmt = (v: number): string => (v <= 0 ? '0' : v >= 10 ? `${Math.round(v)}h` : v >= 1 ? `${v.toFixed(1)}h` : `${Math.round(v * 60)}m`)
  const sleepHrs = (v: number): string => `${Math.round((v / 3600) * 10) / 10}h`

  const sleepBars = $derived.by(() => {
    if (!ins) return []
    if (daily) {
      return ins.sleep.nights.map((n) => ({ key: n.day, heading: `Night to ${fmtDayLong(n.day)}${isNum(n.score) ? ` · score ${n.score}` : ''}`, values: STAGES.map((s) => n[s.key] ?? 0) }))
    }
    const weeks = new Map<string, number[][]>()
    for (const n of ins.sleep.nights) {
      const w = weekStart(n.day)
      const list = weeks.get(w) ?? []
      list.push(STAGES.map((s) => n[s.key] ?? 0))
      weeks.set(w, list)
    }
    return [...weeks.entries()].map(([w, list]) => ({
      key: w, heading: `Week of ${fmtDayShort(w)} · ${list.length} nights (average)`,
      values: STAGES.map((_, i) => list.reduce((a, r) => a + r[i], 0) / list.length),
    }))
  })
  const sleepWindow = $derived(ins ? ins.sleep.nights.filter((n) => n.startLocal && n.endLocal).map((n) => {
    const bed = (+n.startLocal!.slice(11, 13) * 60 + +n.startLocal!.slice(14, 16) + 720) % 1440 // minutes after noon
    const wake = (+n.endLocal!.slice(11, 13) * 60 + +n.endLocal!.slice(14, 16) + 720) % 1440
    return { day: n.day, lo: bed, hi: wake }
  }) : [])
  const fmtNoonClock = (m: number): string => fmtClockMin(m + 720)
  const statusSegments = $derived.by(() => {
    if (!ins) return []
    const out: { status: string; from: string; to: string }[] = []
    for (const s of ins.fitness.status) {
      const lastSeg = out[out.length - 1]
      if (lastSeg && lastSeg.status === s.status && dayNum(s.day) - dayNum(lastSeg.to) <= 3) lastSeg.to = s.day
      else out.push({ status: s.status, from: s.day, to: s.day })
    }
    return out
  })
  const statusesPresent = $derived([...new Set(statusSegments.map((s) => s.status))])
  /** Short ranges show every day; longer ones a bar per week. */
  const shortRange = $derived(dayNum(todayDay) - dayNum(from) < 45)
  const sportsPresent = $derived(ins ? SPORTS.filter((s) => ins!.training.totals.find((t) => t.key === s.key && t.sessions > 0)) : [])
  const sportBars = $derived.by(() => {
    if (!ins) return []
    if (shortRange) {
      return ins.training.daily.filter((d) => d.total > 0).map((d) => ({
        key: d.day, heading: `${fmtDayLong(d.day)} · ${d.sessions} session${d.sessions === 1 ? '' : 's'}`, values: sportsPresent.map((s) => d.minutes[s.key]),
      }))
    }
    return ins.training.weeks.map((w) => ({ key: w.week, heading: `Week of ${fmtDayShort(w.week)} · ${w.sessions} sessions`, values: sportsPresent.map((s) => w.hours[s.key]) }))
  })
  const minFmt = (v: number): string => (v <= 0 ? '0' : v >= 60 ? `${Math.floor(v / 60)}h${Math.round(v % 60) ? ` ${Math.round(v % 60)}m` : ''}` : `${Math.round(v)}m`)
  const zoneParts = $derived.by(() => {
    if (!ins) return []
    const z = ins.training.zones
    const floors = data?.meta.hrZones
    const lbl = (i: number, name: string): string => (floors ? `${name}${floors[`z${i}` as 'z1'] ? ` ${floors[`z${i}` as 'z1']}+` : ''}` : name)
    return [
      { label: lbl(1, 'Z1 Warm-up'), value: z[1], color: 'color-mix(in oklab, var(--color-accent) 30%, var(--color-surface))', ink: 'dark' as const },
      { label: lbl(2, 'Z2 Easy'), value: z[2], color: 'color-mix(in oklab, var(--color-accent) 55%, var(--color-surface))', ink: 'dark' as const },
      { label: lbl(3, 'Z3 Aerobic'), value: z[3], color: 'color-mix(in oklab, var(--color-accent) 80%, var(--color-surface))' },
      { label: lbl(4, 'Z4 Threshold'), value: z[4], color: 'var(--color-accent)' },
      { label: lbl(5, 'Z5 Max'), value: z[5], color: 'color-mix(in oklab, var(--color-accent) 70%, black)' },
    ]
  })
  /* ---- personal records: the user picks which ones show ---- */
  const RECORDS_KEY = 'healthlog.insights.records'
  const GROUP_ORDER: RecordView['group'][] = ['run', 'ride', 'swim', 'steps', 'other']
  const GROUP_LABEL: Record<RecordView['group'], string> = { run: 'Running', ride: 'Cycling', swim: 'Swimming', steps: 'Steps & streaks', other: 'Other' }
  const GROUP_COLOR: Record<RecordView['group'], string> = { run: 'var(--viz-run)', ride: 'var(--viz-ride)', swim: 'var(--viz-swim)', steps: 'var(--color-accent)', other: 'var(--viz-other)' }
  const GROUP_ICON: Record<RecordView['group'], 'activity' | 'zap' | 'flag' | 'trending-up' | 'award'> = { run: 'activity', ride: 'zap', swim: 'flag', steps: 'trending-up', other: 'award' }
  let chosen = $state<string[]>(JSON.parse(localStorage.getItem(RECORDS_KEY) ?? 'null') ?? DEFAULT_RECORDS)
  let pickerOpen = $state(false)
  const allRecords = $derived(ins ? ins.records.map(fmtRecord).sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || a.order - b.order || a.label.localeCompare(b.label)) : [])
  const records = $derived(allRecords.filter((r) => chosen.includes(r.type)))
  const recordGroups = $derived(GROUP_ORDER.map((g) => ({ group: g, list: allRecords.filter((r) => r.group === g) })).filter((g) => g.list.length))
  function toggleRecord(type: string): void {
    chosen = chosen.includes(type) ? chosen.filter((t) => t !== type) : [...chosen, type]
    localStorage.setItem(RECORDS_KEY, JSON.stringify(chosen))
  }
  function resetRecords(): void {
    chosen = [...DEFAULT_RECORDS]
    localStorage.setItem(RECORDS_KEY, JSON.stringify(chosen))
  }
  function ago(ts: string | null): string {
    if (!ts) return ''
    const days = dayNum(todayDay) - dayNum(ts.slice(0, 10))
    if (days <= 0) return 'today'
    if (days < 14) return `${days} day${days === 1 ? '' : 's'} ago`
    if (days < 60) return `${Math.round(days / 7)} weeks ago`
    if (days < 365) return `${Math.round(days / 30.4)} months ago`
    const y = days / 365
    return `${y < 1.5 ? 'a year' : `${Math.round(y)} years`} ago`
  }

  /* ---- energy balance: daily for a month or less, weekly beyond ---- */
  const dailyEnergy = $derived(dayNum(todayDay) - dayNum(from) <= 31)
  const balanceBars = $derived.by(() => {
    const e = ins?.energy
    if (!e) return []
    if (dailyEnergy) {
      return e.days.map((d) => ({ key: d.day, heading: fmtDayLong(d.day), value: d.intake - d.burn, detail: `Ate ${Math.round(d.intake).toLocaleString()} · burned ${Math.round(d.burn).toLocaleString()} kcal` }))
    }
    return e.weeks.filter((w) => isNum(w.intake) && isNum(w.burn)).map((w) => ({
      key: w.week, heading: `Week of ${fmtDayShort(w.week)} (daily average)`, value: (w.intake as number) - (w.burn as number),
      detail: `Ate ${Math.round(w.intake as number).toLocaleString()} · burned ${Math.round(w.burn as number).toLocaleString()} kcal a day`,
    }))
  })

  /* ---- findings ---- */
  function findingDelta(f: Finding): string {
    if (f.headline) return f.headline
    if (!f.a || !f.b) return ''
    const d = f.a.value - f.b.value
    if (f.unit === 'clock' || f.unit === 'min') return `${fmtSigned(d)} min`
    if (f.unit === 'bpm') return `${fmtSigned(d, 1)} bpm`
    if (f.unit === 'score') return `${fmtSigned(d)} pts`
    return fmtSigned(d)
  }
  const FINDING_METRIC: Record<string, string> = {
    'bedtime-score': 'sleep score', 'training-deep': 'deep sleep', 'training-rhr': 'next-morning resting HR', 'late-training': 'sleep score',
    'sleep-stress': 'stress that day', 'stress-battery': 'Body Battery at wake', 'steps-sleep': 'sleep score', 'weekend-shift': 'bedtime on Fri & Sat',
    'vo2-trend': 'over this range', 'rhr-trend': 'resting heart rate',
  }
  const CONF_DOTS: Record<Finding['confidence'], number> = { strong: 3, moderate: 2, suggestive: 1 }
  function dumbbell(f: Finding): { a: number; b: number } {
    const lo = Math.min(f.a!.value, f.b!.value)
    const hi = Math.max(f.a!.value, f.b!.value)
    const pad = (hi - lo) * 0.6 || 1
    const pos = (v: number): number => 6 + ((v - (lo - pad)) / (hi - lo + 2 * pad)) * 88
    return { a: pos(f.a!.value), b: pos(f.b!.value) }
  }
  /* ---- strength, from the lifting log ---- */
  const bwAt = $derived(bodyweightLookup(app.weights.map((w) => ({ day: w.date, weightKg: w.weightKg }))))
  const strength = $derived(liftingData ? strengthInsight(liftingData, from, todayDay, bwAt) : null)
  const strengthMax = $derived(Math.max(20, ...(strength?.muscles.map((m) => m.sets) ?? [0])))
  const recentActs = $derived(ins ? [...ins.training.activities].reverse().slice(0, 6) : [])
  const lastImport = $derived(data?.meta.lastImport ?? null)
  const stressDays = $derived(Math.max(1, ins ? ins.stress.series.filter((p) => isNum(p.value)).length : 1))
</script>

{#snippet reviewLink()}
  <button class="adv-link review-link" type="button" onclick={() => navigate('review')}>
    <span class="adv-icon" aria-hidden="true"><Icon name="calendar" size={20} /></span>
    <span class="adv-copy"><b>Your {currentReviewYear(todayDay)} in review</b><span>Every day of the year on one wheel, and the ones that stood out.</span></span>
    <Icon name="chevron-right" size={20} />
  </button>
{/snippet}

<div class="view view--insights">
  <header class="ins-head">
    <div>
      <p class="eyebrow"><Icon name="insights" size={14} /> {watchName} insights</p>
      <h1 class="view-title">How you’re really doing</h1>
      {#if ins?.hasData && data?.coverage.first}
        <p class="view-subtitle">{fmtDayShort(from)} {from.slice(0, 4)} – today · {Math.round((dayNum(todayDay) - dayNum(from) + 1)).toLocaleString()} days of watch data, analysed on this device.</p>
      {/if}
    </div>
    {#if ins?.hasData}
      <div class="range"><SegmentedControl ariaLabel="Date range" options={RANGES.map((r) => ({ value: r.key, label: r.label }))} value={range} onchange={setRange} /></div>
    {/if}
  </header>

  {#if loading}
    <div class="skeleton" role="status"><span class="spinner" aria-hidden="true"></span><span>Crunching your watch data…</span></div>
  {:else if loadError}
    <div class="card pad" role="alert"><p>{loadError}</p><button class="button button--secondary" type="button" onclick={load}>Try again</button></div>
  {:else if !ins || !ins.hasData}
    {#if watch === 'coros'}
      <div class="card pad coros-wait" role="status">
        <p><b>COROS is connected.</b> Your sleep, HRV, resting heart rate and workouts show up here once the first sync has landed. It runs every few hours, or start one now from Settings.</p>
        <button class="button button--secondary" type="button" onclick={() => navigate('settings')}>Open Settings</button>
      </div>
    {:else}
      <GarminImportPanel hero onimported={load} />
      <p class="chart-note">Wear a COROS watch? Connect it in <button class="link-button" type="button" onclick={() => navigate('settings')}>Settings</button> instead.</p>
    {/if}
    <!-- The review also covers food, weight and lifting, so it needs no watch. -->
    {@render reviewLink()}
    <ul class="promise">
      <li><Icon name="heart" size={18} /><span><b>Recovery</b> from sleep, overnight HRV and resting heart rate (plus Body Battery on Garmin), against your own norm.</span></li>
      <li><Icon name="zap" size={18} /><span><b>Fitness</b>: VO₂ max, race predictions, training status and load.</span></li>
      <li><Icon name="moon" size={18} /><span><b>Sleep</b> stages, timing and consistency — and what changes them.</span></li>
      <li><Icon name="sparkles" size={18} /><span><b>Findings</b> tested on your own data: what actually moves your sleep, stress and heart rate.</span></li>
    </ul>
  {:else}
    <!-- ============================ HERO ============================ -->
    <section class="hero card" aria-labelledby="hero-title">
      <div class="hero-main">
        {#if ins.recovery}
          <Ring value={ins.recovery.score} label="Recovery" caption={ins.recovery.label} />
        {/if}
        <div class="hero-copy">
          <p class="eyebrow">{ins.heroDay === todayDay ? 'This morning' : ins.heroDay ? fmtDayLong(ins.heroDay) : ''}</p>
          <h2 id="hero-title">{ins.recovery ? `${ins.recovery.label}.` : 'Your latest numbers'}</h2>
          {#if ins.recovery}
            <p class="hero-sub">Recovery {ins.recovery.score}/100, built from what your watch saw overnight:</p>
            <ul class="parts">
              {#each ins.recovery.parts as p (p.label)}
                <li>
                  <span class="part-bar" aria-hidden="true"><span style:width="{p.score}%"></span></span>
                  <span class="part-label">{p.label}</span>
                  <span class="part-detail">{p.detail}</span>
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      </div>
      <div class="vitals">
        {#each ins.vitals as v (v.key)}
          <article class="vital">
            <span class="vital-label">{v.label}</span>
            <div class="vital-row">
              <span class="vital-value">{isNum(v.value) ? v.format(v.value) : '—'}{#if v.unit && isNum(v.value)}<small>{v.unit}</small>{/if}</span>
              <Sparkline points={v.spark} width={84} height={30} />
            </div>
            <span class="delta {deltaTone(v)}">
              {#if deltaTone(v) !== 'flat'}<span aria-hidden="true">{(v.delta ?? 0) > 0 ? '▲' : '▼'}</span>{/if}
              {deltaText(v)}
            </span>
          </article>
        {/each}
      </div>
    </section>

    {@render reviewLink()}
    <button class="adv-link" type="button" onclick={() => navigate('advanced')}>
      <span class="adv-icon" aria-hidden="true"><Icon name="sparkles" size={20} /></span>
      <span class="adv-copy"><b>Advanced insights</b><span>Sport deep dives, pace at the same heart rate, training load, sleep debt, recovery and 10 more analyses.</span></span>
      <Icon name="chevron-right" size={20} />
    </button>
    <button class="adv-link" type="button" onclick={() => navigate('models')}>
      <span class="adv-icon" aria-hidden="true"><Icon name="target" size={20} /></span>
      <span class="adv-copy"><b>AI model comparison</b><span>How far your two calorie models drift from five others, meal by meal.</span></span>
      <Icon name="chevron-right" size={20} />
    </button>

    <!-- ============================ FITNESS ============================ -->
    {#if ins.fitness.vo2.length || ins.fitness.races.some((r) => r.now)}
      <section class="block" aria-labelledby="fitness-title">
        <div class="block-head"><h2 id="fitness-title">Fitness</h2></div>
        <div class="grid-2">
          <article class="card pad">
            <div class="kpi-head">
              <span class="kpi-label"><Icon name="zap" size={16} /> VO₂ max</span>
              {#if isNum(ins.fitness.vo2Change) && ins.fitness.vo2Change !== 0}<span class="pill {ins.fitness.vo2Change > 0 ? 'good' : 'bad'}">{fmtSigned(ins.fitness.vo2Change)} in range</span>{/if}
            </div>
            <div class="kpi-big">{ins.fitness.vo2Now ?? '—'}<small>ml/kg/min</small></div>
            {#if ins.fitness.vo2.length >= 2}
              <LineChart label="Running VO₂ max" {from} to={todayDay} line={ins.fitness.vo2} step minStep={1} height={150} lineLabel="VO₂ max" format={(v) => v.toFixed(0)} />
            {/if}
            <div class="kpi-foot">
              {#if ins.fitness.fitnessAge}<span><b>{ins.fitness.fitnessAge.toFixed(1)}</b> fitness age{isNum(ins.fitness.fitnessAgeChange) && Math.abs(ins.fitness.fitnessAgeChange) >= 0.5 ? ` (${fmtSigned(ins.fitness.fitnessAgeChange, 1)})` : ''}</span>{/if}
              {#if ins.fitness.vo2Peak}<span>Peak <b>{ins.fitness.vo2Peak}</b></span>{/if}
              {#if data?.meta.thresholds?.ltPaceSPerKm}<span>Threshold <b>{fmtPaceSec(data.meta.thresholds.ltPaceSPerKm)}</b></span>{/if}
            </div>
          </article>
          <article class="card pad">
            <div class="kpi-head"><span class="kpi-label"><Icon name="flag" size={16} /> Race predictions</span></div>
            <div class="races">
              {#each ins.fitness.races.filter((r) => r.now) as r (r.key)}
                <div class="race">
                  <span class="race-label">{r.label}</span>
                  <span class="race-time">{fmtRace(r.now)}</span>
                  {#if isNum(r.change) && Math.abs(r.change) >= 1}
                    <span class="race-delta {r.change < 0 ? 'good' : 'bad'}">{r.change < 0 ? '▼' : '▲'} {fmtRace(Math.abs(r.change))}</span>
                  {:else}<span class="race-delta flat">—</span>{/if}
                  <Sparkline points={r.series} width={72} height={24} />
                </div>
              {/each}
            </div>
            {#if statusSegments.length}
              <div class="status">
                <div class="status-head"><span>Training status</span><b>{statusLabel(ins.fitness.statusNow)}</b></div>
                <div class="status-strip" role="img" aria-label="Training status over time: {statusSegments.map((s) => `${statusLabel(s.status)} ${fmtDayShort(s.from)}–${fmtDayShort(s.to)}`).join('; ')}">
                  {#each statusSegments as s (s.from)}
                    <span style:flex-grow={dayNum(s.to) - dayNum(s.from) + 1} style:background={STATUS_COLORS[s.status] ?? 'var(--viz-other)'} title="{statusLabel(s.status)} · {fmtDayShort(s.from)} – {fmtDayShort(s.to)}"></span>
                  {/each}
                </div>
                <ul class="status-legend">
                  {#each statusesPresent as st (st)}<li><i style:background={STATUS_COLORS[st] ?? 'var(--viz-other)'}></i>{statusLabel(st)}</li>{/each}
                </ul>
              </div>
            {/if}
          </article>
        </div>
      </section>
    {/if}

    <!-- ============================ SLEEP ============================ -->
    {#if ins.sleep.nights.length}
      <section class="block" aria-labelledby="sleep-title">
        <div class="block-head"><h2 id="sleep-title">Sleep</h2></div>
        <div class="stats">
          <div class="stat"><span>Average night</span><b>{fmtHM(ins.sleep.avgDuration)}</b></div>
          <div class="stat"><span>Sleep score</span><b>{isNum(ins.sleep.avgScore) ? Math.round(ins.sleep.avgScore) : '—'}</b></div>
          <div class="stat"><span>Bedtime</span><b>{fmtClockMin(ins.sleep.avgBed)}</b><em>± {isNum(ins.sleep.bedSd) ? Math.round(ins.sleep.bedSd) : '—'} min</em></div>
          <div class="stat"><span>Wake</span><b>{fmtClockMin(ins.sleep.avgWake)}</b></div>
        </div>
        <article class="card pad">
          <div class="chart-head">
            <h3>{daily ? 'Every night, by stage' : 'Weekly average night, by stage'}</h3>
            <ul class="legend">{#each STAGES as s (s.key)}<li><i style:background={s.color}></i>{s.label}</li>{/each}</ul>
          </div>
          <StackedBars label="Sleep stages per {daily ? 'night' : 'week'}" bars={sleepBars} series={STAGES.map((s) => ({ label: s.label, color: s.color }))} {from} to={todayDay} keyDays={daily ? 1 : 7} format={sleepHrs} unit={3600} reference={{ value: 8 * 3600, label: '8h' }} height={210} />
          <div class="sub-grid">
            <div>
              <h4>Where the night goes</h4>
              <SegmentBar label="Share of time in bed" parts={[
                { label: 'Deep', value: ins.sleep.stages.deep, color: 'var(--viz-deep)' },
                { label: 'REM', value: ins.sleep.stages.rem, color: 'var(--viz-rem)', ink: 'dark' },
                { label: 'Light', value: ins.sleep.stages.light, color: 'var(--viz-light)' },
                { label: 'Awake', value: ins.sleep.stages.awake, color: 'var(--viz-awake)', ink: 'dark' },
              ]} />
            </div>
            <div>
              <h4>By night of the week</h4>
              <div class="weekdays" role="img" aria-label="Average sleep by night: {ins.sleep.byWeekday.map((w) => `${WEEKDAYS[w.weekday]} ${fmtHM(w.duration)}`).join(', ')}">
                {#each ins.sleep.byWeekday as w (w.weekday)}
                  {@const all = ins.sleep.byWeekday.map((x) => x.duration).filter(isNum)}
                  {@const lo = Math.min(...all) * 0.75}
                  {@const hi = Math.max(...all)}
                  <div class="wd">
                    <span class="wd-bar"><span style:height="{isNum(w.duration) ? Math.max(8, ((w.duration - lo) / (hi - lo || 1)) * 100) : 0}%" class:weekend={w.weekday === 4 || w.weekday === 5}></span></span>
                    <span class="wd-val">{isNum(w.duration) ? (w.duration / 3600).toFixed(1) : '—'}</span>
                    <span class="wd-day">{WEEKDAYS[w.weekday]}</span>
                  </div>
                {/each}
              </div>
            </div>
          </div>
        </article>
        <article class="card pad">
          <div class="chart-head"><h3>When you sleep</h3><p class="chart-note">Each bar runs from falling asleep to waking.</p></div>
          <RangeBars label="Sleep window per night" ranges={sleepWindow} {from} to={todayDay} format={fmtNoonClock} unit={60} invert loLabel="Asleep" hiLabel="Awake" color="var(--viz-deep)" height={200} />
          {#if isNum(ins.sleep.weekdayBed) && isNum(ins.sleep.weekendBed)}
            <p class="chart-note">Weeknights {fmtClockMin(ins.sleep.weekdayBed)} → {fmtHM(ins.sleep.weekdayDuration)} · Fri & Sat {fmtClockMin(ins.sleep.weekendBed)} → {fmtHM(ins.sleep.weekendDuration)}{ins.sleep.best ? ` · best night ${fmtDayShort(ins.sleep.best.day)} (${ins.sleep.best.score})` : ''}</p>
          {/if}
        </article>
      </section>
    {/if}

    <!-- ============================ HEART & STRESS ============================ -->
    <section class="block" aria-labelledby="recovery-title">
      <div class="block-head"><h2 id="recovery-title">Heart, stress & energy</h2></div>
      <div class="grid-2">
        <article class="card pad">
          <div class="chart-head">
            <h3><Icon name="heart" size={16} /> Resting heart rate</h3>
            <span class="head-num">{isNum(ins.heart.avg) ? Math.round(ins.heart.avg) : '—'}<small> bpm avg</small></span>
          </div>
          <LineChart label="Resting heart rate" {from} to={todayDay} raw={ins.heart.rhr} line={ins.heart.rhr7} band={ins.heart.band} bandLabel="Your 30-day norm" format={(v) => `${Math.round(v)}`} rawLabel="That morning" height={190} />
          <p class="chart-note">Shaded: your 30-day norm ± 1 SD. {#if isNum(ins.heart.slopePerMonth)}Trend {fmtSigned(ins.heart.slopePerMonth, 1)} bpm/month{#if isNum(ins.heart.min)}, lowest {ins.heart.min}{/if}.{/if}</p>
        </article>
        {#if !ins.stress.battery.length && ins.heart.hrv.some((p) => isNum(p.value))}
        <!-- No Body Battery (COROS): overnight HRV is the recovery signal it gives instead. -->
        <article class="card pad">
          <div class="chart-head">
            <h3><Icon name="activity" size={16} /> Overnight HRV</h3>
            <span class="head-num">{isNum(ins.heart.hrvAvg) ? Math.round(ins.heart.hrvAvg) : '—'}<small> ms avg</small></span>
          </div>
          <LineChart label="Overnight HRV" {from} to={todayDay} raw={ins.heart.hrv} line={ins.heart.hrv7} format={(v) => `${Math.round(v)}`} rawLabel="That night" height={190} />
          <p class="chart-note">Dots: each night. Line: 7-day average. Higher than your usual means better recovered.</p>
        </article>
        {:else}
        <article class="card pad">
          <div class="chart-head">
            <h3><Icon name="battery" size={16} /> Body Battery</h3>
            <span class="head-num">{isNum(ins.stress.avgWake) ? Math.round(ins.stress.avgWake) : '—'}<small> avg at wake</small></span>
          </div>
          {#if daily}
            <RangeBars label="Daily Body Battery range" ranges={ins.stress.battery.map((b) => ({ day: b.day, lo: b.low, hi: b.high, mark: b.wake }))} {from} to={todayDay} domain={[0, 100]} loLabel="Lowest" hiLabel="Highest" markLabel="At wake" height={190} />
            <p class="chart-note">Bar: the day’s low to high. Dot: where you woke up.</p>
          {:else}
            <RangeBars label="Weekly average Body Battery range" ranges={ins.stress.batteryWeekly.map((b) => ({ day: b.day, lo: b.low, hi: b.high, mark: b.wake }))} {from} to={todayDay} keyDays={7} domain={[0, 100]} loLabel="Average low" hiLabel="Average high" markLabel="Average at wake" height={190} />
            <p class="chart-note">Weekly averages. Bar: typical low to high. Dot: typical wake-up level.</p>
          {/if}
        </article>
        {/if}
        <article class="card pad span-2">
          <div class="chart-head">
            <h3><Icon name="activity" size={16} /> Stress</h3>
            <span class="head-num">{isNum(ins.stress.avg) ? Math.round(ins.stress.avg) : '—'}<small> avg</small></span>
          </div>
          <LineChart label="Average daily stress" {from} to={todayDay} raw={ins.stress.series} line={ins.stress.series7} format={(v) => `${Math.round(v)}`} rawLabel="That day" height={170} include={[0]} />
          {#if ins.stress.breakdown.rest + ins.stress.breakdown.low > 0}
            <div class="breakdown">
              <SegmentBar label="Time by stress level" format={(v) => fmtHM(v / stressDays)} parts={[
                { label: 'Rest', value: ins.stress.breakdown.rest, color: 'color-mix(in oklab, var(--viz-run) 45%, var(--color-surface))', ink: 'dark' },
                { label: 'Low', value: ins.stress.breakdown.low, color: 'color-mix(in oklab, var(--viz-ride) 45%, var(--color-surface))', ink: 'dark' },
                { label: 'Medium', value: ins.stress.breakdown.medium, color: 'color-mix(in oklab, var(--viz-ride) 75%, var(--color-surface))' },
                { label: 'High', value: ins.stress.breakdown.high, color: 'var(--viz-ride)' },
              ]} />
              <p class="chart-note">Per-day average shown beside each level.</p>
            </div>
          {/if}
        </article>
      </div>
    </section>

    <!-- ============================ TRAINING ============================ -->
    {#if ins.training.sessions}
      <section class="block" aria-labelledby="training-title">
        <div class="block-head"><h2 id="training-title">Training</h2></div>
        <div class="stats">
          <div class="stat"><span>Sessions</span><b>{ins.training.sessions}</b><em>{ins.training.activeDays} active days</em></div>
          <div class="stat"><span>Time</span><b>{hrsFmt(ins.training.durationS / 3600)}</b>{#if isNum(ins.training.avgWeeklyHours)}<em>{hrsFmt(ins.training.avgWeeklyHours)}/week</em>{/if}</div>
          <div class="stat"><span>Distance</span><b>{fmtKm(ins.training.distanceM)}</b></div>
          <div class="stat"><span>Steps / day</span><b>{isNum(ins.training.steps.avg) ? Math.round(ins.training.steps.avg).toLocaleString() : '—'}</b><em>goal hit {ins.training.steps.goalDays}/{ins.training.steps.days}</em></div>
        </div>
        <article class="card pad">
          <div class="chart-head">
            <h3>{shortRange ? 'Training each day, by sport' : 'Hours per week, by sport'}</h3>
            <ul class="legend">{#each sportsPresent as s (s.key)}<li><i style:background={SPORT_COLORS[s.key]}></i>{s.key === 'other' && ins.training.otherBreakdown ? `${s.label} (${ins.training.otherBreakdown})` : s.label}</li>{/each}</ul>
          </div>
          {#if shortRange}
            <StackedBars label="Training minutes per day by sport" bars={sportBars} series={sportsPresent.map((s) => ({ label: s.label, color: SPORT_COLORS[s.key] }))} {from} to={todayDay} keyDays={1} format={minFmt} unit={30} height={210} />
          {:else}
            <StackedBars label="Training hours per week by sport" bars={sportBars} series={sportsPresent.map((s) => ({ label: s.label, color: SPORT_COLORS[s.key] }))} {from} to={todayDay} keyDays={7} format={hrsFmt} height={210} />
          {/if}
          <table class="sport-table">
            <caption class="sr-only">Training totals by sport for this range</caption>
            <thead><tr><th scope="col">Sport</th><th scope="col" class="num">Sessions</th><th scope="col" class="num">Time</th><th scope="col" class="num">Distance</th><th scope="col" class="num wide">kcal</th></tr></thead>
            <tbody>
              {#each ins.training.totals.filter((t) => t.sessions) as t (t.key)}
                <tr>
                  <th scope="row"><i style:background={SPORT_COLORS[t.key]}></i>{t.label}</th>
                  <td class="num">{t.sessions}</td>
                  <td class="num">{hrsFmt(t.durationS / 3600)}</td>
                  <td class="num">{t.distanceM > 0 ? fmtKm(t.distanceM) : '—'}</td>
                  <td class="num wide">{Math.round(t.kcal).toLocaleString()}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </article>
        <article class="card pad">
          <div class="chart-head"><h3>Training calendar</h3><p class="chart-note">Shade = how long you trained, relative to your own typical session.</p></div>
          <Calendar label="Training minutes per day" values={ins.training.calendar.map((c) => ({ day: c.day, value: c.minutes, detail: c.load ? `load ${Math.round(c.load)}` : undefined }))} {from} to={todayDay} format={(v) => `${Math.round(v)} min`} />
        </article>
        <div class="grid-2">
          <!-- COROS's activity list carries no zone times: no card rather than empty bars. -->
          {#if ins.training.zones.slice(1).some((z) => z > 0)}
          <article class="card pad">
            <div class="chart-head"><h3>Heart-rate zones</h3></div>
            <SegmentBar label="Training time by heart-rate zone" parts={zoneParts} format={(v) => hrsFmt(v / 3600)} />
            {#if ins.training.zones[1] + ins.training.zones[2] > 0}
              {@const easy = (ins.training.zones[1] + ins.training.zones[2]) / Math.max(1, ins.training.zones.slice(1).reduce((a, b) => a + b, 0))}
              <p class="chart-note">{Math.round(easy * 100)}% of your zoned time is easy (Z1–Z2). Endurance coaches usually aim for about 80%.</p>
            {/if}
          </article>
          {/if}
          <article class="card pad" class:span-2={!ins.training.zones.slice(1).some((z) => z > 0)}>
            <div class="chart-head"><h3>Latest sessions</h3></div>
            <ul class="recent">
              {#each recentActs as a (a.id)}
                <li>
                  <i style:background={SPORT_COLORS[sportGroup(a.type)]}></i>
                  <span class="r-name">{a.name ?? activityTypeLabel(a.type)}<em>{fmtDayShort(a.day)}</em></span>
                  <span class="r-num">{a.distanceM ? fmtKm(a.distanceM) : fmtHM(a.durationS)}</span>
                </li>
              {/each}
            </ul>
          </article>
        </div>
      </section>
    {/if}

    <!-- ============================ STRENGTH ============================ -->
    {#if strength}
      <section class="block" aria-labelledby="strength-title">
        <div class="block-head row">
          <div>
            <h2 id="strength-title"><Icon name="dumbbell" size={20} /> Strength</h2>
            <p>From your lifting log. Sessions also count in Training above, with a load worked out from your sets rather than heart rate.</p>
          </div>
          <button class="button button--secondary pick" type="button" onclick={() => navigate('lifting')}>Lifting <Icon name="chevron-right" size={16} /></button>
        </div>
        <div class="stats">
          <div class="stat"><span>Sessions</span><b>{strength.sessions}</b></div>
          <div class="stat"><span>Hard sets / week</span><b>{strength.setsPerWeek.toFixed(1)}</b><em>{strength.hardSets} in range</em></div>
          <div class="stat"><span>Volume</span><b>{fmtTonnage(strength.volume)}</b></div>
          <div class="stat"><span>Personal records</span><b>{strength.prs}</b><em>new best e1RM</em></div>
        </div>
        <div class="grid-2">
          {#if strength.lifts.length}
            <article class="card pad">
              <div class="chart-head"><h3>Main lifts</h3><p class="chart-note">Estimated 1RM, first to last session in range.</p></div>
              <ul class="lift-list">
                {#each strength.lifts as l (l.exercise.id)}
                  <li>
                    <span class="ll-name"><b>{l.exercise.name}</b><em>{MUSCLE_LABEL[l.exercise.muscle]} · {STATUS_LABEL[l.status]}</em></span>
                    <Sparkline points={l.spark} width={72} height={26} />
                    <span class="ll-num">
                      <b>{isNum(l.now) ? (l.metric === 'reps' ? `${l.now} reps` : `${Math.round(l.now)} kg`) : '—'}</b>
                      {#if isNum(l.change)}<span class={l.change > 0.5 ? 'good' : l.change < -0.5 ? 'bad' : ''}>{fmtSigned(l.change, 1)}%</span>{/if}
                    </span>
                  </li>
                {/each}
              </ul>
            </article>
          {/if}
          {#if strength.muscles.length}
            <article class="card pad">
              <div class="chart-head"><h3>Weekly sets per muscle</h3><p class="chart-note">Last 4 weeks of the range. Solid: exercises for the muscle; light: lifts that also work it, at half a set each. Shaded: {VOLUME_BAND.lo}–{VOLUME_BAND.hi}.</p></div>
              <ul class="mus-list">
                {#each strength.muscles as m (m.muscle)}
                  <li>
                    <span>{m.label}</span>
                    <span class="mus-bar" aria-hidden="true"><i class="band" style:left="{(VOLUME_BAND.lo / strengthMax) * 100}%" style:width="{((VOLUME_BAND.hi - VOLUME_BAND.lo) / strengthMax) * 100}%"></i><i class="fill ind" style:width="{(m.sets / strengthMax) * 100}%"></i><i class="fill" style:width="{(m.direct / strengthMax) * 100}%"></i></span>
                    <b>{m.sets.toFixed(1)}</b>
                    <span class="sr-only">{m.direct.toFixed(1)} from exercises for this muscle, {(m.sets - m.direct).toFixed(1)} from lifts that also work it</span>
                  </li>
                {/each}
              </ul>
            </article>
          {/if}
        </div>
      </section>
    {/if}

    <!-- ============================ FINDINGS ============================ -->
    {#if ins.findings.length}
      <section class="block" aria-labelledby="findings-title">
        <div class="block-head">
          <h2 id="findings-title"><Icon name="sparkles" size={20} /> What your data says</h2>
          <p>Patterns tested on your own days in this range. Each one only shows when the gap is bigger than day-to-day noise.</p>
        </div>
        <div class="findings" role="list" aria-label="Findings">
          {#each ins.findings as f (f.id)}
            <article class="finding" role="listitem" data-good={f.positive}>
              <div class="f-top">
                <span class="f-icon" aria-hidden="true"><Icon name={CATEGORY[f.category].icon} size={16} /></span>
                <span class="f-cat">{CATEGORY[f.category].label}</span>
                <span class="f-conf" title="Evidence: {f.confidence}">
                  <span class="sr-only">Evidence: {f.confidence}</span>
                  {#each [1, 2, 3] as d (d)}<i class:on={d <= CONF_DOTS[f.confidence]} aria-hidden="true"></i>{/each}
                </span>
              </div>
              <h3>{f.title}</h3>
              <div class="f-delta">
                <b>{findingDelta(f)}</b>
                <span>{FINDING_METRIC[f.id] ?? f.unit}</span>
              </div>
              {#if f.a && f.b}
                {@const pos = dumbbell(f)}
                <div class="dumbbell" aria-hidden="true">
                  <span class="db-track"></span>
                  <span class="db-link" style:left="{Math.min(pos.a, pos.b)}%" style:width="{Math.abs(pos.a - pos.b)}%"></span>
                  <span class="db-dot b" style:left="{pos.b}%"></span>
                  <span class="db-dot a" style:left="{pos.a}%"></span>
                </div>
                <dl class="db-legend">
                  <div class="lead"><dt><i></i>{f.a.label}</dt><dd>{f.format(f.a.value)} <small>· {f.a.n} days</small></dd></div>
                  <div><dt><i></i>{f.b.label}</dt><dd>{f.format(f.b.value)} <small>· {f.b.n} days</small></dd></div>
                </dl>
              {/if}
              <p>{f.body}</p>
            </article>
          {/each}
        </div>
      </section>
    {/if}

    <!-- ============================ ENERGY ============================ -->
    {#if ins.energy}
      <section class="block" aria-labelledby="energy-title">
        <div class="block-head"><h2 id="energy-title">Energy in vs out</h2><p>Your logged meals against the watch’s total burn, on {ins.energy.loggedDays} logged days.</p></div>
        <div class="stats">
          <div class="stat"><span>Eaten / day</span><b>{isNum(ins.energy.avgIntake) ? Math.round(ins.energy.avgIntake).toLocaleString() : '—'}</b><em>kcal</em></div>
          <div class="stat"><span>Burned / day</span><b>{isNum(ins.energy.avgBurn) ? Math.round(ins.energy.avgBurn).toLocaleString() : '—'}</b><em>kcal (watch)</em></div>
          <div class="stat"><span>Balance</span><b>{isNum(ins.energy.balance) ? fmtSigned(ins.energy.balance) : '—'}</b><em>kcal / day</em></div>
          <div class="stat"><span>Scale says</span><b>{isNum(ins.energy.weightChange) ? `${fmtSigned(ins.energy.weightChange, 1)} kg` : '—'}</b><em>{isNum(ins.energy.impliedKg) ? `maths says ${fmtSigned(ins.energy.impliedKg, 1)} kg` : ''}</em></div>
        </div>
        {#if balanceBars.length >= 2}
          <article class="card pad">
            <div class="chart-head">
              <h3>{dailyEnergy ? 'Daily balance' : 'Weekly balance (daily average)'}</h3>
              <ul class="legend"><li><i style:background="var(--viz-surplus)"></i>Ate more than burned</li><li><i style:background="var(--viz-deficit)"></i>Burned more than ate</li></ul>
            </div>
            <BalanceBars label="{dailyEnergy ? 'Daily' : 'Weekly'} calories in minus calories out" bars={balanceBars} {from} to={todayDay} keyDays={dailyEnergy ? 1 : 7} format={(v) => Math.round(v).toLocaleString()} height={200} />
            <p class="chart-note">Only days with meals logged count. Burn is the watch’s total (resting + active).</p>
          </article>
        {/if}
      </section>
    {/if}

    <!-- ============================ RECORDS ============================ -->
    {#if allRecords.length}
      <section class="block" aria-labelledby="records-title">
        <div class="block-head row">
          <h2 id="records-title"><Icon name="award" size={20} /> Personal records</h2>
          <button class="button button--secondary pick" type="button" onclick={() => (pickerOpen = true)}><Icon name="settings" size={16} /> Choose records</button>
        </div>
        {#if records.length}
          <div class="records">
            {#each records as r (r.type)}
              <article class="pr" style:--pr={GROUP_COLOR[r.group]}>
                <div class="pr-top">
                  <span class="pr-icon" aria-hidden="true"><Icon name={GROUP_ICON[r.group]} size={16} /></span>
                  <span class="pr-label">{r.label}</span>
                </div>
                <span class="pr-value">{r.value}</span>
                <div class="pr-meta">
                  {#if r.pace}<span class="pr-pace">{r.pace}</span>{/if}
                  {#if r.achievedAt}<span>{fmtDayShort(r.achievedAt.slice(0, 10))} {r.achievedAt.slice(0, 4)} · {ago(r.achievedAt)}</span>{/if}
                </div>
              </article>
            {/each}
          </div>
        {:else}
          <p class="chart-note">No records selected. Use “Choose records” to pick the ones you care about.</p>
        {/if}
      </section>
      <Sheet open={pickerOpen} title="Personal records" subtitle="Pick the records to show. Saved on this device." onclose={() => (pickerOpen = false)}>
        <div class="picker">
          {#each recordGroups as g (g.group)}
            <fieldset>
              <legend><i style:background={GROUP_COLOR[g.group]}></i>{GROUP_LABEL[g.group]}</legend>
              {#each g.list as r (r.type)}
                <label class="pick-row">
                  <input type="checkbox" checked={chosen.includes(r.type)} onchange={() => toggleRecord(r.type)} />
                  <span class="pick-name">{r.label}</span>
                  <span class="pick-val">{r.value}</span>
                </label>
              {/each}
            </fieldset>
          {/each}
        </div>
        {#snippet actions()}
          <button class="button button--secondary" type="button" onclick={resetRecords}>Defaults</button>
          <button class="button button--primary" type="button" onclick={() => (pickerOpen = false)}>Done</button>
        {/snippet}
      </Sheet>
    {/if}

    {#if watch === 'coros'}
      <p class="chart-note source-note">From your COROS watch, synced every few hours. Manage the connection in <button class="link-button" type="button" onclick={() => navigate('settings')}>Settings</button>.</p>
    {:else}
      <section class="block" aria-label="Import">
        <GarminImportPanel onimported={load} />
        {#if lastImport}
          <p class="chart-note">Last export imported {new Date(lastImport.at).toLocaleDateString()}{lastImport.range ? ` · covers ${fmtDayShort(lastImport.range.from)} ${lastImport.range.from.slice(0, 4)} – ${fmtDayShort(lastImport.range.to)} ${lastImport.range.to.slice(0, 4)}` : ''}. New days arrive through the Garmin sync.</p>
        {/if}
      </section>
    {/if}
  {/if}
</div>

<style>
  .view--insights { gap: var(--space-6); }
  .ins-head { display: flex; align-items: flex-end; justify-content: space-between; gap: var(--space-4); flex-wrap: wrap; }
  .ins-head .view-subtitle { margin-top: var(--space-2); }
  .eyebrow { display: inline-flex; margin: 0 0 var(--space-2); align-items: center; gap: 6px; color: var(--color-accent); font-size: var(--text-xs); font-weight: var(--weight-semibold); letter-spacing: var(--tracking-label); text-transform: uppercase; }
  .range { min-width: 15rem; }
  .card { border: 1px solid var(--color-border); border-radius: var(--radius-card); background: var(--color-surface); box-shadow: var(--shadow-card); }
  .pad { padding: var(--space-5); }
  .skeleton { display: flex; min-height: 14rem; align-items: center; justify-content: center; gap: var(--space-3); color: var(--color-text-muted); }

  /* hero */
  .hero { display: grid; padding: var(--space-6); gap: var(--space-6); overflow: hidden; background:
    radial-gradient(120% 140% at 0% 0%, var(--color-accent-soft) 0%, transparent 55%), var(--color-surface); }
  .hero-main { display: flex; align-items: center; gap: var(--space-6); flex-wrap: wrap; }
  .hero-copy { min-width: 0; flex: 1 1 16rem; }
  .hero-copy h2 { margin: 0 0 var(--space-1); font-size: clamp(1.75rem, 5vw, 2.5rem); font-weight: var(--weight-bold); letter-spacing: -0.04em; line-height: 1.05; }
  .hero-sub { margin: 0 0 var(--space-3); color: var(--color-text-muted); font-size: var(--text-sm); }
  .parts { display: grid; margin: 0; padding: 0; gap: var(--space-2); list-style: none; }
  .parts li { display: grid; align-items: center; grid-template-columns: 4.5rem 7rem 1fr; gap: var(--space-3); font-size: var(--text-sm); }
  .part-bar { height: 6px; border-radius: var(--radius-pill); background: var(--color-surface-sunken); overflow: hidden; }
  .part-bar span { display: block; height: 100%; border-radius: inherit; background: var(--color-accent); }
  .part-label { font-weight: var(--weight-semibold); }
  .part-detail { color: var(--color-text-muted); }
  .vitals { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9.25rem), 1fr)); gap: var(--space-3); }
  .vital { display: flex; min-width: 0; padding: var(--space-3) var(--space-4); flex-direction: column; gap: 2px; border: 1px solid var(--color-border); border-radius: var(--radius-md); background: color-mix(in oklab, var(--color-surface) 80%, transparent); backdrop-filter: blur(6px); }
  .vital-label { color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-medium); }
  .vital-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .vital-value { font-size: var(--text-2xl); font-weight: var(--weight-bold); letter-spacing: -0.03em; }
  .vital-value small { margin-left: 3px; color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-medium); letter-spacing: 0; }
  .delta { font-size: var(--text-xs); color: var(--color-text-muted); }
  .delta.good { color: var(--color-up); }
  .delta.bad { color: var(--color-down); }

  .adv-link { display: flex; width: 100%; padding: var(--space-4) var(--space-5); align-items: center; gap: var(--space-4); border: 1px solid var(--color-border); border-radius: var(--radius-card); background: linear-gradient(120deg, var(--color-accent-soft), var(--color-surface) 65%); box-shadow: var(--shadow-card); color: var(--color-text); text-align: left; transition: border-color var(--duration-fast); }
  .adv-link:hover { border-color: var(--color-accent); }
  .adv-icon { display: grid; width: 2.75rem; height: 2.75rem; flex: 0 0 auto; place-items: center; border-radius: var(--radius-md); background: var(--color-accent); color: var(--color-on-accent); }
  .adv-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 2px; }
  .review-link { position: relative; overflow: hidden; border-color: #24433a; background: radial-gradient(70% 180% at 8% 0%, rgb(123 216 187 / 38%), transparent 60%), radial-gradient(60% 200% at 100% 100%, rgb(167 157 245 / 36%), transparent 62%), #0b120f; color: #edf4ef; }
  .review-link .adv-icon { background: #7bd8bb; color: #09261c; }
  .review-link .adv-copy span { color: #b9c6be; }
  @media (prefers-reduced-motion: no-preference) {
    .review-link::after { position: absolute; inset: 0; background: linear-gradient(105deg, transparent 40%, rgb(255 255 255 / 22%) 50%, transparent 60%); content: ''; transform: translateX(-100%); animation: glint 5s ease-in-out 900ms infinite; pointer-events: none; }
    @keyframes glint { 0% { transform: translateX(-100%); } 28%, 100% { transform: translateX(100%); } }
  }
  .adv-copy b { font-size: var(--text-lg); letter-spacing: -0.01em; }
  .adv-copy span { color: var(--color-text-muted); font-size: var(--text-sm); }

  /* blocks */
  .block { display: flex; flex-direction: column; gap: var(--space-4); }
  .block-head h2 { display: flex; margin: 0; align-items: center; gap: var(--space-2); font-size: var(--text-xl); letter-spacing: -0.02em; }
  .block-head p { margin: var(--space-1) 0 0; color: var(--color-text-muted); font-size: var(--text-sm); }
  .grid-2 { display: grid; gap: var(--space-4); align-items: start; }
  .grid-2 > *, .block > * { min-width: 0; }
  .chart-head { display: flex; margin-bottom: var(--space-3); align-items: baseline; justify-content: space-between; gap: var(--space-2) var(--space-4); flex-wrap: wrap; }
  .chart-head h3 { display: inline-flex; margin: 0; align-items: center; gap: var(--space-2); font-size: var(--text-md); }
  .head-num { font-size: var(--text-xl); font-weight: var(--weight-bold); letter-spacing: -0.02em; }
  .head-num small { color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-medium); letter-spacing: 0; }
  .chart-note { margin: var(--space-2) 0 0; color: var(--color-text-muted); font-size: var(--text-xs); }
  .link-button { padding: 0; border: 0; background: none; color: var(--color-accent); font: inherit; text-decoration: underline; cursor: pointer; }
  .coros-wait { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); }
  .coros-wait p { margin: 0; flex: 1 1 18rem; }
  .source-note { text-align: center; }
  .chart-head .chart-note { margin: 0; }
  h4 { margin: 0 0 var(--space-3); color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-semibold); letter-spacing: var(--tracking-label); text-transform: uppercase; }
  .legend { display: flex; margin: 0; padding: 0; flex-wrap: wrap; gap: var(--space-1) var(--space-3); list-style: none; font-size: var(--text-xs); color: var(--color-text-muted); }
  .legend li { display: inline-flex; align-items: center; gap: 5px; }
  .legend i, .status-legend i, .sport-table i, .recent i { display: inline-block; width: 10px; height: 10px; border-radius: 3px; flex: 0 0 auto; }

  /* findings */
  .findings { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 22rem), 1fr)); gap: var(--space-4); }
  .finding { display: flex; padding: var(--space-5); flex-direction: column; gap: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-card); background: var(--color-surface); box-shadow: var(--shadow-card); }
  .f-top { display: flex; align-items: center; gap: var(--space-2); }
  .f-icon { display: grid; width: 1.9rem; height: 1.9rem; place-items: center; border-radius: 50%; background: var(--color-accent-soft); color: var(--color-accent); }
  .f-cat { color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-semibold); letter-spacing: var(--tracking-label); text-transform: uppercase; }
  .f-conf { display: inline-flex; margin-left: auto; gap: 3px; }
  .f-conf i { width: 7px; height: 7px; border-radius: 50%; background: var(--color-surface-sunken); box-shadow: inset 0 0 0 1px var(--color-border); }
  .f-conf i.on { background: var(--color-accent); box-shadow: none; }
  .finding h3 { margin: 0; font-size: var(--text-lg); letter-spacing: -0.015em; line-height: 1.3; }
  .f-delta { display: flex; align-items: baseline; gap: var(--space-2); flex-wrap: wrap; }
  .f-delta b { font-size: var(--text-2xl); font-weight: var(--weight-bold); letter-spacing: -0.03em; font-variant-numeric: tabular-nums; }
  .finding[data-good='true'] .f-delta b { color: var(--color-up); }
  .finding[data-good='false'] .f-delta b { color: var(--color-text); }
  .f-delta span { color: var(--color-text-muted); font-size: var(--text-sm); }
  .dumbbell { position: relative; height: 18px; }
  .db-track { position: absolute; top: 8px; right: 0; left: 0; height: 2px; border-radius: 2px; background: var(--color-surface-sunken); }
  .db-link { position: absolute; top: 7px; height: 4px; border-radius: 2px; background: color-mix(in oklab, var(--color-accent) 35%, var(--color-surface)); }
  .db-dot { position: absolute; top: 2px; width: 14px; height: 14px; margin-left: -7px; border: 2px solid var(--color-surface); border-radius: 50%; box-shadow: 0 0 0 1px var(--color-border); }
  .db-dot.a { background: var(--color-accent); }
  .db-dot.b { background: var(--color-border-strong); }
  .db-legend { display: grid; margin: 0; grid-template-columns: 1fr 1fr; gap: var(--space-3); }
  .db-legend div { min-width: 0; }
  .db-legend dt { display: flex; align-items: center; gap: 6px; overflow: hidden; color: var(--color-text-muted); font-size: var(--text-xs); text-overflow: ellipsis; white-space: nowrap; }
  .db-legend dt i { width: 8px; height: 8px; flex: 0 0 auto; border-radius: 50%; background: var(--color-border-strong); }
  .db-legend .lead dt i { background: var(--color-accent); }
  .db-legend .lead dt { color: var(--color-text); font-weight: var(--weight-medium); }
  .db-legend dd { margin: 2px 0 0; font-size: var(--text-md); font-weight: var(--weight-semibold); font-variant-numeric: tabular-nums; }
  .db-legend small { color: var(--color-text-subtle); font-size: 0.6875rem; font-weight: var(--weight-regular); }
  .finding p { margin: 0; padding-top: var(--space-3); border-top: 1px solid var(--color-border); color: var(--color-text-muted); font-size: var(--text-sm); line-height: 1.5; }

  /* fitness */
  .kpi-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .kpi-label { display: inline-flex; align-items: center; gap: var(--space-2); color: var(--color-text-muted); font-size: var(--text-sm); font-weight: var(--weight-semibold); }
  .kpi-big { margin: var(--space-2) 0 var(--space-3); font-size: 3.25rem; font-weight: var(--weight-bold); letter-spacing: -0.05em; line-height: 1; }
  .kpi-big small { margin-left: var(--space-2); color: var(--color-text-muted); font-size: var(--text-sm); font-weight: var(--weight-medium); letter-spacing: 0; }
  .kpi-foot { display: flex; margin-top: var(--space-3); flex-wrap: wrap; gap: var(--space-2) var(--space-5); color: var(--color-text-muted); font-size: var(--text-sm); }
  .kpi-foot b { color: var(--color-text); }
  .pill { padding: 2px 9px; border-radius: var(--radius-pill); font-size: var(--text-xs); font-weight: var(--weight-semibold); }
  .pill.good { background: var(--color-up-soft); color: var(--color-up); }
  .pill.bad { background: var(--color-down-soft); color: var(--color-down); }
  .races { display: grid; margin-top: var(--space-3); gap: 0; }
  .race { display: grid; padding: var(--space-3) 0; align-items: center; grid-template-columns: 1fr auto auto auto; gap: var(--space-4); border-top: 1px solid var(--color-border); }
  .race:first-child { border-top: 0; }
  .race-label { color: var(--color-text-muted); font-size: var(--text-sm); }
  .race-time { font-size: var(--text-xl); font-weight: var(--weight-bold); font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
  .race-delta { min-width: 4.5rem; font-size: var(--text-xs); font-weight: var(--weight-semibold); text-align: right; font-variant-numeric: tabular-nums; }
  .race-delta.good { color: var(--color-up); }
  .race-delta.bad { color: var(--color-down); }
  .race-delta.flat { color: var(--color-text-subtle); }
  .status { margin-top: var(--space-4); padding-top: var(--space-4); border-top: 1px solid var(--color-border); }
  .status-head { display: flex; margin-bottom: var(--space-2); justify-content: space-between; color: var(--color-text-muted); font-size: var(--text-sm); }
  .status-head b { color: var(--color-text); }
  .status-strip { display: flex; height: 14px; gap: 2px; }
  .status-strip span { min-width: 2px; flex-basis: 0; border-radius: 3px; }
  .status-legend { display: flex; margin: var(--space-2) 0 0; padding: 0; flex-wrap: wrap; gap: var(--space-1) var(--space-3); list-style: none; color: var(--color-text-muted); font-size: var(--text-xs); }
  .status-legend li { display: inline-flex; align-items: center; gap: 5px; }

  /* stats row */
  .stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
  .stat { display: flex; padding: var(--space-4); flex-direction: column; gap: 2px; border: 1px solid var(--color-border); border-radius: var(--radius-card); background: var(--color-surface); }
  .stat span { color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-medium); }
  .stat b { font-size: var(--text-2xl); font-weight: var(--weight-bold); letter-spacing: -0.03em; }
  .stat em { color: var(--color-text-muted); font-size: var(--text-xs); font-style: normal; }

  /* sleep */
  .sub-grid { display: grid; margin-top: var(--space-5); padding-top: var(--space-5); gap: var(--space-5); border-top: 1px solid var(--color-border); }
  .weekdays { display: grid; height: 7.5rem; grid-template-columns: repeat(7, 1fr); gap: var(--space-2); }
  .wd { display: flex; min-width: 0; align-items: center; flex-direction: column; gap: 3px; }
  .wd-bar { display: flex; width: 100%; max-width: 1.5rem; flex: 1; align-items: flex-end; }
  .wd-bar span { display: block; width: 100%; border-radius: 4px 4px 0 0; background: var(--viz-light); }
  .wd-bar span.weekend { background: var(--viz-deep); }
  .wd-val { font-size: 0.6875rem; font-weight: var(--weight-semibold); font-variant-numeric: tabular-nums; }
  .wd-day { color: var(--color-text-muted); font-size: 0.6875rem; }

  .breakdown { margin-top: var(--space-4); }

  /* training */
  .sport-table { width: 100%; margin-top: var(--space-4); border-collapse: collapse; font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
  .sport-table th, .sport-table td { padding: var(--space-2); border-top: 1px solid var(--color-border); text-align: left; }
  .sport-table thead th { border-top: 0; color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-medium); }
  .sport-table tbody th { display: flex; align-items: center; gap: var(--space-2); font-weight: var(--weight-medium); }
  .sport-table .num { text-align: right; }
  .recent-title { margin-top: var(--space-5); }
  .recent { display: grid; margin: 0; padding: 0; list-style: none; }
  .recent li { display: flex; padding: var(--space-2) 0; align-items: center; gap: var(--space-3); border-top: 1px solid var(--color-border); font-size: var(--text-sm); }
  .recent li:first-child { border-top: 0; }
  .r-name { display: flex; min-width: 0; flex: 1; flex-direction: column; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .r-name em { color: var(--color-text-muted); font-size: var(--text-xs); font-style: normal; }
  .r-num { font-weight: var(--weight-semibold); font-variant-numeric: tabular-nums; }

  /* records */
  .block-head.row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); flex-wrap: wrap; }
  .pick { min-height: 2.5rem; padding: var(--space-2) var(--space-4); font-size: var(--text-sm); }
  .records { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 15rem), 1fr)); gap: var(--space-4); }
  .pr { position: relative; display: flex; padding: var(--space-5); flex-direction: column; gap: var(--space-2); overflow: hidden; border: 1px solid var(--color-border); border-radius: var(--radius-card);
    background: radial-gradient(120% 90% at 100% 0%, color-mix(in oklab, var(--pr) 14%, transparent), transparent 60%), var(--color-surface); box-shadow: var(--shadow-card); }
  .pr::before { position: absolute; top: 0; left: 0; width: 100%; height: 3px; background: var(--pr); content: ''; }
  .pr-top { display: flex; align-items: center; gap: var(--space-2); }
  .pr-icon { display: grid; width: 1.9rem; height: 1.9rem; place-items: center; border-radius: 50%; background: color-mix(in oklab, var(--pr) 16%, var(--color-surface)); color: var(--color-text); }
  .pr-label { font-size: var(--text-sm); font-weight: var(--weight-semibold); }
  .pr-value { font-size: clamp(2rem, 6vw, 2.6rem); font-weight: var(--weight-bold); letter-spacing: -0.04em; line-height: 1.05; font-variant-numeric: tabular-nums; }
  .pr-meta { display: flex; flex-direction: column; gap: 2px; color: var(--color-text-muted); font-size: var(--text-xs); }
  .pr-pace { color: var(--color-text); font-size: var(--text-sm); font-weight: var(--weight-semibold); }
  .picker { display: flex; flex-direction: column; gap: var(--space-5); }
  .picker fieldset { margin: 0; padding: 0; border: 0; }
  .picker legend { display: flex; margin-bottom: var(--space-2); align-items: center; gap: var(--space-2); color: var(--color-text-muted); font-size: var(--text-xs); font-weight: var(--weight-semibold); letter-spacing: var(--tracking-label); text-transform: uppercase; }
  .picker legend i { width: 10px; height: 10px; border-radius: 3px; }
  .pick-row { display: flex; min-height: var(--touch-target); padding: 0 var(--space-2); align-items: center; gap: var(--space-3); border-radius: var(--radius-md); cursor: pointer; }
  .pick-row:hover { background: var(--color-surface-sunken); }
  .pick-row input { width: 1.2rem; height: 1.2rem; accent-color: var(--color-accent); }
  .pick-name { flex: 1; font-weight: var(--weight-medium); }
  .pick-val { color: var(--color-text-muted); font-size: var(--text-sm); font-variant-numeric: tabular-nums; }

  .promise { display: grid; margin: 0; padding: 0; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); gap: var(--space-3); list-style: none; }
  .promise li { display: flex; padding: var(--space-4); align-items: flex-start; gap: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-card); background: var(--color-surface); color: var(--color-text-muted); font-size: var(--text-sm); }
  .promise :global(.icon) { margin-top: 2px; color: var(--color-accent); }
  .promise b { color: var(--color-text); }

  @media (min-width: 43.75rem) {
    .stats { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .sub-grid { grid-template-columns: 1fr 1fr; }
  }
  @media (min-width: 62rem) {
    .grid-2 { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
    .span-2 { grid-column: span 2; }
    .hero { grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr); align-items: center; }
  }
  @media (max-width: 43.7rem) {
    /* Findings become a swipeable row on phones. */
    .findings { display: flex; margin-inline: calc(-1 * var(--space-4)); padding: 0 var(--space-4) var(--space-2); overflow-x: auto; scroll-snap-type: x mandatory; scroll-padding-inline: var(--space-4); scrollbar-width: none; }
    .findings::-webkit-scrollbar { display: none; }
    .finding { flex: 0 0 min(86%, 21rem); scroll-snap-align: start; }
    .vital-row :global(svg) { width: 60px; }
  }
  @media (max-width: 30rem) {
    .hero { padding: var(--space-5); }
    .parts li { grid-template-columns: 3.5rem 1fr; }
    .part-detail { grid-column: 2; }
    .range { width: 100%; min-width: 0; }
    .sport-table .wide { display: none; }
    .race { grid-template-columns: 1fr auto auto; }
    .race :global(svg) { display: none; }
  }
  .lift-list, .mus-list { display: grid; margin: 0; padding: 0; gap: var(--space-3); list-style: none; }
  .lift-list li { display: grid; align-items: center; grid-template-columns: 1fr auto auto; gap: var(--space-3); }
  .ll-name { display: flex; min-width: 0; flex-direction: column; }
  .ll-name em { color: var(--color-text-muted); font-size: var(--text-xs); font-style: normal; }
  .ll-num { display: flex; flex-direction: column; align-items: flex-end; font-variant-numeric: tabular-nums; font-size: var(--text-sm); }
  .ll-num span { color: var(--color-text-muted); font-size: var(--text-xs); }
  .ll-num .good { color: var(--color-up); }
  .ll-num .bad { color: var(--color-down); }
  .mus-list li { display: grid; align-items: center; grid-template-columns: 6rem 1fr 2.5rem; gap: var(--space-3); font-size: var(--text-sm); }
  .mus-list b { text-align: right; font-variant-numeric: tabular-nums; }
  .mus-bar { position: relative; height: 10px; border-radius: var(--radius-pill); background: var(--color-surface-sunken); overflow: hidden; }
  .mus-bar i { position: absolute; top: 0; bottom: 0; left: 0; }
  .mus-bar .band { background: color-mix(in oklab, var(--color-accent) 22%, transparent); }
  .mus-bar .fill { border-radius: inherit; background: var(--color-accent); }
  .mus-bar .fill.ind { background: color-mix(in oklab, var(--color-accent) 50%, var(--color-surface)); }
</style>
