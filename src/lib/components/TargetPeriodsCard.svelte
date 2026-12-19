<script lang="ts">
  /**
   * Dated calorie targets (SPEC §6 "Target periods"): a target for a date range
   * that leaves history and the everyday target alone.
   */
  import { onMount } from 'svelte'
  import Icon from './Icon.svelte'
  import { api } from '../api'
  import { actions, app } from '../state.svelte'
  import { addDays, fmtNumber, fmtShort, fromDateInputValue, toDateInputValue, today } from '../format'
  import { showToast } from '../toast.svelte'
  import type { TargetPeriod, TargetPeriodInput } from '../types'

  const todayDay = today()
  let periods = $state<TargetPeriod[]>([])
  let loaded = $state(false)
  let busy = $state(false)
  let error = $state('')
  let adding = $state(false)
  let confirmDelete = $state<string | null>(null)

  let start = $state(toDateInputValue(todayDay))
  let end = $state(toDateInputValue(addDays(todayDay, 27)))
  let noEnd = $state(false)
  let kcal = $state<string | number>('')
  let protein = $state<string | number>('')
  let carbs = $state<string | number>('')
  let fat = $state<string | number>('')
  let note = $state('')

  const sorted = $derived([...periods].sort((a, b) => b.startDate.localeCompare(a.startDate)))

  function status(p: TargetPeriod): { label: string; tone: string } {
    if (p.startDate > todayDay) return { label: 'Upcoming', tone: 'neutral' }
    if (p.endDate !== null && p.endDate < todayDay) return { label: 'Ended', tone: 'neutral' }
    return { label: 'Active', tone: 'success' }
  }

  function range(p: TargetPeriod): string {
    return p.endDate ? `${fmtShort(p.startDate)} – ${fmtShort(p.endDate)}` : `From ${fmtShort(p.startDate)}, no end`
  }

  function macros(p: TargetPeriod): string {
    const bits = [
      p.proteinG !== null ? `P ${p.proteinG} g` : null,
      p.carbG !== null ? `C ${p.carbG} g` : null,
      p.fatG !== null ? `F ${p.fatG} g` : null,
    ].filter(Boolean)
    return bits.length ? bits.join(' · ') : 'Macros from your profile'
  }

  /** Whole number in range, null when blank, undefined when invalid. */
  function grams(value: string | number): number | null | undefined {
    const text = String(value ?? '').trim()
    if (!text) return null
    const n = Number(text)
    return Number.isInteger(n) && n >= 0 && n <= 2000 ? n : undefined
  }

  async function load(): Promise<void> {
    try {
      periods = (await api.getTargetPeriods()).periods
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not load your dated targets.'
    } finally {
      loaded = true
    }
  }

  onMount(() => {
    void load()
  })

  /** Charts and the dashboard read targets from the dashboard payload, so refresh it. */
  async function refreshDashboard(): Promise<void> {
    await actions.loadDashboard(app.profile?.chartWindowDays ?? undefined).catch(() => {})
  }

  function openForm(): void {
    adding = true
    error = ''
    if (!String(kcal).trim() && app.profile?.kcalTarget) kcal = app.profile.kcalTarget
    // Start where the latest period leaves off, so the default never overlaps one.
    const lastEnd = periods.reduce<string | null>((max, p) => (p.endDate === null ? '9999-12-31' : max === null || p.endDate > max ? p.endDate : max), null)
    const first = lastEnd && lastEnd !== '9999-12-31' && lastEnd >= todayDay ? addDays(lastEnd, 1) : todayDay
    start = toDateInputValue(first)
    end = toDateInputValue(addDays(first, 27))
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (busy) return
    const startDate = fromDateInputValue(start)
    const endDate = noEnd ? null : fromDateInputValue(end)
    const kcalTarget = Number(String(kcal).trim())
    const [proteinG, carbG, fatG] = [grams(protein), grams(carbs), grams(fat)]
    if (!startDate) return void (error = 'Pick the first day the target applies.')
    if (!noEnd && !endDate) return void (error = 'Pick the last day, or tick “No end date”.')
    if (endDate && endDate < startDate) return void (error = 'The last day cannot be before the first.')
    if (!Number.isInteger(kcalTarget) || kcalTarget <= 0 || kcalTarget > 20000) return void (error = 'Enter a whole-number calorie target.')
    if ([proteinG, carbG, fatG].includes(undefined)) return void (error = 'Macros must be whole grams between 0 and 2000, or blank.')

    const input: TargetPeriodInput = { startDate, endDate, kcalTarget, proteinG: proteinG ?? null, carbG: carbG ?? null, fatG: fatG ?? null, note: note.trim() || null }
    busy = true
    error = ''
    try {
      const { period } = await api.createTargetPeriod(input)
      periods = [...periods, period]
      adding = false
      kcal = protein = carbs = fat = ''
      note = ''
      await refreshDashboard()
      showToast(`${fmtNumber(period.kcalTarget, 0)} kcal target set for ${range(period).toLowerCase()}`, 'success')
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not save that target.'
    } finally {
      busy = false
    }
  }

  async function remove(p: TargetPeriod): Promise<void> {
    if (busy) return
    if (confirmDelete !== p.id) {
      confirmDelete = p.id
      return
    }
    busy = true
    try {
      await api.deleteTargetPeriod(p.id)
      periods = periods.filter((x) => x.id !== p.id)
      confirmDelete = null
      await refreshDashboard()
      showToast('Dated target removed', 'success')
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : 'Could not remove that target.', 'error')
    } finally {
      busy = false
    }
  }

  async function endToday(p: TargetPeriod): Promise<void> {
    if (busy) return
    busy = true
    try {
      const last = addDays(todayDay, -1) < p.startDate ? todayDay : addDays(todayDay, -1)
      const { period } = await api.updateTargetPeriod(p.id, { endDate: last })
      periods = periods.map((x) => (x.id === p.id ? period : x))
      await refreshDashboard()
      showToast(`Target now ends ${fmtShort(last)}`, 'success')
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : 'Could not end that target.', 'error')
    } finally {
      busy = false
    }
  }
</script>

<div class="periods">
  {#if loaded && sorted.length === 0 && !adding}
    <p class="periods-empty">No dated targets. Every day uses the calorie target above.</p>
  {/if}

  {#if sorted.length > 0}
    <ul class="period-list" aria-label="Dated calorie targets">
      {#each sorted as p (p.id)}
        {@const s = status(p)}
        <li class="period-row">
          <div class="period-main">
            <p class="period-head"><strong>{fmtNumber(p.kcalTarget, 0)} kcal</strong> <span class="badge" data-tone={s.tone}>{s.label}</span></p>
            <p class="period-sub">{range(p)}{p.note ? ` · ${p.note}` : ''}</p>
            <p class="period-sub">{macros(p)}</p>
          </div>
          <div class="period-actions">
            {#if s.label === 'Active'}
              <button class="button button--secondary period-button" type="button" disabled={busy} onclick={() => endToday(p)}>End now</button>
            {/if}
            <button
              class="button period-button"
              class:button--danger={confirmDelete === p.id}
              class:button--secondary={confirmDelete !== p.id}
              type="button"
              disabled={busy}
              aria-label={confirmDelete === p.id ? `Confirm deleting the ${p.kcalTarget} kcal target` : `Delete the ${p.kcalTarget} kcal target`}
              onclick={() => remove(p)}
            >
              {#if confirmDelete === p.id}Delete?{:else}<Icon name="trash" size={16} />{/if}
            </button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}

  {#if adding}
    <form class="period-form" onsubmit={save} novalidate>
      <div class="period-grid">
        <div class="field"><label class="field-label" for="period-start">First day</label><input class="field-input" id="period-start" type="date" bind:value={start} disabled={busy} /></div>
        <div class="field">
          <label class="field-label" for="period-end">Last day</label>
          <input class="field-input" id="period-end" type="date" bind:value={end} min={start} disabled={busy || noEnd} />
          <label class="period-check"><input type="checkbox" bind:checked={noEnd} disabled={busy} /> No end date</label>
        </div>
        <div class="field"><label class="field-label" for="period-kcal">Calorie target</label><div class="field-with-unit"><input class="field-input" id="period-kcal" type="number" inputmode="numeric" min="1" max="20000" step="1" bind:value={kcal} disabled={busy} /><span class="field-unit">kcal</span></div></div>
      </div>
      <fieldset class="period-macros" disabled={busy}>
        <legend>Macros for this period <span>(blank = your profile's)</span></legend>
        <div class="period-grid">
          <div class="field"><label class="field-label" for="period-protein">Protein</label><div class="field-with-unit"><input class="field-input" id="period-protein" type="number" inputmode="numeric" min="0" max="2000" step="1" placeholder={app.profile?.proteinG?.toString() ?? ''} bind:value={protein} /><span class="field-unit">g</span></div></div>
          <div class="field"><label class="field-label" for="period-carbs">Carbs</label><div class="field-with-unit"><input class="field-input" id="period-carbs" type="number" inputmode="numeric" min="0" max="2000" step="1" placeholder={app.profile?.carbG?.toString() ?? ''} bind:value={carbs} /><span class="field-unit">g</span></div></div>
          <div class="field"><label class="field-label" for="period-fat">Fat</label><div class="field-with-unit"><input class="field-input" id="period-fat" type="number" inputmode="numeric" min="0" max="2000" step="1" placeholder={app.profile?.fatG?.toString() ?? ''} bind:value={fat} /><span class="field-unit">g</span></div></div>
        </div>
      </fieldset>
      <div class="field"><label class="field-label" for="period-note">Note (optional)</label><input class="field-input" id="period-note" type="text" maxlength="200" placeholder="Summer cut" bind:value={note} disabled={busy} /></div>
      {#if error}<p class="field-error" role="alert">{error}</p>{/if}
      <div class="period-actions">
        <button class="button button--secondary" type="button" disabled={busy} onclick={() => { adding = false; error = '' }}>Cancel</button>
        <button class="button button--primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save dated target'}</button>
      </div>
    </form>
  {:else}
    {#if error}<p class="field-error" role="alert">{error}</p>{/if}
    <button class="button button--secondary add-period" type="button" onclick={openForm}><Icon name="plus" size={17} /> Add a dated target</button>
  {/if}
</div>

<style>
  .periods { display: flex; min-width: 0; flex-direction: column; gap: var(--space-3); }
  .periods-empty { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); }
  .period-list { display: flex; margin: 0; padding: 0; flex-direction: column; gap: var(--space-2); list-style: none; }
  .period-row {
    display: flex;
    padding: var(--space-3);
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md, 0.75rem);
  }
  .period-main { min-width: 0; }
  .period-head { display: flex; margin: 0; align-items: center; gap: var(--space-2); font-variant-numeric: tabular-nums; }
  .period-sub { margin: 0; color: var(--color-text-muted); font-size: var(--text-sm); overflow-wrap: anywhere; }
  .period-actions { display: flex; flex: 0 0 auto; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); }
  .period-button { min-height: var(--touch-target); padding: var(--space-2) var(--space-3); }
  .period-form { display: flex; min-width: 0; flex-direction: column; gap: var(--space-3); }
  .period-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: var(--space-3); }
  .period-macros { margin: 0; padding: 0; border: 0; min-width: 0; }
  .period-macros legend { margin-bottom: var(--space-2); font-size: var(--text-sm); font-weight: var(--weight-medium); }
  .period-macros legend span { color: var(--color-text-muted); font-weight: normal; }
  .period-check { display: inline-flex; margin-top: var(--space-2); align-items: center; gap: var(--space-2); font-size: var(--text-sm); }
  .add-period { align-self: flex-start; }
</style>
