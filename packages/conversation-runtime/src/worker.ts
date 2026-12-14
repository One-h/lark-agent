import { promisify } from "node:util";
import { execFile, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { defaultLarkAcknowledgeReactionEmoji, isLarkReactionEmojiType, larkReactionEmojiTypes, resolveLarkBotOpenId } from "@lark-agent/adapter-lark-cli";
import { config, db, getAppSettings, larkReactionSender, nowIso, type LarkMessageRow } from "./context.js";
import { trackOwnerContext, ensureOwnerMentionAssist, observeOwnerAssistContext, ownerMentionAssistSettings, ownerAssistSourceAllowed } from "./ownerMentionAssist.js";
import { appendOwnerAssistContext, claimLarkCodexReply, scheduleLarkCodexReply, stageTaskProgressReply, stageGroupModelCommandReply } from "./responder.js";
import { parseGroupModelCommand, applyGroupModelCommand } from "./groupModelCommand.js";
import { applyLarkRoute } from "./runtimeHooks.js";
import { backfillLarkContactsFromMessageMentions, upsertLarkContactsFromMentions } from "./contacts.js";
import { conversationSpontaneousSettings } from "./spontaneous.js";
import { imageKeysFromContent } from "./mediaImages.js";
import { isNativeTopicConversation } from "./topicNativeMode.js";

const messageConsumeCommand = "tail -f /dev/null | lark-cli event consume im.message.receive_v1 --as bot";
const approvalConsumeCommand = "tail -f /dev/null | lark-cli event consume card.action.trigger --as bot";

type LarkEvent = Record<string, unknown>;

type ListenerKind = "message" | "approval";

type ListenerState = {
  command: string;
  label: string;
  consumer: ChildProcessWithoutNullStreams | null;
  stdoutBuffer: string;
  restartTimer: NodeJS.Timeout | undefined;
  handleLine: (line: string) => void;
};

const listeners = {} as Record<ListenerKind, ListenerState>;
let intentionallyStopped = false;
let externalMessageHandler: ((event: LarkEvent, fromListener: boolean) => boolean) | null = null;
let externalMessageFallback: ((event: LarkEvent) => boolean) | undefined;
export function setExternalMessageHandler(handler: ((event: LarkEvent, fromListener: boolean) => boolean) | null,
  fallback?: (event: LarkEvent) => boolean) { externalMessageHandler = handler; externalMessageFallback = fallback; }

let additionalApprovalHandler: ((event: LarkEvent) => boolean) | null = null;
const execute = promisify(execFile);

function cleanupStaleConsumers(): void {
  const result = spawnSync("ps", ["-axo", "pid,ppid,pgid,command"], { encoding: "utf8" });
  if (result.status !== 0) {
    return;
  }
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) {
      continue;
    }
    const [, pidText, ppidText, pgidText, command] = match;
    if (Number(ppidText) !== 1 || ![messageConsumeCommand, approvalConsumeCommand].some((candidate) => ["-c", "-lc"].some(flag => command.includes(`sh ${flag} ${candidate}`)))) {
      continue;
    }
    const pgid = Number(pgidText);
    if (!Number.isFinite(pgid) || pgid <= 0 || pgid === process.pid) {
      continue;
    }
    try {
      process.kill(-pgid, "SIGTERM");
      console.warn(`Cleaned stale Lark message listener process group ${pgid} (pid ${pidText})`);
    } catch (error) {
      console.warn(`Failed to clean stale Lark listener ${pidText}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function eventMessageAt(event: LarkEvent, fallback: string): string {
  const value = stringValue(event.create_time) ?? stringValue(event.message_at);
  if (!value) return fallback;
  const numeric = /^\d+$/.test(value) ? Number(value) : NaN;
  const parsed = Number.isFinite(numeric) ? new Date(numeric > 10_000_000_000 ? numeric : numeric * 1000) : new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed.toISOString();
}

function eventMentions(event: LarkEvent): unknown[] {
  const mentions = event.mentions;
  if (Array.isArray(mentions)) {
    return mentions;
  }
  const rawEvent = event.event;
  if (rawEvent && typeof rawEvent === "object") {
    const message = (rawEvent as { message?: { mentions?: unknown } }).message;
    return Array.isArray(message?.mentions) ? message.mentions : [];
  }
  return [];
}

function mentionIdentifier(value: unknown): string | null {
  if (typeof value === "string") return stringValue(value);
  if (!value || typeof value !== "object") return null;
  const nested = value as { open_id?: unknown; openId?: unknown; user_id?: unknown; userId?: unknown };
  return stringValue(nested.open_id) ?? stringValue(nested.openId) ?? stringValue(nested.user_id) ?? stringValue(nested.userId);
}

export { larkBotOpenIdFromAuthStatus } from "@lark-agent/adapter-lark-cli";

export function isAtMeMessage(event: LarkEvent, currentBotOpenId: string | null): boolean;
export function isAtMeMessage(event: LarkEvent): Promise<boolean>;
export function isAtMeMessage(event: LarkEvent, currentBotOpenId?: string | null): boolean | Promise<boolean> {
  if (currentBotOpenId === undefined) return event.chat_type === "p2p" ? Promise.resolve(true)
    : resolveLarkBotOpenId(db).then(id => isAtMeMessage(event, id));
  if (event.chat_type === "p2p") {
    return true;
  }
  const mentions = eventMentions(event);
  if (!currentBotOpenId) {
    return false;
  }
  return mentions.some((mention) => {
    if (!mention || typeof mention !== "object") {
      return false;
    }
    const value = mention as { id?: unknown; open_id?: unknown; openId?: unknown };
    return mentionIdentifier(value.id) === currentBotOpenId
      || mentionIdentifier(value.open_id) === currentBotOpenId
      || mentionIdentifier(value.openId) === currentBotOpenId;
  });
}

export function shouldStartSpontaneousLarkReply(
  event: LarkEvent,
  explicitlyMentioned: boolean,
  hasRecentReply: boolean,
  randomValue = Math.random(),
  enabled = getAppSettings().larkGroupSpontaneousRepliesEnabled,
  rate = getAppSettings().larkGroupSpontaneousReplyRate,
  allowedChatIds = getAppSettings().larkGroupSpontaneousChatIds
): boolean {
  if (typeof event.chat_id !== "string") return false;
  const policy = db?.open ? conversationSpontaneousSettings(event.chat_id) : null;
  const effectiveEnabled = policy?.mode === "on" ? true : policy?.mode === "off" ? false : enabled && allowedChatIds.includes(event.chat_id);
  const normalizedRate = Math.max(0, Math.min(1, policy?.mode === "on" ? policy.effectiveReplyRate : rate));
  return effectiveEnabled
    && !explicitlyMentioned
    && !hasRecentReply
    && event.chat_type === "group"
    && event.sender_type === "user"
    && event.message_type === "text"
    && Boolean(stringValue(event.content))
    && randomValue < normalizedRate;
}

export async function isOwnerMentionAssistMessage(event: LarkEvent): Promise<boolean> {
  const botId = event.sender_type === "bot" ? await resolveLarkBotOpenId(db) : null;
  return ownerMentionedBy(event, botId);
}

function ownerMentionedBy(event: LarkEvent, botId: string | null): boolean {
  if (event.chat_type !== "group" || typeof event.chat_id !== "string" || !ownerAssistSourceAllowed(event.sender_type, event.sender_id, event.chat_id)) return false;
  if (event.sender_type === "bot") {
    // A bot explicitly addressing this agent is not requesting owner assistance.
    if (!botId || event.sender_id === botId || isAtMeMessage(event, botId)) return false;
  }
  const policy = ownerMentionAssistSettings(event.chat_id);
  return policy.effectiveEnabled && event.sender_id !== policy.ownerId && isAtMeMessage(event, policy.ownerId);
}

export function hasRecentHandledLarkMessage(chatId: string | null, nowMs = Date.now()): boolean {
  if (!chatId) return false;
  const cooldownMs = conversationSpontaneousSettings(chatId).effectiveCooldownMs;
  if (cooldownMs <= 0) return false;
  const cutoff = new Date(nowMs - cooldownMs).toISOString();
  return Boolean(db.prepare(`
    SELECT 1
    FROM lark_messages
    WHERE chat_id = ?
      AND (mentioned = 1 OR reply_trigger = 'spontaneous')
      AND received_at >= ?
      AND codex_status IN ('queued', 'running', 'answered', 'no_reply')
    LIMIT 1
  `).get(chatId, cutoff));
}

function validReactionEmoji(selected: string): string {
  return isLarkReactionEmojiType(selected) ? selected : defaultLarkAcknowledgeReactionEmoji;
}

export function groupMessageReactionEmoji(event: LarkEvent, active = config.runtimeMode === "active"): string | null {
  const settings = getAppSettings();
  if (!active || !settings.larkGroupMessageReactionEnabled || event.chat_type !== "group" || typeof event.chat_id !== "string" || !settings.larkGroupMessageReactionChatIds.includes(event.chat_id)) return null;
  return validReactionEmoji(settings.larkGroupMessageReactionEmoji);
}

async function reactToMessage(messageId: string, emojiType: string): Promise<void> {
  try {
    const reaction = await larkReactionSender(messageId, emojiType);
    if (!reaction.ok) console.warn("lark_acknowledgement_failed");
  } catch { console.warn("lark_acknowledgement_failed"); }
}

type LarkMessageSnapshot = {
  message_id?: string;
  msg_type?: string;
  message_type?: string;
  content?: string;
  reply_to?: string;
};

type LarkReplyContext = {
  replyToMessageId: string | null;
  replyToMessageType: string | null;
  replyToContent: string | null;
  replyToRawJson: string | null;
};

function firstFetchedMessage(stdout: string): LarkMessageSnapshot | null {
  try {
    const parsed = JSON.parse(stdout) as { data?: { messages?: unknown } };
    const messages = parsed.data?.messages;
    return Array.isArray(messages) && messages[0] && typeof messages[0] === "object" ? messages[0] as LarkMessageSnapshot : null;
  } catch {
    return null;
  }
}

// Fetch independent reply snapshots concurrently, with bounded subprocesses
// even if the listener receives a burst of unrelated group messages.
const maxConcurrentReplyReads = 4;
const waitingReads: (() => void)[] = [];
let activeReads = 0;
const replyReads = new WeakMap<typeof db, Map<string, Promise<LarkMessageSnapshot | null>>>();
async function readSnapshot(database: typeof db, messageId: string, group: boolean): Promise<LarkMessageSnapshot | null> {
  if (activeReads >= maxConcurrentReplyReads) await new Promise<void>(resolve => waitingReads.push(resolve));
  else activeReads++;
  try {
    if (database !== db || !database.open || group && config.groupPrivacyEnforced) return null;
    const { stdout } = await execute("lark-cli", ["im", "+messages-mget", "--as", "bot", "--message-ids", messageId, "--format", "json"],
      { encoding: "utf8", timeout: 15_000 });
    const message = firstFetchedMessage(stdout);
    return message?.message_id && message.message_id !== messageId ? null : message;
  } catch {
    console.warn("lark_reply_lookup_failed");
    return null;
  } finally {
    const next = waitingReads.shift();
    if (next) next();
    else activeReads--;
  }
}

function fetchLarkMessage(database: typeof db, messageId: string, group: boolean) {
  let pending = replyReads.get(database);
  if (!pending) { pending = new Map(); replyReads.set(database, pending); }
  const same = pending.get(messageId);
  if (same) return same;
  const read = readSnapshot(database, messageId, group).finally(() => pending.delete(messageId));
  pending.set(messageId, read);
  return read;
}

async function lookupReply(database: typeof db, event: LarkEvent, messageId: string | null) {
  const direct = stringValue(event.reply_to);
  const group = event.chat_type === "group";
  if (!messageId || config.groupPrivacyEnforced && group) return;
  const id = direct ?? stringValue((await fetchLarkMessage(database, messageId, group))?.reply_to);
  if (!id) return;
  return { id, message: await fetchLarkMessage(database, id, group) };
}

type ReplySnapshot = Awaited<ReturnType<typeof lookupReply>>;
function resolveReplyContext(event: LarkEvent, reply?: ReplySnapshot): LarkReplyContext {
  if (!reply || config.groupPrivacyEnforced && event.chat_type === "group") {
    return { replyToMessageId: stringValue(event.reply_to), replyToMessageType: null, replyToContent: null, replyToRawJson: null };
  }
  const { id: replyToMessageId, message: repliedMessage } = reply;
  const local = db.prepare("SELECT message_type,content,raw_json FROM lark_messages WHERE message_id=?").get(replyToMessageId) as { message_type: string | null; content: string | null; raw_json: string } | undefined;
  const remoteContent = stringValue(repliedMessage?.content);
  const localContent = local?.content ?? null;
  const replyToContent = imageKeysFromContent(localContent).length > imageKeysFromContent(remoteContent).length
    ? localContent : remoteContent ?? localContent;
  return {
    replyToMessageId,
    replyToMessageType: stringValue(repliedMessage?.msg_type) ?? stringValue(repliedMessage?.message_type) ?? local?.message_type ?? null,
    replyToContent,
    replyToRawJson: repliedMessage ? JSON.stringify(repliedMessage) : local?.raw_json ?? null
  };
}

type ExistingEvent = Pick<LarkMessageRow, "id" | "reply_trigger" | "listener_verified" | "codex_dispatch_phase" | "codex_status">;

function existingEvent(messageId: string | null, eventId: string | null): ExistingEvent | undefined {
  if (!messageId && !eventId) return;
  return db.prepare(`SELECT id, reply_trigger, listener_verified, codex_dispatch_phase, codex_status
    FROM lark_messages WHERE message_id=? OR event_id=? ORDER BY listener_verified DESC LIMIT 1`)
    .get(messageId, eventId) as ExistingEvent | undefined;
}

function protectedEvent(existing: ExistingEvent | undefined, fromListener: boolean): boolean {
  // Local intake cannot replace a listener-authenticated message.
  return Boolean(existing && (existing.codex_dispatch_phase || ["topic", "topic_command", "model_command"].includes(existing.reply_trigger)
    || !fromListener && existing.listener_verified === 1));
}

function persistLarkEvent(event: LarkEvent, fromListener: boolean, botOpenId: string | null, snapshot: ReplySnapshot, receivedAt: string): void {
  const eventId = stringValue(event.event_id);
  const messageId = stringValue(event.message_id) ?? stringValue(event.id);
  const fromBot = event.sender_type === "bot";
  const directlyMentioned = fromBot
    ? event.chat_type === "group" && typeof event.sender_id === "string" && Boolean(event.sender_id.trim())
      && typeof botOpenId === "string" && event.sender_id !== botOpenId && isAtMeMessage(event, botOpenId)
    : isAtMeMessage(event, botOpenId);
  const chatId = stringValue(event.chat_id);
  const rootMessageId = stringValue(event.root_id);
  const threadId = stringValue(event.thread_id);
  const ownerMentioned = ownerMentionedBy(event, botOpenId);
  const topicMessage = { chat_id: chatId, chat_type: stringValue(event.chat_type), message_id: messageId,
    root_message_id: rootMessageId, thread_id: threadId, sender_type: stringValue(event.sender_type) };
  const mentions = eventMentions(event);
  const modelCommand = !config.groupPrivacyEnforced && directlyMentioned && !ownerMentioned && mentions.length === 1
    && event.sender_type === "user" && event.chat_type === "group" && event.message_type === "text"
    ? parseGroupModelCommand(event.content, mentions[0] as { key?: unknown; name?: unknown }) : null;
  if (modelCommand && (!fromListener || !chatId || !messageId)) return;
  const topicContinuation = !ownerMentioned && !directlyMentioned && isNativeTopicConversation(topicMessage);
  const spontaneous = !ownerMentioned && !topicContinuation && shouldStartSpontaneousLarkReply(event, directlyMentioned, hasRecentHandledLarkMessage(chatId));
  const replyContext = resolveReplyContext(event, snapshot);
  const routeEvent = { ...event, message_id: messageId, reply_to: replyContext.replyToMessageId,
    privacy_trigger: directlyMentioned || spontaneous || ownerMentioned || topicContinuation };
  const defaultShouldRespond = !modelCommand && config.runtimeMode === "active" && (directlyMentioned || spontaneous || ownerMentioned || topicContinuation);
  const replyTrigger = modelCommand ? "model_command" : ownerMentioned ? "owner_mention" : topicContinuation ? "topic" : spontaneous ? "spontaneous" : event.chat_type === "p2p" ? "p2p" : directlyMentioned ? "mention" : "none";
  upsertLarkContactsFromMentions(eventMentions(event));
  let replyStatus = defaultShouldRespond ? "pending" : "skipped";
  let replyError: string | null = null;

  if (defaultShouldRespond && !messageId) {
    replyStatus = "failed";
    replyError = "Missing message_id for Lark reply";
  }

  const messageAt = eventMessageAt(event, receivedAt);
  let deliverCommand: (() => Promise<void>) | undefined;
  const { insert, queuedId, shouldRespond } = db.transaction(() => {
    let routed = externalMessageHandler?.(routeEvent, fromListener) ?? false;
    if (routed) { replyStatus = "skipped"; replyError = null; }
    const insert = db.prepare(`
    INSERT OR IGNORE INTO lark_messages (
      event_id, message_id, chat_id, chat_type, sender_id, sender_type, direction, message_type, content, message_at,
      reply_to_message_id, root_message_id, thread_id, reply_to_message_type, reply_to_content, reply_to_raw_json,
      mentioned, reply_trigger, reply_status, reply_error, raw_json, received_at, created_at, listener_verified
    )
    VALUES (?, ?, ?, ?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    eventId,
    messageId,
    chatId,
    stringValue(event.chat_type),
    stringValue(event.sender_id),
    stringValue(event.sender_type) ?? "user",
    stringValue(event.message_type),
    stringValue(event.content),
    messageAt,
    replyContext.replyToMessageId,
    rootMessageId,
    threadId,
    replyContext.replyToMessageType,
    replyContext.replyToContent,
    replyContext.replyToRawJson,
    directlyMentioned ? 1 : 0,
    replyTrigger,
    replyStatus,
    replyError,
    JSON.stringify(event),
    receivedAt,
    receivedAt,
    fromListener && event.sender_type === "user" ? 1 : 0
    );
    if (!modelCommand && !routed && (insert.changes > 0 && !config.groupPrivacyEnforced && config.runtimeMode === "active"
      && applyLarkRoute(db, routeEvent, fromListener) || externalMessageFallback?.(routeEvent))) {
      routed = true;
      replyStatus = "skipped";
      if (insert.changes > 0) db.prepare("UPDATE lark_messages SET reply_status='skipped',reply_error=NULL WHERE id=?").run(insert.lastInsertRowid);
    }
    if (modelCommand && !routed && insert.changes && config.runtimeMode === "active" && getAppSettings().larkCodexRepliesEnabled) {
      const source = db.prepare("SELECT * FROM lark_messages WHERE id=?").get(insert.lastInsertRowid) as LarkMessageRow;
      const authorized = source.listener_verified === 1 && !!source.sender_id && source.sender_id === config.larkExecutionApproverId;
      deliverCommand = stageGroupModelCommandReply(source, authorized ? applyGroupModelCommand(chatId!, threadId, modelCommand)
        : "只有机器人配置的审批负责人可以切换本群模型。");
    }
    const shouldRespond = !routed && defaultShouldRespond;
    let queuedId: number | undefined;
    if (insert.changes > 0 && shouldRespond && messageId) {
      const persisted = db.prepare("SELECT * FROM lark_messages WHERE message_id=?").get(messageId) as LarkMessageRow;
      if (ownerMentioned) ensureOwnerMentionAssist(persisted);
      if (claimLarkCodexReply(persisted.id)) {
        deliverCommand = stageTaskProgressReply(persisted);
        if (!deliverCommand) queuedId = persisted.id;
      } else db.prepare("UPDATE lark_messages SET reply_status='skipped' WHERE id=? AND codex_status='skipped' AND reply_status='pending'").run(persisted.id);
    }
    return { insert, queuedId, shouldRespond };
  })();
  if (modelCommand || deliverCommand) {
    if (deliverCommand) trackIngress(deliverCommand().catch(() => console.warn("lark_command_delivery_failed")));
    return;
  }
  if (insert.changes === 0) {
    const keyColumn = messageId ? "message_id" : "event_id";
    const keyValue = messageId ?? eventId;
    if (!keyValue) {
      return;
    }
    const existing = db.prepare(`SELECT reply_status, reply_error,reply_trigger FROM lark_messages WHERE ${keyColumn} = ?`).get(keyValue) as { reply_status: string; reply_error: string | null; reply_trigger: string } | undefined;
    if (existing?.reply_trigger === "owner_mention") return;
    replyStatus = existing?.reply_status ?? replyStatus;
    replyError = existing?.reply_error ?? replyError;
    db.prepare(`
      UPDATE lark_messages
      SET event_id = COALESCE(?, event_id),
          chat_id = ?,
          chat_type = ?,
          sender_id = ?,
          sender_type = ?,
          direction = 'inbound',
          message_type = ?,
          content = ?,
          message_at = ?,
          reply_to_message_id = ?,
          root_message_id = COALESCE(?, root_message_id),
          thread_id = COALESCE(?, thread_id),
          reply_to_message_type = ?,
          reply_to_content = ?,
          reply_to_raw_json = ?,
          mentioned = ?,
          reply_trigger = ?,
          reply_status = ?,
          reply_error = ?,
          codex_status = CASE WHEN ? = 1 THEN codex_status ELSE 'skipped' END,
          raw_json = ?,
          received_at = ?
      WHERE ${keyColumn} = ?
    `).run(
      eventId,
      chatId,
      stringValue(event.chat_type),
      stringValue(event.sender_id),
      stringValue(event.sender_type) ?? "user",
      stringValue(event.message_type),
      stringValue(event.content),
      messageAt,
      replyContext.replyToMessageId,
      rootMessageId,
      threadId,
      replyContext.replyToMessageType,
      replyContext.replyToContent,
      replyContext.replyToRawJson,
      directlyMentioned ? 1 : 0,
      replyTrigger,
      replyStatus,
      replyError,
      shouldRespond ? 1 : 0,
      JSON.stringify(event),
      receivedAt,
      keyValue
    );
  }
  if (insert.changes > 0 && messageId) {
    const persisted = db.prepare("SELECT * FROM lark_messages WHERE message_id=?").get(messageId) as LarkMessageRow;
    observeOwnerAssistContext(persisted);
    appendOwnerAssistContext(persisted);
    const groupEmoji = groupMessageReactionEmoji(event);
    const reactionEmoji = groupEmoji ?? (directlyMentioned || topicContinuation ? validReactionEmoji(getAppSettings().larkAcknowledgeReactionEmoji) : null);
    if (reactionEmoji) trackIngress(reactToMessage(messageId, reactionEmoji));
  }
  if (queuedId !== undefined) scheduleLarkCodexReply(queuedId);
}

type IngestResult = { id: number | null; duplicate: boolean; responded: boolean };
const ingress = new Set<Promise<unknown>>();
const chatTails = new WeakMap<typeof db, Map<string, Promise<void>>>();

function trackIngress<T>(operation: Promise<T>): Promise<T> {
  ingress.add(operation);
  const remove = () => { ingress.delete(operation); };
  void operation.then(remove, remove);
  return operation;
}

export async function drainLarkIngress(): Promise<void> {
  while (ingress.size) await Promise.allSettled(ingress);
}

// Approval callbacks do not share this queue. Only commits for the same
// chat must stay in arrival order (including model switches and follow-ups).
function receive(event: LarkEvent, fromListener: boolean): Promise<IngestResult> {
  const database = db, receivedAt = nowIso();
  const messageId = stringValue(event.message_id) ?? stringValue(event.id);
  const eventId = stringValue(event.event_id);
  const chat = stringValue(event.chat_id) ?? "";
  const first = existingEvent(messageId, eventId);
  const result = (row: Pick<LarkMessageRow, "id" | "codex_status"> | undefined, duplicate: boolean) => ({
    id: row?.id ?? null, duplicate,
    responded: config.runtimeMode === "active" && Boolean(row && ["queued", "running", "answered", "no_reply"].includes(row.codex_status))
  });
  if (protectedEvent(first, fromListener)) return Promise.resolve(result(first, true));
  let tails = chatTails.get(database);
  if (!tails) { tails = new Map(); chatTails.set(database, tails); }
  const prior = tails.get(chat);
  const bot = event.chat_type === "group" && eventMentions(event).length > 0 ? resolveLarkBotOpenId(database) : null;
  const pending = Promise.all([prior, bot, lookupReply(database, event, messageId)]).then(([, botId, reply]) => {
    if (database !== db || !database.open) throw new Error("Lark runtime changed during message intake");
    // Another arrival may have claimed this ID while the CLI child was running.
    const existing = existingEvent(messageId, eventId);
    if (protectedEvent(existing, fromListener)) return result(existing, true);
    persistLarkEvent(event, fromListener, botId, reply, receivedAt);
    return result(fromListener ? undefined : existingEvent(messageId, eventId), Boolean(existing));
  });
  const done = () => { if (tails.get(chat) === tail) tails.delete(chat); };
  const tail = pending.then(done, done);
  tails.set(chat, tail);
  const sender = stringValue(event.sender_id);
  if (chat && sender && event.chat_type === "group" && event.sender_type === "user")
    trackOwnerContext(chat, stringValue(event.thread_id), sender, tail);
  return trackIngress(pending);
}

export function ingestLarkEvent(event: LarkEvent): Promise<IngestResult> {
  return receive(event, false);
}

function handleLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    void receive(JSON.parse(trimmed) as LarkEvent, true).catch(() => console.warn("lark_ingress_failed"));
  } catch {
    console.warn("lark_ingress_malformed");
  }
}

export type LarkExecutionApprovalAction = {
  token: string;
  decision: "approve" | "approve-turn" | "reject";
};

export function parseLarkExecutionApprovalAction(event: LarkEvent): LarkExecutionApprovalAction | null {
  if (event.action_tag !== "button") {
    return null;
  }
  let value: unknown = event.action_value;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") {
    return null;
  }
  const action = stringValue((value as Record<string, unknown>).action);
  const token = stringValue((value as Record<string, unknown>).approval_token);
  if (!token || (action !== "approve" && action !== "approve-turn" && action !== "reject")) {
    return null;
  }
  return { token, decision: action };
}

function handleApprovalLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  try {
    const event = JSON.parse(trimmed) as LarkEvent;
    if (!additionalApprovalHandler?.(event)) console.warn("Lark approval callback skipped: unsupported card action");
  } catch (error) {
    console.warn(`Lark approval callback skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function setAdditionalLarkApprovalHandler(handler: ((event: LarkEvent) => boolean) | null): void {
  additionalApprovalHandler = handler;
}

listeners.message = {
  command: messageConsumeCommand,
  label: "message",
  consumer: null,
  stdoutBuffer: "",
  restartTimer: undefined,
  handleLine
};
listeners.approval = {
  command: approvalConsumeCommand,
  label: "approval",
  consumer: null,
  stdoutBuffer: "",
  restartTimer: undefined,
  handleLine: handleApprovalLine
};

function scheduleRestart(kind: ListenerKind): void {
  const listener = listeners[kind];
  if (intentionallyStopped || !getAppSettings().larkMessageListenerEnabled || listener.restartTimer) {
    return;
  }
  listener.restartTimer = setTimeout(() => {
    listener.restartTimer = undefined;
    startListener(kind);
  }, 5000);
}

function startListener(kind: ListenerKind): void {
  const listener = listeners[kind];
  if (listener.consumer || intentionallyStopped || !getAppSettings().larkMessageListenerEnabled) {
    return;
  }
  listener.stdoutBuffer = "";
  // A login shell rewrites PATH on macOS, silently bypassing our pinned CLI.
  const child = spawn("sh", ["-c", listener.command], {
    cwd: process.cwd(),
    detached: true,
    env: process.env
  });
  listener.consumer = child;
  console.log(`Started Lark ${listener.label} listener: ${listener.command}`);

  child.stdout.on("data", (chunk: Buffer) => {
    if (listener.consumer !== child || intentionallyStopped) return;
    listener.stdoutBuffer += chunk.toString();
    const lines = listener.stdoutBuffer.split(/\r?\n/);
    listener.stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      listener.handleLine(line);
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text) {
      console.warn(`Lark ${listener.label} listener: ${text}`);
    }
  });
  child.on("error", (error) => {
    console.warn(`Lark ${listener.label} listener failed: ${error.message}`);
  });
  child.on("close", (code) => {
    console.warn(`Lark ${listener.label} listener exited with code ${code}`);
    if (listener.consumer === child) {
      listener.consumer = null;
      scheduleRestart(kind);
    }
  });
}

export function startLarkMessageWorker(): void {
  if (!getAppSettings().larkMessageListenerEnabled) {
    return;
  }
  if (process.env.LARK_MESSAGE_LISTENER_RUNTIME === "false") {
    console.warn("Lark message listener runtime is disabled by LARK_MESSAGE_LISTENER_RUNTIME=false");
    return;
  }
  cleanupStaleConsumers();
  const contactBackfill = backfillLarkContactsFromMessageMentions();
  if (contactBackfill.upserted > 0) {
    console.log(`Discovered ${contactBackfill.upserted} Lark contact mentions from ${contactBackfill.scanned} stored messages`);
  }
  intentionallyStopped = false;
  startListener("message");
  startListener("approval");
}

export function startMigratedMessageListener(): void {
  cleanupStaleConsumers();
  intentionallyStopped = false;
  startListener("message");
}

export function stopMigratedMessageListener(): void {
  const listener = listeners.message;
  if (listener.restartTimer) { clearTimeout(listener.restartTimer); listener.restartTimer = undefined; }
  listener.consumer?.kill("SIGTERM");
  listener.consumer = null;
}

export function migratedMessageListenerRunning(): boolean { return Boolean(listeners.message.consumer); }

export function stopLarkMessageWorker(): void {
  intentionallyStopped = true;
  for (const listener of Object.values(listeners)) {
    if (listener.restartTimer) {
      clearTimeout(listener.restartTimer);
      listener.restartTimer = undefined;
    }
    if (!listener.consumer) {
      continue;
    }
    if (listener.consumer.pid) {
      try {
        process.kill(-listener.consumer.pid, "SIGTERM");
      } catch {
        listener.consumer.kill("SIGTERM");
      }
    } else {
      listener.consumer.kill("SIGTERM");
    }
    listener.consumer = null;
  }
}

export function reconcileLarkMessageWorker(): void {
  if (getAppSettings().larkMessageListenerEnabled) {
    startLarkMessageWorker();
  } else {
    stopLarkMessageWorker();
  }
}

export function larkMessageWorkerStatus(): {
  enabled: boolean;
  running: boolean;
  command: string;
  approvalRunning: boolean;
  approvalCommand: string;
  acknowledgeReactionEmoji: string;
  acknowledgeReactionOptions: string[];
} {
  return {
    enabled: getAppSettings().larkMessageListenerEnabled,
    running: Boolean(listeners.message.consumer) && Boolean(listeners.approval.consumer),
    command: messageConsumeCommand,
    approvalRunning: Boolean(listeners.approval.consumer),
    approvalCommand: approvalConsumeCommand,
    acknowledgeReactionEmoji: getAppSettings().larkAcknowledgeReactionEmoji,
    acknowledgeReactionOptions: larkReactionEmojiTypes
  };
}
