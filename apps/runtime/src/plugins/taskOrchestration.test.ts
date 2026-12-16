import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { LarkApprovalError } from "@lark-agent/conversation-runtime";
import { TaskOrchestration, type TaskEngineHost, type TaskOrigin } from "./taskOrchestration.js";
import { progressForQuestion, updatedProgress } from "./taskProgress.js";
import { TaskArtifacts } from "./taskArtifacts.js";
import { registerTaskOrchestrationReadRoutes } from "./taskOrchestrationReadRoutes.js";

const engines = ["codex", "claude", "dsh", "opencode", "agy"];
const origin: TaskOrigin = { messageId: 1, chatId: "chat", senderId: "requester", trusted: true, policy: "policy" };
type Native = {
  engineId: string; status: { state: string; diagnostic?: unknown; sessionId?: string; result?: { status: string; text: string } };
  inputs: { id: string; state: string }[]; approvals: { id: string; inputId?: string; operation?: { engineId: string; text: string; cwd: string } }[];
};

function fixture(t: { after(fn: () => void): void }, options: { concurrent?: boolean; artifacts?: boolean; handoffProgress?: string[]; issues?: string[];
  approve?: () => Promise<boolean> } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lark-task-orchestration-"));
  const db = new Database(path.join(dir, "test.sqlite"));
  const starts: Record<string, unknown>[] = [];
  const steering: Record<string, unknown>[] = [];
  const native = new Map<string, Native>();
  const sent: string[] = [];
  const targets: number[] = [], readTargets: number[] = [];
  const files: { name: string; bytes: Buffer }[] = [];
  const postedFiles: string[] = [];
  const artifacts = new TaskArtifacts(path.join(dir, "artifacts"));
  const answers: Record<string, unknown>[] = [];
  let sendReceipt: string | undefined = "om_delivery";
  let returnedReceipt: string | undefined;
  let steeringState = "accepted";
  let allowed = true;
  let loseStart = false;
  let loseSteer = false;
  let generation = "generation";
  const host: TaskEngineHost = {
    supports: id => engines.includes(id),
    async call<T>(request: Record<string, unknown>): Promise<T> {
      const id = String(request.id);
      let result: unknown;
      switch (request.method) {
        case "status": result = { generation, workspace: dir,
          engines: engines.map(id => ({ id, models: [], restricted: id !== "codex", trusted: true })) }; break;
        case "start":
          starts.push(request);
          native.set(id, { engineId: String(request.engineId), status: { state: "active", sessionId: String(request.sessionId ?? `session-${id}`) }, approvals: [], inputs: [] });
          if (loseStart) throw new Error("lost start response");
          break;
        case "attach":
          if (request.generation !== generation) throw new Error("generation changed");
          result = native.get(id) ?? null;
          break;
        case "steer":
          steering.push(request);
          native.get(id)!.inputs.push({ id: String(request.inputId), state: steeringState });
          if (loseSteer) throw new Error("lost steer response");
          result = { state: steeringState };
          break;
        case "answerApproval": answers.push(request); native.get(id)!.approvals = []; result = { accepted: true }; break;
        case "acknowledge": result = { acknowledged: true }; break;
        default: throw new Error("unexpected call");
      }
      return result as T;
    }
  };
  const mount = () => new TaskOrchestration({ db, host, workspace: () => dir, allows: () => allowed,
    authorizeOperation: options.approve,
    handoffProgress: (_message, _turn, _engine, state, _work, issue) => {
      options.handoffProgress?.push(state);
      if (issue) options.issues?.push(issue);
    },
    ...(options.concurrent ? { concurrency: { global: 2, perEngine: 1 } } : {}),
    ...(options.artifacts ? { artifacts } : {}),
    send: (id, text) => { targets.push(id); sent.push(text); return { receipt: sendReceipt }; },
    upload: async (name, bytes) => { files.push({ name, bytes }); return "file_fixture"; },
    sendFile: (id, fileKey) => { targets.push(id); postedFiles.push(fileKey); return { receipt: sendReceipt }; },
    readback: async id => { readTargets.push(id); return returnedReceipt; }, report: () => {} });
  let service = mount();
  const finish = (index: number, text: string) => {
    const state = native.get(String(starts[index].id))!;
    state.status = { ...state.status, state: "finished", result: { status: "completed", text } };
  };
  t.after(() => { service.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { db, host, get service() { return service; }, starts, steering, native, sent, targets, readTargets, answers, finish, files, postedFiles, artifacts, dir,
    revision(id: string) {
      return db.prepare("SELECT task_revision FROM lark_orchestration_tasks WHERE id=?").pluck().get(id) as number;
    },
    restart() { service.close(); service = mount(); },
    uncertainSend() { sendReceipt = undefined; }, readback() { returnedReceipt = "om_readback"; },
    deny() { allowed = false; }, loseStart() { loseStart = true; },
    loseSteer() { loseSteer = true; }, unsupportedSteer() { steeringState = "notAccepted"; },
    replaceHost() { generation = "replacement"; } };
}

const dispatch = { action: "dispatch", goal: "Research three approaches", worker: { engine: "codex" } };
const approved = async () => "approved" as const;
const tick = async (f: ReturnType<typeof fixture>, n = 1) => { for (let i = 0; i < n; i++) await f.service.tick(); };

test("workers discover historical scripts on demand without injecting a filtered directory list", async t => {
  const f = fixture(t, { artifacts: true });
  const run = async (messageId: number, override: Partial<TaskOrigin> = {}) => {
    await f.service.command({ ...origin, messageId, ...override }, dispatch, approved);
    await tick(f);
    const start = f.starts.at(-1)!;
    f.finish(f.starts.length - 1, "Result: blocked\nIncomplete");
    await tick(f);
    return start;
  };
  const first = await run(1);
  const scripts = f.artifacts.workerScripts(String(first.id));
  const history = path.join(f.dir, "artifacts", "worker-*");
  writeFileSync(path.join(scripts, "calculate.py"), "private_script_contents");
  for (const start of [first, await run(2), await run(3, {
    senderId: "other", chatId: "other", threadId: "other", policy: "other"
  })]) {
    const prompt = String(start.text);
    assert.ok(prompt.includes(history));
    assert.ok(prompt.includes(f.artifacts.workerScripts(String(start.id))));
    assert.match(prompt, /all historical task scripts.*anywhere you can read/);
    assert.doesNotMatch(prompt, /calculate\.py|private_script_contents/);
    if (start !== first) assert.ok(!prompt.includes(scripts));
  }
  assert.deepEqual(f.files, []);
});

test("worker progress stops when the original delivery authorization changes", async t => {
  const progress: string[] = [];
  const f = fixture(t, { handoffProgress: progress });
  await f.service.command({ ...origin, turnId: "foreground" }, { ...dispatch, delivery: "worker_only" }, approved);
  await tick(f, 2);
  assert.equal(progress.at(-1), "worker_running");
  f.deny();
  progress.length = 0;
  await tick(f);
  f.finish(0, "Result: done");
  await tick(f);
  assert.deepEqual(progress, []);
  assert.deepEqual(f.sent, []);
});

test("a confirmed policy block survives restart and overrides an incorrect native user denial", async t => {
  const issues: string[] = [];
  const f = fixture(t, { issues, approve: async () => { throw new LarkApprovalError("blocked"); } });
  await f.service.command({ ...origin, trusted: false, turnId: "foreground" },
    { ...dispatch, delivery: "worker_only", worker: { engine: "agy" } }, approved);
  await tick(f);
  const snapshot = f.native.get(String(f.starts[0].id))!;
  snapshot.approvals.push({ id: "tool", operation: { engineId: "agy", cwd: f.dir,
    text: 'acp.agy.write_file: {"Path":"secret.txt","Content":"private"}' } });
  await tick(f);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.answers[0].allow, false);
  f.restart();
  f.finish(0, "Result: blocked\nuser denied permission for secret.txt, private stderr");
  await tick(f, 2);
  assert.match(issues[0], /修改文件时被系统策略拦截/);
  assert.equal(f.sent[0], issues[0]);
  assert.equal(f.db.prepare("SELECT result FROM lark_orchestration_jobs").pluck().get(), "Result: blocked\n" + issues[0]);
  assert.doesNotMatch(f.sent[0], /secret|private|user denied|人工拒绝/);
});

test("an approved retry clears the denial before a later empty result", async t => {
  let calls = 0;
  const f = fixture(t, { approve: async () => {
    if (!calls++) throw new LarkApprovalError("expired");
    return true;
  } });
  await f.service.command({ ...origin, trusted: false, turnId: "foreground" },
    { ...dispatch, delivery: "worker_only", worker: { engine: "agy" } }, approved);
  await tick(f);
  const snapshot = f.native.get(String(f.starts[0].id))!;
  for (const id of ["first", "second"]) {
    snapshot.approvals.push({ id, operation: { engineId: "agy", cwd: f.dir, text: "tool" } });
    await tick(f);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(f.answers.map(a => a.allow), [false, true]);
  f.finish(0, "");
  await tick(f, 2);
  assert.match(f.sent[0], /未返回结果正文/);
  assert.doesNotMatch(f.sent[0], /审批/);
});

test("blocked Worker uses safe engine diagnostics in both reply and restored progress", async t => {
  const issues: string[] = [];
  const f = fixture(t, { issues });
  await f.service.command({ ...origin, turnId: "foreground" }, { ...dispatch, delivery: "worker_only", worker: { engine: "agy" } }, approved);
  await tick(f);
  const snapshot = f.native.get(String(f.starts[0].id))!;
  snapshot.status = { state: "failed", diagnostic: { stage: "prompt", code: "quota", message: "private-provider-body" } };
  await tick(f, 2);
  assert.match(issues[0], /额度或频率受限/);
  assert.ok(f.sent[0].includes(issues[0]));
  assert.doesNotMatch(f.sent[0], /private-provider-body/);
  f.restart();
  await tick(f);
  assert.equal(issues.at(-1), issues[0]);
  assert.equal(f.sent.length, 1);
});

test("an empty Worker result is distinct from cancellation and a reported blocker", async t => {
  const issues: string[] = [];
  const f = fixture(t, { issues });
  for (const [index, text] of ["   ", "Result: blocked\n需要补充样本。", "cancelled"].entries()) {
    await f.service.command({ ...origin, messageId: 1 + index, turnId: "turn-" + index }, { ...dispatch, delivery: "worker_only" }, approved);
    await tick(f);
    f.finish(index, text);
    if (text === "cancelled") f.native.get(String(f.starts[index].id))!.status.result = { status: "cancelled", text: "private" };
    await tick(f, 2);
    assert.ok(f.sent[index].includes(issues.at(-1)!));
    assert.doesNotMatch(f.sent[index], /private|审批人/);
  }
  assert.match(f.sent[0], /未返回结果正文/);
  assert.match(f.sent[1], /需要补充样本/);
  assert.match(f.sent[2], /已取消/);
});

test("the worker card distinguishes unconfirmed delivery and a later receipt without resending", async t => {
  const progress: string[] = [];
  const f = fixture(t, { handoffProgress: progress });
  const handoff = await f.service.command({ ...origin, turnId: "foreground" }, { ...dispatch, delivery: "worker_only" }, approved);
  await tick(f, 2);
  assert.ok(progress.includes("worker_running"));
  f.uncertainSend();
  f.finish(0, "Result: deliver\nWorker text");
  await tick(f, 2);
  assert.equal(progress.at(-1), "worker_delivery_unknown");
  assert.deepEqual(f.sent, ["Worker text"]);
  f.restart();
  f.db.prepare("UPDATE lark_orchestration_outbox SET attempted_at='2000-01-01'").run();
  f.readback();
  await tick(f);
  assert.equal(progress.at(-1), "worker_sent");
  assert.equal(f.sent.length, 1);
  const id = taskId(handoff);
  await f.service.command({ ...origin, messageId: 2 }, { action: "follow_up", taskId: id, expectedRevision: f.revision(id),
    text: "Continue with the same Worker", expandsScope: false }, approved);
  assert.equal(progress.at(-1), "worker_queued");
});

test("worker-only ownership cannot outlive the source turn or a failed admission", async t => {
  const f = fixture(t);
  const handoff = { ...dispatch, delivery: "worker_only" };
  const request = { ...origin, turnId: "foreground" };
  await assert.rejects(f.service.command(origin, handoff, approved), /bound foreground turn/);
  let release!: (decision: "approved") => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const pending = f.service.command(request, handoff, () => new Promise(resolve => { release = resolve; entered(); }));
  await waiting;
  assert.equal(f.service.ownsForegroundReply(1, "foreground"), false);
  release("approved");
  await pending;
  f.restart();
  assert.equal(f.service.ownsForegroundReply(1, "foreground"), true);
  assert.equal(f.service.ownsForegroundReply(1, "new-turn"), false);
  assert.equal(f.service.ownsForegroundReply(2, "foreground"), false);
  await f.service.command({ ...request, messageId: 2, turnId: "denied" }, handoff, async () => "rejected");
  assert.equal(f.service.ownsForegroundReply(2, "denied"), false);
});

test("operator task reads separate execution, review and verified delivery for the exact result", async t => {
  const f = fixture(t, { artifacts: true });
  f.db.exec(`CREATE TABLE lark_messages (id INTEGER PRIMARY KEY, chat_type TEXT, received_at TEXT);
    CREATE TABLE contacts (open_id TEXT PRIMARY KEY, name TEXT);
    INSERT INTO lark_messages VALUES(1,'group','2026-01-01T00:00:00Z');
    INSERT INTO contacts VALUES('requester','Fixture Requester');`);
  const app = Fastify();
  t.after(() => app.close());
  const headers = { authorization: "Bearer test-runtime-token" };
  registerTaskOrchestrationReadRoutes(app, f.db, request => request.headers.authorization === headers.authorization);
  const base = "/v1/orchestration-tasks";
  assert.equal((await app.inject(base)).statusCode, 401);
  assert.equal((await app.inject({ url: `${base}?messageId=0`, headers })).statusCode, 400);
  const issued = await f.service.command(origin, { ...dispatch, reviewer: { engine: "claude", criteria: "verify sources" } }, approved);
  const url = `${base}/${taskId(issued)}`;
  const read = async (path: string) => {
    const response = await app.inject({ url: path, headers });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers["cache-control"], "no-store");
    return response.json();
  };
  assert.deepEqual((await read(`${base}?messageId=2`)).items, []);
  assert.deepEqual((await read(`${base}?messageId=1&status=queued`)).items[0], {
    id: taskId(issued), messageId: 1, status: "queued", chatType: "group", requestedAt: "2026-01-01T00:00:00Z",
    requesterName: "Fixture Requester", goal: dispatch.goal, worker: { engine: "codex" }
  });
  await tick(f);
  const resultId = String(f.starts[0].id);
  writeFileSync(path.join(f.artifacts.workerDirectory(resultId), "totals.csv"), "name,total\nA,2\n");
  f.finish(0, "Result: deliver\nResearch report\nArtifact: file totals.csv");
  await tick(f);
  const awaiting = await read(url);
  assert.equal(awaiting.execution.state, "completed");
  assert.equal(awaiting.review.pending, true);
  assert.equal(awaiting.review.decision, null);
  assert.deepEqual(awaiting.delivery, []);

  f.finish(1, "Verdict: pass\nSources verified.");
  await tick(f, 3);
  f.db.prepare("UPDATE lark_orchestration_outbox SET state='sending',receipt=NULL WHERE artifact_id=?").run(resultId);
  const verified = await read(url);
  assert.equal(verified.review.decision.verdict, "pass");
  assert.equal(verified.result.text, "Research report");
  assert.deepEqual(verified.delivery.map((row: { state: string; receipt: string | null }) => [row.state, row.receipt]),
    [["sending", null], ["sent", "om_delivery"]]);
  assert.equal(verified.result.artifacts[0].name, "totals.csv");
  const downloadUrl = `${url}/results/${resultId}/files/${verified.result.artifacts[0].id}`;
  const download = await app.inject({ url: downloadUrl, headers });
  assert.equal(download.headers["content-disposition"], 'attachment; filename="totals.csv"');
  assert.equal(download.body, "name,total\nA,2\n");
  assert.equal((await app.inject({ url: `${downloadUrl}9`, headers })).statusCode, 404);
  assert.equal((await app.inject({ method: "POST", url, headers })).statusCode, 404);
  f.db.prepare("UPDATE lark_orchestration_tasks SET review_revision=review_revision+1,status='awaiting_review' WHERE id=?").run(taskId(issued));
  assert.equal((await read(url)).review.decision, null);
});
const taskId = (value: unknown) => (value as { taskId: string }).taskId;

test("blocked admission cannot start; duplicates share the same task and do not reapprove", async t => {
  const f = fixture(t);
  let release!: (value: "expired") => void;
  const pending = f.service.command(origin, dispatch, () => new Promise(resolve => { release = resolve; }));
  await tick(f);
  assert.equal(f.starts.length, 0);
  const duplicate = await f.service.command(origin, dispatch, approved);
  assert.equal((duplicate as { status: string }).status, "authorizing");
  release("expired");
  assert.equal(taskId(await pending), taskId(duplicate));
  await tick(f);
  assert.equal(f.starts.length, 0);
  await assert.rejects(f.service.command(origin, { ...dispatch, goal: "different intent" }, approved), /different task action/);
});

test("delegation and plain-text reviewer result survive a runtime restart", async t => {
  for (const engine of engines) await t.test(engine, async t => {
    const f = fixture(t);
    f.loseStart();
    const model = engine === "codex" ? undefined : "provider/unlisted-model";
    const result = await f.service.command(origin, { ...dispatch, worker: { engine, ...(model && { model }) }, reviewer: { engine: "claude", criteria: "verify sources", model: "provider/unlisted-reviewer" } }, approved);
    assert.match(taskId(result), /^[a-f0-9-]+$/);
    await tick(f);
    assert.equal(f.starts.length, 1);
    assert.equal(f.starts[0].model, model ?? null);
    f.restart();
    f.finish(0, "Result: deliver\nResearch report");
    await tick(f);
    assert.equal(f.starts.length, 2);
    assert.match(String(f.starts[1].text), /Frozen worker result:\nResearch report/);
    f.finish(1, "Verdict: pass\nSources verified.");
    await tick(f, 3);
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0], /Sources verified/);
    assert.equal(f.db.prepare("SELECT status FROM lark_orchestration_tasks").pluck().get(), "accepted");
  });
});

test("the original worker receives follow-up and can finish without an artifact or reviewer", async t => {
  const f = fixture(t);
  const result = await f.service.command(origin, { ...dispatch, reviewer: { engine: "claude", criteria: "verify sources" } }, approved);
  await tick(f);
  await f.service.command({ ...origin, messageId: 2 }, { action: "follow_up", taskId: taskId(result), expectedRevision: f.revision(taskId(result)),
    text: "No need to continue", expandsScope: false },
    async () => { assert.fail("same-scope follow-up must not ask for approval"); });
  f.loseSteer();
  await tick(f);
  assert.equal(f.steering.length, 1);
  f.restart();
  f.finish(0, "Result: done\nNo further work needed.");
  await tick(f, 3);
  assert.equal(f.steering.length, 1);
  assert.equal(f.starts.length, 1);
  assert.match(f.sent[0], /No further work/);
  assert.deepEqual(f.targets, [2]);
});

test("only the approved Worker input can inherit a foreground decision across reattach and steer", async t => {
  const f = fixture(t);
  const task = await f.service.command({ ...origin, turnId: "turn-a" }, dispatch, async () => ({ turnGrant: "manual" as const }));
  await tick(f);
  const job = String(f.starts[0].id);
  f.restart();
  assert.equal(f.service.workerTurn(job)?.grant, "manual");
  await f.service.command({ ...origin, messageId: 2, turnId: "turn-b" }, { action: "follow_up", taskId: taskId(task),
    expectedRevision: f.revision(taskId(task)), text: "Check a different item", expandsScope: false }, approved);
  await tick(f);
  assert.equal(f.service.workerTurn(job)?.sourceId, 2);
  assert.equal(f.service.workerTurn(job)?.grant, undefined);
  await f.service.command({ ...origin, messageId: 3, turnId: "turn-c" }, { action: "follow_up", taskId: taskId(task),
    expectedRevision: f.revision(taskId(task)), text: "Add the other region", expandsScope: true },
    async () => ({ turnGrant: "automatic" as const }));
  await tick(f);
  assert.equal(f.service.workerTurn(job)?.sourceId, 3);
  assert.equal(f.service.workerTurn(job)?.grant, "automatic");
  f.deny();
  assert.equal(f.service.workerTurn(job), undefined);
});

test("unsupported steering opens the next turn in the same worker session, once", async t => {
  const f = fixture(t);
  const result = await f.service.command(origin, dispatch, approved);
  await tick(f);
  const sessionId = f.native.get(String(f.starts[0].id))!.status.sessionId;
  f.unsupportedSteer();
  await f.service.command({ ...origin, messageId: 2 }, { action: "follow_up", taskId: taskId(result), expectedRevision: f.revision(taskId(result)),
    text: "Narrow the period", expandsScope: false }, approved);
  await tick(f, 2);
  assert.equal(f.starts.length, 1);
  assert.equal(f.steering.length, 1);
  f.finish(0, "Result: deliver\nFirst report");
  await tick(f);
  assert.equal(f.starts[1].sessionId, sessionId);
  await tick(f);
  assert.match(f.sent[0], /First report/);
});

test("receipt readback never resends, and a lost engine generation never replays work", async t => {
  const f = fixture(t);
  f.uncertainSend();
  await f.service.command(origin, dispatch, approved);
  await tick(f);
  f.finish(0, "Result: done\nAlready finished");
  await tick(f, 2);
  f.restart();
  f.db.prepare("UPDATE lark_orchestration_outbox SET attempted_at=?").run(new Date(Date.now() - 30_000).toISOString());
  f.readback();
  await tick(f, 2);
  assert.equal(f.sent.length, 1);
  assert.equal(f.db.prepare("SELECT receipt FROM lark_orchestration_outbox").pluck().get(), "om_readback");
  await f.service.command({ ...origin, messageId: 2 }, dispatch, approved);
  await tick(f);
  assert.equal(f.service.activeJobCount(), 1);
  f.replaceHost();
  await tick(f, 2);
  assert.equal(f.service.activeJobCount(), 0);
  assert.equal(f.starts.length, 2);
  assert.equal(f.db.prepare("SELECT status FROM lark_orchestration_tasks WHERE message_id=2").pluck().get(), "uncertain");
  f.restart();
  const list = async () => (await f.service.command(origin, { action: "list" }, approved) as Record<string, unknown>[])[0];
  const row = await list();
  assert.equal(row.reason, "engine_host_generation_changed");
  assert.equal(row.canFollowUp, false);
  assert.equal(row.canRetry, false);
  assert.match(String(row.suggestedAction), /独立只读/);
  assert.match(f.sent.at(-1)!, /宿主已更换/);
  const follow = { action: "follow_up", taskId: row.id, expectedRevision: row.revision, text: "verify", expandsScope: false };
  await assert.rejects(f.service.command({ ...origin, messageId: 3 }, follow, approved), /宿主已更换/);
  await assert.rejects(f.service.command({ ...origin, senderId: "other", messageId: 3 }, follow, approved), /not accessible/);
  f.db.prepare("UPDATE lark_orchestration_tasks SET uncertainty_reason=NULL WHERE message_id=2").run();
  assert.equal((await list()).reason, "execution_unconfirmed");
  await f.service.command({ ...origin, messageId: 3 }, { ...dispatch, goal: "Read-only check of existing records" }, approved);
  await tick(f);
  assert.equal(f.starts.length, 3);
  assert.equal(f.starts[2].sessionId, null);
  assert.doesNotMatch(String(f.starts[2].text), /Research three approaches/);
});

test("a lost host during follow-up authorization cannot reopen a task or starve new receipt retries", async t => {
  const f = fixture(t);
  const id = taskId(await f.service.command(origin, dispatch, approved));
  await tick(f);
  const follow = await f.service.command({ ...origin, messageId: 2 },
    { action: "follow_up", taskId: id, expectedRevision: 1, text: "extra scope", expandsScope: true },
    async () => { f.replaceHost(); await tick(f); return "approved"; });
  assert.equal((follow as { status: string }).status, "failed");
  assert.equal(f.db.prepare("SELECT status FROM lark_orchestration_tasks").pluck().get(), "uncertain");
  assert.equal(f.db.prepare("SELECT count(*) FROM lark_orchestration_jobs").pluck().get(), 1);
  f.db.exec("UPDATE lark_orchestration_jobs SET needs_ack=1");
  await tick(f);
  assert.equal(f.db.prepare("SELECT needs_ack FROM lark_orchestration_jobs").pluck().get(), 0);
  assert.equal(f.starts.length, 1);
});

test("approval of dispatch cannot silently elevate a restricted engine or cross task owners", async t => {
  const f = fixture(t);
  const ordinary = { ...origin, trusted: false };
  await assert.rejects(f.service.command(ordinary, dispatch, approved), /does not provide/);
  const result = await f.service.command(ordinary, { ...dispatch, worker: { engine: "claude" } }, approved);
  await assert.rejects(f.service.command({ ...ordinary, messageId: 2, senderId: "another" }, {
    action: "follow_up", taskId: taskId(result), expectedRevision: f.revision(taskId(result)), text: "change scope", expandsScope: false
  }, approved), /not accessible/);
  await tick(f);
  const active = f.native.get(String(f.starts[0].id))!;
  active.approvals.push({ id: "approval" });
  await tick(f);
  assert.equal(f.answers[0].allow, false);
  f.finish(0, "Result: deliver\nOutput must not leave revoked scope");
  f.deny();
  await tick(f, 2);
  assert.deepEqual(f.sent, []);
});

test("requester acceptance is fenced to the original sender and delivered result", async t => {
  const f = fixture(t);
  const task = await f.service.command(origin, { ...dispatch, reviewer: { engine: "requester", criteria: "Verify the dates" } }, approved);
  await tick(f);
  f.finish(0, "Result: deliver\nA dated report.");
  await tick(f, 2);
  assert.equal(f.starts.length, 1);
  const resultId = String(f.starts[0].id);
  const acceptance = { action: "accept", taskId: taskId(task), resultId, expectedRevision: f.revision(taskId(task)),
    verdict: "pass", reason: "Dates verified" };
  await assert.rejects(f.service.command({ ...origin, senderId: "other", messageId: 2 }, acceptance, approved), /not accessible/);
  const accepted = await f.service.command({ ...origin, messageId: 2 }, acceptance, async () => {
    assert.fail("acceptance is not a new execution authorization");
  });
  assert.equal((accepted as { status: string }).status, "approved");
  assert.equal(f.db.prepare("SELECT status FROM lark_orchestration_tasks").pluck().get(), "accepted");
});

test("stale approval cannot overwrite a newer input version, and exact replay returns the stored decision", async t => {
  const f = fixture(t);
  const id = taskId(await f.service.command({ ...origin, threadId: "original-thread" }, {
    ...dispatch, constraints: ["read only"], deliverables: ["report"], resources: ["fixture"]
  }, approved));
  const inThread = (messageId: number) => ({ ...origin, messageId, threadId: "original-thread" });
  const revision = f.revision(id);
  const change = { action: "follow_up", taskId: id, expectedRevision: revision, text: "Include one new source", expandsScope: true };
  let release!: (value: "approved") => void;
  const pending = f.service.command(inThread(2), change, intent => {
    assert.match(intent, /read only/);
    return new Promise(resolve => { release = resolve; });
  });
  const append = { ...change, expandsScope: false, text: "Clarify the original source" };
  const updated = await f.service.command(inThread(3), append, approved);
  release("approved");
  assert.equal((await pending as { status: string }).status, "failed");
  assert.deepEqual(await f.service.command(inThread(3), append, approved), updated);
  assert.equal(f.revision(id), revision + 1);
  assert.deepEqual(await f.service.command({ ...inThread(4), threadId: "other-thread" }, { action: "list" }, approved), []);
  assert.equal(f.db.prepare("SELECT COUNT(*) FROM lark_orchestration_contracts").pluck().get(), 1);
  assert.equal(f.db.prepare("SELECT COUNT(*) FROM lark_orchestration_jobs").pluck().get(), 2);
});

test("same frozen attachment is made available to the reviewer and delivered once", async t => {
  const f = fixture(t, { artifacts: true });
  await f.service.command(origin, { ...dispatch, reviewer: { engine: "claude", criteria: "Verify source rows" } }, approved);
  await tick(f);
  const original = path.join(f.artifacts.workerDirectory(String(f.starts[0].id)), "rows.csv");
  writeFileSync(original, "sku,gmv\n123,45\n");
  f.finish(0, "Result: deliver\nFixture rows\nArtifact: file rows.csv");
  await tick(f);
  writeFileSync(original, "sku,gmv\n123,99\n");
  const reviewFile = String(f.starts[1].text).match(/Frozen file: (\S+rows\.csv)/)?.[1];
  assert(reviewFile);
  assert.equal(readFileSync(reviewFile, "utf8"), "sku,gmv\n123,45\n");
  f.finish(1, "Verdict: pass\nExact rows verified");
  await tick(f, 4);
  assert.deepEqual(f.files.map(o => [o.name, o.bytes.toString()]), [["rows.csv", "sku,gmv\n123,45\n"]]);
  assert.deepEqual(f.postedFiles, ["file_fixture"]);
  assert.equal(f.sent.length, 1);
});

test("attachment uses a private job directory and refuses symlinks before review or upload", async t => {
  const f = fixture(t, { artifacts: true });
  await f.service.command(origin, dispatch, approved);
  await tick(f);
  const source = path.join(f.dir, "unrelated.txt");
  writeFileSync(source, "unrelated");
  symlinkSync(source, path.join(f.artifacts.workerDirectory(String(f.starts[0].id)), "report.txt"));
  f.finish(0, "Result: deliver\nArtifact: file report.txt");
  await tick(f, 3);
  assert.match(f.sent[0], /无法验证/);
  assert.deepEqual(f.files, []);
});

test("unclear reviewer is asked once in its original session, and authorized rework is explicit and one-shot", async t => {
  const f = fixture(t);
  const id = taskId(await f.service.command(origin, { ...dispatch, allowReworkOnce: true,
    reviewer: { engine: "claude", criteria: "Check dates" } }, approved));
  await tick(f);
  const resultId = String(f.starts[0].id);
  const worker = f.native.get(resultId)?.status.sessionId;
  f.finish(0, "Result: deliver\nInitial report");
  await tick(f);
  const review = f.native.get(String(f.starts[1].id))?.status.sessionId;
  f.finish(1, "I looked but have not given a verdict.");
  await tick(f);
  assert.equal(f.starts[2].sessionId, review);
  f.finish(2, "Verdict: changes requested\nDate window is wrong.");
  await tick(f, 3);
  assert.equal(f.starts.length, 3);
  const intent = { action: "rework", taskId: id, expectedRevision: f.revision(id), resultId, text: "Correct the date window" };
  const decision = await f.service.command({ ...origin, messageId: 2 }, intent, async () => { assert.fail("already authorized"); });
  assert.equal((decision as { status: string }).status, "approved");
  assert.deepEqual(await f.service.command({ ...origin, messageId: 2 }, intent, approved), decision);
  await tick(f);
  assert.equal(f.starts[3].sessionId, worker);
  assert.match(String(f.starts[3].text), /Date window is wrong/);
  const second = await f.service.command({ ...origin, messageId: 3 }, { ...intent, expectedRevision: f.revision(id) }, approved);
  assert.equal((second as { status: string }).status, "failed");
});

test("engine and global limits allow disjoint engines without concurrent runs for the same task", async t => {
  const f = fixture(t, { concurrent: true });
  await f.service.command(origin, dispatch, approved);
  await f.service.command({ ...origin, messageId: 2 }, dispatch, approved);
  await f.service.command({ ...origin, messageId: 3 }, { ...dispatch, worker: { engine: "dsh" } }, approved);
  await tick(f);
  assert.deepEqual(f.starts.map(row => row.engineId), ["codex", "dsh"]);
  f.finish(0, "Result: done\nFinished");
  await tick(f);
  assert.deepEqual(f.starts.map(row => row.engineId), ["codex", "dsh", "codex"]);
});

test("amending the review contract cannot apply a late verdict under the old criteria", async t => {
  const f = fixture(t);
  const task = taskId(await f.service.command(origin, { ...dispatch, reviewer: { engine: "claude", criteria: "Old criteria" } }, approved));
  await tick(f);
  f.finish(0, "Result: deliver\nCandidate");
  await tick(f);
  const revised = await f.service.command({ ...origin, messageId: 2 }, { action: "amend_review", taskId: task,
    expectedRevision: f.revision(task), reviewer: { engine: "agy", criteria: "New criteria" } }, intent => {
    assert.match(intent, /New criteria/); return approved();
  });
  assert.equal((revised as { contractRevision: number }).contractRevision, 2);
  f.finish(1, "Verdict: pass\nOnly old checks passed");
  await tick(f);
  assert.equal(f.starts[2].engineId, "agy");
  assert.equal(f.db.prepare("SELECT status FROM lark_orchestration_tasks").pluck().get(), "awaiting_review");
  f.finish(2, "Verdict: changes requested\nThe new check failed");
  await tick(f, 3);
  assert.equal(f.db.prepare("SELECT COUNT(*) FROM lark_orchestration_reviews").pluck().get(), 2);
  assert.match(f.sent.join("\n"), /The new check failed/);
  assert.doesNotMatch(f.sent.join("\n"), /Only old checks passed/);
});

test("a worker's unmarked text is clarified before silently bypassing a requested review", async t => {
  const f = fixture(t);
  await f.service.command(origin, { ...dispatch, reviewer: { engine: "claude", criteria: "Check evidence" } }, approved);
  await tick(f);
  const worker = f.native.get(String(f.starts[0].id))?.status.sessionId;
  f.finish(0, "The completed report did not state whether to submit.");
  await tick(f);
  assert.equal(f.starts[1].engineId, "codex");
  assert.equal(f.starts[1].sessionId, worker);
  assert.equal(f.sent.length, 0);
  f.finish(1, "Result: deliver\nReport with evidence");
  await tick(f);
  assert.equal(f.starts[2].engineId, "claude");
});

test("upgrading the previous pilot preserves accepted task identity and never replays a legacy command", async t => {
  const f = fixture(t);
  const created = await f.service.command(origin, dispatch, approved);
  f.db.exec(`ALTER TABLE lark_orchestration_commands RENAME TO fixture_v13_command;
    CREATE TABLE lark_orchestration_commands(source_id INTEGER NOT NULL,task_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(source_id,task_id));
    INSERT INTO lark_orchestration_commands SELECT source_id,task_id,request_hash,status FROM fixture_v13_command;
    DROP TABLE fixture_v13_command;`);
  f.restart();
  const replay = await f.service.command(origin, dispatch, async () => { assert.fail("legacy command cannot be replayed"); });
  assert.equal(taskId(replay), taskId(created));
  await tick(f);
  assert.equal(f.starts.length, 1);
  assert.equal(f.db.prepare("SELECT COUNT(*) FROM lark_orchestration_contracts").pluck().get(), 1);
});

test("dynamic concurrency limits and authorizeOperation route worker approvals without restart", async t => {
  const f = fixture(t);
  let limits = { global: 1, perEngine: 1 };
  const reviewed: string[] = [];
  const service = new TaskOrchestration({
    db: f.db,
    host: f.host,
    workspace: () => f.dir,
    concurrency: () => limits,
    allows: () => true,
    authorizeOperation: async (_origin, _jobId, request) => {
      reviewed.push(request.text);
      return request.text.includes("read-only");
    },
    send: (_id, body) => ({ receipt: `om_${body.length}` }),
    report: () => {}
  });
  t.after(() => service.close());

  await service.command({ ...origin, messageId: 101, trusted: false }, { ...dispatch, worker: { engine: "claude" } }, approved);
  await service.command({ ...origin, messageId: 102, trusted: false }, { ...dispatch, worker: { engine: "claude" } }, approved);
  await service.tick();
  assert.equal(f.starts.length, 1);
  assert.equal(f.starts[0].workerTools, true);

  // Raise concurrency dynamically without restarting.
  limits = { global: 4, perEngine: 2 };
  await service.tick();
  assert.equal(f.starts.length, 2);

  // Route pending native approvals through authorizeOperation.
  const firstId = String(f.starts[0].id);
  const snap = f.native.get(firstId)!;
  snap.approvals.push(
    { id: "req-allow", operation: { engineId: "claude", text: "Run read-only query", cwd: f.dir } },
    { id: "req-deny", operation: { engineId: "claude", text: "Run rm -rf /", cwd: f.dir } }
  );
  await service.tick();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(reviewed, ["Run read-only query", "Run rm -rf /"]);
  assert.deepEqual(f.answers.map(a => ({ id: a.requestId, allow: a.allow })), [
    { id: "req-allow", allow: true },
    { id: "req-deny", allow: false }
  ]);
});

test("Chinese/Unicode task artifact filenames freeze, upload, and download via RFC 5987 Content-Disposition", async t => {
  const f = fixture(t, { artifacts: true });
  f.db.exec(`CREATE TABLE lark_messages (id INTEGER PRIMARY KEY, chat_type TEXT, received_at TEXT);
    CREATE TABLE contacts (open_id TEXT PRIMARY KEY, name TEXT);
    INSERT INTO lark_messages VALUES(1,'group','2026-01-01T00:00:00Z');
    INSERT INTO contacts VALUES('requester','Fixture Requester');`);
  const app = Fastify();
  t.after(() => app.close());
  const headers = { authorization: "Bearer test-runtime-token" };
  registerTaskOrchestrationReadRoutes(app, f.db, request => request.headers.authorization === headers.authorization);

  const issued = await f.service.command(origin, dispatch, approved);
  await tick(f);
  const resultId = String(f.starts[0].id);
  const unicodeName = "三仓独立复审汇总.md";
  writeFileSync(path.join(f.artifacts.workerDirectory(resultId), unicodeName), "# 复审结论\n无阻塞项\n");
  f.finish(0, `Result: deliver\n三仓独立复审已完成。\nArtifact: file ${unicodeName}`);
  await tick(f, 3);

  const detail = (await app.inject({ url: `/v1/orchestration-tasks/${taskId(issued)}`, headers })).json();
  assert.equal(detail.status, "finished");
  assert.equal(detail.result.artifacts[0].name, unicodeName);
  const download = await app.inject({
    url: `/v1/orchestration-tasks/${taskId(issued)}/results/${resultId}/files/${detail.result.artifacts[0].id}`,
    headers
  });
  assert.equal(download.statusCode, 200);
  assert.equal(
    download.headers["content-disposition"],
    `attachment; filename="artifact.md"; filename*=UTF-8''${encodeURIComponent(unicodeName)}`
  );
  assert.equal(download.body, "# 复审结论\n无阻塞项\n");

  assert.throws(() => f.artifacts.freeze(resultId, "Artifact: file ../escape.md", f.dir), /designated task directory/);
  assert.throws(() => f.artifacts.freeze(resultId, "Artifact: file bad..name.md", f.dir), /designated task directory/);
  assert.throws(() => f.artifacts.freeze(resultId, `Artifact: file ${"中".repeat(81)}.md`, f.dir), /designated task directory/);
});

test("artifact freezing tolerates trailing spaces, plus signs, png/html, >4MB files, multi-repo git commits, and surfaces error reasons", async t => {
  const f = fixture(t, { artifacts: true });
  const childRepo = path.join(f.dir, "runtimes", "demo-repo");
  mkdirSync(childRepo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: childRepo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: childRepo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: childRepo });
  writeFileSync(path.join(childRepo, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: childRepo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: childRepo });
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: childRepo, encoding: "utf8" }).trim();

  await f.service.command(origin, dispatch, approved);
  await tick(f);
  const jobId = String(f.starts[0].id);
  const workerDir = f.artifacts.workerDirectory(jobId);
  writeFileSync(path.join(workerDir, "美区343图文_D+1_2026-12-01至12-07.xlsx"), Buffer.alloc(5 * 1024 * 1024, 0x41));
  writeFileSync(path.join(workerDir, "trend-chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(path.join(workerDir, "report.html"), "<h1>ok</h1>");
  f.finish(0, [
    "Result: deliver",
    "已完成复审与导出。",
    "Artifact: file 美区343图文_D+1_2026-12-01至12-07.xlsx  ",
    "Artifact: file trend-chart.png  ",
    "Artifact: file report.html",
    `Artifact: git ${commitSha}  `
  ].join("\n"));
  await tick(f, 5);
  assert.equal(f.db.prepare("SELECT status FROM lark_orchestration_tasks").pluck().get(), "finished");
  assert.deepEqual(f.files.map(o => o.name), [
    "美区343图文_D+1_2026-12-01至12-07.xlsx",
    "trend-chart.png",
    "report.html"
  ]);
  assert.match(f.sent[0], new RegExp(`Git: ${commitSha}`));

  // Missing file surfaces a clear Chinese reason instead of an opaque error
  const f2 = fixture(t, { artifacts: true });
  await f2.service.command({ ...origin, messageId: 2 }, dispatch, approved);
  await tick(f2);
  f2.finish(0, "Result: deliver\nBody\nArtifact: file missing.md");
  await tick(f2, 3);
  assert.match(f2.sent[0], /产物引用无法验证（产物文件不存在）/);
});

test("dispatch uses configured defaultWorker when worker is omitted or partial, and respects explicit overrides", async t => {
  let defaultRoute: { engine: string; model?: string | null } = { engine: "agy", model: "gemini-4-neon-high" };
  const f = fixture(t);
  const service = new TaskOrchestration({
    db: f.db,
    host: f.host,
    workspace: () => f.dir,
    defaultWorker: () => defaultRoute,
    allows: () => true,
    send: (_id, body) => ({ receipt: `om_${body.length}` }),
    report: () => {}
  });
  t.after(() => service.close());

  // 1. Omitting worker inherits configured external engine + model (agy)
  await service.command({ ...origin, messageId: 201 }, { action: "dispatch", goal: "Run with default agy" }, approved);
  await service.tick();
  assert.equal(f.starts[0].engineId, "agy");
  assert.equal(f.starts[0].model, "gemini-4-neon-high");

  // 2. Switching default to codex + model: omitting model with matching engine still inherits configured model
  defaultRoute = { engine: "codex", model: "gpt-6.1-terra" };
  await service.command({ ...origin, messageId: 202 }, { action: "dispatch", goal: "Run with default codex", worker: { engine: "codex" } }, approved);
  await service.tick();
  assert.equal(f.starts[1].engineId, "codex");
  assert.equal(f.starts[1].model, "gpt-6.1-terra");

  // 3. Explicit engine + model overrides defaultWorker
  await service.command({ ...origin, messageId: 203 }, { action: "dispatch", goal: "Explicit claude", worker: { engine: "claude", model: "claude-sonnet-4-5" } }, approved);
  await service.tick();
  assert.equal(f.starts[2].engineId, "claude");
  assert.equal(f.starts[2].model, "claude-sonnet-4-5");
});

test("a pending scope change cannot mask a new worker report or replay it on timeout", async t => {
  const f = fixture(t);
  const id = taskId(await f.service.command(origin, dispatch, approved));
  await tick(f);
  f.db.exec(`CREATE TABLE lark_messages(id INTEGER PRIMARY KEY, chat_id TEXT, sender_id TEXT, thread_id TEXT,
    direction TEXT, reply_trigger TEXT, message_id TEXT);
    INSERT INTO lark_messages VALUES(1,'chat','requester',NULL,'inbound','mention','original');
    INSERT INTO lark_messages VALUES(2,'chat','requester',NULL,'inbound','mention','next');`);
  const next = { ...origin, messageId: 2 };
  const revision = f.revision(id);
  let expire!: () => void;
  const waiting = f.service.command(next, { action: "follow_up", taskId: id, expectedRevision: revision,
    text: "Investigate and fix", expandsScope: true }, () => new Promise(resolve => { expire = () => resolve("expired"); }));
  assert.match(progressForQuestion(f.db, origin, null)!, /正在执行[\s\S]*等待授权/);
  assert.equal(progressForQuestion(f.db, { ...origin, senderId: "other" }, null), undefined);
  assert.equal(progressForQuestion(f.db, { ...origin, threadId: "other" }, null), undefined);
  assert.equal(updatedProgress(f.db, next), undefined);
  f.finish(0, "Result: blocked\n656 条已入队，剩余项目待核。");
  await tick(f, 2);
  assert.equal(f.service.revisionCurrent(id, revision), false);
  expire();
  assert.equal((await waiting as { status: string }).status, "expired");
  assert.match(updatedProgress(f.db, next)!, /审批超时[\s\S]*656 条已入队/);
  assert.equal(updatedProgress(f.db, { ...next, policy: "revoked" }), undefined);
  assert.match(progressForQuestion(f.db, { ...origin, messageId: 3 }, null)!, /656 条已入队/);
  const status = await f.service.command(next, { action: "list", taskId: id }, async () => assert.fail("read-only"));
  assert.match(JSON.stringify(status), /656 条已入队/);
  assert.equal(f.starts.length, 1);
  assert.equal(f.sent.length, 1);
  f.restart();
  assert.match(updatedProgress(f.db, next)!, /656 条已入队/);
  await f.service.command({ ...origin, messageId: 3 }, { action: "follow_up", taskId: id, expectedRevision: f.revision(id),
    text: "Read new totals", expandsScope: false }, approved);
  assert.doesNotMatch(JSON.stringify(await f.service.command(next, { action: "list", taskId: id }, approved)), /656 条已入队/);
  assert.doesNotMatch(progressForQuestion(f.db, next, null)!, /656/);
});

test("a follow-up freezes text, attachment and receipt readback to its own source across restart", async t => {
  const f = fixture(t, { artifacts: true });
  const id = taskId(await f.service.command(origin, dispatch, approved));
  await tick(f);
  f.finish(0, "Result: done\nOriginal");
  await tick(f, 2);
  assert.deepEqual(f.targets, [1]);
  await f.service.command({ ...origin, messageId: 8 }, { action: "follow_up", taskId: id, expectedRevision: f.revision(id),
    text: "Update report", expandsScope: false }, async () => assert.fail("already in scope"));
  await tick(f);
  writeFileSync(path.join(f.artifacts.workerDirectory(String(f.starts[1].id)), "report.csv"), "rows,1");
  f.uncertainSend();
  f.finish(1, "Result: deliver\nUpdated\nArtifact: file report.csv");
  await tick(f, 3);
  assert.deepEqual(f.targets, [1, 8, 8]);
  f.restart();
  f.db.prepare("UPDATE lark_orchestration_outbox SET attempted_at='2000-01-01' WHERE state='sending'").run();
  f.readback();
  await tick(f, 2);
  assert.deepEqual(f.readTargets, [8, 8]);
  assert.deepEqual(f.targets, [1, 8, 8]);
  assert.equal(f.db.prepare("SELECT message_id FROM lark_orchestration_tasks").pluck().get(), 1);
});

test("old pending sends keep the original anchor on migration and never resend", async t => {
  const f = fixture(t);
  await f.service.command(origin, dispatch, approved);
  await tick(f);
  f.uncertainSend();
  f.finish(0, "Result: done\nOld result");
  await tick(f, 2);
  f.db.exec("ALTER TABLE lark_orchestration_outbox DROP COLUMN reply_source_id");
  f.restart();
  f.db.prepare("UPDATE lark_orchestration_outbox SET attempted_at='2000-01-01'").run();
  f.readback();
  await tick(f);
  assert.deepEqual(f.targets, [1]);
  assert.deepEqual(f.readTargets, [1]);
});

test("a lost steer receipt and simultaneous Worker approval use the accepted source only", async t => {
  const seen: number[] = [];
  const f = fixture(t, { approve: async () => {
    seen.push(f.service.workerTurn(String(f.starts[0].id))!.sourceId);
    return true;
  } });
  const task = await f.service.command(origin, dispatch, approved);
  await tick(f);
  const job = String(f.starts[0].id);
  await f.service.command({ ...origin, messageId: 2 }, { action: "follow_up", taskId: taskId(task),
    expectedRevision: f.revision(taskId(task)), text: "change target", expandsScope: false }, approved);
  f.loseSteer();
  await tick(f);
  const snapshot = f.native.get(job)!;
  const operation = {engineId:snapshot.engineId,cwd:f.dir,text:"read"};
  snapshot.approvals.push({id:"new",inputId:snapshot.inputs[0].id,operation},{id:"stale",operation});
  await tick(f);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen,[2]);
  assert.equal(f.answers.find(a => a.requestId === "new")?.allow,true);
  assert.equal(f.answers.find(a => a.requestId === "stale")?.allow,false);
});

test("trusted workers require an unambiguous input both before and after approval", async t => {
  let calls = 0;
  const f = fixture(t, { approve: async () => {
    calls++;
    f.db.prepare("UPDATE lark_orchestration_jobs SET state='uncertain',parent_id=? WHERE state='queued'").run(f.starts[0].id);
    return true;
  } });
  const task = await f.service.command(origin, dispatch, approved);
  await tick(f);
  const job = String(f.starts[0].id);
  await f.service.command({ ...origin, messageId: 2 }, { action:"follow_up", taskId:taskId(task),
    expectedRevision:f.revision(taskId(task)), text:"clarify the original goal", expandsScope:false }, approved);
  const snapshot = f.native.get(job)!;
  for (const id of ["changed-during-check", "already-uncertain"]) {
    snapshot.approvals.push({ id, operation:{ engineId:snapshot.engineId, cwd:f.dir, text:"read" } });
    await tick(f);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(calls, 1);
  assert.deepEqual(f.answers.map(answer => answer.allow), [false, false]);
});

test("worker-only follow-up owns just its admitted turn and retries AGY setup once across restart", async t => {
  const f = fixture(t);
  const id = taskId(await f.service.command({ ...origin, turnId: "first" },
    { ...dispatch, delivery: "worker_only", worker: { engine: "agy" } }, approved));
  await tick(f);
  f.finish(0, "Result: deliver\nFirst answer");
  await tick(f, 2);
  await f.service.command({ ...origin, messageId: 2, turnId: "second" },
    { action: "follow_up", taskId: id, expectedRevision: f.revision(id), text: "Add a report", expandsScope: true },
    async () => ({ turnGrant: "manual" as const }));
  await tick(f);
  const fail = (index: number) => {
    f.native.get(String(f.starts[index].id))!.status = { state: "failed", diagnostic: { stage: "model", code: "selector" } };
  };
  fail(1);
  await tick(f);
  f.restart();
  assert.equal(f.service.ownsForegroundReply(2, "second"), true);
  assert.equal(f.service.ownsForegroundReply(2, "other"), false);
  assert.equal(f.sent.length, 1);
  assert.equal(f.starts.length, 3);
  assert.notEqual(f.starts[2].id, f.starts[1].id);
  assert.ok(f.starts[1].sessionId);
  assert.equal(f.starts[2].sessionId, f.starts[1].sessionId);
  assert.equal(f.service.workerTurn(String(f.starts[2].id))?.grant, "manual");
  fail(2);
  await tick(f, 3);
  assert.equal(f.starts.length, 3);
  assert.deepEqual(f.targets, [1, 2]);
  assert.match(f.sent[1], /已自动重试一次/);
});

test("AGY selector recovery delivers once and never replays a session with execution evidence", async t => {
  const f = fixture(t);
  for (const messageId of [1, 2]) {
    await f.service.command({ ...origin, messageId }, { ...dispatch, worker: { engine: "agy" } }, approved);
    await tick(f);
    const run = f.native.get(String(f.starts.at(-1)!.id))!;
    run.status = { state: "failed", diagnostic: { stage: "model", code: "selector" },
      sessionId: messageId === 1 ? undefined : "already-started" };
    await tick(f);
    if (messageId === 1) f.finish(1, "Result: deliver\nRecovered");
    await tick(f, 2);
  }
  assert.equal(f.starts.length, 3);
  assert.deepEqual(f.targets, [1, 2]);
  assert.match(f.sent[0], /Recovered/);
  assert.match(f.sent[1], /选择器/);
});
