import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { makeFakeTuringSdk } from "./fake-turing-sdk.mjs"

const dir = mkdtempSync(join(process.env.TEMP || process.env.TMP || tmpdir(), "wb-turing-server-test-"))
process.env.OPENCODE_WORKBUDDY_STATE = join(dir, "state.json")
process.env.NODE_ENV = "test"
const SERVER = fileURLToPath(new URL("../scripts/turing-server.mjs", import.meta.url))
const TOKEN = "v3:" + "SERVER-FAKE-TOKEN-".repeat(5) + "END"
const SDK = makeFakeTuringSdk(join(dir, "fake-sdk"), TOKEN)

test.after(() => rmSync(dir, { recursive: true, force: true }))

async function freePort() {
  const s = net.createServer()
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve))
  const { port } = s.address()
  await new Promise((resolve) => s.close(resolve))
  return port
}

async function waitHealth(base, child, state) {
  const start = Date.now()
  while (Date.now() - start < 6000) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${state.stderr}`)
    try {
      const r = await fetch(base + "/health")
      if (r.ok) return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`server did not become ready: ${state.stderr}`)
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve()
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL") } catch {}
    }, 2000)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
    try { child.kill() } catch { resolve() }
  })
}

function launchServer(port, extraEnv = {}, extraArgs = []) {
  const state = { stdout: "", stderr: "" }
  const child = spawn(process.execPath, [SERVER, ...extraArgs], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      TURING_REMOTE_KEY: "",
      TURING_REMOTE_KEY_FILE: "",
      WORKBUDDY_TURING_SDK_DIR: SDK,
      // on win32 a host exe is required (node-hosted tokens get revoked, 12153)
      WORKBUDDY_TURING_HOST: process.execPath,
      TURING_PRODUCT_VERSION: "5.13.2",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stdout.on("data", (d) => { state.stdout += d })
  child.stderr.on("data", (d) => { state.stderr += d })
  return { child, state }
}

test("signing server: health, auth 401, token 200, expiresAt and no token in logs", async () => {
  const port = await freePort()
  const { child, state } = launchServer(port, { TURING_REMOTE_KEY: "server-key-123" })
  const base = `http://127.0.0.1:${port}`
  try {
    await waitHealth(base, child, state)
    const health = await (await fetch(base + "/health")).json()
    assert.equal(health.ok, true)
    assert.equal(health.backend, "turing-sdk")

    const unauth = await fetch(base + "/token", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    })
    assert.equal(unauth.status, 401)
    const wrong = await fetch(base + "/token", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer wrong" }, body: "{}",
    })
    assert.equal(wrong.status, 401)
    const getToken = await fetch(base + "/token")
    assert.equal(getToken.status, 405)

    const before = Date.now()
    const res = await fetch(base + "/token", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer server-key-123" },
      body: "{}",
    })
    const after = Date.now()
    assert.equal(res.status, 200)
    const j = await res.json()
    assert.equal(j.ok, true)
    assert.equal(j.token, TOKEN)
    assert.ok(j.expiresAt >= before + 4 * 60 * 1000)
    assert.ok(j.expiresAt <= after + 4 * 60 * 1000 + 1000)

    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.ok(!state.stdout.includes(TOKEN), "token is not written to server logs")
    assert.ok(!state.stderr.includes(TOKEN), "token is not written to server errors")
  } finally {
    await stopChild(child)
  }
})

test("signing server refuses to start without a key", async () => {
  const port = await freePort()
  const { child, state } = launchServer(port, {
    TURING_REMOTE_KEY: "",
    TURING_REMOTE_KEY_FILE: join(dir, "missing-key.txt"),
  })
  const code = await new Promise((resolve) => child.once("exit", resolve))
  assert.notEqual(code, 0)
  assert.match(state.stderr, /refusing to start without a key/)
})

test("signing server reads a key from --key-file", async () => {
  const port = await freePort()
  const keyFile = join(dir, "turing-key.txt")
  writeFileSync(keyFile, "\uFEFFfile-key-789\r\n")
  const { child, state } = launchServer(port, {}, ["--key-file", keyFile])
  const base = `http://127.0.0.1:${port}`
  try {
    await waitHealth(base, child, state)
    const res = await fetch(base + "/token", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer file-key-789" },
      body: "{}",
    })
    assert.equal(res.status, 200)
    const j = await res.json()
    assert.equal(j.token, TOKEN)
  } finally {
    await stopChild(child)
  }
})
