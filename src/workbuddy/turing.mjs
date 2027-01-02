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
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const WORKER = fileURLToPath(new URL("./turing-worker.cjs", import.meta.url))

export const DEVICE_TOKEN_TTL_MS = 4 * 60_000
export const DEVICE_TOKEN_HARD_MS = 5 * 60_000
const MINT_TIMEOUT_MS = 15_000
const REMOTE_TIMEOUT_MS = 15_000
const BACKOFF_BASE_MS = 5_000
const BACKOFF_MAX_MS = 60_000
const TOKEN_MIN = 64
const TOKEN_MAX = 65536

// Per-account state: key -> { cached: {token, at} | null, inflight, backoffUntil, failures }.
// Without an account key (tests, old callers) key is "" and behaviour is unchanged.
const states = new Map()
function stateFor(key) {
  let s = states.get(key)
  if (!s) states.set(key, (s = { cached: null, inflight: null, backoffUntil: 0, failures: 0 }))
  return s
}
function accountKeyOf(value) {
  return value == null ? "" : String(value).trim()
}
const warned = new Set()

// test seams: a substitute minter and clock, used only by tests
let testMint = null
let testNow = null
const nowMs = () => (testNow ? testNow() : Date.now())

export function resetDeviceTokenState() {
  states.clear()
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
    // 插件自带的 WorkBuddy 便携宿主 + 图灵盾 SDK：
    // <插件目录>/vendor/workbuddy/versions/<ver>/resources/app.asar.unpacked/native/turing-sdk
    // （同一版本目录下放 WorkBuddy-app.exe）。有它就不用装 WorkBuddy 桌面端。
    yield join(dirname(fileURLToPath(import.meta.url)), "..", "..", "vendor", "workbuddy")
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

// Per-account device identity. The official domestic SDK keeps its
// TuringShield device record under %LOCALAPPDATA%\TuringShield. Giving the
// worker its own USERPROFILE/LOCALAPPDATA/APPDATA/TEMP root makes it create a
// separate device record (and therefore a separate device token) per account
// instead of one token shared by the whole pool — the per-account storage-root
// isolation described on workbuddy2api-hub#258. Set
// WORKBUDDY_TURING_ACCOUNT_ISOLATION=off to fall back to the shared root, or
// WORKBUDDY_TURING_PROFILE_DIR to move the profile store elsewhere.
function isolationEnabled() {
  const raw = process.env.WORKBUDDY_TURING_ACCOUNT_ISOLATION ?? ""
  return !/^(?:off|0|false|no)$/i.test(String(raw).trim())
}

function profileRootFor(key) {
  const base = String(process.env.WORKBUDDY_TURING_PROFILE_DIR ?? "").trim() ||
    join(process.env.LOCALAPPDATA || process.env.USERPROFILE || homedir(), "magpie-workbuddy-turing", "profiles")
  const slug = key.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 48) || "default"
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 10)
  return join(base, `${slug}-${digest}`)
}

function profileEnvFor(key) {
  const root = profileRootFor(key)
  const local = join(root, "AppData", "Local")
  const roaming = join(root, "AppData", "Roaming")
  const temp = join(local, "Temp")
  try {
    mkdirSync(temp, { recursive: true })
    mkdirSync(roaming, { recursive: true })
  } catch {}
  return { USERPROFILE: root, HOME: root, LOCALAPPDATA: local, APPDATA: roaming, TEMP: temp, TMP: temp }
}

// appHostFor finds the staged Electron binary above the SDK:
// <root>\versions\<ver>\resources\app.asar.unpacked\native\turing-sdk
// -> <root>\versions\<ver>\WorkBuddy-app.exe (4 levels up, not 5: the 5-up
// path is versions\WorkBuddy-app.exe, which doesn't exist, so appHostFor
// used to fall back to a node-hosted worker every time).
export function appHostFor(sdkDir) {
  try {
    let dir = sdkDir
    for (let i = 0; i < 6; i++) {
      dir = dirname(dir)
      const exe = join(dir, "WorkBuddy-app.exe")
      try {
        if (statSync(exe).isFile()) return exe
      } catch {}
    }
  } catch {}
  return ""
}

// stubKit finds the plugin-shipped Windows stub host kit:
//   <plugin>/src/workbuddy/stub-kit/
//     hook.dll  inject.exe  sig.der  host/WorkBuddy-app.exe (4 KB PE header)
//     turing-sdk/  (index.cjs, build/Release/{turing_sdk.node, TuringShieldSDK.dll, variant})
// It lets TuringShieldSDK.dll sign X-Device-Token for a WorkBuddy-shaped host
// without the 195 MB official WorkBuddy-app.exe: inject.exe loads hook.dll into
// a node worker, hook.dll IAT-hooks TuringShieldSDK.dll's host-attestation APIs
// (GetModuleFileNameW, WinVerifyTrust, CryptQueryObject, GetFileVersionInfo*)
// so they read the stub host + the extracted signature/version data.
// Returns null when the kit is absent (other platforms) or incomplete.
function stubKit() {
  if (process.platform !== "win32" || process.arch !== "x64") return null
  try {
    const base = fileURLToPath(new URL("./stub-kit/", import.meta.url))
    const sdk = join(base, "turing-sdk")
    const files = [
      join(base, "hook.dll"),
      join(base, "inject.exe"),
      join(base, "sig.der"),
      join(base, "host", "WorkBuddy-app.exe"),
      join(sdk, "index.cjs"),
      join(sdk, "build", "Release", "turing_sdk.node"),
      join(sdk, "build", "Release", "TuringShieldSDK.dll"),
    ]
    for (const f of files) if (!fileExists(f)) return null
    if (variantOf(sdk) !== "domestic") return null
    return { base, sdk, hook: join(base, "hook.dll"), inject: join(base, "inject.exe"), host: join(base, "host", "WorkBuddy-app.exe") }
  } catch {
    return null
  }
}

function mintViaWorker(sdkDir, runtime, key, stub = null) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      TURING_SDK_DIR: sdkDir,
      TURING_CHANNEL_ID: process.env.TURING_CHANNEL_ID || "109144",
      TURING_PRODUCT_NAME: process.env.TURING_PRODUCT_NAME || "WorkBuddy",
      TURING_PRODUCT_VERSION: process.env.TURING_PRODUCT_VERSION || process.env.WORKBUDDY_APP_VERSION || appVersionOf(sdkDir) || (stub ? "5.14.2" : "5.13.2"),
      TURING_KEYCHAIN_STORAGE: "false",
      TURING_TIMEOUT_MS: "10000",
    }
    if (key && isolationEnabled()) Object.assign(env, profileEnvFor(key))
    // WORKBUDDY_TURING_HOST lets a caller name the host exe explicitly (tests,
    // or an install whose WorkBuddy-app.exe lives elsewhere).
    const host = appHostFor(sdkDir) || String(process.env.WORKBUDDY_TURING_HOST ?? "").trim()
    let child
    try {
      if (stub) {
        // Stub-host kit: node worker, with hook.dll injected so TuringShieldSDK
        // reads the 4 KB stub host instead of the 195 MB official exe.
        if (!runtime || runtime.cmd) {
          reject(new Error("no node.exe runtime found for the WorkBuddy stub kit (set WORKBUDDY_NODE_BIN)"))
          return
        }
        child = spawn(stub.inject, [stub.hook, runtime.file, WORKER, "token"], {
          env: { ...env, WORKBUDDY_HOOK_HOST: stub.host }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        })
      } else if (host) {
        // TuringShieldSDK.dll attests the host executable that loads it. A
        // node.exe host signs a token that a CN chat accepts (200) and then
        // the session is revoked asynchronously seconds later (12153);
        // running the worker inside the official Tencent-signed Electron
        // binary (ELECTRON_RUN_AS_NODE=1) keeps the session alive
        // (dsh-workbuddy-bridge#67, #70).
        child = spawn(host, [WORKER, "token"], {
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        })
      } else if (process.platform === "win32") {
        // No Tencent-signed host exe: a node.exe worker signs a token that a
        // CN chat answers 200 to and then revokes seconds later (12153,
        // dsh-workbuddy-bridge#67, #70). Fail closed instead; the caller
        // reports 503 and keeps the saved sign-in.
        reject(new Error("WorkBuddy-app.exe host not found next to the turing-sdk; refusing to sign with node (12153)"))
        return
      } else if (runtime?.cmd) {
        // .cmd wrapper: go through cmd.exe with explicit quoting (no shell:true)
        const line = `""${runtime.file}" "${WORKER}" token"`
        child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", line], {
          env, windowsHide: true, windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "pipe"],
        })
      } else if (runtime?.file) {
        child = spawn(runtime.file, [WORKER, "token"], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
      } else {
        reject(new Error("no node runtime found (set WORKBUDDY_NODE_BIN)"))
        return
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

function mintFailed(reason, st) {
  st.failures += 1
  const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(st.failures - 1, 4))
  st.backoffUntil = nowMs() + wait
  warnOnce("mint", `[workbuddy-turing] X-Device-Token unavailable, requests go out without it: ${sanitize(reason)}`)
  return null
}

async function remoteMint(accountKey) {
  const url = remoteTuringUrl()
  if (!url) throw new Error("remote token URL is not configured")
  const headers = { "content-type": "application/json" }
  const key = remoteTuringKey()
  if (key) headers.Authorization = `Bearer ${key}`
  let res
  try {
    // accountKey asks a per-account-capable signer (scripts/turing-wine) for
    // the token minted under that account's own device identity. Older
    // signers ignore the body and keep answering with the shared token.
    res = await fetch(url, { method: "POST", headers, body: accountKey ? JSON.stringify({ account: accountKey }) : "{}", signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS) })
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

async function mintOnce(key, st) {
  let token = null
  try {
    if (testMint) {
      token = await withTimeout(Promise.resolve().then(() => testMint(key)), MINT_TIMEOUT_MS)
    } else {
      const canLocal = process.platform === "win32" || process.platform === "darwin"
      const remote = remoteTuringUrl()
      if (canLocal) {
        const explicitSdk = String(process.env.WORKBUDDY_TURING_SDK_DIR ?? "").trim()
        const kit = explicitSdk ? null : stubKit()
        if (kit) {
          const runtime = nodeRuntime()
          if (!runtime) return mintFailed("no node binary found (set WORKBUDDY_NODE_BIN)", st)
          token = await mintViaWorker(kit.sdk, runtime, key, kit)
        } else {
          const { dir, why } = resolveSdk()
          if (dir) {
            // The official WorkBuddy-app.exe is the host that makes the token
            // valid (it attests the host exe); a node binary is only needed
            // where no host exe exists. Don't require node first: a bun host
            // with no node in PATH still has the official host.
            const runtime = nodeRuntime()
            if (!appHostFor(dir) && !runtime) return mintFailed("no node binary found (set WORKBUDDY_NODE_BIN)", st)
            token = await mintViaWorker(dir, runtime, key)
          } else if (remote) {
            token = await remoteMint(key)
          } else {
            return mintFailed(why || "no sdk", st)
          }
        }
      } else if (remote) {
        token = await remoteMint(key)
      } else {
        return mintFailed(`not supported on ${process.platform}`, st)
      }
    }
  } catch (e) {
    return mintFailed(e?.message || e || "mint failed", st)
  }
  if (!tokenOk(token)) return mintFailed("token source returned an invalid token shape", st)
  st.cached = { token, at: nowMs() }
  st.failures = 0
  st.backoffUntil = 0
  warned.delete("mint")
  return st.cached.token
}

// getDeviceToken returns the cached token or mints a new one; null when no
// token can be had. Never throws. accountKey (a uid/accountId) selects that
// account's own cache slot and SDK storage root.
export async function getDeviceToken(accountKey) {
  const key = accountKeyOf(accountKey)
  const st = stateFor(key)
  try {
    if (deviceTokenDisabled()) return null
    const canLocal = process.platform === "win32" || process.platform === "darwin"
    if (!canLocal && !remoteTuringUrl()) {
      warnOnce("platform", `[workbuddy-turing] X-Device-Token is not supported on ${process.platform}; requests go out without it`)
      return null
    }
    const t = nowMs()
    if (st.cached && t - st.cached.at >= DEVICE_TOKEN_HARD_MS) st.cached = null
    if (st.cached && t - st.cached.at < DEVICE_TOKEN_TTL_MS) return st.cached.token
    if (t < st.backoffUntil) return st.cached?.token ?? null
    if (!st.inflight) {
      st.inflight = queuedMint(key, st).finally(() => { st.inflight = null })
    }
    const fresh = await st.inflight
    if (fresh) return fresh
    const after = nowMs()
    return st.cached && after - st.cached.at < DEVICE_TOKEN_HARD_MS ? st.cached.token : null
  } catch {
    const t = nowMs()
    return st.cached && t - st.cached.at < DEVICE_TOKEN_HARD_MS ? st.cached.token : null
  }
}

// One mint at a time across all accounts: the TuringShield SDK's native
// boundary (CreatePrivateNamespace / CreatePrivateMutex) is single-instance
// per host, and two Electron workers at once can collide on it. Each
// account still has its own cache slot (states), this only serializes the
// expensive spawn.
let mintQueue = Promise.resolve()
function queuedMint(key, st) {
  const run = mintQueue.then(() => mintOnce(key, st))
  mintQueue = run.then(() => undefined, () => undefined)
  return run
}
