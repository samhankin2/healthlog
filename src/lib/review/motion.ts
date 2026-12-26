/** Scroll-driven motion for the year in review. Everything is skipped under reduced motion. */
import type { Action } from 'svelte/action'
import { prefersReducedMotion } from 'svelte/motion'

/**
 * Adds the class `in` the first time the element scrolls into view, and calls
 * `onshow`. The styles hide `.reveal` only when motion is welcome, so with
 * reduced motion everything is simply there.
 */
export const reveal: Action<Element, (() => void) | undefined> = (node, onshow) => {
  const show = (): void => { node.classList.add('in'); onshow?.() }
  const seen = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return
    seen.disconnect()
    show()
  }, { rootMargin: '0px 0px -10% 0px' })
  seen.observe(node)
  return { destroy: () => seen.disconnect() }
}

/** Calls back whenever the element crosses the middle of the screen. */
export const centred: Action<Element, () => void> = (node, onenter) => {
  const seen = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) onenter()
  }, { rootMargin: '-45% 0px -45% 0px' })
  seen.observe(node)
  return { destroy: () => seen.disconnect() }
}

/** One burst of confetti over the whole screen; cleans up after itself. */
export function confetti(colors: string[]): void {
  if (prefersReducedMotion.current) return
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const w = window.innerWidth
  const h = window.innerHeight
  canvas.width = w * dpr
  canvas.height = h * dpr
  canvas.setAttribute('aria-hidden', 'true')
  Object.assign(canvas.style, { position: 'fixed', inset: '0', width: '100%', height: '100%', pointerEvents: 'none', zIndex: '70' })
  document.body.append(canvas)
  ctx.scale(dpr, dpr)

  // Two cannons, one in each bottom corner, firing up and in.
  const bits = Array.from({ length: 170 }, (_, i) => {
    const left = i % 2 === 0
    const angle = (left ? -1.05 : -2.09) + (Math.random() - 0.5) * 0.7
    const speed = (0.55 + Math.random() * 0.75) * Math.min(1500, h * 1.5)
    return {
      x: left ? -10 : w + 10, y: h * 0.92, vx: Math.cos(angle) * speed * Math.min(1, w / 900 + 0.35), vy: Math.sin(angle) * speed,
      size: 5 + Math.random() * 7, spin: (Math.random() - 0.5) * 14, turn: Math.random() * 6, color: colors[i % colors.length], round: Math.random() < 0.3,
    }
  })
  const LIFE = 3.6
  let last = performance.now()
  const t0 = last
  const frame = (now: number): void => {
    const dt = Math.min(0.04, (now - last) / 1000)
    const age = (now - t0) / 1000
    last = now
    ctx.clearRect(0, 0, w, h)
    ctx.globalAlpha = Math.max(0, Math.min(1, (LIFE - age) / 0.8))
    for (const b of bits) {
      b.vx *= 1 - 1.4 * dt
      b.vy = b.vy * (1 - 1.1 * dt) + 900 * dt
      b.x += b.vx * dt
      b.y += b.vy * dt
      b.turn += b.spin * dt
      ctx.save()
      ctx.translate(b.x, b.y)
      ctx.rotate(b.turn)
      ctx.scale(1, Math.cos(b.turn * 1.7)) // tumbling
      ctx.fillStyle = b.color
      if (b.round) { ctx.beginPath(); ctx.arc(0, 0, b.size / 2, 0, 7); ctx.fill() }
      else ctx.fillRect(-b.size / 2, -b.size / 3.2, b.size, b.size / 1.6)
      ctx.restore()
    }
    if (age < LIFE) requestAnimationFrame(frame)
    else canvas.remove()
  }
  requestAnimationFrame(frame)
}
