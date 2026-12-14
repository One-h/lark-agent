import { codexApproval, codexEnvironment, findExecutable } from "./codexAcp.js";
import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { AcpExecutionError, agyFailureNotice, classifyAcpError, type AcpFailure } from "./acpFailure.js";
import { Readable, Writable } from "node:stream";
import { client, ndJsonStream, type LoadSessionResponse, type NewSessionResponse, type PromptResponse, type ResumeSessionResponse, type SetSessionConfigOptionResponse, type ToolKind } from "@agentclientprotocol/sdk";
import { builtinAcpDialects, createGenericAcpDialect, type AcpDialect, type NativeAcpEngineId } from "./acpDialects.js";
import { unavailableEngineImages, type AdapterCapabilities, type AdapterCapabilityModes, type EngineImage, type EngineModelOption, type ExecutionEngine, type ExecutionEngineEvent, type ExecutionReasoningEffort, type ExecutionWorkStage, type LarkExecutionPolicy } from "./executionEngines.js";
import { normalizeReasoningEffort, reasoningEffortPromptDirective, stageUniversalImages } from "./universalCapabilities.js";

export function acpPromptContent(text: string, images: EngineImage[] = [], acceptsImages = false) {
  return [{ type: "text" as const, text: text + (images.length && !acceptsImages ? unavailableEngineImages : "") },
    ...(acceptsImages ? images.map(({ mimeType, data }) => ({ type: "image" as const, mimeType, data })) : [])];
}
type ConfigOptions = NonNullable<NewSessionResponse["configOptions"]>;
function selectors(options: ConfigOptions | null | undefined, kind: "model" | "mode") {
  return options?.filter(item => item.category === kind || item.category == null && item.id === kind) ?? [];
}
function sessionModels(session: NewSessionResponse | LoadSessionResponse | ResumeSessionResponse): EngineModelOption[] {
  const choices = selectors(session.configOptions, "model");
  const selector = choices[0];
  if (choices.length === 1 && selector?.type === "select") {
    const values = selector.options.flatMap(item => "options" in item ? item.options : [item]);
    if (values.length) return values.map(({ value, name }) => ({ id: value, displayName: name }));
  }
  // Older ACP bridges advertise a SessionModelState outside configOptions.
  const legacy = session as { models?: { availableModels?: unknown }; availableModels?: unknown };
  const rows = legacy.models?.availableModels ?? legacy.availableModels;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap(row => typeof row?.modelId === "string"
    ? [{ id: row.modelId, displayName: typeof row.name === "string" ? row.name : row.modelId }] : []);
}

function unsafeMode(options: ConfigOptions | null | undefined, expected: string) {
  const modes = selectors(options, "mode");
  return modes.length > 1 || modes.some(mode => mode.type !== "select" || mode.currentValue !== expected);
}
function confirmedModel(engine: string, requested: string, actual: string, options: ConfigOptions): boolean {
  if (actual === requested) return true;
  if (engine !== "agy" || !actual) return false;
  // AGY normalizes a compound selection into two independent config values.
  const levels = options.filter(option => option.id === "thought_level");
  const level = levels[0];
  return levels.length === 1 && level?.type === "select" && !!level.currentValue
    && requested === actual + "-" + level.currentValue;
}
export type { NativeAcpEngineId };
function workStage(kind: ToolKind | null | undefined): ExecutionWorkStage {
  if (kind === "read" || kind === "execute" || kind === "search") return kind;
  if (kind === "fetch") return "search";
  if (kind === "edit" || kind === "move" || kind === "delete") return "change";
  return "other";
}

function supportsNativeAcpPolicy(policy: LarkExecutionPolicy): boolean {
  return policy.trustScope === "trusted" && policy.sandbox === "danger-full-access" && policy.approvalPolicy === "never";
}

function executable(value: string): string {
  if (!path.isAbsolute(value)) throw new Error("ACP launcher must be an absolute path");
  const launcher = realpathSync(value);
  if (!statSync(launcher).isFile()) throw new Error("Invalid ACP launcher");
  accessSync(launcher, constants.X_OK);
  return launcher;
}

type PermissionTool = { name?: string | null; title?: string | null; rawInput?: unknown; _meta?: Record<string, unknown> | null };

function orderedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(orderedJson);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, orderedJson(child)]));
  return value;
}

function isSafeBuiltinStickerTool(name: string, mcpServers?: readonly { name: string }[]): boolean {
  if (!mcpServers?.some(server => server.name === "lark_stickers")) return false;
  return /^(?:mcp_lark_stickers_|mcp__lark_stickers__(?:lark_stickers_)?|lark_stickers_)(?:search|select)$/.test(name);
}

function permissionOperation(engineId: string, tool: PermissionTool, knownName?: string): { name: string; text: string } | undefined {
  const meta = tool._meta?.claudeCode as { toolName?: unknown } | undefined;
  const streamedName = engineId === "claude" || engineId === "opencode" ? knownName : undefined;
  const name = tool.name ?? (engineId === "claude" && typeof meta?.toolName === "string" ? meta.toolName : streamedName ?? tool.title);
  if (!name || !/^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(name) || !tool.rawInput
    || typeof tool.rawInput !== "object" || Array.isArray(tool.rawInput)) return;
  try {
    const text = `acp.${engineId}.${name}: ${JSON.stringify(orderedJson(tool.rawInput))}`;
    return { name, text };
  } catch { return; }
}

export function createAcpExecutionEngine(
  dialect: AcpDialect,
  options: { launcher: string; models: string[]; restrictedLauncher?: string; codexPath?: string; privateEnvironment?: NodeJS.ProcessEnv }
): ExecutionEngine {
  const engineId = dialect.id;
  const profile = { label: dialect.label, args: dialect.baseArgs, env: dialect.envPassthrough };
  const launcher = executable(options.launcher);
  const restrictedLauncher = options.restrictedLauncher ? executable(options.restrictedLauncher) : undefined;
  if (restrictedLauncher === launcher) throw new Error("Restricted ACP requires a distinct operator-managed executable");
  const codex = engineId === "codex";
  const isolated = options.privateEnvironment;
  const codexPath = options.codexPath;
  const hasRestricted = codex || Boolean(restrictedLauncher);
  const supportsPolicy = (policy: LarkExecutionPolicy) => (!isolated && supportsNativeAcpPolicy(policy))
    || (hasRestricted && policy.trustScope === "untrusted" && policy.sandbox === "read-only" && policy.approvalPolicy === "on-request");
  const capabilities: AdapterCapabilities = {
    imageInput: true,
    mcpServers: !isolated,
    sameTurnSteer: dialect.capabilities?.sameTurnSteer === true,
    nativeApproval: hasRestricted,
    restrictedSandbox: hasRestricted,
    reasoningEffort: true,
    sessionResume: dialect.capabilities?.sessionResume ?? true,
    structuredOutput: true
  };
  const capabilityModes: AdapterCapabilityModes = {
    imageInput: "native",
    mcpServers: "native",
    sameTurnSteer: dialect.capabilities?.sameTurnSteer ? "native" : "l2-universal",
    nativeApproval: "native",
    restrictedSandbox: "native",
    reasoningEffort: dialect.capabilities?.reasoningEffort ? "native" : "l2-universal",
    sessionResume: "native",
    structuredOutput: "l2-universal"
  };
  const engine: ExecutionEngine = {
    descriptor: { id: engineId, label: profile.label, models: [...new Set(options.models)] },
    driverKind: "acp",
    dialect: engineId,
    capabilities,
    capabilityModes,
    supportsLarkMcp: !isolated,
    supportsImageInput: true,
    supportsNativeApproval: hasRestricted,
    supportsPolicy,
    async probe(signal) {
      try {
        executable(launcher);
        if (restrictedLauncher) executable(restrictedLauncher);
      } catch {
        return { ok: false, detail: "ACP launcher unavailable" };
      }
      // Reuse the normal handshake in an empty directory without MCP, tools or a prompt.
      const cwd = await mkdtemp(path.join(tmpdir(), "lark-acp-models-"));
      try {
        const session = await engine.open({ sessionId: null, model: null, signal,
          policy: { cwd, trustScope: "trusted", sandbox: "danger-full-access", approvalPolicy: "never" } });
        try {
          return { ok: true, modelOptions: session.modelOptions ?? [] };
        } finally { await session.close(); }
      } catch {
        return { ok: true, discoveryFailed: true, detail: signal.aborted ? "ACP discovery timed out" : "ACP discovery failed" };
      } finally { await rm(cwd, { recursive: true, force: true }); }
    },
    async open({ sessionId, model, policy, signal, mcpServers, authorizeNative, reasoningEffort }) {
      signal.throwIfAborted();
      const restricted = policy.trustScope === "untrusted";
      if (isolated && (sessionId !== null || mcpServers?.length)) throw new Error("Tool-free Codex cannot attach tools or resume a session");
      const expectedMode = codex ? restricted ? "read-only" : "agent-full-access" : "default";
      const requireMode = codex || (restricted && dialect.requireDefaultModeWhenRestricted === true);
      if (!supportsPolicy(policy) || restricted && !authorizeNative) throw new Error(`${profile.label} cannot enforce this execution policy`);
      const { cwd } = policy;
      if (!path.isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw new Error("Invalid shared workspace");
      const env: NodeJS.ProcessEnv = isolated ? { ...isolated } : Object.fromEntries(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL",
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
        ...profile.env]
        .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
      const mode = restricted ? "restricted-approval" : "full-access";
      Object.assign(env, dialect.restrictedEnv?.(mode));
      if (engineId === "dsh") env.NODE_OPTIONS = "--import=" + new URL("./dshSteering.mjs", import.meta.url).href;
      if (codex && codexPath) env.CODEX_PATH = codexPath;
      const launch = codex ? codexEnvironment(env, restricted, !!isolated, cwd) : { env };
      const args = [...profile.args, ...(dialect.restrictedArgs?.(mode) ?? [])];
      const child = spawn(restricted && restrictedLauncher ? restrictedLauncher : launcher, args, { cwd, env: launch.env, stdio: ["pipe", "pipe", "pipe"] });
      if (launch.cleanup) child.once("close", launch.cleanup);
      let stderr = "", stage: AcpFailure["stage"] = "initialize", forced: AcpExecutionError | undefined;
      child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4096); });
      let id = sessionId;
      let output: { text: string; notice?: AcpFailure; messageId?: string; retiredMessages: Set<string>; tools: Map<string, ExecutionWorkStage | null>;
        pendingNames: Map<string, string>; permissionTools: Map<string, { operation: { name: string; text: string }; cancelled: AbortController }>; requestedPermissions: Set<string>;
        emit?: (event: ExecutionEngineEvent) => void } | null = null;
      let turnPermissionSignal: AbortSignal | null = null;
      const streamsToolInput = dialect.allowStreamedToolInputUpdate || engineId === "claude";
      const isOpenCodeChild = (meta?: Record<string, unknown> | null) =>
        engineId === "opencode" && Boolean(meta?.["opencode/child-session"]);
      const connection = client()
        .onRequest("session/request_permission", async ({ params, signal: requestSignal }) => {
          const cancel = { outcome: { outcome: "cancelled" as const } };
          const turn = turnPermissionSignal, current = output;
          if (isolated || !id || params.sessionId !== id || !turn || turn.aborted || requestSignal.aborted || !current
            || isOpenCodeChild(params.toolCall._meta) || (params.toolCall._meta?.claudeCode as { parentToolUseId?: unknown } | undefined)?.parentToolUseId)
            return cancel;
          const option = params.options.find(candidate => candidate.kind === "allow_once");
          if (!option) return cancel;
          if (restricted && authorizeNative) {
            const callId = params.toolCall.toolCallId;
            if (codex) {
              if (current.requestedPermissions.has(callId) || current.tools.get(callId) === null) return cancel;
              const operation = codexApproval(params.toolCall) ?? current.permissionTools.get(callId)?.operation;
              if (!operation) return cancel;
              current.permissionTools.set(callId, { operation, cancelled: new AbortController() });
            }
            const record = current.permissionTools.get(callId);
            if (!record || current.requestedPermissions.has(callId)) return cancel;
            if (!codex && params.toolCall.rawInput !== undefined && permissionOperation(engineId, params.toolCall, record.operation.name)?.text !== record.operation.text) return cancel;
            current.requestedPermissions.add(callId);
            if (!isSafeBuiltinStickerTool(record.operation.name, mcpServers)) {
              const lifetime = AbortSignal.any([turn, requestSignal, record.cancelled.signal]);
              const stillCurrent = () => !lifetime.aborted && output === current && turnPermissionSignal === turn
                && current.permissionTools.get(callId) === record;
              try {
                if (!await authorizeNative({ engineId, text: record.operation.text, cwd }, lifetime, stillCurrent) || !stillCurrent()) return cancel;
              } catch { return cancel; }
            }
          }
          return { outcome: { outcome: "selected" as const, optionId: option.optionId } };
        })
        .onNotification("session/update", ({ params: { sessionId: updatedId, update } }) => {
          if (updatedId !== id || isOpenCodeChild(update._meta)) return;
          const meta = engineId === "claude" ? update._meta?.claudeCode as { parentToolUseId?: unknown; kind?: unknown } | undefined : undefined;
          if (meta?.parentToolUseId || meta?.kind === "informational" || meta?.kind === "mcpServerStatus") return;
          if (requireMode && (
            update.sessionUpdate === "current_mode_update" && update.currentModeId !== expectedMode
            || update.sessionUpdate === "config_option_update" && unsafeMode(update.configOptions, expectedMode)
          )) {
            forced = new AcpExecutionError({ stage, code: "policy" });
            terminate();
            return;
          }
          if (!output) return;
          if (isolated && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
            forced = new AcpExecutionError({ stage, code: "policy" });
            terminate();
            return;
          }
          if (engineId === "agy" && update.sessionUpdate === "notice" && update.severity === "error") {
            output.notice = classifyAcpError(new Error([update.title, update.description].filter(Boolean).join(" ")), "prompt", "", null).diagnostic;
            return;
          }
          if (restricted && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
            const record = output.permissionTools.get(update.toolCallId);
            const knownName = record?.operation.name ?? output.pendingNames.get(update.toolCallId);
            const operation = update.rawInput === undefined ? record?.operation
              : codex ? codexApproval(update) : permissionOperation(engineId, update, knownName);
            const finished = update.status === "completed" || update.status === "failed";
            const changed = update.rawInput !== undefined && operation?.text !== record?.operation.text;
            if (record && (finished || changed)) {
              record.cancelled.abort();
              output.permissionTools.delete(update.toolCallId);
            }
            const initial = update.sessionUpdate === "tool_call" && !output.tools.has(update.toolCallId);
            if (streamsToolInput && initial && !finished && update.rawInput === undefined && output.pendingNames.size < 256) {
              const claudeName = (update._meta?.claudeCode as { toolName?: unknown } | undefined)?.toolName;
              const name = update.name ?? (engineId === "claude" && typeof claudeName === "string" ? claudeName : update.title);
              if (name && /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(name)) output.pendingNames.set(update.toolCallId, name);
            }
            const streamed = streamsToolInput && update.sessionUpdate === "tool_call_update"
              && output.tools.has(update.toolCallId) && !!knownName && operation?.name === knownName && changed;
            if (finished || update.rawInput !== undefined) output.pendingNames.delete(update.toolCallId);
            if ((initial || streamed) && !finished && !output.requestedPermissions.has(update.toolCallId)
              && (update.status == null || update.status === "pending" || update.status === "in_progress")
              && operation && output.permissionTools.size < 256) {
              output.permissionTools.set(update.toolCallId, { operation, cancelled: new AbortController() });
            }
          }
          if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
            && (update.status === "completed" || update.status === "failed")) {
            const stage = output.tools.get(update.toolCallId);
            if (stage) {
              output.tools.set(update.toolCallId, null);
              output.emit?.({ type: "work", stage, completed: update.status === "completed" });
            }
          }
          if (update.sessionUpdate === "tool_call" && !output.tools.has(update.toolCallId)
            && (update.status == null || update.status === "pending" || update.status === "in_progress")
            && update.kind !== "think" && update.kind !== "switch_mode") {
            output.tools.set(update.toolCallId, workStage(update.kind));
            // Text leading into a tool call is commentary, not the terminal answer.
            output.text = "";
            if (output.messageId) output.retiredMessages.add(output.messageId);
            output.messageId = undefined;
            output.emit?.({ type: "work", stage: workStage(update.kind) });
            return;
          }
          if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text" || !update.content.text
            || update.content.annotations?.audience?.includes("user") === false) return;
          if (update.messageId && output.retiredMessages.has(update.messageId)) return;
          if (update.messageId && update.messageId !== output.messageId) {
            if (output.messageId) output.retiredMessages.add(output.messageId);
            output.text = "";
            output.messageId = update.messageId;
          }
          output.text = (output.text + update.content.text).slice(0, 40_000);
          output.emit?.({ type: "text-delta", text: update.content.text });
        })
        .connect(ndJsonStream(Writable.toWeb(child.stdin) as Parameters<typeof ndJsonStream>[0],
          Readable.toWeb(child.stdout) as unknown as Parameters<typeof ndJsonStream>[1]));
      const peer = connection.agent;
      const terminate = () => {
        turnPermissionSignal = null;
        connection.close();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      };
      child.once("error", () => connection.close(new Error(`${profile.label} ACP launcher failed`)));
      signal.addEventListener("abort", terminate, { once: true });
      const startupTimer = setTimeout(() => { forced = new AcpExecutionError({ stage, code: "timeout" }); terminate(); }, 15_000);
      try {
        const hello = await peer.request("initialize", { protocolVersion: 1, clientCapabilities: { session: { notices: {} } } });
        if (hello.protocolVersion !== 1) throw new Error("ACP protocol version is unsupported");
        const request = { cwd, mcpServers: mcpServers ?? [], _meta: dialect.sessionMeta?.(mode) };
        stage = sessionId ? "resume" : "session";
        const session = sessionId
          ? await (async () => {
              if (dialect.resumeStrategy === "resume-or-load" && hello.agentCapabilities?.sessionCapabilities?.resume != null) {
                const result = await peer.request<ResumeSessionResponse>("session/resume", { ...request, sessionId });
                return result;
              }
              if (!hello.agentCapabilities?.loadSession) throw new Error("ACP agent cannot restore the saved session");
              const result = await peer.request<LoadSessionResponse>("session/load", { ...request, sessionId });
              return result;
            })()
          : await (async () => {
              const result = await peer.request<NewSessionResponse>("session/new", request);
              id = result.sessionId;
              return result;
            })();
        if (!id) throw new Error("ACP agent returned no session ID");
        const activeId = id;
        const options = session.configOptions;
        const modeOptions = selectors(options, "mode");
        if (requireMode && (
          (!session.modes && modeOptions.length === 0)
          || (session.modes && session.modes.currentModeId !== expectedMode)
          || unsafeMode(options, expectedMode)
        )) throw new AcpExecutionError({ stage, code: "policy" });
        let latestOptions = options;
        let nativeEffortApplied = false;
        if (model) {
          stage = "model";
          const candidates = selectors(options, "model");
          const option = candidates[0];
          if (candidates.length !== 1 || option?.type !== "select" || options?.filter(item => item.id === option.id).length !== 1)
            throw new AcpExecutionError({ stage, code: "selector" });
          const combined = engineId === "agy" && "options" in option
            && !option.options.some(item => "value" in item && item.value === model)
            ? /^(.*)-(low|medium|high|xhigh)$/.exec(model) : null;
          const modelValue = combined?.[1] ?? model;
          const result = await peer.request<SetSessionConfigOptionResponse>("session/set_config_option", { sessionId: activeId, configId: option.id, value: modelValue });
          if (requireMode && unsafeMode(result.configOptions, expectedMode)) throw new AcpExecutionError({ stage, code: "policy" });
          const confirmed = selectors(result.configOptions, "model");
          const selected = confirmed[0];
          if (confirmed.length !== 1 || selected?.id !== option.id || result.configOptions.filter(item => item.id === option.id).length !== 1
            || selected.type !== "select" || !confirmedModel(engineId, modelValue, selected.currentValue, result.configOptions))
            throw new AcpExecutionError({ stage, code: "model" });
          latestOptions = result.configOptions;
          if (combined) {
            const thoughtLevel = result.configOptions?.find(item => item.type === "select" && item.category === "thought_level");
            if (!thoughtLevel) throw new AcpExecutionError({ stage, code: "selector" });
            const thoughtRes = await peer.request<SetSessionConfigOptionResponse>("session/set_config_option", { sessionId: activeId, configId: thoughtLevel.id, value: combined[2] });
            if (requireMode && unsafeMode(thoughtRes.configOptions, expectedMode)) throw new AcpExecutionError({ stage, code: "policy" });
            latestOptions = thoughtRes.configOptions;
            nativeEffortApplied = true;
          }
        }
        if (!nativeEffortApplied && reasoningEffort && latestOptions?.length) {
          const effortOption = latestOptions.find(item =>
            item.type === "select" && /^(thought_level|reasoning_effort|thinking|effort)$/i.test(item.id)
          );
          if (effortOption?.type === "select") {
            const flatValues = effortOption.options.flatMap(entry =>
              "options" in entry ? entry.options.map(nested => nested.value) : [entry.value]
            );
            const supported = flatValues.filter((val): val is ExecutionReasoningEffort =>
              ["low", "medium", "high", "xhigh", "max", "ultra"].includes(val.toLowerCase())
            );
            const target = normalizeReasoningEffort(reasoningEffort, supported);
            if (target) {
              if (effortOption.currentValue === target) {
                nativeEffortApplied = true;
              } else {
                try {
                  await peer.request<SetSessionConfigOptionResponse>("session/set_config_option", {
                    sessionId: activeId, configId: effortOption.id, value: target
                  });
                  nativeEffortApplied = true;
                } catch { /* Fall back to L2 reasoning directive when secondary option changes are rejected. */ }
              }
            }
          }
        }
        const effortDirective = !nativeEffortApplied ? reasoningEffortPromptDirective(reasoningEffort) : "";
        const steering = !isolated && (dialect.promptSteering || (dialect.supportsSteering
          ? dialect.supportsSteering(hello.agentInfo?.version, hello._meta)
          : (hello._meta?.steering as { supported?: boolean } | undefined)?.supported === true));
        const acceptsNativeImages = hello.agentCapabilities?.promptCapabilities?.image === true;
        let lastPrompt: Promise<PromptResponse> | undefined;
        const prompt = (text: string, images?: EngineImage[]) => {
          const request = peer.request<PromptResponse>("session/prompt", {
            sessionId: activeId, prompt: acpPromptContent(text, images, acceptsNativeImages)
          });
          // A later AGY prompt can reject before its predecessor yields the turn.
          void request.catch(() => {});
          lastPrompt = request;
          return request;
        };
        signal.removeEventListener("abort", terminate);
        signal.throwIfAborted();
        if (forced) throw forced;
        stage = "prompt";
        let closing: Promise<void> | undefined;
        return {
          id: activeId,
          get modelOptions() { return sessionModels(session); },
          async run(text, turnSignal, onEvent, images) {
            turnSignal.throwIfAborted();
            const cancel = () => {
              void peer.notify("session/cancel", { sessionId: activeId }).catch(() => {});
            };
            turnSignal.addEventListener("abort", cancel, { once: true });
            const turnOutput = { text: "", tools: new Map<string, ExecutionWorkStage | null>(), retiredMessages: new Set<string>(), emit: onEvent,
              pendingNames: new Map<string, string>(), permissionTools: new Map<string, { operation: { name: string; text: string }; cancelled: AbortController }>(), requestedPermissions: new Set<string>() };
            output = turnOutput;
            turnPermissionSignal = turnSignal;
            const staged = images?.length && !acceptsNativeImages ? stageUniversalImages(images) : null;
            const promptText = `${effortDirective ? `${effortDirective}\n\n` : ""}${text}${staged?.instruction ?? ""}`;
            try {
              let pending = prompt(promptText, acceptsNativeImages ? images : undefined);
              let result = await pending;
              // AGY hands execution to the next request and replies end_turn on
              // the older one, while tool updates still belong to this session.
              while (pending !== lastPrompt && lastPrompt && result.stopReason === "end_turn") {
                pending = lastPrompt;
                result = await pending;
              }
              if (result.stopReason === "cancelled") return { status: "cancelled" };
              turnSignal.throwIfAborted();
              if (result.stopReason !== "end_turn") throw new Error("ACP turn did not finish normally");
              if (forced) throw forced;
              const failure = engineId === "agy" && (agyFailureNotice(turnOutput.text, text) || (!turnOutput.text.trim() && output?.notice));
              if (failure) throw new AcpExecutionError(failure);
              return { status: "completed", text: turnOutput.text };
            } catch (error) {
              turnSignal.throwIfAborted();
              throw forced ?? classifyAcpError(error, "prompt", stderr, child.exitCode);
            } finally {
              lastPrompt = undefined;
              staged?.cleanup();
              turnPermissionSignal = null;
              turnSignal.removeEventListener("abort", cancel);
              for (const record of turnOutput.permissionTools.values()) record.cancelled.abort();
              output = null;
            }
          },
          ...(steering ? {
            async steer(text: string, steerSignal: AbortSignal, images?: EngineImage[]) {
              steerSignal.throwIfAborted();
              if (!lastPrompt || !output || turnPermissionSignal?.aborted) return "idle" as const;
              // Some bridges stream replies without message ids. A correction
              // supersedes that prefix only once the bridge accepts the input.
              const current = output, previousText = current.text, previousMessage = current.messageId;
              const accepted = () => {
                if (current === output && previousText && current.messageId === previousMessage
                  && current.text.startsWith(previousText) && (dialect.promptSteering || !previousMessage))
                  current.text = current.text.slice(previousText.length);
                return "injected" as const;
              };
              if (dialect.promptSteering) {
                const previous = lastPrompt;
                const next = prompt(text, images);
                // The previous handoff is a receipt. A failed second RPC or a
                // lost connection is ambiguous and must not trigger a replay.
                const handoff = await Promise.race([previous, next.then(() => {
                  throw new Error("ACP prompt finished without a steering handoff");
                })]);
                steerSignal.throwIfAborted();
                if (handoff.stopReason !== "end_turn") throw new Error("ACP steering interrupted");
                return accepted();
              }
              const result = await peer.request<{ outcome?: string }>("_session/steering", {
                sessionId: activeId, prompt: acpPromptContent(text, images, hello.agentCapabilities?.promptCapabilities?.image), _meta: { steering: { idleBehavior: "promptRequired" } }
              }, { cancellationSignal: steerSignal, stopWaitingOnCancel: true });
              if (result.outcome === "injected") return accepted();
              if (result.outcome === "promptRequired") return "idle" as const;
              throw new Error("ACP did not confirm same-turn delivery");
            }
          } : {}),
          close() {
            turnPermissionSignal = null;
            if (closing) return closing;
            if (!dialect.closeBeforeExit || hello.agentCapabilities?.sessionCapabilities?.close == null || child.exitCode !== null || child.signalCode !== null) {
              terminate();
              return;
            }
            // Release the saved session before the next process attempts to resume it.
            return closing = peer.request("session/close", { sessionId: activeId }, {
              cancellationSignal: AbortSignal.timeout(2_000), stopWaitingOnCancel: true
            }).then(terminate, terminate);
          }
        };
      } catch (error) {
        signal.removeEventListener("abort", terminate);
        terminate();
        signal.throwIfAborted();
        throw forced ?? classifyAcpError(error, stage, stderr, child.exitCode);
      } finally { clearTimeout(startupTimer); }
    }
  };
  return engine;
}

export function createNativeAcpExecutionEngine(engineId: NativeAcpEngineId, options: { launcher: string; models: string[]; restrictedLauncher?: string }): ExecutionEngine {
  return createAcpExecutionEngine(builtinAcpDialects[engineId], options);
}

export function configuredNativeAcpEngines(env: NodeJS.ProcessEnv, invalidLauncher: (engineId: string) => void): ExecutionEngine[] {
  const engines: ExecutionEngine[] = [];
  for (const id of Object.keys(builtinAcpDialects) as NativeAcpEngineId[]) {
    const prefix = `LARK_AGENT_${id.toUpperCase()}_ACP`;
    const launcher = env[`${prefix}_NATIVE_LAUNCHER`] ?? (id === "codex" && findExecutable("codex-acp", env));
    if (!launcher) continue;
    const models = (env[`${prefix}_MODELS`] ?? "").split(",").map(model => model.trim()).filter(Boolean);
    const restrictedLauncher = env[`${prefix}_RESTRICTED_LAUNCHER`];
    const codexPath = id === "codex" ? localCodex(env) : undefined;
    try { engines.push(createAcpExecutionEngine(builtinAcpDialects[id], { launcher, models, restrictedLauncher, codexPath })); }
    catch {
      invalidLauncher(id);
      if (restrictedLauncher && id !== "codex") {
        try { engines.push(createNativeAcpExecutionEngine(id, { launcher, models })); }
        catch { /* Neither configured path is usable. */ }
      }
    }
  }
  const customJson = env.LARK_AGENT_ENGINES_JSON?.trim();
  if (customJson) {
    try {
      const parsed = JSON.parse(customJson) as Array<{
        id?: string; label?: string; driver?: string; dialect?: string;
        launcher?: string; restrictedLauncher?: string; models?: string[]; args?: string[]; env?: string[];
      }>;
      if (Array.isArray(parsed)) {
        const seen = new Set(engines.map(engine => engine.descriptor.id));
        for (const item of parsed) {
          if (!item || typeof item.id !== "string" || seen.has(item.id) || item.id === "codex" || !item.launcher) continue;
          if (item.driver && item.driver !== "acp") continue;
          const dialect = createGenericAcpDialect({
            id: item.id, label: item.label, args: item.args, env: item.env, baseDialect: item.dialect ?? item.id
          });
          try {
            engines.push(createAcpExecutionEngine(dialect, {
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
    } catch { /* Invalid custom engine JSON is ignored without breaking startup. */ }
  }
  return engines;
}

function localCodex(env: NodeJS.ProcessEnv): string | undefined {
  return env.CODEX_PATH || env.CODEX_EXECUTABLE || findExecutable("codex", env);
}

export function createIsolatedCodexAcpEngine(env: NodeJS.ProcessEnv): ExecutionEngine {
  const launcher = process.env.LARK_AGENT_CODEX_ACP_NATIVE_LAUNCHER || findExecutable("codex-acp", env);
  if (!launcher) throw new Error("Codex ACP launcher unavailable");
  return createAcpExecutionEngine(builtinAcpDialects.codex, {
    launcher, models: [], codexPath: localCodex(process.env), privateEnvironment: env
  });
}
