<script lang="ts">
  import Icon from './Icon.svelte'
  import { actions, app } from '../state.svelte'
  import { fmtShort } from '../format'
  import { showToast } from '../toast.svelte'

  const xmas = $derived(app.profile?.xmas)
  let busy = $state(false)

  async function toggle(): Promise<void> {
    if (!xmas || busy) return
    busy = true
    const on = !xmas.on
    try {
      await actions.updateProfile({ xmasMode: on })
      await actions.loadDashboard()
      showToast(on ? 'Christmas mode is on.' : 'Christmas mode is off.', 'success')
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : 'Could not change Christmas mode.', 'error')
    } finally {
      busy = false
    }
  }
</script>

{#if xmas}
  <section class="metric-card settings-card" aria-labelledby="xmas-mode-title">
    <div class="metric-card-header">
      <div class="metric-card-heading"><span class="metric-card-icon"><Icon name="tree" size={20} /></span><h2 class="metric-card-title" id="xmas-mode-title">Christmas mode</h2></div>
      <span class="badge" data-tone={xmas.on ? 'accent' : undefined}>{xmas.on ? 'On' : 'Off'}</span>
    </div>
    <div class="metric-card-content">
      <p class="card-note">From {fmtShort(xmas.from)} to {fmtShort(xmas.to)} nothing can be logged, and those days don’t count towards any averages, streaks, targets or insights. Leave it on afterwards to keep them out. Anything already logged is kept, and counts again if you turn this off.</p>
      <button class="button {xmas.on ? 'button--secondary' : 'button--primary'}" type="button" disabled={busy} onclick={toggle}>{xmas.on ? 'Turn off' : 'Turn on Christmas mode'}</button>
    </div>
  </section>
{/if}

<style>
  .settings-card { min-width: 0; }
  .card-note { margin: 0 0 var(--space-4); color: var(--color-text-muted); font-size: var(--text-sm); }
</style>
