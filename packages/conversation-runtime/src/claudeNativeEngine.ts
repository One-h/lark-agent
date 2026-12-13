import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  trustModeFromPolicy,
  type AdapterCapabilities,
  type AdapterCapabilityModes,
  type EngineImage,
  type ExecutionEngine,
  type ExecutionWorkStage,
  type LarkExecutionPolicy
} from "./executionEngines.js";
import { normalizeReasoningEffort } from "./universalCapabilities.js";

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

function executable(value: string): string {
  if (!path.isAbsolute(value)) throw new Error("Claude native launcher must be an absolute path");
  const launcher = realpathSync(value);
  if (!statSync(launcher).isFile()) throw new Error("Invalid Claude native launcher");
  accessSync(launcher, constants.X_OK);
  return launcher;
}

function classifyToolStage(toolName: string): ExecutionWorkStage {
  const lower = toolName.toLowerCase();
  if (/read|cat|view|ls|list/.test(lower)) return "read";
  if (/search|grep|glob|find|web|fetch/.test(lower)) return "search";
  if (/edit|write|patch|notebook/.test(lower)) return "change";
  if (/bash|shell|exec|run/.test(lower)) return "execute";
  return "other";
}

function claudeUserFrame(text: string, images?: EngineImage[]): string {
  const content: Array<Record<string, unknown>> = [];
  for (const image of images ?? []) {
    content.push({
      type: "image",
      source: { type: "base64", media_type: image.mimeType, data: image.data }
    });
  }
  content.push({ type: "text", text });
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

function describeToolApproval(toolName: string, input: unknown): string {
  let detail = "";
  if (input && typeof input === "object") {
    try { detail = JSON.stringify(input).slice(0, 600); }
    catch { detail = String(input); }
  } else if (input !== undefined) {
    detail = String(input).slice(0, 600);
  }
  return detail ? `${toolName}: ${detail}` : toolName;
}

/**
 * Official first-class Claude Code CLI driver using bidirectional
 * `claude -p --input-format stream-json --output-format stream-json --verbose`.
 * Supports native multimodal images, live same-turn steering via stdin NDJSON,
 * interactive host permission approvals (`--permission-prompts host`),
 * `--effort`, `--json-schema`, `--resume`, and MCP server staging.
 */
export function createClaudeNativeExecutionEngine(options: {
  id?: string;
  label?: string;
  launcher: string;
  models: string[];
  restrictedLauncher?: string;
}): ExecutionEngine {
  const id = options.id ?? "claude";
  const label = options.label ?? "Claude Code";
  const launcher = executable(options.launcher);
  const restrictedLauncher = options.restrictedLauncher ? executable(options.restrictedLauncher) : undefined;
  if (restrictedLauncher === launcher) throw new Error("Restricted Claude launcher must be distinct from the trusted launcher");

  const supportsPolicy = (policy: LarkExecutionPolicy) =>
    (policy.trustScope === "trusted" && policy.sandbox === "danger-full-access" && policy.approvalPolicy === "never")
    || Boolean(restrictedLauncher && policy.trustScope === "untrusted" && policy.sandbox === "read-only" && policy.approvalPolicy === "on-request");

  const hasRestricted = Boolean(restrictedLauncher);
  const capabilities: AdapterCapabilities = {
    imageInput: true,
    mcpServers: true,
    sameTurnSteer: true,
    nativeApproval: hasRestricted,
    restrictedSandbox: hasRestricted,
    reasoningEffort: true,
    sessionResume: true,
    structuredOutput: true
  };
  const capabilityModes: AdapterCapabilityModes = {
    imageInput: "native",
    mcpServers: "native",
    sameTurnSteer: "native",
    nativeApproval: "native",
    restrictedSandbox: "native",
    reasoningEffort: "native",
    sessionResume: "native",
    structuredOutput: "native"
  };

  return {
    descriptor: { id, label, models: [...new Set(options.models)] },
    driverKind: "claude-native",
    capabilities,
    capabilityModes,
    supportsImageInput: true,
    supportsLarkMcp: true,
    supportsNativeApproval: hasRestricted,
    supportsPolicy,
    async probe() {
      try {
        executable(launcher);
        if (restrictedLauncher) executable(restrictedLauncher);
        return { ok: true, models: [...new Set(options.models)] };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    },
    async open({ sessionId, model, policy, signal, mcpServers, authorizeNative, reasoningEffort, jsonSchema }) {
      signal.throwIfAborted();
      const trustMode = trustModeFromPolicy(policy);
      const restricted = trustMode !== "full-access";
      if (!supportsPolicy(policy) || (restricted && !authorizeNative)) {
        throw new Error(`${label} cannot enforce this execution policy`);
      }
      const { cwd } = policy;
      if (!path.isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw new Error("Invalid shared workspace");

      let currentSessionId = sessionId ?? randomUUID();
      let isResuming = Boolean(sessionId);
      let mcpConfigDir: string | undefined;
      let mcpConfigPath: string | undefined;
      if (mcpServers?.length) {
        mcpConfigDir = mkdtempSync(path.join(os.tmpdir(), "lark-claude-mcp-"));
        mcpConfigPath = path.join(mcpConfigDir, "mcp.json");
        const serversObject = Object.fromEntries(mcpServers.map(server => [
          server.name,
          {
            command: server.command,
            args: server.args,
            env: Object.fromEntries(server.env.map(item => [item.name, item.value]))
          }
        ]));
        writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: serversObject }), { mode: 0o600 });
      }

      let activeChild: ChildProcessWithoutNullStreams | null = null;
      let activeTurnAccepting = false;
      let activePendingSteers = 0;

      const cleanup = () => {
        if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
          activeChild.kill("SIGTERM");
        }
        activeChild = null;
        activeTurnAccepting = false;
        if (mcpConfigDir) {
          rmSync(mcpConfigDir, { recursive: true, force: true });
          mcpConfigDir = undefined;
          mcpConfigPath = undefined;
        }
      };

      const normalizedEffort = normalizeReasoningEffort(reasoningEffort, CLAUDE_EFFORTS);

      return {
        get id() { return currentSessionId; },
        async run(text, turnSignal, onEvent, images) {
          turnSignal.throwIfAborted();
          const args = [
            "-p",
            "--input-format", "stream-json",
            "--output-format", "stream-json",
            "--verbose",
            "--permission-mode", restricted ? "default" : "bypassPermissions"
          ];
          if (restricted && authorizeNative) args.push("--permission-prompts", "host");
          if (isResuming) args.push("--resume", currentSessionId);
          else args.push("--session-id", currentSessionId);
          if (model) args.push("--model", model);
          if (normalizedEffort) args.push("--effort", normalizedEffort);
          if (jsonSchema) args.push("--json-schema", JSON.stringify(jsonSchema));
          if (mcpConfigPath) args.push("--mcp-config", mcpConfigPath);

          const env = Object.fromEntries(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL",
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
            "CLAUDE_CONFIG_DIR"]
            .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));

          const child = spawn(restricted ? restrictedLauncher! : launcher, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
          activeChild = child;
          activeTurnAccepting = true;
          activePendingSteers = 0;

          let stderr = "";
          let answer = "";
          let cancelled = false;
          let stdinClosed = false;
          let sawResult = false;
          let pendingApprovals = 0;

          const closeStdinIfIdle = () => {
            if (!stdinClosed && sawResult && activePendingSteers === 0 && pendingApprovals === 0) {
              stdinClosed = true;
              activeTurnAccepting = false;
              child.stdin.end();
            }
          };

          child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4096); });

          const onAbort = () => {
            cancelled = true;
            activeTurnAccepting = false;
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
          };
          turnSignal.addEventListener("abort", onAbort, { once: true });

          child.stdin.write(claudeUserFrame(text, images));

          const toolStages = new Map<string, ExecutionWorkStage>();
          const rl = createInterface({ input: child.stdout });
          rl.on("line", line => {
            const trimmed = line.trim();
            if (!trimmed.startsWith("{")) return;
            try {
              const event = JSON.parse(trimmed) as {
                type?: string;
                session_id?: string;
                result?: string;
                request_id?: string;
                request?: { subtype?: string; tool_name?: string; input?: unknown };
                message?: { content?: Array<{ type?: string; text?: string; name?: string; id?: string; tool_use_id?: string; is_error?: boolean }> };
              };
              if (typeof event.session_id === "string" && event.session_id) {
                currentSessionId = event.session_id;
              }
              if (event.type === "control_request" && event.request?.subtype === "can_use_tool" && typeof event.request_id === "string") {
                const requestId = event.request_id;
                const toolName = typeof event.request.tool_name === "string" ? event.request.tool_name : "tool";
                const toolInput = event.request.input;
                const stillCurrent = () => activeChild === child && !cancelled && !turnSignal.aborted && !stdinClosed;
                pendingApprovals++;
                void (async () => {
                  let approved = false;
                  if (restricted && authorizeNative && stillCurrent()) {
                    try {
                      approved = await authorizeNative(
                        { engineId: id, text: describeToolApproval(toolName, toolInput), cwd },
                        turnSignal,
                        stillCurrent
                      );
                    } catch {
                      approved = false;
                    }
                  } else if (!restricted) {
                    approved = true;
                  }
                  if (!stdinClosed && child.exitCode === null && child.signalCode === null) {
                    const responsePayload = approved
                      ? { behavior: "allow", updatedInput: toolInput && typeof toolInput === "object" ? toolInput : {} }
                      : { behavior: "deny", message: "Operation denied by Lark execution policy" };
                    child.stdin.write(`${JSON.stringify({
                      type: "control_response",
                      response: { subtype: "success", request_id: requestId, response: responsePayload }
                    })}\n`);
                  }
                })().finally(() => {
                  pendingApprovals = Math.max(0, pendingApprovals - 1);
                  closeStdinIfIdle();
                });
                return;
              }
              if (event.type === "assistant" && Array.isArray(event.message?.content)) {
                for (const block of event.message.content) {
                  if (block.type === "tool_use" && typeof block.name === "string") {
                    const stage = classifyToolStage(block.name);
                    if (block.id) toolStages.set(block.id, stage);
                    onEvent?.({ type: "work", stage });
                  } else if (block.type === "text" && typeof block.text === "string" && block.text) {
                    answer = block.text.slice(0, 40_000);
                    onEvent?.({ type: "text-delta", text: block.text });
                  }
                }
              } else if (event.type === "user" && Array.isArray(event.message?.content)) {
                for (const block of event.message.content) {
                  if (block.type !== "tool_result" || !block.tool_use_id) continue;
                  const stage = toolStages.get(block.tool_use_id);
                  toolStages.delete(block.tool_use_id);
                  if (stage) onEvent?.({ type: "work", stage, completed: !block.is_error });
                }
              } else if (event.type === "result") {
                if (typeof event.result === "string") answer = event.result.slice(0, 40_000);
                if (activePendingSteers > 0) {
                  activePendingSteers--;
                } else {
                  sawResult = true;
                  closeStdinIfIdle();
                }
              }
            } catch { /* Ignore non-JSON lines emitted by launcher wrappers. */ }
          });

          try {
            const code = await new Promise<number | null>((resolve, reject) => {
              child.once("error", reject);
              child.once("close", exitCode => resolve(exitCode));
            });
            rl.close();
            if (cancelled || turnSignal.aborted) return { status: "cancelled" };
            if (code !== 0) {
              throw new Error(`${label} exited with code ${code}${stderr ? `: ${stderr.trim().slice(0, 200)}` : ""}`);
            }
            isResuming = true;
            return { status: "completed", text: answer };
          } finally {
            turnSignal.removeEventListener("abort", onAbort);
            if (activeChild === child) {
              activeChild = null;
              activeTurnAccepting = false;
            }
          }
        },
        async steer(steerText, steerSignal, steerImages) {
          steerSignal.throwIfAborted();
          if (!activeChild || !activeTurnAccepting || activeChild.exitCode !== null || activeChild.signalCode !== null || activeChild.stdin.writableEnded) {
            return "idle";
          }
          activePendingSteers++;
          activeChild.stdin.write(claudeUserFrame(steerText, steerImages));
          return "injected";
        },
        close() {
          cleanup();
        }
      };
    }
  };
}

export function configuredClaudeNativeEngines(env: NodeJS.ProcessEnv, invalidLauncher: (engineId: string) => void): ExecutionEngine[] {
  const engines: ExecutionEngine[] = [];
  const launcher = env.LARK_AGENT_CLAUDE_NATIVE_LAUNCHER?.trim();
  if (launcher) {
    const models = (env.LARK_AGENT_CLAUDE_NATIVE_MODELS ?? "").split(",").map(m => m.trim()).filter(Boolean);
    const restrictedLauncher = env.LARK_AGENT_CLAUDE_NATIVE_RESTRICTED_LAUNCHER?.trim();
    try {
      engines.push(createClaudeNativeExecutionEngine({ launcher, models, restrictedLauncher }));
    } catch {
      invalidLauncher("claude");
    }
  }
  const customJson = env.LARK_AGENT_ENGINES_JSON?.trim();
  if (customJson) {
    try {
      const parsed = JSON.parse(customJson) as Array<{
        id?: string; label?: string; driver?: string; launcher?: string; restrictedLauncher?: string; models?: string[];
      }>;
      if (Array.isArray(parsed)) {
        const seen = new Set(engines.map(e => e.descriptor.id));
        for (const item of parsed) {
          if (!item || item.driver !== "claude-native" || !item.id || !item.launcher || seen.has(item.id)) continue;
          try {
            engines.push(createClaudeNativeExecutionEngine({
              id: item.id,
              label: item.label,
              launcher: item.launcher,
              models: Array.isArray(item.models) ? item.models : [],
              restrictedLauncher: item.restrictedLauncher
            }));
            seen.add(item.id);
          } catch {
            invalidLauncher(item.id);
          }
        }
      }
    } catch { /* Ignore malformed custom JSON. */ }
  }
  return engines;
}
