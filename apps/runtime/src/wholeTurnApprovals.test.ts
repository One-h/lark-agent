import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { enqueueLarkCodexReply, retryPendingAutoApprovalNotifications } from "@lark-agent/conversation-runtime";
import { createRuntime } from "./index.js";

async function until(check: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    assert(Date.now() < deadline, "approval fixture timed out");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

for (const manual of [false, true]) test(`whole task approval reviews a bounded log task once (${manual ? "manual" : "automatic"})`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-whole-turn-"));
  const outcomes = path.join(root, "outcomes.json");
  const cmds = [
    '/bin/zsh -lc "kubectl logs deploy/demo-api --namespace=production --tail=20"',
    "kubectl logs deploy/demo-api --namespace=production --tail=100 --since=20m",
    "python3 - <<'PY'\n" + "# Read the next batch\n".repeat(1600) + "print(1)\nPY",
    "kubectl logs deploy/demo-worker --namespace=production --tail=20",
    "kubectl logs deploy/demo-api --namespace=staging --tail=20",

  ];
  const engine: import("@lark-agent/conversation-runtime").ExecutionEngine = {
    driverKind:"acp",descriptor:{id:"codex",label:"Codex",models:[]},supportsPolicy:()=>true,supportsNativeApproval:true,
    async open({authorizeNative}) {
      return {id:"fixture-thread",async run(_,signal) {
        const answers = await Promise.all(cmds.map(async (text,i)=>{
          const allow=await authorizeNative!({engineId:"codex",text,cwd:root},signal,()=>true).catch(()=>false);
          return ["approval-"+i,allow?"accept":"decline"];
        }));
        fs.writeFileSync(outcomes,JSON.stringify(Object.fromEntries(answers)));
        return {status:"completed",text:"Fixture complete"};
      },close(){}};
    }
  };
  let reviews = 0, notices = 0;
  const cards: Array<{ approvalId: number; wholeTask?: boolean }> = [];
  const runtime = createRuntime({executionEngines:[engine], databasePath: path.join(root, "fixture.sqlite"), mode: "shadow", workspaceRoot: root,
    trustedSenderIds: [], approverId: "ou_owner", runtimeToken: "fixture-token",
    turnApprovalReviewer: async input => {
      reviews++;
      assert.equal(input.wholeTask, true);
      assert.equal(input.originalMessage, "检查生产 demo-api 服务日志");
      return { decision: manual ? "approve_once" : "approve_turn", reason: "Fixture reviewer" };
    },
    approvalCardSender: (_owner, card) => { cards.push(card); return { ok: true, messageId: "om_fixture_card" }; },
    approvalCardUpdater: () => {},
    autoApprovalNotificationSender: async () => {
      notices++; return { ok: true, messageId: "om_fixture_notice", chatId: null, messageAt: null, messageType: "interactive" };
    },
    textReplySender: () => ({ ok: true, messageId: "om_result", chatId: null, messageAt: null, messageType: "text" }) });
  try {
    const db = runtime.store.db;
    const now = new Date().toISOString();
    await runtime.app.inject({ method: "PATCH", url: "/v1/settings", payload: { turnAutoApprovalEnabled: true, executionReceiptsEnabled: false } });
    db.prepare(`INSERT INTO lark_messages(id,message_id,chat_id,chat_type,sender_id,message_type,content,mentioned,reply_trigger,reply_status,codex_status,raw_json,received_at,created_at)
      VALUES(1,'om_request','oc_fixture','p2p','ou_user','text','检查生产 demo-api 服务日志',1,'p2p','skipped','failed','{}',?,?)`).run(now, now);
    assert.equal(enqueueLarkCodexReply(1), true);
    if (manual) {
      await until(() => cards.length === 1);
      assert.equal(cards[0].wholeTask, true);
      assert.equal(fs.existsSync(outcomes), false);
      const headers = { authorization: "Bearer fixture-token" }, url = `/v1/approvals/${cards[0].approvalId}`;
      assert.equal((await runtime.app.inject({ method: "POST", url: url+"/approve", headers })).statusCode, 409);
      assert.equal((await runtime.app.inject({ method: "POST", url: url+"/approve-turn", headers })).statusCode, 200);
    }
    await until(() => fs.existsSync(outcomes));
    const row = () => db.prepare("SELECT codex_status FROM lark_messages WHERE id=1").pluck().get();
    await until(() => row() === "answered");
    assert.deepEqual(JSON.parse(fs.readFileSync(outcomes, "utf8")), {
      "approval-0": "accept", "approval-1": "accept", "approval-2": "accept",
      "approval-3": "accept", "approval-4": "accept"
    });
    assert.equal(reviews, 1);
    assert.equal(cards.length, manual ? 1 : 0);
    await retryPendingAutoApprovalNotifications();
    assert.equal(notices, manual ? 0 : 1);
  } finally {
    await runtime.app.close(); runtime.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
