import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, "..");
const bunPackage = process.platform === "darwin" && process.arch === "arm64"
  ? "@oven/bun-darwin-aarch64"
  : null;

if (!bunPackage) {
  throw new Error(
    "build:server currently requires macOS arm64; the committed bundle runs anywhere Node.js 20 does.",
  );
}

const bun = path.join(rootDir, "node_modules", bunPackage, "bin", "bun");
const outputDir = path.join(rootDir, "dist");
await mkdir(outputDir, { recursive: true });
await execFileAsync(
  bun,
  [
    "build",
    path.join(rootDir, "server.mjs"),
    "--target=node",
    `--outfile=${path.join(outputDir, "server.mjs")}`,
  ],
  { cwd: rootDir },
);
process.stdout.write("Built dist/server.mjs.\n");
