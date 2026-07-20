#!/usr/bin/env bash
set -euo pipefail

ROOT="${CLAUDE_PLUGIN_ROOT:-${PLUGIN_ROOT:-}}"
if [[ -z "$ROOT" ]]; then
  ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fi

NODE_CANDIDATES=(
  "${KUSTO_CHART_NODE:-}"
  "$(command -v node 2>/dev/null || true)"
  "$HOME/.nvm/versions/node/v22.21.1/bin/node"
  "$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node"
  "/opt/homebrew/bin/node"
  "/usr/local/bin/node"
)

NODE_BIN=""
for candidate in "${NODE_CANDIDATES[@]}"; do
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    NODE_BIN="$candidate"
    break
  fi
done

if [[ -z "$NODE_BIN" ]]; then
  echo "Kusto Chart requires Node.js 20 or newer." >&2
  exit 127
fi

SERVER_ENTRY="$ROOT/dist/server.mjs"

if [[ ! -f "$SERVER_ENTRY" && ! -f "$ROOT/node_modules/@modelcontextprotocol/sdk/package.json" ]]; then
  NPM_CANDIDATES=(
    "${KUSTO_CHART_NPM:-}"
    "$(dirname "$NODE_BIN")/npm"
    "$(command -v npm 2>/dev/null || true)"
    "$HOME/.nvm/versions/node/v22.21.1/bin/npm"
    "$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/npm"
    "/opt/homebrew/bin/npm"
    "/usr/local/bin/npm"
  )

  NPM_BIN=""
  for candidate in "${NPM_CANDIDATES[@]}"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      NPM_BIN="$candidate"
      break
    fi
  done

  if [[ -z "$NPM_BIN" ]]; then
    echo "Kusto Chart needs npm for its first-run dependency install." >&2
    exit 127
  fi

  echo "Kusto Chart is installing locked dependencies for first use..." >&2
  (
    cd "$ROOT"
    PATH="$(dirname "$NODE_BIN"):$PATH" \
      "$NPM_BIN" ci --omit=dev --ignore-scripts --no-audit --no-fund
  )
fi

if [[ ! -f "$SERVER_ENTRY" ]]; then
  SERVER_ENTRY="$ROOT/server.mjs"
fi

exec "$NODE_BIN" "$SERVER_ENTRY"
