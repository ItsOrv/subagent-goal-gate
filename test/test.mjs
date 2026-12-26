import { _test } from "../index.js"
const { parseLedger, checkContract, decide, plan, getGoal, isGiveup, hasStrongEvidence, sendWithFallback, shouldEarlySkip, checkRequestLog } = _test

let pass = 0, fail = 0
const ok = (c, m) => { if (c) { pass++; console.log("  PASS", m) } else { fail++; console.log("  FAIL", m) } }
// stubs that resolve archive files without touching disk (self-contained, no fixtures)
const existsLoose = (p) => /security-archive-complete-2026-12-20/.test(p)
const existsReal = (p) => /README\.md|decision-map\.md/i.test(p)
const freshSt = () => ({ lastBadId: null, lastNudgeTs: 0, nudges: 0, lastPassId: null, lastPassSig: "", lastSeenId: null, pending: false })
const GOAL = { type: "user", id: "g", text: "GOAL: hunt RCE on the target" }
// valid row now must also declare an observation channel (here: "response" / "200")
const good = "VAR-LEDGER\n| username | XSS | repo-extracts/PayloadsAllTheThings/XSS Injection/README.md | hit | <img> | reflected in response, 200 |"
const ansGood = { type: "assistant", id: "a", finish: "stop", content: [{ type: "text", text: good }] }

console.log("# contract")
ok(checkContract(good, existsLoose).ok, "valid ledger → ok")
ok(!checkContract(good, () => false).ok, "path not on disk → reject")
ok(!checkContract("VAR-LEDGER\nprose only", existsLoose).ok, "word only, no row → reject")
ok(checkContract("VAR-LEDGER\n| u | XSS | see note | g | p | reflected in response |\nnote: repo-extracts/payloads/owasp/x.md", existsLoose).ok, "path in evidence line (not in row) → ok")

console.log("# goal governance")
ok(getGoal([GOAL]) === "hunt RCE on the target", "getGoal extracts text")
ok(decide([ansGood], existsLoose).action === "skip", "no goal → ungoverned → skip")
ok(decide([GOAL, ansGood], existsLoose).action === "pass", "with goal → governed → pass")

console.log("# anti-laziness")
ok(isGiveup("no suitable payload found in the archive"), "give-up phrase")
const lazy = { type: "assistant", id: "b", finish: "stop", content: [{ type: "text", text: "VAR-LEDGER\n| u | XSS | n | g | p | d |\nnothing relevant found" }] }
ok(decide([GOAL, lazy], existsLoose).action === "nudge", "give-up w/o decision-map evidence → nudge")
const diligent = { type: "assistant", id: "c", finish: "stop", content: [{ type: "text", text: "VAR-LEDGER\n| u | XSS | repo-extracts/playbooks/xss-decision-map.md | read all, no reflection in response | none | n/a |\nchecked decision-map" }] }
ok(decide([GOAL, diligent], existsReal).action === "pass", "give-up WITH decision-map evidence → accepted")

console.log("# observation-channel flexibility (blind/OOB)")
const respOnly = "VAR-LEDGER\n| host | SSRF | repo-extracts/PayloadsAllTheThings/Server Side Request Forgery/README.md | tried | http://x | nochange |"
ok(!checkContract(respOnly, existsLoose).ok, "row with NO observation channel → reject (blind bug would be missed)")
const oob = "VAR-LEDGER\n| host | SSRF | repo-extracts/PayloadsAllTheThings/Server Side Request Forgery/README.md | tried | http://oob | OOB callback hit on webhook |"
ok(checkContract(oob, existsLoose).ok, "row citing OOB callback → accepted")
const pending = "VAR-LEDGER\n| comment | stored-XSS | repo-extracts/PayloadsAllTheThings/XSS Injection/README.md | planted | <svg> | pending, polling log-viewer |"
ok(checkContract(pending, existsLoose).ok, "blind payload planted, channel=pending → accepted (still polling)")
const timing = "VAR-LEDGER\n| id | SQLi | repo-extracts/PayloadsAllTheThings/SQL Injection/README.md | sleep | ' OR SLEEP(5) | timing: 5s delay |"
ok(checkContract(timing, existsLoose).ok, "timing-based signal → accepted")
const mixedOneMissing = oob + "\n| id2 | SQLi | repo-extracts/PayloadsAllTheThings/SQL Injection/README.md | x | y | z |"
ok(!checkContract(mixedOneMissing, existsLoose).ok, "if ANY row lacks a channel → reject (per-row enforcement)")

console.log("# novelty / timing / delivery / early-skip")
const sig = parseLedger(good, existsLoose).sig
ok(parseLedger(good.replace("| 200 |", "| 201 |"), existsLoose).sig === sig, "volatile-cell tweak → same sig")
const dup = [{ type: "assistant", id: "NEW", finish: "stop", content: [{ type: "text", text: good.replace("| 200 |", "| 9 |") }] }, { type: "idle" }]
ok(plan([GOAL, ...dup], { ...freshSt(), lastPassId: "OLD", lastPassSig: sig }, 9e9, existsLoose).action === "nudge", "re-posted same ledger → duplicate nudge")
const bad = [GOAL, { type: "assistant", id: "B", finish: "stop", content: [{ type: "text", text: "no ledger" }] }, { type: "idle" }]
ok(plan(bad, { ...freshSt(), nudges: 2 }, 9e9, existsLoose).delivery === "steer", "escalate to steer")
ok(shouldEarlySkip({ lastSeenId: "X", pending: true }, "X") === false, "pending → no early-skip")
ok((await sendWithFallback(async (s, t, d) => { if (d === "steer") throw new Error("x") }, "s", "t", "steer")).via === "queue(fallback)", "steer fail → queue fallback")

console.log("# per-request log")
const b = 1_000_000_000
ok(checkRequestLog([{ ts: b + 1, arch: null }, { ts: b + 2, arch: null }], b * 1000, existsReal).ok === false, "requests, zero referenced → fail")
ok(checkRequestLog([{ ts: b + 1, arch: "repo-extracts/PayloadsAllTheThings/Command Injection/README.md" }], b * 1000, existsReal).ok, "a referenced request → ok")
ok(checkRequestLog([], b * 1000, existsReal).ok, "no new requests → ok")

console.log(`\nRESULT: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
