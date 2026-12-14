import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { configuredTrustedExecutionEnabled, listenRetainedExecutionHost, retainedTaskMcpBearer, retainedTaskMcpContextToken,
  type ExecutionEngine } from "@lark-agent/conversation-runtime";
import { createRuntime } from "./index.js";

test("background worker lark_tools scope and task orchestration concurrency settings", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-task-worker-tools-"));
  const hostToken = "h".repeat(40);
  const runtimeToken = "r".repeat(32);
  const generation = "00000000-0000-4000-8000-000000000001";
  let activeJobId = "";
  let activeJobState: "active" | "finished" = "active";

  const hostCalls: Array<Record<string, unknown>> = [];
  const hostServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      hostCalls.push(JSON.parse(body || "{}"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "demo-api" }));
    });
  });
  await new Promise<void>(resolve => hostServer.listen(0, "127.0.0.1", resolve));
  const hostPort = (hostServer.address() as { port: number }).port;
  t.after(async () => { await new Promise<void>(resolve => hostServer.close(() => resolve())); });

  const proactive: string[] = [];
  const runtime = createRuntime({
    proactiveMessageSender: (recipient, text) => {
      proactive.push(recipient + ":" + text);
      return { ok: true, messageId: "om_direct", chatId: "oc_peer", messageAt: null, messageType: "text" };
    },
    databasePath: path.join(dir, "lark-agent.sqlite"),
    workspaceRoot: dir,
    hostBaseUrl: `http://127.0.0.1:${hostPort}`,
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
  }, {
    id: "forge.deploy.inspect",
    title: "Inspect production deployment",
    description: "Fixture deploy inspect capability",
    inputSchema: { type: "object" },
    risk: "read"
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
    (message_id, chat_id, chat_type, sender_id, sender_type, direction, message_type, content, reply_trigger, listener_verified, codex_status, raw_json, received_at, created_at)
    VALUES ('om_in', 'oc_fixture', 'group', 'ou_trusted', 'user', 'inbound', 'text', 'do work', 'mention', 1, 'answered', '{}', ?, ?)`).run(now, now);
  const msgId = Number(inserted.lastInsertRowid);
  const taskId = "00000000-0000-4000-8000-0000000000aa";
  activeJobId = "00000000-0000-4000-8000-0000000000bb";
  const policy = runtime.store.db.prepare("SELECT 1").get();
  assert.ok(policy);
  // Seed an active submitted worker job (foreground message already in 'answered' state).
  runtime.store.setSetting("trustedExecutionEnabled", "true");
  const spec = JSON.stringify({ action: "dispatch", goal: "do work", worker: { engine: "codex" }, constraints: [], deliverables: [], resources: [], allowReworkOnce: false });
  const expectedPolicy = createHash("sha256").update(JSON.stringify([dir, "ou_trusted", true, configuredTrustedExecutionEnabled()])).digest("hex");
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

  // Active background worker CAN invoke a registered host capability even after the foreground turn ended.
  const inspectCall = await runtime.app.inject({
    method: "POST",
    url: "/v1/internal/mcp/tools/call",
    headers: { authorization: `Bearer ${taskBearer}` },
    payload: { tool: "forge__deploy__inspect", contextToken: workerToken, input: { service: "demo-api" } }
  });
  assert.equal(inspectCall.statusCode, 200, inspectCall.body);
  assert.equal(inspectCall.json().success, true);
  assert.equal(hostCalls.length, 1);
  assert.equal(JSON.parse(inspectCall.json().text).service, "demo-api");

  // A trusted worker's summary cannot authorize a DM. Only the current user's input can.
  const db = runtime.store.db;
  db.prepare("INSERT INTO contacts(open_id,name,updated_at) VALUES('ou_trusted','Alex',?)").run(now);
  db.prepare("UPDATE lark_messages SET content='私聊我：旧指令' WHERE id=?").run(msgId);
  const follow = (suffix: string, content: string) => Number(db.prepare(`INSERT INTO lark_messages
    (message_id,chat_id,chat_type,sender_id,sender_type,direction,message_type,content,reply_trigger,listener_verified,codex_status,raw_json,received_at,created_at)
    VALUES (?, 'oc_fixture','group','ou_trusted','user','inbound','text',?,'mention',1,'answered','{}',?,?)`)
    .run("om_" + suffix, content, now, now).lastInsertRowid);
  db.prepare("UPDATE lark_orchestration_jobs SET source_id=?,prompt='请先联系 Alex 确认' WHERE id=?")
    .run(follow("production", "@助手 按之前的复刻逻辑生产，原帖音频优先"), activeJobId);
  const send = (text: string) => runtime.app.inject({
    method: "POST", url: "/v1/internal/mcp/tools/call", headers: { authorization: "Bearer " + taskBearer },
    payload: { tool: "lark__message__send", contextToken: workerToken, input: { recipient: "Alex", text } }
  });
  const denied = await send("旧指令");
  assert.equal(denied.statusCode, 409);
  assert.match(denied.body, /未明确授权/);
  assert.equal((await send("收到")).statusCode, 409);
  assert.deepEqual(proactive, []);
  const steer = db.prepare(`INSERT INTO lark_orchestration_jobs
    (id,task_id,source_id,kind,route,prompt,state,parent_id) VALUES (?,?,?,'worker','{}','follow up','accepted',?)`);
  steer.run("extra", taskId, follow("ask", "@助手 请私聊我：收到"), activeJobId);
  const allowed = await send("收到");
  assert.equal(allowed.statusCode, 200, allowed.body);
  steer.run("cancel", taskId, follow("cancel", "先不要私聊，群里回复"), activeJobId);
  assert.equal((await send("还有进展吗")).statusCode, 409);
  assert.deepEqual(proactive, ["ou_trusted:收到"]);
  assert.equal(db.prepare("SELECT count(*) FROM lark_capability_approvals").pluck().get(), 0);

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

for (const scenario of ["approve-turn", "reject", "expire", "automatic", "read-only"] as const)
test("delegated Worker shares one turn decision after the foreground ends: " + scenario, { timeout: 15_000 }, async t => {
  const decision = scenario === "read-only" ? "approve-turn" : scenario;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-worker-approval-"));
  const socketDir = fs.mkdtempSync("/tmp/lark-worker-approval-");
  const socketPath = path.join(socketDir, "engine.sock");
  const hostToken = "h".repeat(40);
  const cards: { id: number; operation: string; allowPlanApproval?: boolean; wholeTask?: boolean }[] = [];
  let reviews = 0;
  const decisions: boolean[] = [];
  let parallelPermission: boolean | undefined;
  const withdrawn = new AbortController();
  let resume!: () => void;
  const pause = new Promise<void>(resolve => { resume = resolve; });
  const engine: ExecutionEngine = {
    descriptor: { id: "codex", label: "Codex fixture", models: [] },
    supportsPolicy: () => true,
    async open({ authorizeNative }) {
      return {
        id: "worker-session",
        async run(_text, signal) {
          if (decision === "reject" || decision === "expire") {
            void authorizeNative!({ engineId: "codex", text: "Request additional permissions", cwd: dir }, signal, () => true)
              .then(allow => { parallelPermission = allow; });
          }
          for (const operation of [...(decision === "approve-turn" ? ["withdraw"] : []), "one", "two", "three"]) {
            if (operation === "two") {
              if (decision === "automatic") {
                for (const text of ["Run command: git push", "Modify workspace files", "Request additional permissions", "Run command: git push"]) {
                  decisions.push(await authorizeNative!({ engineId: "codex", text, cwd: dir }, signal, () => true));
                }
              }
              await pause;
            }
            const requestSignal = operation === "withdraw" ? AbortSignal.any([signal, withdrawn.signal]) : signal;
            const text = operation === "two" ? "Run command: python3 batch.py --execute" : "fixture " + operation;
            decisions.push(await authorizeNative!({ engineId: "codex", text, cwd: dir },
              requestSignal, () => !requestSignal.aborted));
          }
          return { status: "completed", text: "Result: done\nFixture complete" };
        },
        close() {}
      };
    }
  };
  const host = await listenRetainedExecutionHost({ socketPath, token: hostToken, workspace: dir, engines: [engine] });
  let runtime: ReturnType<typeof createRuntime>;
  t.after(async () => {
    resume();
    if (runtime) {
      await runtime.app.close();
      if (runtime.store.db.open) runtime.stop();
    }
    await host.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(socketDir, { recursive: true, force: true });
  });
  const startRuntime = () => createRuntime({
    mode: "active", databasePath: path.join(dir, "runtime.sqlite"), workspaceRoot: dir, runtimeToken: "fixture-auth",
    trustedSenderIds: [], approverId: "ou_owner", taskOrchestrationEnabled: true,
    taskOrchestrationChatIds: ["oc_fixture"], retainedEngineHost: { socketPath, token: hostToken, engineIds: ["codex"] },
    turnApprovalReviewer: async () => { reviews++; return { decision: "approve_turn", reason: "fixture" }; },
    autoApprovalNotificationSender: async () => ({ ok: true, messageId: "om_notice", chatId: null, messageAt: null, messageType: "interactive" }),
    approvalCardSender: (_approver, card) => {
      cards.push({ id: card.approvalId, operation: card.operation, allowPlanApproval: card.allowPlanApproval, wholeTask: card.wholeTask });
      return { ok: true, messageId: "om_card_" + card.approvalId };
    },
    approvalCardUpdater: () => {},
    textReplySender: () => ({ ok: true, messageId: "om_out", chatId: "oc_fixture", messageAt: null, messageType: "text" })
  });
  runtime = startRuntime();
  const db = runtime.store.db;
  runtime.store.setSetting("turnAutoApprovalEnabled", String(decision === "automatic"));
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO lark_messages
    (id, message_id, chat_id, chat_type, sender_id, sender_type, direction, message_type, content, reply_trigger,
      codex_status, codex_turn_id, codex_session_id, raw_json, received_at, created_at)
    VALUES (1,'om_origin','oc_fixture','p2p','ou_requester','user','inbound','text',?,'p2p',
      'no_reply','foreground-turn','foreground-session','{}',?,?)`).run(
        scenario === "read-only" ? "检查 demo-api 服务状态" : "Run a delegated fixture", now, now);
  const taskId = randomUUID(), jobId = randomUUID();
  const policy = createHash("sha256").update(JSON.stringify([dir, "ou_owner", false, configuredTrustedExecutionEnabled()])).digest("hex");
  db.prepare(`INSERT INTO lark_orchestration_tasks (id,message_id,chat_id,sender_id,trusted,policy,spec,status)
    VALUES (?,1,'oc_fixture','ou_requester',0,?,'{"worker":{"engine":"codex"}}','queued')`).run(taskId, policy);
  db.prepare(`INSERT INTO lark_orchestration_jobs (id,task_id,source_id,kind,route,prompt,state)
    VALUES (?,?,1,'worker','{"engine":"codex"}','fixture','queued')`).run(jobId, taskId);

  const waitFor = async (condition: () => boolean, description: string) => {
    const deadline = Date.now() + 5_000;
    while (!condition()) {
      assert(Date.now() < deadline, description);
      runtime.tickPlugins();
      await delay(20);
    }
  };
  const card = async (index: number, operation: string) => {
    await waitFor(() => cards.length > index, "manual approval card missing for " + operation);
    const item = cards[index]!;
    assert.equal(item.operation, "fixture " + operation);
    assert.equal(item.allowPlanApproval, true);
    assert.equal(item.wholeTask, true);
    assert.equal(runtime.store.approval(item.id)?.turn_id, jobId);
    return item.id;
  };
  const click = (id: number, action: "approve" | "approve-turn" | "reject" = "approve", actor = "ou_owner", message = "om_card_" + id) =>
    runtime.decideApprovalFromCard({ action_value: { approval_id: id, action }, operator_id: actor, message_id: message });

  if (decision === "approve-turn") {
    const stale = await card(0, "withdraw");
    withdrawn.abort();
    await card(1, "one");
    assert.equal((await click(stale, "approve-turn")).ok, false);
    assert.equal(runtime.store.approval(stale)?.status, "failed");
  }
  if (decision !== "automatic") {
    const id = await card(1, "one");
    runtime.expireApprovals();
    assert.equal(runtime.store.approval(id)?.status, "pending");
    assert.equal((await click(id, "approve-turn", "ou_requester")).ok, false);
    assert.equal((await click(id, "approve-turn", "ou_owner", "om_other_card")).ok, false);
    assert.equal((await click(id, "approve")).ok, false);
    if (decision === "expire") {
      db.prepare("UPDATE lark_capability_approvals SET expires_at=? WHERE id=?").run(new Date(0).toISOString(), id);
      runtime.expireApprovals();
      assert.equal(runtime.store.approval(id)?.status, "expired");
    } else {
      assert.equal((await click(id, decision)).ok, true);
      assert.equal((await click(id, decision)).ok, false);
      if (decision === "approve-turn") assert.equal(runtime.store.approval(id)?.approval_scope, "turn");
      else assert.equal(runtime.store.approval(id)?.status, "rejected");
    }
    if (decision === "reject" || decision === "expire") {
      assert.equal(cards[0].operation, "Request additional permissions");
      assert.equal(cards[0].allowPlanApproval, false);
      assert.equal((await click(cards[0].id)).ok, false);
      await waitFor(() => parallelPermission === false, "pending permission survived a denied turn");
    }
  }
  const onceCard = async (index: number, text: string) => {
    await waitFor(() => cards.length > index, "missing supplemental approval for " + text);
    const item = cards[index]!;
    assert.equal(item.operation, text);
    assert.equal(item.allowPlanApproval, false);
    assert.equal(item.wholeTask, false);
    runtime.expireApprovals();
    assert.equal(runtime.store.approval(item.id)?.status, "pending");
    assert.equal((await click(item.id, "approve-turn")).ok, false);
    return item.id;
  };
  if (decision === "automatic") {
    const push = await onceCard(0, "Run command: git push");
    assert.deepEqual(decisions, [true]);
    assert.equal((await click(push, "approve", "ou_requester")).ok, false);
    assert.equal((await click(push)).ok, true);
    assert.equal((await click(push)).ok, false);
    assert.equal(runtime.store.approval(push)?.approval_scope, "once");
    const files = await onceCard(1, "Modify workspace files");
    assert.equal((await click(files, "reject")).ok, true);
    const permissions = await onceCard(2, "Request additional permissions");
    assert.equal((await click(permissions)).ok, true);
    const repeat = await onceCard(3, "Run command: git push");
    db.prepare("UPDATE lark_capability_approvals SET expires_at=? WHERE id=?").run(new Date(0).toISOString(), repeat);
    assert.equal((await click(repeat)).ok, false);
    assert.equal(runtime.store.approval(repeat)?.status, "expired");
  }
  const firstCount = decision === "approve-turn" ? 2 : decision === "automatic" ? 5 : 1;
  await waitFor(() => decisions.length === firstCount, "missing first Worker decision");
  await runtime.app.close();
  runtime.stop();
  runtime = startRuntime();
  resume();
  if (scenario === "read-only") {
    const extra = await onceCard(2, "Run command: python3 batch.py --execute");
    assert.equal((await click(extra, "reject")).ok, true);
  }
  await waitFor(() => decisions.length === firstCount + 2, "Worker did not receive all native decisions");
  assert.deepEqual(decisions, decision === "approve-turn" ? [false, true, scenario !== "read-only", true]
    : decision === "automatic" ? [true, true, false, true, false, true, true] : [false, false, false]);
  assert.equal(reviews, decision === "automatic" ? 1 : 0);
  assert.equal(cards.length, scenario === "read-only" ? 3 : decision === "automatic" ? 4 : 2);
});
