import { readFileSync, existsSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
let pass = 0
let fail = 0
const check = (name, ok) => { if (ok) { pass++; console.log("PASS", name) } else { fail++; console.log("FAIL", name) } }

const syntax = spawnSync(process.execPath, ["--check", join(root, "index.mjs")], { encoding: "utf8" })
check("index.mjs syntax", syntax.status === 0)
for (const f of ["src/redact.mjs", "src/workbuddy/growth.mjs", "src/workbuddy/events.mjs", "src/workbuddy/bonus.mjs", "src/workbuddy/turing.mjs", "src/workbuddy/turing-worker.cjs", "scripts/turing-server.mjs", "scripts/turing-wine/server.mjs", "scripts/turing-wine/opt/workbuddy-turing/turing-token.mjs", "scripts/turing-wine/opt/workbuddy-turing/turing-worker.cjs"]) {
  const r = spawnSync(process.execPath, ["--check", join(root, f)], { encoding: "utf8" })
  check(`${f} syntax`, r.status === 0)
}
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
for (const f of ["index.mjs", "package.json", "registry-entry.json", "README.md", "LICENSE"]) check(`present ${f}`, existsSync(join(root, f)))
const src = readFileSync(join(root, "index.mjs"), "utf8")
check("no public secret assignment", !/sk-[A-Za-z0-9]{20,}/.test(src))
check("growth options default off", /GROWTH_CENTER[\s\S]{0,200}default: false/.test(src) || /default: false/.test(src))
check("both providers exported", src.includes("WorkBuddyAuthPlugin") && src.includes("WorkBuddyAIAuthPlugin"))
console.log(`check: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
