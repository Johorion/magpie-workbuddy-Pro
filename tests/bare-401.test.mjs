import test from "node:test"
import assert from "node:assert/strict"
import { _internal as wb } from "../index.mjs"

// 0.2.104: a chat's 401 without invalid_token or a WorkBuddy code must not
// spend the single-use refresh token. refusalCode reads the code from a copy
// of the body; no code (or an unreadable body) means no renewal.
test("refusalCode reads a WorkBuddy code from JSON", async () => {
  const res = new Response(JSON.stringify({ code: 11140, msg: "token expired" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  })
  assert.equal(await wb.refusalCode(res), 11140)
})

test("refusalCode is 0 for a JSON 401 without a code", async () => {
  const res = new Response(JSON.stringify({ message: "Unauthorized" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  })
  assert.equal(await wb.refusalCode(res), 0)
})

test("refusalCode is 0 for an HTML page, plain text and an empty body", async () => {
  const html = new Response("<html>401</html>", { status: 401, headers: { "content-type": "text/html" } })
  const text = new Response("Authorization Required", { status: 401, headers: { "content-type": "text/plain" } })
  const empty = new Response("", { status: 401 })
  assert.equal(await wb.refusalCode(html), 0)
  assert.equal(await wb.refusalCode(text), 0)
  assert.equal(await wb.refusalCode(empty), 0)
})

test("refusalCode leaves the original body readable", async () => {
  const res = new Response(JSON.stringify({ code: 11140 }), { status: 401, headers: { "content-type": "application/json" } })
  assert.equal(await wb.refusalCode(res), 11140)
  assert.match(await res.text(), /11140/)
})

test("refusedBy names the refusal in the renewal log", () => {
  assert.equal(wb.refusedBy(true, 0), "with invalid_token")
  assert.equal(wb.refusedBy(false, 11140), "with code 11140")
  assert.equal(wb.refusedBy(false, 0), "without invalid_token or a code")
})
