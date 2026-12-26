# subagent-goal-gate

OpenCode plugin that holds **subagent** sessions to a hard output contract while they work an
offline knowledge archive (e.g. a security payload/technique dump).

For every session that has a `GOAL:` set, the gate:

- requires each finished answer to carry a **fresh `VAR-LEDGER`** table whose rows cite **real,
  on-disk archive files** (stale/duplicate ledgers are rejected);
- requires every ledger row to **declare the observation channel** where the signal was (or will be) seen — direct response / OOB callback / secondary sink / timing / `pending` — so **blind SSRF, stored/blind XSS, and blind RCE** are not silently closed just because the direct response didn't change;
- **rejects lazy "nothing found" closes** unless the answer proves a deep search (a decision-map,
  a category `README.md`, or a hacktricks page actually opened);
- re-nudges an unresolved/idle session (escalating `queue` → `steer`), never going fully silent,
  never double-nudging (single-flight + per-message dedup + disk-persisted state);
- optionally enforces **per-HTTP-request** archive references via `archlog.py`.

Message-level and per-request logic are pure and unit-tested: `npm test` (no network, no fixtures).

## Install (OpenCode)

Add to `opencode.json(c)`:

```jsonc
{ "plugin": ["subagent-goal-gate@git+https://github.com/ItsOrv/subagent-goal-gate.git"] }
```

Enable it by creating the switch file the gate watches (so it is off until you want it):
`<V32>\plugin-gate.enabled` (empty file).

Paths are env-configurable (defaults shown):
`SUBAGENT_GATE_ROOT="C:\bug bounty"`, `SUBAGENT_GATE_V32=<ROOT>\research\v32`,
`SUBAGENT_GATE_ARCHIVE=<ROOT>\security-archive-complete-2026-12-20`.

## Usage

In each subagent session, send one message that begins with the goal:

```
GOAL: <what this subagent must achieve>
```

Only sessions with a `GOAL:` are governed; everything else is ignored.

### Optional: per-request enforcement

In each agent script, two lines wire `archlog.py` (it monkey-patches `requests.Session.request`,
so every HTTP call in any client idiom is covered):

```python
import archlog
archlog.set_file(r"<V32>\<AGENT>\http-archive-log.jsonl")
# before a request whose payload came from the archive:
archlog.note(r"repo-extracts/PayloadsAllTheThings/Command Injection/README.md")
```

Requests sent without a preceding `note()` are logged as unreferenced; if a batch of requests
since the last answer references no real archive file, the gate nudges.

## License

MIT
