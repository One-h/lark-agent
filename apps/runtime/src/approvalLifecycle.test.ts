import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { createRuntime, capabilityApprovalAction, type RuntimeConfig } from "./index.js";
import { config, notifyLarkTurnEnded, postHostJson } from "@lark-agent/conversation-runtime";
import { buildLarkExecutionApprovalCard, buildLarkExecutionApprovalResultCard, formatCapabilityApprovalOperation, type CapabilityApprovalCardInput } from "@lark-agent/adapter-lark-cli";

async function until(predicate: () => boolean) {
  const end = Date.now() + 10_000;
  while (!predicate()) { assert.ok(Date.now() < end, "fixture did not settle"); await new Promise(resolve => setTimeout(resolve, 10)); }
}

async function fixture(reviewer?: RuntimeConfig["turnApprovalReviewer"], native = false, wholeTaskAutoApproval?: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-approval-lifecycle-"));
  const host = Fastify(); let writes = 0; let hostBarrier: Promise<void> | null = null;
  host.post("/api/lark-agent/capabilities/:id", async () => { writes++; await hostBarrier; return { call: writes }; });
  await host.listen({ host: "127.0.0.1", port: 0 });
  const hostAddress = host.server.address(); assert(hostAddress && typeof hostAddress !== "string");
  const cards: CapabilityApprovalCardInput[] = [];
  const updates: Array<Parameters<NonNullable<RuntimeConfig["approvalCardUpdater"]>>[1]> = [];
  const runtime = createRuntime({ databasePath: path.join(root, "agent.sqlite"), workspaceRoot: root, mode: "shadow", runtimeToken: "fixture-token",
    approverId: "ou_owner", trustedSenderIds: [], hostBaseUrl: `http://127.0.0.1:${hostAddress.port}`, turnApprovalReviewer: reviewer, wholeTaskAutoApproval,
    turnActivityProbe: native ? undefined : async () => true,
    textReplySender: () => ({ ok: true, messageId: "om_reply", chatId: "oc_private", messageAt: null, messageType: "text" }),
    reactionSender: () => ({ ok: true }), approvalCardSender: (_recipient, card) => { cards.push(card); return { ok: true, messageId: `om_card_${card.approvalId}` }; },
    approvalCardUpdater: (_id, value) => { updates.push(value); } });
  runtime.store.registerCapabilities([{ id: "forge.deploy.production", title: "生产发布", description: "fixture deployment", inputSchema: {}, risk: "external-write" }]);
  await runtime.app.listen({ host: "127.0.0.1", port: 0 });
  const address = runtime.app.server.address(); assert(address && typeof address !== "string");
  config.larkAgentRuntimeUrl = `http://127.0.0.1:${address.port}`;
  const seed = (status = "running", turn = "turn-one") => {
    const now = new Date().toISOString();
    runtime.store.db.prepare(`INSERT INTO lark_messages
      (id,message_id,chat_id,chat_type,sender_id,sender_type,content,message_type,mentioned,codex_status,codex_turn_id,codex_session_id,raw_json,received_at,created_at)
      VALUES (1,'om_request','oc_private','p2p','ou_requester','user','部署 demo-api','text',1,?,?,NULL,'{}',?,?)`).run(status, turn, now, now);
  };
  const invoke = (revision = "aaaaaaa", signal?: AbortSignal) => postHostJson(`http://127.0.0.1:${address.port}/v1/internal/capabilities/forge.deploy.production/execute`, {
    input: { repo: "demo-api", apps: ["demo-api"], expectedRevision: revision },
    context: { larkMessageId: 1, chatId: "oc_private", trustScope: "untrusted", turnId: "turn-one" }
  }, { authorization: "Bearer fixture-token" }, signal);
  const decide = (id: number, decision = "approve-turn") => runtime.app.inject({ method: "POST", url: `/v1/approvals/${id}/${decision}`, headers: { authorization: "Bearer fixture-token" } });
  return { root, runtime, host, cards, updates, seed, invoke, decide, writes: () => writes,
    holdHost() { let release!: () => void; hostBarrier = new Promise<void>(resolve => { release = resolve; }); return release; },
    row: () => runtime.store.db.prepare("SELECT * FROM lark_messages WHERE id=1").get() as any,
    async close() { await runtime.app.close(); runtime.stop(); await host.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

test("native and capability cards share actions, fields and truthful once/turn terminal labels", () => {
  const details = { requester: "Example", originalMessage: "export", operation: "/bin/zsh -lc " + "creator-row ".repeat(300),
    cwd: "/workspace", reason: "新建飞书表格并写入核对后的名单", taskContext: "previous task" };
  for (const target of [{ approvalToken: "native-token" }, { approvalId: 10 }]) {
    const card = buildLarkExecutionApprovalCard({ ...details, ...target });
    const text = JSON.stringify(card);
    assert.match(text, /Lark Agent 执行授权/); assert.match(text, /允许本次/); assert.match(text, /允许当前任务/); assert.match(text, /任务背景/);
    assert.match(text, /approve-turn/);
    assert.match(text, /执行意图：新建飞书表格并写入核对后的名单/);
    assert.doesNotMatch(text, /creator-row|\/bin\/zsh|\/workspace/);
    assert.ok(text.indexOf("执行意图") < text.indexOf("原始消息"));
  }
  const once = JSON.stringify(buildLarkExecutionApprovalResultCard({ ...details, status: "approved", approvalScope: "once", decidedAt: new Date().toISOString() }));
  assert.match(once, /已允许本次/); assert.doesNotMatch(once, /已允许当前任务/); assert.match(once, /不代表执行成功/);
  assert.match(once, /执行意图/); assert.doesNotMatch(once, /creator-row|\/bin\/zsh|\/workspace/);
  const batch = JSON.stringify(buildLarkExecutionApprovalCard({ ...details, approvalToken: "fixture",
    operationCount: 4, operationIntents: ["第一项", null, "第三项", "第四项"] }));
  assert.match(batch, /执行意图（4 项）/);
  assert.match(batch, /2\. 未提供意图/);
  assert.match(batch, /其余 1 项请在本地审批记录核对/);
  assert.doesNotMatch(batch, /第四项|creator-row/);
  assert.equal(capabilityApprovalAction({ action_value: { approval_id: 1, action: "approve" } }), null);
  assert.deepEqual(capabilityApprovalAction({ action_value: { approval_id: 1, action: "approve-turn" }, operator_id: "ou_owner", message_id: "om_card_1" }),
    { id: 1, decision: "approve-turn", actorId: "ou_owner", messageId: "om_card_1" });
  const operation = formatCapabilityApprovalOperation('发布: {"repo":"demo-api","apps":["demo-api"],"expectedRevision":"abcdef0","execute":false}');
  assert.match(operation, /仓库：demo-api/); assert.match(operation, /目标版本：abcdef0/); assert.doesNotMatch(operation, /execute/);
});

test("ordinary manual cards reject single-call approval and reuse the same turn grant", async () => {
  const f = await fixture();
  try {
    f.seed();
    const first = f.invoke(); await until(() => f.cards.length === 1);
    assert.equal((await f.runtime.app.inject({ method: "POST", url: `/v1/approvals/${f.cards[0].approvalId}/approve` })).statusCode, 401);
    assert.equal((await f.runtime.decideApprovalFromCard({ action_value: { approval_id: f.cards[0].approvalId, action: "approve-turn" }, operator_id: "ou_other", message_id: "om_card_1" })).ok, false);
    assert.equal((await f.runtime.decideApprovalFromCard({ action_value: { approval_id: f.cards[0].approvalId, action: "approve-turn" }, operator_id: "ou_owner", message_id: "om_wrong" })).ok, false);
    assert.equal(f.writes(), 0);
    assert.equal((await f.decide(f.cards[0].approvalId, "approve")).statusCode, 409);
    assert.equal(f.writes(), 0);
    assert.equal((await f.decide(f.cards[0].approvalId, "approve-turn")).statusCode, 200);
    assert.equal((await first).status, 200);
    assert.equal(f.runtime.store.approval(f.cards[0].approvalId)?.approval_scope, "turn");
    assert.equal((await f.decide(f.cards[0].approvalId, "approve-turn")).statusCode, 409);
    assert.equal((await f.invoke()).status, 200);
    assert.equal(f.cards.length, 1);
    assert.equal(f.writes(), 1);
    f.runtime.store.db.prepare("UPDATE lark_messages SET codex_turn_id='other-turn' WHERE id=1").run();
    assert.equal((await f.invoke("ddddddd")).status, 409); assert.equal(f.writes(), 1);
    const history = (await f.runtime.app.inject({ method: "GET", url: "/v1/approval-history?kind=manual", headers: { authorization: "Bearer fixture-token" } })).json();
    assert.ok(history.items.some((row: any) => row.kind === "capability" && row.scope === "turn"));
  } finally { await f.close(); }
});

test("ordinary groups retain capability approval while privacy-enabled groups cannot invoke host tools", async () => {
  const f = await fixture();
  try {
    f.seed();
    f.runtime.store.db.prepare("UPDATE lark_messages SET chat_type='group' WHERE id=1").run();
    const pending = f.invoke();
    await until(() => f.cards.length === 1);
    assert.equal(f.writes(), 0);
    assert.equal((await f.decide(f.cards[0].approvalId)).statusCode, 200);
    assert.equal((await pending).status, 200);
    assert.equal(f.writes(), 1);
    f.runtime.store.db.prepare("UPDATE lark_messages SET codex_status='answered' WHERE id=1").run();
    assert.equal((await f.runtime.app.inject({ method: "PATCH", url: "/v1/group-privacy", headers: { authorization: "Bearer fixture-token" }, payload: { enabled: true } })).statusCode, 200);
    f.runtime.store.db.prepare("UPDATE lark_messages SET codex_status='running' WHERE id=1").run();
    const blocked = await f.invoke("bbbbbbb");
    assert.equal(blocked.status, 409);
    assert.match(blocked.body, /群聊隐私/);
    assert.equal(f.cards.length, 1);
    assert.equal(f.writes(), 1);
  } finally { await f.close(); }
});

test("terminal turns, replacement turns and expired cards cannot start deployment on a late click", async () => {
  for (const reason of ["completed", "replaced", "expired", "identity-changed"]) {
    const f = await fixture();
    try {
      f.seed(); const pending = f.invoke(); await until(() => f.cards.length === 1);
      const id = f.cards[0].approvalId;
      if (reason === "completed") { f.runtime.store.db.prepare("UPDATE lark_messages SET codex_status='answered' WHERE id=1").run(); notifyLarkTurnEnded(f.runtime.store.db, "turn-one"); }
      if (reason === "replaced") f.runtime.store.db.prepare("UPDATE lark_messages SET codex_turn_id='replacement' WHERE id=1").run();
      if (reason === "expired") f.runtime.store.db.prepare("UPDATE lark_capability_approvals SET expires_at='2000-01-01' WHERE id=?").run(id);
      if (reason === "identity-changed") f.runtime.store.db.prepare("UPDATE lark_messages SET sender_id='ou_changed' WHERE id=1").run();
      assert.equal((await f.decide(id)).statusCode, 409);
      const result = await pending;
      assert.equal(result.status, 409); assert.equal(f.writes(), 0);
      if (reason === "expired") {
        assert.equal(JSON.parse(result.body).approvalStatus, "expired");
        assert.match(JSON.parse(result.body).error, /超时.*未收到审批人的决定/);
      }
      assert.ok(["failed", "expired"].includes(f.runtime.store.approval(id)!.status));
      assert.equal((await f.decide(id, "approve-turn")).statusCode, 409);
    } finally { await f.close(); }
  }
});

test("client disconnect cancels the approval promise even when its native message remains running", async () => {
  const f = await fixture();
  try {
    f.seed(); const controller = new AbortController(); const pending = f.invoke("aaaaaaa", controller.signal); void pending.catch(() => {});
    await until(() => f.cards.length === 1); controller.abort();
    await assert.rejects(pending);
    await until(() => f.runtime.store.approval(f.cards[0].approvalId)?.status === "failed");
    assert.equal(f.row().codex_status, "running");
    assert.equal((await f.decide(f.cards[0].approvalId)).statusCode, 409); assert.equal(f.writes(), 0);
  } finally { await f.close(); }
});

test("automatic intent approval cannot be reused by another requester in the same turn", async () => {
  let reviews = 0;
  const f = await fixture(async () => { reviews++; return { decision: "approve_turn", reason: "fixture" }; });
  try {
    f.seed();
    f.runtime.store.setSetting("turnAutoApprovalEnabled", "true");
    assert.equal((await f.invoke()).status, 200);
    assert.equal(f.writes(), 1);
    const now = new Date().toISOString();
    f.runtime.store.db.prepare(`INSERT INTO lark_messages
      (id,message_id,chat_id,chat_type,sender_id,sender_type,content,message_type,mentioned,codex_status,codex_turn_id,raw_json,received_at,created_at)
      VALUES(10,'om_other','oc_private','p2p','ou_other','user','部署 demo-api','text',1,'running','turn-one','{}',?,?)`).run(now, now);
    const second = await f.runtime.app.inject({ method: "POST", url: "/v1/internal/capabilities/forge.deploy.production/execute",
      headers: { authorization: "Bearer fixture-token" }, payload: { input: { repo: "demo-api", apps: ["demo-api"], expectedRevision: "bbbbbbb" },
        context: { larkMessageId: 10, chatId: "oc_private", trustScope: "untrusted", turnId: "turn-one" } } });
    assert.equal(second.statusCode, 409);
    assert.match(second.json().error, /身份已变化/);
    assert.equal(reviews, 1);
    assert.equal(f.cards.length, 0);
    assert.equal(f.writes(), 1);
  } finally { await f.close(); }
});

test("production defaults cannot approve a running database row without native activity proof", async () => {
  const f = await fixture(undefined, true);
  try {
    f.seed(); const pending = f.invoke(); await until(() => f.cards.length === 1);
    assert.equal((await f.runtime.app.inject({ method: "PATCH", url: "/v1/settings", payload: { turnActivityProbe: true } })).statusCode, 400);
    assert.equal((await f.decide(f.cards[0].approvalId, "approve-turn")).statusCode, 409);
    assert.equal((await pending).status, 409); assert.equal(f.writes(), 0);
  } finally { await f.close(); }
});

test("a late automatic decision cannot invoke the host or emit an applied authorization", async () => {
  let release!: () => void; let reviewing = false;
  const f = await fixture(async () => { reviewing = true; await new Promise<void>(resolve => { release = resolve; }); return { decision: "approve_turn", reason: "fixture" }; });
  try {
    f.seed(); await f.runtime.app.inject({ method: "PATCH", url: "/v1/settings", payload: { turnAutoApprovalEnabled: true } });
    const pending = f.invoke(); await until(() => reviewing);
    f.runtime.store.db.prepare("UPDATE lark_messages SET codex_status='answered' WHERE id=1").run();
    notifyLarkTurnEnded(f.runtime.store.db, "turn-one"); release();
    assert.equal((await pending).status, 409); assert.equal(f.writes(), 0); assert.equal(f.cards.length, 0);
    assert.equal((f.runtime.store.db.prepare("SELECT count(*) n FROM lark_turn_auto_reviews WHERE applied_at IS NOT NULL").get() as any).n, 0);
  } finally { release?.(); await f.close(); }
});

test("graceful shutdown waits for an already authorized operation instead of losing its result", async () => {
  const f = await fixture(); let release: (() => void) | undefined;
  try {
    f.seed(); release = f.holdHost();
    const pending = f.invoke(); await until(() => f.cards.length === 1);
    await f.decide(f.cards[0].approvalId); await until(() => f.writes() === 1);
    f.runtime.store.db.prepare("UPDATE lark_messages SET codex_status='answered' WHERE id=1").run();
    notifyLarkTurnEnded(f.runtime.store.db, "turn-one");
    let closed = false; const closing = f.runtime.app.close().then(() => { closed = true; });
    await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(closed, false);
    release(); assert.equal((await pending).status, 200); await closing;
    assert.equal((f.runtime.store.db.prepare("SELECT status FROM lark_capability_invocations LIMIT 1").get() as any).status, "completed");
    assert.equal(f.writes(), 1);
  } finally { release?.(); await f.close(); }
});
