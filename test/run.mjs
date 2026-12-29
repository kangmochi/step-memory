import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const testFiles = [join(root, "test", "mcp-smoke.test.ts")];
const unitDir = join(root, "test", "unit");

if (existsSync(unitDir)) {
  for (const entry of readdirSync(unitDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      testFiles.push(join(unitDir, entry.name));
    }
  }
}

const result = spawnSync(
  process.execPath,
  ["--import", "tsx", "--test", ...testFiles.sort()],
  { cwd: root, stdio: "inherit" },
);

if (result.error) {
  console.error(result.error.message);
}

process.exitCode = result.status ?? 1;
