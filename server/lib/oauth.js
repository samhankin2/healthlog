/**
 * OAuth 2.1 for the MCP connector — SPEC §5 "MCP connector".
 *
 * Just enough of an authorization server for Claude (and any MCP client) to
 * sign in to a HealthLog account: protected-resource + authorization-server
 * metadata, open dynamic client registration (public clients only), the
 * authorization-code grant with PKCE S256, and rotating refresh tokens.
 *
 * Access tokens are ordinary `sessions` rows (user_agent `mcp:<client name>`),
 * so every existing route accepts them unchanged. Codes and refresh tokens are
 * stored as sha256 hashes, like sessions.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { hashToken } from '../auth.js'

export const ACCESS_TTL_DAYS = 30
export const REFRESH_TTL_DAYS = 90
const CODE_TTL_MS = 5 * 60 * 1000
export const MCP_PATH = '/api/mcp'

export class OAuthError extends Error {
  /** @param {string} error RFC 6749 error code  @param {string} description  @param {number} status */
  constructor(error, description, status = 400) {
    super(description)
    this.error = error
    this.description = description
    this.status = status
  }
}

function sqlTime(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
}

const HOST_RE = /^[a-z0-9.-]+(:\d{1,5})?$|^\[[0-9a-f:.]+\](:\d{1,5})?$/i

/** This server's public origin as the caller reached it (Caddy sets X-Forwarded-Proto). */
export function publicBase(req) {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/+$/, '')
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket?.encrypted ? 'https' : 'http')
  const host = String(req.headers.host || '').trim()
  if (!HOST_RE.test(host) || !['http', 'https'].includes(proto)) return 'http://127.0.0.1'
  return `${proto}://${host}`
}

/** RFC 9728 protected-resource metadata for the MCP endpoint. */
export function resourceMetadata(base) {
  return {
    resource: `${base}${MCP_PATH}`,
    authorization_servers: [base],
    bearer_methods_supported: ['header'],
    resource_name: 'HealthLog',
  }
}

/** RFC 8414 authorization-server metadata. */
export function serverMetadata(base) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/api/oauth/authorize`,
    token_endpoint: `${base}/api/oauth/token`,
    registration_endpoint: `${base}/api/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['healthlog'],
  }
}

/* ------------------------------------------------------------------ */
/* Clients                                                             */
/* ------------------------------------------------------------------ */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** A redirect URI we accept: https anywhere, http only to this machine. No fragments. */
function validRedirect(uri) {
  if (typeof uri !== 'string' || uri.length > 500) return false
  let u
  try {
    u = new URL(uri)
  } catch {
    return false
  }
  if (u.hash) return false
  if (u.protocol === 'https:') return true
  return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname)
}

/** Dynamic client registration (RFC 7591), public clients only. */
export function registerClient(db, body) {
  const uris = body?.redirect_uris
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(validRedirect)) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be 1-10 https URLs (or http on localhost)')
  }
  const method = body.token_endpoint_auth_method ?? 'none'
  if (method !== 'none') throw new OAuthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") are supported')
  const name = typeof body.client_name === 'string' ? body.client_name.trim().slice(0, 100) || null : null

  // Registration is open, so drop clients that never finished signing in.
  db.prepare(
    `DELETE FROM oauth_clients WHERE created_at < datetime('now', '-1 day')
       AND id NOT IN (SELECT client_id FROM oauth_refresh_tokens)`,
  ).run()

  const id = randomUUID()
  db.prepare('INSERT INTO oauth_clients (id, name, redirect_uris) VALUES (?, ?, ?)').run(id, name, JSON.stringify(uris))
  return {
    client_id: id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name ?? undefined,
    redirect_uris: uris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }
}

export function findClient(db, id) {
  if (typeof id !== 'string' || !id) return null
  const row = db.prepare('SELECT * FROM oauth_clients WHERE id = ?').get(id)
  if (!row) return null
  let uris = []
  try {
    uris = JSON.parse(row.redirect_uris)
  } catch {
    uris = []
  }
  return { id: row.id, name: row.name, redirectUris: uris }
}

/**
 * Check an authorization request. Errors that make the redirect untrustworthy
 * (unknown client, unregistered redirect_uri) come back as `fatal` and must be
 * shown on the page; the rest are sent back to the client in the redirect.
 */
export function checkAuthorizeRequest(db, p) {
  const client = findClient(db, p.client_id)
  if (!client) return { fatal: 'This app is not registered with HealthLog. Remove the connector and add it again.' }
  const redirectUri = String(p.redirect_uri || '')
  if (!client.redirectUris.includes(redirectUri)) return { fatal: 'The sign-in link has a return address this app did not register.' }
  const state = p.state == null ? null : String(p.state)
  if (p.response_type !== 'code') return { client, redirectUri, state, error: 'unsupported_response_type' }
  const challenge = String(p.code_challenge || '')
  if (p.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return { client, redirectUri, state, error: 'invalid_request', description: 'PKCE with S256 is required' }
  }
  return { client, redirectUri, state, codeChallenge: challenge }
}

/** Build the redirect back to the client. */
export function redirectWith(redirectUri, params, base) {
  const u = new URL(redirectUri)
  for (const [k, v] of Object.entries({ ...params, iss: base })) if (v != null) u.searchParams.set(k, String(v))
  return u.toString()
}

/* ------------------------------------------------------------------ */
/* Codes and tokens                                                    */
/* ------------------------------------------------------------------ */

export function issueCode(db, { clientId, userId, redirectUri, codeChallenge }) {
  const code = randomBytes(32).toString('base64url')
  db.prepare("DELETE FROM oauth_codes WHERE expires_at < datetime('now', '-1 day')").run()
  db.prepare(
    'INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(hashToken(code), clientId, userId, redirectUri, codeChallenge, sqlTime(Date.now() + CODE_TTL_MS))
  return code
}

function issueTokens(db, client, userId) {
  const access = randomBytes(32).toString('base64url')
  const refresh = randomBytes(32).toString('base64url')
  const sessionId = randomUUID()
  const label = `mcp:${client.name || 'client'}`.slice(0, 120)
  db.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)').run(
    sessionId,
    userId,
    hashToken(access),
    sqlTime(Date.now() + ACCESS_TTL_DAYS * 86400000),
    label,
  )
  db.prepare('INSERT INTO oauth_refresh_tokens (token_hash, client_id, user_id, session_id, expires_at) VALUES (?, ?, ?, ?, ?)').run(
    hashToken(refresh),
    client.id,
    userId,
    sessionId,
    sqlTime(Date.now() + REFRESH_TTL_DAYS * 86400000),
  )
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_DAYS * 86400,
    refresh_token: refresh,
    scope: 'healthlog',
  }
}

function pkceOk(verifier, challenge) {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false
  return createHash('sha256').update(verifier).digest('base64url') === challenge
}

/** Token endpoint: `authorization_code` and `refresh_token` grants. */
export function tokenGrant(db, p) {
  const client = findClient(db, p.client_id)
  if (!client) throw new OAuthError('invalid_client', 'Unknown client', 401)

  if (p.grant_type === 'authorization_code') {
    const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(hashToken(String(p.code || '')))
    if (!row || row.client_id !== client.id) throw new OAuthError('invalid_grant', 'Unknown authorization code')
    // Single use: claim it before anything else so a replay cannot race us.
    const claimed = db
      .prepare("UPDATE oauth_codes SET used_at = datetime('now') WHERE code_hash = ? AND used_at IS NULL AND expires_at > datetime('now')")
      .run(row.code_hash)
    if (claimed.changes !== 1) throw new OAuthError('invalid_grant', 'Authorization code expired or already used')
    if (String(p.redirect_uri || '') !== row.redirect_uri) throw new OAuthError('invalid_grant', 'redirect_uri does not match')
    if (!pkceOk(p.code_verifier, row.code_challenge)) throw new OAuthError('invalid_grant', 'PKCE verification failed')
    const user = db.prepare('SELECT id FROM users WHERE id = ? AND disabled_at IS NULL').get(row.user_id)
    if (!user) throw new OAuthError('invalid_grant', 'Account unavailable')
    return issueTokens(db, client, user.id)
  }

  if (p.grant_type === 'refresh_token') {
    const hash = hashToken(String(p.refresh_token || ''))
    const row = db.prepare("SELECT * FROM oauth_refresh_tokens WHERE token_hash = ? AND expires_at > datetime('now')").get(hash)
    if (!row || row.client_id !== client.id) throw new OAuthError('invalid_grant', 'Refresh token expired or revoked')
    const user = db.prepare('SELECT id FROM users WHERE id = ? AND disabled_at IS NULL').get(row.user_id)
    if (!user) throw new OAuthError('invalid_grant', 'Account unavailable')
    // Rotate: the old refresh token and the access token it came with both end.
    db.prepare('DELETE FROM oauth_refresh_tokens WHERE token_hash = ?').run(hash)
    if (row.session_id) db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id)
    return issueTokens(db, client, user.id)
  }

  throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token')
}

/** Sign every MCP client out of an account (admin CLI). Returns the number of sessions ended. */
export function revokeMcpAccess(db, userId) {
  db.prepare('DELETE FROM oauth_refresh_tokens WHERE user_id = ?').run(userId)
  return db.prepare("DELETE FROM sessions WHERE user_id = ? AND user_agent LIKE 'mcp:%'").run(userId).changes
}
