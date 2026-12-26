<script lang="ts">
  import { isNum } from '../insights'
  import { barPath, linear, linePath } from '../viz/scale'
  import { reveal } from './motion'
  import type { MonthPanel } from '../yearReview'

  interface Props {
    panel: MonthPanel
    color: string
    /** The month being read; every panel follows it. */
    hover: number | null
    onhover: (month: number | null) => void
  }
  let { panel, color, hover, onhover }: Props = $props()

  const NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
  let width = $state(0)
  const H = 120
  const TOP = 20
  const BASE = H - 20
  const slot = $derived(width / 12)
  const known = $derived(panel.values.filter(isNum))
  const y = $derived.by(() => {
    const hi = Math.max(...known)
    const lo = Math.min(...known)
    if (panel.kind === 'bar') return linear([0, hi || 1], [BASE, TOP])
    // Never zoom in past `minSpan`: a flat year has to look flat.
    const slack = Math.max(0, (panel.minSpan ?? 1) - (hi - lo)) / 2
    // The low month is labelled below its dot, so leave that line of text clear.
    return linear([lo - slack, hi + slack], [BASE - 20, TOP])
  })
  const points = $derived(panel.values.map((v, i) => ({ i, v, x: slot * (i + 0.5), y: isNum(v) ? y(v) : null })))
  /** Label the ends of the range only: the peak, and for a level the low too. */
  const marked = $derived.by(() => {
    const hi = panel.values.indexOf(Math.max(...known))
    const lo = panel.values.indexOf(Math.min(...known))
    return panel.kind === 'bar' || hi === lo ? [hi] : [hi, lo]
  })
  const value = $derived(hover === null ? null : panel.values[hover])

  function onmove(e: PointerEvent): void {
    const box = (e.currentTarget as Element).getBoundingClientRect()
    onhover(Math.max(0, Math.min(11, Math.floor((e.clientX - box.left) / slot))))
  }
  function onkey(e: KeyboardEvent): void {
    const cur = hover ?? 11
    if (e.key === 'ArrowRight') onhover(hover === null ? 0 : Math.min(11, cur + 1))
    else if (e.key === 'ArrowLeft') onhover(Math.max(0, cur - 1))
    else if (e.key === 'Home') onhover(0)
    else if (e.key === 'End') onhover(11)
    else if (e.key === 'Escape') { onhover(null); return }
    else return
    e.preventDefault()
  }
</script>

<article class="panel reveal" use:reveal>
  <header>
    <h3>{panel.label}</h3>
    <p>
      {#if hover === null}<b>{panel.format(panel.year)}</b> {panel.yearLabel}
      {:else}<b>{isNum(value) ? panel.format(value) : '—'}</b> {NAMES[hover]}{/if}
    </p>
  </header>
  <div class="plot" bind:clientWidth={width}>
    {#if width > 0}
      <svg
        {width} height={H} role="slider" tabindex="0"
        aria-label="{panel.label} by month. Use the arrow keys to read each month."
        aria-valuemin={1} aria-valuemax={12} aria-valuenow={(hover ?? 11) + 1}
        aria-valuetext={hover === null ? `${panel.format(panel.year)} ${panel.yearLabel}` : `${NAMES[hover]}: ${isNum(value) ? panel.format(value) : 'not enough data'}`}
        onpointermove={onmove} onpointerdown={onmove} onpointerleave={() => onhover(null)} onkeydown={onkey} onblur={() => onhover(null)}
      >
        {#if hover !== null}<rect class="band" x={slot * hover} y="0" width={slot} height={BASE} rx="6" />{/if}
        <line class="base" x1="0" x2={width} y1={BASE} y2={BASE} />
        {#if panel.kind === 'bar'}
          {#each points as p (p.i)}
            {#if p.y !== null && p.y < BASE}
              <path class="mark bar" d={barPath(p.x - Math.min(9, slot * 0.34), p.y, Math.min(18, slot * 0.68), BASE - p.y)} fill={color} style:--at="{p.i * 55}ms" />
            {/if}
          {/each}
        {:else}
          <path class="thread" d={linePath(points)} stroke={color} />
          {#each points as p (p.i)}
            {#if p.y !== null}<circle class="mark dot" cx={p.x} cy={p.y} r="4.5" fill={color} style:--at="{250 + p.i * 55}ms" />{/if}
          {/each}
        {/if}
        {#each hover === null ? marked : [] as i (i)}
          {@const p = points[i]}
          {#if p && p.y !== null && isNum(p.v)}
            {@const under = panel.kind === 'dot' && i === marked[1]}
            <text class="mark peak" x={Math.min(Math.max(p.x, 24), width - 24)} y={under ? p.y + 16 : p.y - 8} text-anchor="middle" style:--at="{700 + i * 55}ms">{panel.format(p.v)}</text>
          {/if}
        {/each}
        {#each NAMES as name, i (name)}
          <text class="tick" class:on={hover === i} x={slot * (i + 0.5)} y={H - 5} text-anchor="middle">{name[0]}</text>
        {/each}
      </svg>
    {/if}
  </div>
</article>

<style>
  .panel { min-width: 0; }
  header { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-3); }
  h3 { margin: 0; font-size: var(--text-md); font-weight: var(--weight-semibold); }
  p { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); white-space: nowrap; }
  p b { color: var(--color-text); font-size: var(--text-lg); font-weight: var(--weight-bold); font-variant-numeric: tabular-nums; }
  .plot { width: 100%; margin-top: var(--space-2); touch-action: pan-y; }
  svg { display: block; border-radius: var(--radius-sm); outline: none; }
  svg:focus-visible { box-shadow: var(--focus-ring); }
  .band { fill: rgb(255 255 255 / 8%); }
  .base { stroke: var(--viz-grid); }
  .thread { fill: none; stroke-width: 2; opacity: 0.45; stroke-linejoin: round; stroke-linecap: round; }
  .dot { stroke: var(--color-bg); stroke-width: 2; }
  .peak { fill: var(--color-text); font-size: 0.6875rem; font-weight: 600; font-variant-numeric: tabular-nums; }
  .tick { fill: var(--viz-axis); font-size: 0.6875rem; }
  .tick.on { fill: var(--color-text); font-weight: 700; }

  @media (prefers-reduced-motion: no-preference) {
    .mark { transform-box: fill-box; }
    .bar { transform-origin: 50% 100%; }
    .dot { transform-origin: center; }
    .panel:not(:global(.in)) :is(.mark, .thread) { opacity: 0; }
    .panel:global(.in) .bar { animation: rise 760ms cubic-bezier(0.2, 1.5, 0.4, 1) var(--at) backwards; }
    .panel:global(.in) .dot { animation: pop 520ms cubic-bezier(0.2, 2, 0.4, 1) var(--at) backwards; }
    .panel:global(.in) .thread { animation: wipe 1000ms ease-out 200ms backwards; }
    .panel:global(.in) .peak { animation: show 400ms ease-out var(--at) backwards; }
    @keyframes rise { from { transform: scaleY(0); } }
    @keyframes pop { from { transform: scale(0); } }
    @keyframes wipe { from { clip-path: inset(-10px 100% -10px 0); } to { clip-path: inset(-10px -10px -10px 0); } }
    @keyframes show { from { opacity: 0; } }
  }
</style>
