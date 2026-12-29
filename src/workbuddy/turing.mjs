// Tencent Turing Shield X-Device-Token for domestic WorkBuddy (provider id
// "workbuddy") requests.
//
// The domestic desktop client (5.13.x, www.workbuddy.cn) mints a short-lived
// v3:... device token through its bundled native SDK
// (resources/app.asar.unpacked/native/turing-sdk) and sends it as
// X-Device-Token on chat, billing/meter, /v3/config and speech requests.
// We call the same local SDK in a short-lived child process (a native crash
// or hang can't take the plugin down), keep the token in memory only
// (4 minute free cache, 5 minute hard cap), deduplicate concurrent mints
// (single-flight), and back off after a failure while keeping the old token
// until the hard cap. Without a usable SDK or token the callers fall back to
// the original behaviour (requests go out without the header).
//
// Set WORKBUDDY_DEVICE_TOKEN=off (or 0/false) to disable attachment.
// Set WORKBUDDY_TURING_SDK_DIR to point at a specific domestic turing-sdk.
// Set WORKBUDDY_NODE_BIN to pick the node binary that runs the worker.
// Set WORKBUDDY_TURING_URL (and optional WORKBUDDY_TURING_KEY) to fetch the
// token from a remote signing service when no local SDK is available
// (for example on NAS/Linux; see scripts/turing-server.mjs).
// Nothing here writes the token to disk or logs it.

import { execFileSync, spawn } from "node:child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const WORKER = fileURLToPath(new URL("./turing-worker.cjs", import.meta.url))

export const DEVICE_TOKEN_TTL_MS = 4 * 60_000
export const DEVICE_TOKEN_HARD_MS = 5 * 60_000
const MINT_TIMEOUT_MS = 15_000
const REMOTE_TIMEOUT_MS = 8_000
const BACKOFF_BASE_MS = 5_000
const BACKOFF_MAX_MS = 60_000
const TOKEN_MIN = 64
const TOKEN_MAX = 65536

let cached = null // { token, at }
let inflight = null
let backoffUntil = 0
let failures = 0
const warned = new Set()

// test seams: a substitute minter and clock, used only by tests
let testMint = null
let testNow = null
const nowMs = () => (testNow ? testNow() : Date.now())

export function resetDeviceTokenState() {
  cached = null
  inflight = null
  backoffUntil = 0
  failures = 0
  warned.clear()
}

// __setDeviceTokenHooks replaces the worker minter and/or clock for tests.
// Pass {} to restore the real SDK worker.
export function __setDeviceTokenHooks(hooks = {}) {
  testMint = typeof hooks.mint === "function" ? hooks.mint : null
  testNow = typeof hooks.now === "function" ? hooks.now : null
  resetDeviceTokenState()
}

// deviceTokenDisabled is the rollback switch.
export function deviceTokenDisabled() {
  const raw = process.env.WORKBUDDY_DEVICE_TOKEN ?? process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN ?? ""
  return /^(?:off|0|false|no)$/i.test(String(raw).trim())
}

// shouldSendDeviceToken: domestic provider only, never API-key sessions.
export function shouldSendDeviceToken(site, a) {
  return site?.id === "workbuddy" && site.ai !== true && !!a && a.source !== "key"
}

// remoteTuringUrl is the signing service URL from WORKBUDDY_TURING_URL,
// with /token appended when the value names the host or another path.
function remoteTuringUrl() {
  const raw = String(process.env.WORKBUDDY_TURING_URL ?? "").trim()
  if (!raw) return ""
  const base = raw.replace(/\/+$/, "")
  return /\/token$/i.test(base) ? base : `${base}/token`
}

function remoteTuringKey() {
  return String(process.env.WORKBUDDY_TURING_KEY ?? "").trim()
}

function warnOnce(key, message) {
  if (warned.has(key)) return
  warned.add(key)
  console.warn(message)
}

function sanitize(value) {
  return String(value == null ? "" : value)
    .replace(/v3:[A-Za-z0-9+/=._~:-]{8,}/g, "v3:<redacted>")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1<redacted>")
    .replace(/\s+/g, " ")
    .slice(0, 300)
}

function tokenOk(token) {
  return typeof token === "string" && token.length >= TOKEN_MIN && token.length <= TOKEN_MAX && /^v3:\S+$/.test(token)
}

function fileExists(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

function versionKey(name) {
  return String(name).split(/[^0-9]+/).filter(Boolean).map((n) => Number.parseInt(n, 10) || 0)
}

function byVersionDesc(a, b) {
  const va = versionKey(a)
  const vb = versionKey(b)
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] ?? 0) - (va[i] ?? 0)
    if (d) return d
  }
  return b.localeCompare(a)
}

// versionDirs lists the versions/ subdirectories of root, newest first.
function versionDirs(root) {
  const versions = join(root, "versions")
  try {
    return readdirSync(versions, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(versions, d.name))
      .sort((a, b) => byVersionDesc(a.split(/[\\/]/).pop(), b.split(/[\\/]/).pop()))
  } catch {
    return []
  }
}

const SDK_TAIL = join("resources", "app.asar.unpacked", "native", "turing-sdk")

// Windows installs made by the official installer are not always under
// %LOCALAPPDATA%\\Programs: this machine keeps WorkBuddy in D:\\AI\\workbuddy
// and registers HKCU\\...\\Run\\WorkBuddy.WorkBuddy pointing at WorkBuddy.exe.
// Read that registration so a custom drive/folder is found without env vars.
function windowsRegistryRoots() {
  const roots = []
  try {
    const raw = execFileSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
    })
    for (const line of String(raw).split(/\r?\n/)) {
      const m = /^\s+(.+?)\s+REG_SZ\s+(.*)$/.exec(line)
      if (!m) continue
      const key = m[1].trim()
      const value = m[2].trim()
      const candidate = /workbuddy/i.test(key) || /workbuddy/i.test(value)
      if (!candidate) continue
      if (/workbuddy\s*ai/i.test(`${key} ${value}`)) continue
      let exe = value
      const quoted = /^"([^"]+)"/.exec(value)
      exe = quoted ? quoted[1] : value.replace(/\s+--?\S.*$/, "").trim()
      const dir = dirname(exe)
      if (dir && dir !== ".") roots.push(dir)
    }
  } catch {}
  return roots
}

// installRoots are the places the desktop client (or a dev checkout) keeps
// its resources directory.
function* installRoots() {
  if (process.platform === "win32") {
    for (const root of windowsRegistryRoots()) yield root
    const custom = String(process.env.WORKBUDDY_APP_PATH ?? "").trim()
    if (custom) yield custom
    for (const root of ["D:\\AI\\workbuddy", "D:\\workbuddy"]) yield root
    const la = process.env.LOCALAPPDATA
    const pf = process.env.ProgramFiles
    const pf86 = process.env["ProgramFiles(x86)"]
    if (la) {
      yield join(la, "Programs", "WorkBuddy")
      yield join(la, "WorkBuddy")
    }
    if (pf) yield join(pf, "WorkBuddy")
    if (pf86) yield join(pf86, "WorkBuddy")
  } else if (process.platform === "darwin") {
    yield "/Applications/WorkBuddy.app"
    yield join(homedir(), "Applications", "WorkBuddy.app")
    const app = String(process.env.WORKBUDDY_APP_PATH ?? "").trim()
    if (app) yield app
  }
}

function* sdkCandidates() {
  for (const root of installRoots()) {
    if (process.platform === "darwin") {
      yield join(root, "Contents", "Resources", "app.asar.unpacked", "native", "turing-sdk")
      for (const v of versionDirs(root)) yield join(v, "Contents", "Resources", "app.asar.unpacked", "native", "turing-sdk")
      continue
    }
    yield join(root, SDK_TAIL)
    for (const v of versionDirs(root)) yield join(v, SDK_TAIL)
  }
}

function variantOf(sdkDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(sdkDir, "build", "Release", "turing-sdk-variant.json"), "utf8"))
    return typeof parsed?.variant === "string" ? parsed.variant : ""
  } catch {
    return ""
  }
}

// validSdk accepts only a domestic SDK with its native addon present.
function validSdk(sdkDir) {
  if (!sdkDir) return ""
  if (!fileExists(join(sdkDir, "build", "Release", "turing_sdk.node"))) return ""
  return variantOf(sdkDir) === "domestic" ? sdkDir : ""
}

export function resolveSdk() {
  const envDir = String(process.env.WORKBUDDY_TURING_SDK_DIR ?? "").trim()
  if (envDir) {
    const ok = validSdk(envDir)
    return ok ? { dir: ok, why: "" } : { dir: "", why: `WORKBUDDY_TURING_SDK_DIR is not a domestic turing-sdk: ${sanitize(envDir)}` }
  }
  for (const dir of sdkCandidates()) {
    const ok = validSdk(dir)
    if (ok) return { dir: ok, why: "" }
  }
  return { dir: "", why: "no domestic WorkBuddy turing-sdk found" }
}

function nodeRuntime() {
  const explicit = String(process.env.WORKBUDDY_NODE_BIN ?? "").trim()
  if (explicit && fileExists(explicit)) return runtimeOf(explicit)
  // plain node hosting the plugin: reuse its own binary
  if (!process.versions.bun && process.execPath && fileExists(process.execPath)) return runtimeOf(process.execPath)
  const names = process.platform === "win32" ? ["node.exe", "node.cmd"] : ["node"]
  const pathEnv = process.env.PATH || process.env.Path || ""
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (fileExists(candidate)) return runtimeOf(candidate)
    }
  }
  if (process.platform === "win32") {
    const extra = [
      join(process.env.ProgramFiles || "", "nodejs", "node.exe"),
      join(process.env["ProgramFiles(x86)"] || "", "nodejs", "node.exe"),
      join(process.env.LOCALAPPDATA || "", "Programs", "nodejs", "node.exe"),
    ]
    for (const p of extra) if (p && fileExists(p)) return runtimeOf(p)
  } else if (process.platform === "darwin") {
    for (const p of ["/usr/local/bin/node", "/opt/homebrew/bin/node"]) if (fileExists(p)) return runtimeOf(p)
  }
  return null
}

function runtimeOf(file) {
  return { cmd: /\.(?:cmd|bat)$/i.test(file), file }
}

function appVersionOf(sdkDir) {
  const m = String(sdkDir).replace(/\\/g, "/").match(/\/versions\/(\d+\.\d+\.\d+)\//)
  return m ? m[1] : ""
}

function mintViaWorker(sdkDir, runtime) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      TURING_SDK_DIR: sdkDir,
      TURING_CHANNEL_ID: process.env.TURING_CHANNEL_ID || "109144",
      TURING_PRODUCT_NAME: process.env.TURING_PRODUCT_NAME || "WorkBuddy",
      TURING_PRODUCT_VERSION: process.env.TURING_PRODUCT_VERSION || process.env.WORKBUDDY_APP_VERSION || appVersionOf(sdkDir) || "5.13.2",
      TURING_KEYCHAIN_STORAGE: "false",
      TURING_TIMEOUT_MS: "10000",
    }
    let child
    try {
      if (runtime.cmd) {
        // .cmd wrapper: go through cmd.exe with explicit quoting (no shell:true)
        const line = `""${runtime.file}" "${WORKER}" token"`
        child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", line], {
          env, windowsHide: true, windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "pipe"],
        })
      } else {
        child = spawn(runtime.file, [WORKER, "token"], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
      }
    } catch (e) {
      reject(new Error(`worker spawn failed: ${sanitize(e?.code || e?.message || e)}`))
      return
    }
    let out = ""
    let err = ""
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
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
      if (parsed?.ok === true && typeof parsed.token === "string") return finish(resolve, parsed.token.trim())
      const why = parsed?.reason || parsed?.message || err || "no output"
      finish(reject, new Error(`worker failed (exit ${code}): ${sanitize(why)}`))
    })
  })
}

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`mint timed out after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function mintFailed(reason) {
  failures += 1
  const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 4))
  backoffUntil = nowMs() + wait
  warnOnce("mint", `[workbuddy-turing] X-Device-Token unavailable, requests go out without it: ${sanitize(reason)}`)
  return null
}

async function remoteMint() {
  const url = remoteTuringUrl()
  if (!url) throw new Error("remote token URL is not configured")
  const headers = { "content-type": "application/json" }
  const key = remoteTuringKey()
  if (key) headers.Authorization = `Bearer ${key}`
  let res
  try {
    res = await fetch(url, { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS) })
  } catch (e) {
    const why = e?.name === "TimeoutError" || e?.name === "AbortError" ? `timed out after ${REMOTE_TIMEOUT_MS}ms` : e?.message || e
    throw new Error(`remote token request failed: ${sanitize(why)}`)
  }
  const text = await res.text().catch(() => "")
  if (!res.ok) throw new Error(`remote token server HTTP ${res.status}: ${sanitize(text)}`)
  let j
  try {
    j = JSON.parse(text)
  } catch {
    throw new Error(`remote token server returned invalid JSON: ${sanitize(text)}`)
  }
  if (j?.ok === false) throw new Error(`remote token server refused: ${sanitize(j?.error ?? j?.message ?? "")}`)
  const token = typeof j?.token === "string" ? j.token.trim() : typeof j?.value === "string" ? j.value.trim() : ""
  if (!tokenOk(token)) throw new Error("remote token server returned an invalid token shape")
  return token
}

async function mintOnce() {
  let token = null
  try {
    if (testMint) {
      token = await withTimeout(Promise.resolve().then(() => testMint()), MINT_TIMEOUT_MS)
    } else {
      const canLocal = process.platform === "win32" || process.platform === "darwin"
      const remote = remoteTuringUrl()
      if (canLocal) {
        const { dir, why } = resolveSdk()
        if (dir) {
          const runtime = nodeRuntime()
          if (!runtime) return mintFailed("no node binary found (set WORKBUDDY_NODE_BIN)")
          token = await mintViaWorker(dir, runtime)
        } else if (remote) {
          token = await remoteMint()
        } else {
          return mintFailed(why || "no sdk")
        }
      } else if (remote) {
        token = await remoteMint()
      } else {
        return mintFailed(`not supported on ${process.platform}`)
      }
    }
  } catch (e) {
    return mintFailed(e?.message || e || "mint failed")
  }
  if (!tokenOk(token)) return mintFailed("token source returned an invalid token shape")
  cached = { token, at: nowMs() }
  failures = 0
  backoffUntil = 0
  warned.delete("mint")
  return cached.token
}

// getDeviceToken returns the cached token or mints a new one; null when no
// token can be had. Never throws.
export async function getDeviceToken() {
  try {
    if (deviceTokenDisabled()) return null
    const canLocal = process.platform === "win32" || process.platform === "darwin"
    if (!canLocal && !remoteTuringUrl()) {
      warnOnce("platform", `[workbuddy-turing] X-Device-Token is not supported on ${process.platform}; requests go out without it`)
      return null
    }
    const t = nowMs()
    if (cached && t - cached.at >= DEVICE_TOKEN_HARD_MS) cached = null
    if (cached && t - cached.at < DEVICE_TOKEN_TTL_MS) return cached.token
    if (t < backoffUntil) return cached?.token ?? null
    if (!inflight) {
      inflight = mintOnce().finally(() => { inflight = null })
    }
    const fresh = await inflight
    if (fresh) return fresh
    const after = nowMs()
    return cached && after - cached.at < DEVICE_TOKEN_HARD_MS ? cached.token : null
  } catch {
    const t = nowMs()
    return cached && t - cached.at < DEVICE_TOKEN_HARD_MS ? cached.token : null
  }
}
