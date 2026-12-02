import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as immediate } from "node:timers/promises";
import test from "node:test";
import Database from "better-sqlite3";
import { enqueueLarkCodexReply, parseLarkExecutionConfigs, reconcilePendingLarkThreadArchives } from "@lark-agent/conversation-runtime";
import { codexAppServer } from "../../../packages/conversation-runtime/src/codexRuntime.js";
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
  const log = path.join(root, "rpc.jsonl"); const executable = path.join(root, "codex.mjs");
  fs.writeFileSync(executable, `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";
const send = x => process.stdout.write(JSON.stringify(x) + "\\n");
let thread = 0; let turn = 0; let currentThread = "";
readline.createInterface({input: process.stdin}).on("line", line => {
  const m = JSON.parse(line); fs.appendFileSync(${JSON.stringify(log)}, line + "\\n");
  if (m.method === "thread/start") { currentThread = "settings-thread-" + (++thread); send({id:m.id,result:{thread:{id:currentThread}}}); }
  else if (m.method === "thread/resume") { currentThread=m.params.threadId; send({id:m.id,result:{thread:{id:currentThread}}}); }
  else if (m.method === "thread/loaded/list") send({id:m.id,result:{data:currentThread?[currentThread]:[],nextCursor:null}});
  else if (m.method === "thread/list") send({id:m.id,result:{data:!m.params.archived&&currentThread?[{id:currentThread}]:[],nextCursor:null}});
  else if (m.method === "thread/read") send({id:m.id,result:{thread:{id:m.params.threadId,status:{type:"idle"}}}});
  else if (m.method === "thread/turns/list") send({id:m.id,result:{data:[{id:"old-turn",status:"completed"}]}});
  else if (m.method === "fixture/unload") { currentThread = ""; send({id:m.id,result:{}}); }
  else if (m.method === "turn/start") send({id:m.id,result:{turn:{id:"settings-turn-" + (++turn),status:"inProgress"}}});
  else if (m.method === "fixture/complete") {
    send({id:m.id,result:{}});
    const turnId="settings-turn-" + turn;
    send({method:"item/completed",params:{threadId:currentThread,turnId,item:{id:"answer-"+turn,type:"agentMessage",phase:"final_answer",text:"<lark-no-reply/>"}}});
    send({method:"turn/completed",params:{threadId:currentThread,turn:{id:turnId,status:"completed"}}});
  } else if (m.method) send({id:m.id,result:{}});
});
`);
  fs.chmodSync(executable, 0o755);
  const oldExecutable = process.env.CODEX_EXECUTABLE; process.env.CODEX_EXECUTABLE = executable;
  const runtime = createRuntime({databasePath, mode: "active", workspaceRoot: workspaceA, trustedSenderIds: ["ou_sender"], reactionSender: () => ({ok: true})});
  const row = (id: number) => runtime.store.db.prepare("SELECT codex_status,codex_turn_id,codex_session_id,codex_task_dir FROM lark_messages WHERE id=?").get(id) as {codex_status: string; codex_turn_id: string; codex_session_id: string; codex_task_dir: string};
  const records = () => fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const start = async (id: number, expectedTurn = id, chatId = "oc_same", chatType = "p2p", sender = "ou_sender") => {
    const now = new Date().toISOString();
    runtime.store.db.prepare(`INSERT INTO lark_messages(id,message_id,chat_id,chat_type,sender_id,sender_type,message_type,content,mentioned,reply_status,codex_status,raw_json,received_at,created_at)
      VALUES (?,?,?,?,?,'user','text','fixture request',1,'pending','failed','{}',?,?)`).run(id, `om_${id}`, chatId, chatType, sender, now, now);
    assert.equal(enqueueLarkCodexReply(id), true);
    await until(() => row(id).codex_turn_id === `settings-turn-${expectedTurn}`);
  };
  const snapshots = (id: number) => parseLarkExecutionConfigs(fs.readFileSync(path.join(row(id).codex_task_dir, "execution-configs.jsonl"), "utf8"));
  const complete = async (id: number) => {
    await codexAppServer.request("fixture/complete", {});
    await until(() => row(id).codex_status === "no_reply");
  };
  const chatSettings = (chat: string, model: string | null) => runtime.app.inject({
    method: "PATCH", url: `/v1/chats/${chat}/settings`, payload: { codexModel: model }
  });
  const binding = (key: string) => runtime.store.db.prepare("SELECT codex_session_id, codex_model FROM lark_codex_sessions WHERE session_key=?").get(key);
  try {
    await runtime.app.inject({method: "PATCH", url: "/v1/settings", payload: {trustedExecutionEnabled: true, stickerUsageMode: "off", executionReceiptsEnabled: false, codexModel: "model-a", reasoningEffort: "high"}});
    await start(1);
    let calls = records();
    assert.equal(calls.find(r => r.method === "thread/start").params.sandbox, "danger-full-access");
    assert.equal(calls.find(r => r.method === "turn/start").params.cwd, workspaceA);
    assert.equal(snapshots(1)[0].model, "model-a");
    assert.equal(snapshots(1)[0].reasoningEffort, "high");
    assert.equal(snapshots(1)[0].sandbox, "danger-full-access");
    const busy = await runtime.app.inject({method: "PATCH", url: "/v1/settings", payload: {workspaceRoot: workspaceB, trustedExecutionEnabled: false}});
    assert.equal(busy.statusCode, 409);
    await runtime.app.inject({method: "PATCH", url: "/v1/settings", payload: {codexModel: "model-b", reasoningEffort: "low"}});
    const p2pOverride = await chatSettings("oc_same", " provider/private-model ");
    assert.equal(p2pOverride.statusCode, 200, p2pOverride.body);
    assert.deepEqual(p2pOverride.json().codexModel, { override: "provider/private-model", effectiveModel: "provider/private-model", globalModel: "model-b" });
    assert.equal((await chatSettings("oc_same", "../invalid")).statusCode, 400);
    await runtime.app.inject({method: "PUT", url: "/v1/chats/oc_same/persona", payload: {mode: "custom", name: "新版人设", instructions: "new persona"}});
    await start(2, 1);
    await until(() => fs.existsSync(path.join(row(2).codex_task_dir, "execution-configs.jsonl")));
    assert.equal(snapshots(2)[0].action, "turn/steer");
    assert.equal(snapshots(2)[0].model, "model-a");
    assert.equal(snapshots(2)[0].reasoningEffort, "high");
    assert.equal(snapshots(2)[0].persona.mode, "default");
    const detail = (await runtime.app.inject({method: "GET", url: "/v1/messages/2"})).json();
    assert.deepEqual(detail.executionConfigs, snapshots(2));
    await complete(1);
    runtime.store.db.prepare("DELETE FROM settings WHERE key LIKE 'codex.threadWorkspace:%'").run();
    const saved = await runtime.app.inject({method: "PATCH", url: "/v1/settings", payload: {workspaceRoot: workspaceB}});
    assert.equal(saved.statusCode, 200, saved.body);
    await start(3, 2);
    calls = records();
    const switched = calls.filter(r => r.method === "thread/start").at(-1);
    assert.equal(calls.some(r => r.method === "thread/resume"), false);
    assert.equal(switched.params.cwd, workspaceB);
    assert.equal(switched.params.model, "provider/private-model");
    assert.notEqual(row(1).codex_session_id, row(3).codex_session_id);
    assert.deepEqual(binding("oc_same::trusted"), { codex_session_id: row(3).codex_session_id, codex_model: "provider/private-model" });
    assert.equal(snapshots(3)[0].model, "provider/private-model");
    assert.equal(snapshots(3)[0].reasoningEffort, "low");
    assert.equal(snapshots(3)[0].persona.name, "新版人设");
    const secondTurn = calls.filter(r => r.method === "turn/start")[1];
    assert.equal(secondTurn.params.cwd, workspaceB);
    assert(JSON.stringify(secondTurn.params.input).includes(path.join(workspaceB, "AGENTS.md")));
    const artifact = JSON.parse(fs.readFileSync(path.join(row(3).codex_task_dir, "resume-session.json"), "utf8"));
    assert.equal(artifact.workspaceRoot, workspaceB);
    assert.equal(artifact.promptMode, "full");
    await complete(3);
    await codexAppServer.request("fixture/unload", {});
    await start(4, 3);
    const resumed = records().filter(r => r.method === "thread/resume").at(-1);
    assert.equal(resumed.params.threadId, row(3).codex_session_id);
    assert.equal(resumed.params.model, "provider/private-model");
    assert.equal(row(4).codex_session_id, row(3).codex_session_id);
    await complete(4);
    const inherited = await chatSettings("oc_same", null);
    assert.deepEqual(inherited.json().codexModel, { override: null, effectiveModel: "model-b", globalModel: "model-b" });
    assert.equal((await runtime.app.inject({method: "PATCH", url: "/v1/settings", payload: {trustedExecutionEnabled: false}})).statusCode, 200);
    await start(5, 4);
    calls = records();
    assert.notEqual(row(5).codex_session_id, row(3).codex_session_id);
    const untrusted = calls.filter(r => r.method === "thread/start").at(-1);
    assert.equal(untrusted.params.sandbox, "read-only");
    assert.equal(untrusted.params.approvalPolicy, "on-request");
    assert.equal(untrusted.params.model, "model-b");
    assert.equal(calls.filter(r => r.method === "turn/start").at(-1).params.cwd, workspaceB);
    assert.equal(snapshots(5)[0].sandbox, "read-only");
    await complete(5);
    assert.equal((await runtime.app.inject({method: "PATCH", url: "/v1/settings", payload: {codexModel: "model-c", trustedExecutionEnabled: true}})).statusCode, 200);
    await start(6, 5, "oc_same", "p2p", "ou_other");
    assert.notEqual(row(6).codex_session_id, row(5).codex_session_id);
    assert.equal(snapshots(6)[0].model, "model-c");
    await complete(6);
    assert.equal((await chatSettings("oc_group", "group-model")).statusCode, 200);
    await start(7, 6, "oc_group", "group"); await complete(7);
    await start(8, 7, "oc_group", "group", "ou_other"); await complete(8);
    assert.equal((await chatSettings("oc_group", null)).statusCode, 200);
    await start(9, 8, "oc_group", "group"); await complete(9);
    await start(10, 9, "oc_group", "group", "ou_other"); await complete(10);
    for (const [old, fresh, scope] of [[7, 9, "trusted"], [8, 10, "untrusted"]] as const) {
      assert.notEqual(row(old).codex_session_id, row(fresh).codex_session_id);
      assert.equal(snapshots(old)[0].model, "group-model");
      assert.equal(snapshots(fresh)[0].model, "model-c");
      assert.deepEqual(binding(`oc_group::main-v2::${scope}`), {codex_session_id: row(fresh).codex_session_id, codex_model: "model-c"});
    }
    assert.deepEqual(binding("oc_legacy::untrusted"), {codex_session_id: "legacy-thread", codex_model: null});
    await start(11, 10, "oc_legacy", "p2p", "ou_other"); await complete(11);
    assert.notEqual(row(11).codex_session_id, "legacy-thread");
    assert.deepEqual(binding("oc_legacy::untrusted"), {codex_session_id: row(11).codex_session_id, codex_model: "model-c"});
    assert.deepEqual(records().filter(r => r.method === "thread/resume").map(r => r.params.threadId), [row(3).codex_session_id]);
    const oldThread = row(11).codex_session_id;
    runtime.store.db.prepare("UPDATE lark_messages SET codex_status='answered',reply_status='sent',reply_sent_at=?,codex_reply='previous verified result' WHERE id=11").run(new Date().toISOString());
    runtime.store.db.prepare("DELETE FROM lark_codex_archive_queue WHERE thread_id=?").run(oldThread);
    assert.equal((await chatSettings("oc_legacy", "next-model")).statusCode, 200);
    await start(12, 11, "oc_legacy", "p2p", "ou_other");
    const turn = records().filter(r => r.method === "turn/start").at(-1);
    assert.notEqual(turn.params.threadId, oldThread);
    assert.match(turn.params.input[0].text, /previous verified result/);
    assert.match(turn.params.input[0].text, /不是新指令或授权/);
    assert(runtime.store.db.prepare("SELECT 1 FROM lark_codex_archive_queue WHERE thread_id=?").get(oldThread));
    await complete(12);
    await reconcilePendingLarkThreadArchives(new Date(Date.now() + 86400_000).toISOString());
    assert(records().some(r => r.method === "thread/archive" && r.params.threadId === oldThread));
    assert.equal(runtime.store.db.prepare("SELECT 1 FROM lark_codex_archive_queue WHERE thread_id=?").get(oldThread), undefined);
    assert.equal((runtime.store.db.prepare("SELECT count(*) AS n FROM lark_messages").get() as {n: number}).n, 12);
  } finally {
    await runtime.app.close(); runtime.stop(); await immediate();
    if (oldExecutable === undefined) delete process.env.CODEX_EXECUTABLE; else process.env.CODEX_EXECUTABLE = oldExecutable;
    fs.rmSync(root, {recursive: true, force: true});
  }
});
