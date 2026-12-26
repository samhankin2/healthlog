<script lang="ts">
  import { dayNum, fmtClockMin, fmtHM, isNum } from '../insights'
  import { dayTicks, fmtDayLong, linear } from '../viz/scale'
  import { reveal } from './motion'
  import type { NightStar } from '../yearReview'

  interface Props { stars: NightStar[]; from: string; to: string }
  let { stars, from, to }: Props = $props()

  let width = $state(0)
  let hover = $state<number | null>(null)
  const height = $derived(width < 560 ? 250 : 320)
  const PAD = { top: 18, right: 10, bottom: 28, left: 46 }

  /** Bedtimes are minutes after noon; the odd all-nighter is held at the edge rather than squashing the rest. */
  const domain = $derived.by((): [number, number] => {
    const v = stars.map((s) => s.bed).sort((a, b) => a - b)
    const at = (p: number): number => v[Math.min(v.length - 1, Math.floor(p * v.length))]
    const lo = Math.floor((at(0.02) - 10) / 60) * 60
    const hi = Math.ceil((at(0.98) + 10) / 60) * 60
    return [lo, Math.max(hi, lo + 120)]
  })
  const hours = $derived.by(() => {
    const step = domain[1] - domain[0] > 300 ? 120 : 60
    const out: number[] = []
    for (let m = domain[0]; m <= domain[1]; m += step) out.push(m)
    return out
  })
  const x = $derived(linear([dayNum(from), Math.max(dayNum(to), dayNum(from) + 1)], [PAD.left + 6, Math.max(PAD.left + 7, width - PAD.right)]))
  const y = $derived(linear(domain, [PAD.top, height - PAD.bottom]))
  const cut = $derived.by(() => {
    const v = stars.map((s) => s.score).filter(isNum).sort((a, b) => a - b)
    return { lo: v[0] ?? 0, hi: v[v.length - 1] ?? 1, bright: v.length >= 20 ? v[Math.floor(v.length * 0.9)] : Infinity }
  })
  const placed = $derived(stars.map((s, i) => {
    const q = isNum(s.score) && cut.hi > cut.lo ? (s.score - cut.lo) / (cut.hi - cut.lo) : 0.4
    return { s, i, q, x: x(dayNum(s.day)), y: y(Math.max(domain[0], Math.min(domain[1], s.bed))), r: 0.9 + q * q * 2.4, bright: isNum(s.score) && s.score >= cut.bright }
  }))
  const scored = $derived(stars.some((s) => isNum(s.score)))
  /** A four-pointed star of radius r. */
  const spark = (cx: number, cy: number, r: number): string => {
    const k = r * 0.22
    return `M${cx},${cy - r}L${cx + k},${cy - k}L${cx + r},${cy}L${cx + k},${cy + k}L${cx},${cy + r}L${cx - k},${cy + k}L${cx - r},${cy}L${cx - k},${cy - k}Z`
  }

  function onmove(e: PointerEvent): void {
    const box = (e.currentTarget as Element).getBoundingClientRect()
    const px = e.clientX - box.left
    const py = e.clientY - box.top
    let best = Infinity
    let at: number | null = null
    for (const p of placed) {
      const d = Math.hypot(p.x - px, (p.y - py) * 0.6)
      if (d < best) { best = d; at = p.i }
    }
    hover = best < 44 ? at : null
  }
  function onkey(e: KeyboardEvent): void {
    const last = stars.length - 1
    const cur = hover ?? last
    if (e.key === 'ArrowRight') hover = Math.min(last, cur + 1)
    else if (e.key === 'ArrowLeft') hover = Math.max(0, cur - 1)
    else if (e.key === 'Home') hover = 0
    else if (e.key === 'End') hover = last
    else if (e.key === 'Escape') { hover = null; return }
    else return
    e.preventDefault()
  }
  const describe = (s: NightStar): string =>
    [`asleep at ${fmtClockMin(s.bed + 720)}`, isNum(s.durationS) ? fmtHM(s.durationS) : '', isNum(s.score) ? `score ${s.score}` : ''].filter(Boolean).join(', ')
  const read = $derived(stars[hover ?? stars.length - 1])
  const hp = $derived(hover !== null ? placed[hover] : null)
</script>

<div class="sky reveal" use:reveal bind:clientWidth={width} style:height="{height}px">
  {#if width > 0}
    <svg
      {width} {height} role="slider" tabindex="0"
      aria-label="Every night as a star, by date and bedtime. Use the arrow keys to read each night."
      aria-valuemin={0} aria-valuemax={stars.length - 1} aria-valuenow={hover ?? stars.length - 1}
      aria-valuetext="{fmtDayLong(read.day)}: {describe(read)}"
      onpointermove={onmove} onpointerdown={onmove} onpointerleave={() => (hover = null)} onkeydown={onkey} onblur={() => (hover = null)}
    >
      {#each hours as m (m)}
        <line class="grid" x1={PAD.left} x2={width - PAD.right} y1={y(m)} y2={y(m)} />
        <text class="tick" x={PAD.left - 8} y={y(m)} dy="0.32em" text-anchor="end">{fmtClockMin(m + 720)}</text>
      {/each}
      {#each dayTicks(from, to, width < 560 ? 4 : 8) as t (t.day)}
        <text class="tick" x={x(dayNum(t.day))} y={height - 8} text-anchor="middle">{t.label}</text>
      {/each}
      {#each placed as p (p.s.day)}
        <g class="star" style:--at="{Math.round((p.x / width) * 1600)}ms">
          {#if p.bright}
            <path class="twinkle" d={spark(p.x, p.y, p.r * 2.5)} style:--beat="{2.4 + (p.i % 7) * 0.45}s" />
          {:else}
            <circle cx={p.x} cy={p.y} r={p.r} opacity={0.5 + p.q * 0.5} />
          {/if}
        </g>
      {/each}
      {#if hp}<circle class="ring" cx={hp.x} cy={hp.y} r="9" />{/if}
    </svg>
    {#if hp}
      <div class="tip" style:left="{Math.min(Math.max(hp.x, 96), width - 96)}px" style:top="{hp.y > height / 2 ? hp.y - 66 : hp.y + 16}px" role="status">
        <span>{fmtDayLong(hp.s.day)}</span><b>{describe(hp.s)}</b>
      </div>
    {/if}
  {/if}
</div>
<p class="key">Each star is a night. Higher is an earlier bedtime{scored ? ', bigger is a better sleep score' : ''}.</p>

<style>
  .sky { position: relative; width: 100%; touch-action: pan-y; }
  svg { display: block; border-radius: var(--radius-sm); outline: none; }
  svg:focus-visible { box-shadow: var(--focus-ring); }
  .grid { stroke: var(--viz-grid); }
  .tick { fill: var(--viz-axis); font-size: 0.6875rem; font-variant-numeric: tabular-nums; }
  circle, path { fill: #ded9ff; }
  .twinkle { fill: #fff; filter: drop-shadow(0 0 5px rgb(190 180 255 / 90%)); }
  .ring { fill: none; stroke: #fff; stroke-width: 1.5; }
  .tip { position: absolute; z-index: 2; display: grid; padding: var(--space-2) var(--space-3); gap: 1px; transform: translateX(-50%); border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-surface-raised); font-size: var(--text-xs); white-space: nowrap; pointer-events: none; }
  .tip span { color: var(--color-text-muted); }
  .tip b { font-weight: var(--weight-semibold); }
  .key { margin: var(--space-2) 0 0; color: var(--color-text-muted); font-size: var(--text-sm); }

  @media (prefers-reduced-motion: no-preference) {
    .star { transform-box: fill-box; transform-origin: center; }
    .sky:not(:global(.in)) .star { opacity: 0; }
    .sky:global(.in) .star { animation: ignite 900ms cubic-bezier(0.2, 1.4, 0.4, 1) var(--at) backwards; }
    .twinkle { animation: twinkle var(--beat) ease-in-out infinite alternate; }
    @keyframes ignite { from { opacity: 0; transform: scale(4); } }
    @keyframes twinkle { from { opacity: 1; } to { opacity: 0.35; } }
  }
</style>
