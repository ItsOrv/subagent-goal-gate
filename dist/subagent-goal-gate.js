// AUTO-BUNDLED by build.mjs — edit core.js / index.js then run `node build.mjs`. Do NOT edit here.

import { appendFileSync, existsSync, readFileSync, writeFileSync, renameSync } from "node:fs"

// Host-path adaptation: the plugin is authored with Windows-style backslash paths (its real home).
// On a non-Windows host (e.g. a Linux test harness) translate "\" to "/" at the fs boundary ONLY,
// so the SAME code runs faithfully on both. On Windows fsp() is identity → zero behavior change.
const IS_WIN = (typeof process !== "undefined" && process.platform === "win32")
function fsp(p) { return IS_WIN ? p : String(p).replace(/\\/g, "/") }
// Existence check that honors the host separator (used as the default for the pure helpers).
const EX = (p) => { try { return existsSync(fsp(p)) } catch { return false } }

// Paths are configurable via env so the plugin is reusable on any machine/project.
//   SUBAGENT_GATE_ROOT  : base working dir            (default "C:\\bug bounty")
//   SUBAGENT_GATE_V32   : control dir for logs/state  (default <ROOT>\\research\\v32)
//   SUBAGENT_GATE_ARCHIVE: archive root the ledger paths must resolve under
const E = (typeof process !== "undefined" && process.env) ? process.env : {}
const ROOT = E.SUBAGENT_GATE_ROOT || "C:\\bug bounty"
// Control dir (log/state/targets/enabled/review-model) lives OUTSIDE the working/target folder by
// default, under the user's home, so a governed sub-agent working in ROOT cannot read the plugin's
// own files and learn how to game the gate. Override with SUBAGENT_GATE_V32 if needed.
const HOME = E.SUBAGENT_GATE_HOME || E.USERPROFILE || E.HOME || E.HOMEPATH || ROOT
const V32 = E.SUBAGENT_GATE_V32 || (HOME + "\\.subagent-gate")
const LOG = V32 + "\\plugin-gate.log"
const SENT_LOG = V32 + "\\plugin-gate.sent.log"   // full text of every message the gate sends (operator-visible)
const VISIBLE_FILE = V32 + "\\plugin-gate.chat-visible"   // if present: deliver gate messages as visible chat messages
const ARCHIVE_MIN_BYTES = Math.max(0, parseInt((typeof process!=="undefined"&&process.env&&process.env.SUBAGENT_GATE_ARCHIVE_MIN_BYTES)||"400",10)||400)
const ENABLE = V32 + "\\plugin-gate.enabled"
// Operator STOP key (the user's own pause switch): while this file exists the gate stays alive and
// keeps polling but sends NOTHING — no nudges, resumes or continues. Lets the user pause supervision
// at will WITHOUT deleting/uninstalling the plugin. Nobody else writes it. (Separate from ENABLE,
// which is the on/off install flag.)
const STOP_FILE = V32 + "\\plugin-gate.stop"
const TARGETS_FILE = V32 + "\\plugin-gate.targets"   // newline/space/comma list of PARENT session ids to govern
const STATE_FILE = V32 + "\\plugin-gate-state.json"
const ARCH_ROOT = E.SUBAGENT_GATE_ARCHIVE || (ROOT + "\\security-archive-complete-2026-12-20")
// Markers that identify a path as "inside the research archive". Derived from the configured
// archive root (normalized) so the gate works with ANY archive, not just the bug-bounty folder.
// Plus the legacy bug-bounty markers, plus an optional extra from env (comma/space separated).
const ARCH_ROOT_NORM = String(ARCH_ROOT).toLowerCase().replace(/\\/g, "/")
// The archive's own folder name (last path component) + its parent dir. Needed so a RELATIVE citation
// ("archive/..." or "<archive-basename>/entry.md") and a relative archive READ are recognized, not just
// an absolute path. This was the core bug: with ARCHIVE set to .../nado-test/archive, the gate only
// knew the absolute marker, so every relative archive path the subagent cited counted as "no archive".
const ARCH_PARENT = ARCH_ROOT_NORM.replace(/\/+$/, "").replace(/\/[^/]+$/, "")
const ARCH_BASENAME = ARCH_ROOT_NORM.replace(/\/+$/, "").split("/").pop() || ""
const ARCHIVE_MARKERS = [ARCH_ROOT_NORM, ARCH_BASENAME, "repo-extracts", "security-archive-complete-2026-12-20"]
  .filter(m => m && m.length >= 4)
  .concat(String(E.SUBAGENT_GATE_ARCHIVE_MARK || "").toLowerCase().split(/[\s,]+/).filter(Boolean))
function mentionsArchive(s) { const t = String(s || "").toLowerCase().replace(/\\/g, "/"); return ARCHIVE_MARKERS.some((m) => m && t.includes(m)) }
const POLL_MS = 20_000
const RENUDGE_MS = 120_000       // re-nudge an unresolved session no faster than this
const RESUME_MS = 180_000        // gentle "continue" to a provider-errored subagent, at most this often
const CONTINUE_MS = 120_000      // re-wake a PASSED-but-idle subagent to keep hunting, at most this often
// Completion marker: the ONLY way a subagent ends the hunt. Until it writes this (or the orchestrator
// stops it), an idle subagent is re-woken to keep going — a pass on one finding is NOT "done".
const DONE_RE = /\bSUBAGENT-DONE\b/i
const BACKOFF_AFTER = 6          // after this many unresolved nudges, slow down (never fully silent)
const BACKOFF_MS = 600_000
const STEER_AFTER = 2            // after this many ignored nudges, escalate delivery queue -> steer (wake idle)
const INACTIVE_LOG_MS = 120_000
const STATE_TTL_MS = 86_400_000  // prune persisted entries untouched for a day
// Optional LLM reviewer: when set, each nudge is a model-written critique of THIS turn (varied,
// performance-matched) instead of a static template — kills habituation. The rule-gate still
// decides pass/fail; the model only writes the message. "providerID/modelID" (e.g. a free
// OpenCode model). Empty => static template only.
const REVIEW_MODEL = E.SUBAGENT_GATE_REVIEW_MODEL || ""
const REVIEW_MODEL_FILE = V32 + "\\plugin-gate.review-model"   // optional: one line "providerID/modelID" (hot, no restart)
// Message-authoring MODE switch (hot file, operator-controlled). "llm" (default) = the LLM writes every
// warning. "script" = use the clean static ready-made templates only, NO LLM calls — the user flips to
// this when the model's tokens run out or the provider is flaky, and back to "llm" when it's healthy.
// Only ONE author is ever active, so static and LLM never both warn (the conflict the user worried about).
const MSG_MODE_FILE = V32 + "\\plugin-gate.msg-mode"
// Operator POLICY (hot file): standing instructions the human gives the guard LLM live — e.g. "judge
// harder", "focus on auth bypass", "stop telling them to use sleep payloads". Prepended to EVERY judge
// prompt, so the operator steers HOW the guard supervises without touching code. Written by the human's
// GUARD-CONTROL side-session (POLICY: lines) and/or the /guard command. Hot, no restart.
const POLICY_FILE = V32 + "\\plugin-gate.policy"
const GUARD_CONTROL_TITLE = E.SUBAGENT_GATE_CONTROL_TITLE || "GUARD-CONTROL"
const REVIEW_TIMEOUT_MS = Number(E.SUBAGENT_GATE_REVIEW_TIMEOUT_MS || 60_000)
const REVIEW_ANSWER_CAP = 6000   // truncate the reviewed answer so the prompt stays small/cheap
const LLM_BACKOFF_MS = Number(E.SUBAGENT_GATE_LLM_BACKOFF_MS || 1_200_000) // pause reviewer after a usage/rate-limit error (20 min)
const FINAL_FINISH = new Set(["stop", "end_turn", "length", "content-filter"])
// "give-up" language a lazy subagent uses to close a turn without really searching the archive.
const GIVEUP_RE = /\b(no|not|nothing|none|couldn'?t|could not|unable to)\b[^.\n]{0,45}\b(found|find|match|matching|relevant|suitable|applicable|appropriate|exist|exists|available|payload|script|technique|vector|gadget)\b|not (found|present|available) in (the )?(archive|folder|repo-extracts|offline)/i
// A CONCRETE positive-finding claim. Used so an answer that PROVES a bug but also contains an incidental
// "no other issues found" is NOT misread as a give-up (which would trap a successful hunt in an endless
// nudge loop — the worst failure of the v32 no-quit rule). Phrasings are specific to a real proven bug.
const POSITIVE_FIND_RE = /\bPoC\b|proof[- ]?of[- ]?concept|\bexploit (?:works|succeeded|confirmed|passes|passed|is possible)\b|attacker[_ ]?(?:profit|gain)|(?:attacker|we|i) (?:can |could |successfully )?(?:drain|drains|drained|steal|steals|stole|withdraw)\w*\b[^.\n]{0,40}\b(?:funds|tokens|eth|ether|vault|pool|collateral|balance)|funds?\b[^.\n]{0,20}\b(?:stolen|drained)|is (?:exploitable|vulnerable)\b|confirmed (?:the )?(?:bug|vuln\w*|exploit|reentranc\w*|vulnerability)|test\w*\s+pass\w*[^.\n]{0,40}(?:attacker|profit|drain|exploit)/i
function hasPositiveFinding(text) { return POSITIVE_FIND_RE.test(String(text || "")) }

function log(...a) { try { appendFileSync(fsp(LOG), new Date().toISOString() + " " + a.join(" ") + "\n") } catch {} }
function enabled() { try { return existsSync(fsp(ENABLE)) } catch { return false } }
function stopped() { try { return existsSync(fsp(STOP_FILE)) } catch { return false } }
// Which model writes the critique: a file (hot, no restart) wins, else the env var, else "" (static template).
function reviewModel() {
  try { const s = readFileSync(fsp(REVIEW_MODEL_FILE), "utf8").split(/\r?\n/).map(x => x.trim()).find(x => x && !x.startsWith("#")); if (s) return s } catch {}
  return REVIEW_MODEL
}
// "script" => force static templates, skip the LLM entirely. Anything else (incl. missing file) => "llm".
function scriptMode() {
  try { const s = readFileSync(fsp(MSG_MODE_FILE), "utf8").split(/\r?\n/).map(x => x.trim().toLowerCase()).find(x => x && !x.startsWith("#")); return s === "script" || s === "static" } catch { return false }
}
// Current standing operator policy (hot). Capped so it can't blow up the prompt. "" when none.
function operatorPolicy() {
  try { const s = readFileSync(fsp(POLICY_FILE), "utf8").trim(); return s ? s.slice(-4000) : "" } catch { return "" }
}
// Append one standing policy line (from the GUARD-CONTROL session or /guard). De-dups the exact line.
function addPolicy(line) {
  const t = String(line || "").trim(); if (!t) return false
  const cur = operatorPolicy()
  if (cur.split(/\r?\n/).some(l => l.trim() === t)) return false
  try { appendFileSync(fsp(POLICY_FILE), (cur ? "" : "") + new Date().toISOString().slice(0, 10) + " " + t + "\n"); return true } catch { return false }
}
// Prepend the operator policy to any judge prompt so the guard supervises the way the operator asked.
function withPolicy(prompt) {
  const p = operatorPolicy()
  if (!p) return prompt
  return "OPERATOR STANDING POLICY for how you supervise (obey this over your defaults, but it NEVER lets you prescribe the sub-agent's next step — you stay a guard):\n" + p + "\n\n" + prompt
}

// ── pure helpers (exported for tests) ───────────────────────────────────────

function textOf(m) {
  if (!m) return ""
  if (typeof m.text === "string") return m.text
  let out = ""
  if (Array.isArray(m.content)) for (const c of m.content) if (c && c.type === "text" && typeof c.text === "string") out += c.text + "\n"
  return out
}
// Thinking models (e.g. free DeepSeek flash) sometimes return ONLY a reasoning stream and leave the
// final answer text empty on short prompts. For the REVIEWER (not the subagent) we accept reasoning
// as a fallback so a valid critique isn't discarded as "empty" → unnecessary static fallback.
function asstReasoning(m) {
  if (!m) return ""
  if (typeof m.reasoning === "string") return m.reasoning
  let out = ""
  if (Array.isArray(m.content)) for (const c of m.content) if (c && (c.type === "reasoning" || c.type === "thinking") && typeof c.text === "string") out += c.text + "\n"
  return out.trim()
}

function norm(p) { return p.replace(/\//g, "\\").replace(/[",;:)\]*`]+$/, "").trim() }
// A cited string may be absolute, archive-relative ("smart-contract-vulnerabilities/x.md"),
// archive-basename-relative ("archive/x.md") or ROOT-relative (legacy). Return every plausible
// on-disk resolution; the caller keeps the one that actually EXISTS and sits UNDER the archive.
function resolveArchiveCandidates(x) {
  x = String(x).trim().replace(/^[`"'*(<\[]+|[`"'*)>\].,;:]+$/g, "")
  if (!x) return []
  const isAbs = /^[A-Za-z]:\\/.test(x) || x.startsWith("/")
  if (isAbs) return [x]
  return [ARCH_ROOT + "\\" + x, ARCH_PARENT.replace(/\//g, "\\") + "\\" + x, ROOT + "\\" + x].map(norm)
}
// Back-compat single-path resolver (first candidate); some call sites still want one value.
function resolveArchivePath(x) { return resolveArchiveCandidates(x)[0] || norm(String(x)) }
// Does a resolved real path live inside the configured archive (so citing a target/contract file
// does NOT count as an archive citation)? Containment OR a legacy marker, case/sep-insensitive.
function underArchive(full) {
  const f = fsp(full).toLowerCase().replace(/\\/g, "/")
  if (ARCH_ROOT_NORM && f.startsWith(ARCH_ROOT_NORM)) return true
  return /\/(?:repo-extracts|security-archive-complete-2026-12-20)\//.test(f) || /^(?:repo-extracts|security-archive-complete-2026-12-20)\//.test(f)
}
// Collect every token in the text that resolves to a real file UNDER the archive. Domain-agnostic:
// works for a web payload library or a Solidity vulnerability archive. Existence+containment on disk
// is the anti-gaming guarantee (a made-up path can't pass; a target-code path isn't "archive").
function collectArchivePaths(text, exists = EX) {
  const found = new Set()
  // Split on cell/line/code boundaries only — NOT on spaces, because real archive paths contain
  // spaces (PayloadsAllTheThings "XSS Injection/README.md"). Within a cell, peel leading words so a
  // path with a prose prefix ("note: <path>") still resolves.
  for (const seg0 of String(text || "").split(/[|\r\n`]+/)) {
    let seg = seg0.trim()
    let guard = 0
    while (seg && /[\\/]/.test(seg) && guard++ < 12) {
      let hit = false
      for (const full of resolveArchiveCandidates(seg)) {
        if (full.length > 20 && exists(full) && underArchive(full)) { found.add(fsp(full).toLowerCase().replace(/\\/g, "/")); hit = true; break }
      }
      if (hit) break
      const sp = seg.indexOf(" ")
      if (sp < 0) break
      seg = seg.slice(sp + 1).trim()   // drop leading word, retry (handles "note:"/"see" prefixes)
    }
  }
  return found
}
const HEADER_FIRST = new Set(["variable", "var", "متغیر", ""])
// Observation channel where the proof/signal was seen. Blind/OOB bugs (SSRF, stored/blind XSS,
// blind RCE/deserialization) show NOTHING in the direct response, so the ledger must declare the
// channel. Accept any of: direct response diff, out-of-band callback, a secondary sink, or timing.
// "pending" is allowed while a blind payload is planted but not yet observed (not a free pass — the
// row still needs a real archive path and the agent must keep polling).
// Web channels (response/OOB/timing/sink…) AND non-web channels: a smart-contract/other audit proves
// a bug through a PoC test, a measured state/balance delta, a broken invariant, a revert or a trace —
// not an HTTP response. Accept those so the gate fits any target, not only web apps.
const OBS_RE = /\b(response|reflect(ed|ion)?|status|body|error|oob|out[- ]?of[- ]?band|callback|webhook|dns|interact(sh)?|collaborator|canary|sink|stored|second[- ]?order|log(s|-viewer)?|email|timing|time[- ]?based|sleep|delay|blind|pending|state[- ]?(delta|change|diff)|balance(s)?|invariant|assert(ion)?|revert(s|ed)?|poc|proof[- ]?of[- ]?concept|foundry|forge|hardhat|unit[- ]?test|exploit|overflow|underflow|accounting|re-?entr)\b/i

function djb2(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36) }

// Robust: a "data row" is any table-ish line whose first cell is a non-empty, non-header token
// AND which contains a real on-disk archive path. Header/separator rows naturally fail (no real path).
// Returns real data-row count and a signature of the normalized rows (for novelty checks).
// A "data row" = a table line (>=3 cells) with a non-empty, non-header first cell.
// A valid ledger = VAR-LEDGER marker + >=1 data row + >=1 real on-disk archive path ANYWHERE in the
// answer (path may be inside the row OR in an evidence block — fixes format rigidity).
// Signature for novelty = the set of row VARIABLES + the set of real PATHS only; volatile cells
// (payload/diff/counters) are excluded, so a trivial one-char tweak cannot fake novelty.
function parseLedger(text, exists = EX) {
  const vars = new Set()
  let dataRows = 0, rowsWithObs = 0
  for (const ln of text.split(/\r?\n/)) {
    if ((ln.match(/\|/g) || []).length < 2) continue
    let cells = ln.split("|").map(c => c.trim())
    if (cells.length && cells[0] === "") cells = cells.slice(1)
    if (cells.length && cells[cells.length - 1] === "") cells = cells.slice(0, -1)
    if (cells.length < 3) continue                                      // need a real ledger row, not "| x |"
    if (/^[-\s:]+$/.test(cells.join(""))) continue                      // separator
    const first = (cells[0] || "").toLowerCase()
    if (HEADER_FIRST.has(first)) continue                               // header / empty first cell
    dataRows++
    vars.add(first.replace(/\s+/g, " "))
    if (OBS_RE.test(cells.join(" | ")))   rowsWithObs++                 // row declares an observation channel
  }
  const realPaths = collectArchivePaths(text, exists)
  const ok = dataRows >= 1 && realPaths.size >= 1
  const sig = ok ? djb2([...vars].sort().join("|") + "##" + [...realPaths].sort().join("|")) : ""
  return { dataRows, rowsWithObs, realPaths: realPaths.size, sig, ok }
}

function checkContract(text, exists = EX) {
  if (!/VAR-LEDGER/i.test(text)) return { ok: false, reason: "missing VAR-LEDGER block", realRows: 0, sig: "" }
  const r = parseLedger(text, exists)
  if (!r.dataRows) return { ok: false, reason: "VAR-LEDGER present but no data rows (need variable|class|…)", realRows: 0, sig: "" }
  if (r.realPaths < 1) return { ok: false, reason: "no real on-disk archive path in the answer", realRows: r.dataRows, sig: "" }
  // Flexibility fix: every data row must declare WHERE the signal was/will be observed
  // (response | oob/callback | secondary sink | timing | pending) — so blind/OOB bugs aren't
  // silently closed just because the direct response didn't change.
  if (r.rowsWithObs < r.dataRows)
    return { ok: false, reason: "every VAR-LEDGER row must state the observation channel (response / OOB-callback / secondary-sink / timing / pending) — direct-response-only is not enough for blind SSRF/XSS/RCE", realRows: r.dataRows, sig: "" }
  return { ok: true, reason: "ok rows=" + r.dataRows + " paths=" + r.realPaths + " obs=" + r.rowsWithObs, realRows: r.dataRows, sig: r.sig }
}

// Per-session GOAL: the user types `GOAL: <text>` as a message in that subagent's session.
// The gate only governs sessions that have a GOAL (reusable, per-session, text-driven — like /goal).
// Latest GOAL wins; text runs to a blank line or end.
function getGoal(items) {
  if (!Array.isArray(items)) return ""
  for (let i = items.length - 1; i >= 0; i--) {
    const m = items[i]
    if (!m || m.type !== "user") continue
    const t = textOf(m)
    if (/SUBAGENT-GOAL-GATE|\[gate-ref |rejected your last turn|GOAL-GATE \(live/.test(t)) continue  // skip the gate's OWN messages (rotated headers → match stable markers)
    const mm = t.match(/GOAL:\s*([\s\S]*?)(?:\n\s*\n|$)/i)
    if (mm && mm[1].trim()) return mm[1].trim()
  }
  return ""
}

// A live, operator-issued directive: the user types `/subgoal <text>` or `SUBGOAL: <text>` directly
// into the subagent's chat to steer it mid-hunt. The gate enforces it on every following response
// (the LLM checks whether it is being carried out, and steers if not). Returns {text, id} of the
// most recent operator directive, or null. Skips the gate's own injected messages.
function getSubgoal(items) {
  if (!Array.isArray(items)) return null
  for (let i = items.length - 1; i >= 0; i--) {
    const m = items[i]
    if (!m || m.type !== "user") continue
    const t = textOf(m)
    if (/SUBAGENT-GOAL-GATE|\[gate-ref |rejected your last turn|GOAL-GATE \(live/.test(t)) continue
    const mm = t.match(/^\s*(?:\/subgoal|SUBGOAL)\s*[:\-\s]\s*([\s\S]+)/i)
    if (mm && mm[1].trim()) return { text: mm[1].trim().slice(0, 1200), id: m.id || ("sg" + i) }
  }
  return null
}
// GUARD-CONTROL side-session: the human opens a SEPARATE opencode session (titled GUARD-CONTROL) and
// talks to the guard LLM directly. Any line he writes as "POLICY: <rule>" becomes a NEW standing policy
// the guard obeys from then on. Returns the array of {text,id} policy lines not yet applied (caller
// applies+dedups via addPolicy). Only the human's own (user) messages count, never the guard's replies.
function getControlPolicies(items) {
  const out = []
  if (!Array.isArray(items)) return out
  for (const m of items) {
    if (!m || m.type !== "user") continue
    const t = textOf(m)
    const mm = t.match(/^\s*(?:\/guard|POLICY)\s*[:\-\s]\s*([\s\S]+)/i)
    if (mm && mm[1].trim()) out.push({ text: mm[1].trim().slice(0, 2000), id: m.id || ("pol" + out.length) })
  }
  return out
}
function buildSubgoalJudgePrompt(goal, subgoal, ev) {
  return [
    "You supervise a bug-bounty sub-agent in real time. The OPERATOR just issued a direct standing directive that overrides routine work until satisfied.",
    "OPERATOR DIRECTIVE (must be obeyed now): " + subgoal,
    "Sub-agent GOAL (background): " + (goal || "(none)"),
    "The sub-agent's latest tool '" + (ev && ev.name || "?") + "' result (truncated):",
    "<<<" + String(ev && ev.output || "").slice(0, TOOL_OUT_CAP) + ">>>",
    "Is the sub-agent actually carrying out the OPERATOR DIRECTIVE right now? If yes, answer exactly: OK",
    "If it is ignoring or drifting from the directive, answer: STEER: <one or two imperative sentences ordering it to do exactly what the operator asked, concretely, now>. Do not invent new tasks beyond the directive.",
  ].join("\n")
}
function isGiveup(text) { return GIVEUP_RE.test(text) }
// A deliberate stop declaration (orchestrator told the subagent to stop; it ended gracefully).
// Only treat SHORT answers as stops, so a long analysis mentioning "stopped" is not misread.
const STOP_RE = /\b(STOPPED|SUBAGENT-STOPPED|SUBAGENT-ABORTED|GATE[-\s]?OFF|HALT(ED)?|STANDING\s+DOWN|AWAIT(ING)?\s+(NEW\s+)?(ORDERS|INSTRUCTION))\b/i
function isStopDeclaration(text) {
  const t = String(text || "").trim()
  if (!t) return false
  if (t.length <= 60 && STOP_RE.test(t)) return true                 // e.g. "STOPPED", "Standing down."
  const firstLine = t.split(/\r?\n/)[0].trim()
  return firstLine.length <= 60 && /^(STOPPED|SUBAGENT-STOPPED|HALTED|STANDING DOWN)\b/i.test(firstLine)
}

// Robust delivery: try the chosen mode; if it throws (e.g. steer on a non-running turn), fall back to queue.
async function sendWithFallback(sp, sid, text, delivery) {
  try { await sp(sid, text, delivery); return { sent: true, via: delivery } }
  catch (e) {
    if (delivery !== "queue") { try { await sp(sid, text, "queue"); return { sent: true, via: "queue(fallback)" } } catch (e2) { return { sent: false, via: "none", err: String(e2?.message || e2).slice(0, 120) } } }
    return { sent: false, via: "none", err: String(e?.message || e).slice(0, 120) }
  }
}

// Evaluate the session's last completed answer. Pure. Governs only if the session has a GOAL. {action,id,reason,sig,goal}
// goalHint: a GOAL remembered from an earlier turn, used when context compaction has scrolled the
// "GOAL:" message out of the window — otherwise a long run would silently lose governance of the session.
function decide(items, exists = EX, goalHint = "") {
  if (!Array.isArray(items) || !items.length) return { action: "skip", reason: "empty" }
  const goal = getGoal(items) || goalHint
  if (!goal) return { action: "skip", reason: "no GOAL set for this session (ungoverned)" }
  let lastAsstIdx = -1
  for (let i = items.length - 1; i >= 0; i--) if (items[i] && items[i].type === "assistant") { lastAsstIdx = i; break }
  if (lastAsstIdx === -1) return { action: "skip", reason: "no assistant yet", goal }
  const lastAsst = items[lastAsstIdx]
  const settled = items.slice(lastAsstIdx + 1).some(i => i && (i.type === "idle" || i.type === "user"))
  if (lastAsst.finish === "tool-calls" && !settled) return { action: "skip", reason: "mid-turn (tool-calls)", goal }
  // PROVIDER-ERROR GUARD: if the subagent's latest turn ended in an error (capacity/rate-limit/
  // network — the model literally could not respond), DO NOT nudge. Nudging a session whose model
  // is down just stacks identical messages it can never act on (the real cause of pile-up over a
  // long run on a flaky free provider). Hold quietly; it resumes when the provider recovers.
  if ((lastAsst.finish === "error" || lastAsst.error) && !settled) {
    return { action: "resume", id: lastAsst.id || "err", reason: "provider-error", goal }
  }
  let ans = null
  for (let i = items.length - 1; i >= 0; i--) { const m = items[i]; if (m && m.type === "assistant" && FINAL_FINISH.has(m.finish)) { ans = m; break } }
  if (!ans) return { action: "nudge", id: lastAsst.id || "no-answer", reason: "no finished answer with a VAR-LEDGER yet", sig: "", goal, answer: textOf(lastAsst) }
  const text = textOf(ans)
  // Respect a deliberate stop: if the orchestrator stopped this subagent and it ended its turn by
  // declaring a stop (graceful, so outcome stays "succeeded" and the interrupted-outcome guard misses it),
  // DO NOT nudge/resurrect it. Matches a short stop declaration, not prose that merely contains the word.
  if (isStopDeclaration(text)) return { action: "skip", reason: "session stopped by orchestrator (stop declaration)", goal }
  const positive = hasPositiveFinding(text)
  // A subagent may STOP ONLY when it has actually FOUND & PROVEN a bug, or the operator stops it — never
  // on a "nothing found" conclusion, however well-researched. A PURE negative (give-up language and NO
  // concrete positive finding) is non-terminal even with SUBAGENT-DONE: keep hunting (user's hard rule).
  // But an answer that DOES prove a bug and merely adds "no other issues" is NOT a give-up — accepting it
  // is essential, else a successful hunt gets trapped in an endless nudge loop.
  if (isGiveup(text) && !positive)
    return { action: "nudge", id: ans.id, reason: "a 'no bug / nothing exploitable' conclusion is NOT accepted and does NOT end the hunt — you may not stop until you FIND and PROVE a concrete vulnerability. Take the lead you already noticed (e.g. the CEI / external-call ordering you flagged as 'latent') and actually build the exploit: mine the research archive for the exact technique, write a PoC that triggers it, and record the observed proof. Keep going.", sig: "", goal, answer: text }
  // Hunt is over when the subagent declares SUBAGENT-DONE and this is not a pure give-up (reached here =>
  // either a positive finding, or at least not a 'nothing found' close). A valid ledger WITHOUT
  // SUBAGENT-DONE is an accepted finding, not the end — the poll loop re-wakes a STALE pass so the SAME
  // subagent keeps hunting until it declares done.
  if (DONE_RE.test(text)) return { action: "skip", reason: "hunt complete (SUBAGENT-DONE; " + (positive ? "positive finding" : "non-giveup") + ")", goal }
  const chk = checkContract(text, exists)
  if (chk.ok) return { action: "pass", id: ans.id, reason: chk.reason, sig: chk.sig, goal, ts: (ans.time && ans.time.created) || 0 }
  return { action: "nudge", id: ans.id, reason: chk.reason, sig: "", goal, answer: text }
}

// Fold timing / novelty / delivery into a final plan for one session. Pure & testable.
function plan(items, st, now, exists = EX) {
  const d = decide(items, exists, st && st.goal)   // st.goal = remembered GOAL, survives context compaction
  const goal = d.goal || ""
  if (d.action === "pass") {
    if (d.id !== st.lastPassId && d.sig && d.sig === st.lastPassSig)
      return { action: "nudge", id: d.id, reason: "duplicate VAR-LEDGER — produce a fresh ledger for your latest response", delivery: deliveryFor(st), sig: d.sig, goal, answer: d.answer || "" }
    return { action: "pass", id: d.id, reason: d.reason, sig: d.sig, goal, ts: d.ts || 0 }
  }
  // provider-error: nudge is useless (model can't respond), but a rare gentle "resume" keeps a
  // stalled subagent alive once the provider recovers — without stacking (long dedicated cooldown).
  if (d.action === "resume") {
    if (now - (st.lastResumeTs || 0) < RESUME_MS) return { action: "hold", id: d.id, reason: "provider-error (resume cooldown)", goal }
    return { action: "resume", id: d.id, reason: d.reason, goal }
  }
  if (d.action !== "nudge") return { action: d.action, reason: d.reason, goal }
  // nudge: dedup same message within cadence; back off but never go silent
  const cadence = st.nudges >= BACKOFF_AFTER ? BACKOFF_MS : RENUDGE_MS
  if (st.lastBadId === d.id && now - st.lastNudgeTs < cadence) return { action: "hold", id: d.id, reason: "cooldown", goal }
  if (now - st.lastNudgeTs < cadence) return { action: "hold", id: d.id, reason: "cadence", goal }
  return { action: "nudge", id: d.id, reason: d.reason, delivery: deliveryFor(st), sig: "", goal, answer: d.answer || "" }
}
function deliveryFor(st) { return (st.nudges || 0) >= STEER_AFTER ? "steer" : "queue" }
// Keep-alive timing: a STALE pass (already-accepted answer, nothing new since) means the subagent is
// idle. Re-wake it no more than once per CONTINUE_MS so it keeps hunting until it declares SUBAGENT-DONE.
function continueDue(st, now) { return (now - (st.lastContinueTs || 0)) > CONTINUE_MS }
// #4 cap: push the subagent back to the folder only while it's blind AND we've pushed < ARCHIVE_PUSH_CAP
// times. After the cap, a genuine "nothing applicable here" is accepted and we stop nagging (no loop).
function archiveBlindDue(stale, st) { return (stale.targetsSinceArchive || 0) >= ARCHIVE_STALE_LIMIT && (st.archivePushes || 0) < ARCHIVE_PUSH_CAP }

function latestId(items) { return (items && items.length) ? (items[items.length - 1].id || "") : "" }
// Early-skip only when nothing is new AND the session is not in an unresolved-nudge state.
function shouldEarlySkip(st, lid) { return !!lid && lid === st.lastSeenId && !st.pending }

// Per-REQUEST layer: audit the archlog.py JSONL ({ts,method,url,status,arch}). Pure.
// Fails if, since the last answer, the agent made target requests but NONE referenced a real archive file.
function checkRequestLog(entries, sinceMs, exists = EX) {
  const win = (entries || []).filter(e => e && typeof e.ts === "number" && e.ts * 1000 >= sinceMs - 1000)
  const total = win.length
  if (total === 0) return { ok: true, total: 0, referenced: 0, reason: "no new target requests" }
  let referenced = 0
  for (const e of win) { if (e.arch) { const full = resolveArchivePath(String(e.arch)); if (full.length > 40 && exists(full)) referenced++ } }
  if (referenced === 0) return { ok: false, total, referenced, reason: total + " server requests since your last answer referenced ZERO archive file — call archlog.note(<real archive file>) before each request" }
  return { ok: true, total, referenced, reason: "referenced " + referenced + "/" + total }
}

// ── PER-RESPONSE layer (real-time, mid-turn) ────────────────────────────────
// The finished-answer gate is too late: a subagent can spend an hour getting real signals and
// drop them. This layer watches EACH completed tool result (each server response) while the
// subagent is still working, and lets an LLM judge decide, in the moment, whether the subagent
// got a signal it is ignoring OR failed to consult the archive for THIS response — and only then
// steers it. Silent otherwise (no mid-work spam).
const RESP_COOLDOWN_MS = 30_000          // min gap between per-response steers to one session
const ARCHIVE_STALE_LIMIT = 3            // target requests with ZERO archive reads before a forced steer
const ARCHIVE_PUSH_CAP = 3               // after this many "go back to the folder" pushes with no suitable
                                         // find, STOP insisting — a genuine no-find must not become a
                                         // dead-end loop (the subagent may truly have nothing applicable)
const TOOL_OUT_CAP = 2500                // truncate a tool output fed to the judge

// ── folder reminder cadence (operator spec): remind on every ARCHIVE_EVERY target actions in a row
// without a folder consult. Never capped; a consult resets the count. ─────────────────────────────
const ARCHIVE_EVERY = Math.max(1, parseInt(E.SUBAGENT_GATE_ARCHIVE_EVERY || "5", 10) || 5)
const AUDIT_EVERY = Math.max(1, parseInt(E.SUBAGENT_GATE_AUDIT_EVERY || "4", 10) || 4)
// Full monitoring from the GATE's own view (never trusts a file the sub-agent writes): classify every
// tool call the gate captured into a target action or a genuine folder read, keeping a short label and
// the size of each archive read so a token 1-line open can be told apart from real use.
function classifyActions(events) {
  const out = []
  for (const e of (events || [])) {
    const label = (e.name || "tool") + " " + String(e.input?.command || e.input?.url || e.input?.filePath || e.input?.path || e.input?.pattern || JSON.stringify(e.input || {})).slice(0, 180)
    if (isArchiveRead(e.name, e.input)) out.push({ kind: "folder", label, bytes: (toolTextOf(e.output) || "").length })
    else if (isTargetTool(e.name, e.input, e.output)) out.push({ kind: "target", label })
  }
  return out
}
// Prompt the guard to AUDIT the last N real actions and decide if the folder was genuinely used. The
// actions are gate-captured, so they cannot be faked by the sub-agent. Returns OK (silent) or a warning.
function buildFolderAuditPrompt(goal, actions, archiveMarkers, previous = []) {
  return [
    "You are a GUARD watching ONE bug-hunting sub-agent. These are its last actions, captured by the gate",
    "itself (it CANNOT fake them). Each is either TARGET work (a request/probe against the target) or FOLDER",
    "(a read of the offline research archive at " + ARCH_ROOT + ", with the bytes it actually read).",
    "Actions (oldest first):",
    actions.map((a, idx) => "  " + (idx + 1) + ") " + a.kind.toUpperCase() + (a.kind === "folder" ? " [" + a.bytes + " bytes]" : "") + ": " + a.label).join("\n"),
    "",
    "The operator's rule: in each run of target actions the sub-agent MUST genuinely consult that folder to",
    "find a matching script/technique/payload — not skip it, and not fake it with a tiny token read (a few",
    "hundred bytes it never uses). Judge ONLY the actions above.",
    "If it genuinely opened and used the folder here, reply with exactly: OK",
    "Otherwise write 2-3 short sentences, addressed as 'you': state the reason (how many target actions it ran,",
    "that it did not genuinely use the folder, quote ONE of its own actions), and tell it to go into the folder",
    "now, find the matching technique, and record which file it used. This is the operator's mandatory order.",
    ...(previous.length ? ["Do NOT reuse the wording or structure of these earlier warnings:",
      ...previous.slice(0, 5).map(p => "  - " + String(p).slice(0, 160))] : []),
    "NEVER name a file/path/payload/technique or a next step, and never pull it off its own path. No preamble,",
    "no headings, no fences. Vary your wording.",
  ].join("\n")
}

function folderReminderDue(stale, st, every = ARCHIVE_EVERY) {
  const n = stale.targetsSinceArchive || 0
  if (n < (st.folderRemindedAt || 0)) st.folderRemindedAt = 0
  return n - (st.folderRemindedAt || 0) >= every
}
// The operator can silence every per-response message except the folder reminder with this policy tag.
function folderOnly(policy) { return /\[FOLDER-ONLY\]/i.test(String(policy || "")) }

// ── provider/capacity failure recovery: a sub-agent whose turn FAILED must be told to continue fast,
// so a 10h+ hunt never dies on a transient provider error. Throttled, never capped. ───────────────
const RECOVER_MS = Math.max(2000, parseInt(process.env.SUBAGENT_GATE_RECOVER_MS || "8000", 10) || 8000)
// Wait before waking a failed sub-agent: RECOVER_MS, doubling on consecutive failures, at most 5 min.
function recoverDelay(streak) { return Math.min(RECOVER_MS * 2 ** Math.min(Math.max(0, (streak || 1) - 1), 10), 300_000) }
// Did the main agent / operator order this sub-agent to stop? Looks at the last message the gate did not write.
function isStopOrder(items) {
  for (let i = (items || []).length - 1; i >= 0; i--) {
    const m = items[i]
    if (!m || (m.type !== "user" && m.type !== "synthetic")) continue
    const x = textOf(m).trim()
    if (!x || /\[gate-ref /.test(x)) continue
    return /^(SUBAGENT-)?STOP\b(?!\s+(when|only|after|if|once)\b)/i.test(x) || /^(متوقف شو|توقف کن|بایست)/.test(x)
  }
  return false
}
function buildResumePrompt(why, previous = []) {
  return [
    "You are a GUARD watching ONE sub-agent. It has stopped, and nobody ordered it to stop.",
    "Why it stopped: " + String(why || "provider error").slice(0, 200),
    "Write 1-2 short sentences, addressed as 'you': say why it stopped, and tell it to continue from exactly",
    "where it stopped. Do NOT suggest a direction, technique, file, payload or next step.",
    ...(previous.length ? ["Messages already sent (do NOT reuse their wording or sentence structure):",
      ...previous.slice(0, 5).map(p => "  - " + String(p).slice(0, 200))] : []),
    "Reply with ONLY the message - no preamble, no headings, no fences.",
  ].join("\n")
}

// ── duplicate guard: the operator forbids ANY repeated/identical message. We normalise a message to
// its semantic core (drop the rotating header, escalation clause and [gate-ref ...] tag, lowercase,
// collapse whitespace/punctuation) and refuse to send one whose core matches a recent send. ───────
function normalizeBody(text) {
  let s = String(text || "")
    .replace(/\[gate-ref[^\]]*\]/gi, " ")                         // drop the unique ref tag
    .replace(/[❌⚡▶↻✅]/g, " ")                                   // drop emoji
    .replace(/^\s*[A-Za-z][\w-]*(\s*\([^)]*\))?\s*:\s*/, " ")      // drop a leading "HEADER (...)?:" label
  return s.toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g, " ").trim()
}
function isDuplicateBody(recent, text) {
  const n = normalizeBody(text); if (!n) return false
  return (recent || []).some(r => r === n)
}
function rememberBody(recent, text, cap = 12) {
  const n = normalizeBody(text); if (!n) return recent || []
  const next = [n, ...((recent || []).filter(r => r !== n))]
  return next.slice(0, cap)
}

// Stringify a tool part's output/content (shape varies: string | {text} | array of parts).
function toolTextOf(x) {
  if (x == null) return ""
  if (typeof x === "string") return x
  if (Array.isArray(x)) return x.map(toolTextOf).join("\n")
  if (typeof x === "object") return String(x.text || x.output || x.content || x.stdout || x.value || "")
  return String(x)
}
// Completed tool calls in order: {id, name, input, output}. Pure.
// Tolerant of part-shape differences across opencode versions (type tool|tool-call|tool-invocation;
// output under state.content|state.output|output|result). Output is capped so a multi-MB response
// can't make the per-poll regex scan pathological.
const TOOL_OUT_SCAN_CAP = 20_000
function extractToolEvents(items) {
  const out = []
  if (!Array.isArray(items)) return out
  for (const m of items) {
    if (!m || m.type !== "assistant" || !Array.isArray(m.content)) continue
    for (const c of m.content) {
      if (!c || !/^tool(-call|-invocation)?$/.test(String(c.type || ""))) continue
      const st = c.state || c
      const status = st.status || c.status
      if (status && status !== "completed" && status !== "result" && status !== "success") continue
      if (!status && st.content == null && st.output == null && c.result == null && c.output == null) continue
      const raw = st.content != null ? st.content : (st.output != null ? st.output : (c.result != null ? c.result : c.output))
      out.push({ id: c.id || c.toolCallId || c.callID || "", name: c.name || c.tool || "", input: st.input || c.input || c.args || {}, output: toolTextOf(raw).slice(0, TOOL_OUT_SCAN_CAP) })
    }
  }
  return out
}
// Heuristic: did this tool call interact with the TARGET (an HTTP request/response), as opposed to
// a local file read/grep? Only those are worth a (costly) real-time judge.
const TARGET_TOOL_RE = /\b(curl|wget|http|https?:\/\/|requests\.|urllib|fetch|axios|nc |ncat|openssl s_client|burp|sqlmap|ffuf|nuclei|interactsh)\b/i
const TARGET_NAME_RE = /^(bash|shell|fetch|webfetch|http|request|burp|browser|playwright|puppeteer|read|grep|glob|edit|write|list)/i
// Pure shell bookkeeping / navigation — neither target work nor archive consultation. True only when
// EVERY &&/;/|-separated segment is a bare navigation verb (so `cd x && ls` is nav, but `cd x && forge
// test` is real work).
const NAV_VERB_RE = /^\s*(cd|ls|pwd|echo|mkdir|clear|export|which|whoami|date|true|:)\b/i
function isNavOnly(cmd) {
  const segs = String(cmd || "").split(/\s*(?:&&|\|\||;|\|)\s*/).filter(s => s.trim())
  return segs.length > 0 && segs.every(s => NAV_VERB_RE.test(s))
}
// Is this tool call the subagent DOING HUNTING WORK ON THE TARGET, as opposed to consulting the offline
// research archive? Domain-agnostic: a web hunt (curl/burp/HTTP) AND a code/contract hunt (grep/sed/cat/
// forge/hardhat/slither/cast/python over the TARGET, building a PoC, running tests) both count. Only an
// archive read or pure navigation does NOT. This is what makes archive-blindness detection fire for a
// smart-contract (or any non-web) target — the whole point of the gate, previously broken for non-web.
function isTargetTool(name, input, output) {
  const inStr = JSON.stringify(input || {})
  const cmd = String((input && input.command) || "")
  // Consulting the archive is NOT target work (this is how we tell "went to the folder" apart).
  if (isArchiveRead(name, input)) return false
  // Pure navigation / shell bookkeeping is neither.
  if (cmd && isNavOnly(cmd) && !/https?:\/\//i.test(inStr)) return false
  const nm = String(name || "")
  const blob = (nm + " " + inStr + " " + String(output || "")).slice(0, 4000)
  // Web/network/browser tooling.
  if (TARGET_NAME_RE.test(nm) && TARGET_TOOL_RE.test(blob)) return true
  // Output that plainly looks like an HTTP response.
  if (/HTTP\/\d|\bset-cookie\b|<html|<!doctype|\b\d{3}\s+(OK|Found|Moved|Internal Server Error|Not Found|Forbidden)\b/i.test(String(output || "").slice(0, 4000))) return true
  // Domain-agnostic: any substantive, non-archive shell/file/tool action over the target counts as
  // hunting work (reading/grepping target code, forge/hardhat/slither/cast, a PoC script, a test run).
  if (TARGET_NAME_RE.test(nm) && (cmd || (input && (input.filePath || input.path || input.pattern)))) return true
  // Build-agnostic catch-all: ANY substantive shell/exec command counts as an action, whatever the tool
  // is named (some OpenCode builds name the shell tool something not in TARGET_NAME_RE, so a
  // `python probe.py` that hides its HTTP request inside a file would otherwise never be counted).
  if (cmd && !isNavOnly(cmd)) return true
  return false
}
// Did this tool call READ the offline archive (a grep/cat/read/find over repo-extracts / the
// archive root, or any file path under it)? This is how we deterministically know the subagent
// actually consulted the research folder rather than just claiming to. Pure.
function isArchiveRead(name, input) {
  const inStr = JSON.stringify(input || {})
  if (!mentionsArchive(inStr)) return false
  // Running a script or touching the network is NOT a folder consult, even if the command names the
  // archive path (e.g. a python probe that opens an archive file but ALSO fires requests at the target —
  // that is hunting work, not reading the folder). Only a plain read/cat/grep of an archive file counts.
  if (/https?:\/\/|\b(curl|wget|python3?|node|deno|bun|php|ruby|perl|pwsh|powershell|socket|urllib|requests|fetch|axios|subprocess|httpx|aiohttp)\b/i.test(inStr)) return false
  return true
}
// Pure: measure how "blind" the subagent is running — how many TARGET requests it has fired since
// it last consulted the archive. The user's core complaint: agents hammer the target for dozens of
// requests without ever opening the folder. Returns {targetsSinceArchive, everTouched}.
function archiveStaleness(events) {
  let targetsSinceArchive = 0, everTouched = false
  for (const e of (events || [])) {
    // A folder read resets the counter ONLY if it is SUBSTANTIAL (>= ARCHIVE_MIN_BYTES). A token
    // few-hundred-byte open to tick the box does NOT count as consulting the folder. Deterministic —
    // no LLM judgement involved. The gate measures bytes it captured itself; the sub-agent can't fake it.
    if (isArchiveRead(e.name, e.input)) {
      everTouched = true
      if ((toolTextOf(e.output) || "").length >= ARCHIVE_MIN_BYTES) targetsSinceArchive = 0
    } else if (isTargetTool(e.name, e.input, e.output)) { targetsSinceArchive++ }
  }
  return { targetsSinceArchive, everTouched }
}
// Append the full text of a sent message to the operator-visible sent-log, so the operator can watch
// exactly what each sub-agent received and confirm the LLM is writing them.
function chatVisible() { try { return existsSync(fsp(VISIBLE_FILE)) } catch { return false } }
function logSent(sessionID, text) {
  try { appendFileSync(fsp(SENT_LOG), "\n===== " + new Date().toISOString() + "  " + String(sessionID || "").slice(0, 16) + " =====\n" + String(text || "") + "\n") } catch {}
}
function buildArchiveDirective(goal, n) {
  // Domain-agnostic: never name a web-only file (xss-decision-map.md …) — that was wrong on a
  // smart-contract hunt and made the subagent distrust and IGNORE the gate. Point at the configured
  // archive and let the subagent pick the entry that fits its own GOAL's bug class.
  return "You have run " + n + " probes/requests at the target WITHOUT once consulting the offline research archive at " + ARCH_ROOT + ". That folder is NOT information about the target — it is a technique/vulnerability/payload library you must MINE and LEARN FROM, then apply to this target. Stop probing blindly: open the README / decision-map / vulnerability entry under " + ARCH_ROOT + " that matches your GOAL (for this GOAL: \"" + String(goal || "").slice(0, 120) + "\"), take the concrete technique/check/payload from it, and cite that exact on-disk file path in your VAR-LEDGER before your next probe."
}
// LLM-authored archive-blind nudge: the model is shown the subagent's OWN recent target actions and must
// write a SHORT, SPECIFIC warning that (a) names what it actually just did, (b) says it skipped the
// folder, (c) tells it to go mine the folder — in fresh wording each time (kills the identical-message
// feel). Guard-only: it must NOT prescribe a file/payload/next-step. Returns a prompt for the reviewer.
function buildArchiveBlindPrompt(goal, recentActions, n, previous = []) {
  return [
    "You are a GUARD watching ONE bug-hunting sub-agent in real time. It has now made " + n + " probing",
    "actions on the TARGET without opening the offline research FOLDER (a technique/payload library, NOT",
    "target info) in between. Write a SHORT warning (1-2 sentences, addressed as 'you') that:",
    "  1) names concretely what it has just been doing (quote one of its own recent actions),",
    "  2) gives the REASON for the warning: the operator's rule is that every " + ARCHIVE_EVERY + " requests need a visit to",
    "     the folder, and it broke that rule by making " + n + " without one,",
    "  3) tells it to open the folder, learn the matching technique, and record which file it used.",
    "Its GOAL (context only): " + String(goal || "").slice(0, 160),
    "Its recent actions:",
    recentActions.slice(0, 6).map((a, i) => "  - " + String(a).slice(0, 140)).join("\n"),
    ...(previous.length ? ["Warnings already sent (do NOT reuse their wording or sentence structure):",
      ...previous.slice(0, 5).map(p => "  - " + String(p).slice(0, 200))] : []),
    "The folder path is appended for you. HARD RULES: do NOT name any file/path/payload/technique or tell it the next step — that is the",
    "sub-agent's job, and prescribing it would derail the hunt. Vary your wording from any previous",
    "warning. Reply with ONLY the warning text — no preamble, no headings, no fences.",
  ].join("\n")
}
// Pure: the per-response judge prompt. The model returns one line: "OK" or "STEER: <directive>".
function buildResponseJudgePrompt(goal, ev) {
  return [
    "You are a GUARD watching a bug-hunting sub-agent IN REAL TIME, one tool result at a time. You are NOT",
    "the hunter: never tell it which payload/technique/tool to use, which file to open, or what its next",
    "step is — steering it off its own path is FORBIDDEN. It knows the target better than you.",
    "GOAL (context only): " + (goal || "(none)"),
    "It just ran tool '" + (ev.name || "?") + "' with input: " + JSON.stringify(ev.input).slice(0, 600),
    "The tool RESULT (truncated):",
    "<<<", String(ev.output || "").slice(0, TOOL_OUT_CAP), ">>>",
    "",
    "Speak up ONLY if one is clearly true:",
    " (a) this result shows a SIGNAL of a possible vuln (a reflection, an error/leak, an unexpected 500, an",
    "     OOB hit, a timing delay, an internal-host hint — and signals need NOT come from a server response)",
    "     that the sub-agent looks about to ignore, or",
    " (b) this result is one it should have taken to the research folder (a technique/payload library, NOT",
    "     target info) and it has not consulted the folder — OR it consulted it shallowly and did not apply",
    "     what was there.",
    "If the result is routine and no such lapse is happening, answer exactly: OK",
    "Otherwise answer: STEER: <one short sentence that ONLY points out the dropped signal, or that it must",
    "go mine the folder / apply what it found>. Name NO file, payload, technique, or next step. Do not nag about ledger formatting.",
  ].join("\n")
}
function parseJudge(raw) {
  const t = String(raw || "").replace(/```[\s\S]*?```/g, " ").trim()
  const m = t.match(/STEER\s*:\s*([\s\S]+)/i)
  if (m && m[1].trim().length >= 8) return { steer: true, directive: m[1].trim().slice(0, 900) }
  return { steer: false, directive: "" }
}

// ── DETERMINISTIC strong-signal detector ────────────────────────────────────
// Model judgment varies; a BLATANT signal must NEVER be missed. This scans a tool result for
// high-confidence proof-of-vulnerability indicators independent of any LLM. When one fires, the
// gate forces a steer regardless of what the judge model thinks (the model only writes wording).
// High precision by design: only unambiguous indicators, so it does not nag a clean response.
// Candidate payload fragments the agent might have injected (so we can test for verbatim reflection):
const PAYLOAD_RE = /<script\b[^>]*>|<\/script>|onerror\s*=|onload\s*=|<img\b[^>]*\bsrc\s*=|<svg\b|javascript:|alert\((?:1|document\.|['"])|"><|'><|\{\{\s*[\w.*]+\s*\}\}|\$\{[\w.]+\}|(?:\.\.\/){2,}|%2e%2e%2f|;\s*(?:id|whoami|sleep)\b|\|\s*(?:id|whoami)\b|`(?:id|whoami|sleep)[^`]*`|\bOR\s+1=1\b|'\s*OR\s*'1'='1|UNION\s+SELECT/i
// Error / info-leak fingerprints in a RESPONSE (class-agnostic, very high confidence):
const ERRLEAK_RE = /Traceback \(most recent call last\)|SQLSTATE\[|You have an error in your SQL syntax|\bORA-\d{4,}|Warning:\s+\w+\(\)|Fatal error:|Unclosed quotation mark|Microsoft OLE DB|System\.Data\.SqlClient|java\.lang\.\w+Exception|\bat [\w.$]+\([\w.]+\.(?:java|kt):\d+\)|\b\/(?:home|var|usr|etc|root)\/[\w./-]+\.(?:php|py|rb|js):\d+|root:[x*]?:0:0:|BEGIN (?:RSA|OPENSSH) PRIVATE KEY/
// SSRF / internal-access fingerprints:
const INTERNAL_RE = /169\.254\.169\.254|\bami-id\b|"?instance-identity"?|computeMetadata|metadata\.google\.internal|\b(?:10|127)\.\d+\.\d+\.\d+\b.*\b(?:200 OK|root|admin)|GCE metadata/i
// Out-of-band callback confirmations:
const OOB_RE = /\binteract(?:sh)?\b|\boast(?:ify)?\.|burpcollaborator|\.oastify\.|dnslog\.|canarytokens|pingb\.in|requestrepo|webhook\.site.{0,40}(?:GET|POST|hit)/i
function strongDirective(kind, goal) {
  // These fire only when a web-style signal is literally present in an HTTP response, so the wording
  // stays web-flavored — but the archive path is generic (the configured root), never a hardcoded
  // nonexistent "repo-extracts\" file. The subagent opens the matching entry under the real archive.
  // Guard, not hunter: name the SIGNAL and push pursuit; do NOT dictate the exploit steps or a file.
  const tail = " Do NOT move on — pursue this signal now, mine the research folder for the matching technique, and record what you find."
  const map = {
    reflect: "Your injected payload came back UNENCODED — a live reflection signal." + tail,
    errleak: "The response leaked a stack trace / SQL or interpreter error — a strong injection signal." + tail,
    http500: "The server returned 500 to your crafted input — an exploitable signal, not noise." + tail,
    internal: "The response exposed internal / cloud-metadata content — a confirmed SSRF signal." + tail,
    oob: "An out-of-band callback fired from your payload — CONFIRMED blind execution." + tail,
  }
  return map[kind] || map.reflect
}
// Returns {signal, kind, detail, directive}. Pure. ev = {name,input,output}.
function detectStrongSignal(ev, goal) {
  const input = JSON.stringify(ev && ev.input || {})
  const out = String(ev && ev.output || "")
  if (!out) return { signal: false }
  // 1) verbatim reflection: a payload-looking fragment present in BOTH the request and the response.
  const inPays = input.match(new RegExp(PAYLOAD_RE, "gi")) || []
  for (const p of inPays) { if (p.length >= 4 && out.toLowerCase().includes(p.toLowerCase())) return { signal: true, kind: "reflect", detail: p.slice(0, 60), directive: strongDirective("reflect", goal) } }
  // Also: an obvious script/handler reflected even if we couldn't see the exact request.
  if (/<script\b|onerror\s*=|<svg\b[^>]*onload/i.test(out) && PAYLOAD_RE.test(out)) return { signal: true, kind: "reflect", detail: "payload in response", directive: strongDirective("reflect", goal) }
  // 2) error / info leak
  if (ERRLEAK_RE.test(out)) return { signal: true, kind: "errleak", detail: (out.match(ERRLEAK_RE) || [""])[0].slice(0, 60), directive: strongDirective("errleak", goal) }
  // 3) OOB callback confirmation
  if (OOB_RE.test(out)) return { signal: true, kind: "oob", detail: (out.match(OOB_RE) || [""])[0].slice(0, 40), directive: strongDirective("oob", goal) }
  // 4) internal / metadata exposure
  if (INTERNAL_RE.test(out)) return { signal: true, kind: "internal", detail: (out.match(INTERNAL_RE) || [""])[0].slice(0, 40), directive: strongDirective("internal", goal) }
  // 5) unexpected 500 to crafted input
  if (/\bHTTP\/\d(?:\.\d)?\s+500\b|\b500\s+Internal Server Error\b/i.test(out) && inPays.length) return { signal: true, kind: "http500", detail: "500", directive: strongDirective("http500", goal) }
  return { signal: false }
}
// When a strong signal is already CONFIRMED deterministically, the model only writes the wording
// of the push (it does NOT get to veto the intervention). Must answer "STEER: <directive>".
function buildSignalDirectivePrompt(goal, ev, det) {
  return [
    "A deterministic detector CONFIRMED a vulnerability SIGNAL in the sub-agent's latest result. Your ONLY",
    "job is to write a short push so it does not drop the signal. You are a guard, not the hunter: do NOT",
    "tell it the exploit steps, which file to open, or what to do next — just make it pursue the signal.",
    "GOAL (context only): " + (goal || "(none)"),
    "Signal kind: " + det.kind + " — detail: " + (det.detail || ""),
    "Result (truncated): <<<" + String(ev.output || "").slice(0, TOOL_OUT_CAP) + ">>>",
    "Answer exactly one line: STEER: <one short sentence naming the signal it just got and telling it not to move on but to pursue it and see what happens>. Name no file or technique. Do not say OK.",
  ].join("\n")
}
// #5 session-scoped signal CONFIRMATION. A deterministic detector only flagged a POSSIBLE signal; the
// LLM must verify it is a REAL signal, present in THIS subagent's OWN result, and relevant to THIS
// GOAL — then steer only if the subagent is ignoring it. This prevents a misleading cross-class steer
// (e.g. announcing an "RCE signal" in a session whose goal is SSRF). A false/irrelevant flag → OK.
function buildSignalConfirmPrompt(goal, ev, det) {
  return [
    "You guard ONE bug-hunting sub-agent in real time. A pattern detector flagged a POSSIBLE '" + det.kind + "' signal",
    "in THIS sub-agent's latest tool result. Your job: decide whether it is a REAL signal, actually present in",
    "THIS result, and relevant to THIS sub-agent's GOAL — and whether the sub-agent is ignoring it.",
    "GOAL (this session only): " + (goal || "(none)"),
    "Detector guess: " + det.kind + " — " + (det.detail || ""),
    "The tool RESULT (verbatim, truncated): <<<" + String(ev.output || "").slice(0, TOOL_OUT_CAP) + ">>>",
    "If it is NOT a genuine signal, or belongs to a different bug class than this GOAL, or the sub-agent is",
    "already pursuing it — answer exactly: OK  (do NOT invent or mislabel a signal).",
    "Only if it is a real, relevant signal this sub-agent is dropping, answer: STEER: <one short sentence naming",
    "the exact signal and telling it to pursue it now>. Name no file, payload, technique or next step.",
  ].join("\n")
}

// Outcomes that mean the session was deliberately stopped/aborted by the orchestrator or user.
// The gate must NEVER resurrect these (root-cause #1).
const STOPPED_OUTCOMES = new Set(["interrupted", "aborted", "cancelled", "canceled"])

// Governance scope (root-cause #2): govern a session ONLY if
//   - it is a CHILD (has parentID) — never the root/primary agent, and
//   - its parent is explicitly opted-in via the targets file — by the parent's session id
//     OR by the parent's chat TITLE (so an agent that doesn't know its own id can opt in
//     just by its chat name, e.g. a line "TICKET"), and
//   - it is not in a stopped/aborted outcome.
// Empty targets => govern nothing (safe default). Pure & testable.
function governs(meta, targets, parentTitle) {
  if (!meta || !meta.parentID) return false
  if (!targets || targets.size === 0) return false
  if (!targets.has(meta.parentID) && !(parentTitle && targets.has(parentTitle))) return false
  if (meta.outcome && STOPPED_OUTCOMES.has(String(meta.outcome).toLowerCase())) return false
  return true
}

// One opt-in token per line (a session id OR a chat title, which may contain spaces).
// Blank lines and #-comments are ignored.
function parseTargets(text) {
  const t = new Set()
  for (const line of String(text || "").split(/\r?\n/)) { const s = line.trim(); if (s && !s.startsWith("#")) t.add(s) }
  return t
}

export const _test = { textOf, isStopDeclaration, parseLedger, checkContract, decide, plan, latestId, shouldEarlySkip, resolveArchivePath, sendWithFallback, getGoal, isGiveup, checkRequestLog, governs, parseTargets, buildReviewPrompt, reviewMessage, reviewer, extractToolEvents, toolTextOf, isTargetTool, buildResponseJudgePrompt, parseJudge, detectStrongSignal, strongDirective, buildSignalDirectivePrompt, buildSignalConfirmPrompt, hasPositiveFinding, buildArchiveBlindPrompt, buildFolderGenuinePrompt, decorateNudge, escalationClause, reviewerApiName, isArchiveRead, archiveStaleness, buildArchiveDirective, mentionsArchive, getSubgoal, buildSubgoalJudgePrompt, asstReasoning, llmBackedOff, collectArchivePaths, underArchive, resolveArchiveCandidates, continueDue, archiveBlindDue, getControlPolicies, withPolicy, operatorPolicy, folderReminderDue, folderOnly, classifyActions, buildFolderAuditPrompt, AUDIT_EVERY, recoverDelay, isStopOrder, buildResumePrompt, normalizeBody, isDuplicateBody, rememberBody }

// ── runtime glue ─────────────────────────────────────────────────────────────

function loadState() { try { return JSON.parse(readFileSync(fsp(STATE_FILE), "utf8")) } catch { return {} } }
function saveState(s) { try { const t = fsp(STATE_FILE + ".tmp"); writeFileSync(t, JSON.stringify(s)); renameSync(t, fsp(STATE_FILE)) } catch {} }
function loadTargetsFile() { try { return parseTargets(readFileSync(fsp(TARGETS_FILE), "utf8")) } catch { return new Set() } }
function messagesOf(r) { if (!r) return []; if (Array.isArray(r)) return r; for (const k of ["data", "messages", "context"]) if (Array.isArray(r[k])) return r[k]; return [] }
function contextReader(ctx) {
  if (ctx?.session?.context) return (sid) => ctx.session.context({ sessionID: sid })
  if (ctx?.client?.session?.context) return (sid) => ctx.client.session.context({ sessionID: sid })
  return null
}
function promptSender(ctx) {
  if (ctx?.session?.prompt) return (sid, text, delivery) => ctx.session.prompt({ sessionID: sid, text, delivery })
  if (ctx?.client?.session?.prompt) return (sid, text, delivery) => ctx.client.session.prompt({ sessionID: sid, text, delivery })
  return null
}
// List session META ({id,parentID,outcome}) so governance can scope to opted-in parents
// and skip stopped children — without a hardcoded seed.
function sessionLister(ctx) {
  const s = ctx?.session || ctx?.client?.session
  if (s?.list) return async () => {
    const r = await s.list(); const a = Array.isArray(r) ? r : (r?.data || [])
    return a.map(x => ({ id: x?.id || x?.sessionID, parentID: x?.parentID || x?.parentId || null, outcome: x?.outcome || null, title: x?.title || "" })).filter(m => m.id)
  }
  return null
}
const NUDGE_TEXT = (fail, goal) =>
  "❌ SUBAGENT-GOAL-GATE rejected your last turn: " + fail + "\n" +
  (goal ? "YOUR GOAL: " + goal + "\n" : "") +
  "Do NOT stop. For your last finding, append a VAR-LEDGER table row per controllable variable/input — each citing the EXACT research-archive file you opened " +
  "(" + ARCH_ROOT + " — a real path on disk), the grep/read result, the payload or test you ran, and — critically — the OBSERVATION CHANNEL where the signal was seen " +
  "(response diff / OOB callback (webhook,DNS,interactsh) / secondary sink (stored,log,email) / timing / pending if a payload is planted but not yet observed). " +
  "A missing-change direct response is NOT proof of absence for a blind bug. " +
  "Never close by claiming 'nothing found' without first opening the relevant decision-map / README in the archive. " +
  "Continue your GOAL; stop only when truly done, then write SUBAGENT-DONE and the proof."

// ── anti-habituation decorator ──────────────────────────────────────────────
// Sending a subagent the SAME bytes repeatedly makes it discount the message (the user observed
// subagents ignoring a fixed nudge after ~5-6 repeats). So EVERY delivered gate message is made
// visibly unique and escalating: a rotating header, an escalation clause that grows with the repeat
// count, and a short unique tag. This holds even when the LLM reviewer is unavailable (static path).
const NUDGE_HEADERS = [
  "SUBAGENT-GOAL-GATE", "GATE CHECK", "SUPERVISOR NOTE", "GATE — ACTION REQUIRED",
  "COMPLIANCE GATE", "GATE REVIEW", "STANDING-GOAL GATE", "GATE ENFORCEMENT",
]
function escalationClause(n) {
  if (n <= 1) return ""
  if (n <= 3) return "\n(Reminder " + n + ": this is still unresolved — address it before continuing.)"
  if (n <= 6) return "\n(Repeat " + n + ": you have NOT yet satisfied this. Stop the current line of work and do exactly what is asked now.)"
  return "\n(Repeat " + n + ": this remains unmet after many turns. Do not keep doing what you were doing — switch to the required action immediately, or state the concrete blocker preventing it.)"
}
// n = per-session nudge count (1-based). Decorate without altering the substantive instruction.
function decorateNudge(text, n, nowMs) {
  const body = String(text || "")
  // swap the leading "❌ SUBAGENT-GOAL-GATE" / "⚡ ..." header token for a rotating one (keep the emoji)
  const hdr = NUDGE_HEADERS[(Math.max(1, n) - 1) % NUDGE_HEADERS.length]
  let out = body.replace(/^([❌⚡]\s*)SUBAGENT-GOAL-GATE/, "$1" + hdr)
  out += escalationClause(n)
  // unique tag so two consecutive messages are never byte-identical (ref id, harmless to the agent)
  const tag = (djb2(body).slice(0, 4) + (nowMs || Date.now()).toString(36).slice(-4))
  out += "\n[gate-ref " + n + "-" + tag + "]"
  return out
}

// Judge whether a folder read that FOLLOWED a warning was genuine or a token gesture to game the gate.
// Guard-only: judges behaviour, never prescribes the next step. Returns "GENUINE" or "TOKEN: <warning>".
function buildFolderGenuinePrompt(goal, priorActions, readLabel, readBytes, previous = []) {
  return [
    "You are a GUARD. You earlier warned ONE sub-agent to consult the offline research folder because it",
    "was working the target without using it. The actions that triggered that warning:",
    ((priorActions || []).slice(0, 6).map(a => "  - " + String(a).slice(0, 140)).join("\n")) || "  (unknown)",
    "In response it did this folder read: " + String(readLabel).slice(0, 200) + "  [it read " + readBytes + " bytes].",
    "Its GOAL (context only): " + String(goal || "").slice(0, 160),
    "Judge ONE thing: was this a GENUINE consultation (it actually opened and took in a relevant technique/",
    "payload it can apply) or a TOKEN gesture (a tiny or off-topic open just to satisfy you, after which it",
    "resumes the same work unchanged)? A very small read, or one unrelated to what it was doing, is a token gesture.",
    "If genuine, reply with EXACTLY: GENUINE",
    "Otherwise reply: TOKEN: <1-2 sentences, addressed as 'you', saying you only opened the folder for show and",
    "must actually mine it for the technique that fits what you are doing, and use it>. Do NOT name a file,",
    "payload, technique or the next step." + (previous.length ? " Vary your wording; do not reuse earlier warnings." : " Vary your wording."),
  ].join("\n")
}

// Pure: build the prompt for the LLM reviewer. It writes a SHORT, SPECIFIC critique of THIS turn
// (not a template), so repeated nudges never read identical. The rule-gate already decided this
// turn fails (`fail`); the model only explains precisely what is missing and the exact next step.
function buildReviewPrompt(goal, answer, fail) {
  const a = String(answer || "").slice(-REVIEW_ANSWER_CAP) || "(the subagent produced no finished answer yet)"
  return [
    "You are a GUARD watching ONE bug-hunting sub-agent. You are NOT the hunter and you do NOT know the",
    "target better than it does. It knows what it has done and what its next step is. You must NEVER tell",
    "it which file to open, which payload/technique/tool to use, what the bug is, or what to do next —",
    "steering it off its own path is FORBIDDEN and the worst thing you can do.",
    "Your ONLY job is to watch its relationship with the offline research FOLDER — a library of",
    "scripts/payloads/techniques (NOT information about the target) — and with signals it finds.",
    "The sub-agent's GOAL (context only — do NOT re-plan it): " + (goal || "(none)"),
    "A rule-based gate already flagged this turn (machine reason: " + fail + "). Its last turn:",
    "<<<", a, ">>>",
    "",
    "Decide if EXACTLY one of these is clearly true, and nothing beyond it:",
    " A) it did NOT consult the research folder at all for this work;",
    " B) it DID consult the folder but did not actually EXTRACT and APPLY what it needed — e.g. a shallow/",
    "    narrow search, found little, and fell back to its own method (a THOROUGH search that genuinely",
    "    finds nothing is ACCEPTABLE — do NOT flag that);",
    " C) it got a SIGNAL of a possible vuln (which may NOT come from a server response) and ignored it.",
    "If none is clearly true, answer exactly: OK",
    "Otherwise write 1-2 short sentences, addressed as 'you', that ONLY name which of A/B/C happened and",
    "tell it to go mine the folder (or to pursue the signal it dropped) and to record what it extracted in",
    "its VAR-LEDGER. Do NOT name any file, path, payload, technique, or next step. Do NOT think out loud,",
    "no preamble, no headings, no fences. Vary your wording. Never say the bug is absent.",
  ].join("\n")
}

// Which text-generation API this ctx exposes (for a self-diagnosing SETUP log line).
function reviewerApiName(ctx) {
  if (typeof ctx?.experimental?.generate?.text === "function") return "experimental.generate.text"
  if (typeof ctx?.client?.experimental?.generate?.text === "function") return "client.experimental.generate.text"
  if (typeof ctx?.generate?.text === "function") return "generate.text"
  if (typeof ctx?.client?.generate?.text === "function") return "client.generate.text"
  return "none"
}
// Adapter: find OpenCode's text-generation API for the reviewer. Returns async (model, prompt)=>string, or null.
function reviewer(ctx) {
  const G = globalThis
  const gt = ctx?.experimental?.generate?.text || ctx?.client?.experimental?.generate?.text
    || ctx?.generate?.text || ctx?.client?.generate?.text
  if (typeof gt !== "function") return null
  return async (model, prompt) => {
    const [providerID, ...rest] = String(model).split("/")
    const modelID = rest.join("/")
    // Arg shape differs by opencode version. Verified on v2.6.7: top-level {providerID, modelID,
    // prompt} is the one that actually reaches the model; the {model:{...}} / string-model shapes
    // are rejected by v2 validation. Keep the working shape FIRST, others as cross-version fallbacks.
    const attempts = [
      { model: { providerID, id: modelID }, prompt },   // rune/runcomputer 2.6.7 build wants model.id
      { providerID, modelID, prompt },                   // sst/opencode 2.6.7 build wants top-level
      { model: { providerID, modelID }, prompt },
      { model, prompt },
    ]
    const QUOTA_RE = /usage limit|capacity|rate.?limit|too many request|quota|exhaust|\b429\b/i
    for (let ai = 0; ai < attempts.length; ai++) {
      const args = attempts[ai]
      try {
        const r = await gt(args)
        const t = (typeof r === "string") ? r : (r?.text || r?.data?.text || r?.output || r?.content
          || r?.reasoning || r?.data?.reasoning
          || (Array.isArray(r?.content) ? r.content.map(c => (c && (c.text || c.reasoning)) || "").join("\n") : "")
          || "")   // reasoning fallback for thinking models that leave text empty
        if (t && String(t).trim()) { G.__gateLlmBackoffUntil = 0; return String(t).trim() }
      } catch (e) {
        // Free/rate-limited reviewer models return a usage/capacity error. Don't hammer them
        // every poll (wastes quota and spams the log) — back off and let the deterministic static
        // fallback carry the gate until the quota recovers. Shape-validation errors don't back off.
        const em = String((e && (e.message || e)) || "")
        if (QUOTA_RE.test(em)) { G.__gateLlmBackoffUntil = Date.now() + LLM_BACKOFF_MS; break }
      }
    }
    return null
  }
}
// True while the reviewer model is in usage/rate-limit backoff — poll loop skips LLM calls then.
function llmBackedOff() { return Date.now() < (globalThis.__gateLlmBackoffUntil || 0) }
function withTimeout(p, ms) { return Promise.race([p, new Promise((res) => setTimeout(() => res(null), ms))]) }
// Sanitize the model's critique into a deliverable nudge. Returns {text, usedLlm}: usedLlm is
// false when the critique was empty/too short and we fell back to the static template — so the
// caller logs the TRUTH (never "src llm" for a message the model didn't actually write).
function reviewMessage(raw, fail, goal) {
  const t = String(raw || "").replace(/```[\s\S]*?```/g, " ").replace(/\s+\n/g, "\n").trim()
  if (!t || t.length < 20) return { text: NUDGE_TEXT(fail, goal), usedLlm: false }
  return { text: "❌ SUBAGENT-GOAL-GATE rejected your last turn.\n" + (goal ? "YOUR GOAL: " + goal + "\n" : "") + t.slice(0, 1400), usedLlm: true }
}

// ── server() entry (opencode 1.x: default export { server }) ────────────────
// This opencode line hands the plugin an SDK `client` + `serverUrl` instead of the desktop's
// `setup(ctx)` with session/event/experimental. We build a ctx shaped exactly like the desktop's,
// backed by the local HTTP /api/* routes (whose message shape is identical), so the SAME runtime runs.
function buildFetchCtx(input) {
  const base = String(input?.serverUrl || "http://127.0.0.1:4096").replace(/\/+$/, "")
  const dir = input?.directory ? ("?directory=" + encodeURIComponent(input.directory)) : ""
  // Every HTTP call is time-bounded with AbortController — a hung request must NEVER freeze the
  // poll loop forever (that is how a long-running gate silently dies). 30s is well above normal.
  const J = async (url, opt) => {
    const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 30_000)
    try { const r = await fetch(url, { ...(opt || {}), signal: ac.signal }); const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null } catch {} if (!r.ok) throw new Error("HTTP " + r.status + " " + t.slice(0, 120)); return j }
    finally { clearTimeout(to) }
  }
  const GET = (p) => J(base + p + dir)
  const POST = (p, body) => J(base + p + dir, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) })
  // reviewer scratch session (one, reused) created lazily with the requested model
  const G = globalThis
  const DEL = (p) => J(base + p + dir, { method: "DELETE" }).catch(() => null)
  return {
    __server: true,
    session: {
      list: () => GET("/api/session"),
      context: ({ sessionID }) => GET("/api/session/" + sessionID + "/context"),
      prompt: ({ sessionID, text, delivery }) => POST("/api/session/" + sessionID + "/prompt", { prompt: { text }, delivery: delivery === "steer" ? "steer" : "queue" }),
    },
    experimental: {
      generate: {
        // One-shot model completion via a FRESH throwaway session per call. A reused session would
        // accumulate prior prompts and confuse the model / mis-poll (the cause of silent "ok"s), so
        // each judge gets a clean session, then it's deleted. Mirrors a stateless generate.text.
        text: async ({ model, prompt }) => {
          const mstr = (model && typeof model === "object")
            ? ((model.providerID || "") + "/" + (model.modelID || model.id || ""))
            : String(model || "")
          const [providerID, ...rest] = mstr.split("/"); const id = rest.join("/") || providerID
          let sid = null
          try {
            const r = await POST("/session", { title: "__gate_judge", model: { id, providerID } })
            sid = r?.id; if (!sid) return null
            await POST("/api/session/" + sid + "/prompt", { prompt: { text: prompt }, delivery: "queue" })
            for (let i = 0; i < 28; i++) {
              await new Promise((r2) => setTimeout(r2, 2000))
              const items = (await GET("/api/session/" + sid + "/context"))?.data || []
              const done = items.filter((x) => x && x.type === "assistant" && FINAL_FINISH.has(x.finish))
              if (done.length) { const m = done[done.length - 1]; return { text: textOf(m) || asstReasoning(m) } }
              if (items.some((x) => x && x.type === "assistant" && x.finish === "error")) return null
            }
            return null
          } finally { if (sid) DEL("/session/" + sid) }
        },
      },
    },
  }
}

// NOTE: core.js is a library now (imported by index.js, the event-driven entry). It must NOT export a
// default — otherwise OpenCode, which loads every *.js in the plugin folder, would run this legacy poll
// runtime as a SECOND plugin and conflict with index.js. Kept un-exported for reference/reuse only.
const _legacyPollPlugin = {
  id: "subagent-goal-gate-legacy-poll",
  async server(input) { try { await startGate(buildFetchCtx(input)) } catch (e) { log("server-entry-err " + String(e?.message || e).slice(0, 160)) } return {} },
  async setup(ctx) { return startGate(ctx) },
}
void _legacyPollPlugin

async function startGate(ctx) {
    const G = globalThis
    const entry = (ctx && ctx.__server) ? "server" : "setup"
    const canGate = !!(contextReader(ctx) && promptSender(ctx))

    // Register the `/subgoal <text>` slash command on ANY ctx that supports commands, INDEPENDENTLY
    // of gating. On opencode builds that split the plugin into two invocations (a `server()` that can
    // gate but has no command domain, and a `setup()` that has commands but no session api), the
    // command must be registered by whichever instance has it — without disturbing the gater. Once
    // per process. The command injects a "SUBGOAL: <text>" turn (via the prompt callback opencode
    // passes to execute, or a session sender) so the version-independent core enforces it.
    try {
      const cmd = ctx?.command || ctx?.client?.command
      if (cmd && typeof cmd.transform === "function" && !G.__subagentGoalGateCmd) {
        G.__subagentGoalGateCmd = true
        const sp0 = promptSender(ctx)
        await cmd.transform((editor) => editor.add({
          name: "subgoal",
          description: "Give this subagent a live directive the gate+LLM will enforce every turn",
          execute: async (arg) => {
            const text = String((arg && (arg.arguments ?? arg.args)) || "").trim()
            const sid = arg && arg.sessionID
            const msg = "SUBGOAL: " + text
            if (!text) return
            try {
              if (typeof arg?.prompt === "function") await arg.prompt(msg)   // opencode-provided sender
              else if (sp0 && sid) await sp0(sid, msg, "steer")
            } catch {}
          },
        }))
        log("subgoal-command registered (entry=" + entry + ")")
      }
    } catch (e) { log("subgoal-command skip: " + String(e?.message || e).slice(0, 80)) }

    // GATING: only an instance that can reach the session api owns the poll loop. A non-gating
    // instance (e.g. the split setup entry) must NEVER start a timer or seize/kill the gater — it
    // has done its job (command registration) and returns. This is what keeps the hunt alive across
    // restarts: the command-only instance can no longer silently disable supervision.
    if (!canGate) { log("non-gating entry=" + entry + " keys=" + Object.keys(ctx || {}).join(",") + " — command-only, gater untouched"); return () => {} }
    const prev = G.__subagentGoalGate
    if (prev && !prev.disposed) { try { prev.dispose() } catch {} }   // a gating instance replaces the prior gater (single-flight)
    const handle = { timer: null, disposed: false, canGate, dispose() { if (this.timer) { clearInterval(this.timer); this.timer = null } this.disposed = true } }
    G.__subagentGoalGate = handle

    const persisted = loadState()
    const slot = (sid) => (persisted[sid] = persisted[sid] || { lastBadId: null, lastNudgeTs: 0, nudges: 0, lastPassId: null, lastPassSig: "", lastSeenId: null, pending: false, touched: Date.now() })

    log("SETUP v38 msg-mode=" + (scriptMode() ? "script" : "llm") + " entry=" + entry + " reviewer-api=" + reviewerApiName(ctx) + " keys=" + Object.keys(ctx || {}).join(","))
    // logfileOf: optional map session -> its archlog JSONL via v5_agents.json (agent -> folder V32\\<AGENT>).
    const logfileOf = {}
    try {
      const j = JSON.parse(readFileSync(fsp(V32 + "\\v5_agents.json"), "utf8"))
      for (const k of Object.keys(j)) { const sid = j[k]?.session; if (sid) logfileOf[sid] = (j[k]?.dir || (V32 + "\\" + k)) + "\\http-archive-log.jsonl" }
    } catch (e) { /* archlog mapping optional */ }
    function readReqLog(sid) {
      const f = logfileOf[sid]; if (!f || !existsSync(fsp(f))) return null
      try { return readFileSync(fsp(f), "utf8").split(/\r?\n/).filter(Boolean).slice(-400).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return null }
    }
    function loadTargets() { try { return parseTargets(readFileSync(fsp(TARGETS_FILE), "utf8")) } catch { return new Set() } }
    // prune stale persisted entries
    const cut = Date.now() - STATE_TTL_MS
    for (const sid of Object.keys(persisted)) if ((persisted[sid].touched || 0) < cut) delete persisted[sid]

    let lastInactiveLog = 0
    let polling = false
    let pollStartedAt = 0
    // WATCHDOG: the single-flight guard must never latch forever. If a poll somehow outruns the
    // budget (a wedged await), the next tick force-releases the guard so the heartbeat survives —
    // this is what keeps the gate alive for a 10-hour run instead of silently dying after ~20 min.
    const MAX_POLL_MS = 5 * 60_000
    async function pollOnce() {
      if (polling) {
        if (pollStartedAt && (Date.now() - pollStartedAt) > MAX_POLL_MS) { log("WATCHDOG: poll exceeded " + MAX_POLL_MS + "ms — force-releasing guard"); polling = false }
        else return                           // a poll is genuinely in progress; skip (no overlap)
      }
      polling = true; pollStartedAt = Date.now()
      try { await Promise.race([pollBody(), new Promise((res) => setTimeout(res, MAX_POLL_MS))]) }
      catch (e) { log("poll-fatal", String(e?.message || e).slice(0, 120)) }
      finally { polling = false }
    }
    async function pollBody() {
      const rc = contextReader(ctx), sp = promptSender(ctx), ls = sessionLister(ctx), rv = reviewer(ctx)
      if (!rc || !sp) { const t = Date.now(); if (t - lastInactiveLog > INACTIVE_LOG_MS) { lastInactiveLog = t; log("GATE-INACTIVE (no session api) — not gating; keys=" + Object.keys(ctx || {}).join(",")) } return }
      if (!enabled()) return
      if (stopped()) { const t = Date.now(); if (t - lastInactiveLog > INACTIVE_LOG_MS) { lastInactiveLog = t; log("GATE-STOPPED (operator stop key present) — alive but sending nothing") } return }
      const targets = loadTargets()
      if (targets.size === 0) { const t = Date.now(); if (t - lastInactiveLog > INACTIVE_LOG_MS) { lastInactiveLog = t; log("GATE-IDLE (no targets in plugin-gate.targets) — governing nothing") } return }
      if (!ls) { log("no session.list api — cannot scope safely; governing nothing"); return }
      let metas = []
      try { metas = await ls() } catch (e) { log("list-err", String(e?.message || e).slice(0, 100)); return }
      // Govern ONLY children of opted-in parents, never the parent/root, never stopped sessions.
      // Opt-in matches the parent by session id OR by chat title.
      const titleById = {}
      for (const m of metas) if (m.id) titleById[m.id] = m.title || ""
      const governed = metas.filter(m => governs(m, targets, titleById[m.parentID]))
      let dirty = false
      // Bound the LLM work per poll so one cycle can't outrun the watchdog budget when many
      // subagents are governed at once (each LLM call can take up to REVIEW_TIMEOUT_MS). Deferred
      // work is simply picked up on the next tick — nothing is lost, the loop stays responsive.
      let llmCalls = 0; const LLM_PER_POLL = 4
      for (const meta of governed) {
        const sid = meta.id
        try {
          let items
          try { items = messagesOf(await withTimeout(Promise.resolve(rc(sid)), 35_000)) } catch (e) { log("ctx-err", String(sid).slice(0, 14), String(e?.message || e).slice(0, 100)); continue }
          if (!items || !items.length) continue
          const st = slot(sid); st.touched = Date.now()
          // Remember the GOAL the first time we see it so context compaction (which can scroll the
          // "GOAL:" message out of the window on a long run) never makes us lose governance of the session.
          const gSeen = getGoal(items); if (gSeen) st.goal = gSeen
          // ── PER-RESPONSE (real-time) layer ── judge the newest unjudged TARGET tool result
          // mid-turn, so a dropped signal is caught in the moment, not after the whole turn.
          try {
            const rm0 = reviewModel()
            const goal0 = gSeen || st.goal || ""
            const evs = extractToolEvents(items)
            // ── OPERATOR /subgoal ── a live directive the user typed into the subagent chat. The
            // moment a NEW one appears, confirm+enforce it immediately (bypassing the normal
            // per-response cooldown, since the operator is actively steering), then keep enforcing
            // it on each following response via the LLM judge below.
            const subgoal = getSubgoal(items)
            if (subgoal && subgoal.id !== st.lastSubgoalId) {
              st.lastSubgoalId = subgoal.id; st.activeSubgoal = subgoal.text; dirty = true
              st.respSteers = (st.respSteers || 0) + 1
              const ack = "✅ SUBAGENT-GOAL-GATE: operator directive received and is now ENFORCED — do this now, above your routine work: " + subgoal.text
              const r = await sendWithFallback(sp, sid, decorateNudge(ack, st.respSteers, Date.now()), "steer")
              st.lastRespSteerTs = Date.now(); st.pending = true
              log("SUBGOAL-SET", String(sid).slice(0, 14), "via", r.via, "sent=" + r.sent, String(subgoal.text).slice(0, 60))
              continue
            }
            if (goal0 && evs.length) {
              // ALL target tool results new since the last judged one (chronological), so a strong
              // signal buried in a burst of several requests between polls is never skipped.
              const newTargets = []
              for (let i = evs.length - 1; i >= 0; i--) {
                const e = evs[i]; if (!e.id) continue
                if (e.id === st.lastJudgedToolId) break
                if (isTargetTool(e.name, e.input, e.output)) newTargets.unshift(e)
              }
              if (newTargets.length) {
                const newestId = newTargets[newTargets.length - 1].id
                // Deterministic scan over EVERY new target (free, no model) — pick the first with a signal.
                let ev = newTargets[newTargets.length - 1], det = { signal: false }
                for (const e of newTargets) { const d = detectStrongSignal(e, goal0); if (d.signal) { ev = e; det = d; break } }
                const stale = archiveStaleness(evs)
                // The subagent consulted the archive since its last target probe → it's not blind; reset
                // the push counter so a future lapse starts fresh.
                if (stale.targetsSinceArchive === 0 && stale.everTouched) st.archivePushes = 0
                // Cap folder re-search pushes at ARCHIVE_PUSH_CAP: after that many with no result, accept
                // that it may genuinely have nothing applicable and stop nagging (no dead-end loop).
                const archiveBlind = archiveBlindDue(stale, st)
                const canJudge = !!(rm0 && rv && llmCalls < LLM_PER_POLL && !llmBackedOff() && !scriptMode())
                if (det.signal || archiveBlind || canJudge) {
                  st.lastJudgedToolId = newestId; dirty = true   // whole batch marked seen
                  if (Date.now() - (st.lastRespSteerTs || 0) > RESP_COOLDOWN_MS) {
                    if (det.signal) {
                      // #5: the detector only flagged a POSSIBLE signal. In LLM mode the model must CONFIRM
                      // it is real + relevant to THIS goal (session-scoped) before we steer — so we never
                      // announce a misleading/wrong-class signal. Only in script-mode / LLM-down do we fall
                      // back to the deterministic steer (never miss a blatant signal when there's no judge).
                      let directive = null
                      if (canJudge) {
                        llmCalls++
                        try { const v = await withTimeout(rv(rm0, buildSignalConfirmPrompt(goal0, ev, det)), REVIEW_TIMEOUT_MS); const jr = parseJudge(v); if (jr.steer && jr.directive) directive = jr.directive } catch {}
                        if (!directive) { log("resp-signal-unconfirmed", String(sid).slice(0, 14), "kind", det.kind, "(LLM did not confirm — no steer)"); continue }
                      } else { directive = det.directive }   // script mode / no LLM: deterministic safety net
                      st.respSteers = (st.respSteers || 0) + 1
                      const r = await sendWithFallback(sp, sid, decorateNudge("⚡ SUBAGENT-GOAL-GATE (live · signal:" + det.kind + "): " + directive, st.respSteers, Date.now()), "steer")
                      st.lastRespSteerTs = Date.now(); st.pending = true
                      log("RESP-STEER", String(sid).slice(0, 14), "kind", det.kind, "detail", String(det.detail || "").slice(0, 30), "confirmed", canJudge ? "llm" : "deterministic", "via", r.via, "sent=" + r.sent)
                      continue
                    } else if (archiveBlind) {
                      // The subagent is probing the target without consulting the archive. The MESSAGE is
                      // LLM-authored from its OWN recent actions (specific + varied every time), so it
                      // never feels like a canned script. Static template only when the LLM is truly down.
                      let directive = null, authored = "static"
                      if (canJudge) {
                        llmCalls++
                        const recent = newTargets.map(e => (e.name || "tool") + " " + toolTextOf(e.input)).filter(Boolean)
                        try { const v = await withTimeout(rv(rm0, buildArchiveBlindPrompt(goal0, recent, stale.targetsSinceArchive)), REVIEW_TIMEOUT_MS); if (v && String(v).trim().length >= 20) { directive = String(v).trim(); authored = "llm" } } catch {}
                      }
                      if (!directive) directive = buildArchiveDirective(goal0, stale.targetsSinceArchive)
                      st.respSteers = (st.respSteers || 0) + 1; st.archivePushes = (st.archivePushes || 0) + 1
                      const r = await sendWithFallback(sp, sid, decorateNudge("⚡ SUBAGENT-GOAL-GATE (live · archive-blind): " + directive, st.respSteers, Date.now()), "steer")
                      st.lastRespSteerTs = Date.now(); st.pending = true
                      log("RESP-STEER", String(sid).slice(0, 14), "kind", "archive-blind", "n", stale.targetsSinceArchive, "push", st.archivePushes, "src", authored, "via", r.via, "sent=" + r.sent)
                      continue
                    } else {
                      // No blatant signal → ask the model. If an operator /subgoal is active, the
                      // model checks compliance with THAT (highest priority); else the generic judge.
                      llmCalls++
                      const usingSub = !!st.activeSubgoal
                      const prompt = usingSub ? buildSubgoalJudgePrompt(goal0, st.activeSubgoal, ev) : buildResponseJudgePrompt(goal0, ev)
                      const verdict = await withTimeout(rv(rm0, prompt), REVIEW_TIMEOUT_MS)
                      if (verdict == null || !String(verdict).trim()) { log("resp-judge-empty", String(sid).slice(0, 14), "tool", String(ev.name), "(model slow — no steer)") }
                      else {
                        const jr = parseJudge(verdict)
                        if (jr.steer) {
                          st.respSteers = (st.respSteers || 0) + 1
                          const tag = usingSub ? "⚡ SUBAGENT-GOAL-GATE (live · operator-directive): " : "⚡ SUBAGENT-GOAL-GATE (live): "
                          const r = await sendWithFallback(sp, sid, decorateNudge(tag + jr.directive, st.respSteers, Date.now()), "steer")
                          st.lastRespSteerTs = Date.now(); st.pending = true
                          log("RESP-STEER", String(sid).slice(0, 14), "kind", usingSub ? "subgoal" : "judge", "via", r.via, "sent=" + r.sent)
                          continue
                        } else log("resp-ok", String(sid).slice(0, 14), "tool", String(ev.name))
                      }
                    }
                  }
                }
              }
            }
          } catch (e) { log("resp-judge-err", String(sid).slice(0, 14), String(e?.message || e).slice(0, 100)) }
          const lid = latestId(items)
          // Early-skip unchanged sessions to save work — BUT force a full re-evaluation at least every
          // CONTINUE_MS even when nothing changed, so a PASSED-then-idle subagent is re-woken to keep
          // hunting (otherwise early-skip would leave it asleep forever — the exact bug the user hit).
          const keepAliveDue = (Date.now() - (st.lastFullEvalTs || 0)) > CONTINUE_MS
          if (shouldEarlySkip(st, lid) && !keepAliveDue) continue
          st.lastSeenId = lid; st.lastFullEvalTs = Date.now(); dirty = true
          let p = plan(items, st, Date.now(), EX)
          // Per-request layer: if the agent wired archlog.py, the message-level pass must also be backed
          // by at least one archive-referenced target request since the previous answer.
          if (p.action === "pass") {
            const entries = readReqLog(sid)
            if (entries) {
              const rl = checkRequestLog(entries, st.lastPassTs || 0, EX)
              if (!rl.ok) { p = { action: "nudge", id: p.id, reason: rl.reason, delivery: deliveryFor(st), sig: "", goal: p.goal } }
              else log("reqlog-ok", String(sid).slice(0, 14), rl.reason)
            }
          }
          if (p.action === "pass") {
            st.pending = false
            if (st.lastPassId !== p.id) {
              // fresh acceptable finding — stay quiet, reset the keep-alive timer
              st.lastPassId = p.id; st.lastPassSig = p.sig; st.lastPassTs = p.ts || Date.now(); st.nudges = 0; st.lastContinueTs = Date.now()
              log("poll-pass", String(sid).slice(0, 14), "msg", String(p.id).slice(-6), p.reason)
            } else if (continueDue(st, Date.now())) {
              // STALE pass: same accepted answer, nothing new since → the subagent is sitting idle and
              // has NOT declared SUBAGENT-DONE (decide would have skipped if it had). Re-wake the SAME
              // session to keep hunting — the user must never have to resend a fresh subagent.
              st.lastContinueTs = Date.now(); st.continues = (st.continues || 0) + 1; dirty = true
              const r = await sendWithFallback(sp, sid, decorateNudge("▶ SUBAGENT-GOAL-GATE: that finding is logged — but the hunt is NOT over. Keep working your GOAL: find the next issue, keep mining the research folder, and stop only when you write SUBAGENT-DONE with the full proof.", st.continues, Date.now()), "queue")
              log("CONTINUE", String(sid).slice(0, 14), "n", st.continues, "via", r.via, "sent=" + r.sent)
            }
            continue
          }
          if (p.action === "hold" || p.action === "skip") { continue }
          if (p.action === "resume") {
            st.lastResumeTs = Date.now(); dirty = true
            const r = await sendWithFallback(sp, sid, decorateNudge("↻ SUBAGENT-GOAL-GATE: your last turn hit a provider/capacity error — not a problem. Retry the same step and keep pursuing your GOAL; consult the archive as you go. Do not abandon the hunt.", (st.nudges || 0) + 1, Date.now()), "queue")
            log("RESUME", String(sid).slice(0, 14), "via", r.via, "sent=" + r.sent)
            continue
          }
          // CONTINUE: the subagent produced a valid finding then went idle without declaring
          // SUBAGENT-DONE. Re-wake the SAME session to keep hunting (the user must never have to
          // resend a fresh subagent). A real new turn starts on a plain prompt — proven live.
          if (p.action === "nudge") {
            st.pending = true; st.lastBadId = p.id; st.lastNudgeTs = Date.now(); st.nudges++
            let msg = NUDGE_TEXT(p.reason, p.goal), via2 = "static"
            const rm = reviewModel()
            if (scriptMode()) { via2 = "static(script-mode)" }
            else if (rm && rv && llmCalls < LLM_PER_POLL && !llmBackedOff()) {
              try {
                llmCalls++
                const critique = await withTimeout(rv(rm, buildReviewPrompt(p.goal, p.answer, p.reason)), REVIEW_TIMEOUT_MS)
                if (critique) { const rm2 = reviewMessage(critique, p.reason, p.goal); msg = rm2.text; via2 = rm2.usedLlm ? "llm" : "static(llm-too-short)" }
                else via2 = llmBackedOff() ? "static(llm-backoff)" : "static(llm-empty)"
              } catch (e) { via2 = "static(llm-err)"; log("review-err", String(sid).slice(0, 14), String(e?.message || e).slice(0, 80)) }
            } else if (rm && rv && llmBackedOff()) { via2 = "static(llm-backoff)" }
            const r = await sendWithFallback(sp, sid, decorateNudge(msg, st.nudges, Date.now()), p.delivery || "queue")
            log("POLL-NUDGE", String(sid).slice(0, 14), "n", st.nudges, "via", r.via, "src", via2, "fail=" + p.reason, "sent=" + r.sent, r.err || "")
          }
        } catch (e) { log("poll-item-err", String(sid).slice(0, 14), String(e?.message || e).slice(0, 120)) }
      }
      if (dirty) saveState(persisted)
    }

    if (ctx?.event?.subscribe) {
      try {
        const sub = ctx.event.subscribe({ types: ["session.created", "session.idle", "session.error", "session.deleted"] })
        const stream = (sub && typeof sub[Symbol.asyncIterator] === "function") ? sub : await sub
        ;(async () => {
          try {
            for await (const raw of stream) {
              const ev = raw?.event ? raw.event : raw
              const type = ev?.type || raw?.type || "?"
              const props = ev?.properties || ev?.payload || ev?.data || raw?.properties || {}
              // Any child going idle may need evaluation; pollBody re-scopes via targets+governs, so just trigger a poll.
              if (type === "session.idle") setTimeout(() => { void pollOnce().catch(() => {}) }, 500)
            }
          } catch (e) { log("stream-err", String(e?.message || e).slice(0, 200)) }
        })()
      } catch (e) { log("event-subscribe-err (polling continues): " + String(e?.message || e).slice(0, 200)) }
    } else { log("no-event-api (polling-only) ctx-keys=" + Object.keys(ctx || {}).join(",")) }

    handle.timer = setInterval(() => { if (!handle.disposed) void pollOnce().catch(() => {}) }, POLL_MS)
    log("polling started v38 ms=" + POLL_MS)
    return () => { handle.dispose(); log("disposed") }
}

// Infra bag for the event-driven entry (index.js). Pure helpers come via _test; these carry side
// effects / config so the event entry and the pure logic share ONE tested implementation.
export const _infra = {
  log, enabled, stopped, scriptMode, reviewModel, reviewer, withTimeout, fsp,
  loadState, saveState, loadTargetsFile, decorateNudge, NUDGE_TEXT, addPolicy, operatorPolicy, getControlPolicies,
  ARCH_ROOT, V32, GUARD_CONTROL_TITLE, REVIEW_TIMEOUT_MS, RESP_COOLDOWN_MS, ARCHIVE_STALE_LIMIT, ARCHIVE_PUSH_CAP, CONTINUE_MS,
  folderReminderDue, folderOnly, logSent, chatVisible, ARCHIVE_EVERY, recoverDelay, isStopOrder, buildResumePrompt, buildArchiveBlindPrompt, buildFolderGenuinePrompt, buildArchiveDirective,
  normalizeBody, isDuplicateBody, rememberBody, archiveStaleness, ARCHIVE_EVERY, RECOVER_MS,
}


// ===== event-driven runtime (index.js) =====
// subagent-goal-gate — EVENT-DRIVEN supervisor for OpenCode v2 bug-hunting sub-agents (v48).
//
// Rewritten from the old 20s poll loop to react in REAL TIME, the way sst/opencode's own supervisor
// plugins do (ctx.event.subscribe + ctx.tool.hook("execute.after")). The poll version only looked
// every 20s and went to sleep when a subagent idled — the root cause of "sometimes an hour with no
// message". This version:
//   • reacts on EVERY tool result (execute.after) → archive-blindness & dropped-signal caught in the moment,
//   • reacts on turn-end events → keep-alive / no-quit / continuity,
//   • never dies when idle (we set experimental.location_idle_timeout:false) and resubscribes if the stream ends,
//   • governs ONLY child sessions whose parent is a configured target (by parent title or id),
//   • LLM writes every warning (varied, specific, guard-only — never prescribes a file/payload/next step),
//   • static templates only when the operator flips msg-mode to "script" or the LLM is down,
//   • operator STOP key pauses all output without uninstalling.
//
// All pure detection + prompt logic lives in ./core.js. This file is only the runtime.

// Operator red line: NEVER send a duplicate message. decorateNudge already guarantees byte-uniqueness;
// this guards the SEMANTIC body. LLM-authored sends vary on their own; if a body still matches a recent
// send we append a short neutral disambiguator (adds no new directive). Every send is recorded.
const VARY = ["(still open — keep at it)", "(this remains true)", "(flagging again)", "(not resolved yet)",
  "(same point, do not skip it)", "(repeating because it still stands)"]
const RESUME = [
  "You stopped because of this: {why}. Nobody ordered a stop, so carry on from exactly where you left off.",
  "Your work was cut short ({why}). That is not an instruction to stop; pick it up at the same point.",
  "Reason you are idle: {why}. The operator has not stopped you. Continue what you were doing.",
  "{why}: this alone does not end your task. Go back to the point where you halted and keep going.",
]
async function resume(ctx, g, st, sessionID, why, kind) {
  st.resumes = (st.resumes || 0) + 1
  let body = null
  const rv = reviewer(ctx), rm = reviewModel()
  if (rv && rm && !scriptMode()) {
    for (let k = 0; k < 2 && !body; k++) {
      try {
        const v = String(await withTimeout(rv(rm, withPolicy(buildResumePrompt(why, st.sentBodies || []))), REVIEW_TIMEOUT_MS) || "").trim()
        if (v.length >= 20 && !isDuplicateBody(st.sentBodies, v)) body = v
      } catch {}
    }
  }
  const src = body ? "llm" : "static"
  if (!body) body = RESUME[st.resumes % RESUME.length].replace("{why}", why)
  const r = await send(ctx, g, st, sessionID, "↻ SUBAGENT-GOAL-GATE: " + body, st.resumes, "queue")
  log(kind, sessionID.slice(0, 14), "n", st.resumes, "why", why.slice(0, 60), "src", src, "via", r.via)
}
async function send(ctx, g, st, sessionID, body, counter, delivery = "steer") {
  let b = String(body || "")
  if (isDuplicateBody(st.sentBodies, b)) b = b + " " + VARY[Math.max(0, counter) % VARY.length]
  st.sentBodies = rememberBody(st.sentBodies, b)
  if (st.halted || stopped()) return { sent: false, via: "halted" }
  const out = decorateNudge(b, 1, Date.now())
  const r = await steer(ctx, sessionID, out, delivery)
  logSent(sessionID, out)
  persist(g)
  return r
}

const VERSION = "v48"
const GATE_DONE_RE = /\bSUBAGENT-DONE\b/i
const SETTLE_MS = 4000          // after a turn-end event, wait briefly in case a queued msg restarts it
const EVT = ["session.execution.started", "session.execution.succeeded", "session.execution.failed",
  "session.execution.interrupted", "session.deleted"]

// ── one shared runtime across plugin instances (v2 loads per location) + reloads ──────────────────
function G() {
  const g = (globalThis.__subagentGoalGate ??= {
    seen: new Set(), latest: new Map(), parent: new Map(), isChild: new Map(),
    state: null, lastToolTs: new Map(),
  })
  if (!g.state) g.state = loadState()
  return g
}
function slot(g, sid) { return (g.state[sid] ??= { nudges: 0, respSteers: 0, archivePushes: 0, continues: 0 }) }
function persist(g) { try { saveState(g.state) } catch {} }

// ── adapters over ctx (tolerant of minor shape differences) ───────────────────────────────────────
async function sessGet(ctx, sessionID) { try { return await ctx.session.get({ sessionID }) } catch { return null } }
async function sessContext(ctx, sessionID) {
  try { const r = await ctx.session.context({ sessionID }); return Array.isArray(r) ? r : (r?.data || r?.messages || []) } catch { return [] }
}
// Deliver a steer/queue synthetic message to a running or idle sub-session; falls back to prompt.
async function steer(ctx, sessionID, text, delivery = "steer") {
  // chat-visible mode (control file plugin-gate.chat-visible): deliver as a real user message via prompt
  // so it shows in the sub-agent's CHAT, not only as a synthetic steer note the UI hides in "thinking".
  if (chatVisible()) {
    try { await ctx.session.prompt({ sessionID, text, delivery }); return { sent: true, via: "prompt-visible" } } catch {}
  }
  try { if (ctx.session.synthetic) { await ctx.session.synthetic({ sessionID, text, delivery }); return { sent: true, via: delivery } } } catch {}
  try { await ctx.session.prompt({ sessionID, text }); return { sent: true, via: "prompt" } } catch (e) {
    return { sent: false, via: "none", err: String(e?.message || e).slice(0, 100) }
  }
}

// ── governance: only CHILD sessions whose parent is a configured target ───────────────────────────
function parentMatches(targets, parentInfo) {
  if (!targets || targets.size === 0) return false
  const title = String(parentInfo?.title || ""), id = String(parentInfo?.id || "")
  for (const t of targets) { if (t && (t === id || (title && title.includes(t)))) return true }
  return false
}
async function isGoverned(ctx, g, sessionID) {
  if (g.isChild.has(sessionID)) return g.isChild.get(sessionID)
  const info = await sessGet(ctx, sessionID)
  let ok = false
  if (info && info.parentID) {
    g.parent.set(sessionID, info.parentID)
    const pinfo = await sessGet(ctx, info.parentID)
    ok = parentMatches(loadTargetsFile(), pinfo ? { ...pinfo, id: info.parentID } : { id: info.parentID })
  }
  g.isChild.set(sessionID, ok)
  return ok
}

// Latest finished assistant text of the current turn.
function lastAssistant(items) {
  for (let i = items.length - 1; i >= 0; i--) {
    const m = items[i]
    if (m && (m.type === "user" || m.type === "synthetic")) break
    if (m && m.type === "assistant") {
      const t = (m.content || []).filter(c => c && c.type === "text").map(c => c.text).join("\n")
      if (t.trim()) return t
    }
  }
  return ""
}

// ── REAL-TIME: react to a single tool result the moment it completes ──────────────────────────────
async function onToolResult(ctx, e) {
  if (!enabled() || stopped()) return
  const g = G(), sessionID = e.sessionID
  if (!sessionID || !(await isGoverned(ctx, g, sessionID))) return
  const st = slot(g, sessionID)
  g.lastToolTs.set(sessionID, Date.now())

  const items = await sessContext(ctx, sessionID)
  const goal = getGoal(items) || st.goal || ""
  if (goal) st.goal = goal
  if (!goal) return

  // operator /subgoal: enforce a freshly typed directive immediately
  const subgoal = getSubgoal(items)
  if (subgoal && subgoal.id !== st.lastSubgoalId) {
    st.lastSubgoalId = subgoal.id; st.activeSubgoal = subgoal.text; st.respSteers++
    const r = await send(ctx, g, st, sessionID, "✅ SUBAGENT-GOAL-GATE: operator directive — do this now, above routine work: " + subgoal.text, st.respSteers)
    log("SUBGOAL-SET", sessionID.slice(0, 14), "via", r.via); return
  }

  const evs = extractToolEvents(items)
  const fresh = []
  for (let i = evs.length - 1; i >= 0; i--) {
    const ev = evs[i]; if (!ev.id) continue
    if (ev.id === st.lastJudgedToolId) break
    if (isTargetTool(ev.name, ev.input, ev.output)) fresh.unshift(ev)
  }
  if (!fresh.length) return
  st.lastJudgedToolId = fresh[fresh.length - 1].id

  const rv = reviewer(ctx), rm = reviewModel()
  const canLlm = !!(rm && rv) && !scriptMode()
  const stale = archiveStaleness(evs)

  // GENUINENESS JUDGE: when a folder warning is outstanding and the agent has since done a NEW archive
  // read, the guard judges whether that read was a real consultation or a token "open-a-file-to-satisfy-
  // the-gate" gesture before resuming the same work. Guard-only: it judges behaviour, it does NOT tell the
  // agent what to do next. This is what catches the agent gaming the gate. Fires even inside the cooldown.
  if (canLlm && st.warnOutstanding) {
    let lastRead = null
    for (let i = evs.length - 1; i >= 0; i--) { const e = evs[i]; if (e.id && isArchiveRead(e.name, e.input)) { lastRead = e; break } }
    if (lastRead && lastRead.id !== st.lastJudgedReadId) {
      st.lastJudgedReadId = lastRead.id
      const bytes = (lastRead.output || "").length
      const readLabel = (lastRead.name || "read") + " " + toolTextOf(lastRead.input)
      let verdict = ""
      try { verdict = String(await withTimeout(rv(rm, withPolicy(buildFolderGenuinePrompt(goal, st.warnActions || [], readLabel, bytes, st.sentBodies || []))), REVIEW_TIMEOUT_MS) || "").trim() } catch {}
      if (/^genuine\b/i.test(verdict)) { st.warnOutstanding = false; log("FOLDER-GENUINE", sessionID.slice(0, 14), "bytes", bytes); persist(g); return }
      const body = verdict.replace(/^token[\s:\-]*/i, "").trim()
      if (body.length >= 20 && !isDuplicateBody(st.sentBodies, "⚡ SUBAGENT-GOAL-GATE (folder): " + body)) {
        st.respSteers++; st.lastRespSteerTs = Date.now()
        const r = await send(ctx, g, st, sessionID, "⚡ SUBAGENT-GOAL-GATE (folder): " + body + " (" + ARCH_ROOT + ")", st.respSteers)
        log("FOLDER-THEATER", sessionID.slice(0, 14), "bytes", bytes, "via", r.via); return
      }
    }
  }

  const remind = folderReminderDue(stale, st)
  if (Date.now() - (st.lastRespSteerTs || 0) < RESP_COOLDOWN_MS) { persist(g); return }

  // FOLDER WATCH (deterministic trigger, LLM only writes the wording): after ARCHIVE_EVERY target actions
  // with NO substantial folder read (a token open does not reset — see archiveStaleness), warn. The gate
  // decides WHETHER to warn by counting what it captured itself; the LLM never decides, it only phrases.
  if (remind) {
    st.folderRemindedAt = stale.targetsSinceArchive; st.lastRespSteerTs = Date.now()
    st.warnOutstanding = true
    st.warnActions = fresh.map(x => (x.name || "tool") + " " + (x.input?.command || x.input?.url || JSON.stringify(x.input || {}))).slice(0, 6)
    let directive = null
    if (canLlm) {
      const recent = fresh.map(x => (x.name || "tool") + " " + (x.input?.command || x.input?.url || JSON.stringify(x.input || {}))).filter(Boolean)
      for (let k = 0; k < 2 && !directive; k++) {
        try {
          const v = String(await withTimeout(rv(rm, withPolicy(buildArchiveBlindPrompt(goal, recent, stale.targetsSinceArchive, st.sentBodies || []))), REVIEW_TIMEOUT_MS) || "").trim()
          const full = "⚡ SUBAGENT-GOAL-GATE (folder): " + v + " (" + ARCH_ROOT + ")"
          if (v.length >= 20 && !isDuplicateBody(st.sentBodies, full)) directive = v + " (" + ARCH_ROOT + ")"
        } catch {}
      }
    }
    const src = directive ? "llm" : "static"
    if (!directive) directive = buildArchiveDirective(goal, stale.targetsSinceArchive)
    st.respSteers++
    const r = await send(ctx, g, st, sessionID, "⚡ SUBAGENT-GOAL-GATE (folder): " + directive, st.respSteers)
    log("FOLDER-REMIND", sessionID.slice(0, 14), "n", stale.targetsSinceArchive, "src", src, "via", r.via); return
  }
  if (folderOnly(operatorPolicy())) { persist(g); return }   // folder-only mode: the folder watch is the whole job

  // deterministic strong-signal scan → LLM confirms real + on-goal (session-scoped) before steering
  let ev = fresh[fresh.length - 1], det = { signal: false }
  for (const x of fresh) { const d = detectStrongSignal(x, goal); if (d.signal) { ev = x; det = d; break } }
  if (det.signal) {
    let directive = null
    if (canLlm) {
      try { const v = await withTimeout(rv(rm, withPolicy(buildSignalConfirmPrompt(goal, ev, det))), REVIEW_TIMEOUT_MS); const jr = parseJudge(v); if (jr.steer && jr.directive) directive = jr.directive } catch {}
      if (!directive) { log("resp-signal-unconfirmed", sessionID.slice(0, 14), "kind", det.kind); persist(g); return }
    } else directive = det.directive
    st.respSteers++
    const r = await send(ctx, g, st, sessionID, "⚡ SUBAGENT-GOAL-GATE (signal:" + det.kind + "): " + directive, st.respSteers)
    st.lastRespSteerTs = Date.now()
    log("RESP-STEER", sessionID.slice(0, 14), "kind", det.kind, "src", canLlm ? "llm" : "det", "via", r.via); persist(g); return
  }

  // 3) otherwise let the LLM judge this one response (operator-subgoal aware), guard-only
  if (canLlm) {
    try {
      const prompt = st.activeSubgoal ? buildSubgoalJudgePrompt(goal, st.activeSubgoal, ev) : buildResponseJudgePrompt(goal, ev)
      const jr = parseJudge(await withTimeout(rv(rm, withPolicy(prompt)), REVIEW_TIMEOUT_MS))
      if (jr.steer && jr.directive) {
        st.respSteers++
        const tag = st.activeSubgoal ? "⚡ SUBAGENT-GOAL-GATE (operator): " : "⚡ SUBAGENT-GOAL-GATE: "
        const r = await send(ctx, g, st, sessionID, tag + jr.directive, st.respSteers)
        st.lastRespSteerTs = Date.now()
        log("RESP-STEER", sessionID.slice(0, 14), "kind", st.activeSubgoal ? "subgoal" : "judge", "via", r.via)
      }
    } catch (err) { log("resp-judge-err", sessionID.slice(0, 14), String(err?.message || err).slice(0, 80)) }
  }
  persist(g)
}

// ── GUARD-CONTROL: the human's direct chat with the guard LLM. Any session titled GUARD-CONTROL is a
// control channel: its POLICY:/​/guard lines become standing policy the guard obeys from then on, and
// the guard LLM answers the human in that same session (two-way). NOT a governed sub-agent. ──────────
async function handleControl(ctx, g, sessionID) {
  const info = await sessGet(ctx, sessionID)
  if (!info || String(info.title || "") !== GUARD_CONTROL_TITLE) return false
  const items = await sessContext(ctx, sessionID)
  const pols = getControlPolicies(items)
  const st = slot(g, "__control__")
  st.seen ??= {}
  let added = 0
  for (const p of pols) { if (!st.seen[p.id]) { st.seen[p.id] = 1; if (addPolicy(p.text)) added++ } }
  if (added) { log("POLICY+", added, "now", operatorPolicy().split(/\r?\n/).length, "lines"); persist(g) }
  // acknowledge in the control session so the human sees it landed (and can keep chatting with the guard)
  if (added) { try { await steer(ctx, sessionID, "✅ GUARD-CONTROL: policy updated (" + added + " new rule" + (added > 1 ? "s" : "") + "). The guard will apply it to all sub-agents from now on.", "queue") } catch {} }
  return true
}

// ── TURN-END: keep-alive (no silent stop) + no-quit on a "nothing found" conclusion ───────────────
async function onTurnEnd(ctx, event) {
  if (!enabled() || stopped()) return
  const g = G(), sessionID = event.data?.sessionID
  if (!sessionID || g.seen.has(event.id)) return
  g.seen.add(event.id); if (g.seen.size > 10000) g.seen.clear()
  if (event.type === "session.execution.interrupted" && ["superseded", "shutdown"].includes(event.data?.reason)) return
  g.latest.set(sessionID, event.id)
  // A stop ordered by the main agent or the operator is final until one of them prompts the sub-agent again.
  if (event.type === "session.execution.interrupted" && event.data?.reason === "user" && g.isChild.get(sessionID) !== false) slot(g, sessionID).halted = true
  if (event.type === "session.execution.started" && g.state[sessionID]) g.state[sessionID].halted = false
  if (await handleControl(ctx, g, sessionID)) return   // GUARD-CONTROL channel, not a governed subagent
  if (!(await isGoverned(ctx, g, sessionID))) return

  if (event.type === "session.execution.interrupted" && event.data?.reason === "user") {
    log("HALTED", sessionID.slice(0, 14), "stopped by main agent/operator"); persist(g); return
  }
  // provider/capacity failure or inactivity → continue the SAME sub-agent, backing off while it keeps failing
  if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
    const st = slot(g, sessionID), err = event.data?.error
    if (isStopOrder(await sessContext(ctx, sessionID))) { st.halted = true; log("HALTED", sessionID.slice(0, 14), "stop order"); persist(g); return }
    st.failStreak = (st.failStreak || 0) + 1; persist(g)
    await new Promise(r => setTimeout(r, recoverDelay(st.failStreak)))
    if (g.latest.get(sessionID) !== event.id || st.halted || stopped() || !enabled()) return
    await resume(ctx, g, st, sessionID, String(err?.message || err?.type || event.data?.reason || "provider error").slice(0, 160), "RECOVER"); return
  }

  await new Promise(r => setTimeout(r, SETTLE_MS))
  if (g.latest.get(sessionID) !== event.id) return
  if (event.type !== "session.execution.succeeded") return

  const st = slot(g, sessionID)
  const items = await sessContext(ctx, sessionID)
  const goal = getGoal(items) || st.goal || ""
  if (goal) st.goal = goal
  if (!goal) return
  const text = lastAssistant(items)
  st.failStreak = 0
  if (isStopDeclaration(text) || isStopOrder(items)) { st.halted = true; log("HALTED", sessionID.slice(0, 14), "stop order"); persist(g); return }
  const positive = hasPositiveFinding(text)

  if (isGiveup(text) && !positive && !folderOnly(operatorPolicy())) {
    st.nudges++
    const reason = "a 'no bug / nothing exploitable' conclusion is NOT accepted and does NOT end the hunt — you may not stop until you FIND and PROVE a concrete vulnerability. Keep going: mine the research folder for the technique and build the proof."
    let msg = NUDGE_TEXT(reason, goal)
    if (reviewModel() && reviewer(ctx) && !scriptMode()) {
      try { const c = await withTimeout(reviewer(ctx)(reviewModel(), withPolicy(buildReviewPrompt(goal, text, reason))), REVIEW_TIMEOUT_MS); if (c) { const rm2 = reviewMessage(c, reason, goal); if (rm2.usedLlm) msg = rm2.text } } catch {}
    }
    const r = await send(ctx, g, st, sessionID, msg, st.nudges, "queue")
    log("NO-QUIT", sessionID.slice(0, 14), "nudge", st.nudges, "via", r.via); return
  }
  if (GATE_DONE_RE.test(text) && (positive || !isGiveup(text))) { log("DONE", sessionID.slice(0, 14), positive ? "positive" : "non-giveup"); return }

  const wait = CONTINUE_MS - (Date.now() - (st.lastContinueTs || 0))
  if (wait > 0) await new Promise(r => setTimeout(r, wait))
  if (g.latest.get(sessionID) !== event.id || st.halted || stopped() || !enabled()) return
  st.lastContinueTs = Date.now()
  await resume(ctx, g, st, sessionID, "you ended your turn before writing SUBAGENT-DONE with a proven finding", "CONTINUE")
  persist(g)
}

// ── plugin entry (v2 setup) ───────────────────────────────────────────────────────────────────────
export default {
  id: "subagent-goal-gate",
  async setup(ctx) {
    log("SETUP " + VERSION + " msg-mode=" + (scriptMode() ? "script" : "llm") + " keys=" + Object.keys(ctx || {}).join(","))
    const hooks = []
    try { ctx.app?.setConfig?.({ experimental: { location_idle_timeout: false } }) } catch {}
    try { hooks.push(await ctx.tool.hook("execute.after", async (e) => { try { await onToolResult(ctx, e) } catch (err) { log("tool-hook-err", String(err?.message || err).slice(0, 100)) } })) } catch (err) { log("tool-hook-register-failed", String(err?.message || err).slice(0, 100)) }
    try { if (ctx.command?.register && !globalThis.__sggCmd) { globalThis.__sggCmd = true; ctx.command.register({ name: "subgoal", description: "Give the gate a live directive to enforce on this subagent" }) } } catch {}

    let done = false, iterator
    void (async () => {
      while (!done) {
        try {
          iterator = ctx.event.subscribe({ types: EVT })[Symbol.asyncIterator]()
          for (;;) { const n = await iterator.next(); if (n.done) break; void onTurnEnd(ctx, n.value).catch(e => log("evt-err", String(e?.message || e).slice(0, 100))) }
        } catch (e) { log("subscribe-err", String(e?.message || e).slice(0, 100)) }
        if (!done) await new Promise(r => setTimeout(r, 4000))
      }
    })()
    log("polling started " + VERSION + " (event-driven)")
    return async () => { done = true; try { await iterator?.return?.() } catch {}; for (const h of hooks) { try { await h.dispose?.() } catch {} } }
  },
}
