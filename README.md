# Bojun Vvibe Codex Plugins

Git-backed marketplace for Codex plugins maintained by Bojun Chai.

## Install the marketplace

```bash
codex plugin marketplace add Bojun-Vvibe/codex-plugins --ref main
codex plugin add kusto-chart@bojun-vvibe
```

Restart Codex and start a new task after installation so the plugin's skill and MCP server are loaded.

## Available plugins

### Kusto Chart

Runs read-only Azure Data Explorer queries and displays interactive charts with hover details. It requires Node.js 20 or newer, Azure CLI, and an `az login` session that can access the requested ADX cluster and database.

The runtime server is committed as a self-contained bundle, so marketplace installs do not need to download npm dependencies on first use.
