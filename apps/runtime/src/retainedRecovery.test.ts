import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { AcpExecutionError, config as conversationConfig, enqueueLarkCodexReply, larkExecutionStatus, larkShutdownBlockingTurnCount, listenRetainedExecutionHost,
  onLarkTurnObservation, retryPendingLarkTextReplies, type ExecutionEngine, type LarkTurnObservation } from "@lark-agent/conversation-runtime";
import { createRuntime } from "./index.js";

async function until(predicate: () => boolean) {
  const end = Date.now() + 12_000;
  while (!predicate()) {
    assert(Date.now() < end, "retained Lark fixture timed out");
    await delay(30);
  }
}

for (const id of ["codex", "claude", "dsh", "opencode", "agy"] as const) {
  test(id + ": Lark restarts, reuses the original card, and delivers once", { timeout: 30_000 }, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "lark-retained-runtime-"));
    const socketRoot = mkdtempSync("/tmp/lark-retained-runtime-");
    const socketPath = path.join(socketRoot, "e.sock");
    const token = randomBytes(32).toString("hex");
    let runs = 0, effects = 0, failOpen = false;
    const cards: number[] = [];
    const replies: string[] = [];
    const observations: LarkTurnObservation[] = [];
    const engine: ExecutionEngine = {
      descriptor: { id, label: id, models: [] }, driverKind: "acp", supportsNativeApproval: true, supportsPolicy: () => true,
      supportsLarkMcp: id === "agy",
      async open({ authorizeNative }) {
        if (failOpen) throw new AcpExecutionError({ stage: "model", code: "selector" });
        return {
          id: "session-" + id,
          async run(_text, signal, observe) {
            runs++;
            observe?.({ type: "work", stage: "read" });
            if (id === "agy" && runs === 1) {
              const context_token = _text.match(/context_token=([A-Za-z0-9_-]{32})/)?.[1];
              assert(context_token);
              const sticker = (ToolName: string, args: object) => authorizeNative!({ engineId: id, cwd: root,
                text: "acp.agy.call_mcp_tool: " + JSON.stringify({ Arguments: { context_token, ...args }, ServerName: "lark_stickers", ToolName })
              }, signal, () => !signal.aborted);
              assert(await sticker("search", { query: "smile" }));
              assert(await sticker("select", { sticker_id: "stk_fixture" }));
              assert.equal(await sticker("search", { context_token: "x".repeat(32), query: "smile" }), false);
              assert.equal(cards.length, 0);
            }
            const allowed = await authorizeNative!({ engineId: id, cwd: root, text: "fixture_read" }, signal, () => !signal.aborted);
            if (allowed) effects++;
            return { status: "completed", text: allowed ? "confirmed reply" : "no operation" };
          },
          close() {}
        };
      }
    };
    const server = { name: "lark_tools", command: process.execPath, args: [], env: [] };
    function startHost() { return listenRetainedExecutionHost({ socketPath, token, workspace: root, engines: [engine],
      foregroundMcpServer: server, foregroundMediaMcpServer: { ...server, name: "lark_stickers" } }); }
    let host = await startHost();
    const setup = () => {
      const runtime = createRuntime({
      databasePath: path.join(root, "runtime.sqlite"), mode: "active", workspaceRoot: root, trustedSenderIds: [],
      runtimeToken: "fixture-auth", approverId: "ou_owner", executionEngines: [engine],
      retainedEngineHost: { socketPath, token, engineIds: [id] },
      reactionSender: () => ({ ok: true }),
      approvalCardSender: (_recipient, card) => {
        cards.push(card.approvalId);
        return { ok: true, messageId: "om_card_" + card.approvalId, chatId: "oc_fixture", messageAt: null, messageType: "interactive" };
      },
      approvalCardUpdater: () => {},
      progressSender: async () => ({ ok: true, messageId: "om_progress", chatId: "oc_fixture", messageAt: null, messageType: "interactive" }),
      progressUpdater: async () => ({ ok: true }),
      textReplySender: (_messageId, text) => {
        replies.push(text);
        return { ok: true, messageId: "om_out_" + replies.length, chatId: "oc_fixture", messageAt: null, messageType: "text" };
      }
      });
      const subscription = onLarkTurnObservation(runtime.store.db, event => { observations.push(event); });
      runtime.app.addHook("onClose", async () => { await subscription.drain(); subscription.close(); });
      return runtime;
    };
    const previousDelay = conversationConfig.larkCodexInterimReplyDelayMs;
    conversationConfig.larkCodexInterimReplyDelayMs = 900;
    let runtime = setup();
    const closeRuntime = async () => { await runtime.app.close(); runtime.stop(); };
    const row = (number: number) => runtime.store.db.prepare("SELECT * FROM lark_messages WHERE id=?").get(number) as
      { codex_turn_id: string; codex_status: string; codex_dispatch_phase: string; reply_status: string };
    const add = (number: number, state: string) => runtime.store.db.prepare(`INSERT INTO lark_messages
      (id,message_id,chat_id,chat_type,sender_id,sender_type,message_type,mentioned,reply_trigger,reply_status,codex_status,content,raw_json,received_at,created_at)
      VALUES(?, ?, 'oc_fixture', 'p2p','ou_sender','user','text',1,'p2p','pending',?,'fixture question','{}','2026-11-23','2026-11-23')`)
      .run(number, "om_in_" + number, state);
    const click = (approvalId: number, actor = "ou_owner", cardMessageId = "om_card_" + approvalId) => runtime.decideApprovalFromCard({
      action_value: { approval_id: approvalId, action: "approve-turn" }, operator_id: actor, message_id: cardMessageId
    });
    try {
      add(1,"answered");
      assert.equal((await runtime.app.inject({ method: "PUT", url: "/v1/chats/oc_fixture/execution",
        headers: { authorization: "Bearer fixture-auth" }, payload: { override: { engineId: id, model: null } } })).statusCode, 200);
      add(2,"skipped");
      assert(enqueueLarkCodexReply(2));
      await until(() => cards.length === 1);
      const originalTurn = row(2).codex_turn_id;
      const original = cards[0]!;
      assert.equal(effects, 0);
      assert.equal(larkExecutionStatus().activeTurns, 1);
      assert.equal(larkShutdownBlockingTurnCount(), 0);
      await until(() => observations.some(event => event.kind === "turn.progress" && event.turnId === originalTurn && event.progressKey === "work:read"));
      await closeRuntime();
      runtime = setup();
      assert.equal(runtime.store.approval(original)?.status, "pending");
      assert.equal(row(2).codex_turn_id, originalTurn);
      assert.equal((await click(original,"ou_other")).ok, false);
      assert.equal((await click(original,"ou_owner","om_wrong")).ok, false);
      const deadline = Date.now() + 8_000;
      while (!(await click(original)).ok) {
        assert(Date.now() < deadline, "original card did not attach");
        await delay(40);
      }
      assert.equal((await click(original)).ok, false);
      await until(() => row(2).reply_status === "sent");
      assert.equal(runs,1);
      assert.equal(effects,1);
      assert.equal(row(2).codex_turn_id, originalTurn);
      assert.deepEqual(cards,[original]);
      assert.deepEqual(replies,["confirmed reply"]);
      await until(() => observations.some(event => event.kind === "turn.finished" && event.turnId === originalTurn));
      assert.deepEqual(observations.flatMap(event => event.kind === "turn.finished" && event.turnId === originalTurn ? [event.outcome] : []), ["completed"]);
      assert.deepEqual(observations.filter(event => event.turnId === originalTurn && event.kind !== "turn.progress").map(event => event.kind),
        ["turn.dispatched", "turn.inputAccepted", "turn.finished", "reply.delivered", "delivery.confirmed"]);
      await closeRuntime();
      runtime = setup();
      assert.equal(await retryPendingLarkTextReplies(),0);
      assert.equal((await click(original)).ok,false);
      assert.equal(runs,1);

      if (id === "dsh") {
        add(9,"skipped");
        assert(enqueueLarkCodexReply(9));
        await until(() => cards.length === 2);
        // Model a crash between the durable human decision and its IPC response.
        runtime.store.db.prepare("UPDATE lark_capability_approvals SET status='approved',approval_scope='turn',decided_at=? WHERE id=?")
          .run(new Date().toISOString(), cards[1]);
        assert.equal(effects,1);
        await closeRuntime();
        runtime = setup();
        await until(() => row(9).reply_status === "sent");
        assert.equal(effects,2);
        assert.equal(runs,2);
        assert.equal(cards.length,2);

        add(20,"skipped");
        assert(enqueueLarkCodexReply(20));
        await until(() => cards.length === 3);
        const pending = cards[2]!;
        await closeRuntime();
        await host.close();
        host = await startHost();
        runtime = setup();
        await until(() => row(20).codex_dispatch_phase === "needs_review");
        runtime.expireApprovals();
        assert.equal((await click(pending)).ok,false);
        assert.equal(effects,2);
        assert.equal(runs,3);
        assert.deepEqual(replies,["confirmed reply","confirmed reply"]);
      }
      failOpen = true;
      add(30,"skipped");
      assert(enqueueLarkCodexReply(30));
      await until(() => row(30).reply_status === "sent");
      assert.equal(row(30).codex_status, "failed");
      assert.match(replies.at(-1)!, /选择模型：未找到唯一可用的模型选择器/);
    } finally {
      conversationConfig.larkCodexInterimReplyDelayMs = previousDelay;
      await runtime.app.close();
      if (runtime.store.db.open) runtime.stop();
      await host.close();
      rmSync(root,{recursive:true,force:true});
      rmSync(socketRoot,{recursive:true,force:true});
    }
  });
}
