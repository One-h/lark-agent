import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cachedDiscovery } from "./topicExecutionRoutes.js";
import { createRuntime } from "./index.js";
import { parseStructuredToml } from "../../cli/src/index.js";
import { externalExecutionForMessage, hasExternalExecutionRoute, type ExecutionEngine, type LarkMessageRow } from "@lark-agent/conversation-runtime";

function mockEngine(id: string, options: { structuredOutput?: boolean; probeOk?: boolean } = {}): ExecutionEngine {
  return {
    descriptor: { id, label: `Engine ${id}`, models: [`${id}-default`, `${id}-pro`] },
    driverKind: options.structuredOutput ? "claude-native" : "acp",
    capabilities: {
      imageInput: !options.structuredOutput,
      mcpServers: true,
      sameTurnSteer: false,
      nativeApproval: false,
      restrictedSandbox: false,
      reasoningEffort: false,
      sessionResume: true,
      structuredOutput: Boolean(options.structuredOutput)
    },
    supportsPolicy: policy => policy.trustScope === "trusted",
    async probe() {
      return options.probeOk === false
        ? { ok: false, detail: "binary unreachable" }
        : { ok: true, version: "1.0.0", models: [`${id}-default`, `${id}-pro`] };
    },
    async open() {
      return {
        id: `sess-${id}`,
        async run(text) { return { status: "completed", text: `ok:${text}` }; },
        close() {}
      };
    }
  };
}

test("catalog reuses concurrent discoveries, expires after one minute and refreshes on demand", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100 });
  let calls = 0;
  const discover = cachedDiscovery(async () => ++calls);
  assert.deepEqual(await Promise.all([discover(), discover(true)]), [1, 1]);
  assert.equal(await discover(), 1);
  assert.equal(await discover(true), 2);
  t.mock.timers.tick(60_001);
  assert.equal(await discover(), 3);
});

test("GET /v1/engines and PUT /v1/engines/defaults manage unified catalog, probes and global defaults", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-unified-engines-"));
  let calls = 0;
  const dsh = mockEngine("dsh");
  const pair = '["provider","~vendor/pro"]';
  dsh.probe = async () => {
    calls++;
    return { ok: true, modelOptions: [
      { id: pair, displayName: "Pro" }, { id: pair, displayName: "Pro" }, { id: "bad id", displayName: "Invalid" }
    ] };
  };
  const runtime = createRuntime({
    databasePath: path.join(dir, "test.sqlite"),
    mode: "shadow",
    trustedSenderIds: ["ou_owner"],
    approverId: "ou_owner",
    workspaceRoot: dir,
    runtimeToken: "test-token",
    personEntityEnabled: true,
    executionEngines: [
      mockEngine("codex"),
      mockEngine("agy", { structuredOutput: false, probeOk: true }),
      mockEngine("claude", { structuredOutput: true, probeOk: false }), dsh
    ]
  });
  const headers = { authorization: "Bearer test-token" };
  try {
    // Unauthorized rejected
    assert.equal((await runtime.app.inject({ url: "/v1/engines" })).statusCode, 401);

    // Catalog includes codex + external engines with capabilities
    const initial = await runtime.app.inject({ url: "/v1/engines", headers });
    assert.equal(initial.statusCode, 200);
    const body = initial.json() as {
      defaults: {
        conversation: { engineId: string; model: string | null };
        taskWorker: { engineId: string; model: string | null };
        approvalReviewer: { engineId: string; model: string | null };
      };
      engines: Array<{ id: string; driverKind: string; available: boolean; capabilities: Record<string, boolean> }>;
    };
    assert.equal(body.defaults.conversation.engineId, "codex");
    assert.deepEqual(body.defaults.taskWorker, { engineId: "codex", model: null });
    assert.deepEqual(body.engines.map(e => e.id), ["codex", "agy", "claude", "dsh"]);
    assert.equal(body.engines[0].driverKind, "acp");
    assert.equal(body.engines[1].driverKind, "acp");
    assert.equal(body.engines[2].driverKind, "claude-native");
    assert.equal(body.engines[2].capabilities.structuredOutput, true);

    assert.equal(initial.json().engines[1].modelDiscovery, "empty");
    assert.equal(initial.json().engines[2].modelDiscovery, "unavailable");
    assert.deepEqual(initial.json().engines[3].models, [pair, "dsh-default", "dsh-pro"]);
    assert.deepEqual(initial.json().engines[3].modelOptions[0], { id: pair, displayName: "Pro" });
    const saved = await runtime.app.inject({ method: "PUT", url: "/v1/engines/defaults", headers,
      payload: { conversation: { engineId: "dsh", model: pair } } });
    assert.equal(saved.json().defaults.conversation.model, pair);
    assert.equal(calls, 1);
    dsh.probe = async () => { calls++; throw new Error("private CLI diagnostics"); };
    // Probe mode reflects live probe status
    const probed = await runtime.app.inject({ url: "/v1/engines?probe=1", headers });
    assert.equal(probed.statusCode, 200);
    const probedEngines = (probed.json() as typeof body).engines;
    assert.equal(probedEngines.find(e => e.id === "agy")?.available, true);
    assert.equal(probedEngines.find(e => e.id === "claude")?.available, false);

    assert.equal(calls, 2);
    assert.equal(probed.json().engines[3].modelDiscovery, "failed");
    assert.deepEqual(probed.json().engines[3].models, ["dsh-default", "dsh-pro"]);
    assert.ok(!probed.body.includes("private CLI diagnostics"));

    // Switch global conversation default to agy
    const updated = await runtime.app.inject({
      method: "PUT",
      url: "/v1/engines/defaults",
      headers,
      payload: { conversation: { engineId: "agy", model: "agy-pro" } }
    });
    assert.equal(updated.statusCode, 200);
    assert.deepEqual((updated.json() as typeof body).defaults.conversation, { engineId: "agy", model: "agy-pro" });

    // Unregistered engine rejected
    const missing = await runtime.app.inject({
      method: "PUT",
      url: "/v1/engines/defaults",
      headers,
      payload: { conversation: { engineId: "unknown-cli", model: null } }
    });
    assert.equal(missing.statusCode, 409);

    // Task worker accepts any registered engine (including engines without structuredOutput) and Codex explicit models
    const agyWorker = await runtime.app.inject({
      method: "PUT",
      url: "/v1/engines/defaults",
      headers,
      payload: { taskWorker: { engineId: "agy", model: "agy-pro" } }
    });
    assert.equal(agyWorker.statusCode, 200);
    assert.deepEqual((agyWorker.json() as typeof body).defaults.taskWorker, { engineId: "agy", model: "agy-pro" });

    const codexWorker = await runtime.app.inject({
      method: "PUT",
      url: "/v1/engines/defaults",
      headers,
      payload: { taskWorker: { engineId: "codex", model: "gpt-6.1-terra" } }
    });
    assert.equal(codexWorker.statusCode, 200);
    assert.deepEqual((codexWorker.json() as typeof body).defaults.taskWorker, { engineId: "codex", model: "gpt-6.1-terra" });

    const missingWorker = await runtime.app.inject({
      method: "PUT",
      url: "/v1/engines/defaults",
      headers,
      payload: { taskWorker: { engineId: "unknown-cli", model: null } }
    });
    assert.equal(missingWorker.statusCode, 409);

    // Approval reviewer rejects engine without structuredOutput
    const unsupportedReviewer = await runtime.app.inject({
      method: "PUT",
      url: "/v1/engines/defaults",
      headers,
      payload: { approvalReviewer: { engineId: "agy", model: null } }
    });
    assert.equal(unsupportedReviewer.statusCode, 409);

    // Approval reviewer accepts engine declaring structuredOutput
    const claudeReviewer = await runtime.app.inject({
      method: "PUT",
      url: "/v1/engines/defaults",
      headers,
      payload: { approvalReviewer: { engineId: "claude", model: "claude-pro" } }
    });
    assert.equal(claudeReviewer.statusCode, 200);
    assert.deepEqual((claudeReviewer.json() as typeof body).defaults.approvalReviewer, { engineId: "claude", model: "claude-pro" });

    // Person evolution rejects engine without structuredOutput and accepts one with structuredOutput
    const unsupportedEvo = await runtime.app.inject({
      method: "PUT",
      url: "/v1/engines/defaults",
      headers,
      payload: { personEvolution: { engineId: "agy", model: null } }
    });
    assert.equal(unsupportedEvo.statusCode, 409);

    const claudeEvo = await runtime.app.inject({
      method: "PUT",
      url: "/v1/engines/defaults",
      headers,
      payload: { personEvolution: { engineId: "claude", model: "claude-pro" } }
    });
    assert.equal(claudeEvo.statusCode, 200);
    assert.deepEqual((claudeEvo.json() as { defaults: { personEvolution: unknown } }).defaults.personEvolution, { engineId: "claude", model: "claude-pro" });

    // Unauthenticated POST /v1/messages is rejected for a chat inheriting an external global default
    const unauthIngest = await runtime.app.inject({
      method: "POST",
      url: "/v1/messages",
      payload: {
        event_id: "ev_unauth",
        message_id: "om_unauth",
        chat_id: "oc_global_test",
        chat_type: "group",
        sender_id: "ou_owner",
        sender_type: "user",
        message_type: "text",
        content: "unauth"
      }
    });
    assert.equal(unauthIngest.statusCode, 401);
    assert.equal(hasExternalExecutionRoute("oc_global_test", null), true);

    // A chat with no override inherits the new global default agy for both inspection and dispatch
    const ingested = await runtime.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers,
      payload: {
        event_id: "ev1",
        message_id: "om_1",
        chat_id: "oc_global_test",
        chat_type: "group",
        sender_id: "ou_owner",
        sender_type: "user",
        message_type: "text",
        mentions: [{ id: { open_id: "ou_bot" } }],
        content: "hi"
      }
    });
    assert.equal(ingested.statusCode, 200);
    const chatExec = await runtime.app.inject({ url: "/v1/chats/oc_global_test/execution", headers });
    assert.equal(chatExec.statusCode, 200);
    assert.deepEqual(chatExec.json().effective, { engineId: "agy", model: "agy-pro" });
    assert.equal(chatExec.json().override, null);

    const row1 = runtime.store.db.prepare("SELECT * FROM lark_messages WHERE message_id=?").get("om_1") as LarkMessageRow;
    const dispatchedRoute = externalExecutionForMessage({ ...row1, reply_trigger: "mention" });
    assert.equal(dispatchedRoute?.engineId, "agy");
    assert.equal(dispatchedRoute?.model, "agy-pro");
    assert.equal(dispatchedRoute?.conversation, true);
    assert.equal(row1.id > (dispatchedRoute?.afterMessageId ?? Infinity), true);

    // Queued message preserves its pre-switch inherited route when the global default changes
    runtime.store.db.prepare("UPDATE lark_messages SET codex_status='queued', reply_trigger='mention' WHERE id=?").run(row1.id);
    const switchedToClaude = await runtime.app.inject({
      method: "PUT",
      url: "/v1/engines/defaults",
      headers,
      payload: { conversation: { engineId: "claude", model: "claude-pro" } }
    });
    assert.equal(switchedToClaude.statusCode, 200);
    const row1AfterSwitch = runtime.store.db.prepare("SELECT * FROM lark_messages WHERE id=?").get(row1.id) as LarkMessageRow;
    assert.equal(externalExecutionForMessage(row1AfterSwitch)?.engineId, "agy");
    assert.equal(externalExecutionForMessage(row1AfterSwitch)?.model, "agy-pro");

    // Newly admitted message after the switch picks up the new global default claude
    const ingested2 = await runtime.app.inject({
      method: "POST",
      url: "/v1/messages",
      headers,
      payload: {
        event_id: "ev2",
        message_id: "om_2",
        chat_id: "oc_global_test",
        chat_type: "group",
        sender_id: "ou_owner",
        sender_type: "user",
        message_type: "text",
        content: "hi2"
      }
    });
    assert.equal(ingested2.statusCode, 200);
    const row2 = runtime.store.db.prepare("SELECT * FROM lark_messages WHERE message_id=?").get("om_2") as LarkMessageRow;
    const dispatchedRoute2 = externalExecutionForMessage({ ...row2, reply_trigger: "mention" });
    assert.equal(dispatchedRoute2?.engineId, "claude");
    assert.equal(dispatchedRoute2?.model, "claude-pro");
    assert.equal(row2.id > (dispatchedRoute2?.afterMessageId ?? Infinity), true);

    // Pinning that chat explicitly to Codex preserves codex override for both inspection and dispatch
    runtime.store.db.prepare("UPDATE lark_messages SET codex_status='completed' WHERE id=?").run(row1.id);
    const pinned = await runtime.app.inject({
      method: "PUT",
      url: "/v1/chats/oc_global_test/execution",
      headers,
      payload: { override: { engineId: "codex", model: null } }
    });
    assert.equal(pinned.statusCode, 200);
    assert.equal(pinned.json().effective.engineId, "codex");
    assert.equal(hasExternalExecutionRoute("oc_global_test", null), false);
    assert.equal(externalExecutionForMessage({ ...row2, reply_trigger: "mention" }).engineId, "codex");
  } finally {
    runtime.stop();
    await runtime.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseStructuredToml parses root, [defaults] and [engines.<id>] sections cleanly", () => {
  const parsed = parseStructuredToml(`
mode = "active"
port = 4780

[defaults]
conversation_engine = "agy"
conversation_model = "gemini-4-hydrogen-high"
task_worker_engine = "claude"
task_worker_model = "claude-sonnet-4-5"
approval_reviewer_engine = "claude"

[engines.agy]
driver = "acp"
dialect = "agy"
launcher = "/usr/local/bin/agy"
restricted_launcher = "/opt/lark/agy-restricted"
models = ["gemini-4-hydrogen-high", "gemini-4-neon-high"]

[engines.claude]
driver = "claude-native"
launcher = "/usr/local/bin/claude"
models = ["claude-sonnet-4-5"]
`);
  assert.equal(parsed.root.mode, "active");
  assert.equal(parsed.defaults.conversation_engine, "agy");
  assert.equal(parsed.defaults.conversation_model, "gemini-4-hydrogen-high");
  assert.equal(parsed.defaults.task_worker_engine, "claude");
  assert.equal(parsed.defaults.task_worker_model, "claude-sonnet-4-5");
  assert.equal(parsed.defaults.approval_reviewer_engine, "claude");
  assert.equal(parsed.engines.agy.driver, '"acp"');
  assert.equal(parsed.engines.claude.driver, '"claude-native"');
});
