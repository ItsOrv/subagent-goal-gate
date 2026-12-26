"""archlog — target-agnostic per-request archive-reference logger.

One import wires EVERY http request (a1/b1/c1/e1/v28/any future lib) because all of them
go through requests.Session.request. Usage in an agent script:

    import archlog
    archlog.set_file(r"C:\\bug bounty\\research\\v32\\A1\\http-archive-log.jsonl")
    ...
    archlog.note(r"repo-extracts/PayloadsAllTheThings/Command Injection/README.md")  # file the payload came from
    code, j, r = req("POST", "/api/...", body={...})   # this request is logged WITH that arch path

`note()` attaches to the NEXT request only (20s TTL). Requests sent without a preceding note()
are logged with "arch": null — the gate counts those as unreferenced and nudges.
webhook.site / localhost calls are skipped (not target traffic).
"""
import os, json, time, threading
from urllib.parse import urlparse
import requests

requests.packages.urllib3.disable_warnings()

FILE = os.environ.get("ARCHLOG_FILE", "")
NOTE_TTL = 20.0
SKIP_HOSTS = ("webhook.site", "127.0.0.1", "localhost", "::1")

_pending = {"path": None, "ts": 0.0}
_lock = threading.Lock()


def set_file(p):
    global FILE
    FILE = p


def note(archive_path):
    with _lock:
        _pending["path"] = archive_path
        _pending["ts"] = time.time()


def _host(url):
    try:
        return (urlparse(url).hostname or "").lower()
    except Exception:
        return ""


def _take_note():
    with _lock:
        fresh = _pending["path"] if (time.time() - _pending["ts"] < NOTE_TTL) else None
        _pending["path"] = None
        return fresh


_orig = requests.sessions.Session.request


def _patched(self, method, url, *a, **k):
    r = _orig(self, method, url, *a, **k)
    try:
        host = _host(url)
        if FILE and host and not any(s in host for s in SKIP_HOSTS):
            line = {"ts": round(time.time(), 3), "method": str(method).upper(),
                    "url": (url or "")[:300], "status": getattr(r, "status_code", None),
                    "arch": _take_note()}
            with open(FILE, "a", encoding="utf-8") as f:
                f.write(json.dumps(line, ensure_ascii=False) + "\n")
    except Exception:
        pass
    return r


if getattr(requests.sessions.Session.request, "__name__", "") != "_patched":
    requests.sessions.Session.request = _patched
