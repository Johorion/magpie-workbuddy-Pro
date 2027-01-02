import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const dir = mkdtempSync(join(process.env.TEMP || process.env.TMP || tmpdir(), "wb-login-notoken-test-"))
process.env.OPENCODE_WORKBUDDY_STATE = join(dir, "state.json")
process.env.NODE_ENV = "test"
delete process.env.WORKBUDDY_DEVICE_TOKEN
delete process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN
delete process.env.WORKBUDDY_TURING_URL
delete process.env.WORKBUDDY_TURING_KEY

const { _internal: wb } = await import("../index.mjs")
const { __setDeviceTokenHooks } = await import("../src/workbuddy/turing.mjs")

test.after(() => rmSync(dir, { recursive: true, force: true }))

test("browser sign-in proceeds without a device token when no WorkBuddy desktop is installed", async () => {
  __setDeviceTokenHooks({ mint: async () => { throw new Error("no sdk") }, now: () => Date.now() })
  const calls = []
  const prev = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = String(typeof input === "string" ? input : input?.url)
    calls.push({ url, headers: new Headers(init.headers ?? {}) })
    if (url.includes("/v2/plugin/auth/state")) {
      return new Response(JSON.stringify({ code: 0, data: { state: "st-1", authUrl: "https://open.workbuddy.cn/login/x" } }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const r = await wb.browserSignIn(wb.SITES.workbuddy)
    assert.ok(r?.url?.startsWith("https://open.workbuddy.cn/login/"), "sign-in url returned: " + r?.url)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].headers.get("x-device-token"), null)
  } finally {
    globalThis.fetch = prev
  }
})
