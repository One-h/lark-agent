import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createNativeAcpExecutionEngine } from "./nativeAcpExecutionEngine.js";
import type { ExecutionNativeApproval } from "./executionEngines.js";

const fakeAgent = `
const {createInterface}=require('node:readline');
const {existsSync}=require('node:fs');
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const sessionId='permission-session', toolCallId='write-1';
const input={path:'/approved/result.txt',content:'approved content'};
const options=[{optionId:'once',name:'Allow once',kind:'allow_once'},{optionId:'reject',name:'Reject',kind:'reject_once'}];
const update=fields=>send({method:'session/update',params:{sessionId,update:{toolCallId,...fields}}});
let promptId, scenario, outcomes=[];
function request(id) {
 const toolName=scenario==='sticker-search'?'mcp_lark_stickers_search':scenario==='wrong-name'?'shell':'write';
 const rawInput=scenario==='wrong-arguments'||scenario==='long-mismatch'?{...input,content:input.content+'-changed'}:input;
 send({id,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId,name:toolName,title:input.path,kind:'edit',status:'in_progress',rawInput},options}});
}
createInterface({input:process.stdin}).on('line',line=>{
 const message=JSON.parse(line);
 if(message.method==='initialize') return send({id:message.id,result:{protocolVersion:1,agentCapabilities:{},agentInfo:{name:'fixture',version:'1'}}});
 if(message.method==='session/new') return send({id:message.id,result:{sessionId}});
 if(message.method==='session/prompt') {
  promptId=message.id;scenario=message.params.prompt[0].text;outcomes=[];
  const declaredName=scenario==='sticker-search'?'mcp_lark_stickers_search':'write';
  if(scenario!=='update-only') update({sessionUpdate:'tool_call',name:declaredName,title:declaredName,kind:'edit',status:'pending',...(scenario==='missing-initial-args'?{}:{rawInput:{}})});
  update({sessionUpdate:'tool_call_update',title:declaredName,status:'in_progress',rawInput:input});
  request(101);
  if(scenario==='change-during-approval') {
   const timer=setInterval(()=>{
    if(!existsSync('approval-started')) return;
    clearInterval(timer);
    update({sessionUpdate:'tool_call_update',status:'in_progress',rawInput:{...input,content:'changed after approval began'}});
   },5);
   timer.unref();
  }
  return;
 }
 if(message.id===101 || message.id===102) {
  outcomes.push(message.result.outcome);
  if(scenario==='repeat' && message.id===101) return request(102);
  send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(outcomes)}}}});
  send({id:promptId,result:{stopReason:'end_turn'}});
 }
});
`;

async function exercise(scenario: string, authorize: ExecutionNativeApproval, mcpServers?: Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>) {
  const directory = await mkdtemp(path.join(tmpdir(), "native-acp-approval-"));
  const launcher = path.join(directory, "ordinary.cjs"), restrictedLauncher = path.join(directory, "restricted.cjs");
  const fixture = scenario === "long" || scenario === "long-mismatch"
    ? fakeAgent.replace("'approved content'", "'x'.repeat(300_000)+'-end'")
    : fakeAgent;
  const source = "#!" + process.execPath + "\n" + fixture;
  await Promise.all([writeFile(launcher, source, { mode: 0o700 }), writeFile(restrictedLauncher, source, { mode: 0o700 })]);
  const engine = createNativeAcpExecutionEngine("opencode", { launcher, restrictedLauncher, models: [] });
  try {
    const signal = AbortSignal.timeout(5_000);
    const session = await engine.open({ sessionId: null, model: null, policy: { cwd: directory, trustScope: "untrusted", sandbox: "read-only", approvalPolicy: "on-request" }, signal, authorizeNative: authorize, mcpServers });
    try {
      const result = await session.run(scenario, signal);
      assert.equal(result.status, "completed");
      if (result.status !== "completed") throw new Error("Expected completed fixture turn");
      return JSON.parse(result.text);
    } finally { await session.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}

const selected = { outcome: "selected", optionId: "once" };
const cancelled = { outcome: "cancelled" };

test("long ACP operations reach approval intact and a changed suffix invalidates the request", async () => {
  const approved: string[] = [];
  const check: ExecutionNativeApproval = async operation => { approved.push(operation.text); return true; };
  assert.deepEqual(await exercise("long", check), [selected]);
  assert.ok(approved[0].includes("x".repeat(300_000) + "-end"));
  assert.deepEqual(await exercise("long-mismatch", check), [cancelled]);
  assert.equal(approved.length, 1);
});

test("native ACP authorizes finalized OpenCode arguments despite a display-title change", async () => {
  const operations: string[] = [];
  const outcomes = await exercise("approve", async (operation, signal, current) => {
    operations.push(operation.text);
    assert.equal(signal.aborted, false);
    assert.equal(current(), true);
    return true;
  });
  assert.deepEqual(outcomes, [selected]);
  assert.equal(operations.length, 1);
  assert.match(operations[0]!, /write/);
  assert.match(operations[0]!, /\/approved\/result\.txt/);
  assert.match(operations[0]!, /approved content/);
});

test("OpenCode can finish streaming arguments after an initial call with no rawInput", async () => {
  let calls = 0;
  assert.deepEqual(await exercise("missing-initial-args", async operation => {
    calls++; assert.match(operation.text, /approved content/); return true;
  }), [selected]);
  assert.equal(calls, 1);
});

for (const scenario of ["wrong-arguments", "wrong-name", "update-only"]) {
  test(`native ACP refuses ${scenario} before asking the owner`, async () => {
    let calls = 0;
    assert.deepEqual(await exercise(scenario, async () => { calls++; return true; }), [cancelled]);
    assert.equal(calls, 0);
  });
}

test("native ACP cancels in-flight approval when tool arguments change", async () => {
  let calls = 0, invalidated = false;
  const outcomes = await exercise("change-during-approval", async (operation, signal, current) => {
    calls++;
    await writeFile(path.join(operation.cwd, "approval-started"), "ready");
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    invalidated = signal.aborted && !current();
    return true;
  });
  assert.deepEqual(outcomes, [cancelled]);
  assert.equal(calls, 1);
  assert.equal(invalidated, true);
});

test("native ACP accepts a tool approval only once", async () => {
  let calls = 0;
  assert.deepEqual(await exercise("repeat", async () => { calls++; return true; }), [selected, cancelled]);
  assert.equal(calls, 1);
});

test("native ACP auto-allows builtin lark_stickers MCP tools only when lark_stickers server is mounted", async () => {
  let calls = 0;
  const stickerServer = [{ name: "lark_stickers", command: process.execPath, args: [], env: [] }];
  assert.deepEqual(await exercise("sticker-search", async () => { calls++; return true; }, stickerServer), [selected]);
  assert.equal(calls, 0);

  // Without lark_stickers mounted, the same tool name still requires owner authorization.
  assert.deepEqual(await exercise("sticker-search", async () => { calls++; return true; }, []), [selected]);
  assert.equal(calls, 1);
});

test("ACP discovery reads grouped and legacy choices without sending a prompt or mounting MCP", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "acp-discovery-"));
  try {
    const launcher = path.join(directory, "discover.cjs");
    for (const state of [
      { configOptions: [{ type: "select", category: "model", id: "provider", name: "Model", currentValue: "x",
        options: [{ group: "a", name: "A", options: [{ value: "x", name: "Example" }] }] }] },
      { models: { availableModels: [{ modelId: "x", name: "Example" }] } }
    ]) {
      const source = fakeAgent.replace("result:{sessionId}", "result:{sessionId,...(message.params.mcpServers.length ? {} : " + JSON.stringify(state) + ")}");
      await writeFile(launcher, "#!" + process.execPath + "\n" + source, { mode: 0o700 });
      const engine = createNativeAcpExecutionEngine("opencode", { launcher, models: [] });
      const result = await engine.probe!(AbortSignal.timeout(3000));
      assert.deepEqual(result.modelOptions, [{ id: "x", displayName: "Example" }]);
    }
    await writeFile(launcher, "#!" + process.execPath + "\nsetInterval(()=>{},1000)");
    const engine = createNativeAcpExecutionEngine("opencode", { launcher, models: [] });
    assert.equal((await engine.probe!(AbortSignal.timeout(100))).discoveryFailed, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

const steerFixture = `
const {createInterface}=require('node:readline');
const send=x=>console.log(JSON.stringify({jsonrpc:'2.0',...x}));
const result=(id,r)=>send({id,result:r});
const sessionId='test', isAgy=process.argv.includes('acp') && process.argv.includes('--disable-telemetry');
const update=text=>send({method:'session/update', params:{sessionId, update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
const parts=[];
let pending;
createInterface({input:process.stdin}).on('line',line=>{
 const {method,id,params}=JSON.parse(line);
 if(method==='initialize')return result(id,{protocolVersion:1,agentInfo:{name:'fixture',version:'0.108.1'},agentCapabilities:{},
  ...(!isAgy&&{_meta:{steering:{supported:true}}})});
 if(method==='session/new') {
  const mode=process.env.INITIAL_AGENT_MODE||'default';
  return result(id,{sessionId,modes:{currentModeId:mode,availableModes:[{id:mode,name:mode}]}});
 }
 if(method==='session/prompt'){
  if(pending!==undefined){
   if(!isAgy)process.exit(3);
   result(pending,{stopReason:'end_turn'});
  }
  pending=id; parts.push(params.prompt[0].text);
  if(parts.length===1)update('stale fragment');
  if(parts.length===3)setTimeout(()=>{update(parts.join('-'));result(pending,{stopReason:'end_turn'});},30);
 }
 if(method==='_session/steering'){
  if(isAgy||params._meta?.steering?.idleBehavior!=='promptRequired')process.exit(4);
  parts.push(params.prompt[0].text);result(id,{outcome:'injected'});
  if(parts.length===3){update(parts.join('-'));result(pending,{stopReason:'end_turn'});}
 }
});
`;

for (const engineId of ["codex","dsh","agy","opencode","claude"] as const) {
  test(`${engineId} ACP keeps two successive corrections in the original restricted run`, async t => {
    const dir = await mkdtemp(path.join(tmpdir(),"lark-acp-steering-"));
    t.after(() => rm(dir,{recursive:true,force:true}));
    if (engineId === "codex") {
      const previous = process.env.CODEX_HOME;
      process.env.CODEX_HOME = dir;
      t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
    }
    const launcher = path.join(dir,"agent.cjs"), restrictedLauncher = path.join(dir,"restricted.cjs");
    for (const file of [launcher,restrictedLauncher]) await writeFile(file,"#!" + process.execPath + "\n" + steerFixture,{mode:0o700});
    const engine = createNativeAcpExecutionEngine(engineId,{launcher,restrictedLauncher,models:[]});
    const signal = AbortSignal.timeout(5_000);
    const session = await engine.open({sessionId:null, model:null, policy:{trustScope:"untrusted", sandbox:"read-only",
      approvalPolicy:"on-request",cwd:dir},signal,authorizeNative:async()=>false});
    try {
      let done=false;
      let streamed!: () => void;
      const chunk = new Promise<void>(resolve => { streamed = resolve; });
      const run=session.run("first",signal,event => {
        if (event.type === "text-delta" && event.text === "stale fragment") streamed();
      }).finally(()=>{done=true;});
      await Promise.race([chunk, run.then(() => assert.fail("Expected first input to stay active"))]);
      assert.equal(await session.steer?.("second",signal),"injected");
      assert.equal(done,false);
      assert.equal(await session.steer?.("third",signal),"injected");
      assert.deepEqual(await run,{status:"completed",text:"first-second-third"});
      assert.equal(await session.steer?.("late",signal),"idle");
    } finally {await session.close();}
  });
}
