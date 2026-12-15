import { drainLarkDeliveries } from "@lark-agent/conversation-runtime";
import { acpFixture } from "./acpFixture.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { claimLarkCodexReply, stageTaskProgressReply, type LarkMessageRow, config, configuredTrustedExecutionEnabled, enqueueLarkCodexReply, retryPendingLarkMediaReplies, retryPendingLarkTextReplies, saveConversationPersona, updateConversationExecutionSettings, uploadLarkStickers, type ExecutionEngine } from "@lark-agent/conversation-runtime";
import { larkAgentToolsMcpServer } from "../../../packages/conversation-runtime/src/codexRuntime.js";
import { createRuntime } from "./index.js";
import { buildCapabilityApprovalCard, buildCapabilityApprovalResultCard } from "@lark-agent/adapter-lark-cli";

async function waitFor<T>(check: () => T | undefined | false): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    assert(Date.now() < deadline, "fixture did not reach the expected state");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const auth = { authorization: "Bearer fixture-host-token" };
const capableIds = ["forge.deploy.inspect", "forge.deploy.production", "forge.gitea.review-pr", "forge.gitea.triage-issue", "forge.todo.create"];
const catalog = capableIds.map((id, i) => ({ id, title: id, description: id,
  inputSchema: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
  risk: i === 0 ? "read" : i === 1 ? "external-write" : "local-write" }));

test("an opted-in restricted engine gets the shared MCP catalog and loses access when its turn ends", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-shared-external-"));
  let configName: string | undefined, prompt: string | undefined, steered: string | undefined, finish!: () => void;
  const host = Fastify();
  let writes = 0;
  host.post("/api/lark-agent/capabilities/forge.deploy.production", async () => ({ applied: ++writes }));
  const hostUrl = await host.listen({ host: "127.0.0.1", port: 0 });
  const cards: number[] = [];
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const engine: ExecutionEngine = { descriptor: { id: "fixture", label: "Fixture", models: [] }, supportsLarkMcp: true,
    supportsPolicy: policy => policy.trustScope === "untrusted", async open({ mcpServers }) {
      configName = mcpServers?.[0]?.name;
      return { id: "fixture-session", close() {},
        async run(text, signal) {
          prompt = text;
          await Promise.race([hold, new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))]);
          return signal.aborted ? { status: "cancelled" } : { status: "completed", text: "Fixture complete" };
        },
        async steer(text) {
          if (text.includes("Ambiguous follow-up")) throw new Error("fixture acknowledgement unavailable");
          steered = text; return "injected";
        } };
    } };
  const app = createRuntime({ databasePath: path.join(root, "test.sqlite"), mode: "active", workspaceRoot: root, trustedSenderIds: ["ou_owner"],
    runtimeToken: "fixture-host-token", approverId: "ou_owner", executionEngines: [engine], hostBaseUrl: hostUrl,
    approvalCardSender: (_id, card) => { cards.push(card.approvalId); return { ok: true, messageId: "om_fixture_card" }; },
    approvalCardUpdater: () => {},
    textReplySender: () => ({ ok: true, messageId: "om_reply", chatId: "oc_fixture", messageAt: null, messageType: "text" }) });
  try {
    const now = new Date().toISOString();
    assert.equal((await app.app.inject({ method: "POST", url: "/v1/capabilities/register", headers: auth,
      payload: { capabilities: [catalog[1]] } })).statusCode, 200);
    const insert = app.store.db.prepare(`INSERT INTO lark_messages(id,message_id,chat_id,chat_type,thread_id,sender_id,sender_type,message_type,content,mentioned,reply_trigger,reply_status,codex_status,raw_json,received_at,created_at)
      VALUES(?,?,'oc_fixture','group','omt_fixture','ou_owner','user','text','Fixture request',1,'mention','skipped','skipped','{}',?,?)`);
    insert.run(1, "om_first", now, now);
    assert.equal(updateConversationExecutionSettings("oc_fixture", { engineId: "fixture", model: null }), "ok");
    saveConversationPersona("oc_fixture", { mode: "custom", name: "Fixture", instructions: "Use the configured fixture persona." });
    insert.run(2, "om_second", now, now);
    assert.equal(enqueueLarkCodexReply(2), true);
    const text = await waitFor(() => prompt);
    assert.equal(configName, "lark_tools");
    assert.match(text, /Use the configured fixture persona/);
    const token = text.match(/context_token=([A-Za-z0-9_-]{32})/)?.[1];
    const secret = larkAgentToolsMcpServer()?.env.find(e => e.name === "LARK_AGENT_MCP_TOKEN")?.value;
    assert(token && secret);
    const call = (tool: string, input: unknown, contextToken = token) =>
      app.app.inject({ method: "POST", url: "/v1/internal/mcp/tools/call", headers: { authorization: `Bearer ${secret}` },
        payload: { tool, contextToken, input } });
    const submit = (contextToken = token, repo = "demo-api") => call("lark_approval_plan", { goal: "Fixture deploy", impact: "Modify one fixture only",
      steps: [{ intent: "Deploy demo", effect: "remote-write", kind: "capability", operation: "forge.deploy.production: " + JSON.stringify({ repo }), cwd: null }] }, contextToken);
    assert.equal((await submit()).statusCode, 200);
    const first = call("forge__deploy__production", { repo: "demo-api" });
    const firstCard = await waitFor(() => cards[0]);
    assert.equal(writes, 0);
    const approve = (id: number) => app.app.inject({ method: "POST", url: `/v1/approvals/${id}/approve-turn`, headers: auth });
    assert.equal((await approve(firstCard)).statusCode, 200);
    assert.equal((await first).statusCode, 200);
    const pending = call("forge__deploy__production", { repo: "other-fixture" });
    assert.equal((await pending).statusCode, 409);
    assert.equal(cards.length, 1);
    insert.run(3, "om_followup", now, now);
    assert.equal(enqueueLarkCodexReply(3), true);
    await waitFor(() => app.store.db.prepare("SELECT codex_turn_id FROM lark_messages WHERE id=3").pluck().get() || undefined);
    const nextToken = steered?.match(/context_token=([A-Za-z0-9_-]{32})/)?.[1];
    assert(nextToken && nextToken !== token);
    assert.equal((await approve(firstCard)).statusCode, 409);
    assert.equal(writes, 1);
    assert.equal((await submit()).statusCode, 409);
    assert.equal((await submit(nextToken, "third-fixture")).statusCode, 200);
    const ambiguous = call("forge__deploy__production", { repo: "third-fixture" }, nextToken);
    const thirdCard = await waitFor(() => cards[1]);
    insert.run(4, "om_ambiguous", now, now);
    app.store.db.prepare("UPDATE lark_messages SET content='Ambiguous follow-up' WHERE id=4").run();
    assert.equal(enqueueLarkCodexReply(4), true);
    await waitFor(() => app.store.db.prepare("SELECT 1 FROM lark_messages WHERE id=4 AND codex_status='failed'").get());
    assert.equal((await approve(thirdCard)).statusCode, 409);
    assert.equal((await ambiguous).statusCode, 409);
    assert.equal(writes, 1);
    assert.equal((await submit(nextToken)).statusCode, 409);
  } finally { finish(); await app.app.close(); app.stop(); await host.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

for (const mode of ["manual", "automatic", "rejected", "disabled", "other-workspace", "different-target", "within", "beyond", "denied-follow-up"]) {
  test("ACP first read and Worker delegation share only the matching turn decision: " + mode, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-turn-dispatch-"));
    const other = path.join(root, "another");
    const goal = "只读测算并交付复测计划，本轮不创建生产任务。";
    const followUp = ["different-target", "within", "beyond", "denied-follow-up"].includes(mode);
    const needsCard = mode === "beyond" || mode === "different-target";
    const taskId = randomUUID();
    const rejected = mode === "rejected" || mode === "denied-follow-up";
    let comparedIntent: string | undefined;
    const cards: string[] = [], receipts: string[] = [];
    let reviews = 0, starts = 0, approvalId = 0, prompt = "", allowed: boolean | undefined;
    const answers = new Map<string, boolean>();
    let finish!: () => void;
    const hold = new Promise<void>(resolve => { finish = resolve; });
    const engine: ExecutionEngine = {
      descriptor: { id: "agy", label: "Fixture", models: [] },
      supportsLarkMcp: true, supportsNativeApproval: true, supportsPolicy: () => true,
      async open({ authorizeNative }) {
        return { id: "fixture-session", close() {}, async run(text, signal) {
          prompt = text;
          allowed = await authorizeNative!({ engineId: "agy", cwd: root,
            text: 'acp.agy.read_file: {"Path":"/Users/example/private/SKILL.md"}' }, signal, () => true).catch(() => false);
          await hold;
          return { status: "completed", text: "Done" };
        } };
      }
    };
    const workerEngine = mode === "automatic" ? "agy" : "claude";
    const engines = [{ id: workerEngine, models: [], restricted: true, trusted: true }];
    const runtime = createRuntime({ databasePath: path.join(root, "test.sqlite"), mode: "active", workspaceRoot: root,
      trustedSenderIds: [], approverId: "ou_owner", runtimeToken: "fixture-host-token", executionEngines: [engine],
      taskOrchestrationEnabled: true, taskOrchestrationChatIds: ["oc_fixture"],
      taskEngineHost: { supports: () => true, async call<T>(request: Record<string, unknown>) {
        if (request.method === "status") return { generation: "fixture-gen", workspace: root, engines,
          taskWorkspaces: [{ cwd: other, engines }] } as T;
        if (request.method === "start") { starts++; return {} as T; }
        if (request.method === "attach") {
          const id = "op-" + answers.size;
          const operation = mode === "automatic" ? (answers.size === 7
            ? 'acp.agy.run_command: {"CommandLine":"DROP TABLE secret_table"}'
            : 'acp.agy.write_file: {"Content":"禁止执行 DROP TABLE 和 kubectl apply","Path":"plan.md","Overwrite":false}')
            : answers.size === 7 ? "Request additional permissions" : 'acp.claude.run_command: {"command":"ls ' + id + '"}';
          if (mode === "automatic" && answers.size === 8)
            return { engineId: workerEngine, status: { state: "finished", sessionId: "worker", result: { status: "completed", text: "" } }, approvals: [] } as T;
          return { engineId: workerEngine, status: { state: "active", sessionId: "worker" },
            approvals: answers.size >= 8 ? [] : [{ id, operation: {
              engineId: workerEngine, cwd: mode === "other-workspace" ? other : root, text: operation } }] } as T;
        }
        if (request.method === "answerApproval") {
          answers.set(String(request.requestId), request.allow === true);
          return { accepted: true } as T;
        }
        return null as T;
      } },
      turnApprovalReviewer: async input => {
        reviews++;
        if (input.operation.startsWith("Delegate task:") && followUp) {
          comparedIntent = input.delegatedTurnIntent;
          const payload = JSON.parse(input.operation.slice("Delegate task: ".length));
          const covered = payload.taskId === taskId && payload.authorizedTask.goal === "复测计划" && payload.requestedAddition === "只读核对数量后交付复测计划";
          return { decision: covered ? "approve_turn" : "manual", taskIntent: goal, reason: "Compare addition" };
        }
        return { decision: mode === "automatic" || input.operation.startsWith("Delegate task:") ? "approve_turn" : "manual",
          taskIntent: goal, reason: "Fixture decision" };
      },
      approvalCardSender: (_id, card) => {
        approvalId = card.approvalId;
        cards.push(JSON.stringify(buildCapabilityApprovalCard(card)));
        return { ok: true, messageId: "om_approval" };
      },
      approvalCardUpdater: (_id, card) => { receipts.push(JSON.stringify(buildCapabilityApprovalResultCard(card))); },
      autoApprovalNotificationSender: async () => ({ ok: true, messageId: "om_notice", chatId: null, messageAt: null, messageType: "interactive" }),
      textReplySender: () => ({ ok: true, messageId: "om_out", chatId: "oc_fixture", messageAt: null, messageType: "text" }),
      reactionSender: () => ({ ok: true }) });
    try {
      const db = runtime.store.db;
      const now = new Date().toISOString();
      if (mode !== "disabled") await runtime.app.inject({ method: "PATCH", url: "/v1/settings", headers: auth, payload: { turnAutoApprovalEnabled: true } });
      const insert = db.prepare("INSERT INTO lark_messages(id,message_id,chat_id,chat_type,thread_id,sender_id,sender_type,message_type,"
        + "content,mentioned,reply_trigger,reply_status,codex_status,raw_json,received_at,created_at) VALUES(?,?,'oc_fixture','group','omt_fixture',"
        + "'ou_requester','user','text','跑复测技能，给我生产计划，之后再生产',1,'mention','skipped','skipped','{}',?,?)");
      insert.run(1, "om_seed", now, now);
      assert.equal(updateConversationExecutionSettings("oc_fixture", { engineId: "agy", model: null }), "ok");
      insert.run(2, "om_request", now, now);
      assert.equal(enqueueLarkCodexReply(2), true);
      if (mode !== "automatic") {
        await waitFor(() => cards[0]);
        const action = rejected ? "reject" : "approve-turn";
        assert.equal((await runtime.app.inject({ method: "POST", headers: auth, url: "/v1/approvals/" + approvalId + "/" + action })).statusCode, 200);
        for (const text of [cards[0], receipts[0]]) {
          assert.ok(text.includes("整轮任务意图：" + (mode === "disabled" ? "跑复测技能" : goal)));
          assert.match(text, /当前操作：读取技能说明（只读）/);
          assert.doesNotMatch(text, /未提供意图|private|Path/);
        }
      }
      await waitFor(() => allowed !== undefined);
      assert.equal(allowed, !rejected);
      const token = prompt.match(/context_token=([A-Za-z0-9_-]{32})/)?.[1];
      const secret = larkAgentToolsMcpServer()?.env.find(e => e.name === "LARK_AGENT_MCP_TOKEN")?.value;
      assert(token && secret);
      if (followUp) {
        const task = taskId;
        const policy = createHash("sha256").update(JSON.stringify([root, "ou_owner", false, configuredTrustedExecutionEnabled()])).digest("hex");
        db.prepare(`INSERT INTO lark_orchestration_tasks(id,message_id,chat_id,sender_id,trusted,policy,spec,status)
          VALUES(?,1,'oc_fixture','ou_requester',0,?,?,'running')`).run(task, policy, JSON.stringify({
            goal: mode === "different-target" ? "其他项目" : "复测计划", worker: { engine: workerEngine } }));
        const addition = mode === "different-target" ? goal : mode === "beyond" ? "测算后立即创建生产任务" : "只读核对数量后交付复测计划";
        const pending = runtime.app.inject({ method: "POST", url: "/v1/internal/mcp/tools/call",
          headers: { authorization: "Bearer " + secret }, payload: { tool: "lark_task_orchestration", contextToken: token,
            input: { action: "follow_up", taskId: task, text: addition, expandsScope: true, expectedRevision: 1 } } });
        if (needsCard) {
          await waitFor(() => cards[1]);
          assert.match(cards[1], /补充委托任务范围/);
          await runtime.app.inject({ method: "POST", headers: auth, url: "/v1/approvals/" + approvalId + "/reject" });
        }
        const response = await pending;
        const denied = rejected || needsCard;
        assert.equal(JSON.parse(response.json().text).status, denied ? "rejected" : "approved");
        assert.equal(cards.length, needsCard ? 2 : 1);
        assert.equal(comparedIntent, rejected ? undefined : goal);
        assert.equal(reviews, comparedIntent ? 2 : 1);
        const job = db.prepare("SELECT id FROM lark_orchestration_jobs WHERE source_id=2").pluck().get();
        if (denied) assert.equal(job, undefined);
        else {
          assert.ok(job);
          const record = JSON.parse(db.prepare("SELECT approval FROM lark_orchestration_contracts WHERE task_id=? AND revision=2").pluck().get(task) as string);
          assert.equal(record.turnGrant, "manual");
          assert.equal(record.jobId, job);
        }
        return;
      }
      const response = await runtime.app.inject({ method: "POST", url: "/v1/internal/mcp/tools/call",
        headers: { authorization: "Bearer " + secret }, payload: { tool: "lark_task_orchestration", contextToken: token,
          input: { action: "dispatch", worker: { engine: workerEngine }, workspace: mode === "other-workspace" ? other : root,
            delivery: "worker_only", goal } } });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(JSON.parse(response.json().text).status, mode === "rejected" ? "rejected" : "approved");
      assert.equal(cards.length, mode === "automatic" ? 0 : 1);
      assert.equal(reviews, mode === "disabled" ? 0 : mode === "other-workspace" ? 2 : 1);
      assert.equal(db.prepare("SELECT COUNT(*) FROM lark_turn_auto_reviews").pluck().get(), reviews);
      assert.equal(db.prepare("SELECT COUNT(*) FROM lark_delivery_outbox WHERE kind='auto-approval'").pluck().get(),
        mode === "automatic" || mode === "other-workspace" ? 1 : 0);
      if (mode !== "rejected") {
        runtime.tickPlugins();
        await waitFor(() => starts > 0);
        finish();
        await waitFor(() => db.prepare("SELECT 1 FROM lark_messages WHERE id=2 AND codex_status NOT IN ('queued','running')").get());
        const cardCount = mode === "automatic" ? 1 : 2;
        await waitFor(() => { runtime.tickPlugins(); return cards.length === cardCount; });
        assert.equal(answers.size, 7);
        assert.match(cards.at(-1)!, /委托任务追加审批/);
        assert.doesNotMatch(cards.at(-1)!, /approve-turn|secret_table/);
        const action = mode === "automatic" ? "reject" : "approve";
        assert.equal((await runtime.app.inject({ method: "POST", headers: auth, url: "/v1/approvals/" + approvalId + "/" + action })).statusCode, 200);
        await waitFor(() => { runtime.tickPlugins(); return answers.size === 8; });
        assert.deepEqual([...answers.values()], [...Array(7).fill(true), action === "approve"]);
        if (mode === "automatic") {
          const body = await waitFor(() => {
            runtime.tickPlugins();
            return db.prepare("SELECT body FROM lark_orchestration_outbox WHERE id IN (SELECT id FROM lark_orchestration_jobs)").pluck().get() as string;
          });
          assert.match(body, /执行命令时审批人明确拒绝/);
          assert.doesNotMatch(body, /secret_table|DROP TABLE|系统策略拦截/);
        }
        assert.equal(cards.length, cardCount);
        assert.equal(reviews, mode === "disabled" ? 0 : mode === "other-workspace" ? 2 : 1);
      }
      assert.equal(starts, mode === "rejected" ? 0 : 1);
      if (mode === "automatic") {
        const payload = db.prepare("SELECT payload FROM lark_delivery_outbox WHERE kind='auto-approval'").pluck().get() as string;
        assert.equal(JSON.parse(payload).card.taskIntent, goal);
      }
      if (mode !== "disabled") {
        assert.equal(db.prepare("SELECT operation_intent FROM lark_turn_auto_reviews ORDER BY id LIMIT 1").pluck().get(), "整轮任务意图：" + goal);
      }
    } finally { finish(); await runtime.app.close(); runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test("delegation MCP uses the source identity and does not start before the original approval", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-delegation-mcp-"));
  let prompt: string | undefined, finish!: () => void;
  const cards: number[] = [];
  const starts: unknown[] = [];
  let afterDispatch!: () => Promise<boolean>;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const engine: ExecutionEngine = {
    descriptor: { id: "fixture", label: "Fixture", models: [] }, supportsLarkMcp: true, supportsNativeApproval: true, supportsPolicy: () => true,
    async open({ authorizeNative }) { return { id: "fixture-session", close() {}, async run(text, signal) {
      afterDispatch = () => authorizeNative!({ engineId: "fixture", text: "read fixture", cwd: root }, signal, () => true);
      prompt = text; await hold; return { status: "completed", text: "Request registered." };
    } }; }
  };
  const runtime = createRuntime({ databasePath: path.join(root, "test.sqlite"), mode: "active", workspaceRoot: root,
    trustedSenderIds: ["ou_owner"], approverId: "ou_owner", runtimeToken: "fixture-host-token",
    executionEngines: [engine], taskOrchestrationEnabled: true,
    taskOrchestrationChatIds: ["oc_other"],
    taskEngineHost: { supports: id => id === "claude", async call<T>(request: Record<string, unknown>) {
      if (request.method === "status") return { generation: "fixture-gen", workspace: root,
        engines: [{ id: "claude", models: [], restricted: true, trusted: true }] } as T;
      if (request.method === "start") { starts.push(request); return {} as T; }
      return null as T;
    } },
    approvalCardSender: (_id, card) => { cards.push(card.approvalId); return { ok: true, messageId: "om_task_card" }; },
    approvalCardUpdater: () => {},
    textReplySender: () => ({ ok: true, messageId: "om_task_reply", chatId: "oc_fixture", messageAt: null, messageType: "text" }),
    reactionSender: () => ({ok:true}) });
  try {
    const now = new Date().toISOString();
    const insert = runtime.store.db.prepare(`INSERT INTO lark_messages(id,message_id,chat_id,chat_type,thread_id,sender_id,sender_type,message_type,
      content,mentioned,reply_trigger,reply_status,codex_status,raw_json,received_at,created_at)
      VALUES(?,?,'oc_fixture','group','omt_fixture','ou_requester','user','text','Ask Claude to research the fixture',
      1,'mention','skipped','skipped','{}',?,?)`);
    insert.run(1, "om_seed", now, now);
    assert.equal(updateConversationExecutionSettings("oc_fixture", { engineId: "fixture", model: null }), "ok");
    insert.run(2, "om_task", now, now);
    assert.equal(enqueueLarkCodexReply(2), true);
    const text = await waitFor(() => prompt);
    const token = text.match(/context_token=([A-Za-z0-9_-]{32})/)?.[1];
    const secret = larkAgentToolsMcpServer()?.env.find(e => e.name === "LARK_AGENT_MCP_TOKEN")?.value;
    assert(token && secret);
    const headers = { authorization: `Bearer ${secret}` };
    const catalog = await runtime.app.inject({ url: "/v1/internal/mcp/tools", headers });
    const taskTool = catalog.json().tools.find((tool: { name: string }) => tool.name === "lark_task_orchestration");
    assert.match(taskTool?.description ?? "", /优先在原任务范围内下派/);
    assert.match(taskTool.description, /用户指定执行引擎、模型或要求不下派时，按用户要求处理/);
    assert.match(taskTool.description, /uncertain.*禁止 follow_up/);
    assert.match(taskTool.description, /独立只读核查/);
    const payload = { tool: "lark_task_orchestration", contextToken: token,
      input: { action: "dispatch", goal: "Research the fixture", worker: { engine: "claude" } } };
    const list = () => runtime.app.inject({ method: "POST", url: "/v1/internal/mcp/tools/call", headers,
      payload: { ...payload, input: { action: "list" } } });
    const switchGlobal = (enabled: boolean, authHeaders = auth) => runtime.app.inject({ method: "PATCH",
      url: "/v1/settings", headers: authHeaders, payload: { taskOrchestrationGlobalEnabled: enabled } });
    const settings = (await runtime.app.inject("/v1/settings")).json();
    assert.equal(settings.taskOrchestrationEnabled, true);
    assert.equal(settings.taskOrchestrationGlobalEnabled, false);
    assert.equal((await list()).statusCode, 409);
    assert.equal((await switchGlobal(true, headers)).statusCode, 401);
    assert.equal((await switchGlobal(true)).json().taskOrchestrationGlobalEnabled, true);
    assert.equal((await list()).statusCode, 200);
    config.groupPrivacyEnforced = true;
    try { assert.equal((await list()).statusCode, 409); }
    finally { config.groupPrivacyEnforced = false; }
    const call = runtime.app.inject({ method: "POST", url: "/v1/internal/mcp/tools/call", headers, payload });
    const approval = await waitFor(() => cards[0]);
    // An independent, verified progress request can finish while the write card is still pending.
    insert.run(3, "om_progress", now, now);
    const db = runtime.store.db;
    const query = () => db.prepare("SELECT * FROM lark_messages WHERE id=3").get() as LarkMessageRow;
    db.prepare("UPDATE lark_messages SET content='@助手 最新进度',reply_to_message_id='om_task' WHERE id=3").run();
    assert.equal(claimLarkCodexReply(3), true);
    assert.equal(stageTaskProgressReply(query()), undefined);
    db.prepare("UPDATE lark_messages SET listener_verified=1,reply_to_message_id='om_other' WHERE id=3").run();
    assert.equal(stageTaskProgressReply(query()), undefined);
    db.prepare("UPDATE lark_messages SET reply_to_message_id='om_task',content='继续执行' WHERE id=3").run();
    assert.equal(stageTaskProgressReply(query()), undefined);
    db.prepare("UPDATE lark_messages SET content='@助手 最新进度' WHERE id=3").run();
    const afterCommit = db.transaction(() => stageTaskProgressReply(query()))();
    assert.ok(afterCommit);
    assert.equal(query().reply_status, "pending");
    await afterCommit();
    assert.equal(query().reply_status, "sent");
    assert.match(String(query().codex_reply), /等待授权/);
    assert.equal(runtime.store.approval(approval)?.status, "pending");
    assert.equal(cards.length, 1);
    runtime.tickPlugins();
    assert.equal(starts.length, 0);
    assert.equal((await runtime.app.inject({ method: "POST", url: "/v1/approvals/" + approval + "/approve", headers: auth })).statusCode, 409);
    assert.equal((await runtime.app.inject({ method: "POST", url: `/v1/approvals/${approval}/approve-turn`, headers: auth })).statusCode, 200);
    assert.equal(JSON.parse((await call).json().text).status, "approved");
    assert.equal(await afterDispatch(), true);
    runtime.tickPlugins();
    await waitFor(() => starts[0]);
    assert.equal(cards.length, 1);
    assert.equal(starts.length, 1);
    assert.equal((starts[0] as { trusted?: boolean }).trusted, false);
    assert.equal((await switchGlobal(false)).json().taskOrchestrationGlobalEnabled, false);
    const denied = await list();
    assert.equal(denied.statusCode, 409);
    assert.equal(denied.json().diagnostic.reason, "task_access_denied");
  } finally { finish(); await runtime.app.close(); runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("external sticker MCP delivers only the current selection after final text", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-external-stickers-"));
  const mediaLog = path.join(root, "media.log");
  fs.writeFileSync(path.join(root, "lark-cli"), `#!${process.execPath}
const fs=require("node:fs");
if(process.argv.includes("--image"))fs.appendFileSync(${JSON.stringify(mediaLog)},process.argv[process.argv.indexOf("--message-id")+1]+"\\n");
`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${root}:${oldPath ?? ""}`;
  type OpenOptions = Parameters<ExecutionEngine["open"]>[0];
  type Outcome = Awaited<ReturnType<Awaited<ReturnType<ExecutionEngine["open"]>>["run"]>>;
  let servers: OpenOptions["mcpServers"], prompt = "", steered = "", finish: ((outcome: Outcome) => void) | undefined;
  const engine: ExecutionEngine = {
    descriptor: { id: "fixture", label: "Fixture", models: [] }, supportsLarkMcp: true, supportsPolicy: () => true,
    async open(options) {
      servers = options.mcpServers;
      return { id: "fixture-session", close() {}, async run(text) {
        prompt = text;
        return new Promise<Outcome>(resolve => { finish = resolve; });
      }, async steer(text) { steered = text; return "injected"; } };
    }
  };
  let failText = true;
  const app = createRuntime({ databasePath: path.join(root, "test.sqlite"), mode: "active", workspaceRoot: root, trustedSenderIds: [],
    runtimeToken: "fixture-host-token", executionEngines: [engine],
    textReplySender: () => failText ? { ok: false, error: "fixture text failure" }
      : { ok: true, messageId: "om_reply", chatId: "oc_fixture", messageAt: null, messageType: "text" } });
  const client = new Client({ name: "fixture-stickers", version: "1" });
  try {
    config.larkAgentRuntimeUrl = await app.app.listen({ host: "127.0.0.1", port: 0 });
    const [sticker] = uploadLarkStickers([{ name: "得意", tags: ["得意"], fileName: "image.png", mimeType: "image/png",
      dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL4WQAAAABJRU5ErkJggg==" }]);
    const now = new Date().toISOString();
    const insert = app.store.db.prepare(`INSERT INTO lark_messages(id,message_id,chat_id,chat_type,sender_id,sender_type,message_type,content,mentioned,reply_trigger,reply_status,codex_status,raw_json,received_at,created_at)
      VALUES(?,?,'oc_fixture','p2p','ou_sender','user','text','Fixture request',1,'p2p','skipped','skipped','{}',?,?)`);
    const add = (id: number) => insert.run(id, `om_source${id}`, now, now);
    const row = (id: number) => app.store.db.prepare("SELECT codex_status, codex_reply, codex_turn_id FROM lark_messages WHERE id=?").get(id) as
      { codex_status: string; codex_reply: string | null; codex_turn_id: string | null };
    const sent = () => app.store.db.prepare("SELECT lark_message_id FROM sticker_sends").pluck().all();
    const tokenIn = (text: string) => text.match(/context_token=([A-Za-z0-9_-]{32})/)![1];
    add(1);
    assert.equal(updateConversationExecutionSettings("oc_fixture", { engineId: "fixture", model: null }), "ok");
    const start = async (id: number) => {
      finish = undefined;
      add(id);
      assert.equal(enqueueLarkCodexReply(id), true);
      await waitFor(() => finish);
      return tokenIn(prompt);
    };
    app.store.setSetting("conversation.stickerUsageMode:oc_fixture", "always");
    const first = await start(2);
    assert.match(prompt, /表情包（每次回复）/);
    const descriptor = servers?.find(server => server.name === "lark_stickers");
    assert(descriptor);
    assert(!descriptor.env.some(item => item.name === "LARK_AGENT_RUNTIME_TOKEN"));
    await client.connect(new StdioClientTransport({ command: descriptor.command, args: descriptor.args,
      env: Object.fromEntries(descriptor.env.map(item => [item.name, item.value])) }));
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ["attach_files", "history_images_open", "history_images_search", "owner_assist_decision", "search", "select"]);
    const search = (token: string) => client.callTool({ name: "search", arguments: { context_token: token, query: "得意" } });
    const select = (token: string) => client.callTool({ name: "select", arguments: { context_token: token, sticker_id: sticker.id } });
    assert.equal((await select(first)).isError, true);
    assert.notEqual((await search(first)).isError, true);
    assert.notEqual((await select(first)).isError, true);
    assert.deepEqual(sent(), []);
    finish!({ status: "completed", text: "**Final**" });
    await waitFor(() => row(2).codex_status === "answered");
    await drainLarkDeliveries();
    assert.equal(row(2).codex_reply, "**Final**");
    assert.deepEqual(sent(), []);
    assert.equal(app.store.db.prepare("SELECT status FROM lark_delivery_outbox WHERE lark_message_id=2 AND kind='media'").pluck().get(), "pending");
    assert.equal((await search(first)).isError, true);
    failText = false;
    app.store.db.prepare("UPDATE lark_messages SET reply_next_attempt_at='1970-01-01' WHERE id=2").run();
    await retryPendingLarkTextReplies();
    app.store.db.prepare("UPDATE lark_delivery_outbox SET next_attempt_at='1970-01-01' WHERE lark_message_id=2").run();
    await retryPendingLarkMediaReplies();
    await retryPendingLarkMediaReplies();
    assert.deepEqual(sent(), [2]);
    assert.equal(fs.readFileSync(mediaLog, "utf8"), "om_source2\n");

    const directive = `<lark-sticker>{"id":"${sticker.id}"}</lark-sticker>`;
    const next = await start(10);
    await search(next); await select(next);
    add(20);
    assert.equal(enqueueLarkCodexReply(20), true);
    await waitFor(() => row(20).codex_turn_id || undefined);
    assert.notEqual(tokenIn(steered), next);
    assert.equal((await select(next)).isError, true);
    assert.equal((await select(tokenIn(steered))).isError, true);
    finish!({ status: "completed", text: `Follow-up ${directive}` });
    await waitFor(() => row(20).codex_status === "answered");
    await drainLarkDeliveries();
    assert.equal(row(10).codex_status, "no_reply");
    assert.equal(row(20).codex_reply, "Follow-up");

    for (const [id, result, expected] of [
      [30, { status: "completed", text: "<lark-no-reply/>" }, "no_reply"],
      [40, { status: "cancelled" }, "failed"]
    ] as const) {
      const token = await start(id);
      assert.notEqual((await search(token)).isError, true);
      assert.notEqual((await select(token)).isError, true);
      finish!(result);
      await waitFor(() => row(id).codex_status === expected);
      await drainLarkDeliveries();
    }
    const disabled = await start(50);
    assert.notEqual((await search(disabled)).isError, true);
    assert.notEqual((await select(disabled)).isError, true);
    app.store.setSetting("conversation.stickerUsageMode:oc_fixture", "off");
    assert.equal((await search(disabled)).isError, true);
    finish!({ status: "completed", text: `Off ${directive}` });
    await waitFor(() => row(50).codex_status === "answered");
    await drainLarkDeliveries();
    assert.equal(row(50).codex_reply, "Off");
    assert.deepEqual(sent(), [2]);
  } finally {
    finish?.({ status: "cancelled" });
    await client.close();
    await app.app.close(); app.stop();
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("lark_topic_enrollment is owner-only, topic-scoped, honors global switch and turn lifetime", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-topic-enroll-mcp-"));
  const acp=acpFixture();
  const app = createRuntime({executionEngines:[acp.engine], databasePath: path.join(root, "test.sqlite"), mode: "active", workspaceRoot: root,
    trustedSenderIds: ["ou_owner", "ou_other_trusted"], runtimeToken: "fixture-host-token", approverId: "ou_owner",
    textReplySender: () => ({ ok: true, messageId: "om_reply", chatId: "oc_group", messageAt: null, messageType: "text" }) });
  const client = new Client({ name: "topic-enroll-fixture", version: "1.0.0" });
  try {
    app.store.setSetting("trustedExecutionEnabled", "true");
    const runtimeUrl = await app.app.listen({ host: "127.0.0.1", port: 0 });
    config.larkAgentRuntimeUrl = runtimeUrl;
    const server = larkAgentToolsMcpServer();
    assert(server);
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args,
      env: { ...Object.fromEntries(server.env.map(x => [x.name, x.value])), LARK_AGENT_RUNTIME_URL: runtimeUrl } }));
    const call = (input: unknown, token: string) => client.callTool({ name: "lark_topic_enrollment", arguments: { context_token: token, input } });
    const startTurn = async (senderId: string, threadId: string | null, verified: number) => {
      const now = new Date().toISOString();
      const id = Number(app.store.db.prepare(`INSERT INTO lark_messages(message_id,chat_id,chat_type,thread_id,sender_id,sender_type,message_type,content,mentioned,reply_trigger,listener_verified,reply_status,codex_status,raw_json,received_at,created_at)
        VALUES(?,'oc_group','group',?,?,'user','text','topic test',1,'mention',?,'skipped','failed','{}',?,?)`)
        .run(`om_${Math.random().toString(36).slice(2)}`, threadId, senderId, verified, now, now).lastInsertRowid);
      assert.equal(enqueueLarkCodexReply(id), true);
      const getRow = () => app.store.db.prepare("SELECT codex_session_id,codex_turn_id,codex_task_dir,codex_status FROM lark_messages WHERE id=?").get(id) as
        { codex_session_id: string | null; codex_turn_id: string | null; codex_task_dir: string | null; codex_status: string };
      await waitFor(() => Boolean(getRow().codex_turn_id && getRow().codex_task_dir));
      const row = getRow();
      const token = fs.readFileSync(path.join(row.codex_task_dir!, "prompt.md"), "utf8").match(/context_token=([A-Za-z0-9_-]{32})/)?.[1];
      assert(token);
      return { id, row, token, finish: async () => { acp.finish(row.codex_session_id!,"done"); await waitFor(() => getRow().codex_status === "answered"); } };
    };

    // 1. Trusted non-owner is rejected even in a verified topic turn.
    const nonOwner = await startTurn("ou_other_trusted", "omt_topic", 1);
    assert.equal((await call({ action: "get" }, nonOwner.token)).isError, true);
    assert.equal((await call({ action: "join" }, nonOwner.token)).isError, true);
    await nonOwner.finish();

    // 2. Owner in group outside a topic: get reports threadId=null, join is rejected.
    const outside = await startTurn("ou_owner", null, 1);
    app.store.setSetting("topicNativeModeEnabled", "true");
    const outsideGet = await call({ action: "get" }, outside.token);
    assert.notEqual(outsideGet.isError, true, JSON.stringify(outsideGet.content));
    assert.deepEqual(JSON.parse((outsideGet.content as Array<{ text: string }>)[0].text),
      { chatId: "oc_group", threadId: null, globalEnabled: true, enrolled: false });
    assert.equal((await call({ action: "join" }, outside.token)).isError, true);
    await outside.finish();

    // 3. Owner in group topic: requires listener_verified, respects global switch, preflight, join, leave, and turn end.
    app.store.setSetting("topicNativeModeEnabled", "false");
    const owner = await startTurn("ou_owner", "omt_topic", 0);
    assert.equal((await call({ action: "get" }, owner.token)).isError, true, "listener_verified is required");
    app.store.db.prepare("UPDATE lark_messages SET listener_verified=1 WHERE id=?").run(owner.id);
    const disabledGet = await call({ action: "get" }, owner.token);
    assert.notEqual(disabledGet.isError, true);
    assert.deepEqual(JSON.parse((disabledGet.content as Array<{ text: string }>)[0].text),
      { chatId: "oc_group", threadId: "omt_topic", globalEnabled: false, enrolled: false });
    assert.equal((await call({ action: "join" }, owner.token)).isError, true);

    app.store.setSetting("topicNativeModeEnabled", "true");
    assert.equal(JSON.parse(((await call({ action: "get" }, owner.token)).content as Array<{ text: string }>)[0].text).enrolled, false);

    assert.equal((await call({ action: "join", threadId: "omt_other" }, owner.token)).isError, true);
    const joined = await call({ action: "join" }, owner.token);
    assert.notEqual(joined.isError, true, JSON.stringify(joined.content));
    assert.deepEqual(JSON.parse((joined.content as Array<{ text: string }>)[0].text),
      { chatId: "oc_group", threadId: "omt_topic", globalEnabled: true, enrolled: true, action: "join" });
    assert.equal(JSON.parse(((await call({ action: "get" }, owner.token)).content as Array<{ text: string }>)[0].text).enrolled, true);

    const left = await call({ action: "leave" }, owner.token);
    assert.notEqual(left.isError, true, JSON.stringify(left.content));
    assert.deepEqual(JSON.parse((left.content as Array<{ text: string }>)[0].text),
      { chatId: "oc_group", threadId: "omt_topic", globalEnabled: true, enrolled: false, action: "leave" });
    await owner.finish();
    assert.equal((await call({ action: "join" }, owner.token)).isError, true);
  } finally {
    await client.close(); await app.app.close(); app.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a newer result retires a pending expansion and replaces stale foreground progress before delivery", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-task-update-"));
  let prompt = "", release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const sent: string[] = [], cards: number[] = [];
  const engine: ExecutionEngine = {
    descriptor: { id: "fixture", label: "Fixture", models: [] }, supportsLarkMcp: true, supportsPolicy: () => true,
    async open() { return { id: "fixture-session", close() {}, async run(text) {
      prompt = text; await held; return { status: "completed", text: "仍然入队 0 条" };
    } }; }
  };
  const runtime = createRuntime({ databasePath: path.join(root, "test.sqlite"), mode: "active", workspaceRoot: root,
    trustedSenderIds: ["ou_owner"], approverId: "ou_owner", runtimeToken: "fixture-host-token",
    executionEngines: [engine], taskOrchestrationEnabled: true, taskOrchestrationChatIds: ["oc_fixture"],
    taskEngineHost: { supports: () => true, async call<T>() { return null as T; } },
    approvalCardSender: (_id, card) => { cards.push(card.approvalId); return { ok: true, messageId: "om_task_card" }; },
    approvalCardUpdater: () => {},
    textReplySender: (_id, text) => { sent.push(text); return { ok: true, messageId: "om_reply", chatId: "oc_fixture", messageAt: null, messageType: "text" }; },
    reactionSender: () => ({ ok: true }) });
  try {
    const db = runtime.store.db, now = new Date().toISOString(), task = randomUUID(), job = randomUUID();
    const insert = db.prepare(`INSERT INTO lark_messages(id,message_id,chat_id,chat_type,sender_id,sender_type,message_type,
      content,mentioned,reply_trigger,reply_status,codex_status,raw_json,received_at,created_at)
      VALUES(?,?,'oc_fixture','group','ou_requester','user','text',?,1,'mention','skipped','skipped','{}',?,?)`);
    insert.run(1, "om_first", "开始处理", now, now);
    assert.equal(updateConversationExecutionSettings("oc_fixture", { engineId: "fixture", model: null }), "ok");
    insert.run(2, "om_next", "查明原因并处理", now, now);
    const policy = createHash("sha256").update(JSON.stringify([root, "ou_owner", false, configuredTrustedExecutionEnabled()])).digest("hex");
    db.prepare(`INSERT INTO lark_orchestration_tasks(id,message_id,chat_id,sender_id,trusted,policy,spec,status)
      VALUES(?,1,'oc_fixture','ou_requester',0,?,?,'running')`).run(task, policy, JSON.stringify({ worker: { engine: "claude" } }));
    assert.equal(enqueueLarkCodexReply(2), true);
    const token = (await waitFor(() => prompt || undefined)).match(/context_token=([A-Za-z0-9_-]{32})/)?.[1];
    const secret = larkAgentToolsMcpServer()?.env.find(e => e.name === "LARK_AGENT_MCP_TOKEN")?.value;
    assert(token && secret);
    const pending = runtime.app.inject({ method: "POST", url: "/v1/internal/mcp/tools/call",
      headers: { authorization: "Bearer " + secret }, payload: { tool: "lark_task_orchestration", contextToken: token,
        input: { action: "follow_up", taskId: task, text: "核查后补交", expandsScope: true, expectedRevision: 1 } } });
    const approval = await waitFor(() => cards[0]);
    db.prepare(`INSERT INTO lark_orchestration_jobs(id,task_id,source_id,kind,route,prompt,state,result)
      VALUES(?,?,1,'worker','{}','fixture','completed','Result: blocked')`).run(job, task);
    db.prepare("UPDATE lark_orchestration_tasks SET current_result=?,status='blocked',task_revision=2 WHERE id=?").run(job, task);
    db.prepare(`INSERT INTO lark_orchestration_outbox(id,task_id,reply_source_id,body,state,receipt,attempted_at)
      VALUES(?,?,1,'已入队 656 条，另有缺口','sent','om_report',?)`).run(job, task, now);
    runtime.expireApprovals();
    assert.equal(runtime.store.approval(approval)?.status, "failed");
    assert.equal(JSON.parse((await pending).json().text).status, "failed");
    release();
    const answer = await waitFor(() => sent[0]);
    assert.match(answer, /未追加执行[\s\S]*656 条/);
    assert.doesNotMatch(answer, /入队 0 条/);
    assert.equal(db.prepare("SELECT COUNT(*) FROM lark_orchestration_jobs").pluck().get(), 1);
  } finally {
    release(); await runtime.app.close(); runtime.stop(); fs.rmSync(root, { recursive: true, force: true });
  }
});
