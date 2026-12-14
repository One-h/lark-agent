import { execFile, type ExecFileException } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { LarkReplyPresentation } from "./richReply.js";

// Keep the same receipt/error classification for all outbound transports.
// Never stringify execFile's error: it can include the entire message body.
function runCli(args: string[], options: { cwd?: string; maxBuffer?: number } = {}) {
  return new Promise<{ stdout: string; stderr: string; status: string | number | null; error: ExecFileException | null; pid?: number }>(resolve => {
    const child = execFile("lark-cli", args, { encoding: "utf8", timeout: 30_000, ...options },
      (error, stdout, stderr) => resolve({ stdout, stderr, status: error ? error.code ?? null : 0, error, pid: child.pid }));
  });
}

export function larkReplyIdempotencyKey(kind: string, seed: string): string {
  const hash = crypto.createHash("sha1").update(seed).digest("hex").slice(0, 16);
  return `afc-${kind}-${hash}`;
}

export function larkAtTag(openId: string, displayName = ""): string {
  return `<at user_id="${openId}">${displayName}</at>`;
}

export type LarkSentMessage = {
  ok: true;
  messageId: string | null;
  chatId: string | null;
  messageAt: string | null;
  messageType: string | null;
};

export type LarkSendResult = LarkSentMessage | { ok: false; error: string; notSent?: true };

export function jsonFromCliOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed) as unknown; } catch { /* Some CLI versions print notices before JSON. */ }
  for (const line of trimmed.split(/\r?\n/).reverse()) {
    try { return JSON.parse(line) as unknown; } catch { /* Continue to an earlier line. */ }
  }
  return null;
}

function nestedRecord(value: unknown, key: string): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  const candidate = (value as Record<string, unknown>)[key];
  return candidate && typeof candidate === "object" ? candidate as Record<string, unknown> : null;
}

function firstString(records: Array<Record<string, unknown> | null>, keys: string[]): string | null {
  for (const record of records) {
    if (!record) continue;
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return null;
}

function isoFromLarkTime(value: string | null): string | null {
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    const date = new Date(numeric > 10_000_000_000 ? numeric : numeric * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function parseLarkSentMessage(stdout: string): LarkSentMessage {
  const root = jsonFromCliOutput(stdout);
  const rootRecord = root && typeof root === "object" ? root as Record<string, unknown> : null;
  const data = nestedRecord(rootRecord, "data");
  const records = [nestedRecord(data, "message") ?? nestedRecord(rootRecord, "message"), nestedRecord(data, "item") ?? nestedRecord(rootRecord, "item"), data, rootRecord];
  return {
    ok: true,
    messageId: firstString(records, ["message_id", "messageId"]),
    chatId: firstString(records, ["chat_id", "chatId"]),
    messageAt: isoFromLarkTime(firstString(records, ["create_time", "createTime", "created_at", "createdAt"])),
    messageType: firstString(records, ["msg_type", "message_type", "messageType"])
  };
}

function streamFileUploadArgs(relativePath: string): string[] {
  return ["im", "files", "create", "--as", "bot",
    "--data", JSON.stringify({ file_name: path.basename(relativePath), file_type: "stream" }),
    "--file", "file=" + relativePath, "--format", "json"];
}

function uploadedFileKey(stdout: string): string | null {
  const envelope = jsonFromCliOutput(stdout) as { ok?: boolean; identity?: string; code?: number; data?: { file_key?: unknown } } | null;
  const key = envelope?.data?.file_key;
  if (envelope?.ok === false || envelope?.identity && envelope.identity !== "bot" || envelope?.code && envelope.code !== 0
    || typeof key !== "string" || !/^file_[A-Za-z0-9_-]{1,150}$/.test(key)) return null;
  return key;
}

export async function uploadLarkReplyFile(name: string, bytes: Buffer, signal: AbortSignal): Promise<string> {
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_.+()-]{0,95}\.(?:md|txt|csv|tsv|json|pdf|xlsx|xls|ods|docx|pptx|png|jpg|jpeg|webp|gif|svg|html|htm|zip)$/iu.test(name)
    || name.includes("..") || Buffer.byteLength(name, "utf8") > 240
    || !bytes.length || bytes.length > 25 * 1024 * 1024) throw new Error("Invalid task reply file");
  const dir = await mkdtemp(path.join(os.tmpdir(), "lark-reply-file-"));
  try {
    await writeFile(path.join(dir, name), bytes, { mode: 0o600, flag: "wx" });
    const { stdout } = await promisify(execFile)("lark-cli", streamFileUploadArgs(name),
      { cwd: dir, signal, timeout: 30_000, maxBuffer: 256 * 1024 });
    const key = uploadedFileKey(stdout);
    if (!key) throw new Error("No confirmed file upload receipt");
    return key;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function sendLarkFileReply(messageId: string, fileKey: string, idempotencyKey: string, inThread = false): Promise<LarkSendResult> {
  if (!/^file_[A-Za-z0-9_-]{1,150}$/.test(fileKey)) return { ok: false, error: "Invalid uploaded file key" };
  const result = await runCli(["im", "+messages-reply", "--as", "bot", "--message-id", messageId,
    "--msg-type", "file", "--content", JSON.stringify({ file_key: fileKey }), "--idempotency-key", idempotencyKey,
    ...(inThread ? ["--reply-in-thread"] : []), "--format", "json"]);
  return result.status === 0 ? parseLarkSentMessage(result.stdout) : { ok: false, error: "File reply did not return a receipt" };
}

export async function sendLarkTextReply(
  messageId: string,
  text: string,
  idempotencyKey: string,
  presentation?: LarkReplyPresentation,
  inThread = false
): Promise<LarkSendResult> {
  const result = await runCli(["im", "+messages-reply", "--as", "bot", "--message-id", messageId,
      ...(presentation ? ["--msg-type", presentation.msgType, "--content", JSON.stringify(presentation.content)] : ["--text", text]),
      "--idempotency-key", idempotencyKey, ...(inThread ? ["--reply-in-thread"] : []), "--format", "json"]);
  if (result.status === 0) {
    return parseLarkSentMessage(result.stdout);
  }
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return { ok: false, error: (result.stderr || result.stdout || `lark-cli exited with code ${result.status}`).trim(),
    ...(!result.pid && (code === "ENOENT" || code === "EACCES") ? { notSent: true as const } : {}) };
}

export async function sendLarkTextMessage(recipientId: string, text: string, idempotencyKey: string): Promise<LarkSendResult> {
  const result = await runCli(["im", "+messages-send", "--as", "bot", "--user-id", recipientId, "--text", text, "--idempotency-key", idempotencyKey, "--format", "json"]);
  if (result.status === 0) return parseLarkSentMessage(result.stdout);
  return { ok: false, error: (result.stderr || result.stdout || `lark-cli exited with code ${result.status}`).trim() };
}

const imageExtensions = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
// The CLI infers an mp4 upload for these extensions even when the message type is file.
const videoAttachmentExtensions = new Set([".mp4", ".mov", ".avi", ".mkv", ".webm"]);

export function larkReplyMediaFlag(relativePath: string): "--image" | "--file" {
  return imageExtensions.has(path.extname(relativePath).toLowerCase()) ? "--image" : "--file";
}

export function buildLarkMediaReplyArgs(messageId: string, relativePath: string, idempotencyKey: string): string[] {
  return [
    "im",
    "+messages-reply",
    "--as",
    "bot",
    "--message-id",
    messageId,
    larkReplyMediaFlag(relativePath),
    relativePath,
    "--idempotency-key",
    idempotencyKey
  ];
}

export async function sendLarkMediaReply(
  messageId: string,
  taskDir: string,
  relativePath: string,
  idempotencyKey: string
): Promise<{ ok: true; messageId?: string | null } | { ok: false; error: string }> {
  if (videoAttachmentExtensions.has(path.extname(relativePath).toLowerCase())) {
    if (path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes("..")) {
      return { ok: false, error: "Invalid video attachment path" };
    }
    const upload = await runCli(streamFileUploadArgs(relativePath), {
      cwd: taskDir, maxBuffer: 256 * 1024
    });
    if (upload.status !== 0) {
      return { ok: false, error: (upload.stderr || upload.stdout || "Video attachment upload failed").trim() };
    }
    const key = uploadedFileKey(upload.stdout);
    if (!key) return { ok: false, error: "No confirmed video attachment upload receipt" };

    const sent = await sendLarkFileReply(messageId, key, idempotencyKey);
    if (!sent.ok) return sent;
    return sent.messageId ? { ok: true, messageId: sent.messageId } : { ok: false, error: "No confirmed video attachment reply receipt" };
  }

  const result = await runCli(buildLarkMediaReplyArgs(messageId, relativePath, idempotencyKey), {
    cwd: taskDir
  });
  if (result.status === 0) {
    const messageId = parseLarkSentMessage(result.stdout).messageId;
    return messageId ? { ok: true, messageId } : { ok: true };
  }
  return { ok: false, error: (result.stderr || result.stdout || `lark-cli exited with code ${result.status}`).trim() };
}

export async function uploadLarkReplyImage(taskDir: string, relativePath: string): Promise<{ ok: true; imageKey: string } | { ok: false; error: string }> {
  const result = await runCli(["im", "images", "create", "--as", "bot", "--data", JSON.stringify({ image_type: "message" }), "--file", relativePath],
    { cwd: taskDir }
  );
  if (result.status !== 0) {
    return { ok: false, error: (result.stderr || result.stdout || `lark-cli exited with code ${result.status}`).trim() };
  }
  try {
    const parsed = JSON.parse(result.stdout) as { data?: { image_key?: unknown }; image_key?: unknown };
    const imageKey = typeof parsed.data?.image_key === "string" ? parsed.data.image_key : parsed.image_key;
    return typeof imageKey === "string" && imageKey ? { ok: true, imageKey } : { ok: false, error: "Lark image upload returned no image_key" };
  } catch {
    return { ok: false, error: "Lark image upload returned invalid JSON" };
  }
}

export function buildLarkImagePostReplyArgs(messageId: string, imageKeys: string[], idempotencyKey: string): string[] {
  const content = {
    zh_cn: {
      content: imageKeys.map((imageKey) => [{ tag: "img", image_key: imageKey }])
    }
  };
  return [
    "im",
    "+messages-reply",
    "--as",
    "bot",
    "--message-id",
    messageId,
    "--msg-type",
    "post",
    "--content",
    JSON.stringify(content),
    "--idempotency-key",
    idempotencyKey
  ];
}

export async function sendLarkImagePostReply(
  messageId: string,
  taskDir: string,
  imagePaths: string[],
  idempotencyKey: string
): Promise<{ ok: true; imageCount: number; messageId?: string | null } | { ok: false; error: string }> {
  const imageKeys: string[] = [];
  for (const imagePath of imagePaths) {
    const uploaded = await uploadLarkReplyImage(taskDir, imagePath);
    if (!uploaded.ok) {
      return uploaded;
    }
    imageKeys.push(uploaded.imageKey);
  }
  const result = await runCli(buildLarkImagePostReplyArgs(messageId, imageKeys, idempotencyKey), {
    cwd: taskDir
  });
  if (result.status === 0) {
    const messageId = parseLarkSentMessage(result.stdout).messageId;
    return { ok: true, imageCount: imageKeys.length, ...(messageId ? { messageId } : {}) };
  }
  return { ok: false, error: (result.stderr || result.stdout || `lark-cli exited with code ${result.status}`).trim() };
}

export type LarkExecutionApprovalDetails = {
  requester: string;
  originalMessage: string;
  operation: string;
  operationCount?: number;
  operationIntents?: readonly (string | null)[];
  operationSummary?: string;
  operationPreview?: string;
  cwd: string | null;
  reason: string | null;
  taskContext?: string;
  taskPlan?: string;
  taskIntent?: string;
  allowPlanApproval?: boolean;
  wholeTask?: boolean;
  supplementalRead?: boolean;
};
export type LarkExecutionApprovalCardInput = LarkExecutionApprovalDetails & (
  { approvalToken: string; approvalId?: never } | { approvalId: number; approvalToken?: never }
);

export type LarkExecutionApprovalResultCardInput = LarkExecutionApprovalDetails & {
  status: "approved" | "rejected" | "expired" | "failed";
  approvalScope: "once" | "turn";
  planApproved?: boolean;
  decidedAt: string;
};

function compactCardText(value: string | null, maxLength: number): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) {
    return "-";
  }
  const end = maxLength - 1;
  return text.length > maxLength ? `${text.slice(0, end).replace(/[\uD800-\uDBFF]$/, "")}…` : text;
}

function approvalCardDetails(input: LarkExecutionApprovalDetails): string[] {
  const count = input.operationCount ?? 1;
  const task = input.taskPlan?.slice(0, 1600) || (input.taskIntent && "整轮任务意图：" + compactCardText(input.taskIntent, 240));
  const intents = input.operationIntents ?? (input.taskIntent ? [] : [input.reason]);
  const missing = "未提供意图，请核对本地审批记录。";
  const label = task ? "当前操作" : "执行意图";
  const summaryAsStep = input.taskIntent && !intents[0]?.trim() && count === 1;
  return [
    task,
    count > 1 ? label + "（" + count + " 项）"
      : summaryAsStep ? "当前操作：" + compactCardText(input.operationSummary || "受限操作，详见本地审批记录", 220)
      : label + "：" + compactCardText(intents[0]?.trim() || missing, 240),
    ...(count > 1 ? intents.slice(0, 3).map((intent, index) => `${index + 1}. ${compactCardText(intent?.trim() || missing, 100)}`) : []),
    count > 3 ? `其余 ${count - 3} 项请在本地审批记录核对。` : null,
    !summaryAsStep && input.operationSummary ? "操作范围：" + compactCardText(input.operationSummary, 220) : null,
    input.operationPreview ?? null,
    `请求人：${compactCardText(input.requester, 80)}`,
    `原始消息：${compactCardText(input.originalMessage, 180)}`,
    input.taskContext ? `任务背景（历史）：${compactCardText(input.taskContext, 140)}` : null,
    "完整操作及参数见本地审批记录。"
  ].filter((value): value is string => value !== null);
}

export function buildLarkExecutionApprovalCard(input: LarkExecutionApprovalCardInput): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: {
      template: "orange",
      title: { tag: "plain_text", content: "Lark Agent 执行授权" }
    },
    elements: [
      { tag: "div", text: { tag: "plain_text", content: approvalCardDetails(input).join("\n") } },
      {
        tag: "action",
        actions: [
          ...(input.wholeTask ? [] : [{
            tag: "button",
            type: "primary",
            text: { tag: "plain_text", content: "允许本次" },
            value: { action: "approve", ...(input.approvalId !== undefined ? { approval_id: String(input.approvalId) } : { approval_token: input.approvalToken }) }
          }]),
          ...(input.allowPlanApproval === false ? [] : [{
            tag: "button",
            type: "default",
            text: { tag: "plain_text", content: input.supplementalRead ? "允许本轮新增只读范围" : input.wholeTask ? "允许整轮任务" : input.taskPlan ? "允许列出的计划" : "允许当前任务" },
            value: { action: "approve-turn", ...(input.approvalId !== undefined ? { approval_id: String(input.approvalId) } : { approval_token: input.approvalToken }) }
          }]),
          {
            tag: "button",
            type: "default",
            text: { tag: "plain_text", content: "拒绝" },
            value: { action: "reject", ...(input.approvalId !== undefined ? { approval_id: String(input.approvalId) } : { approval_token: input.approvalToken }) }
          }
        ]
      },
      {
        tag: "note",
        elements: [{
          tag: "plain_text",
          content: input.supplementalRead ? "只补充所列只读目标。拒绝或超时不影响本轮已有授权。" : input.wholeTask
            ? "批准的是本轮任务，不代表已经执行。范围变化或会话结束后，原授权不能继续使用。"
            : input.allowPlanApproval === false
            ? "没有可授权的匹配计划；仅能批准当前操作。审批 10 分钟后失效。"
            : input.taskPlan
            ? "“允许列出的计划”只授权上述计划中匹配的操作；参数或范围变化需重新审批。审批 10 分钟后失效。"
            : input.operationCount && input.operationCount > 1
            ? `“允许本次”会放行当前批次的 ${input.operationCount} 项操作；“允许当前任务”还会自动放行当前 Codex turn 内的后续受限操作。审批 10 分钟后失效。`
            : "“允许本次”只放行当前操作；“允许当前任务”会自动放行当前 Codex turn 内的后续受限操作。审批 10 分钟后失效。"
        }]
      }
    ]
  };
}

export function buildLarkExecutionApprovalResultCard(input: LarkExecutionApprovalResultCardInput): Record<string, unknown> {
  const status = input.status === "approved"
    ? input.supplementalRead
      ? { label: "已允许新增只读范围", template: "green", note: "仅限本轮所列只读目标，授权不代表执行成功。" }
      : input.wholeTask
      ? { label: "已允许整轮任务", template: "green", note: "仅允许本轮任务范围内的操作；其他范围不在本次授权内。授权不代表执行成功。" }
      : input.planApproved
      ? { label: "已允许列出的计划", template: "green", note: "只允许已核对的计划操作，范围变化需重新审批。授权不代表执行成功。" }
      : input.approvalScope === "turn"
      ? { label: "已允许当前任务", template: "green", note: "当前 Codex turn 内的后续受限操作将自动放行；新 turn 会重新审批。授权不代表执行成功。" }
      : { label: "已允许本次", template: "green", note: "仅授权当前操作，不代表执行成功；后续受限操作仍需审批。" }
    : input.status === "rejected"
      ? { label: "已拒绝", template: "red", note: "该操作未执行。" }
      : input.status === "expired"
        ? { label: "已过期", template: "grey", note: "该操作未执行，请重新发送指令。" }
        : { label: "处理失败", template: "red", note: "审批请求处理失败，请重新发送指令。" };
  const details = [
    ...approvalCardDetails(input),
    `处理时间：${new Date(input.decidedAt).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" })}`
  ];
  return {
    config: { wide_screen_mode: true },
    header: {
      template: status.template,
      title: { tag: "plain_text", content: `Lark Agent 执行授权 · ${status.label}` }
    },
    elements: [
      { tag: "div", text: { tag: "plain_text", content: details.join("\n") } },
      { tag: "note", elements: [{ tag: "plain_text", content: status.note }] }
    ]
  };
}

export type LarkExecutionReceiptEntry = {
  capability: string;
  title: string;
  status: "queried" | "executed" | "verified" | "failed" | "unknown";
  summary: string;
  evidence: string[];
};

export function buildLarkExecutionReceiptCard(input: { status: LarkExecutionReceiptEntry["status"]; entries: LarkExecutionReceiptEntry[] }): Record<string, unknown> {
  const status = input.status === "verified"
    ? { label: "已验证", template: "green" }
    : input.status === "executed"
      ? { label: "已执行", template: "blue" }
      : input.status === "queried"
        ? { label: "仅查询", template: "grey" }
        : input.status === "unknown" ? { label: "结果未确认", template: "orange" } : { label: "执行失败", template: "red" };
  const content = input.entries.slice(0, 8).map((entry, index) => {
    const label = entry.status === "verified" ? "已验证" : entry.status === "executed" ? "已执行" : entry.status === "queried" ? "仅查询" : entry.status === "unknown" ? "未确认" : "失败";
    const evidence = entry.evidence.slice(0, 3).map((item) => `  - ${compactCardText(item, 240)}`).join("\n");
    return `${index + 1}. **${compactCardText(entry.title, 120)}** · ${label}\n   ${compactCardText(entry.summary, 400)}${evidence ? `\n${evidence}` : ""}`;
  }).join("\n\n");
  return {
    config: { wide_screen_mode: true },
    header: { template: status.template, title: { tag: "plain_text", content: `Lark Agent 执行回执 · ${status.label}` } },
    elements: [
      { tag: "div", text: { tag: "lark_md", content } },
      { tag: "note", elements: [{ tag: "plain_text", content: "回执来自真实工具调用和宿主返回结果，不代表模型文字本身已验证。" }] }
    ]
  };
}

export async function sendLarkExecutionReceiptCard(messageId: string, input: { status: LarkExecutionReceiptEntry["status"]; entries: LarkExecutionReceiptEntry[] }, idempotencyKey: string): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  const result = await runCli(["im", "+messages-reply", "--as", "bot", "--message-id", messageId, "--msg-type", "interactive", "--content", JSON.stringify(buildLarkExecutionReceiptCard(input)), "--idempotency-key", idempotencyKey]);
  if (result.status !== 0) return { ok: false, error: (result.stderr || result.stdout || `lark-cli exited with code ${result.status}`).trim() };
  try { const parsed = JSON.parse(result.stdout) as { data?: { message_id?: unknown } }; return { ok: true, messageId: typeof parsed.data?.message_id === "string" ? parsed.data.message_id : null }; } catch { return { ok: true, messageId: null }; }
}

export async function sendLarkExecutionApprovalCard(
  approverOpenId: string,
  input: LarkExecutionApprovalCardInput,
  idempotencyKey: string
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  const result = await runCli([
      "im",
      "+messages-send",
      "--as",
      "bot",
      "--user-id",
      approverOpenId,
      "--msg-type",
      "interactive",
      "--content",
      JSON.stringify(buildLarkExecutionApprovalCard(input)),
      "--idempotency-key",
      idempotencyKey
    ]);
  if (result.status === 0) {
    try {
      const parsed = JSON.parse(result.stdout) as { data?: { message_id?: unknown } };
      return { ok: true, messageId: typeof parsed.data?.message_id === "string" ? parsed.data.message_id : null };
    } catch {
      return { ok: true, messageId: null };
    }
  }
  return { ok: false, error: (result.stderr || result.stdout || `lark-cli exited with code ${result.status}`).trim() };
}

export async function updateLarkExecutionApprovalCard(
  messageId: string,
  input: LarkExecutionApprovalResultCardInput
): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await runCli([
      "api",
      "PATCH",
      `/open-apis/im/v1/messages/${messageId}`,
      "--as",
      "bot",
      "--data",
      JSON.stringify({ content: JSON.stringify(buildLarkExecutionApprovalResultCard(input)) })
    ]);
  if (result.status === 0) {
    return { ok: true };
  }
  return { ok: false, error: (result.stderr || result.stdout || `lark-cli exited with code ${result.status}`).trim() };
}

export async function updatePendingLarkExecutionApprovalCard(
  messageId: string,
  input: LarkExecutionApprovalCardInput
): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await runCli([
      "api",
      "PATCH",
      `/open-apis/im/v1/messages/${messageId}`,
      "--as",
      "bot",
      "--data",
      JSON.stringify({ content: JSON.stringify(buildLarkExecutionApprovalCard(input)) })
    ]);
  if (result.status === 0) {
    return { ok: true };
  }
  return { ok: false, error: (result.stderr || result.stdout || `lark-cli exited with code ${result.status}`).trim() };
}

export function buildLarkReactionArgs(messageId: string, emojiType: string): string[] {
  return [
    "im",
    "reactions",
    "create",
    "--as",
    "bot",
    "--params",
    JSON.stringify({ message_id: messageId }),
    "--data",
    JSON.stringify({ reaction_type: { emoji_type: emojiType } })
  ];
}

export async function sendLarkReaction(messageId: string, emojiType: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await runCli(buildLarkReactionArgs(messageId, emojiType));
  if (result.status === 0) {
    return { ok: true };
  }
  return { ok: false, error: (result.stderr || result.stdout || `lark-cli exited with code ${result.status}`).trim() };
}
