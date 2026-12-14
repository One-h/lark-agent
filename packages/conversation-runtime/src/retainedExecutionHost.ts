import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { createServer, type ServerResponse, type IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import path from "node:path";
import { z } from "zod";
import { isNativeAcpOperation } from "./approvalCommands.js";
import type { ExecutionEngine } from "./executionEngines.js";
import { engineImageBytes, larkExecutionPolicy } from "./executionEngines.js";
import { larkExecutionGuidance, retainedForegroundMcpPrompt, retainedTaskMcpPrompt } from "./retainedForegroundMcp.js";
import { RetainedExecutionTurns } from "./retainedExecutionTurns.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const generation = z.uuid();
const imageBudget = 4 * Math.ceil(engineImageBytes / 3) + 32;
const foregroundImages = z.array(z.strictObject({ mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"]),
  data: z.string().min(4).max(imageBudget).regex(/^[a-zA-Z0-9+/]+={0,2}$/) })).min(1).max(8)
  .refine(images => images.reduce((size, image) => size + Buffer.byteLength(image.data, "base64"), 0) <= engineImageBytes);
const promptText = z.string().min(1).max(256_000);
const calls = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("status") }),
  z.strictObject({ method: z.literal("watchApprovals"), lane: z.enum(["task", "foreground"]) }),
  z.strictObject({
    method: z.literal("start"), generation, id, engineId: id, text: promptText,
    reasoningEffort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).nullable().optional(),
    preparedPrompt: z.boolean().optional(),
    sessionId: z.string().min(1).max(256).nullable(), model: z.string().min(1).max(256).nullable(),
    trusted: z.boolean(), deadline: z.iso.datetime().optional(), cwd: z.string().min(1).max(4096).optional(),
    lane: z.enum(["foreground", "foreground-plain", "task"]).optional(), taskId: z.uuid().optional(),
    workerTools: z.boolean().optional(),
    resumeProof: z.string().regex(/^[a-f0-9]{64}$/).optional(), images: foregroundImages.optional()
  }),
  z.strictObject({ method: z.literal("attach"), generation, id, afterSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }),
  z.strictObject({ method: z.literal("steer"), generation, id, inputId: id, text: promptText, images: foregroundImages.optional() }),
  z.strictObject({ method: z.literal("answerApproval"), generation, id, requestId: z.uuid(), allow: z.boolean() }),
  z.strictObject({ method: z.literal("acknowledge"), generation, id }),
  z.strictObject({ method: z.literal("cancel"), generation, id })
]);

const digest = (value: string) => createHash("sha256").update(value).digest();

function workspaceIdentity(cwd: string) {
  if (!path.isAbsolute(cwd) || cwd.includes("\0")) throw new Error("Invalid task workspace");
  const resolved = realpathSync(cwd);
  const stat = statSync(resolved);
  if (!stat.isDirectory()) throw new Error("Invalid task workspace");
  return { resolved, dev: stat.dev, ino: stat.ino };
}

async function parseRequest(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 1_600_000 + (req.headers["x-lark-input-images"] === "1" ? imageBudget : 0)) return null;
    chunks.push(bytes);
  }
  try { return calls.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
  catch { return null; }
}

async function removeStaleSocketIfUnowned(socketPath: string): Promise<void> {
  let stat;
  try { stat = lstatSync(socketPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  if (!stat.isSocket()) return;
  const stale = await new Promise<boolean>(resolve => {
    const probe = createConnection(socketPath);
    const finish = (result: boolean) => { probe.destroy(); resolve(result); };
    probe.setTimeout(500, () => finish(false));
    probe.once("connect", () => finish(false));
    probe.once("error", error => {
      const code = (error as NodeJS.ErrnoException).code;
      finish(code === "ECONNREFUSED" || code === "ENOENT");
    });
  });
  if (stale) {
    try { unlinkSync(socketPath); }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error; }
  }
}

// This control channel is for the Lark runtime, never an agent tool. Engine
// executables, workspace and MCP configuration are owned by the host operator.
export async function listenRetainedExecutionHost(options: {
  socketPath: string; token: string; workspace: string; engines: readonly ExecutionEngine[];
  mcpServers?: Parameters<ExecutionEngine["open"]>[0]["mcpServers"];
  foregroundMcpServer?: NonNullable<Parameters<ExecutionEngine["open"]>[0]["mcpServers"]>[number];
  foregroundMediaMcpServer?: NonNullable<Parameters<ExecutionEngine["open"]>[0]["mcpServers"]>[number];
  taskMcpServer?: NonNullable<Parameters<ExecutionEngine["open"]>[0]["mcpServers"]>[number];
  taskWorkspaces?: readonly string[];
  taskWorkspaceEngineIds?: readonly string[];
}) {
  const { socketPath } = options;
  if (!path.isAbsolute(socketPath) || options.token.length < 32 || !path.isAbsolute(options.workspace)) {
    throw new Error("Execution host requires an absolute socket and workspace and a private control token");
  }
  const directory = lstatSync(path.dirname(socketPath));
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) {
    throw new Error("Execution host socket requires a private user-owned directory");
  }
  const hostGeneration = randomUUID();
  const tokenHash = digest(`Bearer ${options.token}`);
  const engines = new Map(options.engines.map(engine => [engine.descriptor.id, engine]));
  const taskEngineIds = new Set(options.taskWorkspaceEngineIds);
  const fixedWorkspace = workspaceIdentity(options.workspace);
  const taskWorkspaces = new Map((options.taskWorkspaces ?? []).filter(cwd => cwd !== options.workspace)
    .map(cwd => [cwd, workspaceIdentity(cwd)]));
  const pinnedWorkspace = (cwd: string, expected?: ReturnType<typeof workspaceIdentity>) => {
    if (!expected) return;
    try {
      const current = workspaceIdentity(cwd);
      if (current.resolved === expected.resolved && current.dev === expected.dev && current.ino === expected.ino) return current.resolved;
    } catch { /* Directory is no longer available. */ }
  };
  const capabilities = (cwd: string | undefined, extra: boolean) => [...engines.values()]
    .filter(engine => !extra || taskEngineIds.has(engine.descriptor.id))
    .map(engine => ({ id: engine.descriptor.id, models: engine.descriptor.models, ...(engine.supportsImageInput && { imageInput: true }),
      trusted: !!cwd && engine.supportsPolicy(larkExecutionPolicy(cwd, true)),
      restricted: !!cwd && engine.supportsPolicy(larkExecutionPolicy(cwd, false)) }));
  type TaskScope = { taskId: string; engineId: string; trusted: boolean; model: string | null; workspace: ReturnType<typeof workspaceIdentity> };
  const taskScopes = new Map<string, TaskScope>();
  const proof = (scope: TaskScope, sessionId: string) => createHmac("sha256", options.token)
    .update(JSON.stringify(["lark-task-session-v1", scope.taskId, scope.engineId, scope.trusted, scope.model,
      scope.workspace.resolved, scope.workspace.dev, scope.workspace.ino, sessionId])).digest("hex");
  const foregroundTurns = new Set<string>();
  const supportsForegroundMcp = (engineId: string) => Boolean(options.foregroundMcpServer && engines.get(engineId)?.supportsLarkMcp);
  // The same private, authenticated peer that can attach owns authorization.
  // Only the host may accept a decision, against its still-live request ID.
  const subscribers = new Map<ServerResponse, "task" | "foreground">();
  const write = (res: ServerResponse, line: string) => {
    if (res.destroyed || res.writableEnded) return;
    // A slow or lost subscriber reconnects and reconciles outstanding requests.
    if (res.writableNeedDrain) { res.destroy(); return; }
    res.write(line + "\n");
  };
  const turns = new RetainedExecutionTurns(undefined, (id, engineId, approval) => {
    const lane = taskScopes.has(id) ? "task" : "foreground";
    const ref = { generation: hostGeneration, id, engineId };
    // Large operations stay on the existing untruncated attach channel.
    const inline = approval.operation.text.length <= 16_384;
    const line = JSON.stringify(inline ? { ...ref, approval } : ref);
    for (const [res, target] of subscribers) if (target === lane) write(res, line);
  });
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
    const send = (status: number, result: unknown) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(result));
    };
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), tokenHash)) {
      send(401, { error: "unauthorized" });
      return;
    }
    if (req.method !== "POST" || req.url !== "/turns") {
      send(404, { error: "not found" });
      return;
    }
    try {
      const call = await parseRequest(req);
      if (!call) return send(400, { error: "invalid request" });
      if (call.method === "watchApprovals") {
        res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
        res.flushHeaders();
        subscribers.set(res, call.lane);
        res.once("close", () => subscribers.delete(res));
        // Hints on reconnect only. Do not replay command contents or decisions.
        for (const { id, engineId } of turns.pendingApprovalTurns()) {
          if ((taskScopes.has(id) ? "task" : "foreground") === call.lane)
            write(res, JSON.stringify({ generation: hostGeneration, id, engineId }));
        }
        return;
      }
      if (call.method === "status") {
        const fixedAvailable = pinnedWorkspace(options.workspace, fixedWorkspace);
        const fixed = capabilities(fixedAvailable && options.workspace, false);
        return send(200, { generation: hostGeneration, workspace: options.workspace, plainForegroundGuidance: true, unacknowledgedTurns: turns.unacknowledgedCount,
          engines: fixed.map(engine => fixedAvailable && supportsForegroundMcp(engine.id)
            ? { ...engine, foregroundLarkTools: true, foregroundMediaTools: Boolean(options.foregroundMediaMcpServer) } : engine),
          taskWorkspaces: [{ cwd: options.workspace, engines: fixed }, ...[...taskWorkspaces].flatMap(([cwd, identity]) => {
            const resolved = pinnedWorkspace(cwd, identity);
            return resolved ? [{ cwd, engines: capabilities(resolved, true) }] : [];
          })] });
      }
      if (call.generation !== hostGeneration) return send(409, { error: "execution host generation changed" });
      if (call.method === "attach") {
        const snapshot = turns.attach(call.id, call.afterSequence);
        // A pending ACP operation can exceed the ordinary snapshot budget even
        // before the second round of JSON escaping on this private socket.
        if (snapshot?.approvals.some(({ operation }) => isNativeAcpOperation(operation.text, operation.engineId)))
          res.setHeader("x-lark-acp-approval", "1");
        const foregroundLarkToolsActive = snapshot?.status.state === "active" && foregroundTurns.has(call.id);
        const taskScope = taskScopes.get(call.id);
        const sessionId = snapshot && "sessionId" in snapshot.status ? snapshot.status.sessionId : undefined;
        const sessionProof = taskScope && sessionId && proof(taskScope, sessionId);
        return send(200, snapshot && (foregroundLarkToolsActive || sessionProof)
          ? { ...snapshot, ...(foregroundLarkToolsActive && { foregroundLarkToolsActive }),
            ...(sessionProof && { sessionProof }) }
          : snapshot);
      }
      if (call.method === "steer") return send(200, turns.steer(call.id, call.inputId, call.text, call.images));
      if (call.method === "answerApproval") return send(200, { accepted: turns.answerApproval(call.id, call.requestId, call.allow) });
      if (call.method === "acknowledge") {
        const acknowledged = await turns.acknowledge(call.id);
        if (acknowledged) foregroundTurns.delete(call.id);
        return send(200, { acknowledged });
      }
      if (call.method === "cancel") {
        foregroundTurns.delete(call.id);
        return send(200, { cancelled: turns.cancel(call.id) });
      }
      const engine = engines.get(call.engineId);
      const foreground = call.lane === "foreground";
      const task = call.lane === "task";
      if (call.images && (task || !engine?.supportsImageInput)) return send(422, { error: "image input not supported" });
      if (task !== Boolean(call.taskId) || !task && call.resumeProof || task && !call.sessionId && call.resumeProof)
        return send(422, { error: "invalid task session scope" });
      const foregroundServer = foreground ? options.foregroundMcpServer : undefined;
      const taskServer = task && call.workerTools && options.taskMcpServer ? options.taskMcpServer : undefined;
      if (foreground && (call.cwd !== undefined || !foregroundServer || !supportsForegroundMcp(call.engineId))) {
        return send(422, { error: "foreground tools are unavailable for this execution request" });
      }
      const requestedWorkspace = call.cwd ?? options.workspace;
      const extra = requestedWorkspace !== options.workspace;
      const resolved = pinnedWorkspace(requestedWorkspace, extra ? taskWorkspaces.get(requestedWorkspace) : fixedWorkspace);
      const cwd = extra ? resolved : resolved && options.workspace;
      if (!cwd || extra && (!task || !taskEngineIds.has(call.engineId))) return send(422, { error: "task workspace is not allowed for this engine" });
      const taskScope: TaskScope | undefined = task && call.taskId ? { taskId: call.taskId, engineId: call.engineId,
        trusted: call.trusted, model: call.model, workspace: (extra ? taskWorkspaces.get(requestedWorkspace) : fixedWorkspace)! } : undefined;
      if (taskScope && call.sessionId && (!call.resumeProof
        || !timingSafeEqual(Buffer.from(call.resumeProof, "hex"), Buffer.from(proof(taskScope, call.sessionId), "hex"))))
        return send(422, { error: "cannot prove the original task session and workspace" });
      const policy = larkExecutionPolicy(cwd, call.trusted);
      if (!engine || !engine.supportsPolicy(policy) || task && call.preparedPrompt) {
        return send(422, { error: "engine cannot enforce requested execution policy" });
      }
      const duration = call.deadline ? Date.parse(call.deadline) - Date.now() : undefined;
      if (duration !== undefined && duration <= 0) return send(422, { error: "invalid execution deadline" });
      const start = { model: call.model, sessionId: call.sessionId, policy,
        mcpServers: foregroundServer ? [foregroundServer, ...(options.foregroundMediaMcpServer ? [options.foregroundMediaMcpServer] : [])]
          : taskServer ? [taskServer]
          : task ? undefined : options.mcpServers,
        reasoningEffort: call.reasoningEffort };
      const text = foreground && !call.preparedPrompt ? retainedForegroundMcpPrompt(call.text, options.token, hostGeneration, call.id, call.trusted)
        : taskServer ? retainedTaskMcpPrompt(call.text, options.token, hostGeneration, call.id) : call.text;
      // A fully prepared foreground prompt already includes per-input context and tool guidance.
      const guided = foreground || call.lane === "foreground-plain" || (task && call.workerTools);
      const prompt = guided && !call.preparedPrompt ? larkExecutionGuidance(call.trusted) + "\n\n" + text : text;
      turns.start(call.id, engine, start, prompt, duration, call.images);
      if (foreground) foregroundTurns.add(call.id);
      if (taskScope) taskScopes.set(call.id, taskScope);
      send(202, { started: true });
    } catch {
      if (!res.headersSent) send(409, { error: "execution host cannot apply request" });
    }
  });
  await removeStaleSocketIfUnowned(socketPath);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return {
    get unacknowledgedTurns() { return turns.unacknowledgedCount; },
    async close() {
      foregroundTurns.clear();
      for (const res of subscribers.keys()) res.end();
      subscribers.clear();
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      await Promise.all([closed, turns.stop()]);
      try { if (lstatSync(socketPath).isSocket()) unlinkSync(socketPath); } catch { /* Already removed. */ }
    }
  };
}
