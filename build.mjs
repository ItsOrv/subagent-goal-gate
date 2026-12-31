// Bundle core.js + index.js into ONE self-contained plugin file (OpenCode's loader doesn't resolve
// relative imports). After concatenation, every name index.js destructured from _test/_infra already
// exists as a top-level function/const from core.js, so we strip those two destructuring blocks.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
const core = readFileSync("core.js", "utf8")
let index = readFileSync("index.js", "utf8")
index = index.replace(/^\s*import\s*\{[^}]*\}\s*from\s*["']\.\/core\.js["']\s*;?\s*$/m, "")
// remove `const { ... } = _test` and `const { ... } = _infra` (possibly multi-line)
index = index.replace(/const\s*\{[\s\S]*?\}\s*=\s*_test\s*;?/m, "")
index = index.replace(/const\s*\{[\s\S]*?\}\s*=\s*_infra\s*;?/m, "")
const out = "// AUTO-BUNDLED by build.mjs — edit core.js / index.js then run `node build.mjs`. Do NOT edit here.\n\n"
  + core + "\n\n// ===== event-driven runtime (index.js) =====\n" + index
mkdirSync("dist", { recursive: true })
writeFileSync("dist/subagent-goal-gate.js", out)
console.log("bundled", out.length, "bytes")
