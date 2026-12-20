import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
let pass = 0
let fail = 0
const check = (name, ok) => {
  if (ok) { pass++; console.log("PASS", name) }
  else { fail++; console.log("FAIL", name) }
}
check("package name", pkg.name === "@johorion/magpie-workbuddy")
check("providers dual build", Array.isArray(pkg.files) && pkg.files.includes("index.mjs"))
for (const f of ["index.mjs", "src/redact.mjs", "src/workbuddy/growth.mjs", "src/workbuddy/events.mjs", "src/workbuddy/bonus.mjs", "tests/merged.test.mjs", "scripts/doctor.mjs", "scripts/check.mjs"]) check(`file ${f}`, existsSync(join(root, f)))
const src = readFileSync(join(root, "index.mjs"), "utf8")
for (const needle of ["PUBLIC_MODEL_IDS", "deepseek-v4.1-flash-1214-sg", "function echoed", "idleTimed", "cooldownLeft", "redactText", "startGrowth", "autoCompensation"]) check(`symbol ${needle}`, src.includes(needle))
console.log(`doctor: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
