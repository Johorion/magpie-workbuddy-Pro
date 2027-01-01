import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const { appHostFor } = await import("../src/workbuddy/turing.mjs")

test("appHostFor finds WorkBuddy-app.exe in versions/<ver> (4 levels up from the SDK)", () => {
  const root = mkdtempSync(join(process.env.TEMP || process.env.TMP || tmpdir(), "wb-host-test-"))
  try {
    const ver = join(root, "versions", "5.14.2")
    const sdk = join(ver, "resources", "app.asar.unpacked", "native", "turing-sdk")
    mkdirSync(sdk, { recursive: true })
    writeFileSync(join(ver, "WorkBuddy-app.exe"), "")
    assert.equal(appHostFor(sdk), join(ver, "WorkBuddy-app.exe"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("appHostFor returns an empty string when no host exe is above the SDK", () => {
  const root = mkdtempSync(join(process.env.TEMP || process.env.TMP || tmpdir(), "wb-host-test-"))
  try {
    const sdk = join(root, "versions", "5.14.2", "resources", "app.asar.unpacked", "native", "turing-sdk")
    mkdirSync(sdk, { recursive: true })
    assert.equal(appHostFor(sdk), "")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
