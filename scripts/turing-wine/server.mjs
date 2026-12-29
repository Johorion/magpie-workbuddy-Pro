import http from "node:http"
import crypto from "node:crypto"
import { getTuringToken, getTuringStatus } from "./turing-token.mjs"

const PORT = Number(process.env.PORT || 4618)
const KEY = (process.env.WORKBUDDY_TURING_KEY || "").trim()
const TOKEN_TTL_MS = 240000
const TOKEN_TIMEOUT_MS = Number(process.env.TOKEN_TIMEOUT_MS || 12000)
// turing-token.mjs refreshes its cache at 4 min. We serve the previous token
// (still well inside upstream ~5 min validity) while a refresh is in flight,
// so a slow Wine mint never makes a magpie request (8s client timeout) fail.
const SOFT_AGE_MS = 4 * 60_000
const SERVE_MAX_AGE_MS = 285_000
const REFRESH_POLL_MS = 15_000
const MAX_BODY_BYTES = 4096

if (!KEY) {
  console.error("[turing] WORKBUDDY_TURING_KEY is not set; refusing to start")
  process.exit(1)
}

const keyBuf = Buffer.from(KEY)
function authorized(req) {
  const h = String(req.headers.authorization || "")
  const m = /^Bearer\s+(.+)$/i.exec(h)
  if (!m) return false
  const got = Buffer.from(m[1].trim())
  if (got.length !== keyBuf.length) return false
  try { return crypto.timingSafeEqual(got, keyBuf) } catch { return false }
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(body) })
  res.end(body)
}

function log(line) {
  console.log(`${new Date().toISOString()} ${line}`)
}

// Per-account token state. key "" = legacy shared token (callers that send
// no account key keep the old behaviour).
const held = new Map() // account -> { token, at }
const refreshPromises = new Map()
const activeAccounts = new Set()
let lastRefreshMs = 0

function norm(v) {
  return typeof v === "string" ? v.trim().slice(0, 256) : ""
}

function kickRefresh(account) {
  if (!refreshPromises.has(account)) {
    const started = Date.now()
    const p = getTuringToken(account)
      .then((t) => {
        lastRefreshMs = Date.now() - started
        if (t) held.set(account, { token: t, at: Date.now() })
        return t
      })
      .catch(() => "")
      .finally(() => { refreshPromises.delete(account) })
    refreshPromises.set(account, p)
  }
  return refreshPromises.get(account)
}

async function obtainToken(account) {
  activeAccounts.add(account)
  const st = getTuringStatus(account)
  const h = held.get(account)
  if (h && h.token) {
    const age = st.cached ? (st.ageMs ?? Infinity) : Infinity
    if (age < SOFT_AGE_MS) return h.token
    if (age < SERVE_MAX_AGE_MS) {
      kickRefresh(account)
      return h.token
    }
  }
  let timer
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), TOKEN_TIMEOUT_MS) })
  try {
    const res = await Promise.race([kickRefresh(account).then((t) => ({ token: t })), timeout])
    return res.timeout ? null : (res.token || "")
  } finally {
    clearTimeout(timer)
  }
}

function refreshWatcher() {
  for (const account of activeAccounts) {
    const st = getTuringStatus(account)
    if (st.cached && (st.ageMs ?? 0) >= 238_000) kickRefresh(account)
    else if (!st.cached) kickRefresh(account)
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on("data", (chunk) => {
      size += chunk.length
      if (size <= MAX_BODY_BYTES) chunks.push(chunk)
    })
    req.on("end", () => {
      let account = ""
      try {
        const j = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
        account = norm(j && j.account)
      } catch {}
      resolve(account)
    })
    req.on("error", () => resolve(""))
  })
}

const server = http.createServer(async (req, res) => {
  const started = Date.now()
  const url = new URL(req.url || "/", "http://localhost")
  const path = url.pathname
  let status = 500
  const finish = (code, obj) => {
    status = code
    sendJson(res, code, obj)
    log(`${req.method} ${path} -> ${code} ${Date.now() - started}ms`)
  }
  try {
    if (req.method === "GET" && path === "/health") {
      const st = getTuringStatus("")
      const h = held.get("")
      return sendJson(res, 200, {
        ok: true,
        backend: "wine-turing",
        accounts: [...activeAccounts].filter(Boolean).length,
        cached: st.cached || !!(h && h.token),
        cachedLength: st.length || (h ? h.token.length : 0),
        ageMs: st.ageMs,
        lastError: st.lastError,
        refreshMs: lastRefreshMs,
      })
    }
    if (path === "/token") {
      if (req.method !== "POST") return finish(405, { ok: false, error: "method-not-allowed" })
      if (!authorized(req)) {
        req.resume()
        return finish(401, { ok: false, error: "unauthorized" })
      }
      const bodyAccount = await readBody(req)
      const rawHdr = req.headers["x-workbuddy-account"]
      const account = bodyAccount || norm(Array.isArray(rawHdr) ? rawHdr[0] : rawHdr)
      const token = await obtainToken(account)
      if (token === null) {
        const st = getTuringStatus(account)
        return finish(504, { ok: false, error: "token-timeout", lastError: st.lastError })
      }
      if (!token) {
        const st = getTuringStatus(account)
        return finish(503, { ok: false, error: "token-unavailable", lastError: st.lastError })
      }
      return finish(200, { ok: true, token, expiresAt: Date.now() + TOKEN_TTL_MS })
    }
    finish(404, { ok: false, error: "not-found" })
  } catch (err) {
    const st = getTuringStatus("")
    try { finish(500, { ok: false, error: "internal", lastError: st.lastError }) } catch {}
    console.error(`[turing] handler error: ${err?.message || err}`)
  }
})
server.requestTimeout = TOKEN_TIMEOUT_MS + 10000
server.headersTimeout = 20000
server.listen(PORT, "0.0.0.0", () => {
  log(`listening on 0.0.0.0:${PORT} backend=wine-turing accounts=per-account`)
  activeAccounts.add("")
  const initial = kickRefresh("")
  initial.then((t) => log(`warm-up -> ${t ? "token-cached" : "no-token"} len=${(t || "").length} ${lastRefreshMs}ms`))
  setInterval(refreshWatcher, REFRESH_POLL_MS).unref()
})
process.on("SIGTERM", () => server.close(() => process.exit(0)))
process.on("SIGINT", () => server.close(() => process.exit(0)))
