---
name: kusto-chart
description: Execute read-only Azure Data Explorer (Kusto/ADX) KQL queries and automatically display interactive charts with hover details. Use for Kusto queries, ADX logs, KQL time-series analysis, telemetry trends, or requests to plot query results.
---

# Kusto Chart

Use the plugin's `run_kusto_query` MCP tool whenever the user asks to execute KQL or inspect Azure Data Explorer data. Each invocation renders exactly one chart or table.

## Default workflow

1. Confirm or infer the cluster and database from the conversation. Defaults are `compliantsydney.eastus.kusto.windows.net` and `CompliantSydneyLogs`.
2. Keep the query read-only and add a bounded time filter for telemetry queries.
3. Call `run_kusto_query` with `chartKind: "auto"` unless the user explicitly requests a table or no visualization.
4. Put exactly one `run_kusto_query` call inside each outer `functions.exec` invocation. Never combine multiple Kusto chart calls in one script, loop, `Promise.all`, or parallel tool batch; the outer call can surface only one interactive App result.
5. When multiple visualizations are needed, issue multiple separate outer `functions.exec` calls, one after another. Each outer call must contain only one `run_kusto_query` call and therefore produces one independently mounted chart.
6. For trend charts, shape the KQL result as:
   - one datetime X column;
   - an optional string series/category column;
   - one or more numeric measure columns.
7. Let the plugin-rendered app display the result. Do not build a second visualization unless the user asks for a separate export.
8. Summarize only the important findings and disclose partial time bins or normalization assumptions.

## Useful tool overrides

- Set `xColumn` when the datetime column is ambiguous.
- Set `seriesColumn` for results shaped like `TimeBin, Series, Count`.
- Set `yColumns` when several numeric columns exist but only some should be charted.
- Use `chartKind: "table"` for categorical or record-oriented output.
- Use `maxRows` up to 5000 only when the visualization needs the additional points.

## Failure handling

- Authentication errors: ask the user to run `az login` for the required tenant.
- Access denied: report the cluster/database and required Viewer access.
- Tool unavailable after installation: ask the user to restart Codex and use a new task.
- Never fall back to UI automation for a query when the REST/MCP path is available.
