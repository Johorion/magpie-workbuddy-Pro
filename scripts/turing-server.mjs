#!/usr/bin/env node
// Windows-side Turing Shield signing service for remote NAS/Linux plugins.
//
// The plugin mints X-Device-Token locally from WorkBuddy's bundled domestic
// Turing SDK (src/workbuddy/turing.mjs). On a NAS/Linux host with no SDK,
// run this small HTTP service on Windows next to WorkBuddy 5.13+ and set
// WORKBUDDY_TURING_URL (and WORKBUDDY_TURING_KEY) in the plugin:
//
//   TURING_REMOTE_KEY=... PORT=4618 node scripts/turing-server.mjs
//
// GET  /health  -> { ok: true, backend: "turing-sdk", ... } (no auth)
// POST /token   -> { ok: true, token, expiresAt } (Bearer key required)
//
// The key comes from TURING_REMOTE_KEY, --key-file <path>,
// TURING_REMOTE_KEY_FILE, or turing-remote-key.txt next to this script, in
// that order. The service refuses to start without a key. Tokens are
// returned only in the HTTP response and are never logged or written to disk.

import { spawn } from "node:child_process"
import { timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import http from "node:http"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DEVICE_TOKEN_TTL_MS, appHostFor, resolveSdk } from "../src/workbuddy/turing.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKER = join(HERE, "..", "src", "workbuddy", "turing-worker.cjs")
const MINT_TIMEOUT_MS = 15_000
const TOKEN_MIN = 64
const TOKEN_MAX = 65536

const USAGE = `Usage: node scripts/turing-server.mjs [--port <port>] [--host <host>] [--key-file <path>]
Env: TURING_REMOTE_KEY, TURING_REMOTE_KEY_FILE, PORT (default 4618), HOST (default 0.0.0.0)`

function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--help" || a === "-h") opts.help = true
    else if (a === "--port") opts.port = argv[++i]
    else if (a.startsWith("--port=")) opts.port = a.slice("--port=".length)
    else if (a === "--host") opts.host = argv[++i]
    else if (a.startsWith("--host=")) opts.host = a.slice("--host=".length)
    else if (a === "--key-file") opts.keyFile = argv[++i]
    else if (a.startsWith("--key-file=")) opts.keyFile = a.slice("--key-file=".length)
    else throw new Error(`unknown argument: ${a}`)
  }
  return opts
}

function sanitize(value) {
  return String(value == null ? "" : value)
    .replace(/v3:[A-Za-z0-9+/=._~:-]{8,}/g, "v3:<redacted>")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1<redacted>")
    .replace(/\s+/g, " ")
    .slice(0, 300)
}

function readKey(opts) {
  const envKey = String(process.env.TURING_REMOTE_KEY ?? "").trim()
  if (envKey) return { key: envKey, source: "TURING_REMOTE_KEY" }
  const file = opts.keyFile || process.env.TURING_REMOTE_KEY_FILE || join(HERE, "turing-remote-key.txt")
  try {
    const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "")
    const key = raw.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || ""
    if (key) return { key, source: file }
  } catch (e) {
    if (e?.code !== "ENOENT") console.error(`[turing-server] cannot read key file ${file}: ${sanitize(e?.message || e)}`)
  }
  return { key: "", source: file }
}

function authorized(req, key) {
  const header = req.headers.authorization
  if (typeof header !== "string") return false
  const m = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!m) return false
  const got = Buffer.from(m[1].trim(), "utf8")
  const want = Buffer.from(key, "utf8")
  return got.length === want.length && timingSafeEqual(got, want)
}

function appVersionOf(sdkDir) {
  const m = String(sdkDir).replace(/\\/g, "/").match(/\/versions\/(\d+\.\d+\.\d+)\//)
  return m ? m[1] : ""
}

function drainBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > limit) {
        const e = new Error("request body too large")
        e.statusCode = 413
        reject(e)
        req.destroy()
      }
    })
    req.on("end", () => resolve())
    req.on("error", reject)
  })
}

let activeChild = null

function mintViaWorker() {
  return new Promise((resolvePromise, reject) => {
    const { dir, why } = resolveSdk()
    if (!dir) {
      reject(new Error(why || "no domestic WorkBuddy turing-sdk found"))
      return
    }
    const env = {
      ...process.env,
      TURING_SDK_DIR: dir,
      TURING_CHANNEL_ID: process.env.TURING_CHANNEL_ID || "109144",
      TURING_PRODUCT_NAME: process.env.TURING_PRODUCT_NAME || "WorkBuddy",
      TURING_PRODUCT_VERSION: process.env.TURING_PRODUCT_VERSION || process.env.WORKBUDDY_APP_VERSION || appVersionOf(dir) || "5.13.2",
      TURING_KEYCHAIN_STORAGE: "false",
      TURING_TIMEOUT_MS: "10000",
    }
    // TuringShieldSDK.dll attests the host exe that loads it. A node.exe host
    // signs a token the CN backend accepts (200) and then revokes seconds
    // later (12153); host inside the Tencent-signed WorkBuddy-app.exe with
    // ELECTRON_RUN_AS_NODE=1 (dsh-workbuddy-bridge#67, #70).
    const host = appHostFor(dir) || String(process.env.WORKBUDDY_TURING_HOST ?? "").trim()
    if (!host && process.platform === "win32") {
      reject(new Error("WorkBuddy-app.exe host not found next to the turing-sdk; refusing to sign with node (12153)"))
      return
    }
    let child
    try {
      if (host) {
        child = spawn(host, [WORKER, "token"], { env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
      } else {
        child = spawn(process.execPath, [WORKER, "token"], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
      }
    } catch (e) {
      reject(new Error(`worker spawn failed: ${sanitize(e?.code || e?.message || e)}`))
      return
    }
    activeChild = child
    let out = ""
    let err = ""
    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (activeChild === child) activeChild = null
      fn(value)
    }
    timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(reject, new Error(`worker timed out after ${MINT_TIMEOUT_MS}ms`))
    }, MINT_TIMEOUT_MS)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (d) => { if (out.length < 2_000_000) out += d })
    child.stderr.on("data", (d) => { if (err.length < 4096) err += d })
    child.on("error", (e) => finish(reject, new Error(`worker spawn failed: ${sanitize(e?.code || e?.message || e)}`)))
    child.on("close", (code) => {
      if (settled) return
      const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      let parsed = null
      for (let i = lines.length - 1; i >= 0; i--) {
        try { parsed = JSON.parse(lines[i]); break } catch {}
      }
      if (parsed?.ok === true && typeof parsed.token === "string") {
        const token = parsed.token.trim()
        if (token.length < TOKEN_MIN || token.length > TOKEN_MAX || !/^v3:\S+$/.test(token)) {
          return finish(reject, new Error("worker returned an invalid token shape"))
        }
        return finish(resolvePromise, token)
      }
      const reason = parsed?.reason || parsed?.message || err || "no output"
      finish(reject, new Error(`worker failed (exit ${code}): ${sanitize(reason)}`))
    })
  })
}

let inflightMint = null
function mintToken() {
  if (inflightMint) return inflightMint
  inflightMint = mintViaWorker().finally(() => { inflightMint = null })
  return inflightMint
}

function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`[turing-server] ${e.message}\n${USAGE}`)
    process.exit(1)
  }
  if (opts.help) {
    console.log(USAGE)
    return
  }
  const rawPort = opts.port ?? process.env.PORT ?? process.env.TURING_REMOTE_PORT ?? "4618"
  const port = Number.parseInt(String(rawPort), 10)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[turing-server] invalid port: ${rawPort}`)
    process.exit(1)
  }
  const host = String(opts.host ?? process.env.HOST ?? process.env.TURING_REMOTE_HOST ?? "0.0.0.0")
  const { key, source } = readKey(opts)
  if (!key) {
    console.error(`[turing-server] refusing to start without a key: set TURING_REMOTE_KEY or write one into ${source} (or pass --key-file)`)
    process.exit(1)
  }

  const startedAt = Date.now()
  let requests = 0
  const server = http.createServer(async (req, res) => {
    const started = Date.now()
    let path = "/"
    try { path = new URL(req.url || "/", "http://localhost").pathname } catch {}
    const send = (status, body, headers = {}) => {
      if (res.headersSent) return
      const data = JSON.stringify(body)
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(data),
        ...headers,
      })
      res.end(data)
      requests++
      console.log(`[turing-server] ${new Date().toISOString()} ${req.method} ${path} ${status} ${Date.now() - started}ms total=${requests}`)
    }
    try {
      if (req.method === "GET" && path === "/health") {
        return send(200, { ok: true, backend: "turing-sdk", uptimeMs: Date.now() - startedAt, requests })
      }
      if (path !== "/token") return send(404, { ok: false, error: "not found" })
      if (req.method !== "POST") return send(405, { ok: false, error: "method not allowed" }, { Allow: "POST" })
      if (!authorized(req, key)) return send(401, { ok: false, error: "unauthorized" })
      await drainBody(req)
      const token = await mintToken()
      return send(200, { ok: true, token, expiresAt: Date.now() + DEVICE_TOKEN_TTL_MS })
    } catch (e) {
      const status = e?.statusCode === 413 ? 413 : 502
      const message = sanitize(e?.message || e)
      console.error(`[turing-server] ${new Date().toISOString()} ${req.method} ${path} failed: ${message}`)
      return send(status, { ok: false, error: status === 413 ? "payload too large" : "mint failed", message })
    }
  })

  server.on("error", (e) => {
    console.error(`[turing-server] listen failed: ${sanitize(e?.message || e)}`)
    process.exit(1)
  })
  server.listen(port, host, () => {
    console.log(`[turing-server] listening on http://${host}:${port} backend=turing-sdk key-source=${source}`)
  })
  const shutdown = (sig) => {
    console.log(`[turing-server] ${sig}, shutting down`)
    if (activeChild) {
      try { activeChild.kill() } catch {}
    }
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 2000).unref()
  }
  process.on("SIGINT", () => shutdown("SIGINT"))
  process.on("SIGTERM", () => shutdown("SIGTERM"))
}

main()
