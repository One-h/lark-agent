import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGenericAcpDialect } from "./acpDialects.js";
import { configuredClaudeNativeEngines, createClaudeNativeExecutionEngine } from "./claudeNativeEngine.js";
import { ExecutionEngineRegistry, adapterCapabilities, larkExecutionPolicy, type ExecutionEngine } from "./executionEngines.js";
import { configuredNativeAcpEngines, createAcpExecutionEngine } from "./nativeAcpExecutionEngine.js";
import { reviewTurnWithEngine } from "./turnApprovalReviewer.js";
import { extractJsonObject, normalizeReasoningEffort, runStructuredOutputWithEngine, stageUniversalImages } from "./universalCapabilities.js";

test("custom ACP dialect registers via LARK_AGENT_ENGINES_JSON with universal L2 capabilities", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-custom-acp-"));
  const launcher = path.join(dir, "mock-acp.mjs");
  const restrictedLauncher = path.join(dir, "mock-acp-restricted.mjs");
  fs.writeFileSync(launcher, `#!/bin/sh\nexit 0\n`, { mode: 0o700 });
  fs.writeFileSync(restrictedLauncher, `#!/bin/sh\nexit 0\n`, { mode: 0o700 });
  try {
    const engines = configuredNativeAcpEngines({
      LARK_AGENT_ENGINES_JSON: JSON.stringify([{
        id: "gemini-custom",
        label: "Gemini Custom ACP",
        driver: "acp",
        args: ["acp", "--quiet"],
        launcher,
        restrictedLauncher,
        models: ["gemini-4-neon"]
      }])
    }, id => assert.fail(`unexpected invalid launcher for ${id}`));
    assert.equal(engines.length, 1);
    assert.equal(engines[0].descriptor.id, "gemini-custom");
    assert.equal(engines[0].driverKind, "acp");
    const caps = adapterCapabilities(engines[0]);
    assert.equal(caps.imageInput, true);
    assert.equal(caps.mcpServers, true);
    assert.equal(caps.sameTurnSteer, true);
    assert.equal(caps.nativeApproval, true);
    assert.equal(caps.restrictedSandbox, true);
    assert.equal(caps.reasoningEffort, true);
    assert.equal(caps.sessionResume, true);
    assert.equal(caps.structuredOutput, true);
    assert.equal(engines[0].capabilityModes?.structuredOutput, "l2-universal");

    const registry = new ExecutionEngineRegistry();
    registry.register(engines[0]);
    const catalog = registry.inspect();
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0].id, "gemini-custom");
    assert.equal(catalog[0].driverKind, "acp");
    assert.equal(catalog[0].capabilityModes?.structuredOutput, "l2-universal");
    assert.deepEqual(catalog[0].models, ["gemini-4-neon"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createClaudeNativeExecutionEngine supports bidirectional stream-json, images, steer, effort, schema and native approval", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-claude-native-"));
  const launcher = path.join(dir, "mock-claude.mjs");
  const restrictedLauncher = path.join(dir, "mock-claude-restricted.mjs");
  const mockScript = `#!${process.execPath}
import fs from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args[args.indexOf("--input-format") + 1] !== "stream-json") process.exit(11);
if (args[args.indexOf("--output-format") + 1] !== "stream-json") process.exit(12);
const effort = args.includes("--effort") ? args[args.indexOf("--effort") + 1] : null;
const hasSchema = args.includes("--json-schema");
const permissionPrompts = args.includes("--permission-prompts") ? args[args.indexOf("--permission-prompts") + 1] : null;
const mcpIdx = args.indexOf("--mcp-config");
if (mcpIdx !== -1) {
  if (!fs.existsSync(args[mcpIdx + 1])) process.exit(2);
  const mcp = JSON.parse(fs.readFileSync(args[mcpIdx + 1], "utf8"));
  if (!mcp.mcpServers?.lark_tools) process.exit(3);
}

const rl = createInterface({ input: process.stdin });
const messages = [];
let pendingApprovalMode = false;
rl.on("line", line => {
  const frame = JSON.parse(line);
  if (frame.type === "control_response") {
    const decision = frame.response?.response?.behavior ?? "unknown";
    console.log(JSON.stringify({ type: "result", session_id: "claude-sess-restricted", result: "approval:" + decision }));
    return;
  }
  if (frame.type === "user") {
    const content = frame.message?.content ?? [];
    const textPart = content.find(c => c.type === "text")?.text ?? "";
    const imageCount = content.filter(c => c.type === "image").length;
    messages.push({ text: textPart, imageCount });
    if (permissionPrompts === "host" && !pendingApprovalMode) {
      pendingApprovalMode = true;
      console.log(JSON.stringify({ type: "system", session_id: "claude-sess-restricted" }));
      console.log(JSON.stringify({
        type: "control_request",
        request_id: "req-1",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } }
      }));
      return;
    }
    if (textPart === "wait-for-steer") {
      console.log(JSON.stringify({ type: "system", session_id: "claude-sess-42" }));
      console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read" }] } }));
      return;
    }
    if (messages.length === 2 && messages[0].text === "wait-for-steer") {
      console.log(JSON.stringify({ type: "result", session_id: "claude-sess-42", result: "first-ack" }));
      console.log(JSON.stringify({
        type: "result",
        session_id: "claude-sess-42",
        result: JSON.stringify({ effort, hasSchema, count: messages.length, second: textPart, images: messages[0].imageCount })
      }));
      return;
    }
    console.log(JSON.stringify({ type: "system", session_id: "claude-sess-42" }));
    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read" }] } }));
    console.log(JSON.stringify({
      type: "result",
      session_id: "claude-sess-42",
      result: JSON.stringify({ text: textPart, imageCount, effort, hasSchema })
    }));
  }
});
`;
  fs.writeFileSync(launcher, mockScript, { mode: 0o700 });
  fs.writeFileSync(restrictedLauncher, mockScript, { mode: 0o700 });
  try {
    const engines = configuredClaudeNativeEngines({
      LARK_AGENT_CLAUDE_NATIVE_LAUNCHER: launcher,
      LARK_AGENT_CLAUDE_NATIVE_RESTRICTED_LAUNCHER: restrictedLauncher,
      LARK_AGENT_CLAUDE_NATIVE_MODELS: "claude-sonnet-4-6,claude-opus-4-6"
    }, id => assert.fail(`unexpected invalid launcher for ${id}`));
    assert.equal(engines.length, 1);
    const engine = engines[0];
    assert.equal(engine.driverKind, "claude-native");
    const caps = adapterCapabilities(engine);
    assert.deepEqual(caps, {
      imageInput: true,
      mcpServers: true,
      sameTurnSteer: true,
      nativeApproval: true,
      restrictedSandbox: true,
      reasoningEffort: true,
      sessionResume: true,
      structuredOutput: true
    });

    const probe = await engine.probe?.(new AbortController().signal);
    assert.equal(probe?.ok, true);

    // 1. Test multimodal image input + --effort (ultra -> max) + --json-schema + live steer
    const session = await engine.open({
      sessionId: null,
      model: "claude-sonnet-4-6",
      policy: larkExecutionPolicy(dir, true),
      signal: new AbortController().signal,
      mcpServers: [{ name: "lark_tools", command: process.execPath, args: [], env: [] }],
      reasoningEffort: "ultra",
      jsonSchema: { type: "object" }
    });
    const stages: string[] = [];
    let toolSeen!: () => void;
    const waitTool = new Promise<void>(resolve => { toolSeen = resolve; });
    const runPromise = session.run(
      "wait-for-steer",
      new AbortController().signal,
      event => {
        if (event.type === "work") {
          stages.push(event.stage);
          toolSeen();
        }
      },
      [{ mimeType: "image/png", data: Buffer.from("fake-png").toString("base64") }]
    );
    await waitTool;
    const steerOutcome = await session.steer?.("injected-followup", new AbortController().signal);
    assert.equal(steerOutcome, "injected");
    const result = await runPromise;
    assert.equal(result.status, "completed");
    if (result.status === "completed") {
      const payload = JSON.parse(result.text) as Record<string, unknown>;
      assert.equal(payload.effort, "max");
      assert.equal(payload.hasSchema, true);
      assert.equal(payload.count, 2);
      assert.equal(payload.second, "injected-followup");
      assert.equal(payload.images, 1);
    }
    assert.equal(session.id, "claude-sess-42");
    assert.deepEqual(stages, ["read"]);
    await session.close();

    // 2. Test untrusted restricted mode with --permission-prompts host interactive approval
    const seenOps: string[] = [];
    const restrictedSession = await engine.open({
      sessionId: null,
      model: "claude-sonnet-4-6",
      policy: larkExecutionPolicy(dir, false),
      signal: new AbortController().signal,
      authorizeNative: async op => {
        seenOps.push(op.text);
        return true;
      }
    });
    const restrictedResult = await restrictedSession.run("run restricted", new AbortController().signal);
    assert.deepEqual(restrictedResult, { status: "completed", text: "approval:allow" });
    assert.equal(seenOps.length, 1);
    assert.match(seenOps[0]!, /Bash/);
    await restrictedSession.close();

    // 3. Also verify createAcpExecutionEngine + createGenericAcpDialect works cleanly.
    const generic = createAcpExecutionEngine(createGenericAcpDialect({ id: "my-acp", label: "My ACP" }), {
      launcher,
      models: []
    });
    assert.equal(generic.descriptor.label, "My ACP");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L2 universal capabilities: image staging, reasoning effort normalization, and structured output retry", async () => {
  assert.equal(normalizeReasoningEffort("ultra", ["low", "medium", "high", "max"]), "max");
  assert.equal(normalizeReasoningEffort("medium", ["low", "medium", "high"]), "medium");
  assert.equal(extractJsonObject("Leading text {\"decision\":\"manual\",\"reason\":\"ok\"} trailing"), "{\"decision\":\"manual\",\"reason\":\"ok\"}");

  const staged = stageUniversalImages([{ mimeType: "image/png", data: Buffer.from("hello").toString("base64") }]);
  assert.equal(staged.paths.length, 1);
  assert.equal(fs.existsSync(staged.paths[0]!), true);
  assert.match(staged.instruction, /L2 通用图片输入/);
  staged.cleanup();
  assert.equal(fs.existsSync(staged.paths[0]!), false);

  let attempts = 0;
  const flakyEngine: ExecutionEngine = {
    descriptor: { id: "flaky-acp", label: "Flaky ACP", models: ["m1"] },
    driverKind: "acp",
    supportsPolicy: () => true,
    async open() {
      return {
        id: "sess-1",
        async run() {
          attempts++;
          if (attempts === 1) return { status: "completed", text: "sorry not valid json" };
          return { status: "completed", text: "{\"ok\":true,\"score\":99}" };
        },
        close() {}
      };
    }
  };
  const parsed = await runStructuredOutputWithEngine(flakyEngine, {
    prompt: "return score",
    schema: { type: "object", properties: { ok: { type: "boolean" }, score: { type: "number" } } },
    parse: text => JSON.parse(text) as { ok: boolean; score: number },
    signal: new AbortController().signal
  });
  assert.equal(attempts, 2);
  assert.deepEqual(parsed, { ok: true, score: 99 });
});

test("reviewTurnWithEngine executes approval review on any engine declaring structuredOutput", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-review-engine-"));
  try {
    const mockEngine: ExecutionEngine = {
      descriptor: { id: "mock-reviewer", label: "Mock Reviewer", models: ["mock-1"] },
      driverKind: "claude-native",
      capabilities: {
        imageInput: false, mcpServers: false, sameTurnSteer: false, nativeApproval: false,
        restrictedSandbox: false, reasoningEffort: false, sessionResume: false, structuredOutput: true
      },
      supportsPolicy: () => true,
      async open() {
        return {
          id: "rev-1",
          async run() {
            return {
              status: "completed",
              text: "```json\n{\"decision\":\"approve_once\",\"reason\":\"read-only check\",\"approvedSteps\":[]}\n```"
            };
          },
          close() {}
        };
      }
    };
    const decision = await reviewTurnWithEngine(
      mockEngine,
      { messageId: 1, turnId: "t1", senderId: "ou_1", originalMessage: "查一下状态", operation: "git status", cwd: dir },
      [],
      new AbortController().signal,
      "mock-1"
    );
    assert.equal(decision.decision, "approve_once");
    assert.equal(decision.reason, "read-only check");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
