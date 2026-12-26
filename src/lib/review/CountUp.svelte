<script lang="ts">
  import { onDestroy } from 'svelte'
  import { prefersReducedMotion } from 'svelte/motion'
  import { reveal } from './motion'

  interface Props {
    value: number
    format: (v: number) => string
    ms?: number
    delay?: number
  }
  let { value, format, ms = 1600, delay = 0 }: Props = $props()

  /** 0 → 1. Screen readers always get the finished number. */
  let t = $state(prefersReducedMotion.current ? 1 : 0)
  let raf = 0
  function run(): void {
    if (t === 1) return
    const t0 = performance.now() + delay
    const step = (now: number): void => {
      const p = Math.max(0, Math.min(1, (now - t0) / ms))
      t = p === 1 ? 1 : 1 - (1 - p) ** 4
      if (p < 1) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
  }
  onDestroy(() => cancelAnimationFrame(raf))
</script>

<span class="count" use:reveal={run}>
  <span class="sr-only">{format(value)}</span>
  <!-- The finished text holds the width, so nothing beside it moves while it counts. -->
  <span class="hold" aria-hidden="true">{format(value)}</span>
  <span class="live" aria-hidden="true">{format(t === 1 ? value : value * t)}</span>
</span>

<style>
  .count { position: relative; display: inline-grid; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .hold, .live { grid-area: 1 / 1; }
  .hold { visibility: hidden; }
</style>
