<script lang="ts">
  import { platesFor } from '../yearReview'
  import { reveal } from './motion'

  interface Props { weightKg: number; label: string }
  let { weightKg, label }: Props = $props()

  const PLATE: Record<number, { h: number; w: number; color: string }> = {
    25: { h: 158, w: 20, color: '#c9473c' }, 20: { h: 158, w: 17, color: '#3b79c9' }, 15: { h: 136, w: 15, color: '#d6a525' },
    10: { h: 112, w: 13, color: '#3f9f65' }, 5: { h: 86, w: 11, color: '#e6ebe8' }, 2.5: { h: 66, w: 9, color: '#5b6660' }, 1.25: { h: 50, w: 8, color: '#a9b4ae' },
  }
  const CY = 90
  const SLEEVE = 195
  const plates = $derived.by(() => {
    let x = SLEEVE - 3
    return (platesFor(weightKg) ?? []).map((kg, i) => {
      const p = PLATE[kg]
      x -= p.w + 2
      return { kg, i, x, ...p }
    })
  })
</script>

{#if plates.length}
  <svg class="bar reveal" use:reveal viewBox="0 0 640 180" role="img" aria-label="A barbell loaded to {label}: on each side {plates.map((p) => `${p.kg} kg`).join(', ')}.">
    <g class="lift">
      <rect x="0" y={CY - 7} width="640" height="14" rx="4" fill="#8d9892" />
      <rect x={SLEEVE} y={CY - 4.5} width={640 - SLEEVE * 2} height="9" fill="#c3ccc7" />
      {#each [false, true] as right (right)}
        <g transform={right ? 'translate(640 0) scale(-1 1)' : undefined}>
          <rect x={SLEEVE - 3} y={CY - 15} width="9" height="30" rx="2" fill="#c3ccc7" />
          {#each plates as p (p.i)}
            <g class="plate" style:--at="{250 + p.i * 190}ms">
              <rect x={p.x} y={CY - p.h / 2} width={p.w} height={p.h} rx="4" fill={p.color} />
              <rect x={p.x + 2} y={CY - p.h / 2 + 6} width="2" height={p.h - 12} rx="1" fill="#fff" opacity="0.28" />
            </g>
          {/each}
        </g>
      {/each}
    </g>
  </svg>
{/if}

<style>
  .bar { display: block; width: 100%; max-width: 40rem; overflow: visible; }
  @media (prefers-reduced-motion: no-preference) {
    .bar:not(:global(.in)) .plate { opacity: 0; }
    .bar:global(.in) .plate { animation: slide 620ms cubic-bezier(0.25, 1.25, 0.45, 1) var(--at) backwards; }
    .bar:global(.in) .lift { animation: heave 1100ms cubic-bezier(0.3, 0, 0.2, 1) 1700ms; }
    @keyframes slide { from { opacity: 0; transform: translateX(-210px); } 30% { opacity: 1; } }
    @keyframes heave { 45% { transform: translateY(-20px); } 72% { transform: translateY(5px); } 86% { transform: translateY(-3px); } }
  }
</style>
