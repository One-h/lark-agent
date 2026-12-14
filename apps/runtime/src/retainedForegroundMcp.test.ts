import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { config as conversationConfig, createNativeAcpExecutionEngine, enqueueLarkCodexReply, getLarkMcpToolContext, retainedForegroundMcpBearer,
  RetainedExecutionClient, RetainedHostError, updateConversationExecutionSettings, uploadLarkStickers } from "@lark-agent/conversation-runtime";
import { createRuntime } from "./index.js";

async function until<T>(get: () => T | undefined | false, label: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = get();
    if (value !== undefined && value !== false) return value;
    assert(Date.now() < deadline, `Foreground fixture did not reach ${label}`);
    await delay(25);
  }
}

test("retained ACP shares foreground tools and recovers the original Forge receipt and staged media after restart", { timeout: 30_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-foreground-"));
  const socketRoot = fs.mkdtempSync("/tmp/lark-fg-");
  const socketPath = path.join(socketRoot, "e.sock");
  const token = randomBytes(32).toString("base64url");
  const retainedEngineHost = { socketPath, token, engineIds: ["dsh"] };
  const client = new RetainedExecutionClient(retainedEngineHost);
  const launcher = path.join(root, "fixture.mjs");
  const marker = (name: string) => path.join(root, name);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/OioAAAAASUVORK5CYII=";
  fs.writeFileSync(launcher, `#!${process.execPath}
import assert from "node:assert/strict";
import fs from "node:fs";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/client/index.js"))};
import { StdioClientTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/client/stdio.js"))};
assert(!process.env.LARK_AGENT_ENGINE_HOST_TOKEN && !process.env.LARK_AGENT_RUNTIME_TOKEN && !process.env.LARK_AGENT_MCP_TOKEN);
const send = value => console.log(JSON.stringify({jsonrpc:"2.0", ...value}));
const respond = (id, result) => send({id, result});
let tools, media;
const wait = async name => { while (!fs.existsSync(name)) await delay(20); };
async function handle({id, method, params}) {
  if (method === "initialize") return respond(id, {protocolVersion:1});
  if (method === "session/new") {
    assert.deepEqual(params.mcpServers.map(server => server.name), ["lark_tools", "lark_stickers"]);
    const [server] = params.mcpServers;
    const env = Object.fromEntries(server.env.map(({name, value}) => [name, value]));
    assert.deepEqual(Object.keys(env).sort(), ["LARK_AGENT_MCP_TOKEN", "LARK_AGENT_RUNTIME_URL"]);
    tools = new Client({name:"retained-acp-fixture", version:"1"});
    await tools.connect(new StdioClientTransport({command:server.command, args:server.args, env}));
    const mediaServer = params.mcpServers[1];
    const mediaEnv = Object.fromEntries(mediaServer.env.map(({name, value}) => [name, value]));
    assert.deepEqual(Object.keys(mediaEnv).sort(), ["LARK_AGENT_MCP_TOKEN", "LARK_AGENT_RUNTIME_URL"]);
    media = new Client({name:"fixture-media", version:"1"});
    await media.connect(new StdioClientTransport({command:mediaServer.command, args:mediaServer.args, env:mediaEnv}));
    return respond(id, {sessionId:"original-native-session"});
  }
  if (method === "session/prompt") {
    const context = params.prompt[0].text.match(/context_token=([A-Za-z0-9_-]{32})/)?.[1];
    assert(context);
    assert.match(params.prompt[0].text, /优先在原任务范围内下派/);
    assert.doesNotMatch(params.prompt[0].text, /仅在明确委派/);
    assert.equal(params.sessionId, "original-native-session");
    fs.appendFileSync(${JSON.stringify(marker("prompts"))}, ${JSON.stringify("prompt\n")});
    assert((await tools.listTools()).tools.some(tool => tool.name === "lark_task_orchestration"));
    const call = (input, context_token = context) => tools.callTool({ name:"lark_task_orchestration", arguments:{context_token, input} });
    assert.equal((await call({action:"list"}, "X".repeat(32))).isError, true);
    assert.deepEqual(JSON.parse((await call({action:"list"})).content[0].text), []);
    const configCall = input => tools.callTool({name:"lark_conversation_execution", arguments:{context_token:context, input}});
    assert((await tools.listTools()).tools.some(tool => tool.name === "lark_conversation_execution"));
    assert.equal((await configCall({action:"set",chatId:"oc_other",engineId:"codex"})).isError,true);
    const switched = await configCall({action:"set",engineId:"codex",model:"next-model"});
    assert.notEqual(switched.isError,true,JSON.stringify(switched.content));
    assert.deepEqual(JSON.parse(switched.content[0].text).effective,{engineId:"codex",model:"next-model"});
    const topicCall = input => tools.callTool({name:"lark_topic_enrollment", arguments:{context_token:context, input}});
    assert((await tools.listTools()).tools.some(tool => tool.name === "lark_topic_enrollment"));
    const joined = await topicCall({action:"join"});
    assert.notEqual(joined.isError,true,JSON.stringify(joined.content));
    assert.deepEqual(JSON.parse(joined.content[0].text),{chatId:"oc_fixture",threadId:"omt_fixture",globalEnabled:true,enrolled:true,action:"join"});
    assert.equal(JSON.parse((await topicCall({action:"get"})).content[0].text).enrolled,true);
    const left = await topicCall({action:"leave"});
    assert.notEqual(left.isError,true,JSON.stringify(left.content));
    assert.equal(JSON.parse(left.content[0].text).enrolled,false);
    const prompt = params.prompt[0].text;
    assert.match(prompt, /当前发送人已通过可信校验.*可直接使用本机工具、CLI 和网络 API/);
    assert.match(prompt, /MCP 缺少某个工具时.*接口或脚本/);
    assert.match(prompt, /历史答复都不能证明权限被拒绝/);
    assert.match(prompt, /人设只影响表达/);
    assert.match(prompt, /仅对主动外联.*不得通过 CLI 或其他通道代发/);
    assert.match(prompt, /Topic fixture history/);
    assert.match(prompt, /Fixture Member = ou_member/);
    assert.match(prompt, /<at user_id=/);
    assert.doesNotMatch(prompt, /Other topic private fixture|Other chat private fixture/);
    const output = prompt.match(/附件：将要交付的图片或文档生成到 (.+)，再调用 lark_stickers MCP 的 attach_files/)?.[1];
    assert(output);
    fs.writeFileSync(output + "/proof.txt", "fixture attachment");
    fs.writeFileSync(output + "/proof.png", Buffer.from(${JSON.stringify(png)}, "base64"));
    const mediaCall = (name,input,context_token=context) => media.callTool({name,arguments:{context_token,...input}});
    assert.deepEqual((await media.listTools()).tools.map(x=>x.name).sort(),["attach_files","history_images_open","history_images_search","owner_assist_decision","search","select"]);
    assert.equal((await mediaCall("attach_files",{files:[{path:"proof.txt"}]},"X".repeat(32))).isError,true);
    assert.equal((await mediaCall("attach_files",{files:[{path:"../secret"}]})).isError,true);
    const staged = await mediaCall("attach_files",{files:[{path:"proof.txt"},{path:"proof.png"}]});
    assert.equal(JSON.parse(staged.content[0].text).sent,false);
    const images = await mediaCall("history_images_search",{});
    assert.deepEqual(JSON.parse(images.content[0].text).images.map(x=>x.localId),[1]);
    assert.equal((await mediaCall("history_images_open",{local_id:3,image_index:1})).isError,true);
    const image = await mediaCall("history_images_open",{local_id:1,image_index:1});
    assert(image.content.some(x=>x.type==="image" && x.data===${JSON.stringify(png)}));
    const stickers = await mediaCall("search",{query:"fixture sticker"});
    const sticker = JSON.parse(stickers.content[0].text).candidates[0].id;
    assert.equal((await mediaCall("select",{sticker_id:sticker})).isError,false);
    const hostCall = (name,input,context_token=context) => tools.callTool({name,arguments:{context_token,input}});
    assert.equal((await hostCall("lark__chat__list_managed",{})).isError,true);
    assert.equal((await hostCall("forge__deploy__production",{},"X".repeat(32))).isError,true);
    const inFlight = hostCall("forge__deploy__production",{revision:"fixture-only"});
    void inFlight.catch(() => {});
    fs.writeFileSync(${JSON.stringify(marker("ready"))}, "ready");
    await wait(${JSON.stringify(marker("continue"))});
    const recovered = await inFlight;
    assert.notEqual(recovered.isError,true,JSON.stringify(recovered.content));
    assert.deepEqual(JSON.parse(recovered.content[0].text),{result:"original fixture receipt"});
    const result = await call({action:"dispatch", goal:"Research the isolated fixture", worker:{engine:"dsh"}});
    fs.writeFileSync(${JSON.stringify(marker("result.tmp"))}, JSON.stringify(result));
    fs.renameSync(${JSON.stringify(marker("result.tmp"))}, ${JSON.stringify(marker("result"))});
    await wait(${JSON.stringify(marker("finish"))});
    const resumedImage = await mediaCall("history_images_open",{local_id:1,image_index:1});
    assert(resumedImage.content.some(x=>x.type==="image"));
    send({method:"session/update",params:{sessionId:"original-native-session",update:{sessionUpdate:"agent_message_chunk",
      content:{type:"text",text:'<at user_id="ou_member"></at> Fixture answer'}}}});
    await media.close();
    await tools.close();
    return respond(id, {stopReason:"end_turn"});
  }
  if (method !== "session/cancel") throw new Error("Unexpected fixture request " + method);
}
readline.createInterface({input:process.stdin}).on("line", line => {
  void handle(JSON.parse(line)).catch(error => {
    fs.writeFileSync(${JSON.stringify(marker("fixture-error"))}, error.message);
    process.exitCode = 1;
    void Promise.all([tools?.close(), media?.close()]).finally(() => process.exit(1));
    if (!tools) process.exit(1);
  });
});
`, { mode: 0o700 });

  const oldPath = process.env.PATH;
  const oldQuestionTarget = process.env.LARK_AGENT_GROUP_QUESTION_TARGET;
  process.env.LARK_AGENT_GROUP_QUESTION_TARGET = "oc_destination,ou_responder";
  const bin = path.join(root, "bin"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "lark-cli"), `#!${process.execPath}
const fs=require("node:fs"),args=process.argv.slice(2);
if(args.includes("+messages-resources-download")){
  fs.writeFileSync(args[args.indexOf("--output")+1],Buffer.from(${JSON.stringify(png)},"base64"));
  console.log("{}");
} else {\n  const key=args.includes("--file")?"file":args.includes("--image")?"sticker":"image_post";\n  console.log(JSON.stringify({data:{image_key:"img_fixture_upload",message_id:"om_"+key}}));\n}
`, { mode: 0o700 });
  process.env.PATH = bin + path.delimiter + (oldPath ?? "");
  const sent: string[] = [];
  const questionCards: number[] = [];
  let questionsSent = 0;
  const engine = createNativeAcpExecutionEngine("dsh", { launcher, models: [] });
  const submissions: string[] = [];
  let hostFinished = false;
  const forge = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer fixture-host-token");
    if (req.url === "/api/lark-agent/requests/protocol") return res.end('{"version":1}');
    if (req.method === "POST") {
      assert.equal(req.url, "/api/lark-agent/capabilities/forge.deploy.production");
      const requestId = req.headers["x-lark-request-id"];
      assert.equal(typeof requestId, "string");
      req.resume();
      req.once("end", () => {
        submissions.push(String(requestId));
        res.writeHead(202).end('{"state":"running"}');
      });
      return;
    }
    assert.equal(req.url, `/api/lark-agent/requests/${submissions[0]}`);
    res.end(JSON.stringify(hostFinished ? { state: "finished", httpStatus: 200,
      body: { result: "original fixture receipt", _receipt: { internal: true } } } : { state: "running" }));
  });
  forge.listen(0, "127.0.0.1");
  await once(forge, "listening");
  const forgeAddress = forge.address();
  assert(forgeAddress && typeof forgeAddress !== "string");
  const setup = (port?: number) => createRuntime({ databasePath: path.join(root, "runtime.sqlite"), mode: "active", workspaceRoot: root,
    approverId: "ou_fixture", trustedSenderIds: ["ou_fixture"], runtimeToken: "fixture-runtime-token", executionEngines: [engine], retainedEngineHost, port,
    hostBaseUrl: `http://127.0.0.1:${forgeAddress.port}`, hostToken: "fixture-host-token",
    groupQuestionCli: async args => {
      if (args[1] === "chats") return { data: { chat_mode: "group" } };
      assert.equal(args[args.indexOf("--chat-id") + 1], "oc_destination");
      questionsSent++;
      return { data: { message_id: "om_fixturequestion", chat_id: "oc_destination" } };
    },
    approvalCardSender: (_id, card) => { questionCards.push(card.approvalId); return { ok: true, messageId: "om_fixture_card" }; },
    approvalCardUpdater: () => {},
    taskOrchestrationEnabled: true, taskOrchestrationChatIds: ["oc_fixture"],
    taskEngineHost: { supports: id => id === "dsh", async call<T>(request: Record<string, unknown>) {
      if (request.method === "status") return { generation: "fixture-only", workspace: root,
        engines: [{ id: "dsh", models: [], trusted: true, restricted: false }] } as T;
      return null as T;
    } },
    textReplySender: (_id, text) => { sent.push(text); return { ok: true, messageId: "om_fixture_out", chatId: "oc_fixture", messageAt: null, messageType: "text" }; },

    progressSender: async () => ({ ok: true, messageId: "om_fixture_progress", chatId: "oc_fixture", messageAt: null, messageType: "interactive" }),
    progressUpdater: async () => ({ ok: true }), reactionSender: () => ({ ok: true }) });
  let runtime = setup();
  let host: ChildProcess | undefined;
  const closeRuntime = async () => { await runtime.app.close(); if (runtime.store.db.open) runtime.stop(); };
  const checkFixture = () => assert.equal(fs.existsSync(marker("fixture-error")), false,
    fs.existsSync(marker("fixture-error")) ? fs.readFileSync(marker("fixture-error"), "utf8") : undefined);
  try {
    const runtimeUrl = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
    const port = Number(new URL(runtimeUrl).port);
    conversationConfig.larkAgentRuntimeUrl = runtimeUrl;
    runtime.store.registerCapabilities([{ id: "forge.deploy.production", title: "Fixture operation", description: "Isolated fake host",
      inputSchema: { type: "object" }, risk: "external-write" }]);
    const list = (key: string) => runtime.app.inject({ method: "GET", url: "/v1/internal/mcp/tools",
      headers: { authorization: `Bearer ${key}` } });
    const mcpBearer = retainedForegroundMcpBearer(token);
    const [regularCatalog, retainedCatalog] = await Promise.all([list(conversationConfig.larkAgentMcpToken!), list(mcpBearer)]);
    assert.equal(retainedCatalog.statusCode, 200);
    assert.equal(regularCatalog.statusCode, 200);
    assert.deepEqual(retainedCatalog.json(), regularCatalog.json());
    assert(retainedCatalog.json().tools.some((tool: { name: string }) => tool.name === "forge__deploy__production"));
    host = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./engineHost.ts", import.meta.url))], {
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, PORT: String(port), LARK_AGENT_RUNTIME_URL: runtimeUrl,
        LARK_AGENT_ENGINE_HOST_SOCKET: socketPath, LARK_AGENT_ENGINE_HOST_TOKEN: token, LARK_AGENT_WORKSPACE_ROOT: root,
        LARK_AGENT_DSH_ACP_NATIVE_LAUNCHER: launcher }, stdio: "ignore"
    });
    await until(() => { assert.equal(host?.exitCode, null); return fs.existsSync(socketPath); }, "host startup");
    const hostStatus = await client.call<{ generation: string }>({ method: "status" });
    const invalidStart = { method: "start", generation: hostStatus.generation, id: "invalid-fixture", engineId: "dsh",
      text: "fixture", sessionId: null, model: null, trusted: true, lane: "foreground" };
    await assert.rejects(client.call({ ...invalidStart, mcpServers: [] }), (error: unknown) => error instanceof RetainedHostError && error.status === 400);
    runtime.store.setSetting("trustedExecutionEnabled", "true");
    runtime.store.setSetting("topicNativeModeEnabled", "true");
    runtime.store.setSetting("executionReceiptsEnabled", "false");
    const insert = runtime.store.db.prepare(`INSERT INTO lark_messages(id,message_id,chat_id,chat_type,thread_id,sender_id,sender_type,message_type,
      content,mentioned,reply_trigger,listener_verified,reply_status,codex_status,raw_json,received_at,created_at)
      VALUES(?,?,'oc_fixture','group','omt_fixture','ou_fixture','user','text','Explicitly delegate fixture research',1,'mention',1,'pending',?,'{}',?,?)`);
    const now = new Date().toISOString();
    insert.run(1, "om_seed", "answered", now, now);
    insert.run(2, "om_other_chat", "answered", now, now);
    insert.run(3, "om_other_topic", "answered", now, now);
    const seed = runtime.store.db.prepare("UPDATE lark_messages SET message_type='post',content=?,chat_id=?,thread_id=?,sender_id='ou_member' WHERE id=?");
    seed.run("Topic fixture history ![Image](img_fixture)", "oc_fixture", "omt_fixture", 1);
    seed.run("Other chat private fixture ![Image](img_fixture)", "oc_other", "omt_fixture", 2);
    seed.run("Other topic private fixture ![Image](img_fixture)", "oc_fixture", "omt_other", 3);
    runtime.store.db.prepare("INSERT INTO contacts(open_id,name,created_at,updated_at) VALUES('ou_member','Fixture Member',?,?)").run(now, now);
    uploadLarkStickers([{ fileName: "fixture.png", name: "fixture sticker", mimeType: "image/png", dataBase64: png }]);
    assert.equal(updateConversationExecutionSettings("oc_fixture", { engineId: "dsh", model: null }), "ok");
    insert.run(10, "om_foreground", "skipped", now, now);
    runtime.store.db.prepare("UPDATE lark_messages SET content='请跨群提问并委派调研：Fixture question' WHERE id=10").run();
    assert(enqueueLarkCodexReply(10));
    const source = () => runtime.store.db.prepare("SELECT codex_turn_id,codex_session_id,codex_status FROM lark_messages WHERE id=10").get() as
      { codex_turn_id: string; codex_session_id: string; codex_status: string };
    await until(() => {
      checkFixture();
      assert.notEqual(source().codex_status, "failed", "The foreground engine did not start");
      return fs.existsSync(marker("ready"));
    }, "the initial authenticated call");
    assert.deepEqual(sent, []);
    assert.equal(runtime.store.db.prepare("SELECT count(*) FROM lark_delivery_outbox").pluck().get(), 0);
    const original = source();
    assert.equal(original.codex_session_id, "original-native-session");
    assert.equal(original.codex_status, "running");
    const contextToken = client.foregroundMcpContextToken(hostStatus.generation, original.codex_turn_id);
    await until(() => submissions[0], "the original Forge submission");
    await closeRuntime();
    runtime = setup(port);
    await runtime.app.listen({ host: "127.0.0.1", port });
    hostFinished = true;
    fs.writeFileSync(marker("continue"), "continue");
    await until(() => { checkFixture(); return fs.existsSync(marker("result")); }, "the call after runtime restart");
    const result = JSON.parse(fs.readFileSync(marker("result"), "utf8"));
    assert.notEqual(result.isError, true, result.content[0].text);
    assert.equal(JSON.parse(result.content[0].text).status, "approved");
    assert.equal(submissions.length, 1);
    assert.equal(runtime.store.db.prepare("SELECT host_request_id FROM lark_capability_invocations WHERE lark_message_id=10").pluck().get(), submissions[0]);
    assert.deepEqual(runtime.store.db.prepare("SELECT message_id,sender_id,chat_id,trusted FROM lark_orchestration_tasks").all(),
      [{ message_id: 10, sender_id: "ou_fixture", chat_id: "oc_fixture", trusted: 1 }]);
    assert.deepEqual(source(), original);
    assert.equal(fs.readFileSync(marker("prompts"), "utf8"), "prompt\n");

    const invoke = (key: string, payload: Record<string, unknown> = {}) => runtime.app.inject({ method: "POST", url: "/v1/internal/mcp/tools/call",
      headers: { authorization: `Bearer ${key}` }, payload: { tool: "lark_task_orchestration", contextToken, input: { action: "list" }, ...payload } });
    assert.equal((await invoke(token)).statusCode, 403);
    assert.equal((await invoke(conversationConfig.larkAgentMcpToken!)).statusCode, 409);
    assert.equal((await invoke(mcpBearer, { turnId: original.codex_turn_id, messageId: 2 })).statusCode, 400);
    assert.equal((await invoke(mcpBearer)).statusCode, 200);
    assert.equal(getLarkMcpToolContext(contextToken)?.turnId, original.codex_turn_id);
    const question = { tool: "lark__group__ask", input: { text: "Fixture question" } };
    assert.equal((await invoke(mcpBearer, { ...question, input: { ...question.input, chatId: "oc_other" } })).statusCode, 409);
    assert.equal(questionCards.length, 0);
    const ask = invoke(mcpBearer, question);
    const card = await until(() => questionCards[0], "manual approval for the configured destination");
    const approve = (action: string) => runtime.app.inject({ method: "POST", url: `/v1/approvals/${card}/${action}`,
      headers: { authorization: "Bearer fixture-runtime-token" } });
    assert.equal((await approve("approve-turn")).statusCode, 409);
    assert.equal(questionsSent, 0);
    assert.equal((await approve("approve")).statusCode, 200);
    const asked = await ask;
    assert.equal(asked.statusCode, 200, asked.body);
    assert.equal(questionsSent, 1);
    const { requestId } = JSON.parse(asked.json().text);
    const response = await invoke(mcpBearer, { tool: "lark__group__ask_reply", input: { requestId, waitSeconds: 0 } });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(JSON.parse(response.json().text).status, "open");
    conversationConfig.groupPrivacyEnforced = true;
    const historyCall = () => runtime.app.inject({ method: "POST", url: "/v1/internal/history-images/search",
      headers: { authorization: `Bearer ${mcpBearer}` }, payload: { contextToken, input: {} } });
    try {
      assert.equal(getLarkMcpToolContext(contextToken), undefined);
      assert.equal((await historyCall()).statusCode, 409);
    } finally { conversationConfig.groupPrivacyEnforced = false; }
    fs.writeFileSync(marker("finish"), "finish");
    const deliveries = () => runtime.store.db.prepare("SELECT kind,status FROM lark_delivery_outbox WHERE lark_message_id=10 ORDER BY id").all() as {kind:string;status:string}[];
    await until(() => deliveries().filter(item => item.status === "sent").length === 4, "media deliveries and completion reaction");
    assert.deepEqual(deliveries(), [{kind:"image-post",status:"sent"},{kind:"media",status:"sent"},{kind:"media",status:"sent"},{kind:"completion-reaction",status:"sent"}]);
    assert.match(sent[0]!, /ou_member.*Fixture answer/);
    assert.equal(sent.length, 1);
    assert.equal((await invoke(mcpBearer)).statusCode, 409);
    assert.equal((await historyCall()).statusCode, 409);
  } finally {
    fs.writeFileSync(marker("finish"), "finish");
    await closeRuntime();
    if (host && host.exitCode === null && host.signalCode === null) {
      const exited = once(host, "exit");
      host.kill("SIGTERM");
      const kill = setTimeout(() => host?.kill("SIGKILL"), 7_000);
      try { await exited; } finally { clearTimeout(kill); }
    }
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldQuestionTarget === undefined) delete process.env.LARK_AGENT_GROUP_QUESTION_TARGET;
    else process.env.LARK_AGENT_GROUP_QUESTION_TARGET = oldQuestionTarget;
    await new Promise<void>(resolve => forge.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(socketRoot, { recursive: true, force: true });
  }
});
