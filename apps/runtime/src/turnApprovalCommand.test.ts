import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { enqueueLarkCodexReply, type TurnApprovalReviewer } from "@lark-agent/conversation-runtime";
import { declareApprovalPlan, type ApprovalPlan } from "../../../packages/conversation-runtime/src/approvalPlan.js";
import { createRuntime } from "./index.js";
import { acpFixture } from "./acpFixture.js";

async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check()) { assert(Date.now() < deadline, "missing approval event"); await delay(10); }
}

async function setup(t: TestContext, content: string, reviewer: TurnApprovalReviewer, chat = "p2p") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-acp-command-"));
  const fixture = acpFixture();
  const reviews: string[] = [];
  const cards: { approvalId: number; allowPlanApproval?: boolean; taskPlan?: string }[] = [];
  const runtime = createRuntime({ wholeTaskAutoApproval: false, databasePath: path.join(root, "test.sqlite"), mode: "active",
    workspaceRoot: root, executionEngines: [fixture.engine], trustedSenderIds: [], approverId: "ou_owner",
    turnApprovalReviewer: async (...args) => { reviews.push(args[0].operation); return reviewer(...args); },
    approvalCardSender: (_, card) => { cards.push(card); return { ok: true, messageId: "om_card_" + card.approvalId }; },
    approvalCardUpdater: () => {}, reactionSender: () => ({ ok: true }),
    autoApprovalNotificationSender: async () => ({ ok: true, messageId: "om_auto", chatId: null, messageAt: null, messageType: "interactive" }),
    textReplySender: () => ({ ok: true, messageId: "om_reply", chatId: "oc_fixture", messageAt: null, messageType: "text" }) });
  t.after(async () => {
    for (const id of fixture.active.keys()) fixture.finish(id, "done");
    await runtime.app.close();
    runtime.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const db = runtime.store.db;
  runtime.store.setSetting("turnAutoApprovalEnabled", "true");
  runtime.store.setSetting("executionReceiptsEnabled", "false");
  db.prepare(`INSERT INTO lark_messages(id,message_id,chat_id,chat_type,sender_id,sender_type,message_type,content,
    mentioned,reply_trigger,reply_status,codex_status,raw_json,received_at,created_at)
    VALUES(1,'om_test','oc_fixture',?,'ou_sender','user','text',?,1,?,'pending','skipped','{}','now','now')`)
    .run(chat, content, chat === "group" ? "mention" : "p2p");
  assert(enqueueLarkCodexReply(1));
  await until(() => fixture.calls.some(call => call.method === "session/prompt"));
  const prompt = fixture.calls.find(call => call.method === "session/prompt")!.params;
  assert.equal(prompt.sandbox, "read-only");
  assert.equal(prompt.approvalPolicy, "on-request");
  assert.match(prompt.text, /受限模式工具调用/);
  const turnId = db.prepare("SELECT codex_turn_id FROM lark_messages WHERE id=1").pluck().get() as string;
  const approve = (text: string) => fixture.active.get(prompt.id)!.approve(text).catch(() => false);
  const click = (id: number, action: "approve" | "approve-turn" | "reject") => runtime.decideApprovalFromCard({
    action_value: { approval_id: id, action }, operator_id: "ou_owner", message_id: "om_card_" + id });
  const declare = (plan: ApprovalPlan) => declareApprovalPlan(db, { messageId: 1, senderId: "ou_sender", turnId }, plan);
  return { root, cards, reviews, db, approve, click, declare };
}

for (const chat of ["p2p", "group"]) for (const manual of [false, true])
test("ACP restricted query approval: " + chat + (manual ? " manual rejection" : " automatic"), async t => {
  const f = await setup(t, "查询每日分布", async () => ({ decision: manual ? "manual" : "approve_once", reason: "query review" }), chat);
  const command = 'acp.codex.Bash: {"command":"python3 query-readonly.py check"}';
  const response = f.approve(command);
  if (manual) {
    await until(() => f.cards.length === 1);
    assert.equal((await f.click(f.cards[0].approvalId, "reject")).ok, true);
  }
  assert.equal(await response, !manual);
  assert.deepEqual(f.reviews, [command]);
  const audit = f.db.prepare("SELECT source,decision,applied_at FROM lark_turn_auto_reviews").get() as
    { source: string; decision: string; applied_at: string | null };
  assert.equal(audit.source, "model");
  assert.equal(audit.decision, manual ? "manual" : "approved");
  assert.equal(Boolean(audit.applied_at), !manual);
});

for (const target of ["demo-api", "demo-worker"])
test("a read-only approval cannot deploy " + target + " without separate permission", async t => {
  const f = await setup(t, "检查 demo-api 当前服务状态", async () => ({ decision: "approve_once", reason: "inspect only" }));
  const read = "node deploy-app.mjs --repo demo-api --refresh-only";
  assert(await f.approve(read));
  const deploy = f.approve("node deploy-app.mjs --repo " + target + " --execute");
  await until(() => f.cards.length === 1);
  assert.equal((await f.click(f.cards[0].approvalId, "approve-turn")).ok, false);
  assert.equal((await f.click(f.cards[0].approvalId, "reject")).ok, true);
  assert.equal(await deploy, false);
  assert.deepEqual(f.reviews, [read]);
});

for (const scenario of ["exact", "changed-target", "changed-plan"])
test("ACP plan approval binds the declared target and step counts: " + scenario, async t => {
  const f = await setup(t, "Set the verified experiment to 100%", async () => ({ decision: "manual", reason: "requires confirmation" }));
  const command = "node fixture-rollout.mjs --experiment 4 --target 100";
  const read = "node fixture-status.mjs --experiment 4";
  const plan: ApprovalPlan = { goal: "Set the verified experiment to 100%", impact: "Change experiment 4 only", steps: [
    { operation: command, cwd: f.root, kind: "command", effect: "remote-write", intent: "Set experiment 4" },
    { operation: read, cwd: f.root, kind: "command", effect: "read", intent: "Verify experiment 4" }
  ] };
  f.declare(plan);
  const write = f.approve(scenario === "changed-target" ? command.replace("experiment 4", "experiment 5") : command);
  await until(() => f.cards.length === 1);
  const card = f.cards[0];
  assert.match(card.taskPlan!, /Change experiment 4 only/);
  if (scenario === "changed-plan") f.declare({ ...plan, goal: "revised" });
  assert.equal((await f.click(card.approvalId, "approve-turn")).ok, scenario === "exact");
  if (scenario !== "exact") assert.equal((await f.click(card.approvalId, "reject")).ok, true);
  assert.equal(await write, scenario === "exact");
  if (scenario === "exact") {
    assert(await f.approve(read));
    assert.equal(f.cards.length, 1);
    const repeated = f.approve(read);
    await until(() => f.cards.length === 2);
    assert.equal((await f.click(f.cards[1].approvalId, "reject")).ok, true);
    assert.equal(await repeated, false);
  }
});
