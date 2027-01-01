import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { makeFakeTuringSdk } from "./fake-turing-sdk.mjs"

const dir = mkdtempSync(join(process.env.TEMP || process.env.TMP || tmpdir(), "wb-turing-remote-test-"))
process.env.OPENCODE_WORKBUDDY_STATE = join(dir, "state.json")
process.env.NODE_ENV = "test"

const { getDeviceToken, __setDeviceTokenHooks } = await import("../src/workbuddy/turing.mjs")
const { _internal: wb } = await import("../index.mjs")

const FAKE_TOKEN = "v3:" + "REMOTE-TEST-TOKEN-".repeat(5) + "END"
const LOCAL_TOKEN = "v3:" + "LOCAL-SDK-TOKEN-".repeat(5) + "END"
const platformDesc = Object.getOwnPropertyDescriptor(process, "platform")

test.after(() => rmSync(dir, { recursive: true, force: true }))

function resetEnv() {
  delete process.env.WORKBUDDY_TURING_URL
  delete process.env.WORKBUDDY_TURING_KEY
  delete process.env.WORKBUDDY_DEVICE_TOKEN
  delete process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN
  process.env.WORKBUDDY_TURING_SDK_DIR = join(dir, "no-sdk")
  delete process.env.WORKBUDDY_TURING_HOST
  __setDeviceTokenHooks({})
}

function setPlatform(p) {
  Object.defineProperty(process, "platform", { value: p, configurable: true })
}

function restorePlatform() {
  if (platformDesc) Object.defineProperty(process, "platform", platformDesc)
}

async function captureWarns(fn) {
  const warns = []
  const prev = console.warn
  console.warn = (...args) => warns.push(args.join(" "))
  try {
    return { value: await fn(), warns }
  } finally {
    console.warn = prev
  }
}

async function startTokenServer(handler) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const entry = { method: req.method, url: req.url, headers: req.headers, body }
    requests.push(entry)
    if (handler) return handler(req, res, entry)
    const data = JSON.stringify({ ok: true, token: FAKE_TOKEN, expiresAt: Date.now() + 4 * 60 * 1000 })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(data)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) }
}

test("remote mode: appends /token, sends Bearer key, caches; explicit /token also works", async () => {
  const srv = await startTokenServer()
  try {
    resetEnv()
    process.env.WORKBUDDY_TURING_URL = srv.url
    process.env.WORKBUDDY_TURING_KEY = "remote-test-key"
    const a = await getDeviceToken()
    const b = await getDeviceToken()
    assert.equal(a, FAKE_TOKEN)
    assert.equal(b, FAKE_TOKEN)
    assert.equal(srv.requests.length, 1, "second call within 4 minutes is cached")
    const r = srv.requests[0]
    assert.equal(r.method, "POST")
    assert.equal(r.url, "/token")
    assert.equal(r.headers.authorization, "Bearer remote-test-key")
    assert.match(r.headers["content-type"], /application\/json/)
    assert.equal(r.body, "{}")

    __setDeviceTokenHooks({})
    process.env.WORKBUDDY_TURING_URL = `${srv.url}/token`
    assert.equal(await getDeviceToken(), FAKE_TOKEN)
    assert.equal(srv.requests.length, 2)
    assert.equal(srv.requests[1].url, "/token")
  } finally {
    await srv.close()
    resetEnv()
  }
})

test("remote mode accepts value field and omits Authorization when no key is set", async () => {
  const srv = await startTokenServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true, value: FAKE_TOKEN }))
  })
  try {
    resetEnv()
    process.env.WORKBUDDY_TURING_URL = srv.url
    assert.equal(await getDeviceToken(), FAKE_TOKEN)
    assert.equal(srv.requests.length, 1)
    assert.equal(srv.requests[0].headers.authorization, undefined)
  } finally {
    await srv.close()
    resetEnv()
  }
})

test("remote HTTP 500 degrades to null, backs off, warns once and never leaks token-like text", async () => {
  const srv = await startTokenServer((_req, res) => {
    res.writeHead(500, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: false, error: "boom v3:LEAKY-SECRET-TOKEN-VALUE" }))
  })
  try {
    resetEnv()
    process.env.WORKBUDDY_TURING_URL = srv.url
    const { value, warns } = await captureWarns(async () => [await getDeviceToken(), await getDeviceToken()])
    assert.deepEqual(value, [null, null])
    assert.equal(srv.requests.length, 1, "backoff suppresses the second remote request")
    assert.equal(warns.filter((w) => w.includes("X-Device-Token unavailable")).length, 1)
    assert.ok(!warns.some((w) => w.includes("LEAKY-SECRET-TOKEN-VALUE")), "token-like text is sanitized")
  } finally {
    await srv.close()
    resetEnv()
  }
})

test("remote bad token degrades to null and backs off without throwing", async () => {
  const srv = await startTokenServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true, token: "not-a-valid-token" }))
  })
  try {
    resetEnv()
    process.env.WORKBUDDY_TURING_URL = srv.url
    const { value, warns } = await captureWarns(async () => [await getDeviceToken(), await getDeviceToken()])
    assert.deepEqual(value, [null, null])
    assert.equal(srv.requests.length, 1)
    assert.equal(warns.filter((w) => w.includes("X-Device-Token unavailable")).length, 1)
  } finally {
    await srv.close()
    resetEnv()
  }
})

test("remote ok:false response degrades to null without throwing", async () => {
  const srv = await startTokenServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: false, error: "sdk unavailable", token: FAKE_TOKEN }))
  })
  try {
    resetEnv()
    process.env.WORKBUDDY_TURING_URL = srv.url
    const { value, warns } = await captureWarns(async () => await getDeviceToken())
    assert.equal(value, null)
    assert.equal(srv.requests.length, 1)
    assert.equal(warns.filter((w) => w.includes("X-Device-Token unavailable")).length, 1)
  } finally {
    await srv.close()
    resetEnv()
  }
})

test("linux uses the remote URL when configured, and stays null+warn-once without one", async () => {
  const srv = await startTokenServer()
  try {
    resetEnv()
    setPlatform("linux")
    process.env.WORKBUDDY_TURING_URL = srv.url
    process.env.WORKBUDDY_TURING_KEY = "k"
    assert.equal(await getDeviceToken(), FAKE_TOKEN)
    assert.equal(srv.requests.length, 1)

    delete process.env.WORKBUDDY_TURING_URL
    __setDeviceTokenHooks({})
    const { value, warns } = await captureWarns(async () => [await getDeviceToken(), await getDeviceToken()])
    assert.deepEqual(value, [null, null])
    assert.equal(srv.requests.length, 1, "no remote request without a URL")
    assert.equal(warns.filter((w) => w.includes("not supported on linux")).length, 1)
  } finally {
    restorePlatform()
    await srv.close()
    resetEnv()
  }
})

test("WORKBUDDY_DEVICE_TOKEN=off disables remote minting", async () => {
  const srv = await startTokenServer()
  try {
    resetEnv()
    process.env.WORKBUDDY_TURING_URL = srv.url
    process.env.WORKBUDDY_TURING_KEY = "k"
    process.env.WORKBUDDY_DEVICE_TOKEN = "off"
    assert.equal(await getDeviceToken(), null)
    assert.equal(srv.requests.length, 0)
  } finally {
    await srv.close()
    resetEnv()
  }
})

test("win32/darwin fall back to remote only when no local SDK is found", async () => {
  const srv = await startTokenServer()
  try {
    resetEnv()
    setPlatform("win32")
    process.env.WORKBUDDY_TURING_URL = srv.url
    process.env.WORKBUDDY_TURING_KEY = "k"
    process.env.WORKBUDDY_TURING_SDK_DIR = join(dir, "missing-sdk")
    assert.equal(await getDeviceToken(), FAKE_TOKEN)
    assert.equal(srv.requests.length, 1)
  } finally {
    restorePlatform()
    await srv.close()
    resetEnv()
  }
})

test("win32/darwin prefer a local SDK over the remote URL", async () => {
  const srv = await startTokenServer()
  const sdk = makeFakeTuringSdk(join(dir, "fake-sdk-local"), LOCAL_TOKEN)
  try {
    resetEnv()
    setPlatform("win32")
    process.env.WORKBUDDY_TURING_SDK_DIR = sdk
    // a host exe is required on win32 (node-hosted tokens get revoked, 12153)
    process.env.WORKBUDDY_TURING_HOST = process.execPath
    process.env.WORKBUDDY_TURING_URL = srv.url
    process.env.WORKBUDDY_TURING_KEY = "k"
    assert.equal(await getDeviceToken(), LOCAL_TOKEN)
    assert.equal(srv.requests.length, 0, "remote service is not used when local SDK succeeds")
  } finally {
    restorePlatform()
    await srv.close()
    resetEnv()
  }
})

test("remote token is attached to a domestic billing request", async () => {
  const business = []
  const srv = await startTokenServer((req, res, entry) => {
    if (entry.url === "/token") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, token: FAKE_TOKEN, expiresAt: Date.now() + 4 * 60 * 1000 }))
      return
    }
    business.push(entry)
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ code: 0, data: {} }))
  })
  try {
    resetEnv()
    process.env.WORKBUDDY_TURING_URL = srv.url
    process.env.WORKBUDDY_TURING_KEY = "k"
    const site = { id: "workbuddy", name: "WorkBuddy", endpoint: srv.url, app: "5.13.2", ai: false }
    const a = { type: "oauth", source: "browser", access: "access-test", uid: "uid-test", domain: "www.workbuddy.cn" }
    const res = await wb.meterAsked(site, a, "/billing/meter/get-user-resource-summary", {})
    await res.text()
    assert.equal(srv.requests.filter((r) => r.url === "/token").length, 1)
    assert.equal(business.length, 1)
    assert.equal(business[0].headers["x-device-token"], FAKE_TOKEN)
  } finally {
    await srv.close()
    resetEnv()
  }
})
