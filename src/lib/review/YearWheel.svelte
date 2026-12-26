<script lang="ts">
  import type { Snippet } from 'svelte'
  import { fmtDayLong } from '../viz/scale'
  import type { WheelDay } from '../yearReview'
  import { SPORT_COLORS } from './colors'

  interface Props {
    days: WheelDay[]
    kind: 'training' | 'logged'
    active: number
    /** What sits in the middle. */
    children?: Snippet
  }
  let { days, kind, active, children }: Props = $props()

  const C = 200
  const INNER = 96
  const OUTER = 190
  const SWEEP_MS = 2600
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

  let hover = $state<number | null>(null)
  const covered = $derived(Math.max(1, days.filter((d) => !d.future).length))
  const deg = $derived(360 / days.length)
  const longest = $derived(Math.max(1, ...days.map((d) => d.minutes)))
  /** Square-root scale: one all-day hike must not flatten every ordinary session. */
  function length(d: WheelDay): number {
    if (!d.active) return d.future ? 2 : 3.5
    if (kind === 'logged') return 34
    return 12 + (OUTER - INNER - 12) * Math.sqrt(d.minutes / longest)
  }
  const spokes = $derived(days.map((d, i) => ({
    d, i, h: length(d), angle: i * deg,
    color: d.active ? (d.sport ? SPORT_COLORS[d.sport] : 'var(--color-accent)') : 'var(--rev-rest)',
  })))
  const months = $derived(MONTHS.map((label, m) => {
    const first = days.findIndex((d) => +d.day.slice(5, 7) === m + 1)
    const count = days.filter((d) => +d.day.slice(5, 7) === m + 1).length
    const a = ((first + count / 2) * deg - 90) * (Math.PI / 180)
    return { label, x: C + Math.cos(a) * (INNER - 13), y: C + Math.sin(a) * (INNER - 13) }
  }))

  function onmove(e: PointerEvent): void {
    const box = (e.currentTarget as Element).getBoundingClientRect()
    const x = e.clientX - box.left - box.width / 2
    const y = e.clientY - box.top - box.height / 2
    if (Math.hypot(x, y) < box.width * 0.17) { hover = null; return }
    const a = (Math.atan2(y, x) * 180) / Math.PI + 90
    hover = Math.min(covered - 1, Math.floor(((a + 360) % 360) / deg))
  }
  function onkey(e: KeyboardEvent): void {
    const cur = hover ?? covered - 1
    const step: Record<string, number> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 30, PageDown: -30 }
    if (e.key in step) hover = Math.max(0, Math.min(covered - 1, cur + step[e.key]))
    else if (e.key === 'Home') hover = 0
    else if (e.key === 'End') hover = covered - 1
    else if (e.key === 'Escape') { hover = null; return }
    else return
    e.preventDefault()
  }
  /** A mouse hovers; a finger touches. */
  const verb = window.matchMedia('(hover: hover)').matches ? 'Hover over' : 'Touch'
  const noun = $derived(kind === 'training' ? 'days trained' : 'days logged')
  const read = $derived(days[hover ?? covered - 1])
</script>

<div class="wheel" style:--sweep="{SWEEP_MS}ms" style:--turn="{covered * deg}deg">
  <div class="disc">
    <div class="radar" aria-hidden="true"></div>
    <svg
      viewBox="0 0 400 400"
      role="slider"
      tabindex="0"
      aria-label="The year as a wheel, one line per day: {active} {noun}. Use the arrow keys to read each day."
      aria-valuemin={0}
      aria-valuemax={covered - 1}
      aria-valuenow={hover ?? covered - 1}
      aria-valuetext={read ? `${fmtDayLong(read.day)}: ${read.detail}` : 'No data'}
      onpointermove={onmove}
      onpointerdown={onmove}
      onpointerleave={() => (hover = null)}
      onkeydown={onkey}
      onblur={() => (hover = null)}
    >
      {#each spokes as s (s.d.day)}
        <g transform="rotate({s.angle} {C} {C})">
          <rect
            class="spoke"
            class:on={hover === s.i}
            class:dim={hover !== null && hover !== s.i}
            class:future={s.d.future}
            x={C - 0.6} y={C - INNER - s.h} width="1.25" height={s.h} rx="0.6"
            fill={s.color}
            style:--at="{Math.round((Math.min(s.i, covered) / covered) * SWEEP_MS)}ms"
          />
        </g>
      {/each}
      {#each months as m (m.label)}
        <text class="month" x={m.x} y={m.y} dy="0.35em" text-anchor="middle">{m.label}</text>
      {/each}
    </svg>
    <div class="middle">{@render children?.()}</div>
  </div>
  <p class="read" role="status">
    {#if hover !== null && read}<b>{fmtDayLong(read.day)}</b> {read.detail}{:else}{active.toLocaleString()} {noun}. {verb} the wheel to read a day.{/if}
  </p>
</div>

<style>
  .wheel { width: 100%; max-width: 38rem; margin-inline: auto; container-type: inline-size; }
  .disc { position: relative; aspect-ratio: 1; }
  svg { position: relative; display: block; width: 100%; height: 100%; overflow: visible; border-radius: 50%; outline: none; touch-action: pan-y; cursor: crosshair; }
  svg:focus-visible { box-shadow: var(--focus-ring); }
  .spoke { transition: opacity 160ms; }
  .spoke.dim { opacity: 0.45; }
  .spoke.on { fill: #fff; opacity: 1; stroke: #fff; stroke-width: 1.5; }
  .spoke.future { opacity: 0.45; }
  .month { fill: var(--color-text-subtle); font-size: 9px; font-weight: 600; }
  .middle { position: absolute; inset: 31%; display: grid; place-content: center; text-align: center; pointer-events: none; }
  .read { min-height: 2.8em; margin: var(--space-3) auto 0; color: var(--color-text-muted); font-size: var(--text-sm); text-align: center; text-wrap: balance; }
  .read b { color: var(--color-text); font-weight: var(--weight-semibold); }
  .radar { display: none; }

  @media (prefers-reduced-motion: no-preference) {
    .spoke { transform-box: fill-box; transform-origin: 50% 100%; animation: shoot 620ms cubic-bezier(0.2, 1.7, 0.4, 1) var(--at) backwards; }
    @keyframes shoot { from { transform: scaleY(0); } }
    /* The hand that sweeps the year, leaving the days standing behind it. */
    .radar {
      position: absolute; inset: 0; display: block; border-radius: 50%; opacity: 0;
      background: conic-gradient(from 0deg, transparent 68%, color-mix(in srgb, var(--color-accent) 55%, transparent) 99.4%, #fff 100%);
      mask: radial-gradient(closest-side, transparent 47%, #000 48% 96%, transparent 97%);
      animation: sweep var(--sweep) linear forwards, fade calc(var(--sweep) + 500ms) ease-out;
    }
    @keyframes sweep { from { transform: rotate(0deg); } to { transform: rotate(var(--turn)); } }
    @keyframes fade { 0%, 80% { opacity: 1; } 100% { opacity: 0; } }
  }
</style>
