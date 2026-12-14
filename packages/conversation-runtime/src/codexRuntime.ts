import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./context.js";
import type { ExecutionEngineMcpServer } from "./executionEngines.js";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const stickerMcpArgs = [path.join(sourceRoot, "node_modules", "tsx", "dist", "cli.mjs"),
  path.join(sourceRoot, "packages", "mcp-stickers", "src", "index.ts")];

export function larkExternalStickerMcpServer(): ExecutionEngineMcpServer | undefined {
  if (!config.larkAgentRuntimeUrl || !config.larkAgentMcpToken) return;
  return {
    name: "lark_stickers", command: process.execPath, args: [...stickerMcpArgs, "--retained-foreground"],
    env: [{ name: "LARK_AGENT_RUNTIME_URL", value: config.larkAgentRuntimeUrl },
      { name: "LARK_AGENT_MCP_TOKEN", value: config.larkAgentMcpToken }]
  };
}

export function larkAgentToolsMcpServer(): ExecutionEngineMcpServer | undefined {
  if (!config.larkAgentRuntimeUrl || !config.larkAgentMcpToken) return;
  return {
    name: "lark_tools", command: process.execPath,
    args: [path.join(sourceRoot, "node_modules", "tsx", "dist", "cli.mjs"), path.join(sourceRoot, "packages", "mcp-stickers", "src", "agentTools.ts")],
    env: [{ name: "LARK_AGENT_RUNTIME_URL", value: config.larkAgentRuntimeUrl },
      { name: "LARK_AGENT_MCP_TOKEN", value: config.larkAgentMcpToken }]
  };
}
