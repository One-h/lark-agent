import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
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

test("retained external turns allow a 30-minute deadline and reject longer deadlines", async () => {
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
    const before = Date.now();
    await retained.start({ messageId: 1, sessionKey: "scope", engineId: "agy", trusted: true,
      prompt: "hello", model: null, sessionId: null }, new AcpDispatchDiagnostic(1, "agy"));
    const row = db.prepare("SELECT deadline FROM lark_retained_turns WHERE message_id=1").get() as { deadline: string };
    const remainingMs = Date.parse(row.deadline) - before;
    assert(remainingMs >= 1_790_000 && remainingMs <= 1_810_000, `unexpected deadline: ${remainingMs}`);
    const client = new RetainedExecutionClient({ socketPath, token, engineIds: ["agy"] });
    const status = await client.call<{ generation: string }>({ method: "status" });
    await assert.rejects(
      client.call({ method: "start", generation: status.generation, id: randomUUID(), engineId: "agy",
        text: "too long", sessionId: null, model: null, trusted: true,
        deadline: new Date(Date.now() + 1_860_000).toISOString() }),
      (error: unknown) => error instanceof RetainedHostError && error.status === 422
    );
  } finally {
    retained.stop();
    await host.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
