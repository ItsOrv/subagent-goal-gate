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
import { _test, _infra } from "./core.js"

const {
  getGoal, getSubgoal, extractToolEvents, isTargetTool, archiveStaleness,
  detectStrongSignal, buildArchiveBlindPrompt, buildArchiveDirective, buildSignalConfirmPrompt,
  buildResponseJudgePrompt, buildSubgoalJudgePrompt, buildReviewPrompt, reviewMessage, parseJudge,
  toolTextOf, isGiveup, hasPositiveFinding, isStopDeclaration,
} = _test
const { withPolicy, getControlPolicies } = _test
const {
  log, enabled, stopped, scriptMode, reviewModel, reviewer, withTimeout,
  loadState, saveState, loadTargetsFile, decorateNudge, NUDGE_TEXT,
  addPolicy, operatorPolicy, GUARD_CONTROL_TITLE,
  ARCH_ROOT, REVIEW_TIMEOUT_MS, RESP_COOLDOWN_MS, CONTINUE_MS,
  folderReminderDue, folderOnly, logSent, chatVisible, buildFolderGenuinePrompt, recoverDelay, isStopOrder, buildResumePrompt,
  normalizeBody, isDuplicateBody, rememberBody, ARCHIVE_EVERY, RECOVER_MS,
} = _infra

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
