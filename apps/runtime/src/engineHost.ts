import { fileURLToPath } from "node:url";
import { configuredNativeAcpEngines, listenRetainedExecutionHost, retainedForegroundMcpBearer, retainedTaskMcpBearer } from "@lark-agent/conversation-runtime";

const socketPath = process.env.LARK_AGENT_ENGINE_HOST_SOCKET;
const workspace = process.env.LARK_AGENT_WORKSPACE_ROOT;
const token = process.env.LARK_AGENT_ENGINE_HOST_TOKEN;
delete process.env.LARK_AGENT_ENGINE_HOST_TOKEN;
if (!socketPath || !workspace || !token) throw new Error("Set the private engine socket, control token, and workspace");
const engines = configuredNativeAcpEngines(process.env, id => console.warn("Engine host launcher unavailable:", id));
const tasksEnabled = process.env.LARK_AGENT_TASK_ORCHESTRATION === "1";
function foregroundRuntimeUrl(value: string | undefined): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      && !url.username && !url.password) return url.href;
  } catch { /* Report only the configuration requirement, not the supplied URL. */ }
  throw new Error("Retained foreground tools require a loopback runtime URL");
}

const runtimeUrl = foregroundRuntimeUrl(process.env.LARK_AGENT_RUNTIME_URL);
const taskMcpServer = runtimeUrl ? {
  name: "lark_tools", command: process.execPath,
  args: [fileURLToPath(new URL("../../../node_modules/tsx/dist/cli.mjs", import.meta.url)),
    fileURLToPath(new URL("../../../packages/mcp-stickers/src/agentTools.ts", import.meta.url))],
  env: [{ name: "LARK_AGENT_RUNTIME_URL", value: runtimeUrl },
    { name: "LARK_AGENT_MCP_TOKEN", value: retainedTaskMcpBearer(token) }]
} : undefined;
if (!engines.length) throw new Error("No engine host launchers are configured");

let taskWorkspaces: unknown = [];
if (tasksEnabled) {
  try { taskWorkspaces = JSON.parse(process.env.LARK_AGENT_TASK_ALLOWED_WORKSPACES ?? "[]"); }
  catch { throw new Error("LARK_AGENT_TASK_ALLOWED_WORKSPACES must be a JSON array of absolute workspace paths"); }
}
if (!Array.isArray(taskWorkspaces) || taskWorkspaces.some(cwd => typeof cwd !== "string")) {
  throw new Error("LARK_AGENT_TASK_ALLOWED_WORKSPACES must be a JSON array of absolute workspace paths");
}

const foregroundMcpServer = runtimeUrl ? {
  name: "lark_tools", command: process.execPath,
  args: [fileURLToPath(new URL("../../../node_modules/tsx/dist/cli.mjs", import.meta.url)),
    fileURLToPath(new URL("../../../packages/mcp-stickers/src/agentTools.ts", import.meta.url))],
  env: [{ name: "LARK_AGENT_RUNTIME_URL", value: runtimeUrl },
    { name: "LARK_AGENT_MCP_TOKEN", value: retainedForegroundMcpBearer(token) }]
} : undefined;
const foregroundMediaMcpServer = foregroundMcpServer && { ...foregroundMcpServer, name: "lark_stickers",
  args: [foregroundMcpServer.args[0]!, fileURLToPath(new URL("../../../packages/mcp-stickers/src/index.ts", import.meta.url)), "--retained-foreground"] };
const host = await listenRetainedExecutionHost({ socketPath, token, workspace, engines, taskWorkspaces,
  taskWorkspaceEngineIds: tasksEnabled ? engines.map(engine => engine.descriptor.id) : [], foregroundMcpServer, foregroundMediaMcpServer, taskMcpServer });
let closing = false;
function close() {
  if (closing) return;
  // Check and initiate shutdown in one event-loop turn. stop() seals admission
  // synchronously, so a late start cannot slip past the idle check.
  if (host.unacknowledgedTurns > 0) {
    console.warn("Engine host shutdown deferred. Wait for active turns and pending receipts, then signal again.");
    return;
  }
  closing = true;
  void host.close().catch(() => { process.exitCode = 1; });
}
process.on("SIGTERM", close);
process.on("SIGINT", close);
