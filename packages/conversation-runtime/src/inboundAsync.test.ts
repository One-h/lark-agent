import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SqliteAgentStore } from "@lark-agent/adapter-sqlite";
import { configureConversationRuntime, config, type LarkReactionSender } from "./context.js";
import { syncLarkContactsFromCli } from "./contacts.js";
import { drainLarkIngress, ingestLarkEvent } from "./worker.js";

function fixture(t: TestContext, reactionSender: LarkReactionSender = () => ({ ok: true })) {
  const root = mkdtempSync(path.join(os.tmpdir(), "lark-async-ingress-"));
  const release = path.join(root, "release");
  const log = path.join(root, "log");
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  writeFileSync(path.join(root, "lark-cli"), `#!${process.execPath}
const fs = require("node:fs");
const id = process.argv.includes("--message-ids") ? process.argv[process.argv.indexOf("--message-ids")+1] : process.argv[2];
fs.appendFileSync(${JSON.stringify(log)}, id + "\\n");
const done = () => console.log(JSON.stringify({ ok:true, identities:{bot:{openId:"ou_bot"}},
 data:{ users:[{open_id:"ou_user",name:"Fixture"}], messages:[{message_id:id,content:"parent:"+id,msg_type:"text"}] } }));
if (id === "om_slow" || id === "contact") {
 const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); done(); } }, 10);
 setTimeout(()=>process.exit(1),5000).unref();
} else done();
`, { mode: 0o700 });
  const prior = process.env.PATH;
  process.env.PATH = root + path.delimiter + prior;
  const store = new SqliteAgentStore(path.join(root, "test.sqlite"));
  configureConversationRuntime({ database: store.db, repoRoot: root, larkStickerDirectory: root, mode: "shadow", reactionSender });
  const unblock = () => appendFileSync(release, "");
  t.after(async () => {
    unblock();
    await drainLarkIngress();
    store.close();
    process.env.PATH = prior;
    rmSync(root, { recursive: true, force: true });
  });
  return { db: store.db, calls, unblock };
}

function event(id: string, chat = "oc_main") {
  return { message_id: id, chat_id: chat, chat_type: "group", message_type: "text", content: "fixture",
    sender_id: "ou_user", sender_type: "user", mentions: [{ id: { open_id: "ou_bot" } }] };
}

test("slow CLI reads allow independent chats to proceed while same-chat commits keep their order", async t => {
  const { db, calls, unblock } = fixture(t);
  const first = ingestLarkEvent({ ...event("om_one"), reply_to: "om_slow" });
  const follow = ingestLarkEvent({ ...event("om_two"), reply_to: "om_fast" });
  const duplicate = ingestLarkEvent({ ...event("om_one"), reply_to: "om_slow" });
  const other = await ingestLarkEvent(event("om_other", "oc_other"));
  assert.equal(other.id, 1);
  assert.equal(db.inTransaction, false);
  assert.deepEqual(db.prepare("SELECT message_id FROM lark_messages").pluck().all(), ["om_other"]);
  unblock();
  const results = await Promise.all([first, follow, duplicate]);
  assert.deepEqual(results.map(item => item.id), [2, 3, 2]);
  assert.equal(results[2].duplicate, true);
  assert.deepEqual(db.prepare("SELECT reply_to_content FROM lark_messages WHERE chat_id='oc_main' ORDER BY id").pluck().all(),
    ["parent:om_slow", "parent:om_fast"]);
  assert.equal(calls().filter(id => id === "om_slow").length, 1);
  assert.equal(calls().filter(id => id === "auth").length, 1);
  db.prepare("UPDATE lark_messages SET listener_verified=1 WHERE id=2").run();
  assert.equal((await ingestLarkEvent({ ...event("om_one"), reply_to: "om_replaced" })).duplicate, true);
  assert(!calls().includes("om_replaced"));
});

test("in-flight quote lookup honors tightened group privacy; draining includes pending acknowledgement", async t => {
  let finish!: () => void;
  const reaction = new Promise<void>(resolve => { finish = resolve; });
  const { db, calls, unblock } = fixture(t, async () => { await reaction; return { ok: true }; });
  try {
    const incoming = ingestLarkEvent({ ...event("om_message"), reply_to: "om_slow" });
    const end = Date.now() + 4000;
    while (!calls().includes("om_slow")) { assert(Date.now() < end); await delay(10); }
    config.groupPrivacyEnforced = true;
    unblock();
    await incoming;
    assert.equal(db.prepare("SELECT reply_to_content FROM lark_messages").pluck().get(), null);
    await ingestLarkEvent(event("om_private"));
    assert.equal(calls().includes("om_private"), false);
    let drained = false;
    const drain = drainLarkIngress().then(() => { drained = true; });
    await delay(10);
    assert.equal(drained, false);
    finish();
    await drain;
    assert.equal(drained, true);
  } finally { finish(); }
});

test("contact refresh leaves the database and event loop available to inbound messages", async t => {
  const { db, unblock } = fixture(t);
  const sync = syncLarkContactsFromCli();
  await ingestLarkEvent(event("om_concurrent"));
  assert.equal(db.prepare("SELECT COUNT(*) FROM contacts").pluck().get(), 0);
  unblock();
  assert.deepEqual(await sync, { scanned: 1, upserted: 1, hasMore: false });
  assert.equal(db.prepare("SELECT name FROM contacts WHERE open_id='ou_user'").pluck().get(), "Fixture");
});
