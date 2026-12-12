import type Database from "better-sqlite3";
import { unicodeSafePrefix } from "@lark-agent/adapter-codex-app-server";
import type { TaskOrigin } from "./taskOrchestration.js";

type Db = Database.Database;
type Progress = { id: string; status: string; current_result: string | null; awaiting: number };
const labels: Record<string, string> = {
  authorizing: "任务申请正在等待授权，尚未开始执行。", queued: "任务已排队，尚未开始执行。",
  running: "后台正在执行，尚未返回本轮结果。", awaiting_review: "结果正在等待复核。",
  awaiting_worker_clarification: "正在等待执行者补充结果。", changes_requested: "复核要求修改。",
  uncertain: "原执行回执不确定，需要独立核查，请勿重复提交。", failed: "任务未能继续。",
  expired: "任务申请已超时，未获授权。", rejected: "任务申请已被拒绝。",
  finished: "后台已结束本轮处理。", accepted: "结果已验收。", blocked: "后台报告仍有阻碍。"
};

export function isProgressQuestion(text: string) {
  return /^(?:(?:看下|查一下|查询|查看)?(?:当前|最新|现在|任务)?(?:进度|任务状态|审批状态)|进度如何|进度怎么样了?|现在怎么样了|怎么样了|好了吗|完成了吗|处理好了吗|到哪一步了|有进展吗|\/status)[？?。！!]*$/u
    .test(text.trim().replace(/^@\S+\s+/u, "").replace(/\s+@\S+$/u, "").trim());
}

// Only summarize a delivered, user-visible result of the newest worker. A prior
// result survives follow-ups, and may be stale even if the new run is blocked.
export function deliveredReport(db: Db, taskId: string) {
  const row = db.prepare(`SELECT o.body,o.attempted_at AS reportedAt, o.reply_source_id, t.message_id,t.thread_id FROM lark_orchestration_tasks t
    JOIN lark_orchestration_outbox o ON o.id=t.current_result AND o.task_id=t.id
    WHERE t.id=? AND t.status IN ('finished','blocked') AND o.state='sent' AND o.receipt IS NOT NULL
      AND t.current_result=(SELECT j.id FROM lark_orchestration_jobs j WHERE j.task_id=t.id
        AND j.kind='worker' AND j.state NOT IN ('accepted','steering') ORDER BY j.rowid DESC LIMIT 1)`)
    .get(taskId) as { body: string; reportedAt: string; reply_source_id: number | null; message_id: number; thread_id: string | null } | undefined;
  if (!row) return;
  // A top-level task may have been continued in a topic. Do not echo the
  // topic's report back into the parent chat.
  if (row.reply_source_id && row.reply_source_id !== row.message_id &&
    !db.prepare("SELECT 1 FROM lark_messages WHERE id=? AND thread_id IS ?").get(row.reply_source_id, row.thread_id)) return;
  const body = row.body.replace(/^任务 [\da-f-]{36}\n/i, "").replace(/<[^>]*>/g, "").replace(/@/g, "＠").trim();
  const summary = unicodeSafePrefix(body, 320);
  return { reportedAt: row.reportedAt, summary: summary + (summary.length < body.length ? "…" : "") };
}

function describe(db: Db, task: Progress) {
  const status = labels[task.status] ?? "暂无可确认的进度。";
  const report = deliveredReport(db, task.id);
  const pending = task.awaiting && task.status !== "authorizing" ? "补充操作仍在等待授权，尚未执行。" : "";
  return [status, pending, report?.summary && "最近一次已发送的结果摘录：\n" + report.summary].filter(Boolean).join("\n");
}

const owner = "t.chat_id=? AND t.sender_id=? AND t.policy=? AND t.thread_id IS ?";

// A status lookup has no execution authority. Never guess between concurrent tasks
// or silently substitute a different task for an unrelated quoted message.
export function progressForQuestion(db: Db, origin: TaskOrigin, quote: string | null) {
  const params = [origin.chatId, origin.senderId, origin.policy, origin.threadId ?? null];
  const where = quote ? `(EXISTS (SELECT 1 FROM lark_orchestration_commands c
    JOIN lark_messages m ON m.id=c.source_id WHERE c.task_id=t.id AND m.message_id=?)
    OR EXISTS (SELECT 1 FROM lark_orchestration_outbox o WHERE o.task_id=t.id AND o.state='sent' AND o.receipt=?)
    OR EXISTS (SELECT 1 FROM lark_progress_cards p WHERE p.lark_message_id=t.message_id AND p.card_message_id=?))`
    : "(t.status IN ('authorizing','queued','running','awaiting_review','awaiting_worker_clarification') OR awaiting)";
  const rows = db.prepare(`SELECT t.id,t.status,t.current_result,
    EXISTS (SELECT 1 FROM lark_orchestration_commands a WHERE a.task_id=t.id AND a.status='authorizing') AS awaiting
    FROM lark_orchestration_tasks t WHERE ${owner} AND ${where} LIMIT 2`)
    .all(...params, ...(quote ? [quote, quote, quote] : [])) as Progress[];
  if (rows.length > 1) return "有多个任务，请引用要查询的那条任务消息。";
  if (rows.length) return describe(db, rows[0]);
  if (quote) return;
  // If the worker just finished, only use the immediately preceding request
  // by the same user in this conversation. An unrelated turn breaks the link.
  const latest = db.prepare(`SELECT t.id,t.status,t.current_result,0 AS awaiting
    FROM lark_orchestration_commands c JOIN lark_orchestration_tasks t ON t.id=c.task_id
    WHERE c.source_id=(SELECT id FROM lark_messages WHERE chat_id=? AND sender_id=? AND thread_id IS ?
      AND direction='inbound' AND reply_trigger IN ('mention','p2p','topic') AND id<? ORDER BY id DESC LIMIT 1)
      AND ${owner} LIMIT 2`).all(origin.chatId, origin.senderId, origin.threadId ?? null, origin.messageId, ...params) as Progress[];
  return latest.length === 1 ? describe(db, latest[0]) : undefined;
}

// Re-read at finalization, including after a manual approval or a model turn
// waited across a worker completion. The outcome of the new action is separate.
export function updatedProgress(db: Db, origin: TaskOrigin) {
  const rows = db.prepare(`SELECT t.id,t.status,t.current_result,c.status AS decision,c.response_json
    FROM lark_orchestration_commands c JOIN lark_orchestration_tasks t ON t.id=c.task_id
    WHERE c.source_id=? AND ${owner} LIMIT 2`).all(origin.messageId, origin.chatId, origin.senderId,
      origin.policy, origin.threadId ?? null) as (Progress & { decision: string; response_json: string | null })[];
  const task = rows[0];
  if (rows.length !== 1 || !task.current_result || !task.response_json) return;
  const response = JSON.parse(task.response_json);
  if (!Object.hasOwn(response, "priorResultId") || task.current_result === response.priorResultId) return;
  const outcome = task.decision === "expired" ? "审批超时" : task.decision === "rejected" ? "审批被拒绝" : "未获执行确认";
  return "本次补充操作" + outcome + "，未追加执行。原任务已有更新。\n" + describe(db, task);
}
