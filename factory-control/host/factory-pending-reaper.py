#!/usr/bin/env python3
"""Abandon stale pending runs and orphaned running factory runs. It never launches.

A pending run older than MAX_AGE_SEC has no launcher under direct fire (a lap that
starts runs at once), so it is abandoned. A running row is an orphan only when the
process that owns it is gone: Archon stamps each run with the host and pid of the
bun process executing it (`metadata.execution_owner`), and that pid must be alive
on this host with `--cwd <project>` on its command line. Log silence is never the
test: healthy laps go silent for many minutes during check-app and review. When no
owner is recorded, the run's live-owner endpoint (a socket its runner holds open)
decides; when that cannot be read either, the run must have been silent for an hour.

Abandon goes through `factory/consumer.py abandon`. Archon's abandon does not refuse
a live owner: it stops the owning process and marks the run cancelled, so no refusal
may be relied on here. The owner test above is the guard: a running row is abandoned
only when its recorded owner pid is gone (after the grace) or, with no owner recorded,
when no live-owner socket answers and the run has been silent for an hour.
"""
import glob
import hashlib
import json
import os
import socket
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

CODE_ROOT = "/home/joel/Code"
MAX_AGE_SEC = 180
# A dead owner is dead; the grace only keeps a row written moments before its runner
# exits from being read while the launcher is still finishing.
ORPHAN_GRACE_SEC = 120
# Matches consumer.py's silent sweep: the longest healthy silence measured over 150
# runs was 29.5 minutes.
UNKNOWN_OWNER_SILENT_SEC = 3600
LOG = "/home/joel/HermesWorkspace/factory-pending-reaper.log"
HOST = socket.gethostname()


def log(msg):
    line = f"{datetime.now().isoformat(timespec='seconds')} {msg}"
    print(line, flush=True)
    with open(LOG, "a") as f:
        f.write(line + "\n")


def owner_answering(run_id):
    """Whether a process holds this run's live-owner endpoint open on this host."""
    token = hashlib.sha256(run_id.encode()).hexdigest()[:32]
    path = f"/tmp/archon-{os.getuid()}/{token}.sock"
    if not os.path.exists(path):
        return False
    probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    probe.settimeout(2)
    try:
        probe.connect(path)
        return True
    except OSError:
        return False
    finally:
        probe.close()


def owner_alive(project, run):
    """True, False, or None when the owner cannot be judged from this host."""
    owner = (run.get("metadata") or {}).get("execution_owner")
    if not isinstance(owner, dict):
        return None
    host, pid = owner.get("host"), owner.get("pid")
    if host != HOST or not isinstance(pid, int) or pid <= 0:
        return None
    try:
        cmdline = open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\0", b" ")
    except OSError:
        return False
    if f"--cwd {project}".encode() not in cmdline or b"workflow run" not in cmdline:
        return False
    if owner.get("uid") not in (None, os.getuid()):
        return None
    return True


def last_activity(run):
    """Latest log mtime for a run, or its started_at if no log exists yet."""
    newest = None
    for log in glob.glob(str(Path.home() / ".archon/workspaces/*/*/logs" / f"{run.get('id')}.jsonl")):
        try:
            newest = max(newest or 0, os.path.getmtime(log))
        except OSError:
            pass
    if newest is not None:
        return newest
    ts = parse_ts(run.get("started_at"))
    return ts.timestamp() if ts else 0


def parse_ts(value):
    if not value:
        return None
    try:
        return datetime.strptime(value, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
    except Exception:
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00"))
        except Exception:
            return None


def abandon(project, run_id, why):
    """Abandon through the factory; True only when Archon recorded the run cancelled."""
    result = subprocess.run(
        [sys.executable, "factory/consumer.py", "abandon", run_id],
        cwd=project, capture_output=True, text=True, timeout=120,
    )
    if result.returncode != 0:
        tail = (result.stderr or result.stdout).strip().splitlines()
        log(f"{project}: abandon of {run_id} refused ({why}): {tail[-1][:300] if tail else 'no output'}")
        return False
    log(f"{project}: abandoned {run_id} ({why})")
    return True


def reap(project, runs):
    """Abandon this project's stale pending and orphaned running rows. Returns the IDs."""
    abandoned = []
    now = datetime.now(timezone.utc)
    for run in runs:
        if not isinstance(run.get("id"), str):
            continue
        rid = run["id"]
        if run.get("status") == "pending":
            ts = parse_ts(run.get("started_at"))
            if ts and (now - ts).total_seconds() > MAX_AGE_SEC:
                if abandon(project, rid, f"pending since {run.get('started_at')}"):
                    abandoned.append(rid)
            continue
        if run.get("status") != "running":
            continue
        alive = owner_alive(project, run)
        if alive is None and owner_answering(rid):
            alive = True
        if alive is True:
            continue
        age = time.time() - last_activity(run)
        needed = ORPHAN_GRACE_SEC if alive is False else UNKNOWN_OWNER_SILENT_SEC
        if age < needed:
            continue
        if alive is None:
            why = f"owner not recorded on this host and idle {int(age)}s"
        else:
            why = f"owner pid gone, idle {int(age)}s"
        if abandon(project, rid, why):
            abandoned.append(rid)
    return abandoned


def walk_factories(root):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in {"node_modules", ".git", "dist", "build", ".venv", "target"}]
        if "consumer.json" in filenames and Path(dirpath).name == ".factory":
            yield str(Path(dirpath).parent)


def main():
    for project in sorted(set(walk_factories(CODE_ROOT))):
        factory_dir = Path(project) / ".factory"
        if (factory_dir / "PAUSE").exists() or (factory_dir / "STOP").exists():
            continue
        try:
            raw = subprocess.check_output(
                [sys.executable, "factory/consumer.py", "runs", "--json"],
                cwd=project, stderr=subprocess.DEVNULL, timeout=30,
            )
            runs = json.loads(raw).get("runs", [])
        except Exception as e:
            log(f"{project}: runs check failed: {e}")
            continue
        reap(project, runs)


if __name__ == "__main__":
    main()
