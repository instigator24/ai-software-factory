# Host launchers (shared by every factory project on this host)

The control UI's Run Lap button and the per-project timers both start laps through
these scripts. They are the versioned source; the systemd units execute the copies
at `/home/joel/HermesWorkspace/` (each `archonfactory-<project>.service` runs
`factory-direct-fire.py <project>`, `factory-pending-reaper.service` runs
`factory-pending-reaper.py`), so copy an edited file there before expecting a change.

- `factory-direct-fire.py <project>`: the timer's tick. Reaps first (see below), skips
  when a lap is active, then asks the project's own `factory/consumer.py` what
  `schedule fire` asks (`launch_decision`: release the claims of ended runs, sweep
  stuck and hour-silent runs, start only when the board has workable work), and starts
  the lap in a transient `factory-lap-*` unit with `RuntimeMaxSec` (at least the claim
  window, 8 h minimum) and `KillMode=mixed`. It never abandons a run itself.
- `factory-lap.py <project> --unit <unit> --max-seconds <n>`: the main process of that
  unit. Runs `consumer.py run` in the foreground for the whole lap, applies the same
  wall clock itself, forwards SIGTERM to the lap and keeps the lap ledger
  (`<project>/.factory/laps.jsonl`: start, run id, exit code, final status). It never
  opens Archon's database.
- `factory-pending-reaper.py`: abandon-only. A `running` row is an orphan only when the
  process Archon recorded as its owner (`metadata.execution_owner`: host, pid) is gone,
  judged by `/proc/<pid>` and the `--cwd <project>` on its command line; never by log
  silence. Archon's `abandon` stops a live owner rather than refusing, so that test is
  the guard. Scans every project under `/home/joel/Code` with a `.factory/consumer.json`.

Each script runs with the system `python3` and the standard library only.
