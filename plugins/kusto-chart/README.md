# Kusto Chart

Personal Codex plugin for read-only Azure Data Explorer queries with automatic interactive charts.

## Install from the Git marketplace

```bash
codex plugin marketplace add Bojun-Vvibe/codex-plugins --ref main
codex plugin add kusto-chart@bojun-vvibe
```

Restart Codex and start a new task after installation.

## What it does

- Uses the current Azure CLI login to obtain an ADX token.
- Executes KQL through the Kusto REST query endpoint.
- Detects time-series result shapes automatically.
- Renders synchronized hover details, a vertical crosshair, and clickable series controls.
- Shows the executed KQL in a collapsed, expandable section below the result.
- Falls back to an inspectable table when results are not chartable.
- Renders one chart per top-level Codex tool execution and assigns each result a unique widget session, so sequential charts remain independently mounted.

## Requirements

- Node.js 20 or newer.
- Azure CLI signed in with access to the target ADX database.
- The plugin defaults to `compliantsydney.eastus / CompliantSydneyLogs`; both are overridable per tool call.

The server exposes only the query endpoint and rejects mutating Kusto control commands.
