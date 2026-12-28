import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// makeFakeTuringSdk builds a minimal domestic turing-sdk directory that
// turing.mjs's resolver accepts and turing-worker.cjs can require without a
// native addon. Tests use it to exercise local-worker precedence and the
// signing server end to end.
export function makeFakeTuringSdk(root, token) {
  const release = join(root, "build", "Release")
  mkdirSync(release, { recursive: true })
  writeFileSync(join(release, "turing_sdk.node"), "")
  writeFileSync(join(release, "turing-sdk-variant.json"), JSON.stringify({ variant: "domestic" }))
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fake-turing-sdk", version: "1.0.0", main: "index.cjs" }))
  writeFileSync(
    join(root, "index.cjs"),
    `exports.isSupported=()=>true;exports.configure=()=>{};exports.fetchDeviceToken=async()=>${JSON.stringify(token)};\n`,
  )
  return root
}
