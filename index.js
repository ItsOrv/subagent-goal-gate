// subagent-goal-gate — EVENT-DRIVEN supervisor for OpenCode v2 bug-hunting sub-agents (v40).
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
// All pure detection + prompt logic lives in ./core.js (154 unit tests). This file is only the runtime.
import { _test, _infra } from "./core.js"

const {
  getGoal, getSubgoal, extractToolEvents, isTargetTool, archiveStaleness, archiveBlindDue,
  detectStrongSignal, buildArchiveBlindPrompt, buildArchiveDirective, buildSignalConfirmPrompt,
  buildResponseJudgePrompt, buildSubgoalJudgePrompt, buildReviewPrompt, reviewMessage, parseJudge,
  toolTextOf, isGiveup, hasPositiveFinding, isStopDeclaration, continueDue,
} = _test
const { withPolicy, getControlPolicies } = _test
const {
  log, enabled, stopped, scriptMode, reviewModel, reviewer, withTimeout,
  loadState, saveState, loadTargetsFile, decorateNudge, NUDGE_TEXT,
  addPolicy, operatorPolicy, GUARD_CONTROL_TITLE,
  ARCH_ROOT, REVIEW_TIMEOUT_MS, RESP_COOLDOWN_MS, ARCHIVE_PUSH_CAP, CONTINUE_MS,
  archiveReminderDue, recoverDue, buildRecoveryPrompt,
  normalizeBody, isDuplicateBody, rememberBody, ARCHIVE_EVERY, RECOVER_MS,
} = _infra

// Operator red line: NEVER send a duplicate message. decorateNudge already guarantees byte-uniqueness;
// this guards the SEMANTIC body. LLM-authored sends vary on their own; if a body still matches a recent
// send we append a short neutral disambiguator (adds no new directive). Every send is recorded.
const VARY = ["(still open — keep at it)", "(this remains true)", "(flagging again)", "(not resolved yet)",
  "(same point, do not skip it)", "(repeating because it still stands)"]
async function send(ctx, g, st, sessionID, body, counter, delivery = "steer") {
  let b = String(body || "")
  if (isDuplicateBody(st.sentBodies, b)) b = b + " " + VARY[Math.max(0, counter) % VARY.length]
  st.sentBodies = rememberBody(st.sentBodies, b)
  const r = await steer(ctx, sessionID, decorateNudge(b, counter, Date.now()), delivery)
  persist(g)
  return r
}

const VERSION = "v40"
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
  if (Date.now() - (st.lastRespSteerTs || 0) < RESP_COOLDOWN_MS) { persist(g); return }

  const rv = reviewer(ctx), rm = reviewModel()
  const canLlm = !!(rm && rv) && !scriptMode()

  // 1) deterministic strong-signal scan → LLM confirms real + on-goal (session-scoped) before steering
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

  // 2) archive-blindness: working the target without consulting the folder (capped at ARCHIVE_PUSH_CAP)
  const stale = archiveStaleness(evs)
  if (stale.targetsSinceArchive === 0 && stale.everTouched) st.archivePushes = 0
  if (archiveBlindDue(stale, st)) {
    let directive = null
    if (canLlm) {
      const recent = fresh.map(x => (x.name || "tool") + " " + toolTextOf(x.input)).filter(Boolean)
      try { const v = await withTimeout(rv(rm, withPolicy(buildArchiveBlindPrompt(goal, recent, stale.targetsSinceArchive))), REVIEW_TIMEOUT_MS); if (v && String(v).trim().length >= 20) directive = String(v).trim() } catch {}
    }
    const src = directive ? "llm" : "static"
    if (!directive) directive = buildArchiveDirective(goal, stale.targetsSinceArchive)
    st.respSteers++; st.archivePushes++
    const r = await send(ctx, g, st, sessionID, "⚡ SUBAGENT-GOAL-GATE (archive-blind): " + directive, st.respSteers)
    st.lastRespSteerTs = Date.now()
    log("RESP-STEER", sessionID.slice(0, 14), "kind", "archive-blind", "n", stale.targetsSinceArchive, "push", st.archivePushes, "src", src, "via", r.via); return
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
  if (await handleControl(ctx, g, sessionID)) return   // GUARD-CONTROL channel, not a governed subagent
  if (!(await isGoverned(ctx, g, sessionID))) return

  // provider/capacity FAILURE → re-wake the SAME subagent fast so a 10h+ hunt never dies on it.
  // Throttled by RECOVER_MS, never capped. (interrupted/superseded/shutdown already returned above.)
  if (event.type === "session.execution.failed" ||
      (event.type === "session.execution.interrupted" && !["superseded", "shutdown"].includes(event.data?.reason))) {
    const st = slot(g, sessionID)
    if (!recoverDue(st, Date.now())) return
    st.lastRecoverTs = Date.now(); st.recovers = (st.recovers || 0) + 1
    const goal = getGoal(await sessContext(ctx, sessionID)) || st.goal || ""
    const errText = String(event.data?.error?.message || event.data?.error || event.data?.reason || "provider error")
    let msg = "↻ SUBAGENT-GOAL-GATE: your last turn hit a provider/capacity error — not your fault and NOT a stop. Resume your own last step and keep pursuing your GOAL; do not abandon the hunt."
    if (reviewModel() && reviewer(ctx) && !scriptMode()) {
      try { const c = await withTimeout(reviewer(ctx)(reviewModel(), withPolicy(buildRecoveryPrompt(goal, errText))), REVIEW_TIMEOUT_MS); if (c && String(c).trim().length >= 12) msg = "↻ SUBAGENT-GOAL-GATE: " + String(c).trim() } catch {}
    }
    const r = await send(ctx, g, st, sessionID, msg, st.recovers, "queue")
    log("RECOVER", sessionID.slice(0, 14), "n", st.recovers, "err", errText.slice(0, 40), "via", r.via); return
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
  if (isStopDeclaration(text)) return
  const positive = hasPositiveFinding(text)

  // response accounting for the mandatory folder-reference cadence (operator spec: every ARCHIVE_EVERY)
  st.respCount = (st.respCount || 0) + 1
  const turnStale = archiveStaleness(extractToolEvents(items))
  if (turnStale.everTouched && turnStale.targetsSinceArchive === 0) st.archiveMark = st.respCount  // consulted this turn
  st.respSinceArchive = st.respCount - (st.archiveMark || 0)

  if (isGiveup(text) && !positive) {
    st.nudges++
    const reason = "a 'no bug / nothing exploitable' conclusion is NOT accepted and does NOT end the hunt — you may not stop until you FIND and PROVE a concrete vulnerability. Keep going: mine the research folder for the technique and build the proof."
    let msg = NUDGE_TEXT(reason, goal)
    if (reviewModel() && reviewer(ctx) && !scriptMode()) {
      try { const c = await withTimeout(reviewer(ctx)(reviewModel(), withPolicy(buildReviewPrompt(goal, text, reason))), REVIEW_TIMEOUT_MS); if (c) { const rm2 = reviewMessage(c, reason, goal); if (rm2.usedLlm) msg = rm2.text } } catch {}
    }
    const r = await send(ctx, g, st, sessionID, msg, st.nudges, "queue")
    log("NO-QUIT", sessionID.slice(0, 14), "nudge", st.nudges, "via", r.via); return
  }
  if (GATE_DONE_RE.test(text)) { log("DONE", sessionID.slice(0, 14), positive ? "positive" : "non-giveup"); return }

  // MANDATORY folder-reference reminder: every ARCHIVE_EVERY server responses with no archive consult,
  // the guard must remind (LLM-authored & varied, guard-only). Not capped — operator requires it always.
  if (turnStale.everTouched && archiveReminderDue(st)) {
    let directive = buildArchiveDirective(goal, turnStale.targetsSinceArchive)
    if (reviewModel() && reviewer(ctx) && !scriptMode()) {
      const recent = extractToolEvents(items).slice(-6).map(x => (x.name || "tool") + " " + toolTextOf(x.input)).filter(Boolean)
      try { const v = await withTimeout(reviewer(ctx)(reviewModel(), withPolicy(buildArchiveBlindPrompt(goal, recent, st.respSinceArchive))), REVIEW_TIMEOUT_MS); if (v && String(v).trim().length >= 20) directive = String(v).trim() } catch {}
    }
    st.archiveMark = st.respCount; st.respSinceArchive = 0; st.reminders = (st.reminders || 0) + 1
    const r = await send(ctx, g, st, sessionID, "⚡ SUBAGENT-GOAL-GATE (folder-check · " + st.respCount + " responses in): " + directive, st.reminders, "queue")
    log("ARCHIVE-REMIND", sessionID.slice(0, 14), "every", ARCHIVE_EVERY, "resp", st.respCount, "via", r.via); return
  }

  if (continueDue(st, Date.now())) {
    st.continues++; st.lastContinueTs = Date.now()
    const r = await send(ctx, g, st, sessionID, "▶ SUBAGENT-GOAL-GATE: that finding is logged — the hunt is NOT over. Find the next issue, keep mining the research folder, and stop only when you write SUBAGENT-DONE with full proof.", st.continues, "queue")
    log("CONTINUE", sessionID.slice(0, 14), "n", st.continues, "via", r.via)
  }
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
