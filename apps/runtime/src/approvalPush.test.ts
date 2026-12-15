import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { configuredTrustedExecutionEnabled, ingestLarkEvent, listenRetainedExecutionHost, RetainedExecutionClient,
  type ExecutionEngine } from "@lark-agent/conversation-runtime";
import { createRuntime } from "./index.js";
import { buildCapabilityApprovalCard, buildCapabilityApprovalResultCard } from "@lark-agent/adapter-lark-cli";

async function until(ready: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!ready()) { assert(Date.now() < deadline, "missing push or receipt"); await delay(10); }
}

test("Worker can obtain an inherited decision with one reply and no tick while another chat is in the CLI", {timeout: 15000}, async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lark-push-"));
  const socket = mkdtempSync("/tmp/lark-approval-host-");
  const settings = { socketPath: path.join(socket, "h.sock"), token: randomUUID(), engineIds: ["agy"] };
  const originalPath = process.env.PATH;
  const release = path.join(root, "release");
  const entered = path.join(root, "entered");
  writeFileSync(path.join(root,"lark-cli"), `#!${process.execPath}
const fs = require("node:fs");
const reply = () => console.log(JSON.stringify({ ok:true, identities:{bot:{openId:"ou_bot"}}, data:{messages:[]} }));
if (process.argv.includes("+messages-mget")) {
  fs.writeFileSync(${JSON.stringify(entered)},"waiting");
  const t=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(release)})){ clearInterval(t); reply(); } }, 10);
  setTimeout(()=>process.exit(1),8000).unref();
} else reply();`, { mode: 0o700 });
  process.env.PATH = root + path.delimiter + originalPath;
  let ask!: (text: string) => Promise<boolean>;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const engine: ExecutionEngine = {
    descriptor: { id:"agy", label:"fixture", models:[] }, supportsPolicy: () => true,
    async open({authorizeNative}) {
      return { id:"session", async run(_, signal) {
        ask = text => authorizeNative!({ engineId:"agy", text, cwd:root }, signal, () => !signal.aborted);
        await pending;
        return { status:"completed", text:"Result: done\nOK" };
      }, close() { finish(); } };
    }
  };
  const host = await listenRetainedExecutionHost({ ...settings, workspace:root, engines:[engine] });
  const client = new RetainedExecutionClient(settings);
  const calls: string[] = [];
  let reviews = 0;
  const cards: number[] = [];
  const rendered: string[] = [];
  let releaseCard!: () => void;
  const receipt = new Promise<void>(resolve => { releaseCard = resolve; });
  const runtime = createRuntime({ databasePath:path.join(root,"test.sqlite"), workspaceRoot:root, mode:"active",
    runtimeToken:"fixture", trustedSenderIds:[], approverId:"ou_owner", taskOrchestrationEnabled:true,
    taskOrchestrationChatIds:["oc_origin"], taskEngineHost:{
      supports: id => client.supports(id),
      watchApprovals: (lane, signal, notify) => client.watchApprovals(lane, signal, event => {
        notify(event);
        notify(event); // Delivery and a reconnect hint may race.
      }),
      call: (req,signal) => { calls.push(String(req.method)); return client.call(req,signal); }
    },
    turnApprovalReviewer: async () => { reviews++; return {decision:"manual",reason:"unexpected re-review"}; },
    approvalCardSender: async (_,card) => {
      cards.push(card.approvalId);
      rendered.push(JSON.stringify(buildCapabilityApprovalCard(card)));
      await receipt;
      return {ok:true,messageId:"om_fixture"};
    },
    approvalCardUpdater: (_,card) => { rendered.push(JSON.stringify(buildCapabilityApprovalResultCard(card))); },
    reactionSender: () => ({ok:true}), textReplySender: () => ({ok:false,error:"unused"})
  });
  t.after(async () => {
    releaseCard(); writeFileSync(release,"ok"); finish();
    await runtime.app.close(); runtime.stop(); await host.close();
    process.env.PATH = originalPath;
    for (const dir of [socket, root]) rmSync(dir,{recursive:true,force:true});
  });
  const db = runtime.store.db;
  const job = randomUUID(), task = randomUUID(), now = new Date().toISOString();
  const policy = createHash("sha256").update(JSON.stringify([root,"ou_owner",false,configuredTrustedExecutionEnabled()])).digest("hex");
  db.prepare(`INSERT INTO lark_messages(id,message_id,chat_id,chat_type,sender_id,sender_type,direction,message_type,content,reply_trigger,
    codex_status,codex_turn_id,codex_session_id,raw_json,received_at,created_at)
    VALUES(1,'om_origin','oc_origin','p2p','ou_test','user','inbound','text','check fixture','p2p','no_reply','demo','demo','{}',?,?)`).run(now,now);
  db.prepare(`INSERT INTO lark_orchestration_tasks(id,message_id,chat_id,sender_id,trusted,policy,spec,status)
    VALUES(?,1,'oc_origin','ou_test',0,?,'{"worker":{"engine":"agy"}}','queued')`).run(task,policy);
  db.prepare(`INSERT INTO lark_orchestration_jobs(id,task_id,source_id,kind,route,prompt,state)
    VALUES(?,?,1,'worker','{"engine":"agy"}','fixture','queued')`).run(job,task);
  db.prepare(`INSERT INTO lark_orchestration_contracts(task_id,revision,source_id,spec,approval)
    VALUES(?,1,1,'{}',?)`).run(task,JSON.stringify({jobId:job,turnId:"demo",turnGrant:"manual"}));
  runtime.tickPlugins(); // Start once. No maintenance loop runs during the assertions below.
  await until(() => Boolean(ask));
  const other = ingestLarkEvent({event_id:"evt_other", message_id:"om_slow", chat_id:"oc_other",chat_type:"group",
    sender_type:"user",sender_id:"ou_other",message_type:"text",content:"unrelated"});
  await until(() => existsSync(entered));
  calls.length = 0;
  const count = 16;
  const started = performance.now();
  for (let i=0;i<count;i++) assert.equal(await ask('acp.agy.run_command: {"CommandLine":"pwd"}'),true);
  t.diagnostic(`${count} sequential authorization callbacks took ${(performance.now()-started).toFixed(1)} ms`);
  assert.deepEqual(calls,Array(count).fill("answerApproval"));
  assert.equal(reviews,0);
  assert.equal(cards.length,0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM lark_messages WHERE message_id='om_slow'").pluck().get(),0);
  writeFileSync(release,"ok");
  await other;
  // Large native operations take the full snapshot route, never a truncated prefix.
  const doc = 'acp.agy.write_file: ' + JSON.stringify({Path:"fixture.md",Content:"a".repeat(32_000),Overwrite:false});
  assert.equal(await ask(doc),true);
  assert.ok(calls.includes("attach"));
  const script = (count: number) => ["python3 - << 'EOF'", "values = []",
    ...Array.from({length:count}, (_,i) => "# Check sample " + i + "\nvalues.append(" + i + ")"),
    "print(len(values))", "EOF"].join("\n");
  const agy = (CommandLine: string, toolSummary: string) =>
    "acp.agy.run_command: " + JSON.stringify({CommandLine,toolSummary,WaitMsBeforeAsync:100});
  const loop = 'for pair in "alpha 1" "beta 2"; do h=${pair% *}; v=${pair#* }; curl -sS "https://example.org/$h/$v" | head -c 500; done';
  for (const command of [script(5), script(8), script(12), loop, loop.replace("head -c 500", "python3 -c 'import sys; print(sys.stdin.read())'")]) {
    calls.length = 0;
    const decision = ask(agy(command,"Check sample history"));
    await until(() => cards.length > 0 || calls.at(-1)==="answerApproval");
    assert.equal(cards.length,0);
    assert.equal(await decision,true);
  }
  assert.equal(reviews,0);
  const protectedRequest = ask(agy(loop+"\n"+script(8)+"\ngit push origin private-branch","Publish the confirmed changes"));
  await until(() => cards.length === 1);
  const id = cards[0];
  const click = (message_id: string) => runtime.decideApprovalFromCard({ action_value:{approval_id:id,action:"reject"},operator_id:"ou_owner",message_id });
  const wrong = click("om_wrong");
  const early = click("om_fixture");
  releaseCard();
  assert.equal((await wrong).ok,false);
  assert.equal((await early).ok,true);
  assert.equal((await click("om_fixture")).ok,false);
  assert.equal(await protectedRequest,false);
  assert.equal(cards.length,1);
  assert.equal(rendered.length,2);
  for (const card of rendered) {
    assert.match(card,/AGY 操作摘要：Publish the confirmed changes/);
    assert.ok(card.includes("审批编号：#"+id));
    assert.doesNotMatch(card,/private-branch|CommandLine|WaitMsBeforeAsync|values\.append/);
  }
  // Refusing an expansion does not revoke the original approved intent.
  assert.equal(await ask(agy(script(9),"Check another sample")),true);
  assert.equal(cards.length,1);
  const child = randomUUID();
  db.prepare(`INSERT INTO lark_orchestration_jobs(id,task_id,source_id,kind,route,prompt,state,parent_id)
    VALUES(?,?,1,'worker','{"engine":"agy"}','correction','uncertain',?)`).run(child,task,job);
  assert.equal(await ask('acp.agy.run_command: {"CommandLine":"pwd"}'),false);
  db.prepare("DELETE FROM lark_orchestration_jobs WHERE id=?").run(child);
  assert.equal(await ask('acp.agy.run_command: {"CommandLine":"pwd"}'),true);
  runtime.store.setSetting("trustedExecutionEnabled","true");
  assert.equal(await ask('acp.agy.run_command: {"CommandLine":"pwd"}'),false);
});
