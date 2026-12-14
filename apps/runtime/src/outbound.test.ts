import { setTimeout as delay } from "node:timers/promises";
import { createRuntime } from "./index.js";
import { retryPendingLarkTextReplies, hasActiveLarkDeliveries } from "@lark-agent/conversation-runtime";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { SqliteAgentStore } from "@lark-agent/adapter-sqlite";
import { sendHostOutboundMessage } from "./outbound.js";

async function withStore(run: (store: SqliteAgentStore) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(path.join(tmpdir(), "lark-agent-outbound-"));
  const store = new SqliteAgentStore(path.join(directory, "runtime.sqlite"));
  try {
    await run(store);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("host outbound sends a direct message to a known contact", () => withStore(async (store) => {
  const now = new Date().toISOString();
  store.db.prepare("INSERT INTO contacts (open_id,name,aliases,updated_at) VALUES (?,?,?,?)")
    .run("ou_recipient", "测试联系人", "[]", now);
  const calls: Array<{ recipient: string; text: string; key: string }> = [];
  const records: Array<{ messageId: string; source: string }> = [];
  const result = await sendHostOutboundMessage(store, {
    recipient: "测试联系人",
    text: "待办提醒",
    idempotencyKey: "todo-reminder-1"
  }, {
    sendDirect: (recipient, text, key) => {
      calls.push({ recipient, text, key });
      return { ok: true, messageId: "om_sent", chatId: "oc_direct", messageAt: now, messageType: "text" };
    },
    sendReply: () => ({ ok: true, messageId: null, chatId: null, messageAt: null, messageType: null }),
    record: (input) => { records.push({ messageId: input.messageId, source: input.source }); return 1; }
  });

  assert.deepEqual(calls, [{ recipient: "ou_recipient", text: "待办提醒", key: "todo-reminder-1" }]);
  assert.equal(result.messageId, "om_sent");
  assert.deepEqual(records, [{ messageId: "om_sent", source: "proactive" }]);
}));

test("host outbound replies to the source group and mentions its sender", () => withStore(async (store) => {
  const now = new Date().toISOString();
  store.db.prepare("INSERT INTO contacts (open_id,name,aliases,updated_at) VALUES (?,?,?,?)")
    .run("ou_sender", "提单人", "[]", now);
  const row = store.db.prepare(`
    INSERT INTO lark_messages (
      event_id,message_id,chat_id,chat_type,sender_id,message_type,content,mentioned,
      codex_status,raw_json,received_at,created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `).run("evt_source", "om_source", "oc_group", "group", "ou_sender", "text", "帮我处理", 1, "answered", "{}", now, now);
  const calls: Array<{ messageId: string; text: string; key: string }> = [];
  const records: Array<{ messageId: string; replyToMessageId: string | null; source: string }> = [];
  const result = await sendHostOutboundMessage(store, {
    replyToLarkMessageId: Number(row.lastInsertRowid),
    text: "待办已经完成",
    idempotencyKey: "todo-complete-1"
  }, {
    sendDirect: () => ({ ok: true, messageId: null, chatId: null, messageAt: null, messageType: null }),
    sendReply: (messageId, text, key) => {
      calls.push({ messageId, text, key });
      return { ok: true, messageId: "om_reply", chatId: "oc_group", messageAt: now, messageType: "text" };
    },
    record: (input) => { records.push({ messageId: input.messageId, replyToMessageId: input.replyToMessageId, source: input.source }); return 2; }
  });

  assert.equal(calls[0]?.messageId, "om_source");
  assert.match(calls[0]?.text ?? "", /^<at user_id="ou_sender">提单人<\/at> 待办已经完成$/);
  assert.equal(calls[0]?.key, "todo-complete-1");
  assert.equal(result.messageId, "om_reply");
  assert.deepEqual(records, [{ messageId: "om_reply", replyToMessageId: "om_source", source: "reply" }]);
}));

test("host outbound remains successful when local recording fails", () => withStore(async (store) => {
  const now = new Date().toISOString();
  store.db.prepare("INSERT INTO contacts (open_id,name,aliases,updated_at) VALUES (?,?,?,?)")
    .run("ou_recipient", "测试联系人", "[]", now);
  const result = await sendHostOutboundMessage(store, {
    recipient: "测试联系人",
    text: "待办提醒",
    idempotencyKey: "todo-reminder-record-failure"
  }, {
    sendDirect: () => ({ ok: true, messageId: "om_sent_record_failure", chatId: "oc_direct", messageAt: now, messageType: "text" }),
    sendReply: () => ({ ok: true, messageId: null, chatId: null, messageAt: null, messageType: null }),
    record: () => { throw new Error("simulated record failure"); }
  });
  assert.equal(result.messageId, "om_sent_record_failure");
}));

test("a slow Feishu reply does not block live requests, duplicate a retry, or outlive shutdown", { timeout: 12_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "lark-outbound-live-"));
  const calls = path.join(dir, "calls"), release = path.join(dir, "release");
  writeFileSync(path.join(dir, "lark-cli"), `#!${process.execPath}
const fs = require("node:fs");
if (!process.argv.includes("+messages-reply")) process.exit(2);
fs.appendFileSync(${JSON.stringify(calls)}, "send\\n");
const start = Date.now();
const timer = setInterval(() => {
  if (Date.now() - start > 8000) process.exit(3);
  if (!fs.existsSync(${JSON.stringify(release)})) return;
  clearInterval(timer);
  console.log(JSON.stringify({ok:true,data:{message_id:"om_receipt"}}));
}, 10);
`, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = dir + path.delimiter + (previous ?? "");
  const runtime = createRuntime({ databasePath: path.join(dir, "test.sqlite"), mode: "active", trustedSenderIds: [], workspaceRoot: dir });
  try {
    const db = runtime.store.db;
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO lark_messages(id,message_id,chat_id,chat_type,sender_id,reply_status,codex_status,
      reply_delivery_text,reply_delivery_key,reply_next_attempt_at,reply_send_stage,raw_json,received_at,created_at)
      VALUES(1,'om_source','oc_fixture','p2p','ou_fixture','pending','answered','reply','reply-key',?,'queued','{}',?,?)`).run(now, now, now);
    const sending = retryPendingLarkTextReplies();
    const deadline = Date.now() + 5000;
    while (!existsSync(calls)) {
      assert(Date.now() < deadline, "no CLI process started");
      await delay(10);
    }
    const state = () => db.prepare("SELECT reply_status,reply_send_stage FROM lark_messages WHERE id=1").get();
    assert.deepEqual(state(), { reply_status: "pending", reply_send_stage: "attempted" });
    assert.equal((await runtime.app.inject({ url: "/v1/live" })).json().ok, true);
    assert.equal(await retryPendingLarkTextReplies(), 0);
    let closed = false;
    const close = runtime.app.close().then(() => { closed = true; });
    await delay(40);
    assert.equal(closed, false);
    assert.equal(hasActiveLarkDeliveries(), true);
    writeFileSync(release, "");
    await Promise.all([sending, close]);
    assert.equal(hasActiveLarkDeliveries(), false);
    assert.equal(readFileSync(calls, "utf8"), "send\n");
    assert.equal((state() as { reply_status: string }).reply_status, "sent");
  } finally {
    writeFileSync(release, "");
    await runtime.app.close();
    runtime.stop();
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    rmSync(dir, { recursive:true, force:true });
  }
});
