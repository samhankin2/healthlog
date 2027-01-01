/**
 * MCP connector endpoint — SPEC §6 "MCP connector".
 *
 *   POST /api/mcp   JSON-RPC 2.0 (MCP Streamable HTTP, stateless, JSON replies)
 *   GET/DELETE      405: no server-initiated stream, no sessions
 *
 * Auth is any HealthLog bearer token; the connector gets one through OAuth
 * (server/lib/oauth.js). Without one: 401 with a WWW-Authenticate header that
 * points at the protected-resource metadata, which is how a client discovers
 * where to sign in.
 *
 * A tool call runs the real route handler in-process with the caller's token
 * (makeCaller), so the tools cannot drift from the API the app uses.
 */
import { Readable } from 'node:stream'
import { getDb } from '../db.js'
import { bearerToken, sessionUser } from '../auth.js'
import { readJsonBody, sendJson, toErrorResponse } from '../lib/http.js'
import { MCP_PATH, publicBase } from '../lib/oauth.js'
import { INSTRUCTIONS, TOOLS, ToolError } from '../lib/mcpTools.js'

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'healthlog', title: 'HealthLog', version: '1.0' }
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]))

/** A minimal response object that collects what a route handler writes. */
function captureResponse() {
  const chunks = []
  return {
    statusCode: 200,
    headersSent: false,
    setHeader() {},
    getHeader() {},
    writeHead(status) {
      this.statusCode = status
      this.headersSent = true
      return this
    },
    write(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk))
      return true
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk))
      this.headersSent = true
    },
    on() {},
    body() {
      return Buffer.concat(chunks).toString('utf8')
    },
  }
}

/** `call(method, path, { query, body })` -> the route's JSON payload; throws ToolError on 4xx/5xx. */
export function makeCaller(router, outer) {
  return async function call(method, path, { query, body } = {}) {
    const url = new URL(path, 'http://internal')
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
    const match = router.match(method, url.pathname)
    if (!match?.handler) throw new ToolError(`No route for ${method} ${url.pathname}`)

    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.url = url.pathname + url.search
    req.socket = outer.socket
    req.headers = {
      host: outer.headers.host,
      authorization: outer.headers.authorization,
      'content-type': 'application/json',
      'user-agent': outer.headers['user-agent'],
      ...(outer.headers['x-forwarded-for'] ? { 'x-forwarded-for': outer.headers['x-forwarded-for'] } : {}),
      ...(outer.headers['x-forwarded-proto'] ? { 'x-forwarded-proto': outer.headers['x-forwarded-proto'] } : {}),
    }
    const res = captureResponse()
    try {
      await match.handler({ req, res, params: match.params, query: url.searchParams, pathname: url.pathname })
    } catch (err) {
      const { status, message } = toErrorResponse(err)
      if (status >= 500) console.error(`[mcp] ${method} ${url.pathname} failed:`, err)
      throw new ToolError(status >= 500 ? 'HealthLog hit a server error doing that.' : message)
    }
    let json = null
    try {
      json = JSON.parse(res.body())
    } catch {
      throw new ToolError(`Unexpected reply from ${method} ${url.pathname}`)
    }
    if (res.statusCode >= 400 || json?.ok === false) throw new ToolError(json?.error || `HTTP ${res.statusCode}`)
    if (json && typeof json === 'object') delete json.ok
    return json
  }
}

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result })
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

/** Check required arguments and basic types against the tool's schema. */
function argumentProblem(tool, args) {
  const schema = tool.inputSchema
  for (const key of schema.required || []) {
    if (args[key] === undefined || args[key] === null || args[key] === '') return `${key} is required`
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = schema.properties?.[key]
    if (!prop) return `Unknown argument: ${key}`
    if (value === undefined || value === null) continue
    const t = prop.type
    if (t === 'string' && typeof value !== 'string') return `${key} must be a string`
    if ((t === 'number' || t === 'integer') && (typeof value !== 'number' || !Number.isFinite(value))) return `${key} must be a number`
    if (t === 'integer' && !Number.isInteger(value)) return `${key} must be a whole number`
    if (t === 'boolean' && typeof value !== 'boolean') return `${key} must be true or false`
    if (t === 'array' && !Array.isArray(value)) return `${key} must be a list`
    if (prop.enum && !prop.enum.includes(value)) return `${key} must be one of ${prop.enum.join(', ')}`
    if (prop.pattern && typeof value === 'string' && !new RegExp(prop.pattern).test(value)) return `${key} must look like YYYY-MM-DD`
  }
  return null
}

async function callTool(params, call) {
  const tool = TOOL_BY_NAME.get(params?.name)
  if (!tool) return { error: [-32602, `Unknown tool: ${params?.name}`] }
  const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
  const problem = argumentProblem(tool, args)
  if (problem) return { result: { content: [{ type: 'text', text: problem }], isError: true } }
  try {
    const { image, ...out } = (await tool.run(args, call)) ?? {}
    // A route's `image` ({ mimeType, data: base64 }) goes as a picture Claude can look at, not as text.
    return { result: { content: [{ type: 'text', text: JSON.stringify(out) }, ...(image ? [{ type: 'image', ...image }] : [])] } }
  } catch (err) {
    if (err instanceof ToolError) return { result: { content: [{ type: 'text', text: err.message }], isError: true } }
    console.error(`[mcp] tool ${tool.name} failed:`, err)
    return { result: { content: [{ type: 'text', text: 'HealthLog hit a server error doing that.' }], isError: true } }
  }
}

async function handleMessage(msg, call) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg?.id, -32600, 'Invalid request')
  }
  const isNotification = msg.id === undefined || msg.id === null
  if (isNotification) return null // notifications/initialized, notifications/cancelled, ...

  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion
      return rpcResult(msg.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return rpcResult(msg.id, {})
    case 'tools/list':
      return rpcResult(msg.id, {
        tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations: { title, ...annotations } })),
      })
    case 'tools/call': {
      const { result, error } = await callTool(msg.params, call)
      return error ? rpcError(msg.id, error[0], error[1]) : rpcResult(msg.id, result)
    }
    case 'resources/list':
      return rpcResult(msg.id, { resources: [] })
    case 'prompts/list':
      return rpcResult(msg.id, { prompts: [] })
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`)
  }
}

function unauthorized(req, res) {
  const metadata = `${publicBase(req)}/.well-known/oauth-protected-resource${MCP_PATH}`
  sendJson(res, 401, rpcError(null, -32001, 'Sign in to HealthLog first'), {
    'www-authenticate': `Bearer resource_metadata="${metadata}"`,
  })
}

export function registerMcpRoutes(router) {
  router.post(MCP_PATH, async ({ req, res }) => {
    const user = sessionUser(getDb(), bearerToken(req.headers.authorization))
    if (!user) return unauthorized(req, res)

    let body
    try {
      body = await readJsonBody(req)
    } catch {
      return sendJson(res, 400, rpcError(null, -32700, 'Parse error'))
    }
    const call = makeCaller(router, req)
    const batch = Array.isArray(body) ? body : null
    const replies = (await Promise.all((batch ?? [body]).map((m) => handleMessage(m, call)))).filter(Boolean)
    if (replies.length === 0) {
      res.writeHead(202, { 'content-length': '0' })
      return res.end()
    }
    sendJson(res, 200, batch ? replies : replies[0])
  })

  const notAllowed = ({ res }) => sendJson(res, 405, rpcError(null, -32000, 'Use POST'), { allow: 'POST' })
  router.get(MCP_PATH, notAllowed)
  router.delete(MCP_PATH, notAllowed)
}
