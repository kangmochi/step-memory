import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolveConfig } from "./config.js";

export * from "./types.js";
export * from "./ingest/git.js";
export * from "./ingest/sessions.js";
export * from "./store/memory-store.js";
export * from "./store/agents-sync.js";
export * from "./llm/schemas.js";
export * from "./llm/prompts.js";
export * from "./llm/step5-client.js";

const config = resolveConfig();

const server = new McpServer({
  name: "step-memory",
  version: "1.0.0",
});

server.registerTool(
  "memory_status",
  {
    title: "Memory status",
    description: "Return StepMemory runtime and model configuration status without exposing credentials.",
    inputSchema: {},
  },
  async () => {
    const status = {
      status: "ok",
      plugin: "step-memory",
      version: "1.0.0",
      model: config.model,
      baseUrl: config.baseUrl,
      apiKeyConfigured: Boolean(config.apiKey),
      nodeVersion: process.version,
    };

    return {
      content: [{ type: "text", text: JSON.stringify(status) }],
      structuredContent: status,
    };
  },
);

try {
  await server.connect(new StdioServerTransport());
} catch {
  console.error("[step-memory] Failed to start the MCP stdio server.");
  process.exitCode = 1;
}
