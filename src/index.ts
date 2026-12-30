import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolveConfig } from "./config.js";
import { Step5Client } from "./llm/step5-client.js";
import { registerMemoryTools } from "./tools/register-tools.js";

export * from "./types.js";
export * from "./ingest/git.js";
export * from "./ingest/sessions.js";
export * from "./store/memory-store.js";
export * from "./store/agents-sync.js";
export * from "./llm/schemas.js";
export * from "./llm/prompts.js";
export * from "./llm/step5-client.js";
export * from "./baseline/heuristic-guard.js";
export * from "./report/html-report.js";
export * from "./tools/register-tools.js";

const config = resolveConfig();

const server = new McpServer({
  name: "step-memory",
  version: "1.0.0",
});

registerMemoryTools(server, {
  config,
  step5: new Step5Client({ config }),
});

try {
  await server.connect(new StdioServerTransport());
} catch {
  console.error("[step-memory] Failed to start the MCP stdio server.");
  process.exitCode = 1;
}
