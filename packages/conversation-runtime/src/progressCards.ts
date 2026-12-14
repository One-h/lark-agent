import type Database from "better-sqlite3";
import { larkReplyIdempotencyKey, type LarkProgressContent, type LarkProgressEntry, type LarkProgressState, type LarkWorkerProgressState } from "@lark-agent/adapter-lark-cli";
import { larkBuiltinPluginEnabled } from "./builtinPlugins.js";
import { config, db, getAppSettings, larkProgressSender, larkProgressUpdater, nowIso, recordOutboundLarkMessage, type LarkMessageRow } from "./context.js";
import type { ExecutionWorkStage, ExecutionWorkSummary } from "./executionEngines.js";
import { ownerAssistMayExecute } from "./ownerMentionAssist.js";
import { onLarkTurnObservation } from "./turnObservations.js";

type ProgressRow = { progress_id: string; native_turn_id: string; thread_id: string; lark_message_id: number; message_id: string;
  card_message_id: string | null; entries_json: string; state: LarkProgressState; version: number; delivered_version: number;
  pending: number; create_attempted: number; attempts: number; next_attempt_at: string };
const inFlight = new WeakMap<Database.Database, Map<string, Promise<void>>>();
const subscriptions = new WeakMap<Database.Database, ReturnType<typeof onLarkTurnObservation>>();
const updateIntervalMs = 10_000;
const maxAttempts = 5;
function tasks(database: Database.Database) {
  let map = inFlight.get(database);
  if (!map) { map = new Map(); inFlight.set(database, map); }
  return map;
}
function row(database: Database.Database, id: string) { return database.prepare("SELECT * FROM lark_progress_cards WHERE progress_id=?").get(id) as ProgressRow | undefined; }
function textOf(entries: LarkProgressEntry[], state: LarkProgressState) { return `[任务进度 · ${state}]\n${entries.map(e => e.text).join("\n")}`; }

type ProgressSource = Pick<LarkMessageRow, "id" | "message_id" | "sender_type" | "chat_type">;
const handoffKey = "worker-handoff";
const engineLabels: Record<string, string> = { codex: "Codex", claude: "Claude", dsh: "DSH", opencode: "OpenCode", agy: "AGY" };

const workerStageKey = "worker-stage";
const workerStepsKey = "worker-steps";
const workerRefreshMs = 30_000;
const stepLabels: Record<ExecutionWorkStage, string> = {
  read: "读取资料", search: "检索信息", execute: "执行命令", change: "修改文件", other: "调用工具"
};

function workerSteps(work: ExecutionWorkSummary): string {
  let total = 0;
  const groups: string[] = [];
  for (const key of Object.keys(stepLabels) as ExecutionWorkStage[]) {
    const count = work.completed[key] ?? 0;
    if (count > 0) {
      total += count;
      groups.push(stepLabels[key] + " " + count);
    }
  }
  return "已完成 " + total + " 个工具步骤" + (groups.length ? " · " + groups.join("、") : "");
}

function elapsed(start: string, now: string): string {
  const seconds = Math.max(0, Math.floor((Date.parse(now) - Date.parse(start)) / 1000));
  return (seconds >= 60 ? Math.floor(seconds / 60) + " 分 " : "") + seconds % 60 + " 秒";
}

export function queueLarkWorkerHandoffProgress(messageId: number, turnId: string, engine: string, state: LarkWorkerProgressState = "worker_queued", work?: ExecutionWorkSummary, reason?: string): boolean {
  const source = db.prepare(`SELECT m.id,m.message_id,m.sender_type,m.chat_type,COALESCE(e.session_id,m.codex_session_id) AS session_id
    FROM lark_messages m LEFT JOIN lark_topic_engine_runs e ON e.lark_message_id=m.id
    WHERE m.id=? AND COALESCE(e.turn_id,m.codex_turn_id)=?`).get(messageId, turnId) as (ProgressSource & { session_id?: string }) | undefined;
  const existing = db.prepare("SELECT progress_id,thread_id FROM lark_progress_cards WHERE native_turn_id=? LIMIT 1")
    .get(turnId) as Pick<ProgressRow, "progress_id" | "thread_id"> | undefined;
  if (!source) return false;
  const progressId = existing?.progress_id ?? turnId;
  const added = queueLarkProgressUpdate({ progressId, turnId,
    threadId: existing?.thread_id ?? source.session_id ?? turnId, source, eventId: handoffKey, text: `已派给 ${engineLabels[engine] ?? engine}` });
  const current = row(db, progressId);
  if (!current || !larkBuiltinPluginEnabled(db, "progress-cards") || config.runtimeMode !== "active"
    || !getAppSettings().larkCodexInterimRepliesEnabled || config.groupPrivacyEnforced && source.chat_type !== "p2p") return added;
  const entries = JSON.parse(current.entries_json) as LarkProgressEntry[];
  const handoff = entries.find(entry => entry.id === handoffKey);
  if (!handoff) return added;
  const now = nowIso();
  const previousStage = entries.find(entry => entry.id === workerStageKey);
  const previousSteps = entries.find(entry => entry.id === workerStepsKey);
  const changed = current.state !== state;
  // Repeated attaches never imply new work. Only refresh the existing card at a bounded cadence.
  if (!changed && (state !== "worker_running" || current.pending ||
    previousStage && Date.now() - Date.parse(previousStage.at) < workerRefreshMs)) return added;
  if (changed && state === "worker_queued") handoff.at = now;
  const shown = entries.filter(entry => entry.id !== workerStageKey && entry.id !== workerStepsKey);
  if (state !== "worker_queued") {
    const stage = work?.waitingApproval ? "等待授权" : work?.stage ? stepLabels[work.stage] : "处理中";
    const text = (state === "worker_running" ? "当前阶段：" + stage + " · " : "") + "委托耗时 " + elapsed(handoff.at, now);
    shown.push({ id: workerStageKey, at: now, text: state === "worker_blocked" && reason ? text + " · " + reason : text });
    if (work) shown.push({ id: workerStepsKey, at: now, text: workerSteps(work) });
    else if (previousSteps) shown.push(previousSteps);
  }
  db.prepare("UPDATE lark_progress_cards SET state=?,entries_json=?,version=version+1,pending=1,attempts=0,next_attempt_at=?,updated_at=? WHERE progress_id=?")
    .run(state, JSON.stringify(shown.slice(-5)), now, now, progressId);
  void retryPendingLarkProgressCards();
  return true;
}

export function observeLarkProgressCards(database: Database.Database): () => void {
  subscriptions.get(database)?.close();
  const subscription = onLarkTurnObservation(database, event => {
    if (!database.open || database !== db || !larkBuiltinPluginEnabled(database, "progress-cards")) return;
    if (event.kind === "turn.finished") {
      finishLarkProgressCard(event.runId, event.outcome);
      return;
    }
    if (event.kind !== "turn.progress") return;
    const source = database.prepare(`SELECT m.id,m.message_id,m.sender_type,m.chat_type
      FROM lark_messages m LEFT JOIN lark_topic_engine_runs e ON e.lark_message_id=m.id
      WHERE m.id=? AND COALESCE(e.turn_id,m.codex_turn_id)=?`).get(event.sourceMessageId, event.turnId) as ProgressSource | undefined;
    if (source) queueLarkProgressUpdate({ progressId: event.runId, turnId: event.turnId, threadId: event.threadId,
      source, eventId: event.progressKey, text: event.summary });
  }, { kinds: ["turn.progress", "turn.finished"] });
  subscriptions.set(database, subscription);
  return () => {
    subscription.close();
    if (subscriptions.get(database) === subscription) subscriptions.delete(database);
  };
}

export function queueLarkProgressUpdate(input: { progressId: string; turnId: string; threadId: string; source: ProgressSource; eventId: string; text: string }): boolean {
  try {
  if (!larkBuiltinPluginEnabled(db, "progress-cards") || config.runtimeMode !== "active" || !getAppSettings().larkCodexInterimRepliesEnabled || input.source.sender_type === "bot" || !ownerAssistMayExecute(input.source.id)
    || config.groupPrivacyEnforced && input.source.chat_type !== "p2p" || !input.source.message_id) return false;
  const text = input.text.trim().replace(/\s+/g, " ").slice(0, 180);
  if (!text) return false;
  const previous = row(db, input.progressId);
  if (previous && previous.state !== "running") return false;
  const entries = previous ? JSON.parse(previous.entries_json) as LarkProgressEntry[] : [];
  if (entries.some(e => e.id === input.eventId || e.text === text)) return false;
  const now = nowIso();
  entries.push({ id: input.eventId, text, at: now });
  const handoff = entries.find(entry => entry.id === handoffKey);
  const shown = handoff ? [...entries.filter(entry => entry.id !== handoffKey).slice(-4), handoff] : entries.slice(-5);
  db.prepare(`INSERT INTO lark_progress_cards(progress_id,native_turn_id,thread_id,lark_message_id,message_id,entries_json,next_attempt_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(progress_id) DO UPDATE SET native_turn_id=excluded.native_turn_id,thread_id=excluded.thread_id,
    entries_json=excluded.entries_json,version=version+1,pending=1,updated_at=excluded.updated_at`).run(input.progressId, input.turnId, input.threadId,
    input.source.id, input.source.message_id, JSON.stringify(shown), now, now, now);
  void retryPendingLarkProgressCards();
  return true;
  } catch { console.warn("lark_progress_store_failed"); return false; }
}

export function finishLarkProgressCard(progressId: string, state: Exclude<LarkProgressState, "running">): void {
  if (!db?.open || !larkBuiltinPluginEnabled(db, "progress-cards")) return;
  try {
  const now = nowIso();
  db.prepare("UPDATE lark_progress_cards SET state=?,version=version+1,pending=1,attempts=0,next_attempt_at=?,updated_at=? WHERE progress_id=? AND state='running'")
    .run(state, now, now, progressId);
  void retryPendingLarkProgressCards();
  } catch { console.warn("lark_progress_finish_failed"); }
}

export function rebindLarkProgressCard(progressId: string, turnId: string, threadId: string): void {
  if (!larkBuiltinPluginEnabled(db, "progress-cards")) return;
  db.prepare("UPDATE lark_progress_cards SET native_turn_id=?,thread_id=? WHERE progress_id=? AND state='running'").run(turnId, threadId, progressId);
}

async function deliver(database: Database.Database, id: string): Promise<void> {
  // One writer per card: a terminal update must follow, never race an older PATCH.
  for (let pass = 0; pass < 3 && database.open && database === db; pass++) {
    if (!larkBuiltinPluginEnabled(database, "progress-cards")) return;
    const current = row(database, id);
    if (!current?.pending || current.attempts >= maxAttempts || Date.parse(current.next_attempt_at) > Date.now()) return;
    const source = database.prepare(`SELECT m.*, COALESCE(e.turn_id,m.codex_turn_id) AS execution_turn_id
      FROM lark_messages m LEFT JOIN lark_topic_engine_runs e ON e.lark_message_id=m.id WHERE m.id=?`)
      .get(current.lark_message_id) as (LarkMessageRow & { execution_turn_id: string | null }) | undefined;
    if (!source || source.message_id !== current.message_id) return;
    if (current.state === "running" && (source.execution_turn_id !== current.native_turn_id || !["queued", "running"].includes(source.codex_status))) {
      const state = source.execution_turn_id === current.native_turn_id && ["answered", "no_reply"].includes(source.codex_status) ? "completed" : "interrupted";
      database.prepare("UPDATE lark_progress_cards SET state=?,version=version+1,next_attempt_at=? WHERE progress_id=? AND state='running'").run(state, nowIso(), id);
      continue;
    }
    if ((current.state === "running" || current.state.startsWith("worker_")) &&
      (config.groupPrivacyEnforced && source.chat_type !== "p2p" || !getAppSettings().larkCodexInterimRepliesEnabled)) return;
    const entries = JSON.parse(current.entries_json) as LarkProgressEntry[];
    const handoff = entries.some(entry => entry.id === handoffKey);
    if (!current.card_message_id && !current.create_attempted && current.state !== "running"
      && (!handoff || source.execution_turn_id !== current.native_turn_id
        || config.groupPrivacyEnforced && source.chat_type !== "p2p" || !getAppSettings().larkCodexInterimRepliesEnabled)) {
      database.prepare("UPDATE lark_progress_cards SET pending=0,delivered_version=version WHERE progress_id=?").run(id);
      return;
    }
    try {
      const content: LarkProgressContent = { state: current.state, entries };
      let cardId = current.card_message_id;
      if (!cardId) {
        database.prepare("UPDATE lark_progress_cards SET create_attempted=1 WHERE progress_id=?").run(id);
        const sent = await larkProgressSender(current.message_id, content, larkReplyIdempotencyKey("progress", id));
        if (!sent.ok || !sent.messageId) throw new Error("Progress card returned no message receipt");
        cardId = sent.messageId;
        if (!database.open || database !== db) return;
        database.prepare("UPDATE lark_progress_cards SET card_message_id=? WHERE progress_id=?").run(cardId, id);
        // Do not mark the original question replied: only the final text does that.
        recordOutboundLarkMessage({ messageId: cardId, chatId: source.chat_id, chatType: source.chat_type, recipientId: source.sender_id,
          content: textOf(content.entries, content.state), replyToMessageId: current.message_id, messageAt: sent.messageAt, messageType: "interactive", source: "reply" });
        // A UUID retry may return the receipt of an older accepted body.
        if (current.create_attempted) {
          if (!larkBuiltinPluginEnabled(database, "progress-cards")) return;
          await larkProgressUpdater(cardId, content);
        }
      } else await larkProgressUpdater(cardId, content);
      if (!database.open || database !== db) return;
      const latest = row(database, id)!;
      const now = nowIso();
      const next = latest.state === "running" ? new Date(Date.now() + updateIntervalMs).toISOString() : now;
      database.prepare("UPDATE lark_progress_cards SET delivered_version=?,pending=CASE WHEN version=? THEN 0 ELSE 1 END,attempts=0,last_error=NULL,next_attempt_at=? WHERE progress_id=?")
        .run(current.version, current.version, next, id);
      database.prepare("UPDATE lark_messages SET content=? WHERE message_id=? AND direction='outbound'").run(textOf(content.entries, content.state), cardId);
    } catch (error) {
      if (!database.open) return;
      const attempts = current.attempts + 1;
      database.prepare("UPDATE lark_progress_cards SET attempts=?,pending=?,next_attempt_at=?,last_error=? WHERE progress_id=?")
        .run(attempts, attempts >= maxAttempts ? 0 : 1, new Date(Date.now() + Math.min(60_000, 1000 * 2 ** attempts)).toISOString(), error instanceof Error ? error.message.slice(0, 500) : "Progress delivery failed", id);
      return;
    }
  }
}

export async function retryPendingLarkProgressCards(database = db): Promise<void> {
  try {
  if (!database?.open || database !== db || !larkBuiltinPluginEnabled(database, "progress-cards") || config.runtimeMode !== "active") return;
  const rows = database.prepare("SELECT progress_id FROM lark_progress_cards WHERE pending=1 AND next_attempt_at<=? AND attempts<? ORDER BY next_attempt_at LIMIT 20")
    .all(nowIso(), maxAttempts) as Array<{ progress_id: string }>;
  const map = tasks(database);
  const pending: Promise<void>[] = [];
  for (const r of rows) {
    let task = map.get(r.progress_id);
    if (!task) {
      task = Promise.resolve().then(() => deliver(database, r.progress_id)).catch(error => { console.warn(`lark_progress_delivery_failed ${error instanceof Error ? error.name : "Error"}`); })
        .finally(() => { map.delete(r.progress_id); });
      map.set(r.progress_id, task);
    }
    pending.push(task);
  }
  await Promise.all(pending);
  } catch { console.warn("lark_progress_retry_failed"); }
}

export async function drainLarkProgressCards(database = db): Promise<void> {
  await subscriptions.get(database)?.drain();
  await retryPendingLarkProgressCards(database);
  await Promise.all(inFlight.get(database)?.values() ?? []);
}

export function reconcileLarkProgressCards(): void {
  if (!larkBuiltinPluginEnabled(db, "progress-cards")) return;
  const cards = db.prepare(`SELECT progress_id,CASE WHEN COALESCE(e.turn_id,m.codex_turn_id)=p.native_turn_id THEN m.codex_status ELSE NULL END AS codex_status
    FROM lark_progress_cards p LEFT JOIN lark_messages m ON m.id=p.lark_message_id
    LEFT JOIN lark_topic_engine_runs e ON e.lark_message_id=p.lark_message_id
    WHERE p.state='running' AND (m.id IS NULL OR COALESCE(e.turn_id,m.codex_turn_id) IS NOT p.native_turn_id OR m.codex_status NOT IN ('queued','running'))`).all() as Array<{ progress_id: string; codex_status?: string }>;
  for (const card of cards) finishLarkProgressCard(card.progress_id, card.codex_status === "answered" || card.codex_status === "no_reply" ? "completed" : "interrupted");
}
