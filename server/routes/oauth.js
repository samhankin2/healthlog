/**
 * OAuth routes for the MCP connector — SPEC §5 "MCP connector".
 *
 *   POST /api/oauth/register    dynamic client registration (JSON)
 *   GET  /api/oauth/authorize   the HealthLog sign-in page
 *   POST /api/oauth/authorize   sign in -> 302 back to the client with a code
 *   POST /api/oauth/token       code / refresh token -> tokens
 *
 * The metadata documents live under /.well-known/ (server/index.js).
 * The page is plain HTML on purpose: Caddy sends `default-src 'none'` for this
 * host, so no style or script would load anyway, and a form still works.
 */
import { getDb, ensureProfile } from '../db.js'
import { findUserByEmail, verifyPassword } from '../auth.js'
import { HttpError, sendJson } from '../lib/http.js'
import { Limiter, clientIp, loginByIp, loginFailsByAccount } from '../lib/ratelimit.js'
import {
  OAuthError,
  checkAuthorizeRequest,
  issueCode,
  publicBase,
  redirectWith,
  registerClient,
  tokenGrant,
} from '../lib/oauth.js'

const registerByIp = new Limiter({ max: 20, windowMs: 60 * 60 * 1000 })

/** Read a form-encoded or JSON body (64 KiB max) into a plain object of strings. */
function readParams(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new HttpError(400, 'Request body too large'))
        req.resume()
        return
      }
      chunks.push(c)
    })
    req.on('error', reject)
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const type = String(req.headers['content-type'] || '')
      if (type.includes('application/json')) {
        try {
          const v = raw.trim() ? JSON.parse(raw) : {}
          resolve(v && typeof v === 'object' ? v : {})
        } catch {
          reject(new OAuthError('invalid_request', 'Invalid JSON body'))
        }
        return
      }
      resolve(Object.fromEntries(new URLSearchParams(raw)))
    })
  })
}

function sendOAuthError(res, err) {
  sendJson(res, err.status || 400, { error: err.error, error_description: err.description })
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

function sendHtml(res, status, body) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in - HealthLog</title></head>
<body>${body}</body></html>`
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(Buffer.byteLength(html)),
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  })
  res.end(html)
}

function redirect(res, location) {
  res.writeHead(302, { location, 'cache-control': 'no-store', 'content-length': '0' })
  res.end()
}

const PASS_THROUGH = ['client_id', 'redirect_uri', 'response_type', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource']

function signInPage(res, status, p, check, error = '') {
  const hidden = PASS_THROUGH.filter((k) => p[k] != null)
    .map((k) => `<input type="hidden" name="${k}" value="${esc(p[k])}">`)
    .join('\n')
  const who = check.client.name ? `<strong>${esc(check.client.name)}</strong>` : 'An app'
  const host = new URL(check.redirectUri).host
  sendHtml(
    res,
    status,
    `<main>
<h1>HealthLog</h1>
<p>${who} wants to use your HealthLog account: read and change your meals, weight, meal plan and shopping list, and read your lifting and Garmin activity.</p>
<p>After you sign in you go back to <strong>${esc(host)}</strong>. Only continue if you started this from Claude.</p>
${error ? `<p role="alert"><strong>${esc(error)}</strong></p>` : ''}
<form method="post" action="authorize">
${hidden}
<p><label>Email<br><input type="email" name="email" autocomplete="username" required value="${esc(p.email || '')}"></label></p>
<p><label>Password<br><input type="password" name="password" autocomplete="current-password" required></label></p>
<p><button type="submit" name="decision" value="allow">Sign in and allow</button>
<button type="submit" name="decision" value="deny" formnovalidate>Cancel</button></p>
</form>
</main>`,
  )
}

function fatalPage(res, message) {
  sendHtml(res, 400, `<main><h1>HealthLog</h1><p role="alert">${esc(message)}</p></main>`)
}

export function registerOAuthRoutes(router) {
  router.post('/api/oauth/register', async ({ req, res }) => {
    try {
      registerByIp.consume(`ip:${clientIp(req)}`)
    } catch (err) {
      return sendJson(res, 429, { error: 'too_many_requests', error_description: err.message }, { 'retry-after': String(err.retryAfter || 60) })
    }
    try {
      const body = await readParams(req)
      sendJson(res, 201, registerClient(getDb(), body))
    } catch (err) {
      if (err instanceof OAuthError) return sendOAuthError(res, err)
      throw err
    }
  })

  router.get('/api/oauth/authorize', async ({ req, res, query }) => {
    const p = Object.fromEntries(query)
    const check = checkAuthorizeRequest(getDb(), p)
    if (check.fatal) return fatalPage(res, check.fatal)
    if (check.error) {
      return redirect(res, redirectWith(check.redirectUri, { error: check.error, error_description: check.description, state: check.state }, publicBase(req)))
    }
    signInPage(res, 200, p, check)
  })

  router.post('/api/oauth/authorize', async ({ req, res }) => {
    const db = getDb()
    const p = await readParams(req)
    const check = checkAuthorizeRequest(db, p)
    if (check.fatal) return fatalPage(res, check.fatal)
    const base = publicBase(req)
    if (check.error) {
      return redirect(res, redirectWith(check.redirectUri, { error: check.error, error_description: check.description, state: check.state }, base))
    }
    if (p.decision === 'deny') {
      return redirect(res, redirectWith(check.redirectUri, { error: 'access_denied', state: check.state }, base))
    }

    // Same limits and checks as POST /api/auth/login, before scrypt.
    const email = String(p.email ?? '').trim()
    const password = String(p.password ?? '')
    if (!email || !password) return signInPage(res, 400, p, check, 'Enter your email and password.')
    const accountKey = `acct:${email.toLowerCase()}`
    try {
      loginByIp.consume(`ip:${clientIp(req)}`)
      loginFailsByAccount.check(accountKey)
    } catch (err) {
      return signInPage(res, 429, p, check, err.message)
    }
    const user = findUserByEmail(db, email)
    const ok = user ? verifyPassword(password, user.password_hash) : verifyPassword(password, 'scrypt$00$00')
    if (!user || !ok) {
      loginFailsByAccount.hit(accountKey)
      return signInPage(res, 401, p, check, 'Email or password is incorrect.')
    }
    loginFailsByAccount.reset(accountKey)
    if (user.disabled_at) return signInPage(res, 401, p, check, 'This account is disabled.')

    ensureProfile(db, user.id)
    const code = issueCode(db, { clientId: check.client.id, userId: user.id, redirectUri: check.redirectUri, codeChallenge: check.codeChallenge })
    redirect(res, redirectWith(check.redirectUri, { code, state: check.state }, base))
  })

  router.post('/api/oauth/token', async ({ req, res }) => {
    try {
      const p = await readParams(req)
      sendJson(res, 200, tokenGrant(getDb(), p), { pragma: 'no-cache' })
    } catch (err) {
      if (err instanceof OAuthError) return sendOAuthError(res, err)
      throw err
    }
  })
}
