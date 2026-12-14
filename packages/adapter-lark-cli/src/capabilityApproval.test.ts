import assert from "node:assert/strict";
import test from "node:test";
import { buildCapabilityApprovalCard, buildCapabilityApprovalResultCard } from "./capabilityApproval.js";

function cards(payload: object | string) {
  const json = typeof payload === "string" ? payload : JSON.stringify(payload);
  const input = { approvalId: 12, operation: "Delegate task: " + json, operationIntents: [json],
    requester: "Fixture requester", originalMessage: "请核实发布并调整运营人", reason: "授权提示", allowPlanApproval: false };
  return [buildCapabilityApprovalCard(input), buildCapabilityApprovalResultCard({ ...input,
    status: "approved", approvalScope: "once", decidedAt: "2026-01-01T00:00:00.000Z" })].map(card => JSON.stringify(card));
}

test("a Worker permission card shows the scope and only offers a single approval", () => {
  const operation = "Request additional permissions: " + JSON.stringify({
    permissions: { network: { enabled: true }, fileSystem: { write: ["/tmp/private"] } }, reason: "private detail" });
  const card = JSON.stringify(buildCapabilityApprovalCard({ approvalId: 42, operation, originalMessage: "fixture",
    allowPlanApproval: false, operationIntents: ["委托任务追加审批"] }));
  assert.match(card, /网络访问、文件系统访问/);
  assert.match(card, /允许本次/);
  assert.doesNotMatch(card, /private|approve-turn/);
});

test("dispatch cards show the goal before and after approval without dumping the task contract", () => {
  for (const card of cards({ action: "dispatch", goal: "核实账号能否发布视频，再更换运营人并验证",
    worker: { engine: "codex" }, delivery: "worker_only", constraints: ["Hidden constraint"], resources: ["Hidden resource"] })) {
    assert.match(card, /执行意图：核实账号能否发布视频，再更换运营人并验证/);
    assert.match(card, /操作范围：委托任务/);
    assert.match(card, /完整操作及参数见本地审批记录/);
    assert.doesNotMatch(card, /Delegate task|worker_only|Hidden constraint|Hidden resource|\\"action\\":/);
  }
});

test("follow-up and review amendments show the newly requested intent", () => {
  const authorizedTask = { goal: "原委托目标", constraints: ["Hidden constraint"] };
  for (const [payload, intent] of [
    [{ authorizedTask, requestedAddition: "增加对回执的核对" }, "补充委托任务范围：增加对回执的核对"],
    [{ authorizedTask, requestedReview: { engine: "claude", criteria: "核对结果与回执一致" } }, "调整委托任务的验收要求：核对结果与回执一致"],
    [{ authorizedTask, requestedReview: null }, "取消委托任务的验收要求"]
  ] as const) {
    for (const card of cards(payload)) {
      assert.ok(card.includes("执行意图：" + intent));
      assert.doesNotMatch(card, /原委托目标|Hidden constraint|requestedReview|requestedAddition/);
    }
  }
});

test("unreadable delegation intent is not exposed and unrelated approvals retain their intent", () => {
  for (const card of cards('{"action":"dispatch","constraints":[')) {
    assert.match(card, /执行意图：未提供意图，请核对本地审批记录/);
    assert.doesNotMatch(card, /constraints|Delegate task/);
  }
  const card = buildCapabilityApprovalCard({ approvalId: 1, operation: 'forge.deploy.inspect: {"repo":"demo"}',
    originalMessage: "Check release", operationIntents: ["核对当前发布状态"] });
  assert.match(JSON.stringify(card), /执行意图：核对当前发布状态/);
});
