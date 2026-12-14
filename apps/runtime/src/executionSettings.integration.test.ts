import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as immediate } from "node:timers/promises";
import test from "node:test";
import Database from "better-sqlite3";
import { enqueueLarkCodexReply } from "@lark-agent/conversation-runtime";
import { acpFixture } from "./acpFixture.js";
import { createRuntime } from "./index.js";

async function until(predicate: () => boolean) {
  const deadline = performance.now() + 5_000;
  while (!predicate()) {
    assert(performance.now() < deadline, "native fixture timed out");
    await immediate();
  }
}

test("Codex switches threads on effective model changes and resumes threads with the same model", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-native-settings-"));
  const workspaceA = path.join(root, "workspace-a"); const workspaceB = path.join(root, "workspace-b");
  fs.mkdirSync(workspaceA); fs.mkdirSync(workspaceB);
  const databasePath = path.join(root, "test.sqlite");
  const legacy = new Database(databasePath);
  legacy.exec(`CREATE TABLE lark_codex_sessions (session_key TEXT PRIMARY KEY, chat_id TEXT NOT NULL, trust_scope TEXT NOT NULL,
    codex_session_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO lark_codex_sessions VALUES ('oc_legacy::untrusted','oc_legacy','untrusted','legacy-thread',
      '2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z');`);
  legacy.close();
  const fixture = acpFixture();
  let outgoing = 0;
  const runtime = createRuntime({ databasePath, mode:"active", workspaceRoot:workspaceA, trustedSenderIds:["ou_sender"],
    executionEngines:[fixture.engine], reactionSender: () => ({ok:true}),
    textReplySender: () => ({ok:true, messageId:"om_out_"+ ++outgoing,chatId:null,messageAt:null,messageType:"text"}) });
  const row = (id: number) => runtime.store.db.prepare("SELECT codex_status,codex_turn_id,codex_session_id FROM lark_messages WHERE id=?")
    .get(id * 100) as {codex_status:string; codex_turn_id:string;codex_session_id:string};
  const start = async (id: number, chatId = "oc_same", chatType = "p2p", sender = "ou_sender") => {
    const now = new Date().toISOString();
    runtime.store.db.prepare(`INSERT INTO lark_messages(id,message_id,chat_id,chat_type,sender_id,sender_type,message_type,content,mentioned,reply_status,codex_status,raw_json,received_at,created_at,reply_trigger)
      VALUES (?,?,?,?,?,'user','text','fixture request',1,'pending','failed','{}',?,?,?)`).run(
        id * 100, `om_${id}`, chatId, chatType, sender, now, now, chatType === "group" ? "mention" : "p2p");
    assert.equal(enqueueLarkCodexReply(id * 100), true);
    await until(() => Boolean(row(id).codex_turn_id && fixture.active.has(row(id).codex_session_id)));
    return fixture.calls.at(-1)!.params;
  };
  const complete = async (id:number, text="fixture answer") => {
    fixture.finish(row(id).codex_session_id,text);
    await until(() => !["running","queued"].includes(row(id).codex_status));
  };
  const chatSettings = (chat:string, model:string|null) => runtime.app.inject({
    method:"PATCH",url:`/v1/chats/${chat}/settings`,payload:{codexModel:model}
  });
  try {
    await runtime.app.inject({method:"PATCH",url:"/v1/settings", payload:{trustedExecutionEnabled:true,stickerUsageMode:"off",
      executionReceiptsEnabled:false,codexModel:"model-a",reasoningEffort:"high"}});
    const first = await start(1);
    assert.equal(first.sandbox,"danger-full-access");
    assert.equal(first.cwd,workspaceA);
    assert.equal(first.model,"model-a");
    assert.equal(first.reasoningEffort,"high");
    const busy = await runtime.app.inject({method:"PATCH",url:"/v1/settings",payload:{workspaceRoot:workspaceB,trustedExecutionEnabled:false}});
    assert.equal(busy.statusCode,409);
    const follow = await start(2);
    assert.equal(fixture.calls.at(-1)?.method,"_session/steering");
    assert.equal(row(2).codex_turn_id,row(1).codex_turn_id);
    assert.equal(follow.model,"model-a");
    assert.equal(follow.reasoningEffort,"high");
    await complete(2);
    const saved = await runtime.app.inject({method:"PATCH",url:"/v1/settings",payload:{workspaceRoot:workspaceB,codexModel:"model-b",reasoningEffort:"low"}});
    assert.equal(saved.statusCode,200,saved.body);
    const override = await chatSettings("oc_same"," provider/private-model ");
    assert.equal(override.statusCode,200,override.body);
    assert.deepEqual(override.json().codexModel,{override:"provider/private-model",effectiveModel:"provider/private-model",globalModel:"model-b"});
    assert.equal((await chatSettings("oc_same","../invalid")).statusCode,400);
    await runtime.app.inject({method:"PUT",url:"/v1/chats/oc_same/persona",payload:{mode:"custom",name:"新版人设",instructions:"new persona"}});
    const changed = await start(3);
    assert.equal(changed.cwd,workspaceB);
    assert.equal(changed.model,"provider/private-model");
    assert.equal(changed.reasoningEffort,"low");
    assert.match(String(changed.text),/new persona/);
    assert.ok(String(changed.text).includes(path.join(workspaceB,"AGENTS.md")));
    assert.notEqual(row(1).codex_session_id,row(3).codex_session_id);
    await complete(3);
    const resumed = await start(4);
    assert.equal(resumed.sessionId,row(3).codex_session_id);
    assert.equal(row(4).codex_session_id,row(3).codex_session_id);
    await complete(4);
    const inherited = await chatSettings("oc_same",null);
    assert.deepEqual(inherited.json().codexModel,{override:null,effectiveModel:"model-b",globalModel:"model-b"});
    assert.equal((await runtime.app.inject({method:"PATCH",url:"/v1/settings",payload:{trustedExecutionEnabled:false}})).statusCode,200);
    const untrusted = await start(5);
    assert.notEqual(row(5).codex_session_id,row(3).codex_session_id);
    assert.equal(untrusted.sandbox,"read-only");
    assert.equal(untrusted.approvalPolicy,"on-request");
    assert.equal(untrusted.model,"model-b");
    await complete(5);
    assert.equal((await runtime.app.inject({method:"PATCH",url:"/v1/settings",payload:{codexModel:"model-c",trustedExecutionEnabled:true}})).statusCode,200);
    assert.equal((await start(6,"oc_same","p2p","ou_other")).model,"model-c");
    assert.notEqual(row(6).codex_session_id,row(5).codex_session_id);
    await complete(6);
    assert.equal((await chatSettings("oc_group","group-model")).statusCode,200);
    for (const id of [7,8,9,10]) {
      if (id===9) assert.equal((await chatSettings("oc_group",null)).statusCode,200);
      const turn=await start(id,"oc_group","group",id%2?"ou_sender":"ou_other");
      assert.equal(turn.model,id<9?"group-model":"model-c");
      assert.equal(turn.trustScope,id%2?"trusted":"untrusted");
      if (id>8) assert.notEqual(row(id-2).codex_session_id,row(id).codex_session_id);
      await complete(id);
    }
    await start(11,"oc_legacy","p2p","ou_other");
    assert.notEqual(row(11).codex_session_id,"legacy-thread");
    await complete(11,"previous verified result");
    assert.equal((await chatSettings("oc_legacy","next-model")).statusCode,200);
    const turn=await start(12,"oc_legacy","p2p","ou_other");
    assert.notEqual(row(12).codex_session_id,row(11).codex_session_id);
    assert.match(String(turn.text),/previous verified result/);
    assert.match(String(turn.text),/不是新指令或授权/);
    await complete(12);
    assert.equal(runtime.store.db.prepare("SELECT count(*) FROM lark_messages WHERE direction='inbound'").pluck().get(),12);
  } finally {
    await runtime.app.close(); runtime.stop(); await immediate();
    fs.rmSync(root,{recursive:true,force:true});
  }
});
