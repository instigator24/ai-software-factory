#!/usr/bin/env python3
"""Launch one factory lap directly, behind the factory's own launch gate.

The timer's tick. It never creates a pending trigger run: it asks `factory/consumer.py`
what `schedule fire` asks (`launch_decision`: release the claims of ended runs, sweep
runs whose launch stuck or whose log died, and start a lap only when the board has
workable work), then starts the lap in a transient `factory-lap-*` unit whose main
process is factory-lap.py for the whole lap. That unit carries the lap's wall clock
(`RuntimeMaxSec`, at least the claim window), and factory-lap.py keeps the lap ledger.

Stale rows are reaped first by the reaper's rules (factory-pending-reaper.py), which
never launches; this script never abandons a run itself.
"""
from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import time
from pathlib import Path

FLOOR_SECONDS = 8 * 3600
# systemd stops the unit at RuntimeMaxSec: the main process gets SIGTERM first and
# forwards it to the lap; after this, everything left in the unit is killed.
STOP_GRACE_SECONDS = 180


def load(path: Path):
    spec = importlib.util.spec_from_file_location(path.stem.replace("-", "_"), path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: factory-direct-fire.py <project-root>", file=sys.stderr)
        return 2
    root = Path(sys.argv[1]).resolve()
    here = Path(__file__).resolve().parent
    # The project's own factory: the same gate `schedule fire` runs.
    consumer = load(root / "factory/consumer.py")

    reaper = load(here / "factory-pending-reaper.py")
    shared = consumer.shared_root(root)

    def runs() -> list[dict]:
        settings = consumer.read_settings(root)
        source = consumer.verify_source(settings)
        return consumer.native_json(settings, source, ["workflow", "runs", "--limit", "100"], root).get("runs", [])

    try:
        rows = runs()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as exc:
        print(f"factory-direct-fire: runs check failed: {str(exc)[:300]}", file=sys.stderr)
        return 1
    reaper.reap(str(root), rows)
    if any(r.get("status") == "running" for r in rows if isinstance(r.get("id"), str)):
        print(f"{root.name}: active lap already running; skip")
        return 0

    if (shared / ".factory/STOP").exists():
        print("Local STOP is set; no lap launched. Use unhalt to resume.", file=sys.stderr)
        return 0
    if (shared / consumer.PAUSE).exists():
        print("Scheduled launches paused; no lap launched. Use unpause to resume.", file=sys.stderr)
        return 0
    with consumer.single_flight(shared / ".factory/fire.lock") as held:
        if not held:
            print("Another launcher holds the fire lock; this tick skips the launch.")
            return 0
        try:
            settings = consumer.read_settings(root)
            source = consumer.verify_source(settings)
            trigger = json.loads((shared / consumer.TRIGGER).read_text(encoding="utf-8"))
            launch = trigger["binding"]["launch"]
            decision = consumer.launch_decision(root, settings, source, sys.stderr.write)
        except (ValueError, KeyError, OSError, TypeError, subprocess.SubprocessError) as exc:
            print(f"factory-direct-fire: launch gate failed: {str(exc)[:300]}", file=sys.stderr)
            return 1
        if not decision:
            print(f"{root.name}: no launch this tick")
            return 0

        claim_hours = 6
        try:
            claim_hours = int(float((launch.get("inputs") or {}).get("claim_hours", "6") or 6))
        except ValueError:
            pass
        max_seconds = max(FLOOR_SECONDS, (claim_hours + 1) * 3600)
        unit = f"factory-lap-{root.name}-{int(time.time())}"
        command = [sys.executable, str(here / "factory-lap.py"), str(root), "--unit", unit,
                   "--max-seconds", str(max_seconds)]
        launch_args = [
            "systemd-run", "--user", f"--unit={unit}",
            "--property=KillMode=mixed",
            f"--property=RuntimeMaxSec={max_seconds}",
            f"--property=TimeoutStopSec={STOP_GRACE_SECONDS}",
            f"--working-directory={root}",
            f"--setenv=PATH={os.environ.get('PATH', '')}",
            *([f"--setenv=IS_SANDBOX={os.environ['IS_SANDBOX']}"] if os.environ.get("IS_SANDBOX") else []),
            *command,
        ]
        out = subprocess.run(launch_args, cwd=root, capture_output=True, text=True, timeout=120)
        if out.returncode != 0:
            # Without systemd, the wrapper still bounds the lap and keeps the ledger;
            # it runs in its own session so this tick's exit does not kill it.
            subprocess.Popen(command, cwd=root, start_new_session=True)
            print(f"{root.name}: systemd-run failed ({(out.stderr or out.stdout).strip()[-200:]}); started {unit} detached")
            return 0
        print(f"{root.name}: launched {unit} (wall clock {max_seconds}s)")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
