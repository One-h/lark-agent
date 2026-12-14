import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { enqueueLarkCodexReply, listenRetainedExecutionHost, onLarkTurnObservation, updateConversationExecutionSettings,
  type ExecutionEngine, type ExecutionTurnResult } from "@lark-agent/conversation-runtime";
import { createRuntime } from "./index.js";

async function until(check: () => boolean, label: string) {
  const end = Date.now() + 6000;
  while (!check()) {
    assert(Date.now() < end, label);
    await delay(25);
  }
}

for (const engineId of ["codex", "agy", "claude", "opencode", "dsh"]) {
  test(engineId + ": two foreground corrections reach the same hosted ACP turn and deliver exactly once", { timeout: 20_000 }, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "lark-foreground-steer-"));
    const control = mkdtempSync("/tmp/lark-steer-");
    const config = { socketPath: path.join(control, "host.sock"), token: randomBytes(32).toString("hex"), engineIds: [engineId] };
    const replies: { messageId: string; text: string }[] = [];
    const prompts: string[] = [], accepted: number[] = [];
    const deliveries = new Set<number>();
    let finish!: (result: ExecutionTurnResult) => void;
    const result = new Promise<ExecutionTurnResult>(resolve => { finish = resolve; });
    const engine: ExecutionEngine = {
      descriptor: { id: engineId, label: "Fixture", models: [] }, driverKind: "acp",
      supportsNativeApproval: true, supportsPolicy: () => true,
      async open() {
        return { id: "fixture-thread",
          async run(text, _, observe) {
            prompts.push(text);
            observe?.({ type: "work", stage: "read" });
            return result;
          },
          async steer(text) { prompts.push(text); return "injected"; },
          close() {}
        };
      }
    };
    const host = await listenRetainedExecutionHost({ ...config, workspace: root, engines: [engine] });
    const runtime = createRuntime({
      databasePath: path.join(root,"test.sqlite"), mode: "active", workspaceRoot: root, trustedSenderIds: [],
      approverId: "ou_owner", runtimeToken: "fixture", executionEngines: [engine], retainedEngineHost: config,
      reactionSender: () => ({ ok: true }), textReplySender: (messageId, text) => {
        replies.push({ messageId, text });
        return { ok: true, messageId: "om_answer", chatId: "oc_fixture", messageAt: null, messageType: "text" };
      }
    });
    const db = runtime.store.db;
    const subscription = onLarkTurnObservation(db, event => {
      if (event.kind === "turn.inputAccepted") accepted.push(event.sourceMessageId);
      if (event.kind === "delivery.confirmed") deliveries.add(event.sourceMessageId);
    });
    try {
      const seed = db.prepare(`INSERT INTO lark_messages
        (id,message_id,chat_id,chat_type,sender_id,sender_type,message_type,mentioned,reply_trigger,reply_status,codex_status,content,raw_json,received_at,created_at)
        VALUES(?,?,'oc_fixture','p2p','ou_requester','user','text',1,'p2p','pending','skipped',?,'{}','2026-11-24','2026-11-24')`);
      seed.run(1,"om_seed","seed");
      assert.equal(updateConversationExecutionSettings("oc_fixture", { engineId, model: null }), "ok");
      runtime.store.setSetting("codexReasoningEffort","high");
      for (const id of [2, 3, 4]) {
        if (id === 3) {
          runtime.store.setSetting("codexReasoningEffort","low");
          runtime.store.setSetting("prompt.larkAssistant","next-turn-only");
        }
        seed.run(id, "om_input_" + id, "fixture-input-" + id);
        assert(enqueueLarkCodexReply(id));
        await until(() => accepted.includes(id), "input not accepted: " + id);
        assert.equal(replies.length, 0);
        assert(!prompts[id - 2].includes("next-turn-only"));
        const dir = db.prepare("SELECT codex_task_dir FROM lark_messages WHERE id=?").pluck().get(id) as string;
        const record = JSON.parse(readFileSync(path.join(dir,"execution-configs.jsonl"),"utf8"));
        assert.equal(record.action, id === 2 ? "turn/start" : "turn/steer");
        assert.equal(record.reasoningEffort, "high");
        assert.equal(record.trustScope, "untrusted");
        assert(prompts[id - 2].includes("fixture-input-" + id));
        assert.match(prompts[id - 2], /sender_id[:=] ?ou_requester/);
        assert.match(prompts[id - 2], /时间\(\+08:00\)/);
      }
      finish({ status: "completed", text: "confirmed combined answer" });
      await until(() => deliveries.has(4), "missing final delivery");
      assert.deepEqual(accepted, [2, 3, 4]);
      assert.equal(prompts.length, 3);
      assert.equal(db.prepare("SELECT count(distinct codex_turn_id) FROM lark_messages WHERE id>1").pluck().get(), 1);
      assert.deepEqual(replies, [{ messageId: "om_input_4", text: "confirmed combined answer" }]);
    } finally {
      finish({ status: "cancelled" });
      subscription.close();
      await runtime.app.close();
      runtime.stop();
      await host.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(control, { recursive: true, force: true });
    }
  });
}
