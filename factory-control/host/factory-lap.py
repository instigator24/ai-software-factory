#!/usr/bin/env python3
"""Run one factory lap in the foreground and keep the lap ledger.

The launcher (factory-direct-fire.py) starts this script as the main process of a
transient `factory-lap-*` unit. The script runs `factory/consumer.py run` in the
foreground for the whole lap, so the unit stays active while the lap does; systemd's
`RuntimeMaxSec` on the unit is the wall clock, and `--max-seconds` here is the same
bound applied by this script, so a lap never outlives it with or without systemd.

The ledger is `<project>/.factory/laps.jsonl`, one JSON line when the lap starts and
one when it ends: run id, unit, start, exit code and the run's final status. It is
written from what the launcher printed and what `factory runs` reports; this script
never opens Archon's database.
"""
from __future__ import annotations

import argparse
import json
import os
import queue
import re
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

LEDGER = ".factory/laps.jsonl"
RUN_ID = re.compile(r"\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b")
TRANSCRIPT = re.compile(r"Transcript:\s*(\S+)")
# A lap may idle 45 minutes at each of pick, build, check-app and review, plus a ship
# pipeline; the claim window must outlive the longest lap, and the wall clock the claim
# window (plus an hour), so a run killed by the clock never holds its claim for long.
FLOOR_SECONDS = 8 * 3600
TERM_GRACE_SECONDS = 120


def unit_name() -> str:
    """The systemd unit this process runs in, from its cgroup; empty outside one."""
    try:
        cgroup = Path("/proc/self/cgroup").read_text(encoding="utf-8")
    except OSError:
        return ""
    for line in cgroup.splitlines():
        _, _, path = line.partition(":")
        name = path.rsplit("/", 1)[-1]
        if name.startswith("factory-lap-") and name.endswith(".service"):
            return name
    return ""


def ledger(root: Path, record: dict) -> None:
    record["ts"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    path = root / LEDGER
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, sort_keys=True) + "\n")


def consumer(root: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "factory/consumer.py", *args], cwd=root,
                          capture_output=True, text=True, timeout=120)


def launch_config(root: Path) -> tuple[str, list[str]]:
    trigger = json.loads((root / ".factory" / "trigger.json").read_text(encoding="utf-8"))
    launch = trigger["binding"]["launch"]
    args = [launch["workflowName"]]
    for key, value in launch.get("inputs", {}).items():
        args += ["--input", f"{key}={value}"]
    return launch["workflowName"], args


def claim_seconds(args: list[str]) -> int:
    for index, arg in enumerate(args[:-1]):
        if arg == "--input" and args[index + 1].startswith("claim_hours="):
            try:
                return int(float(args[index + 1].split("=", 1)[1])) * 3600
            except ValueError:
                break
    return 6 * 3600


def final_status(root: Path, run_id: str) -> str:
    """The run row's status, read through the factory's CLI; `unknown` when unreadable."""
    try:
        runs = json.loads(consumer(root, "runs", "--json").stdout).get("runs", [])
    except (OSError, ValueError, subprocess.SubprocessError):
        return "unknown"
    for run in runs:
        if run.get("id") == run_id:
            return str(run.get("status") or "unknown")
    return "unknown"


def run_id_from_output(line: str) -> str:
    match = TRANSCRIPT.search(line)
    if match:
        found = RUN_ID.search(match.group(1))
        if found:
            return found.group(1)
    return ""


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--unit", default="")
    parser.add_argument("--max-seconds", type=int, default=0,
                        help="Wall clock for the lap; default: claim window plus an hour, at least 8 hours")
    parser.add_argument("--term-grace", type=int, default=TERM_GRACE_SECONDS)
    options = parser.parse_args()
    root = options.root.resolve()
    unit = options.unit or unit_name()
    try:
        workflow, args = launch_config(root)
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f"factory-lap: no launch configuration in {root}: {error}", file=sys.stderr)
        return 2
    max_seconds = options.max_seconds or max(FLOOR_SECONDS, claim_seconds(args) + 3600)

    started = time.time()
    record = {"event": "start", "project": str(root), "unit": unit, "workflow": workflow,
              "max_seconds": max_seconds, "started_at": datetime.fromtimestamp(started, timezone.utc).isoformat(timespec="seconds")}

    def end(run_id: str, exit_code, status: str, signal_name: str, timed_out: bool) -> int:
        ledger(root, {"event": "end", "project": str(root), "unit": unit, "workflow": workflow,
                      "run_id": run_id, "started_at": record["started_at"], "exit_code": exit_code,
                      "status": status, "signal": signal_name, "timed_out": timed_out,
                      "duration_s": int(time.time() - started)})
        return 0 if exit_code == 0 and status in {"completed", "unknown"} else 1

    child = subprocess.Popen([sys.executable, "factory/consumer.py", "run", *args], cwd=root,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                            errors="replace", start_new_session=True)
    ledger(root, record)
    run_id = ""
    signalled: list[str] = []
    deadline = started + max_seconds
    signal.signal(signal.SIGTERM, lambda *_: signalled.append("TERM"))
    signal.signal(signal.SIGINT, lambda *_: signalled.append("INT"))
    timed_out = False

    def stop(name: str) -> None:
        # The lap runs in its own session; Archon records a stop reason on SIGTERM.
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        print(f"factory-lap: sent SIGTERM to the lap ({name})", file=sys.stderr)
        try:
            child.wait(timeout=options.term_grace)
        except subprocess.TimeoutExpired:
            print(f"factory-lap: the lap did not stop within {options.term_grace}s; SIGKILL", file=sys.stderr)
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()

    lines: "queue.Queue[str | None]" = queue.Queue()

    def pump() -> None:
        # A lap can stay silent for many minutes, so the clock and the signal are checked
        # in the main thread while this one waits for the next line.
        for line in child.stdout:  # type: ignore[union-attr]
            sys.stdout.write(line)
            sys.stdout.flush()
            lines.put(line)
        lines.put(None)

    threading.Thread(target=pump, daemon=True).start()
    while True:
        try:
            line = lines.get(timeout=5)
        except queue.Empty:
            line = ""
        if line is None:
            break
        if line and run_id == "":
            run_id = run_id_from_output(line)
            if run_id != "":
                ledger(root, {"event": "run", "project": str(root), "unit": unit, "run_id": run_id,
                              "started_at": record["started_at"]})
        if signalled and child.poll() is None:
            stop(f"SIG{signalled[0]}")
            break
        if time.time() >= deadline and not timed_out:
            timed_out = True
            print(f"factory-lap: the lap reached its wall clock of {max_seconds}s", file=sys.stderr)
            stop("wall clock")
            break
    child.wait()
    if run_id == "":
        # The launcher printed no transcript line; find the row by start time instead.
        try:
            rows = json.loads(consumer(root, "runs", "--json").stdout).get("runs", [])
        except (OSError, ValueError, subprocess.SubprocessError):
            rows = []
        for row in rows:
            if row.get("workflow_name") != workflow:
                continue
            began = str(row.get("started_at") or "")
            try:
                at = datetime.fromisoformat(began.replace("Z", "+00:00")).timestamp()
            except ValueError:
                continue
            if at >= started - 5:
                run_id = str(row.get("id"))
                break
    exit_code = child.returncode
    status = final_status(root, run_id) if run_id else "unknown"
    print(f"factory-lap: run {run_id or '(none)'} exit {exit_code} status {status}"
          f"{' after ' + str(signalled[0]) if signalled else ''}{' (wall clock)' if timed_out else ''}",
          file=sys.stderr)
    return end(run_id, exit_code, status, signalled[0] if signalled else "", timed_out)


if __name__ == "__main__":
    raise SystemExit(main())
