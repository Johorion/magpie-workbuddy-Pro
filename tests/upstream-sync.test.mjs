import test from "node:test"
import assert from "node:assert/strict"

process.env.NODE_ENV = "test"
process.env.WORKBUDDY_DEVICE_TOKEN = "off"
const { _internal: wb } = await import("../index.mjs")

const site = { id: "workbuddy", name: "WorkBuddy", endpoint: "https://copilot.tencent.com", app: "5.12.3", cli: "2.185.0", ai: false }

test("0.2.90: renewedRefused counts, caps at UNSURE_MOST and accepted clears it", () => {
  const a = { type: "oauth", source: "browser", access: "access-1", refresh: "refresh-anew-1", uid: "u-anew", accountId: "acct-anew" }
  const key = site.id + "\n" + wb.invalidKey(a)
  wb.refusedAnew.clear()

  const first = wb.renewedRefused(site, undefined, a, "a chat", true)
  assert.equal(first.kind, "unknown")
  assert.equal(wb.refusedAnew.get(key).n, 1)
  assert.equal(wb.accepted(site, a, "a chat"), "renewed")
  assert.equal(wb.refusedAnew.has(key), false)

  let last
  for (let i = 1; i <= wb.UNSURE_MOST; i++) {
    last = wb.renewedRefused(site, undefined, a, "a chat", true)
    const held = wb.refusedAnew.get(key)
    assert.equal(held.n, i)
    if (i < wb.UNSURE_MOST) {
      assert.equal(last.kind, "unknown")
      held.until = 0 // simulate the wait between attempts passing
    }
  }
  assert.equal(last.kind, "renewed refused")
  assert.equal(wb.refusedAnew.get(key).ended, true)
  assert.equal(wb.renewedRefused(site, undefined, a, "a usage read", false).kind, "unknown")
})

test("0.2.101: heardText joins sentences and wavPcm converts WAV to mono PCM16", () => {
  assert.equal(wb.heardText({ text: "Hello world.Third", sentences: [{ text: "Hello world." }, { text: "Third" }] }), "Hello world. Third")
  assert.equal(wb.heardText({ text: "你好世界。第三", sentences: [{ text: "你好世界。" }, { text: "第三" }] }), "你好世界。第三")
  assert.equal(wb.heardText({ text: "kept as is", sentences: [{ text: "other" }] }), "kept as is")

  const pcm16 = Buffer.alloc(8)
  pcm16.writeInt16LE(1000, 0)
  pcm16.writeInt16LE(-1000, 2)
  pcm16.writeInt16LE(2000, 4)
  pcm16.writeInt16LE(-2000, 6)
  const wav = (tag, channels, rate, bits, data) => {
    const head = Buffer.alloc(44)
    head.write("RIFF", 0, "latin1")
    head.writeUInt32LE(36 + data.length, 4)
    head.write("WAVEfmt ", 8, "latin1")
    head.writeUInt32LE(16, 16)
    head.writeUInt16LE(tag, 20)
    head.writeUInt16LE(channels, 22)
    head.writeUInt32LE(rate, 24)
    head.writeUInt32LE(rate * channels * (bits / 8), 28)
    head.writeUInt16LE(channels * (bits / 8), 32)
    head.writeUInt16LE(bits, 34)
    head.write("data", 36, "latin1")
    head.writeUInt32LE(data.length, 40)
    return new Uint8Array(Buffer.concat([head, data]))
  }
  const mono = wb.wavPcm(wav(1, 1, 16000, 16, pcm16))
  assert.deepEqual(Buffer.from(mono), pcm16)

  const stereo = Buffer.alloc(8)
  stereo.writeInt16LE(1000, 0)
  stereo.writeInt16LE(3000, 2)
  stereo.writeInt16LE(-1000, 4)
  stereo.writeInt16LE(-3000, 6)
  const mixed = wb.wavPcm(wav(1, 2, 16000, 16, stereo))
  assert.equal(mixed.length, 4)
  assert.equal(mixed.readInt16LE(0), 2000)
  assert.equal(mixed.readInt16LE(2), -2000)

  assert.equal(wb.wavPcm(new Uint8Array(Buffer.from("not a wav"))), null)
})

test("0.2.92: enterpriseHost accepts only cloud-hosted enterprise addresses", () => {
  assert.equal(wb.enterpriseHost("acme.sso.copilot.tencent.com"), "acme.sso.copilot.tencent.com")
  assert.equal(wb.enterpriseHost("https://acme.copilot.qq.com/login?x=1"), "acme.copilot.qq.com")
  assert.equal(wb.enterpriseHost("acme.sso.codebuddy.cn"), "acme.sso.codebuddy.cn")
  assert.equal(wb.enterpriseHost("www.workbuddy.ai"), "")
  assert.equal(wb.enterpriseHost("evil.com"), "")
  assert.equal(wb.enterpriseHost(""), "")
})

test("0.2.92/0.2.95: import reads only the selected build's sign-in", () => {
  const map = JSON.stringify({
    workbuddy: { accessToken: "a-cn", refreshToken: "r-cn", domain: "www.workbuddy.cn" },
    "workbuddy-ai-1": { accessToken: "a-ai", refreshToken: "r-ai", domain: "www.workbuddy.ai" },
  })
  const cn = wb.signInsIn(map, site)
  assert.equal(cn.length, 1)
  assert.equal(cn[0].a.access, "a-cn")
  const ai = wb.signInsIn(map, { id: "workbuddy-ai", name: "WorkBuddy AI", ai: true })
  assert.equal(ai.length, 1)
  assert.equal(ai[0].a.access, "a-ai")
  const wrong = wb.signInsIn(JSON.stringify({ workbuddy: { accessToken: "a", refreshToken: "r" } }), { id: "workbuddy-ai", name: "WorkBuddy AI", ai: true })
  assert.match(wrong[0].error, /WorkBuddy sign-in; import it under WorkBuddy/)
})
