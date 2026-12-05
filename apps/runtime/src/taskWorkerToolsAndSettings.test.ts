import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { retainedTaskMcpBearer, retainedTaskMcpContextToken } from "@lark-agent/conversation-runtime";
import { createRuntime } from "./index.js";

test("background worker lark_tools scope and task orchestration concurrency settings", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-task-worker-tools-"));
  const hostToken = "h".repeat(40);
  const runtimeToken = "r".repeat(32);
  const generation = "00000000-0000-4000-8000-000000000001";
  let activeJobId = "";
  let activeJobState: "active" | "finished" = "active";

  const runtime = createRuntime({
    databasePath: path.join(dir, "lark-agent.sqlite"),
    workspaceRoot: dir,
    runtimeToken,
    mode: "active",
    trustedSenderIds: ["ou_trusted"],
    approverId: "ou_trusted",
    taskOrchestrationEnabled: true,
    taskOrchestrationChatIds: ["oc_fixture"],
    retainedEngineHost: { socketPath: path.join(dir, "acp.sock"), token: hostToken, engineIds: ["codex", "claude"] },
    taskEngineHost: {
      supports: engine => engine === "codex" || engine === "claude",
      async call<T>(request: Record<string, unknown>): Promise<T> {
        if (request.method === "status") {
          return {
            generation,
            workspace: dir,
            engines: [{ id: "codex", models: [], trusted: true, restricted: true }]
          } as T;
        }
        if (request.method === "start") {
          activeJobId = String(request.id);
          return { started: true } as T;
        }
        if (request.method === "attach") {
          return (request.id === activeJobId
            ? { engineId: "codex", status: { state: activeJobState, sessionId: "sess-1" }, approvals: [], inputs: [] }
            : null) as T;
        }
        return { acknowledged: true } as T;
      }
    },
    textReplySender: () => ({ ok: true, messageId: "om_out", chatId: "oc_fixture", messageAt: null, messageType: "text" }),
    reactionSender: () => ({ ok: true })
  });
  t.after(async () => {
    await runtime.app.close();
    if (runtime.store.db.open) runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  runtime.store.registerCapabilities([{
    id: "lark.message.send",
    title: "Send Lark message",
    description: "Fixture host capability",
    inputSchema: { type: "object" },
    risk: "external-write"
  }]);

  // 1. Default concurrency settings & PATCH validation
  const initial = await runtime.app.inject({ method: "GET", url: "/v1/settings" });
  assert.equal(initial.statusCode, 200);
  assert.equal(initial.json().taskOrchestrationMaxGlobalConcurrency, 8);
  assert.equal(initial.json().taskOrchestrationMaxPerEngineConcurrency, 3);

  const unauth = await runtime.app.inject({
    method: "PATCH",
    url: "/v1/settings",
    payload: { taskOrchestrationMaxGlobalConcurrency: 12 }
  });
  assert.equal(unauth.statusCode, 401);

  const invalid = await runtime.app.inject({
    method: "PATCH",
    url: "/v1/settings",
    headers: { authorization: `Bearer ${runtimeToken}` },
    payload: { taskOrchestrationMaxGlobalConcurrency: 4, taskOrchestrationMaxPerEngineConcurrency: 6 }
  });
  assert.equal(invalid.statusCode, 400);

  const updated = await runtime.app.inject({
    method: "PATCH",
    url: "/v1/settings",
    headers: { authorization: `Bearer ${runtimeToken}` },
    payload: { taskOrchestrationMaxGlobalConcurrency: 12, taskOrchestrationMaxPerEngineConcurrency: 5 }
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.json().taskOrchestrationMaxGlobalConcurrency, 12);
  assert.equal(updated.json().taskOrchestrationMaxPerEngineConcurrency, 5);

  // 2. Scoped background worker MCP catalog
  const taskBearer = retainedTaskMcpBearer(hostToken);
  const catalog = await runtime.app.inject({
    method: "GET",
    url: "/v1/internal/mcp/tools",
    headers: { authorization: `Bearer ${taskBearer}` }
  });
  assert.equal(catalog.statusCode, 200);
  const toolNames = (catalog.json().tools as Array<{ name: string }>).map(tool => tool.name);
  assert.ok(toolNames.includes("lark__message__send"));
  assert.ok(!toolNames.includes("lark_task_orchestration"));
  assert.ok(!toolNames.includes("lark_conversation_execution"));

  // 3. Background worker cannot call lark_task_orchestration
  const now = new Date().toISOString();
  const inserted = runtime.store.db.prepare(`INSERT INTO lark_messages
    (message_id, chat_id, chat_type, sender_id, sender_type, direction, message_type, content, reply_trigger, codex_status, raw_json, received_at, created_at)
    VALUES ('om_in', 'oc_fixture', 'group', 'ou_trusted', 'user', 'inbound', 'text', 'do work', 'mention', 'answered', '{}', ?, ?)`).run(now, now);
  const msgId = Number(inserted.lastInsertRowid);
  const taskId = "00000000-0000-4000-8000-0000000000aa";
  activeJobId = "00000000-0000-4000-8000-0000000000bb";
  const policy = runtime.store.db.prepare("SELECT 1").get();
  assert.ok(policy);
  // Seed an active submitted worker job (foreground message already in 'answered' state).
  const spec = JSON.stringify({ action: "dispatch", goal: "do work", worker: { engine: "codex" }, constraints: [], deliverables: [], resources: [], allowReworkOnce: false });
  const crypto = await import("node:crypto");
  const expectedPolicy = crypto.createHash("sha256").update(JSON.stringify([dir, "ou_trusted", true, true])).digest("hex");
  runtime.store.db.prepare(`INSERT INTO lark_orchestration_tasks
    (id, message_id, chat_id, sender_id, trusted, policy, spec, status) VALUES (?,?,?,?,1,?,?,'running')`)
    .run(taskId, msgId, "oc_fixture", "ou_trusted", expectedPolicy, spec);
  runtime.store.db.prepare(`INSERT INTO lark_orchestration_jobs
    (id, task_id, source_id, kind, route, prompt, state, generation, workspace)
    VALUES (?,?,?,'worker','{"engine":"codex"}','do work','submitted',?,?)`)
    .run(activeJobId, taskId, msgId, generation, dir);

  const workerToken = retainedTaskMcpContextToken(hostToken, generation, activeJobId);
  const blockedRecursion = await runtime.app.inject({
    method: "POST",
    url: "/v1/internal/mcp/tools/call",
    headers: { authorization: `Bearer ${taskBearer}` },
    payload: { tool: "lark_task_orchestration", contextToken: workerToken, input: { action: "list" } }
  });
  assert.equal(blockedRecursion.statusCode, 403);

  // When job is no longer submitted, token is rejected with 409.
  activeJobState = "finished";
  runtime.store.db.prepare("UPDATE lark_orchestration_jobs SET state='completed' WHERE id=?").run(activeJobId);
  const staleCall = await runtime.app.inject({
    method: "POST",
    url: "/v1/internal/mcp/tools/call",
    headers: { authorization: `Bearer ${taskBearer}` },
    payload: { tool: "lark__message__send", contextToken: workerToken, input: {} }
  });
  assert.equal(staleCall.statusCode, 409);
});
