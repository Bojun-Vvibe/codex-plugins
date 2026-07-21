import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const VERSION = "0.1.1";
const WIDGET_URI = "ui://kusto-chart/interactive-chart.html";
const KUSTO_TOKEN_RESOURCE = "https://kusto.kusto.windows.net";
const DEFAULT_CLUSTER =
  process.env.KUSTO_DEFAULT_CLUSTER ??
  "https://compliantsydney.eastus.kusto.windows.net";
const DEFAULT_DATABASE =
  process.env.KUSTO_DEFAULT_DATABASE ?? "CompliantSydneyLogs";
const MAX_QUERY_LENGTH = 250_000;
const MAX_ROWS_LIMIT = 5_000;
const MAX_CHART_SERIES = 12;
const DEFAULT_MAX_ROWS = 1_500;
const DEFAULT_TIMEOUT_SECONDS = 180;
const execFileAsync = promisify(execFile);
const entryDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.basename(entryDir) === "dist"
  ? path.resolve(entryDir, "..")
  : entryDir;
const widgetHtml = await readFile(
  path.join(rootDir, "assets", "kusto-chart.html"),
  "utf8",
);

let tokenCache = null;

function normalizeCluster(value) {
  const raw = String(value ?? "").trim();
  if (!raw) throw new Error("A Kusto cluster is required.");

  let candidate = raw;
  if (!/^https:\/\//i.test(candidate)) {
    candidate = candidate.includes(".")
      ? `https://${candidate}`
      : `https://${candidate}.kusto.windows.net`;
  }

  const url = new URL(candidate);
  if (url.protocol !== "https:") {
    throw new Error("The Kusto cluster must use HTTPS.");
  }

  const allowedSuffixes = (
    process.env.KUSTO_ALLOWED_HOST_SUFFIXES ??
    ".kusto.windows.net,.kusto.fabric.microsoft.com"
  )
    .split(",")
    .map((suffix) => suffix.trim().toLowerCase())
    .filter(Boolean);

  const hostname = url.hostname.toLowerCase();
  if (!allowedSuffixes.some((suffix) => hostname.endsWith(suffix))) {
    throw new Error(
      `Cluster host ${hostname} is not in KUSTO_ALLOWED_HOST_SUFFIXES.`,
    );
  }

  return `https://${hostname}`;
}

function validateQuery(query) {
  const text = String(query ?? "").trim();
  if (!text) throw new Error("A KQL query is required.");
  if (text.length > MAX_QUERY_LENGTH) {
    throw new Error(`KQL query exceeds ${MAX_QUERY_LENGTH} characters.`);
  }

  const mutatingControlCommand =
    /(?:^|;)\s*\.(?:alter|create|drop|delete|ingest|move|rename|purge|clear|set-or-append|set-or-replace)\b/im;
  if (mutatingControlCommand.test(text)) {
    throw new Error("Mutating Kusto control commands are not allowed.");
  }

  return text;
}

async function findAzureCli() {
  const candidates = [
    process.env.AZURE_CLI_PATH,
    "/opt/homebrew/bin/az",
    "/usr/local/bin/az",
    "az",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate === "az") return candidate;
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Try the next known location.
    }
  }

  return "az";
}

async function getKustoToken() {
  if (tokenCache && tokenCache.refreshAfter > Date.now()) {
    return tokenCache.value;
  }

  const az = await findAzureCli();
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      az,
      [
        "account",
        "get-access-token",
        "--resource",
        KUSTO_TOKEN_RESOURCE,
        "--query",
        "accessToken",
        "-o",
        "tsv",
      ],
      { timeout: 45_000, maxBuffer: 4 * 1024 * 1024 },
    ));
  } catch (error) {
    throw new Error(
      `Unable to obtain an Azure Data Explorer token from Azure CLI: ${error.message}`,
    );
  }

  const token = stdout.trim();
  if (!token) {
    throw new Error(
      "Azure CLI returned an empty token. Run `az login` with the required tenant account.",
    );
  }

  tokenCache = {
    value: token,
    refreshAfter: Date.now() + 25 * 60 * 1000,
  };
  return token;
}

function extractErrorMessage(payload, fallback) {
  if (!payload || typeof payload !== "object") return fallback;
  return (
    payload?.error?.message ??
    payload?.error?.description ??
    payload?.message ??
    fallback
  );
}

async function executeKustoQuery({
  cluster,
  database,
  query,
  timeoutSeconds,
}) {
  const token = await getKustoToken();
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    timeoutSeconds * 1000,
  );

  try {
    const response = await fetch(`${cluster}/v1/rest/query`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-ms-client-request-id": `KustoChart.Query;${randomUUID()}`,
      },
      body: JSON.stringify({ db: database, csl: query }),
      signal: controller.signal,
    });

    const body = await response.text();
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      payload = null;
    }

    if (!response.ok) {
      throw new Error(
        extractErrorMessage(
          payload,
          `Kusto returned HTTP ${response.status}: ${body.slice(0, 500)}`,
        ),
      );
    }

    if (!payload || !Array.isArray(payload.Tables)) {
      throw new Error("Kusto returned an unexpected response shape.");
    }

    return payload;
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(`Kusto query timed out after ${timeoutSeconds} seconds.`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function selectPrimaryTable(payload) {
  const tables = payload.Tables.filter(
    (table) =>
      Array.isArray(table?.Columns) &&
      Array.isArray(table?.Rows) &&
      !table.Columns.some((column) =>
        ["Severity", "Ordinal", "ActivityId"].includes(column.ColumnName),
      ),
  );
  return tables[0] ?? payload.Tables[0] ?? null;
}

function isNumericType(type) {
  return /^(byte|decimal|double|int|int16|int32|int64|long|real|uint|uint16|uint32|uint64)$/i.test(
    type ?? "",
  );
}

function isDateType(type) {
  return /^(date|datetime)$/i.test(type ?? "");
}

function findColumnIndex(columns, requestedName) {
  if (!requestedName) return -1;
  const normalized = requestedName.toLowerCase();
  return columns.findIndex(
    (column) => column.name.toLowerCase() === normalized,
  );
}

function finiteNumber(value) {
  if (
    value === null ||
    value === undefined ||
    value === "" ||
    typeof value === "boolean"
  ) {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function parseArrayValue(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return null;

  const text = value.trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return null;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isDateValue(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime());
  if (typeof value !== "string" || !value.trim()) return false;
  return Number.isFinite(Date.parse(value));
}

function profileArrayColumn(rows, index) {
  let hasArray = false;
  let numericValues = 0;
  let dateValues = 0;
  let otherValues = 0;
  let inspectedValues = 0;

  for (const row of rows) {
    const values = parseArrayValue(row[index]);
    if (!values) continue;
    hasArray = true;
    for (const value of values) {
      if (value === null || value === undefined || value === "") continue;
      inspectedValues += 1;
      if (finiteNumber(value) !== null) numericValues += 1;
      else if (isDateValue(value)) dateValues += 1;
      else otherValues += 1;
      if (inspectedValues >= 128) break;
    }
    if (inspectedValues >= 128) break;
  }

  return {
    hasArray,
    isDate: hasArray && dateValues > 0 && numericValues === 0 && otherValues === 0,
    isNumeric:
      hasArray && numericValues > 0 && dateValues === 0 && otherValues === 0,
  };
}

function hasScalarNumericValue(rows, index) {
  return rows.some(
    (row) =>
      parseArrayValue(row[index]) === null && finiteNumber(row[index]) !== null,
  );
}

function hasScalarDateValue(rows, index) {
  return rows.some(
    (row) => parseArrayValue(row[index]) === null && isDateValue(row[index]),
  );
}

function preferredIndex(columns, candidateIndexes, preferredNames) {
  for (const name of preferredNames) {
    const index = candidateIndexes.find(
      (candidate) => columns[candidate].name.toLowerCase() === name,
    );
    if (index !== undefined) return index;
  }
  return candidateIndexes[0] ?? -1;
}

function autoSeriesIndex(columns, rows, excludedIndexes, arrayProfiles) {
  const candidates = columns
    .map((column, index) => {
      if (
        excludedIndexes.has(index) ||
        arrayProfiles[index].hasArray ||
        isNumericType(column.type) ||
        isDateType(column.type) ||
        hasScalarNumericValue(rows, index) ||
        hasScalarDateValue(rows, index)
      ) {
        return -1;
      }
      return index;
    })
    .filter((index) => index >= 0);

  return preferredIndex(columns, candidates, [
    "series",
    "shape",
    "category",
    "type",
    "name",
    "requestidcase",
    "group",
  ]);
}

function compareXValues(a, b, isTimeSeries) {
  if (isTimeSeries) return Date.parse(a) - Date.parse(b);
  const an = Number(a);
  const bn = Number(b);
  if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
  return String(a).localeCompare(String(b));
}

function buildChart(columns, rows, options = {}) {
  if (options.chartKind === "none") return { kind: "none" };

  const arrayProfiles = columns.map((_, index) =>
    profileArrayColumn(rows, index),
  );
  const requestedX = findColumnIndex(columns, options.xColumn);
  const requestedY = (options.yColumns ?? [])
    .map((name) => findColumnIndex(columns, name))
    .filter((index) => index >= 0);
  const autoArrayX = preferredIndex(
    columns,
    columns
      .map((_, index) => (arrayProfiles[index].isDate ? index : -1))
      .filter((index) => index >= 0),
    ["timebin", "timestamp", "precisetimestamp", "time", "datetime", "x"],
  );
  const arrayXIndex =
    requestedX >= 0
      ? arrayProfiles[requestedX].hasArray
        ? requestedX
        : -1
      : autoArrayX;
  const automaticArrayY = columns
    .map((_, index) =>
      index !== arrayXIndex && arrayProfiles[index].isNumeric ? index : -1,
    )
    .filter((index) => index >= 0);
  const arrayYIndexes = (
    options.yColumns?.length
      ? requestedY.filter(
          (index) =>
            index !== arrayXIndex && arrayProfiles[index].isNumeric,
        )
      : automaticArrayY
  ).slice(0, 8);

  if (options.chartKind !== "table" && arrayXIndex >= 0 && arrayYIndexes.length) {
    const excluded = new Set([arrayXIndex, ...arrayYIndexes]);
    const requestedSeries = findColumnIndex(columns, options.seriesColumn);
    const seriesIndex =
      requestedSeries >= 0 && !arrayProfiles[requestedSeries].hasArray
        ? requestedSeries
        : autoSeriesIndex(columns, rows, excluded, arrayProfiles);
    const isTimeSeries = arrayProfiles[arrayXIndex].isDate;
    const bySeries = new Map();

    rows.forEach((row, rowIndex) => {
      const xValues = parseArrayValue(row[arrayXIndex]);
      if (!xValues) return;

      for (const yIndex of arrayYIndexes) {
        const yValues = parseArrayValue(row[yIndex]);
        if (!yValues) continue;

        const baseName =
          seriesIndex >= 0
            ? String(row[seriesIndex] ?? "(empty)")
            : rows.length > 1
              ? `${columns[yIndex].name} ${rowIndex + 1}`
              : columns[yIndex].name;
        const name =
          seriesIndex >= 0 && arrayYIndexes.length > 1
            ? `${baseName} · ${columns[yIndex].name}`
            : baseName;
        if (!bySeries.has(name)) bySeries.set(name, []);
        const points = bySeries.get(name);

        const length = Math.min(xValues.length, yValues.length);
        for (let index = 0; index < length; index += 1) {
          const xValue = xValues[index];
          if (xValue === null || xValue === undefined || xValue === "") continue;
          points.push({ x: xValue, y: finiteNumber(yValues[index]) });
        }
      }
    });

    const series = [...bySeries.entries()]
      .map(([name, points]) => ({
        name,
        points: points.sort((a, b) =>
          compareXValues(a.x, b.x, isTimeSeries),
        ),
      }))
      .filter((entry) => entry.points.some((point) => point.y !== null));

    if (series.length === 0 || series.length > MAX_CHART_SERIES) {
      return { kind: "table" };
    }
    return {
      kind: "line",
      title: options.title || "Kusto query result",
      xColumn: columns[arrayXIndex].name,
      yColumn:
        arrayYIndexes.length === 1
          ? columns[arrayYIndexes[0]].name
          : "Value",
      seriesColumn: seriesIndex >= 0 ? columns[seriesIndex].name : null,
      isTimeSeries,
      timeZone: isTimeSeries ? "UTC" : null,
      series,
    };
  }

  const automaticX = preferredIndex(
    columns,
    columns
      .map((column, index) =>
        !arrayProfiles[index].hasArray &&
        (isDateType(column.type) || hasScalarDateValue(rows, index))
          ? index
          : -1,
      )
      .filter((index) => index >= 0),
    ["timebin", "timestamp", "precisetimestamp", "time", "datetime", "x"],
  );
  const xIndex =
    requestedX >= 0 && !arrayProfiles[requestedX].hasArray
      ? requestedX
      : automaticX;
  const numericIndexes = columns
    .map((column, index) =>
      !arrayProfiles[index].hasArray &&
      (isNumericType(column.type) || hasScalarNumericValue(rows, index))
        ? index
        : -1,
    )
    .filter((index) => index >= 0 && index !== xIndex);

  if (options.chartKind === "table" || xIndex < 0 || numericIndexes.length === 0) {
    return { kind: "table" };
  }

  const requestedYIndexes = requestedY.filter((index) =>
    numericIndexes.includes(index),
  );
  const yIndexes =
    options.yColumns?.length
      ? requestedYIndexes.slice(0, 8)
      : numericIndexes.slice(0, 8);
  if (yIndexes.length === 0) return { kind: "table" };

  const requestedSeries = findColumnIndex(columns, options.seriesColumn);
  const excluded = new Set([xIndex, ...yIndexes]);
  const seriesIndex =
    requestedSeries >= 0 &&
    !excluded.has(requestedSeries) &&
    !arrayProfiles[requestedSeries].hasArray
      ? requestedSeries
      : autoSeriesIndex(columns, rows, excluded, arrayProfiles);
  const isTimeSeries =
    isDateType(columns[xIndex].type) || hasScalarDateValue(rows, xIndex);
  const title = options.title || "Kusto query result";

  if (seriesIndex >= 0) {
    const yIndex = yIndexes[0];
    const bySeries = new Map();
    for (const row of rows) {
      const xValue = row[xIndex];
      const yValue = finiteNumber(row[yIndex]);
      if (xValue === null || xValue === undefined || yValue === null) continue;
      const name = String(row[seriesIndex] ?? "(empty)");
      if (!bySeries.has(name)) bySeries.set(name, []);
      bySeries.get(name).push({ x: xValue, y: yValue });
    }

    const series = [...bySeries.entries()].map(([name, points]) => ({
      name,
      points: points.sort((a, b) =>
        compareXValues(a.x, b.x, isTimeSeries),
      ),
    }));

    if (series.length === 0 || series.length > MAX_CHART_SERIES) {
      return { kind: "table" };
    }
    return {
      kind: "line",
      title,
      xColumn: columns[xIndex].name,
      yColumn: columns[yIndex].name,
      seriesColumn: columns[seriesIndex].name,
      isTimeSeries,
      timeZone: isTimeSeries ? "UTC" : null,
      series,
    };
  }

  const series = yIndexes.map((yIndex) => ({
    name: columns[yIndex].name,
    points: rows
      .map((row) => ({ x: row[xIndex], y: finiteNumber(row[yIndex]) }))
      .filter(
        (point) =>
          point.x !== null && point.x !== undefined && point.y !== null,
      )
      .sort((a, b) => compareXValues(a.x, b.x, isTimeSeries)),
  }));

  return {
    kind: "line",
    title,
    xColumn: columns[xIndex].name,
    yColumn: yIndexes.length === 1 ? columns[yIndexes[0]].name : "Value",
    seriesColumn: null,
    isTimeSeries,
    timeZone: isTimeSeries ? "UTC" : null,
    series,
  };
}

function createServer() {
  const server = new McpServer({ name: "kusto-chart", version: VERSION });

  registerAppResource(
    server,
    "Kusto interactive chart",
    WIDGET_URI,
    {
      mimeType: RESOURCE_MIME_TYPE,
      description: "Interactive chart and table renderer for Kusto query results.",
    },
    async () => ({
      contents: [
        {
          uri: WIDGET_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: widgetHtml,
          _meta: {
            ui: { prefersBorder: false },
            "openai/widgetShowCodexWidgetInline": true,
            "openai/widgetPrefersBorder": false,
          },
        },
      ],
    }),
  );

  registerAppTool(
    server,
    "run_kusto_query",
    {
      title: "Run Kusto query with interactive chart",
      description:
        "Execute exactly one read-only KQL query against Azure Data Explorer and render exactly one interactive chart or table. Call this tool in its own outer execution; never batch multiple Kusto chart calls inside one functions.exec invocation.",
      inputSchema: {
        query: z.string().min(1).describe("Read-only KQL query to execute."),
        cluster: z
          .string()
          .optional()
          .describe(`ADX cluster URL or short name. Default: ${DEFAULT_CLUSTER}`),
        database: z
          .string()
          .optional()
          .describe(`ADX database name. Default: ${DEFAULT_DATABASE}`),
        chartKind: z
          .enum(["auto", "line", "table", "none"])
          .optional()
          .describe("Visualization mode. Default: auto."),
        title: z.string().max(160).optional().describe("Optional chart title."),
        xColumn: z.string().optional().describe("Optional X-axis column name."),
        seriesColumn: z
          .string()
          .optional()
          .describe("Optional categorical series column name."),
        yColumns: z
          .array(z.string())
          .max(8)
          .optional()
          .describe("Optional numeric Y-axis column names."),
        maxRows: z
          .number()
          .int()
          .min(1)
          .max(MAX_ROWS_LIMIT)
          .optional()
          .describe(`Rows returned to the model and chart. Default: ${DEFAULT_MAX_ROWS}.`),
        timeoutSeconds: z
          .number()
          .int()
          .min(10)
          .max(300)
          .optional()
          .describe(`Server timeout. Default: ${DEFAULT_TIMEOUT_SECONDS} seconds.`),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
      _meta: {
        ui: { resourceUri: WIDGET_URI },
        "openai/outputTemplate": WIDGET_URI,
        "openai/toolInvocation/invoking": "Querying Azure Data Explorer…",
        "openai/toolInvocation/invoked": "Kusto query completed.",
      },
    },
    async (args) => {
      const cluster = normalizeCluster(args.cluster ?? DEFAULT_CLUSTER);
      const database = String(args.database ?? DEFAULT_DATABASE).trim();
      if (!database || database.length > 256) {
        throw new Error("A valid Kusto database name is required.");
      }
      const query = validateQuery(args.query);
      const maxRows = Math.min(args.maxRows ?? DEFAULT_MAX_ROWS, MAX_ROWS_LIMIT);
      const timeoutSeconds = args.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
      const started = Date.now();
      const payload = await executeKustoQuery({
        cluster,
        database,
        query,
        timeoutSeconds,
      });
      const table = selectPrimaryTable(payload);
      if (!table) throw new Error("Kusto query returned no tabular result.");

      const columns = table.Columns.map((column) => ({
        name: column.ColumnName,
        type: column.ColumnType,
      }));
      const totalRows = table.Rows.length;
      const rows = table.Rows.slice(0, maxRows);
      const truncated = totalRows > rows.length;
      const chart = buildChart(columns, rows, {
        chartKind: args.chartKind ?? "auto",
        title: args.title,
        xColumn: args.xColumn,
        seriesColumn: args.seriesColumn,
        yColumns: args.yColumns,
      });
      const elapsedMs = Date.now() - started;

      const structuredContent = {
        query,
        chart,
        table: {
          columns,
          rows,
        },
        meta: {
          cluster,
          database,
          executedAtUtc: new Date().toISOString(),
          elapsedMs,
          totalRows,
          truncated,
        },
      };

      const chartSummary =
        chart.kind === "line"
          ? ` Interactive chart: ${chart.series.length} series.`
          : chart.kind === "table"
            ? " Displayed as a table."
            : " Visualization disabled.";
      const truncationSummary = truncated
        ? ` Showing the first ${rows.length.toLocaleString()} rows.`
        : "";

      return {
        content: [
          {
            type: "text",
            text: `Kusto query completed in ${elapsedMs} ms with ${totalRows.toLocaleString()} result rows.${chartSummary}${truncationSummary}`,
          },
        ],
        structuredContent,
        _meta: {
          "openai/widgetSessionId": randomUUID(),
        },
      };
    },
  );

  return server;
}

const server = createServer();
const transport = new StdioServerTransport();
await server.connect(transport);
