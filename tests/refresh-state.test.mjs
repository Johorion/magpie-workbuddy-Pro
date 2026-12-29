import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"

const dir = mkdtempSync(join(process.env.TEMP || process.env.TMP || tmpdir(), "wb-refresh-state-"))
const stateFile = join(dir, "state.json")
process.env.OPENCODE_WORKBUDDY_STATE = stateFile
process.env.NODE_ENV = "test"
// These tests stub fetch to exercise the refresh state machine. Keep the
// Turing device-token minter out of the timing-sensitive 20ms assertions.
process.env.WORKBUDDY_DEVICE_TOKEN = "off"
const { _internal: wb } = await import("../index.mjs")

const site = { id: "workbuddy", name: "WorkBuddy", endpoint: "https://www.workbuddy.cn", app: "5.12.3", ai: false }
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const jwt = (iat, exp) => `${b64u({ alg: "RS256" })}.${b64u({ iat, exp })}.sig`
const DAY = 86400
let seq = 0
const acct = (over = {}) => {
  const t = Math.floor(Date.now() / 1000)
  const exp = t + 26 * DAY
  const n = ++seq
  return {
    type: "oauth", source: "browser", refresh: `r-test-${n}`, access: jwt(exp - 28 * DAY, exp),
    expires: exp * 1000, uid: `u-${n}`, accountId: "acct", domain: "www.workbuddy.cn", ...over,
  }
}

test.after(() => rmSync(dir, { recursive: true, force: true }))

test("signInGone and signInUnsure classify WorkBuddy refresh refusals", () => {
  const E = wb.WBError
  const gone = new E("WorkBuddy: refresh token failed (HTTP 400, code 12153)", 12153, 400, "refresh token failed: invalid_grant: refresh token revoked")
  assert.equal(wb.signInGone(gone), true)
  assert.equal(wb.signInUnsure(gone), false)
  assert.equal(wb.refreshRefused(gone), true)

  const revoked = new E("WorkBuddy: revoked (HTTP 401)", 12153, 401, "revoked")
  assert.equal(wb.signInGone(revoked), true)

  const unsure12153 = new E("WorkBuddy: refresh failed (HTTP 400, code 12153)", 12153, 400, "refresh token failed: temporary")
  assert.equal(wb.signInGone(unsure12153), false)
  assert.equal(wb.signInUnsure(unsure12153), true)
  assert.equal(wb.refreshRefused(unsure12153), false)

  const unsure10000 = new E("WorkBuddy: token format error (code 10000)", 10000, 400, "token format error")
  assert.equal(wb.signInGone(unsure10000), false)
  assert.equal(wb.signInUnsure(unsure10000), true)

  const serverError = new E("WorkBuddy: bad gateway (HTTP 502)", 0, 502, "bad gateway")
  assert.equal(wb.signInGone(serverError), false)
  assert.equal(wb.signInUnsure(serverError), false)

  const throttled = new E("WorkBuddy: too many requests (HTTP 429)", 0, 429, "too many requests")
  assert.equal(wb.signInUnsure(throttled), false)

  const expired = Object.assign(new E("WorkBuddy: sign-in expired", 12153, 401, "expired"), { signIn: "expired" })
  assert.equal(wb.signInGone(expired), true)
})

test("unsureRefused gives up after UNSURE_MOST identical refusals", () => {
  const key = site.id + "\n" + "r-unsure-" + Date.now()
  const e = new wb.WBError("WorkBuddy: refresh failed (HTTP 400, code 12153)", 12153, 400, "refresh token failed: temporary")
  for (let i = 1; i < wb.UNSURE_MOST; i++) {
    wb.unsureRefused(key, e)
    assert.equal(e.givenUp, undefined)
    assert.equal(wb.unsure.has(key), true)
  }
  wb.unsureRefused(key, e)
  assert.equal(e.givenUp, wb.UNSURE_MOST)
  assert.equal(wb.unsure.has(key), false)
  assert.equal(wb.refusedRefresh.get(key)?.e, e)
  assert.equal(wb.refreshRefused(e), true)
  wb.refusedRefresh.delete(key)
})

test("keepInvalid persists an invalid sign-in, survives restart, and new tokens drop it", () => {
  const a = acct({ uid: "u-persist-" + Date.now() })
  const at = Date.now() - 1000
  wb.keepInvalid(site, a, "refresh token failed: invalid_grant", at)
  const key = wb.invalidKey(a)
  assert.ok(key)
  const file = JSON.parse(readFileSync(stateFile, "utf8"))
  assert.equal(file.sites[site.id].invalid[key].tokens, wb.tokenDigest(a))

  const got = wb.invalidAt(site, a)
  assert.deepEqual(got, { at, reason: "refresh token failed: invalid_grant" })
  const why = wb.refusedSignIn(site, a)
  assert.match(why, /not sent to WorkBuddy/)
  assert.match(why, /first at/)

  const code = [
    `const m = await import(${JSON.stringify(new URL("../index.mjs", import.meta.url).href)});`,
    `const a = JSON.parse(process.argv[1]);`,
    `console.log(JSON.stringify(m._internal.invalidAt({ id: "workbuddy" }, a)));`,
  ].join("\n")
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code, JSON.stringify(a)], {
    env: { ...process.env, OPENCODE_WORKBUDDY_STATE: stateFile, NODE_ENV: "test" },
    encoding: "utf8",
  })
  assert.equal(child.status, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout.trim()), { at, reason: "refresh token failed: invalid_grant" })

  const b = { ...a, access: jwt(Math.floor(Date.now() / 1000) - DAY, Math.floor(Date.now() / 1000) + 27 * DAY), refresh: a.refresh + "-new" }
  assert.equal(wb.invalidAt(site, b), undefined)
  assert.equal(wb.invalidAt(site, a), undefined)
  const file2 = JSON.parse(readFileSync(stateFile, "utf8"))
  assert.equal(file2.sites[site.id]?.invalid?.[key], undefined)
})

test("renew refuses a persisted invalid sign-in without spending the token", async () => {
  const a = acct({ uid: "u-renew-invalid-" + Date.now() })
  wb.keepInvalid(site, a, "invalid_grant: revoked", Date.now())
  let calls = 0
  const prev = globalThis.fetch
  globalThis.fetch = async () => { calls++; throw new Error("should not fetch") }
  try {
    const client = { auth: { lock: async (_opts, fn) => fn(undefined) } }
    await assert.rejects(
      wb.renew(site, a, async () => {}, client),
      (e) => e.known === true && e.signIn === "expired",
    )
    assert.equal(calls, 0)
  } finally { globalThis.fetch = prev }
})

test("a renewal waiting for the lock takes the refusal the holder got", async () => {
  const a = acct({ uid: "u-shared-" + Date.now() })
  const key = site.id + "\n" + a.refresh
  let calls = 0
  let release
  const gate = new Promise((r) => { release = r })
  const prev = globalThis.fetch
  globalThis.fetch = async () => {
    calls++
    await gate
    return new Response(JSON.stringify({ code: 12153, msg: "refresh token failed: temporary" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    })
  }
  let tail = Promise.resolve()
  const lock = async (_opts, fn) => {
    const before = tail
    let done
    tail = new Promise((r) => { done = r })
    await before
    try { return await fn(undefined) } finally { done() }
  }
  try {
    const client = { auth: { lock } }
    const p1 = wb.renew(site, a, async () => {}, client)
    const p2 = wb.renew(site, a, async () => {}, client)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(calls, 1)
    release()
    const results = await Promise.allSettled([p1, p2])
    assert.equal(calls, 1, "the waiter must not spend the refresh token again")
    assert.equal(results[0].status, "rejected")
    assert.equal(results[1].status, "rejected")
    assert.equal(results[1].reason.shared, true)
  } finally {
    globalThis.fetch = prev
    wb.failed.delete(key)
    wb.unsure.delete(key)
    wb.refusedRefresh.delete(key)
  }
})
