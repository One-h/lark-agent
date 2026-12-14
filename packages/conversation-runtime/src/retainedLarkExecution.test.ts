import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { SqliteAgentStore } from "@lark-agent/adapter-sqlite";
import { reconcileLarkCrash } from "./crashRecovery.js";
import type { ExecutionEngine, ExecutionNativeApproval, ExecutionTurnResult } from "./executionEngines.js";
import test from "node:test";
import Database from "better-sqlite3";
import { AcpDispatchDiagnostic } from "./acpDispatchDiagnostic.js";
import { RetainedLarkExecution } from "./retainedLarkExecution.js";
import { retainedForegroundMcpContextToken } from "./retainedForegroundMcp.js";
import { listenRetainedExecutionHost } from "./retainedExecutionHost.js";
import { RetainedExecutionClient, RetainedHostError } from "./retainedExecutionClient.js";

test("retained foreground MCP requires the original live host and native session, even before the first poll", async () => {
  const root = mkdtempSync("/tmp/lark-fg-probe-");
  const socketPath = path.join(root, "e.sock");
  const token = randomBytes(32).toString("base64url");
  const turnId = randomUUID(), generation = randomUUID();
  let nativeSession = "original-native-session", probes = 0;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const call = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (request.headers.authorization !== `Bearer ${token}` || call.method !== "attach" || call.id !== turnId || call.generation !== generation) {
      response.writeHead(409).end();
      return;
    }
    probes++;
    response.end(JSON.stringify({ foregroundLarkToolsActive: true, engineId: "dsh",
      status: { state: "active", sessionId: nativeSession }, sequence: 0, events: [], approvals: [], inputs: [] }));
  });
  server.listen(socketPath);
  await once(server, "listening");
  const db = new Database(path.join(root, "fixture.sqlite"));
  db.exec(`CREATE TABLE lark_retained_turns(message_id INTEGER, turn_id TEXT, generation TEXT, session_key TEXT,
    engine_id TEXT, trusted INTEGER, deadline TEXT, finalized INTEGER)`);
  db.prepare("INSERT INTO lark_retained_turns VALUES(1,?,?,'scope','dsh',1,?,0)")
    .run(turnId, generation, new Date(Date.now() + 60_000).toISOString());
  const setup = () => new RetainedLarkExecution(db, { socketPath, token, engineIds: ["dsh"] }, {
    workspace: () => root, admit: () => false, current: () => true,
    acceptSession: (_, session) => assert.equal(session, "original-native-session"),
    acceptInput: () => {}, authorize: async () => false, observe: () => false, finish: () => undefined, ended: () => {}
  });
  let retained = setup();
  try {
    const contextToken = retainedForegroundMcpContextToken(token, generation, turnId);
    assert.equal(await retained.resolveForegroundMcpBinding("Q".repeat(32)), undefined);
    assert.equal(await retained.confirmForegroundMcp(2, turnId, contextToken), false);
    assert.equal(probes, 0);
    assert.equal((await retained.resolveForegroundMcpBinding(contextToken))?.turn_id, turnId);
    retained.stop();
    retained = setup();
    assert.equal(retained.getForegroundMcpBinding(contextToken), undefined);
    assert.equal((await retained.resolveForegroundMcpBinding(contextToken))?.turn_id, turnId);
    nativeSession = "different-native-session";
    assert.equal(await retained.confirmForegroundMcp(1, turnId, contextToken), false);
    assert.equal(retained.getForegroundMcpBinding(contextToken), undefined);
    assert.equal(probes, 3);
  } finally {
    retained.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("retained foreground turns have no implicit deadline and expired requests are rejected", async () => {
  const root = mkdtempSync("/tmp/lark-deadline-");
  const socketPath = path.join(root, "e.sock");
  const token = randomBytes(32).toString("base64url");
  const engine = {
    descriptor: { id: "agy", label: "AGY", models: [] },
    supportsPolicy: () => true,
    open: async () => ({ id: "fixture-session", run: async () => ({ status: "completed" as const, text: "ok" }), close() {} })
  };
  const host = await listenRetainedExecutionHost({ socketPath, token, workspace: root, engines: [engine] });
  const db = new Database(path.join(root, "fixture.sqlite"));
  db.exec(`CREATE TABLE lark_messages(id INTEGER PRIMARY KEY, codex_status TEXT, codex_turn_id TEXT,
    codex_session_id TEXT, codex_dispatch_phase TEXT, codex_started_at TEXT, codex_last_heartbeat_at TEXT);
    CREATE TABLE lark_retained_turns(message_id INTEGER, turn_id TEXT, generation TEXT, session_key TEXT,
    engine_id TEXT, trusted INTEGER, deadline TEXT, finalized INTEGER DEFAULT 0);`);
  db.prepare("INSERT INTO lark_messages(id,codex_status,codex_dispatch_phase) VALUES(1,'queued','preparing')").run();
  const retained = new RetainedLarkExecution(db, { socketPath, token, engineIds: ["agy"] }, {
    workspace: () => root, admit: () => true, current: () => true, acceptSession: () => {},
    acceptInput: () => {}, authorize: async () => false, observe: () => false, finish: () => undefined, ended: () => {}
  });
  try {
    await retained.start({ messageId: 1, sessionKey: "scope", engineId: "agy", trusted: true,
      prompt: "hello", model: null, sessionId: null }, new AcpDispatchDiagnostic(1, "agy"));
    const row = db.prepare("SELECT deadline FROM lark_retained_turns WHERE message_id=1").get() as { deadline: string };
    assert.equal(row.deadline, "");
    const client = new RetainedExecutionClient({ socketPath, token, engineIds: ["agy"] });
    const status = await client.call<{ generation: string }>({ method: "status" });
    await assert.rejects(
      client.call({ method: "start", generation: status.generation, id: randomUUID(), engineId: "agy",
        text: "expired", sessionId: null, model: null, trusted: true,
        deadline: new Date(0).toISOString() }),
      (error: unknown) => error instanceof RetainedHostError && error.status === 422
    );
  } finally {
    retained.stop();
    await host.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const outcome of ["injected", "idle", "lost"] as const)
test("retained foreground reconciles a live correction across runtime restart: " + outcome, { timeout: 10_000 }, async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lark-correction-"));
  const socketDir = mkdtempSync("/tmp/lark-correction-");
  const settings = { socketPath: path.join(socketDir, "h.sock"), token: randomBytes(32).toString("hex"), engineIds: ["fixture"] };
  const store = new SqliteAgentStore(path.join(root, "test.sqlite"));
  const db = store.db;
  let finishReview!: () => void;
  const review = new Promise<void>(resolve => { finishReview = resolve; });
  const observed = new Set<number>(), permissions: number[] = [], delivered: number[] = [];
  const prompts: string[] = [];
  const tokens: string[] = [];
  let settle!: (state: "injected" | "idle") => void;
  const correction = new Promise<"injected" | "idle">(resolve => { settle = resolve; });
  let finish!: (result: ExecutionTurnResult) => void;
  const result = new Promise<ExecutionTurnResult>(resolve => { finish = resolve; });
  let authorize!: ExecutionNativeApproval;
  const image = { mimeType: "image/png", data: "iVBORw0KGgo=" };
  const engine: ExecutionEngine = {
    descriptor: { id: "fixture", label: "Fixture", models: [] },
    supportsLarkMcp: true, supportsImageInput: true, supportsPolicy: () => true,
    async open(options) {
      assert.equal(options.reasoningEffort, "high");
      authorize = options.authorizeNative!;
      return { id: "original",
        async run(prompt, signal, emit) {
          prompts.push(prompt);
          emit?.({ type: "text-delta", text: "progress" });
          signal.addEventListener("abort", () => finish({ status: "cancelled" }), { once: true });
          return result;
        },
        async steer(prompt, _, images) {
          prompts.push(prompt);
          assert.deepEqual(images, [image]);
          const response = await correction;
          if (outcome === "lost") throw new Error("no confirmation");
          return response;
        },
        close() {}
      };
    }
  };
  const host = await listenRetainedExecutionHost({ ...settings, workspace: root, engines: [engine],
    foregroundMcpServer: { name: "lark_tools", command: "fixture", args: [], env: [] } });
  const open = () => new RetainedLarkExecution(db, settings, {
    workspace: () => root, admit: () => true,
    current: ({ message_id, turn_id }, session) => Boolean(db.prepare(
      "SELECT 1 FROM lark_messages WHERE id=? AND codex_turn_id=? AND codex_status='running' AND (? IS NULL OR codex_session_id=?)")
      .get(message_id, turn_id, session ?? null, session ?? null)),
    acceptSession: ({ message_id }, id) => { db.prepare("UPDATE lark_messages SET codex_session_id=? WHERE id=?").run(id, message_id); },
    acceptInput: ({ message_id }) => {
      db.prepare("UPDATE lark_retained_turns SET input_accepted=1 WHERE message_id=?").run(message_id);
      observed.add(message_id);
    },
    authorize: async binding => { permissions.push(binding.message_id); await review; return true; },
    observe: () => true,
    finish: ({ message_id }, output) => {
      db.prepare("UPDATE lark_messages SET codex_status=? WHERE id=?").run(output ? "answered" : "failed", message_id);
      return output ? () => { delivered.push(message_id); } : undefined;
    },
    ended() {}
  });
  let runtime = open();
  t.after(async () => {
    finishReview();
    settle("idle");
    finish({ status: "cancelled" });
    runtime.stop();
    await host.close();
    store.close();
    rmSync(socketDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const until = async (ready: () => boolean) => {
    const deadline = Date.now() + 4_000;
    while (!ready()) { assert(Date.now() < deadline, "no expected state"); await delay(20); }
  };
  const add = async (id: number, sender: string) => {
    db.prepare(`INSERT INTO lark_messages(id,message_id,sender_id,sender_type,chat_id,chat_type,reply_trigger,
      codex_status,codex_dispatch_phase,raw_json,created_at,received_at) VALUES(?,?,?,'user','chat','p2p','p2p',
      'queued','preparing','{}','now','now')`).run(id, "message-" + id, sender);
    db.prepare("INSERT INTO lark_topic_engine_runs(lark_message_id,engine_id) VALUES(?,'fixture')").run(id);
    await runtime.start({ messageId: id, sessionKey: "shared", engineId: "fixture", trusted: false, model: null,
      sessionId: id === 1 ? null : "original", larkTools: true, reasoningEffort: "high", images: [image],
      prompt: (token, steered) => {
        tokens.push(token!);
        return steered ? "new input" : "x".repeat(24_100) + "last";
      }
    }, new AcpDispatchDiagnostic(id, "fixture"));
  };
  const phase = (id: number) => db.prepare("SELECT codex_dispatch_phase FROM lark_messages WHERE id=?").pluck().get(id);
  runtime.resume();
  await add(1, "owner");
  await until(() => observed.has(1));
  assert.equal(prompts[0], "x".repeat(24_100) + "last");
  assert.equal((await runtime.resolveForegroundMcpBinding(tokens[0]))?.message_id, 1);
  await add(2, "different-sender");
  assert.equal(phase(2), "queued");
  await add(3, "owner");
  assert.equal(runtime.tracks(3), true);
  assert.equal(runtime.getForegroundMcpBinding(tokens[0]), undefined);
  assert.equal(await runtime.resolveForegroundMcpBinding(tokens[0]), undefined);
  runtime.stop();
  reconcileLarkCrash(db, new Date().toISOString(), true);
  assert.equal(phase(3), "submitted");
  runtime = open();
  settle(outcome === "idle" ? "idle" : "injected");
  runtime.resume();
  if (outcome === "injected") {
    await until(() => observed.has(3));
    assert.notEqual(tokens[0], tokens[1]);
    assert.equal(await runtime.resolveForegroundMcpBinding(tokens[0]), undefined);
    assert.equal((await runtime.resolveForegroundMcpBinding(tokens[1]))?.message_id, 3);
    assert.equal(phase(1), "finalized");
    // The accepted input must receive its request even when polling cannot attach.
    const original = RetainedExecutionClient.prototype.call;
    const mock = t.mock.method(RetainedExecutionClient.prototype, "call", function(this: RetainedExecutionClient, input: Record<string, unknown>, signal?: AbortSignal) {
      if (input.method === "attach") return Promise.reject(new Error("poll unavailable"));
      return original.call(this, input, signal);
    });
    const allowed = authorize({ engineId: "fixture", text: "fixture", cwd: root }, new AbortController().signal, () => true);
    await until(() => permissions.length > 0);
    // A reconnect receives a scoped hint, never a replay of the operation.
    const stop = new AbortController();
    t.after(() => stop.abort());
    const hints: unknown[] = [];
    new RetainedExecutionClient(settings).watchApprovals("foreground", stop.signal, notice => hints.push(notice));
    await until(() => hints.length > 0);
    stop.abort();
    const binding = db.prepare("SELECT generation,turn_id AS id,engine_id AS engineId FROM lark_retained_turns WHERE message_id=3").get();
    assert.deepEqual(hints, [binding]);
    finishReview();
    assert.equal(await allowed, true);
    mock.mock.restore();
    assert.deepEqual(permissions, [3]);
    // Staged files still belong to message 3. A correction cannot discard
    // or claim them under a different output directory.
    const staged = JSON.stringify({ attachments: { files: [{ id: "fixture-attachment" }] } });
    db.prepare("UPDATE lark_retained_turns SET media_state=? WHERE message_id=3").run(staged);
    await add(4, "owner");
    assert.equal(phase(4), "queued");
    assert.equal(db.prepare("SELECT media_state FROM lark_retained_turns WHERE message_id=3").pluck().get(), staged);
  } else {
    await until(() => phase(3) !== "submitted");
    assert.equal(phase(3), outcome === "idle" ? "queued" : "needs_review");
    assert.equal(observed.has(3), false);
  }
  finish({ status: "completed", text: "answer" });
  await until(() => !runtime.busySession("shared"));
  assert.deepEqual(delivered, outcome === "lost" ? [] : outcome === "idle" ? [1] : [3]);
  assert.deepEqual(prompts.slice(1), ["new input"]);
});
