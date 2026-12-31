import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

// Isolate state writes and make sure SDK discovery never touches the real
// machine install in this offline suite (every test either injects a fake
// minter or verifies the missing-SDK fallback).
const dir = mkdtempSync(join(process.env.TEMP || process.env.TMP || tmpdir(), "wb-turing-test-"))
process.env.OPENCODE_WORKBUDDY_STATE = join(dir, "state.json")
process.env.NODE_ENV = "test"
delete process.env.WORKBUDDY_DEVICE_TOKEN
delete process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN
delete process.env.WORKBUDDY_TURING_URL
delete process.env.WORKBUDDY_TURING_KEY
process.env.WORKBUDDY_TURING_SDK_DIR = join(dir, "no-sdk")

const { _internal: wb, WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin } = await import("../index.mjs")
const { __setDeviceTokenHooks } = await import("../src/workbuddy/turing.mjs")

test.after(() => rmSync(dir, { recursive: true, force: true }))

const cnSite = wb.SITES.workbuddy
const aiSite = wb.SITES["workbuddy-ai"]
const FAKE_TOKEN = "v3:" + "FAKE-TURING-TOKEN-FOR-OFFLINE-TESTS-".repeat(4) + "END"
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const DAY = 86400

function oauth(over = {}) {
  const t = Math.floor(Date.now() / 1000)
  const exp = t + 60 * DAY
  return {
    type: "oauth",
    source: "browser",
    access: `${b64u({ alg: "RS256" })}.${b64u({ iat: t, exp })}.sig-${Date.now()}-${Math.random()}`,
    refresh: `refresh-test-${Date.now()}-${Math.random()}`,
    expires: exp * 1000,
    uid: "uid-turing-test",
    accountId: "acct-turing-test",
    domain: "www.workbuddy.cn",
    ...over,
  }
}

let clock = Date.now()
let mintCalls = 0
let fakeToken = FAKE_TOKEN

function resetTuring() {
  clock = Date.now()
  mintCalls = 0
  fakeToken = FAKE_TOKEN
  wb.__setDeviceTokenHooks({ mint: async () => { mintCalls++; return fakeToken }, now: () => clock })
}

function stubFetch(handler) {
  const calls = []
  const prev = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
    calls.push({ url: String(url), headers })
    if (handler) return handler(String(url), headers)
    return new Response(JSON.stringify({ code: 0, data: {}, choices: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  return { calls, restore: () => { globalThis.fetch = prev } }
}

const jsonRes = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })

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

test("domestic chat carries X-Device-Token and drops synthetic machine headers", async () => {
  resetTuring()
  const auth = oauth()
  const hooks = await WorkBuddyAuthPlugin({ client: {}, magpie: { option: () => false } })
  const loader = await hooks.auth.loader(async () => auth)
  const { calls, restore } = stubFetch((url) => {
    if (url.endsWith("/v3/config")) return jsonRes({ code: 0, data: { models: [], agents: [] } })
    return jsonRes({ id: "x", choices: [] })
  })
  try {
    const res = await loader.fetch("https://copilot.tencent.com/v2/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Machine-ID": "machine-synthetic", "X-Session-ID": "session-synthetic" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    await res.text().catch(() => {})
    const chat = calls.find((c) => c.url.includes("/chat"))
    assert.ok(chat, "chat request was sent: " + calls.map((c) => c.url).join(", "))
    assert.equal(chat.headers.get("x-device-token"), FAKE_TOKEN)
    assert.equal(chat.headers.get("x-machine-id"), null)
    assert.equal(chat.headers.get("x-session-id"), null)
  } finally {
    restore()
  }
})

test("domestic models (/v3/config) carries X-Device-Token", async () => {
  resetTuring()
  const { calls, restore } = stubFetch(() => jsonRes({ code: 0, data: { models: [], agents: [] } }))
  try {
    await wb.liveModels(cnSite, oauth())
    const cfg = calls.find((c) => c.url.endsWith("/v3/config"))
    assert.ok(cfg, "config request was sent")
    assert.equal(cfg.headers.get("x-device-token"), FAKE_TOKEN)
  } finally {
    restore()
  }
})

test("domestic usage (billing meter) carries X-Device-Token", async () => {
  resetTuring()
  const { calls, restore } = stubFetch()
  try {
    const res = await wb.meterAsked(cnSite, oauth(), "/billing/meter/get-user-resource-summary", {})
    await res.text().catch(() => {})
    assert.equal(calls.length, 1)
    assert.ok(calls[0].url.includes("/billing/meter/get-user-resource-summary"))
    assert.equal(calls[0].headers.get("x-device-token"), FAKE_TOKEN)
    assert.equal(calls[0].headers.get("x-machine-id"), null)
    assert.equal(calls[0].headers.get("x-session-id"), null)
  } finally {
    restore()
  }
})

test("domestic speech (TTS) carries X-Device-Token", async () => {
  resetTuring()
  const auth = oauth()
  const hooks = await WorkBuddyAuthPlugin({ client: {}, magpie: { option: () => false } })
  const loader = await hooks.auth.loader(async () => auth)
  const { calls, restore } = stubFetch((url) => {
    if (url.includes("/agenttool/v1/tts")) {
      return new Response("event: audio\ndata: AAAA\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    return jsonRes({})
  })
  try {
    const res = await loader.fetch("https://example.invalid/v1/audio/speech", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Machine-ID": "machine-synthetic", "X-Session-ID": "session-synthetic" },
      body: JSON.stringify({ model: "tts-1", input: "hello", response_format: "mp3" }),
    })
    await res.arrayBuffer().catch(() => {})
    const tts = calls.find((c) => c.url.includes("/agenttool/v1/tts"))
    assert.ok(tts, "tts request was sent: " + calls.map((c) => c.url).join(", "))
    assert.equal(tts.headers.get("x-device-token"), FAKE_TOKEN)
    assert.equal(tts.headers.get("x-machine-id"), null)
    assert.equal(tts.headers.get("x-session-id"), null)
  } finally {
    restore()
  }
})

test("workbuddy-ai and API-key sessions never carry X-Device-Token", async () => {
  resetTuring()
  const { calls, restore } = stubFetch((url) => {
    if (url.endsWith("/v3/config")) return jsonRes({ code: 0, data: { models: [], agents: [] } })
    return jsonRes({ id: "x", choices: [] })
  })
  try {
    // international models + billing
    await wb.liveModels(aiSite, oauth({ domain: "www.workbuddy.ai" }))
    await wb.meterAsked(aiSite, oauth({ domain: "www.workbuddy.ai" }), "/billing/meter/get-user-resource-summary", {})

    // CN API-key account: models + billing
    const key = "ck_turing_test_key_000000000000"
    const keyAcc = { key, access: key, uid: "anonymous_" + key.slice(-8), source: "key" }
    await wb.liveModels(cnSite, keyAcc)
    await wb.meterAsked(cnSite, keyAcc, "/billing/meter/get-user-resource-summary", {})

    // international chat
    const aiHooks = await WorkBuddyAIAuthPlugin({ client: {}, magpie: { option: () => false } })
    const aiLoader = await aiHooks.auth.loader(async () => oauth({ domain: "www.workbuddy.ai" }))
    const aiRes = await aiLoader.fetch("https://www.workbuddy.ai/v2/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-astra", messages: [{ role: "user", content: "hi" }] }),
    })
    await aiRes.text().catch(() => {})

    // CN API-key chat
    const keyHooks = await WorkBuddyAuthPlugin({ client: {}, magpie: { option: () => false } })
    const keyLoader = await keyHooks.auth.loader(async () => ({ type: "api", key }))
    const keyRes = await keyLoader.fetch("https://copilot.tencent.com/v2/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    await keyRes.text().catch(() => {})

    assert.ok(calls.length >= 6, "expected AI/key requests: " + calls.length)
    for (const c of calls) assert.equal(c.headers.get("x-device-token"), null, `unexpected token on ${c.url}`)
    assert.equal(mintCalls, 0, "no device token minted for AI or key sessions")
  } finally {
    restore()
  }
})

test("WORKBUDDY_DEVICE_TOKEN=off disables attachment and minting", async () => {
  resetTuring()
  process.env.WORKBUDDY_DEVICE_TOKEN = "off"
  const { calls, restore } = stubFetch()
  try {
    const res = await wb.meterAsked(cnSite, oauth(), "/billing/meter/get-user-resource-summary", {})
    await res.text().catch(() => {})
    assert.equal(calls[0].headers.get("x-device-token"), null)
    assert.equal(mintCalls, 0)
  } finally {
    restore()
    delete process.env.WORKBUDDY_DEVICE_TOKEN
  }
})

test("device token cache: 4 minute TTL, single-flight, refresh after TTL", async () => {
  clock = 1_000_000
  let n = 0
  let calls = 0
  wb.__setDeviceTokenHooks({
    mint: async () => {
      calls++
      n++
      await new Promise((r) => setTimeout(r, 15))
      return "v3:" + ("cache-token-" + n).padEnd(90, "x")
    },
    now: () => clock,
  })
  const [a, b, c] = await Promise.all([wb.getDeviceToken(), wb.getDeviceToken(), wb.getDeviceToken()])
  assert.ok(a && a.startsWith("v3:"))
  assert.equal(a, b)
  assert.equal(b, c)
  assert.equal(calls, 1, "single-flight: one mint for concurrent callers")

  clock += 3 * 60_000
  assert.equal(await wb.getDeviceToken(), a)
  assert.equal(calls, 1, "cached within 4 minutes")

  clock += 61_000
  const d = await wb.getDeviceToken()
  assert.notEqual(d, a)
  assert.equal(calls, 2, "refreshed after 4 minutes")
})

test("mint failure degrades without throwing, keeps old token to 5 minute cap, backs off", async () => {
  clock = 2_000_000
  let calls = 0
  let fail = false
  let n = 0
  wb.__setDeviceTokenHooks({
    mint: async () => {
      calls++
      if (fail) throw new Error("boom v3:LEAKY-SECRET-TOKEN-VALUE")
      n++
      return "v3:" + ("kept-token-" + n).padEnd(90, "y")
    },
    now: () => clock,
  })
  const warns = []
  const prevWarn = console.warn
  console.warn = (...args) => warns.push(args.join(" "))
  try {
    const first = await wb.getDeviceToken()
    assert.ok(first && first.startsWith("v3:"))

    // past the 4 minute free cache, first mint failure: old token is still < 5 minutes old
    clock += 4 * 60_000 + 1_000
    fail = true
    assert.equal(await wb.getDeviceToken(), first, "old token kept when refresh fails within hard cap")
    assert.equal(calls, 2)

    // during backoff: no new mint attempt, old token still returned
    clock += 1_000
    assert.equal(await wb.getDeviceToken(), first)
    assert.equal(calls, 2, "backoff suppresses repeat mint attempts")

    // past the 5 minute hard cap: stale token is dropped, mint tried once more
    clock += 4 * 60_000
    assert.equal(await wb.getDeviceToken(), null)
    assert.equal(calls, 3, "stale token not returned after 5 minutes")

    // after backoff a successful mint recovers
    clock += 2 * 60_000
    fail = false
    const again = await wb.getDeviceToken()
    assert.ok(again && again.startsWith("v3:"))
    assert.notEqual(again, first)
    assert.equal(calls, 4)

    const failureWarns = warns.filter((w) => w.includes("X-Device-Token unavailable"))
    assert.equal(failureWarns.length, 1, "one warning per failure episode")
    assert.ok(!warns.some((w) => w.includes("LEAKY-SECRET-TOKEN-VALUE")), "no token material in warnings")
  } finally {
    console.warn = prevWarn
  }
})

test("domestic request fails closed when mint fails: nothing sent, 503 error, option can opt out", async () => {
  wb.__setDeviceTokenHooks({ mint: async () => { throw new Error("no sdk") }, now: () => Date.now() })
  const { calls, restore } = stubFetch()
  try {
    await assert.rejects(
      () => wb.meterAsked(cnSite, oauth(), "/billing/meter/get-user-resource-summary", {}),
      (e) => e instanceof wb.TuringTokenUnavailableError && e.code === "turing_token_unavailable" && e.status === 503,
    )
    assert.equal(calls.length, 0)
    process.env.WORKBUDDY_TURING_FAIL_OPEN = "1"
    try {
      const res = await wb.meterAsked(cnSite, oauth(), "/billing/meter/get-user-resource-summary", {})
      await res.text().catch(() => {})
      assert.equal(calls.length, 1)
      assert.equal(calls[0].headers.get("x-device-token"), null)
    } finally {
      delete process.env.WORKBUDDY_TURING_FAIL_OPEN
    }
  } finally {
    restore()
  }
})

test("missing domestic SDK returns null and warns once", async () => {
  wb.__setDeviceTokenHooks({}) // no fake minter: real resolver, bogus WORKBUDDY_TURING_SDK_DIR
  const { value, warns } = await captureWarns(async () => {
    const a = await wb.getDeviceToken()
    const b = await wb.getDeviceToken()
    return [a, b]
  })
  assert.deepEqual(value, [null, null])
  assert.equal(warns.filter((w) => w.includes("X-Device-Token unavailable")).length, 1)
  assert.ok(warns.some((w) => w.includes("WORKBUDDY_TURING_SDK_DIR")))
})
