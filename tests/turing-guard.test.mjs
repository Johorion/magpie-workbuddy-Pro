import test from "node:test"
import assert from "node:assert/strict"

process.env.NODE_ENV = "test"
delete process.env.WORKBUDDY_DEVICE_TOKEN
delete process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN
delete process.env.WORKBUDDY_TURING_FAIL_OPEN
delete process.env.WORKBUDDY_TURING_URL
process.env.WORKBUDDY_TURING_SDK_DIR = "Z:\\no-such-sdk-dir"

const { _internal: wb } = await import("../index.mjs")
const { __setDeviceTokenHooks } = await import("../src/workbuddy/turing.mjs")

const cn = wb.SITES.workbuddy
const ai = wb.SITES["workbuddy-ai"]
const acc = { type: "oauth", source: "browser", access: "a", refresh: "r", uid: "u1", accountId: "acct" }
const keyAcc = { type: "api", source: "key", key: "ck_test_0000000000000000", access: "ck_test_0000000000000000", uid: "anon" }

test("withDeviceToken fails closed for a guarded CN request when minting fails", async () => {
  __setDeviceTokenHooks({ mint: async () => { throw new Error("sdk missing") }, now: () => Date.now() })
  await assert.rejects(
    () => wb.withDeviceToken(cn, acc, new Headers()),
    (e) => e instanceof wb.TuringTokenUnavailableError && e.status === 503 && e.code === "turing_token_unavailable",
  )
})

test("withDeviceToken lets WorkBuddy AI and API-key requests through untouched", async () => {
  __setDeviceTokenHooks({ mint: async () => null, now: () => Date.now() })
  const hAi = new Headers()
  assert.equal(await wb.withDeviceToken(ai, acc, hAi), hAi)
  const hKey = new Headers()
  assert.equal(await wb.withDeviceToken(cn, keyAcc, hKey), hKey)
  assert.equal(hAi.get("x-device-token"), null)
  assert.equal(hKey.get("x-device-token"), null)
})

test("withDeviceToken opt-outs: WORKBUDDY_TURING_FAIL_OPEN and WORKBUDDY_DEVICE_TOKEN=off", async () => {
  __setDeviceTokenHooks({ mint: async () => null, now: () => Date.now() })
  process.env.WORKBUDDY_TURING_FAIL_OPEN = "1"
  try {
    const h = new Headers()
    assert.equal(await wb.withDeviceToken(cn, acc, h), h)
    assert.equal(h.get("x-device-token"), null)
  } finally {
    delete process.env.WORKBUDDY_TURING_FAIL_OPEN
  }
  process.env.WORKBUDDY_DEVICE_TOKEN = "off"
  try {
    const h = new Headers()
    assert.equal(await wb.withDeviceToken(cn, acc, h), h)
    assert.equal(h.get("x-device-token"), null)
  } finally {
    delete process.env.WORKBUDDY_DEVICE_TOKEN
  }
})

test("withTuringErrorResponse turns the guard error into a 503 JSON keeping the sign-in", async () => {
  const wrapped = wb.withTuringErrorResponse(async () => {
    throw new wb.TuringTokenUnavailableError("no token")
  })
  const res = await wrapped("https://copilot.tencent.com/v2/chat/completions", {})
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  const j = await res.json()
  assert.equal(j.error.code, "turing_token_unavailable")
  assert.equal(j.error.type, "turing_token_unavailable")
  assert.match(j.error.message, /device token unavailable/i)

  const passthrough = wb.withTuringErrorResponse(async () => new Response("ok"))
  assert.equal((await passthrough("x", {})).status, 200)

  const other = wb.withTuringErrorResponse(async () => {
    throw new Error("boom")
  })
  await assert.rejects(() => other("x", {}), /boom/)
})
