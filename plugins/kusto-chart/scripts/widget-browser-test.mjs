import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, "..");
const widgetPath = path.join(rootDir, "assets", "kusto-chart.html");

const chromeCandidates = [
  process.env.KUSTO_CHART_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);

let chrome = null;
for (const candidate of chromeCandidates) {
  try {
    await access(candidate);
    chrome = candidate;
    break;
  } catch {
    // Try the next browser path.
  }
}
assert(chrome, "Chrome or Chromium is required for the widget browser test.");

const timestamp = "2026-07-20T00:00:00.000Z";
const preview = {
  chart: {
    kind: "line",
    title: "Hover regression test",
    timezone: "UTC",
    series: [
      { name: "Low", points: [{ x: timestamp, y: 1 }] },
      { name: "High", points: [{ x: timestamp, y: 9 }] },
      { name: "Missing", points: [{ x: timestamp, y: null }] },
      { name: "Middle", points: [{ x: timestamp, y: 5 }] },
      { name: "Tie later", points: [{ x: timestamp, y: 5 }] },
    ],
  },
  meta: {
    cluster: "https://example.kusto.windows.net",
    database: "WidgetTest",
    totalRows: 5,
    executedAtUtc: timestamp,
  },
  query: "print Value = 1",
};

const previewScript = `<script>
  window.requestAnimationFrame = (callback) => { callback(performance.now()); return 1; };
  window.cancelAnimationFrame = () => {};
  window.__KUSTO_CHART_PREVIEW__ = ${JSON.stringify(preview)};
</script>`;
const probeScript = `<script>
  (() => {
    const output = document.createElement('pre');
    output.id = 'widget-test-output';
    document.body.appendChild(output);

    const hitArea = document.querySelector('.hit-area');
    if (!hitArea) {
      output.textContent = 'missing-hit-area';
      return;
    }

    const bounds = hitArea.getBoundingClientRect();
    hitArea.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true,
      clientX: bounds.left + bounds.width / 2,
      clientY: bounds.top + bounds.height / 2
    }));

    const names = Array.from(document.querySelectorAll('.tooltip-name'), (node) => node.textContent);
    const tooltip = document.getElementById('tooltip');
    const titleCount = document.querySelectorAll('#chart title').length;
    const labelledBy = document.getElementById('chart').getAttribute('aria-labelledby');
    const describedBy = document.getElementById('chart').getAttribute('aria-describedby');
    output.textContent = [
      'titleCount=' + titleCount,
      'hidden=' + tooltip.hidden,
      'labelledBy=' + labelledBy,
      'describedBy=' + describedBy,
      'rows=' + names.join(',')
    ].join(';');
  })();
</script>`;

const widgetHtml = await readFile(widgetPath, "utf8");
const testHtml = widgetHtml
  .replace("</head>", `${previewScript}\n</head>`)
  .replace("</body>", `${probeScript}\n</body>`);
const tempDir = await mkdtemp(path.join(os.tmpdir(), "kusto-chart-widget-"));
const testPath = path.join(tempDir, "index.html");

try {
  await writeFile(testPath, testHtml, "utf8");
  const { stdout } = await execFileAsync(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--allow-file-access-from-files",
      "--virtual-time-budget=2000",
      "--dump-dom",
      pathToFileURL(testPath).href,
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );

  const expected = "titleCount=0;hidden=false;labelledBy=title;describedBy=svgDescription;rows=High,Middle,Tie later,Low,Missing";
  const outputMatch = /<pre id="widget-test-output">([^<]*)<\/pre>/.exec(stdout);
  assert(outputMatch, "The widget test probe did not produce output.");
  assert.equal(outputMatch[1], expected);
  process.stdout.write("Kusto Chart widget browser test passed.\n");
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
