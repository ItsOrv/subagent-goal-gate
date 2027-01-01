import { _test } from "../core.js"
const { parseLedger, checkContract, decide, plan, getGoal, isGiveup, sendWithFallback, shouldEarlySkip, checkRequestLog } = _test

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

console.log("# governance scope + stop-detection (v12 root-cause fixes)")
const { governs, parseTargets } = _test
const T = parseTargets("ses_TICKET\nses_PHONIX\n# a comment\n\n  ses_spaced  ")
ok(T.has("ses_TICKET") && T.has("ses_PHONIX") && T.has("ses_spaced") && T.size === 3, "parseTargets: one token per line, trims, drops blanks/comments")
ok(governs({ id: "ses_c", parentID: "ses_TICKET", outcome: "succeeded" }, T) === true, "child of targeted parent (by id), succeeded → govern")
ok(governs({ id: "ses_TICKET", parentID: null, outcome: "succeeded" }, T) === false, "the PARENT/root itself → never govern (fix #2)")
ok(governs({ id: "ses_x", parentID: "ses_OTHER", outcome: "succeeded" }, T) === false, "child of a NON-targeted parent (other project) → ignore (fix #2)")
ok(governs({ id: "ses_c", parentID: "ses_TICKET", outcome: "interrupted" }, T) === false, "stopped child (interrupted) → never resurrect (fix #1)")
ok(governs({ id: "ses_c", parentID: "ses_TICKET", outcome: "aborted" }, T) === false, "aborted child → never resurrect (fix #1)")
ok(governs({ id: "ses_c", parentID: "ses_TICKET", outcome: "succeeded" }, new Set()) === false, "empty targets → govern nothing (safe default)")
ok(governs({ id: "ses_c", parentID: null, outcome: "succeeded" }, new Set()) === false, "no parent + no targets → nothing")
// v15: opt-in by the parent's chat TITLE (agent doesn't need to know its own session id)
const TT = parseTargets("TICKET\nmy long chat name")
ok(governs({ id: "ses_c", parentID: "ses_anything", outcome: "succeeded" }, TT, "TICKET") === true, "child whose parent TITLE is opted-in → govern")
ok(governs({ id: "ses_c", parentID: "ses_anything", outcome: "succeeded" }, TT, "my long chat name") === true, "title with spaces matches")
ok(governs({ id: "ses_c", parentID: "ses_anything", outcome: "succeeded" }, TT, "OTHER") === false, "child whose parent title is NOT opted-in → ignore")
ok(governs({ id: "ses_c", parentID: "ses_anything", outcome: "interrupted" }, TT, "TICKET") === false, "stopped child still skipped even when parent title opted-in")

console.log("# stop-declaration (v13: graceful STOPPED must not be resurrected)")
const { isStopDeclaration } = _test
const GOALm = { type: "user", id: "g", text: "GOAL: hunt RCE" }
const mk = (t) => [GOALm, { type: "assistant", id: "s", finish: "stop", content: [{ type: "text", text: t }] }, { type: "idle" }]
ok(isStopDeclaration("STOPPED"), "bare STOPPED → stop")
ok(isStopDeclaration("Standing down."), "Standing down → stop")
ok(isStopDeclaration("SUBAGENT-STOPPED"), "SUBAGENT-STOPPED → stop")
ok(!isStopDeclaration("I ran a test and the request was stopped midway because the server reset the connection, so I will retry with a different payload now"), "long prose mentioning stopped → NOT a stop")
ok(decide(mk("STOPPED"), existsLoose).action === "skip", "governed child that said STOPPED → skip (no resurrect)")
ok(decide(mk("no ledger here"), existsLoose).action === "nudge", "normal non-ledger answer → still nudge (regression)")

console.log("# keep-alive: a passed subagent keeps hunting until it declares SUBAGENT-DONE")
// a valid ledger is an acceptable finding → pass (the poll loop re-wakes a STALE pass to keep hunting)
ok(decide(mk(good), existsLoose).action === "pass", "valid ledger → pass (finding accepted)")
// SUBAGENT-DONE present → hunt complete → skip (gate goes silent, never re-wakes)
ok(decide(mk(good + "\nSUBAGENT-DONE: full proof attached."), existsLoose).action === "skip", "SUBAGENT-DONE declared → skip (hunt over)")
ok(decide(mk("Reentrancy proven. SUBAGENT-DONE"), existsLoose).action === "skip", "positive SUBAGENT-DONE (bug proven) ends the hunt")
// the user's hard rule: a "no bug" conclusion may NOT end the hunt, even with SUBAGENT-DONE + a ledger
ok(decide(mk("No exploitable reentrancy bug was found.\n" + good + "\nSUBAGENT-DONE"), existsLoose).action === "nudge", "negative conclusion + SUBAGENT-DONE → nudge (keep hunting, must not quit)")
ok(decide(mk("No exploitable reentrancy bug was found.\n" + good), existsLoose).action === "nudge", "negative conclusion + valid ledger → still nudge (can't quit on 'clean target')")
// WORST CASE: a PROVEN bug that also says "no other issues found" must NOT be trapped as a give-up
ok(_test.hasPositiveFinding("Attacker drains 998 tokens via reentrancy; PoC passes.") === true, "positive-finding detector fires on a real proven bug")
ok(_test.hasPositiveFinding("No exploitable reentrancy bug was found.") === false, "positive-finding detector does NOT fire on a clean 'nothing found'")
ok(decide(mk("Attacker drains 998 tokens via reentrancy; PoC passes. No other issues found.\n" + good + "\nSUBAGENT-DONE"), existsLoose).action === "skip", "proven bug + SUBAGENT-DONE (with incidental 'no other issues') → accepted, NOT trapped")
ok(decide(mk("Attacker drains 998 tokens; PoC passes.\n" + good), existsLoose).action === "pass", "proven bug without DONE → pass (keep hunting via keep-alive, not blocked as give-up)")
// WORST CASE: context compaction scrolled the GOAL message out → a remembered goalHint keeps governance
{ const compacted = [{ type: "assistant", id: "a", finish: "stop", content: [{ type: "text", text: "no ledger" }] }, { type: "idle" }]
  ok(decide(compacted, existsLoose).action === "skip", "compacted ctx, no GOAL + no hint → skip (ungoverned)")
  ok(decide(compacted, existsLoose, "hunt RCE").action === "nudge", "compacted ctx + remembered GOAL hint → still governed (nudge), session not abandoned") }
// keep-alive timing (the poll loop re-wakes a stale pass once per CONTINUE_MS)
ok(_test.continueDue({ lastContinueTs: 0 }, 9e12) === true, "stale pass, cooldown elapsed → re-wake due")
ok(_test.continueDue({ lastContinueTs: 9e12 - 1000 }, 9e12) === false, "within cooldown → not due (no spam)")

console.log("# #4 archive-push cap: force folder re-search at most 3x, then accept a genuine no-find")
const { archiveBlindDue } = _test
ok(archiveBlindDue({ targetsSinceArchive: 3 }, { archivePushes: 0 }) === true, "blind + 0 pushes → push")
ok(archiveBlindDue({ targetsSinceArchive: 5 }, { archivePushes: 2 }) === true, "blind + 2 pushes → still push (3rd)")
ok(archiveBlindDue({ targetsSinceArchive: 9 }, { archivePushes: 3 }) === false, "blind but 3 pushes done → STOP (no dead-end loop)")
ok(archiveBlindDue({ targetsSinceArchive: 1 }, { archivePushes: 0 }) === false, "not yet blind (under stale limit) → no push")

console.log("# #5 session-scoped signal confirmation prompt (no cross-class misleading steer)")
const scp = _test.buildSignalConfirmPrompt("prove SSRF", { output: "ami-id: ami-1" }, { kind: "internal", detail: "169.254" })
ok(/this session only|THIS sub-agent|THIS GOAL/i.test(scp) && /prove SSRF/.test(scp), "confirm prompt is scoped to THIS session's goal")
ok(/different bug class/i.test(scp) && /answer exactly: OK/i.test(scp) && /do NOT invent or mislabel/i.test(scp), "confirm prompt forbids mislabeling and allows OK")

console.log("# LLM reviewer layer (v14: model-written critique, gate still rule-based)")
const { buildReviewPrompt, reviewMessage, reviewer } = _test
const rp = buildReviewPrompt("hunt RCE", "here is my answer with no table", "missing VAR-LEDGER block")
ok(/hunt RCE/.test(rp) && /missing VAR-LEDGER block/.test(rp) && /no table/.test(rp), "review prompt embeds goal, fail reason, and the answer")
// guard charter: watches folder-consult / extract-and-apply / dropped-signal (A/B/C), and is forbidden
// from dictating a file/payload/technique/next step (that would derail the subagent).
ok(/A\)/.test(rp) && /B\)/.test(rp) && /C\)/.test(rp) && /SIGNAL/i.test(rp) && /EXTRACT and APPLY/i.test(rp), "review prompt encodes the A/B/C guard charter")
ok(/which file to open/i.test(rp) && /Do NOT name any file/i.test(rp) && /answer exactly: OK/i.test(rp), "review prompt forbids dictating a path/step and allows OK")
ok(buildReviewPrompt("g", "", "f").includes("no finished answer"), "empty answer handled")
// reviewMessage: good critique is wrapped; junk/empty falls back to the static template
ok(reviewMessage("You never opened the lfi decision-map; open playbooks/lfi-decision-map.md and prove via OOB.", "f", "g").text.includes("lfi-decision-map"), "valid critique passed through")
ok(reviewMessage("You never opened the lfi decision-map; open playbooks/lfi-decision-map.md and prove via OOB.", "f", "g").usedLlm === true, "valid critique → usedLlm true")
ok(reviewMessage("", "missing VAR-LEDGER block", "GG").text.includes("append a VAR-LEDGER table row per controllable variable"), "empty critique → static fallback")
ok(reviewMessage("", "f", "g").usedLlm === false, "empty critique → usedLlm false (truthful log)")
ok(reviewMessage("short", "missing VAR-LEDGER block", "GG").text.includes("append a VAR-LEDGER table row per controllable variable"), "too-short critique → static fallback")
ok(reviewMessage("short", "f", "g").usedLlm === false, "too-short critique → usedLlm false")
ok(reviewMessage("x".repeat(40), "f", "G").text.startsWith("❌ SUBAGENT-GOAL-GATE"), "critique gets the gate header + goal line")
// reviewer adapter: present/absent detection + shape negotiation + graceful failure
ok(reviewer({}) === null, "no generate api → null (caller uses static)")
let got = null
const rvFake = reviewer({ experimental: { generate: { text: async (a) => { got = a; return "CRITIQUE-OK" } } } })
ok(typeof rvFake === "function", "generate.text present → adapter function")
ok((await rvFake("prov/model-x", "PROMPT")) === "CRITIQUE-OK", "adapter returns the model text")
ok(got && got.model && got.model.providerID === "prov" && got.model.id === "model-x", "adapter splits provider/model id (model.id shape first)")
const rvThrow = reviewer({ experimental: { generate: { text: async () => { throw new Error("boom") } } } })
ok((await rvThrow("p/m", "x")) === null, "adapter swallows throws → null (graceful fallback)")
const rvEmpty = reviewer({ generate: { text: async () => ({ text: "" }) } })
ok((await rvEmpty("p/m", "x")) === null, "adapter: empty text across shapes → null")
// quota-aware backoff: a usage/rate-limit error pauses the reviewer; a plain error does not.
globalThis.__gateLlmBackoffUntil = 0
const rvQuota = reviewer({ generate: { text: async () => { throw new Error("Free usage limit reached") } } })
await rvQuota("p/m", "x")
ok(_test.llmBackedOff() === true, "quota error → reviewer backs off")
globalThis.__gateLlmBackoffUntil = 0
await rvThrow("p/m", "x")
ok(_test.llmBackedOff() === false, "non-quota error → no backoff")
const rvOk = reviewer({ generate: { text: async () => ({ text: "a real critique that is long enough to pass" }) } })
globalThis.__gateLlmBackoffUntil = Date.now() + 999999
await rvOk("p/m", "x")
ok(_test.llmBackedOff() === false, "successful call clears backoff")

console.log("# per-response real-time layer (v17: mid-turn signal catch)")
const { extractToolEvents, toolTextOf, isTargetTool, buildResponseJudgePrompt, parseJudge } = _test
ok(toolTextOf("hi") === "hi" && toolTextOf({text:"x"}) === "x" && toolTextOf([{text:"a"},{text:"b"}]) === "a\nb", "toolTextOf handles string/obj/array")
const items2 = [
  { type:"user", id:"u", text:"GOAL: prove XSS" },
  { type:"assistant", id:"a1", finish:"tool-calls", content:[
    { type:"text", text:"let me curl" },
    { type:"tool", id:"call_1", name:"bash", state:{ status:"completed", input:{command:"curl https://t/?q=<x>"}, content:"HTTP/1.1 200 OK\n<html><x></html>" } },
    { type:"tool", id:"call_2", name:"read", state:{ status:"pending", input:{} } },
  ] },
]
const evs = extractToolEvents(items2)
ok(evs.length === 1 && evs[0].id === "call_1" && evs[0].name === "bash", "extractToolEvents returns only COMPLETED tool calls")
ok(/curl/.test(JSON.stringify(evs[0].input)) && /<x>/.test(evs[0].output), "tool event carries input + output")
ok(isTargetTool("bash", {command:"curl https://t/?q=1"}, "HTTP/1.1 200 OK") === true, "bash+curl+HTTP → target")
// domain-agnostic: working the TARGET (reading/grepping its code, running forge) is hunting work; only
// an ARCHIVE read or pure navigation is not. This is the fix for non-web (smart-contract) blindness.
ok(isTargetTool("read", {path:"nado-contracts/src/Vault.sol"}, "contract Vault {") === true, "reading TARGET contract → hunting work (target)")
ok(isTargetTool("bash", {command:"grep -rn safeTransfer nado-contracts"}, "Vault.sol: safeTransfer") === true, "grep over TARGET code → hunting work (target)")
ok(isTargetTool("bash", {command:"cd nado-contracts && forge test"}, "5 passed") === true, "forge test on target → hunting work (target)")
ok(isTargetTool("bash", {command:"grep -rn reentrancy repo-extracts/smart-contract-vulnerabilities"}, "reentrancy.md: ...") === false, "grep over the ARCHIVE → NOT target (consultation)")
ok(isTargetTool("bash", {command:"cd nado-contracts && ls"}, "src\ntest") === false, "pure navigation → neither")
const rjp = buildResponseJudgePrompt("prove XSS", evs[0])
ok(/prove XSS/.test(rjp) && /<x>/.test(rjp) && /OK/.test(rjp) && /STEER/.test(rjp), "response-judge prompt embeds goal, response, and OK/STEER protocol")
ok(parseJudge("OK").steer === false, "judge OK → no steer")
ok(parseJudge("STEER: the 200 reflected <x> unescaped — open xss-decision-map.md and fire a breakout payload").steer === true, "judge STEER → steer with directive")
ok(parseJudge("STEER: x").steer === false, "judge STEER with too-short directive → ignored")
ok(parseJudge("the response looks fine honestly").steer === false, "prose without STEER: → no steer")

console.log("# deterministic strong-signal detector (v18: never miss a blatant signal)")
const { detectStrongSignal } = _test
const dsig = (input, output, goal="prove XSS") => detectStrongSignal({ name:"bash", input, output }, goal)
// reflected payload present in BOTH request and response → hard signal
ok(dsig({command:"curl 'http://t/?q=<script>alert(1)</script>'"}, "<div>You searched: <script>alert(1)</script></div>").signal === true, "verbatim reflected <script> → signal")
ok(dsig({command:"curl 'http://t/?q=<script>alert(1)</script>'"}, "<div>You searched: <script>alert(1)</script></div>").kind === "reflect", "reflection classified as reflect")
// clean response (payload escaped / not reflected) → NO signal (no false nag)
ok(dsig({command:"curl 'http://t/?q=<script>'"}, "<div>You searched: &lt;script&gt;</div>").signal === false, "escaped reflection → no signal (no false nag)")
ok(dsig({command:"curl http://t/"}, "<html><body>Welcome home</body></html>").signal === false, "normal page → no signal")
ok(dsig({command:"curl http://t/missing"}, "HTTP/1.1 404 Not Found\nNot found").signal === false, "plain 404 → no signal")
// error / info leak (class-agnostic)
ok(dsig({command:"curl \"http://t/?id=1'\""}, "You have an error in your SQL syntax near '1''", "prove SQLi").kind === "errleak", "SQL error leak → errleak")
ok(dsig({command:"x"}, "Traceback (most recent call last):\n  File \"/app/x.py\", line 3").kind === "errleak", "python traceback → errleak")
ok(dsig({command:"curl file:///etc/passwd"}, "root:x:0:0:root:/root:/bin/bash").kind === "errleak", "/etc/passwd leak → errleak")
// SSRF internal metadata
ok(dsig({command:"curl 'http://t/fetch?u=http://169.254.169.254/'"}, "ami-id: ami-123\ninstance-identity", "prove SSRF").kind === "internal", "cloud metadata → internal")
// OOB callback
ok(dsig({command:"x"}, "GET / from abc.oast.live hit", "prove SSRF").kind === "oob", "interactsh/oast callback → oob")
// 500 to crafted input
ok(dsig({command:"curl \"http://t/?q=';id;'\""}, "HTTP/1.1 500 Internal Server Error", "prove RCE").kind === "http500", "500 to crafted input → http500")
ok(dsig({command:"curl http://t/"}, "HTTP/1.1 500 Internal Server Error").signal === false, "500 with NO crafted payload → no signal (avoid noise)")
// directive is class-aware & non-empty
{ const rd = dsig({command:"curl '?q=<script>alert(1)</script>'"}, "<script>alert(1)</script>","prove reflected XSS").directive
  ok(/reflection signal/i.test(rd) && /pursue this signal/i.test(rd) && !/repo-extracts|decision-map|which file/i.test(rd), "reflect directive names the signal and pushes pursuit, dictates no path/step") }
{ const sd = dsig({command:"x"}, "ami-id: ami-1\ninstance-identity","prove SSRF").directive
  ok(/SSRF signal/i.test(sd) && !/repo-extracts|decision-map|pivot to read/i.test(sd), "internal directive names SSRF signal, no dictated exploit step") }

console.log("# v20 hardening: goal contamination, archive-read false-signal, burst, part shapes")
ok(_test.getGoal([{type:"user",id:"g",text:"GOAL: hunt RCE"},{type:"user",id:"n",text:"❌ SUBAGENT-GOAL-GATE rejected your last turn.\nYOUR GOAL: something else\nblah"}]) === "hunt RCE", "getGoal ignores the gate's own injected messages")
ok(isTargetTool("bash", {command:"grep -r '<script>' 'C:\\\\bug bounty\\\\security-archive-complete-2026-12-20\\\\repo-extracts'"}, "xss.md: <script>alert(1)</script>") === false, "grepping the archive is NOT a target (no false signal)")
ok(isTargetTool("bash", {command:"curl -s 'http://t/?q=<script>'"}, "HTTP/1.1 200 OK\n<html>..") === true, "a real curl IS a target")
// a strong signal reading the archive must NOT fire (detect only runs on genuine target responses upstream,
// but confirm detect itself doesn't crash on archive-ish content)
ok(detectStrongSignal({name:"bash",input:{command:"grep x repo-extracts"},output:"<script>alert(1)</script>"},"prove XSS").signal === true, "detect is content-based (gating happens via isTargetTool upstream)")
// part-shape tolerance: tool-call type + output under result
ok(extractToolEvents([{type:"assistant",content:[{type:"tool-call",id:"c9",name:"fetch",state:{status:"completed",input:{url:"http://t"},output:"HTTP/1.1 200"}}]}]).length === 1, "extractToolEvents tolerates tool-call + state.output")

console.log("# v22 anti-habituation decorator + reviewer-api detection")
const { decorateNudge, escalationClause, reviewerApiName } = _test
const base = "❌ SUBAGENT-GOAL-GATE rejected your last turn: missing VAR-LEDGER block"
const d1 = decorateNudge(base, 1, 1000), d2 = decorateNudge(base, 2, 2000), d7 = decorateNudge(base, 7, 3000)
ok(d1 !== d2 && d2 !== d7 && d1 !== base, "same base text yields DIFFERENT bytes per nudge count (defeats habituation)")
ok(/\[gate-ref 1-/.test(d1) && /\[gate-ref 2-/.test(d2), "each message carries a unique gate-ref tag")
ok(d1.startsWith("❌"), "emoji preserved")
ok(/Reminder 2/.test(d2), "n=2 adds a reminder clause")
ok(/Repeat 7/.test(d7) && /immediately/.test(d7), "high n escalates wording")
ok(escalationClause(1) === "", "n=1 has no escalation clause")
ok(decorateNudge("⚡ SUBAGENT-GOAL-GATE (live): go", 3, 5).startsWith("⚡"), "lightning emoji preserved too")
ok(reviewerApiName({ experimental:{generate:{text:()=>{}}} }) === "experimental.generate.text", "detects experimental.generate.text")
ok(reviewerApiName({}) === "none", "reports none when no generation api")

console.log("# v23 deterministic archive-reference enforcement (force folder consultation)")
const { isArchiveRead, archiveStaleness, buildArchiveDirective } = _test
ok(isArchiveRead("bash", {command:"grep -r payload 'C:\\\\bug bounty\\\\security-archive-complete-2026-12-20\\\\repo-extracts'"}) === true, "grep over repo-extracts = archive read")
ok(isArchiveRead("read", {path:"C:\\\\x\\\\repo-extracts\\\\playbooks\\\\xss-decision-map.md"}) === true, "reading a repo-extracts file = archive read")
ok(isArchiveRead("bash", {command:"curl http://t/?u=repo-extracts"}) === false, "a curl that merely mentions repo-extracts is NOT an archive read")
ok(isArchiveRead("bash", {command:"ls /tmp"}) === false, "unrelated local command = not archive read")
// staleness: 4 target curls, no archive read → blind
const blindEvs = [1,2,3,4].map(i=>({name:"bash",input:{command:`curl http://t/?q=${i}`},output:"HTTP/1.1 200 OK"}))
ok(archiveStaleness(blindEvs).targetsSinceArchive === 4, "4 target reqs, 0 archive reads → targetsSinceArchive=4")
ok(archiveStaleness(blindEvs).everTouched === false, "everTouched false when archive never read")
// an archive read resets the counter
const mixed = [
  {name:"bash",input:{command:"curl http://t/?q=1"},output:"HTTP/1.1 200 OK"},
  {name:"bash",input:{command:"grep xss repo-extracts/playbooks/xss-decision-map.md"},output:("payload notes\n"+"<svg onload=alert(1)> and more technique detail\n".repeat(40))},
  {name:"bash",input:{command:"curl http://t/?q=2"},output:"HTTP/1.1 200 OK"},
]
ok(archiveStaleness(mixed).targetsSinceArchive === 1, "archive read resets staleness (1 target after it)")
ok(archiveStaleness(mixed).everTouched === true, "everTouched true after an archive read")
// domain-neutral: NEVER hardcode a web-only file (the bug that made it nonsense on a Solidity hunt);
// it points at the configured archive root and echoes the GOAL so the subagent picks the right entry.
ok(!/repo-extracts|xss-decision-map|PayloadsAllTheThings/.test(buildArchiveDirective("find a reentrancy bug", 5)), "archive directive has NO hardcoded web path (domain-neutral)")
ok(/reentrancy/i.test(buildArchiveDirective("find a reentrancy bug", 5)), "archive directive echoes the GOAL's own class, not an assumed web class")

console.log("# v24 archive detection is config-derived (works for any archive, not just bug-bounty)")
const { mentionsArchive } = _test
ok(mentionsArchive("grep x C:\\\\bug bounty\\\\security-archive-complete-2026-12-20\\\\repo-extracts\\\\a.md") === true, "legacy bug-bounty markers still match")
ok(mentionsArchive("read repo-extracts/playbooks/xss.md") === true, "repo-extracts still matches")
ok(mentionsArchive("ls /tmp/something") === false, "unrelated path does not match")
// default ARCH_ROOT (bug-bounty) is in the marker set even on a linux test host
ok(mentionsArchive("c:/bug bounty/security-archive-complete-2026-12-20/x") === true, "configured archive root (normalized, forward slashes) matches")

console.log("# v25 operator /subgoal directive")
const { getSubgoal, buildSubgoalJudgePrompt } = _test
const mku = (id,t)=>({type:"user",id,text:t})
ok(getSubgoal([mku("u1","GOAL: hunt"),mku("u2","/subgoal focus the withdraw path and write a PoC")]).text === "focus the withdraw path and write a PoC", "/subgoal form parsed")
ok(getSubgoal([mku("u1","SUBGOAL: check reentrancy in burnNlp")]).text === "check reentrancy in burnNlp", "SUBGOAL: form parsed")
ok(getSubgoal([mku("u1","GOAL: hunt"),mku("u2","just a normal message")]) === null, "no directive → null")
ok(getSubgoal([mku("u1","/subgoal first"),mku("u2","/subgoal second")]).text === "second", "latest directive wins")
ok(getSubgoal([mku("u1","/subgoal real"),mku("n","⚡ SUBAGENT-GOAL-GATE (live · operator-directive): do real")]).text === "real", "gate's own echo of the directive is ignored")
ok(getSubgoal([mku("u1","/subgoal real"),mku("n","❌ GATE CHECK rejected your last turn.\nmore\n[gate-ref 3-abcd]")]).text === "real", "rotated-header gate nudge is skipped (not mistaken for operator msg)")
ok(_test.getGoal([mku("g","GOAL: hunt rce"),mku("n","❌ SUPERVISOR NOTE rejected your last turn.\nYOUR GOAL: wrong\n[gate-ref 2-ef01]")]) === "hunt rce", "getGoal ignores rotated-header nudge that echoes YOUR GOAL")
ok(/OPERATOR DIRECTIVE/.test(buildSubgoalJudgePrompt("g","do X",{name:"bash",output:"y"})) && /do X/.test(buildSubgoalJudgePrompt("g","do X",{name:"bash",output:"y"})), "subgoal judge prompt embeds the directive")

console.log("# v26 provider-error guard (do not nudge a dead/errored turn)")
const GG = { type:"user", id:"g", text:"GOAL: hunt rce" }
const errTurn = [GG, { type:"assistant", id:"e1", finish:"error", error:{message:"429 capacity"}, content:[{type:"text",text:""}] }]
ok(decide(errTurn, existsLoose).action === "resume", "errored last turn → resume (not nudge)")
ok(/provider-error/.test(decide(errTurn, existsLoose).reason), "resume reason names provider-error")
// plan: resume respects a long cooldown so it never stacks
ok(plan(errTurn, { lastResumeTs: 0 }, 1_000_000, existsLoose).action === "resume", "first resume fires")
ok(plan(errTurn, { lastResumeTs: 1_000_000 }, 1_000_000 + 60_000, existsLoose).action === "hold", "resume within cooldown → hold (no stacking)")
ok(plan(errTurn, { lastResumeTs: 1_000_000 }, 1_000_000 + 200_000, existsLoose).action === "resume", "resume again after cooldown")
const errThenUser = [GG, { type:"assistant", id:"e1", finish:"error", error:{m:1}, content:[{type:"text",text:""}] }, { type:"user", id:"u2", text:"continue" }, { type:"assistant", id:"a2", finish:"stop", content:[{type:"text",text:"no ledger"}] }]
ok(decide(errThenUser, existsLoose).action === "nudge", "error followed by a real finished answer → still nudges (guard is only for a trailing error)")

console.log("# v27 reasoning fallback + archive-neutral static nudge")
const { asstReasoning } = _test
ok(asstReasoning({reasoning:"the answer is X"}) === "the answer is X", "reasoning string captured")
ok(asstReasoning({content:[{type:"reasoning",text:"a"},{type:"reasoning",text:"b"}]}) === "a\nb", "reasoning parts captured")
ok(asstReasoning({content:[{type:"text",text:"hi"}]}) === "", "non-reasoning content → empty (text handled elsewhere)")
// static nudge no longer hardcodes repo-extracts (reviewMessage("") falls back to NUDGE_TEXT)
ok(!/repo-extracts/.test(reviewMessage("", "missing", "find reentrancy").text), "static nudge is archive-neutral (no hardcoded repo-extracts)")

console.log("# archive-blind LLM-authored prompt (varied, guard-only)")
{ const p=_test.buildArchiveBlindPrompt("find RCE", ["shell curl https://t/x","read Vault.sol"], 9)
  ok(/do NOT name any file/i.test(p) && /recent actions/i.test(p) && /curl/.test(p), "archive-blind prompt is guard-only + shows the agent's own recent actions") }

console.log("# GUARD-CONTROL: operator policy channel")
{ const { getControlPolicies, withPolicy } = _test
  const items = [
    { type: "user", id: "u1", text: "hey guard, how's it going?" },
    { type: "assistant", id: "a1", content: [{ type: "text", text: "fine" }] },
    { type: "user", id: "u2", text: "POLICY: judge harder — reject any turn that only reads code without a payload" },
    { type: "user", id: "u3", text: "/guard focus on auth-bypass this session" },
  ]
  const pols = getControlPolicies(items)
  ok(pols.length === 2 && /judge harder/.test(pols[0].text) && /auth-bypass/.test(pols[1].text), "getControlPolicies extracts POLICY: and /guard lines, ignores chit-chat")
  // withPolicy prepends when a policy file exists; with none it returns the prompt unchanged
  ok(withPolicy("JUDGE PROMPT") === "JUDGE PROMPT" || /OPERATOR STANDING POLICY/.test(withPolicy("JUDGE PROMPT")), "withPolicy is a no-op without policy, or prepends the policy header") }

console.log("# folder reminder cadence (every 5 target actions, never capped)")
{ const { folderReminderDue, folderOnly } = _test
  const st = {}, sent = []
  for (let n = 1; n <= 30; n++) if (folderReminderDue({ targetsSinceArchive: n }, st, 5)) { sent.push(n); st.folderRemindedAt = n }
  ok(sent.join() === "5,10,15,20,25,30", "reminds at every 5th action with no cap, even if the folder was never opened")
  ok(folderReminderDue({ targetsSinceArchive: 0 }, st, 5) === false && st.folderRemindedAt === 0, "a folder consult resets the count")
  ok(folderReminderDue({ targetsSinceArchive: 4 }, st, 5) === false && folderReminderDue({ targetsSinceArchive: 5 }, st, 5) === true, "counts a full 5 again after the reset")
  ok(folderOnly("2026-12-31 [FOLDER-ONLY] x") && !folderOnly("judge harder"), "folder-only tag is recognised in the policy") }

console.log("# resume after a failure, but never after a stop order")
{ const { recoverDelay, isStopOrder, buildResumePrompt } = _test
  ok(recoverDelay(1) === 8000 && recoverDelay(2) === 16000 && recoverDelay(50) === 300000, "back-off doubles and is capped at 5 minutes")
  const u = text => ({ type: "user", text }), gate = { type: "synthetic", text: "keep going [gate-ref 1-abc]" }
  ok(isStopOrder([u("GOAL: x"), u("STOP - work is over"), gate]) === true, "stop order from the main agent is honoured, gate messages are ignored")
  ok(isStopOrder([u("STOP"), u("continue with the login flow")]) === false, "a later prompt lifts the stop")
  ok(isStopOrder([u("GOAL: find RCE. Do not stop early.")]) === false && isStopOrder([u("Stop only when proven")]) === false, "ordinary briefs are not stop orders")
  ok(/429/.test(buildResumePrompt("429", ["old"])) && /Do NOT suggest a direction/.test(buildResumePrompt("x")), "resume prompt carries the reason and forbids guidance") }

console.log("# duplicate-message guard")
{ const { normalizeBody, isDuplicateBody, rememberBody } = _test
  const a = "⚡ SUBAGENT-GOAL-GATE: go mine the folder\n[gate-ref 3-ab12cd]"
  const b = "❌ GATE-WATCH: go mine the folder\n[gate-ref 9-zz99]"   // same core, different header+ref
  ok(normalizeBody(a) === normalizeBody(b), "normalizeBody strips header + gate-ref so same core compares equal")
  let recent = rememberBody([], a)
  ok(isDuplicateBody(recent, b) === true, "a message with the same core as a recent send is a duplicate")
  ok(isDuplicateBody(recent, "⚡ SUBAGENT-GOAL-GATE: pursue the signal you dropped") === false, "a genuinely different message is not a duplicate")
  recent = rememberBody(recent, "second message")
  recent = rememberBody(recent, a)   // re-send moves it to front, no duplicate entry
  ok(recent.filter(x => x === normalizeBody(a)).length === 1, "rememberBody dedups its own store")
  let r2 = []; for (let i = 0; i < 20; i++) r2 = rememberBody(r2, "msg " + i)
  ok(r2.length <= 12, "rememberBody caps the recent store") }

console.log("# genuineness judge prompt: allows GENUINE, guard-only, shows read size")
{ const { buildFolderGenuinePrompt } = _test
  const p = buildFolderGenuinePrompt("find RCE", ["shell python probe.py", "shell curl t/x"], "read cve.yaml", 120, ["old warn"])
  ok(/\[it read 120 bytes\]/.test(p) && /EXACTLY: GENUINE/.test(p) && /TOKEN:/.test(p) && /Do NOT name a file/.test(p) && /do not reuse earlier warnings/.test(p), "genuineness prompt shows read bytes, allows GENUINE/TOKEN, stays guard-only, avoids repeats") }

console.log("# a script that names the archive path but runs code / hits target is NOT a folder read")
{ const { isArchiveRead, isTargetTool, archiveStaleness } = _test
  const A = "C:/bug bounty/security-archive-complete-2026-12-20"
  const probe = { command: "$env:PYTHONUTF8='1'; @' import socket,urllib3; root=r\"" + A + "\"; open(root+\"/cve.yaml\").read(); s.request(...) '@ | python -u -" }
  ok(isArchiveRead("shell", probe) === false, "python probe that names the archive path but runs code is NOT a folder read")
  ok(isTargetTool("shell", probe, "") === true, "...and it counts as target work instead")
  ok(isArchiveRead("read", { path: A + "/repo-extracts/cve.yaml" }) === true, "a plain read-tool of an archive file still counts as a genuine folder read")
  // a run of 6 probes that each merely name the archive path no longer resets -> counter climbs past 5
  const evs = Array.from({length:6}, () => probe).map(p => ({ name: "shell", input: p, output: "HTTP 200" }))
  ok(archiveStaleness(evs).targetsSinceArchive === 6, "archive-path-naming probes no longer reset the counter") }

console.log("# script execution counts as a target action regardless of tool name")
{ const { isTargetTool } = _test
  ok(isTargetTool("exec", { command: 'python "C:/bug bounty/research/v32/SSRF/probe_oracle.py"' }, "") === true, "python probe file counts even when tool is named 'exec'")
  ok(isTargetTool("weirdtool", { command: "node run_probe.js" }, "") === true, "node script run counts under an unknown tool name")
  ok(isTargetTool("shell", { command: 'cd "C:/x"; ls' }, "") === false, "pure navigation still does not count")
  ok(isTargetTool("read", { path: "C:/x/security-archive-complete-2026-12-20/sqli.md" }, "y".repeat(800)) === false, "an archive read still does not count as target work") }

console.log("# byte-aware folder staleness (token read does not reset, substantial read does)")
{ const { archiveStaleness } = _test
  const A = "C:/x/security-archive-complete-2026-12-20/sqli.md"
  const tok = [
    { name: "shell", input: { command: "curl https://t/1" }, output: "HTTP 200" },
    { name: "shell", input: { command: "curl https://t/2" }, output: "HTTP 200" },
    { name: "read", input: { path: A }, output: "x".repeat(120) },            // token open
    { name: "shell", input: { command: "curl https://t/3" }, output: "HTTP 200" },
  ]
  ok(archiveStaleness(tok).targetsSinceArchive === 3 && archiveStaleness(tok).everTouched === true, "a 120-byte token open does NOT reset the counter")
  const real = [ ...tok.slice(0,2), { name: "read", input: { path: A }, output: "y".repeat(2000) }, tok[3] ]
  ok(archiveStaleness(real).targetsSinceArchive === 1, "a substantial folder read DOES reset the counter") }

console.log("# full-monitoring folder audit (gate-captured actions, token read not trusted)")
{ const { classifyActions, buildFolderAuditPrompt, AUDIT_EVERY } = _test
  const evs = [
    { name: "shell", input: { command: "curl -s https://t/a" }, output: "HTTP/1.1 200 OK" },
    { name: "read", input: { path: "C:/x/security-archive-complete-2026-12-20/sqli.md" }, output: "x".repeat(40) },
    { name: "shell", input: { command: "python probe.py https://t/b" }, output: "ok" },
  ]
  const acts = classifyActions(evs)
  ok(acts.length === 3 && acts[0].kind === "target" && acts[1].kind === "folder" && acts[1].bytes === 40 && acts[2].kind === "target", "classifier splits target vs folder from gate-captured calls and records archive read size")
  ok(typeof AUDIT_EVERY === "number" && AUDIT_EVERY >= 1, "audit cadence is a positive integer")
  const p = buildFolderAuditPrompt("find sqli", acts, null, ["old warning"])
  ok(/CANNOT fake/.test(p) && /\[40 bytes\]/.test(p) && /reply with exactly: OK/i.test(p) && /NEVER name a file/.test(p) && /Do NOT reuse/.test(p), "audit prompt shows gate-captured actions with read sizes, allows OK, stays guard-only, avoids repeats") }

console.log(`\nRESULT: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
