import test from "node:test"
import assert from "node:assert/strict"
import { _internal as wb, WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin } from "../index.mjs"

const cn = { id: "workbuddy" }
const ai = { id: "workbuddy-ai" }

test("1214 public ids map both ways and leave other models alone", () => {
  assert.equal(wb.publicIdOf(cn, "deepseek-v4.1-flash"), "deepseek-v4.1-flash-1214")
  assert.equal(wb.publicIdOf(ai, "deepseek-v4.1-flash"), "deepseek-v4.1-flash-1214")
  assert.equal(wb.publicIdOf(ai, "deepseek-v4.1-flash-sg"), "deepseek-v4.1-flash-1214-sg")
  assert.equal(wb.upstreamIdOf(cn, "deepseek-v4.1-flash-1214"), "deepseek-v4.1-flash")
  assert.equal(wb.upstreamIdOf(ai, "deepseek-v4.1-flash-1214-sg"), "deepseek-v4.1-flash-sg")
  assert.equal(wb.publicIdOf(cn, "glm-5.4"), "glm-5.4")
})

test("public display names follow the fork", () => {
  assert.equal(wb.publicNameOf(cn, "deepseek-v4.1-flash", "x"), "DeepSeek V4.1 Flash 1214")
  assert.equal(wb.publicNameOf(ai, "deepseek-v4.1-flash-sg", "x"), "DeepSeek V4.1 Flash 1214 (SG)")
})

test("static CN catalogue exposes the public id", async () => {
  const hooks = await WorkBuddyAuthPlugin({ client: {}, magpie: { option: () => false } })
  const cfg = { provider: {} }
  hooks.config(cfg)
  const m = cfg.provider.workbuddy.models["deepseek-v4.1-flash-1214"]
  assert.ok(m)
  assert.equal(m.name, "DeepSeek V4.1 Flash 1214")
  assert.equal(m.limit.context, 1000000)
})

test("JSON echo rewrites model and mirrors reasoning", async () => {
  const res = await wb.echoed(new Response(JSON.stringify({ model: "DeepSeek-V4.1-Flash", choices: [{ message: { reasoning_content: "think" } }] }), { headers: { "content-type": "application/json" } }), "deepseek-v4.1-flash-1214")
  const j = await res.json()
  assert.equal(j.model, "deepseek-v4.1-flash-1214")
  assert.equal(j.choices[0].message.reasoning, "think")
})

test("SSE echo rewrites model, mirrors reasoning and appends DONE", async () => {
  const sse = 'data: {"model":"DeepSeek-V4.1-Flash","choices":[{"delta":{"reasoning_content":"r"}}]}\n\n'
  const res = await wb.echoed(new Response(sse, { headers: { "content-type": "text/event-stream" } }), "deepseek-v4.1-flash-1214")
  const text = await res.text()
  assert.match(text, /deepseek-v4\.1-flash-1214/)
  assert.match(text, /"reasoning":"r"/)
  assert.match(text, /data: \[DONE\]\s*$/)
})

test("missing content-type is sniffed and Anthropic message_start is rewritten", async () => {
  const plain = new Response('{"model":"DeepSeek-V4.1-Flash"}', { headers: { "content-type": "text/plain" } })
  const j = await (await wb.echoed(plain, "deepseek-v4.1-flash-1214")).json()
  assert.equal(j.model, "deepseek-v4.1-flash-1214")
  const ant = new Response('event: message_start\ndata: {"type":"message_start","message":{"model":"DeepSeek-V4.1-Flash"}}\n\n', { headers: {} })
  const text = await (await wb.echoed(ant, "deepseek-v4.1-flash-1214")).text()
  assert.match(text, /deepseek-v4\.1-flash-1214/)
  assert.match(text, /data: \[DONE\]\s*$/)
})

test("catalog availability and context tags", () => {
  assert.equal(wb.modelMarkedUnavailable({ disabled: true }), true)
  assert.equal(wb.modelMarkedUnavailable({ enabled: false }), true)
  assert.equal(wb.modelMarkedUnavailable({ available: true, status: "active" }), false)
  assert.equal(wb.modelMarkedUnavailable({ tags: ["vip"] }), true)
  assert.equal(wb.modelMarkedUnavailable({ tags: ["prepaid"] }), false)
  assert.equal(wb.contextTagOf(1000000, ""), "")
  assert.equal(wb.contextTagOf(960000, ""), "960K")
  assert.equal(wb.contextTagOf(192000, "craft"), "192K · craft")
})

test("redaction removes bearer tokens, JWTs and API keys", () => {
  const s = wb.redactText("Authorization: Bearer abc.def.ghi sk-1234567890abcdef eyJabcdefgh.abcdefgh.abcdefgh")
  assert.doesNotMatch(s, /abc\.def\.ghi/)
  assert.doesNotMatch(s, /1234567890abcdef/)
  assert.doesNotMatch(s, /eyJabcdefgh/)
})

test("growth and compensation options exist only on CN and default off", async () => {
  const cnHooks = await WorkBuddyAuthPlugin({ client: {}, magpie: { option: () => false } })
  const aiHooks = await WorkBuddyAIAuthPlugin({ client: {}, magpie: { option: () => false } })
  const cnOpts = new Map(cnHooks.auth.options.map((o) => [o.key, o]))
  const aiKeys = aiHooks.auth.options.map((o) => o.key)
  assert.equal(cnOpts.get("growth_center")?.default, false)
  assert.equal(cnOpts.get("auto_compensation")?.default, false)
  assert.ok(!aiKeys.includes("growth_center"))
  assert.ok(!aiKeys.includes("auto_compensation"))
})
