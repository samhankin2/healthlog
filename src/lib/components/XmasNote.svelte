<script lang="ts">
  import Icon from './Icon.svelte'
  import { app } from '../state.svelte'
  import { addDays, fmtShort, fmtWithDay } from '../format'

  interface Props {
    /** The whole-page version, shown in place of the food journal. */
    full?: boolean
  }
  let { full = false }: Props = $props()

  const xmas = $derived(app.profile?.xmas)
  const back = $derived(xmas ? fmtWithDay(addDays(xmas.to, 1)) : '')
</script>

{#if xmas && full}
  <section class="view xmas-page" aria-labelledby="xmas-title">
    <span class="xmas-tree"><Icon name="tree" size={56} /></span>
    <h1 class="view-title" id="xmas-title">Merry Christmas</h1>
    <p>Nothing to log. {fmtShort(xmas.from)} to {fmtShort(xmas.to)} won’t count towards your averages, streaks or targets.</p>
    <p><strong>Logging is back on {back}.</strong></p>
    <a href="#/settings">Christmas mode settings</a>
  </section>
{:else if xmas}
  <p class="xmas-banner" role="status">
    <Icon name="tree" size={20} />
    <span><strong>Christmas mode.</strong> Logging is off until {back}, and these days don’t count.</span>
  </p>
{/if}

<style>
  .xmas-page {
    min-height: calc(100dvh - 5rem);
    align-items: center;
    justify-content: center;
    text-align: center;
  }

  .xmas-page p {
    max-width: 26rem;
    margin: 0;
    color: var(--color-text-muted);
  }

  .xmas-page strong {
    color: var(--color-text);
  }

  .xmas-page a {
    display: inline-flex;
    min-height: var(--touch-target);
    align-items: center;
    color: var(--color-accent);
    font-size: var(--text-sm);
  }

  .xmas-tree {
    display: grid;
    width: 6.5rem;
    height: 6.5rem;
    place-items: center;
    border-radius: 50%;
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  .xmas-banner {
    display: flex;
    width: min(100% - 2 * var(--space-4), var(--content-wide) - 2 * var(--space-4));
    margin: var(--space-3) auto 0;
    padding: var(--space-3) var(--space-4);
    align-items: center;
    gap: var(--space-3);
    border-radius: var(--radius-card);
    background: var(--color-accent-soft);
    font-size: var(--text-sm);
  }

  .xmas-banner > :global(.icon) {
    flex: 0 0 auto;
    color: var(--color-accent);
  }
</style>
