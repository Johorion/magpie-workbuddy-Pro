import test from "node:test"
import assert from "node:assert/strict"
import { _internal as wb } from "../index.mjs"

const site = { id: "workbuddy", name: "WorkBuddy", endpoint: "https://www.workbuddy.cn", app: "5.12.3", ai: false }
let seq = 0
const base = () => {
  const n = ++seq
  return { type: "oauth", access: "a-old-" + n, refresh: "r-old-" + n, expires: Date.now() + 20 * 86400e3, uid: "u1", accountId: "acct" }
}

function withFetch(fn) {
  const prev = globalThis.fetch
  globalThis.fetch = fn
  return () => { globalThis.fetch = prev }
}

test("lock fails before running fn: no refresh token is spent, error is marked locked", async () => {
  let calls = 0
  const restore = withFetch(async () => { calls++; throw new Error("should not fetch") })
  try {
    const client = { auth: { lock: async () => { throw new Error("the sign-in is being renewed by another process of magpie's; not renewed a second time") } } }
    await assert.rejects(
      wb.renew(site, base(), async () => {}, client),
      (e) => e.locked === true && /renewal lock not taken/.test(e.message),
    )
    assert.equal(calls, 0, "refresh endpoint must not be called when the lock failed")
  } finally { restore() }
})

test("old magpie stub lock (never calls fn) still falls back to the no-lock path", async () => {
  let calls = 0
  const restore = withFetch(async () => {
    calls++
    return new Response(JSON.stringify({ code: 0, data: { accessToken: "a-new", refreshToken: "r-new", expiresIn: 3600 } }), { status: 200, headers: { "content-type": "application/json" } })
  })
  try {
    const client = { auth: { lock: async () => {} } }
    const saved = []
    const next = await wb.renew(site, base(), async (n) => saved.push(n), client)
    assert.equal(calls, 1)
    assert.equal(next.access, "a-new")
    assert.equal(saved.length, 1)
  } finally { restore() }
})

test("stored sign-in that expires later is adopted without spending a refresh token", async () => {
  let calls = 0
  const restore = withFetch(async () => { calls++; throw new Error("should not fetch") })
  try {
    const a = base()
    const newer = { ...a, access: "a-newer", refresh: "r-newer", expires: a.expires + 86400e3 }
    const client = { auth: { lock: async (_opts, fn) => fn(newer) } }
    const next = await wb.renew(site, a, async () => {}, client)
    assert.equal(calls, 0)
    assert.equal(next.access, "a-newer")
    assert.equal(next.refresh, "r-newer")
  } finally { restore() }
})

test("stored sign-in that expires earlier is not adopted", async () => {
  let calls = 0
  const restore = withFetch(async () => {
    calls++
    return new Response(JSON.stringify({ code: 0, data: { accessToken: "a-new", refreshToken: "r-new", expiresIn: 3600 } }), { status: 200, headers: { "content-type": "application/json" } })
  })
  try {
    const a = base()
    const older = { ...a, access: "a-older", refresh: "r-older", expires: a.expires - 86400e3 }
    const client = { auth: { lock: async (_opts, fn) => fn(older) } }
    const next = await wb.renew(site, a, async () => {}, client)
    assert.equal(calls, 1)
    assert.equal(next.access, "a-new")
  } finally { restore() }
})
