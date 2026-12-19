let started = false

/** Register the production worker without making offline support a boot dependency. */
export function registerServiceWorker(): void {
  if (started || !import.meta.env.PROD || !('serviceWorker' in navigator)) return
  started = true
  const register = (): void => {
    const url = new URL(`${import.meta.env.BASE_URL}sw.js`, window.location.href)
    navigator.serviceWorker.register(url.href).catch((error: unknown) => {
      console.warn('[healthlog] Offline support could not be started.', error)
    })
  }
  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
  watchForNewBuild()
}

/** The hashed entry script this page booted from, e.g. ./assets/index-T5kPPoSb.js. */
function entryScript(html: string): string | null {
  const match = /<script\b[^>]*type="module"[^>]*\bsrc="([^"]+)"/i.exec(html)
  return match ? new URL(match[1]!, window.location.href).pathname : null
}

/**
 * A home-screen app on iOS resumes instead of reloading, so it can keep running
 * an old build for days. When the app comes back after a while, fetch
 * index.html and reload if it now points at a different entry script — unless
 * the person is typing, so nothing they entered is lost.
 */
function watchForNewBuild(): void {
  const current = entryScript(document.documentElement.outerHTML)
  if (!current) return
  let hiddenAt = 0
  let checking = false
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now()
      return
    }
    if (checking || Date.now() - hiddenAt < 60_000) return
    checking = true
    fetch(new URL('index.html', window.location.href), { cache: 'no-store' })
      .then((response) => (response.ok ? response.text() : null))
      .then((html) => {
        const latest = html ? entryScript(html) : null
        const typing = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement
        if (latest && latest !== current && !typing) window.location.reload()
      })
      .catch(() => {})
      .finally(() => {
        checking = false
      })
  })
}
