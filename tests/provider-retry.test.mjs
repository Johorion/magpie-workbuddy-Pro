import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

// 0.3.26: a chat 400 "the request parameters were rejected by the
// model provider" is retried once with the same body (transient upstream
// rejection; the rebuilt request answered 200 streamed and not).
const dir = mkdtempSync(join(process.env.TEMP || process.env.TMP || tmpdir(), "wb-retry-test-"))
process.env.OPENCODE_WORKBUDDY_STATE = join(dir, "state.json")
process.env.NODE_ENV = "test"
delete process.env.WORKBUDDY_DEVICE_TOKEN
delete process.env.WORKBUDDY_TURING_URL
delete process.env.WORKBUDDY_TURING_KEY
process.env.WORKBUDDY_TURING_SDK_DIR = join(dir, "no-sdk")

const { WorkBuddyAuthPlugin } = await import("../index.mjs")
const { __setDeviceTokenHooks } = await import("../src/workbuddy/turing.mjs")

test.after(() => rmSync(dir, { recursive: true, force: true }))

const FAKE_TOKEN = "v3:" + "FAKE-RETRY-TEST-TOKEN-".repeat(4) + "END"

function oauth(over = {}) {
  const t = Math.floor(Date.now() / 1000)
  const exp = t + 60 * 86400
  return {
    type: "oauth",
    source: "browser",
    access: `access-${Date.now()}-${Math.random()}`,
    refresh: `refresh-${Date.now()}-${Math.random()}`,
    expires: exp * 1000,
    uid: "uid-retry-test",
    accountId: "acct-retry-test",
    domain: "www.workbuddy.cn",
    ...over,
  }
}

async function chatWith(handler) {
  __setDeviceTokenHooks({ mint: async () => FAKE_TOKEN, now: () => Date.now() })
  const hooks = await WorkBuddyAuthPlugin({ client: {}, magpie: { option: () => false } })
  const loader = await hooks.auth.loader(async () => oauth())
  const chats = []
  const prev = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url
    if (String(url).endsWith("/v3/config")) {
      return new Response(JSON.stringify({ code: 0, data: { models: [], agents: [] } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    chats.push(init.body)
    return handler(chats.length)
  }
  try {
    const res = await loader.fetch("https://copilot.tencent.com/v2/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    await res.text().catch(() => {})
    return { res, chats }
  } finally {
    globalThis.fetch = prev
  }
}

test("a 400 rejected by the model provider is retried once with the same body", async () => {
  const { res, chats } = await chatWith((n) => {
    if (n === 1) {
      return new Response(JSON.stringify({
        code: 11133,
        msg: "Invalid request parameters",
        extError: { message: "the request parameters were rejected by the model provider", code: "400101" },
      }), { status: 400, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ id: "x", choices: [{ message: { role: "assistant", content: "ok" } }] }), {
      status: 200, headers: { "content-type": "application/json" },
    })
  })
  assert.equal(res.status, 200)
  assert.equal(chats.length, 2, "one retry")
  const same = Buffer.isBuffer(chats[0]) ? chats[0].equals(chats[1]) : String(chats[0]) === String(chats[1])
  assert.ok(same, "the same body is sent again")
})

test("a 400 with another parameter error is not retried", async () => {
  const { res, chats } = await chatWith(() => new Response(JSON.stringify({
    code: 11133,
    msg: "Invalid request parameters",
    extError: { message: "field messages[1].content is invalid", code: "400101" },
  }), { status: 400, headers: { "content-type": "application/json" } }))
  assert.equal(res.status, 400)
  assert.equal(chats.length, 1, "no retry for a parameter error that names a field")
})
