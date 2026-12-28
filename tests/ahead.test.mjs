import test from "node:test"
import assert from "node:assert/strict"
import { _internal as wb } from "../index.mjs"

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const jwt = (iat, exp) => `${b64u({ alg: "RS256" })}.${b64u({ iat, exp })}.sig`
const DAY = 86400
const now = Math.floor(Date.now() / 1000)
const acct = (iat, exp) => ({
  type: "oauth", source: "browser", refresh: "r1", access: jwt(iat, exp), expires: exp * 1000,
})

test("ahead: a 2-day-old 28-day sign-in (far from expiry) is renewed for its age", () => {
  assert.equal(wb.ahead(acct(now - 2 * DAY, now - 2 * DAY + 28 * DAY)), true)
})

test("ahead: an hour-old 28-day sign-in is not yet renewed for its age", () => {
  assert.equal(wb.ahead(acct(now - 3600, now - 3600 + 28 * DAY)), false)
})

test("ahead: a 28-day sign-in within AHEAD_MS of its end is renewed", () => {
  const exp = now + 5 * DAY
  assert.equal(wb.ahead(acct(exp - 28 * DAY, exp)), true)
})

test("ahead: an expired sign-in is left to the normal stale path", () => {
  assert.equal(wb.ahead(acct(now - 29 * DAY, now - 3600)), false)
})

test("ahead: desktop sign-ins are never renewed ahead", () => {
  const exp = now + 5 * DAY
  assert.equal(wb.ahead({ ...acct(exp - 28 * DAY, exp), source: "desktop" }), false)
})

test("agedTurn: one sign-in per site is let through per AGED_GAP_MS", () => {
  const site = { id: "aged-turn-test" }
  assert.equal(wb.agedTurn(site, "acct-a"), true)
  assert.equal(wb.agedTurn(site, "acct-b"), false)
  assert.equal(wb.agedTurn(site, "acct-a"), true)
  wb.agedTurns.set(site.id, { key: "acct-a", until: Date.now() - 1 })
  assert.equal(wb.agedTurn(site, "acct-b"), true)
  assert.equal(wb.agedTurn(site, "acct-a"), false)
})
