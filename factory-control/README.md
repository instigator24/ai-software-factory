# Factory Control

Local operations dashboard for an AI Software Factory installation. It reads Archon's SQLite run database, factory project pins under `FACTORY_CODE_ROOT`, GitHub issue/PR state, and model configuration.

## Run

```bash
cd factory-control
bun run server.ts
# http://localhost:8787/
```

No dependencies beyond Bun.

## Environment

Defaults match the original installation; override for another host:

- `PORT` — default `8787`
- `HOST` — default `0.0.0.0`
- `FACTORY_CODE_ROOT` — default `/home/joel/Code`
- `ARCHON_DB` — default `/home/joel/.archon/archon.db`
- `ARCHON_CONFIG` — default `/home/joel/.archon/config.yaml`
- `GH_BIN` — default `/home/joel/.local/bin/gh`
- `FACTORY_CLIENTS_FILE` — default `/home/joel/.config/factory-ui/clients.json`

## Views

- **Projects** — client tabs, search/state filters, per-repository cards, live run state, current/next stage, runner/model tiers, issue/PR counts, last run/activity, working-issue banner, execution flow chart, live output tail, and PR/CI status.
- **Laps** — last 150 runs with workflow, client, repository, issue, status, duration, token usage, and start time.

## Client names

Map GitHub org slugs to display names in `FACTORY_CLIENTS_FILE`:

```json
{
  "instigator24": { "name": "Hegeman LLC" }
}
```

Projects can also override `clientId`, `clientName`, and `project` in `.factory/project.json`.
