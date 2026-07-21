import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, "..");
const serverEntry = process.env.KUSTO_CHART_SERVER_ENTRY
  ? path.resolve(process.env.KUSTO_CHART_SERVER_ENTRY)
  : path.join(rootDir, "server.mjs");
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverEntry],
});
const client = new Client({ name: "kusto-chart-smoke-test", version: "0.1.1" });

try {
  await client.connect(transport);

  const tools = await client.listTools();
  const queryTool = tools.tools.find((tool) => tool.name === "run_kusto_query");
  assert(queryTool);
  assert.match(queryTool.description, /exactly one read-only KQL query/i);
  assert.match(queryTool.description, /one functions\.exec invocation/i);

  const skillText = await readFile(
    path.join(rootDir, "skills", "kusto-chart", "SKILL.md"),
    "utf8",
  );
  assert.match(
    skillText,
    /exactly one `run_kusto_query` call inside each outer `functions\.exec` invocation/,
  );
  assert.match(skillText, /Never combine multiple Kusto chart calls[^\n]+`Promise\.all`/);

  const resource = await client.readResource({
    uri: "ui://kusto-chart/interactive-chart.html",
  });
  assert.equal(resource.contents[0].mimeType, "text/html;profile=mcp-app");
  assert.match(resource.contents[0].text, /<svg id="chart"/);
  assert.match(
    resource.contents[0].text,
    /<svg id="chart"[^>]+aria-labelledby="title"[^>]+aria-describedby="svgDescription"/,
  );
  assert.doesNotMatch(resource.contents[0].text, /<title id="svgTitle"/);
  assert.match(resource.contents[0].text, /<details id="queryDetails"/);
  assert.match(resource.contents[0].text, /<summary>Query<\/summary>/);
  assert.match(resource.contents[0].text, /marker-contrast-halo/);
  assert.match(resource.contents[0].text, /const tooltipEntries = visible/);
  assert.match(resource.contents[0].text, /left\.y - right\.y/);
  assert.match(resource.contents[0].text, /KustoChartMcpApp/);
  assert.doesNotMatch(resource.contents[0].text, /openai:set_globals/);
  assert.doesNotMatch(resource.contents[0].text, /window\.openai\.toolOutput/);
  assert.equal(resource.contents[0]._meta?.["openai/widgetHeightHint"], undefined);
  assert.equal(resource.contents[0]._meta?.["openai/widgetMinFrameHeight"], undefined);

  const scalarResult = await client.callTool({
    name: "run_kusto_query",
    arguments: {
      query: [
        "datatable(TimeBin:datetime, Series:string, Count:long)[",
        "datetime(2026-07-20T00:00:00Z), 'A', 1,",
        "datetime(2026-07-20T01:00:00Z), 'A', 2,",
        "datetime(2026-07-20T00:00:00Z), 'B', 3,",
        "datetime(2026-07-20T01:00:00Z), 'B', 4",
        "]",
      ].join("\n"),
      chartKind: "auto",
      title: "Smoke test",
    },
  });

  assert.notEqual(scalarResult.isError, true);
  assert.deepEqual(Object.keys(scalarResult.structuredContent).sort(), [
    "chart",
    "meta",
    "query",
    "table",
  ]);
  assert.match(scalarResult.structuredContent.query, /^datatable\(/);
  assert.equal(scalarResult.structuredContent.chart.kind, "line");
  assert.equal(scalarResult.structuredContent.chart.series.length, 2);
  assert.deepEqual(
    Object.keys(scalarResult.structuredContent.chart.series[0].points[0]).sort(),
    ["x", "y"],
  );
  assert(
    Number.isFinite(
      Date.parse(scalarResult.structuredContent.chart.series[0].points[0].x),
    ),
  );
  assert.equal(scalarResult.structuredContent.chart.series[0].points[0].y, 1);
  assert.equal(scalarResult.structuredContent.table.rows.length, 4);
  assert.equal(scalarResult.structuredContent.table.columns.length, 3);
  assert.equal(scalarResult.structuredContent.meta.totalRows, 4);
  assert.equal(scalarResult.structuredContent.meta.truncated, false);
  assert.equal(typeof scalarResult.structuredContent.meta.cluster, "string");
  assert.equal(typeof scalarResult.structuredContent.meta.database, "string");
  assert.equal(typeof scalarResult.structuredContent.meta.elapsedMs, "number");
  assert(Number.isFinite(Date.parse(scalarResult.structuredContent.meta.executedAtUtc)));
  const scalarWidgetSessionId = scalarResult._meta?.["openai/widgetSessionId"];
  assert.match(
    scalarWidgetSessionId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );

  const makeSeriesResult = await client.callTool({
    name: "run_kusto_query",
    arguments: {
      query: [
        "datatable(TimeBin:datetime, Series:string, Count:long)[",
        "datetime(2026-07-20T00:00:00Z), 'A', 1,",
        "datetime(2026-07-20T01:00:00Z), 'A', 2,",
        "datetime(2026-07-20T00:00:00Z), 'B', 3,",
        "datetime(2026-07-20T01:00:00Z), 'B', 4",
        "]",
        "| make-series Count=sum(Count) default=0 on TimeBin",
        "    from datetime(2026-07-20T00:00:00Z)",
        "    to datetime(2026-07-20T02:00:00Z)",
        "    step 1h by Series",
      ].join("\n"),
      chartKind: "auto",
      title: "Make-series smoke test",
      xColumn: "TimeBin",
      seriesColumn: "Series",
      yColumns: ["Count"],
    },
  });

  assert.notEqual(makeSeriesResult.isError, true);
  assert.deepEqual(Object.keys(makeSeriesResult.structuredContent).sort(), [
    "chart",
    "meta",
    "query",
    "table",
  ]);
  assert.match(makeSeriesResult.structuredContent.query, /make-series/);
  assert.equal(makeSeriesResult.structuredContent.chart.kind, "line");
  assert.equal(makeSeriesResult.structuredContent.chart.xColumn, "TimeBin");
  assert.equal(makeSeriesResult.structuredContent.chart.yColumn, "Count");
  assert.equal(makeSeriesResult.structuredContent.chart.seriesColumn, "Series");
  assert.equal(makeSeriesResult.structuredContent.chart.series.length, 2);
  for (const series of makeSeriesResult.structuredContent.chart.series) {
    assert(series.points.length >= 2);
    for (const point of series.points) {
      assert.deepEqual(Object.keys(point).sort(), ["x", "y"]);
      assert(Number.isFinite(Date.parse(point.x)));
      assert.equal(typeof point.y, "number");
    }
  }
  assert.equal(makeSeriesResult.structuredContent.table.rows.length, 2);
  assert.equal(makeSeriesResult.structuredContent.meta.totalRows, 2);
  const makeSeriesWidgetSessionId =
    makeSeriesResult._meta?.["openai/widgetSessionId"];
  assert.match(
    makeSeriesWidgetSessionId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
  assert.notEqual(makeSeriesWidgetSessionId, scalarWidgetSessionId);

  const completedCalls = [scalarResult, makeSeriesResult];
  const seenWidgetKeys = new Map();
  const supersededCallIndexes = new Set();
  completedCalls.forEach((result, index) => {
    const widgetSessionId = result._meta?.["openai/widgetSessionId"];
    const key = widgetSessionId ??
      "kusto-chart\u0000ui://kusto-chart/interactive-chart.html";
    const previousIndex = seenWidgetKeys.get(key);
    if (previousIndex !== undefined) supersededCallIndexes.add(previousIndex);
    seenWidgetKeys.set(key, index);
  });
  assert.deepEqual([...supersededCallIndexes], []);
  process.stdout.write("Kusto Chart smoke test passed.\n");
} finally {
  await client.close();
}
