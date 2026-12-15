import { drainLarkIngress, drainLarkDeliveries, hasActiveLarkDeliveries } from "@lark-agent/conversation-runtime";
import { isProgressQuestion, progressForQuestion, updatedProgress } from "./plugins/taskProgress.js";
import { authorizeOutreach, type OutreachContact } from "./outreachPolicy.js";
import { GroupPrivacy, registerGroupPrivacyRoutes } from "./groupPrivacy.js";
import { groupQuestionTarget, type AgentMessaging } from "./agentMessaging.js";
import { setExternalMessageHandler } from "@lark-agent/conversation-runtime";
import { queueLarkWorkerHandoffProgress } from "@lark-agent/conversation-runtime";
import Fastify,{ type FastifyRequest, type FastifyReply } from "fastify";
import { createHash } from "node:crypto";
import { randomBytes } from "node:crypto";
import {
configureRetainedLarkExecution,confirmRetainedLarkRequest,hasRetainedLarkBinding,startRetainedLarkRecovery,stopRetainedLarkRecovery,
type RetainedHostConfig
} from "@lark-agent/conversation-runtime";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { SqliteAgentStore } from "@lark-agent/adapter-sqlite";
import { sendApprovalCard, sendLarkTextMessage, sendLarkTextReply, updateApprovalCard, type LarkSentMessage } from "@lark-agent/adapter-lark-cli";
import { config as conversationConfig, configuredLarkCodexModel, configuredLarkCodexReasoningEffort, configureConversationRuntime, defaultConfigurablePrompt, enqueueLarkCodexReply, ingestLarkEvent, larkExecutionStatus, larkMessageWorkerStatus, listLarkCodexModels, reconcileLarkCodexResponder, reconcileOrphanedLarkCodexRuns, recordOutboundLarkMessage, retryPendingLarkExecutionReceipts, retryPendingLarkMediaReplies, retryPendingLarkTextReplies, runLarkHistoryImageMcpTool, runLarkStickerMcpTool, setAdditionalLarkApprovalHandler, startLarkMessageWorker, stopLarkCodexResponder, stopLarkMessageWorker, suppressPendingLarkExecutionReceipts, syncLarkContactsFromCli, type LarkReactionSender, type LarkTextReplySender } from "@lark-agent/conversation-runtime";
import { registerHostOutboundRoutes } from "./outbound.js";
import { createLarkPluginHost } from "./plugins/host.js";
import { mountManagedChatsPlugin, disableManagedChatsPlugin } from "./plugins/managedChatsPlugin.js";
import {
mountOutreachPlugin,mountPersonalInboxPlugin,mountGroupQuestionPlugin,disableGroupQuestionPlugin,
groupAskCapability,groupReplyCapability
} from "./plugins/messagingPlugins.js";
import { mountProgressCardsPlugin, mountCompletionReactionsPlugin } from "./plugins/presentationPlugins.js";
import { createGroupNameCache } from "./groupNames.js";
import { registerLarkSignalShutdown } from "./shutdown.js";
import { larkNativeSocketReconnecting, onLarkNativeTurnDetached } from "@lark-agent/conversation-runtime";
import { larkBuiltinCapabilityEnabled, larkBuiltinPluginEnabled, resolveLarkBuiltinPlugins, type LarkRuntimePlugin } from "@lark-agent/conversation-runtime";
import { isManagedChatCapability, ManagedChatError } from "./managedChats.js";
import { createManagedLarkChat, type ManagedChatCreator } from "@lark-agent/adapter-lark-cli";
import { registerPersonaRoutes } from "./personaRoutes.js";
import { registerPersonRoutes } from "./personRoutes.js";
import { anchorGroupDigestWatermark, applyExplicitPersonPreference, personPreferenceToolName, tickPersonEvolution, tickPersonGroupDigest } from "@lark-agent/conversation-runtime";
import { inspectInterruptedLarkReplies, resumeQueuedLarkCodexReplies } from "@lark-agent/conversation-runtime";
import { cachedDiscovery, registerTopicExecutionRoutes } from "./topicExecutionRoutes.js";
import { conversationExecutionCommand, conversationExecutionToolName, runConversationExecutionCommand } from "@lark-agent/conversation-runtime";
import { topicEnrollmentCommand, topicEnrollmentToolName, runTopicEnrollmentCommand, type TopicEnrollmentSource } from "@lark-agent/conversation-runtime";
import { anchorDefaultExecutionRoute, configuredNativeAcpEngines, configureTopicExecutionEngines, getTaskWorkerExecutionRoute, hasExternalExecutionRoute, topicExecutionPreviouslyDispatched, type ExecutionEngine, type ExecutionEngineRoute } from "@lark-agent/conversation-runtime";
import { registerApprovalHistoryRoutes } from "./approvalHistory.js";
import { mountStickerLibraryPlugin } from "./plugins/stickerLibraryPlugin.js";
import { createLarkAuthProbe, createLarkCliProbe } from "./health.js";
import { ownerMessageAllowed } from "./ownerMessagePolicy.js";
import { parseRuntimeSettingsPatch, runtimeSettingEntries, strictSettingsObject, type RuntimeSettingsPatch } from "./settingsSchema.js";
import { parseLarkExecutionConfigs } from "@lark-agent/conversation-runtime";
import { configuredTrustedExecutionEnabled, isTrustedLarkSender } from "@lark-agent/conversation-runtime";
import { configuredLarkStickerUsageMode, groupMessageReactionChatIds, groupSpontaneousChatIds, groupSpontaneousReplyCooldownMs, groupSpontaneousReplyRate } from "@lark-agent/conversation-runtime";
import { type LarkProgressSender, type LarkProgressUpdater } from "@lark-agent/conversation-runtime";
import { runLarkAttachmentMcpTool, runRetainedLarkMediaTool } from "@lark-agent/conversation-runtime";
import {
approvalPlanToolName,approvalToolSummary,confirmExternalLarkMcpTurn,confirmExternalLarkNativeTurn,getLocalLarkMcpToolContext,larkMcpHostCapabilityId,
boundedReadApprovalPlan,listLarkMcpTools,setExternalNativeApprovalHandler,submitLarkMcpApprovalPlan,
approvalStatusToolName,requiresSeparateWriteApproval,hasWholeTurnReadScope,readLarkMcpApprovalStatus,supplementalReadScope,isProtectedTurnWrite,wholeTurnScope
} from "@lark-agent/conversation-runtime";
import { agyStickerContextToken, mcpApprovalKey } from "./mcpApprovalBridge.js";
import { ForgeHostReceipts } from "./forgeHostReceipts.js";
import { TaskCommandError, TaskOrchestration, taskCommand, taskInputSchema, type TaskEngineHost, type TaskOrigin } from "./plugins/taskOrchestration.js";
import { registerTaskOrchestrationReadRoutes } from "./plugins/taskOrchestrationReadRoutes.js";
import { TaskArtifacts } from "./plugins/taskArtifacts.js";
import { RetainedExecutionClient } from "@lark-agent/conversation-runtime";
import {
confirmRetainedLarkMcpTurn,getRetainedLarkMcpToolContext,larkTaskDispatchGuidance,
resolveRetainedLarkMcpToolContext,retainedForegroundMcpBearer,retainedTaskMcpBearer,retainedTaskMcpContextToken
} from "@lark-agent/conversation-runtime";
import { readLarkReplyReceipt, renderLarkReply, sendLarkFileReply, uploadLarkReplyFile } from "@lark-agent/adapter-lark-cli";
import {
configureOwnerMentionAssist,reconcileOwnerMentionAssists,retryOwnerAssistNotifications,runLarkOwnerAssistMcpTool,ownerAssistMayExecute,
onOwnerAssistContextChanged,refreshOwnerAssistPolicies,drainOwnerAssistNotifications,activeOwnerAssistRequests,ownerMentionAssistSettings
} from "@lark-agent/conversation-runtime";
import { registerOwnerMentionAssistRoutes } from "./ownerMentionAssistRoutes.js";
import { configuredOwnerMentionAssistBotIds } from "@lark-agent/conversation-runtime";
import { configuredTurnAutoApprovalDataSources, configuredTurnAutoApprovalNotificationsEnabled, configuredTurnAutoApprovalPrompt, maxTurnAutoApprovalPromptChars, turnAutoApprovalPromptSetting } from "@lark-agent/conversation-runtime";
import { topicNativeModeEnabled, resetTopicNativeEnrollmentEpoch } from "@lark-agent/conversation-runtime";
import { wholeTaskIntent, approvalTask, deploymentOperationMatchesTask, configureAutoApprovalNotificationSender, retryPendingAutoApprovalNotifications, configureTurnApprovalReviewer, configuredTurnAutoApprovalModel, markTurnAutoApprovalApplied, reviewLarkTurnAutoApproval, type TurnApprovalReviewer, type AutoApprovalNotificationSender } from "@lark-agent/conversation-runtime";
import {
applyPlanAuthorization,approvalPlanSummary,currentApprovalPlan,currentApprovalPlanGrant,
planCoversOperation,type ApprovalPlan,type TurnApprovalInput
} from "@lark-agent/conversation-runtime";
import {
onLarkTurnEnded,hasLarkManualTurnApproval,loadApprovalTaskContext,formatApprovalTaskContext,postHostJson,requiresManualTurnApproval,turnOperationBoundary,waitForTurnAuthorization,wholeTaskApprovalCapabilityId,
LarkApprovalError,loadApprovalDirectQuote,type LarkApprovalStatus
} from "@lark-agent/conversation-runtime";

type MaybeAsync<T> = T | Promise<T>;
type ProactiveMessageSender = (recipientId: string, text: string, idempotencyKey: string) => MaybeAsync<LarkSentMessage | { ok: false; error: string }>;
type CardSender = (...args: Parameters<typeof sendApprovalCard>) => MaybeAsync<Awaited<ReturnType<typeof sendApprovalCard>>>;
type CardUpdater = (...args: Parameters<typeof updateApprovalCard>) => MaybeAsync<void>;
type RuntimeAdapters = { managedChatCreator?: ManagedChatCreator; groupQuestionCli?: ConstructorParameters<typeof AgentMessaging>[1]["cli"];
  retainedEngineHost?: RetainedHostConfig; plugins?: readonly LarkRuntimePlugin[];
  disabledBuiltinPlugins?: readonly string[]; personEntityEnabled?: boolean; taskOrchestrationEnabled?: boolean; taskEngineHost?: TaskEngineHost;
  taskOrchestrationChatIds?: readonly string[];
  taskOrchestrationConcurrency?: { global: number; perEngine: number } };
export type RuntimeConfig = { model?:string; defaultExecution?: ExecutionEngineRoute; wholeTaskAutoApproval?: boolean; executionEngines?: readonly ExecutionEngine[]; databasePath: string; mode: "shadow" | "active"; trustedSenderIds: string[]; approverId?: string; workspaceRoot?: string; hostBaseUrl?: string; hostToken?: string; runtimeToken?: string; host?: string; port?: number; turnActivityProbe?: (messageId: number, turnId: string) => Promise<boolean>; approvalCardSender?: CardSender; approvalCardUpdater?: CardUpdater; textReplySender?: LarkTextReplySender; reactionSender?: LarkReactionSender; proactiveMessageSender?: ProactiveMessageSender; turnApprovalReviewer?: TurnApprovalReviewer; autoApprovalNotificationSender?: AutoApprovalNotificationSender; progressSender?: LarkProgressSender; progressUpdater?: LarkProgressUpdater; ownerMentionAssistMembershipProbe?: (chatId: string, ownerId: string) => Promise<boolean | null>; ownerMentionAssistDelayMs?: number };
type StoredCapability = { id: string; title: string; description: string; input_schema: string; risk: "read" | "local-write" | "external-write" };
type PendingApproval = { receipt?: Promise<unknown>; resolve: (status: LarkApprovalStatus) => void; timer: NodeJS.Timeout; cleanup: () => void; stillCurrent?: () => boolean; wholeTask?: boolean;
  confirmWorkerRequest?: () => Promise<boolean>;
  plan?: ApprovalPlan; requiresPlan: boolean; exactManualOnly?: boolean; planInput: TurnApprovalInput; planApplied: (plan: ApprovalPlan, approver: string) => void };
type MessageCursor = { messageAt: string; id: number };
type WholeTaskDecision = { approved: false; status: Exclude<LarkApprovalStatus, "approved"> } |
  { approved: true; source: "manual" | "automatic"; reviewId?: number; taskIntent?: string };

const messageSelectColumns = `
  lark_messages.*, sender_contacts.name AS sender_name,
  sender_contacts.enterprise_email AS sender_enterprise_email,
  sender_contacts.department AS sender_department,
  lark_messages.sender_type AS senderType, lark_messages.recipient_id AS recipientId,
  recipient_contacts.name AS recipientName, lark_messages.message_at AS messageAt,
  lark_messages.outbound_source AS outboundSource,
  CASE WHEN COALESCE((SELECT value FROM settings WHERE key='trustedExecutionEnabled'), 'false') = 'true'
    AND (lark_messages.sender_id IN (SELECT value FROM json_each(COALESCE((SELECT value FROM settings WHERE key='trustedSenderIds'), '[]')))
      OR lark_messages.sender_id = COALESCE((SELECT value FROM settings WHERE key='approverId'), ''))
    THEN 'trusted' ELSE 'untrusted' END AS trust_scope
`;
const messageContactJoins = `
  LEFT JOIN lark_contacts sender_contacts ON sender_contacts.open_id=lark_messages.sender_id
  LEFT JOIN lark_contacts recipient_contacts ON recipient_contacts.open_id=lark_messages.recipient_id
`;

function boundedLimit(value: unknown, fallback: number, maximum: number): number | null {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? Math.min(maximum, parsed) : null;
}

function nonNegativeOffset(value: unknown): number | null {
  if (value === undefined) return 0;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? Math.min(1_000_000, parsed) : null;
}

function contactIdFromPath(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value).trim();
    return /^o[uc]_[A-Za-z0-9]+$/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function encodeMessageCursor(cursor: MessageCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeMessageCursor(value: unknown): MessageCursor | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof parsed.messageAt !== "string" || Number.isNaN(new Date(parsed.messageAt).getTime()) || !Number.isSafeInteger(parsed.id) || Number(parsed.id) < 1) return null;
    return { messageAt: new Date(parsed.messageAt).toISOString(), id: Number(parsed.id) };
  } catch {
    return null;
  }
}

function textResult(value: unknown): string { return typeof value === "string" ? value : JSON.stringify(value); }
function artifactMimeType(file: string): string {
  const extension = path.extname(file).toLowerCase();
  return extension === ".png" ? "image/png" : extension === ".jpg" || extension === ".jpeg" ? "image/jpeg" : extension === ".gif" ? "image/gif" : extension === ".webp" ? "image/webp" : extension === ".md" ? "text/markdown" : extension === ".html" || extension === ".htm" ? "text/html" : "application/octet-stream";
}
export function capabilityApprovalAction(event: Record<string, unknown>): { id: number; decision: "approve" | "approve-turn" | "reject"; actorId: string; messageId: string } | null {
  const nested = event.event && typeof event.event === "object" ? event.event as Record<string, unknown> : {};
  let value = event.action_value ?? nested.action_value;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== "object") return null;
  const action = value as { approval_id?: unknown; action?: unknown };
  const id = Number(action.approval_id);
  if (!Number.isInteger(id) || id < 1 || !["approve", "approve-turn", "reject"].includes(String(action.action))) return null;
  const operator = event.operator && typeof event.operator === "object" ? event.operator as Record<string, unknown> : nested.operator && typeof nested.operator === "object" ? nested.operator as Record<string, unknown> : {};
  const actorId = typeof event.operator_id === "string" ? event.operator_id : typeof operator.open_id === "string" ? operator.open_id : typeof event.open_id === "string" ? event.open_id : typeof nested.open_id === "string" ? nested.open_id : "";
  const messageId = typeof event.message_id === "string" ? event.message_id : typeof nested.message_id === "string" ? nested.message_id : "";
  if (!actorId || !messageId) return null;
  return { id, decision: action.action as "approve" | "approve-turn" | "reject", actorId, messageId };
}
function messageTaskDirectory(store: SqliteAgentStore, messageId: number): string | null {
  const row = store.db.prepare("SELECT codex_task_dir FROM lark_messages WHERE id=?").get(messageId) as { codex_task_dir?: string | null } | undefined;
  if (!row?.codex_task_dir) return null;
  return path.isAbsolute(row.codex_task_dir) ? row.codex_task_dir : path.resolve(row.codex_task_dir);
}
function messageTaskFile(store: SqliteAgentStore, messageId: number, name: string): string | null {
  const directory = messageTaskDirectory(store, messageId); if (!directory) return null;
  const file = path.resolve(directory, name); if (!file.startsWith(`${path.resolve(directory)}${path.sep}`) || !existsSync(file)) return null;
  return readFileSync(file, "utf8");
}
function messageImages(store: SqliteAgentStore, messageId: number) {
  const directory = messageTaskDirectory(store, messageId); const text = messageTaskFile(store, messageId, "referenced-images.json"); if (!directory || !text) return [];
  try { return (JSON.parse(text) as string[]).flatMap((item) => { const file = path.isAbsolute(item) ? item : path.resolve(directory, item); if (!file.startsWith(`${path.resolve(directory)}${path.sep}`) || !existsSync(file)) return []; const bytes = readFileSync(file); const mimeType = artifactMimeType(file); return [{ name: path.basename(file), path: file, mimeType, dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}` }]; }); } catch { return []; }
}
function messageFiles(store: SqliteAgentStore, messageId: number) {
  const directory = messageTaskDirectory(store, messageId); const text = messageTaskFile(store, messageId, "referenced-files.json"); if (!directory || !text) return [];
  try { return (JSON.parse(text) as Array<{ name: string; path: string; mimeType?: string; size?: number; text: string }>).flatMap((item) => { const file = path.isAbsolute(item.path) ? item.path : path.resolve(directory, item.path); if (!file.startsWith(`${path.resolve(directory)}${path.sep}`) || !existsSync(file)) return []; return [{ name: item.name, path: file, mimeType: item.mimeType ?? "text/plain", size: item.size ?? readFileSync(file).byteLength, text: item.text }]; }); } catch { return []; }
}

export function createRuntime(config: RuntimeConfig & RuntimeAdapters) {
  const taskHost = config.taskOrchestrationEnabled && config.mode === "active" && config.runtimeToken
    ? config.taskEngineHost ?? (config.retainedEngineHost ? new RetainedExecutionClient(config.retainedEngineHost) : undefined)
    : undefined;
  const pluginStates = resolveLarkBuiltinPlugins(taskHost ? config.disabledBuiltinPlugins
    : [...(config.disabledBuiltinPlugins ?? []), "task-orchestration"]);
  const pluginIds = (config.plugins ?? []).map(plugin => plugin.id);
  if (pluginIds.length > 15 || new Set(pluginIds).size !== pluginIds.length
    || pluginIds.some(id => !/^[a-z][a-z0-9-]{0,39}$/.test(id) || id.startsWith("builtin-"))) {
    throw new Error("Invalid, duplicate or reserved Lark plugin ID");
  }
  const app = Fastify({ logger: true });
  configureTopicExecutionEngines(config.executionEngines ?? [],config.defaultExecution);
  const probeLarkCli = createLarkCliProbe();
  const probeLarkAuth = createLarkAuthProbe();
  const store = new SqliteAgentStore(config.databasePath);
  const pluginHost = createLarkPluginHost(store, pluginStates);
  const groupNames = createGroupNameCache(store);
  app.addHook("onClose", async () => { groupNames.stop(); await groupNames.wait(); });
  let workspaceRoot = store.setting("workspaceRoot", "").trim() || config.workspaceRoot || process.cwd();
  const runtimeUrl = `http://127.0.0.1:${config.port ?? 4780}`;
  // Bot-only installs can stage attachments without creating host credentials.
  // The fallback is process-local and never authorizes host capability routes.
  const attachmentRuntimeToken = config.runtimeToken || randomBytes(32).toString("base64url");
  const mcpToken = randomBytes(32).toString("base64url");
  const dataDirectory = path.resolve(path.dirname(config.databasePath));
  const storedTrusted = store.db.prepare("SELECT value FROM settings WHERE key='trustedSenderIds'").get() as { value?: string } | undefined;
  let initialTrustedSenderIds = config.trustedSenderIds;
  if (storedTrusted?.value) {
    try {
      const parsed = JSON.parse(storedTrusted.value) as unknown;
      if (Array.isArray(parsed) && parsed.every((value) => typeof value === "string")) initialTrustedSenderIds = parsed as string[];
    } catch { /* Invalid persisted values fall back to deployment defaults. */ }
  }
  const storedApprover = store.db.prepare("SELECT value FROM settings WHERE key='approverId'").get() as { value?: string } | undefined;
  let approverId = storedApprover ? storedApprover.value?.trim() || undefined : config.approverId;
  const trustedSenderIds = new Set(initialTrustedSenderIds);
  if (!storedTrusted) store.setSetting("trustedSenderIds", JSON.stringify([...trustedSenderIds]));
  if (!storedApprover && approverId) store.setSetting("approverId", approverId);
  const configuredPersonEntityEnabled = () => Boolean(config.runtimeToken?.trim())
    && store.setting("personEntityEnabled", config.personEntityEnabled === true ? "true" : "false") === "true";
  const runPersonJobs = () => configuredPersonEntityEnabled() && config.mode === "active";
  configureConversationRuntime({ database: store.db, model: config.defaultExecution?.engineId === "codex" ? config.defaultExecution.model ?? undefined : config.model, groupPrivacyEnforced: store.setting("groupPrivacy.enabled", "false") === "true", mode: config.mode, larkStickerDirectory: path.join(dataDirectory, "stickers"), repoRoot: process.cwd(), workspaceRoot, taskOutputDir: path.join(dataDirectory, "tasks"), approverId, trustedSenderIds: [...trustedSenderIds], runtimeUrl, runtimeToken: attachmentRuntimeToken, mcpToken, textReplySender: config.textReplySender, reactionSender: config.reactionSender, progressSender: config.progressSender, progressUpdater: config.progressUpdater,
    taskProgress: (message, phase) => {
      if (!taskOrchestration || !message.chat_id || !message.sender_id || message.sender_type !== "user"
        || !["p2p","mention","topic"].includes(message.reply_trigger)) return;
      if (phase === "inbound" && (message.listener_verified !== 1 || message.message_type !== "text"
        || !isProgressQuestion(message.content ?? ""))) return;
      const origin = { messageId: message.id, senderId: message.sender_id, chatId: message.chat_id,
        threadId: message.thread_id, trusted: isTrustedLarkSender(message.sender_id), policy: taskPolicy(message.sender_id) };
      if (!taskAllowed(origin)) return;
      return phase === "inbound" ? progressForQuestion(store.db, origin, message.reply_to_message_id)
        : updatedProgress(store.db, origin);
    },
    personEntityEnabled: configuredPersonEntityEnabled(), workerOwnsReply: (messageId, turnId) => taskOrchestration?.ownsForegroundReply(messageId, turnId) ?? false });
  anchorDefaultExecutionRoute();
  if (runPersonJobs()) anchorGroupDigestWatermark();
  const progress = pluginHost.mount("progress-cards", () => mountProgressCardsPlugin(store.db));
  const completion = pluginHost.mount("completion-reactions", mountCompletionReactionsPlugin);
  const stopProgressObserver = () => { progress?.stop(); };
  if (progress) pluginHost.maintenance("progress-cards", progress.tick);
  if (completion) pluginHost.maintenance("completion-reactions", async () => { await completion.tick(); });
  configureTurnApprovalReviewer(config.turnApprovalReviewer);
  pluginHost.mount("owner-assist", () => {
    configureOwnerMentionAssist({ membershipProbe: config.ownerMentionAssistMembershipProbe, privateSender: config.proactiveMessageSender,
      delayMs: config.ownerMentionAssistDelayMs, reviewAvailable: Boolean(config.runtimeToken) });
  });
  pluginHost.maintenance("owner-assist", retryOwnerAssistNotifications);
  pluginHost.mount("native-topics", () => { /* Conversation routing reads this feature through the bound policy. */ });
  configureAutoApprovalNotificationSender(config.autoApprovalNotificationSender);
  store.registerCapabilities([{ id: "lark.message.send", title: "发送飞书消息", description: "仅在用户本轮明确要求私聊指定联系人时使用。recipient 为姓名、别名或 open_id，text 为消息正文。核实状态、询问用户或交付结果默认在原会话处理。", inputSchema: { type: "object", properties: { recipient: { type: "string" }, text: { type: "string" } }, required: ["recipient", "text"] }, risk: "external-write" }]);
  const authenticated = (request: FastifyRequest) => !config.runtimeToken || request.headers.authorization === `Bearer ${config.runtimeToken}`;
  const pluginApiAuthorized = (request: FastifyRequest) => Boolean(config.runtimeToken) && authenticated(request);
  const groupManagement = pluginHost.mount("managed-chats", () => mountManagedChatsPlugin({ app, store,
    authorized: request => pluginApiAuthorized(request) && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip),
    options: {
      owner: () => approverId,
      create: config.managedChatCreator ?? (config.mode === "active" ? createManagedLarkChat : undefined),
      codexModels: config.mode === "active" ? async () => (await listLarkCodexModels()).map(model => model.id) : undefined,
      reportError: phase => app.log.warn({ phase }, "managed_lark_chat_unconfirmed")
    }
  }));
  if (!groupManagement) disableManagedChatsPlugin(store);
  const requireManagedChats = () => {
    if (!groupManagement) throw new ManagedChatError(404, "PLUGIN_DISABLED", "Managed chat plugin is disabled");
    return groupManagement;
  };
  const questionTarget = pluginHost.enabled("group-question") && config.mode === "active" && config.runtimeToken
    ? groupQuestionTarget(process.env.LARK_AGENT_GROUP_QUESTION_TARGET) : undefined;
  if (!questionTarget) disableGroupQuestionPlugin(store);
  configureRetainedLarkExecution(config.retainedEngineHost);

  reconcileLarkCodexResponder();
  if (pluginHost.enabled("owner-assist")) reconcileOwnerMentionAssists();
  const pendingApprovals = new Map<number, PendingApproval>();
  type ScopeGrant = { matches: ReturnType<typeof wholeTurnScope>; allows: ReturnType<typeof wholeTurnScope>; decision: Promise<WholeTaskDecision>;
    settled?: WholeTaskDecision };
  const wholeTasks = new Map<string, ScopeGrant & { identity: string; messageId: number; senderId: string; approverId: string;
    limitedReadOnly: boolean; cwd: string | null; supplements: ScopeGrant[] }>();
  const authorizations = new Set<{ turnId: string; messageId: number; controller: AbortController; started: boolean }>();
  const removeOwnerContextListener = onOwnerAssistContextChanged(messageId => {
    for (const [turn, grant] of wholeTasks) if (grant.messageId === messageId) wholeTasks.delete(turn);
    if (!ownerAssistMayExecute(messageId)) for (const [id, pending] of pendingApprovals)
      if (pending.planInput.messageId === messageId) settleApproval(id,"failed","once","本人协同上下文已变化。");
    for (const call of authorizations) if (call.messageId === messageId && !call.started) call.controller.abort();
  });
  app.addHook("onClose", async () => { removeOwnerContextListener(); });
  let activeCapabilityCalls = 0;
  const runtimeClosing = new AbortController();
  const forgeReceipts = config.hostBaseUrl && config.hostToken
    ? new ForgeHostReceipts(store.db, config.hostBaseUrl, config.hostToken, runtimeClosing.signal) : undefined;
  const taskSource = (id: number) => store.db.prepare(`SELECT message_id,chat_id,chat_type,thread_id,sender_id,
    sender_type,direction,reply_trigger,content FROM lark_messages WHERE id=?`).get(id) as {
    message_id: string; chat_id: string; chat_type: string; thread_id: string | null; sender_id: string;
    sender_type: string | null; direction: string; reply_trigger: string | null; content: string | null;
  } | undefined;
  const taskPolicy = (sender: string) => createHash("sha256").update(JSON.stringify([
    workspaceRoot, approverId ?? null, isTrustedLarkSender(sender), configuredTrustedExecutionEnabled()
  ])).digest("hex");
  const taskOrchestrationGlobalEnabled = () => store.setting("taskOrchestrationGlobalEnabled", "false") === "true";
  const configuredTaskOrchestrationConcurrency = () => {
    const defaultGlobal = config.taskOrchestrationConcurrency?.global ?? 8;
    const defaultPerEngine = config.taskOrchestrationConcurrency?.perEngine ?? 3;
    const parsedGlobal = Number(store.setting("taskOrchestrationMaxGlobalConcurrency", String(defaultGlobal)));
    const parsedPerEngine = Number(store.setting("taskOrchestrationMaxPerEngineConcurrency", String(defaultPerEngine)));
    const global = Number.isInteger(parsedGlobal) && parsedGlobal >= 1 && parsedGlobal <= 32 ? parsedGlobal : defaultGlobal;
    const perEngineRaw = Number.isInteger(parsedPerEngine) && parsedPerEngine >= 1 && parsedPerEngine <= 16 ? parsedPerEngine : defaultPerEngine;
    return { global, perEngine: Math.min(perEngineRaw, global) };
  };
  const taskAllowed = (origin: TaskOrigin) => {
    if (runtimeClosing.signal.aborted) return false;
    const source = taskSource(origin.messageId);
    return Boolean(source?.direction === "inbound" && source.sender_type === "user" && source.chat_id === origin.chatId
      && source.sender_id === origin.senderId && (!origin.threadId || source.thread_id === origin.threadId) && source.reply_trigger !== "owner_mention"
      && (config.taskOrchestrationChatIds?.includes(source.chat_id)
        || ((source.chat_type === "group" || source.chat_type === "p2p") && taskOrchestrationGlobalEnabled()))
      && (!conversationConfig.groupPrivacyEnforced || source.chat_type === "p2p")
      && taskPolicy(origin.senderId) === origin.policy && isTrustedLarkSender(origin.senderId) === origin.trusted);
  };
  const taskOrchestration = taskHost && pluginHost.mount("task-orchestration", () => new TaskOrchestration({
    db: store.db, host: taskHost, workspace: () => workspaceRoot, allows: taskAllowed,
    artifacts: new TaskArtifacts(path.join(dataDirectory, "orchestration-artifacts")), admissionNotice: true,
    defaultWorker: () => {
      const route = getTaskWorkerExecutionRoute();
      return { engine: route.engineId, model: route.model };
    },
    handoffProgress: queueLarkWorkerHandoffProgress,
    concurrency: configuredTaskOrchestrationConcurrency,
    onJobEnd: jobId => { wholeTasks.delete(jobId); },
    authorizeOperation: async (origin, jobId, request, signal, current, confirmWorkerRequest) => {
      if (origin.trusted) return true;
      if (!approverId || !current()) return false;
      const input: TurnApprovalInput = {
        messageId: origin.messageId, turnId: jobId, senderId: origin.senderId,
        originalMessage: taskSource(origin.messageId)?.content ?? "", operation: request.text,
        operationKind: "command", nativeEngineId: request.engineId, cwd: request.cwd
      };
      // A reviewer has no Worker control channel and cannot borrow a dispatch grant.
      if (!confirmWorkerRequest) {
        const review = await waitForTurnAuthorization(reviewLarkTurnAutoApproval({ ...input, wholeTask: true }), signal);
        if (!current() || signal.aborted || !review.approved || review.scope !== "turn"
          || store.setting("turnAutoApprovalEnabled", "false") !== "true") return false;
        if (review.reviewId !== undefined) markTurnAutoApprovalApplied(review.reviewId, review.taskIntent);
        return true;
      }
      const approval = await authorizeWholeTask(input, {
        allowModelReview: true, display: request.text, signal, stillCurrent: current, confirmWorkerRequest,
        assertActive() { if (signal.aborted || !current()) throw new LarkApprovalError("failed"); }
      });
      approval.validate();
      approval.markApplied();
      return true;
    },
    upload: (name, bytes, signal) => {
      if (process.env.LARK_AGENT_TEST_DATABASE === "1") throw new Error("Test runtime cannot upload a real file");
      return uploadLarkReplyFile(name, bytes, signal);
    },
    send: async (id, text, key) => {
      const source = taskSource(id);
      if (!source) throw new Error("Original task message disappeared");
      let presentation: ReturnType<typeof renderLarkReply> | undefined;
      try {
        const { overflowMarkdown: _overflow, ...rendered } = renderLarkReply(text);
        presentation = rendered;
      } catch { presentation = undefined; }
      const sent = config.textReplySender ? await config.textReplySender(source.message_id, text, key, presentation)
        : await sendLarkTextReply(source.message_id, text, key, presentation, Boolean(source.thread_id));
      if (!sent.ok) throw new Error("Task reply did not return a success receipt");
      return { receipt: sent.messageId };
    },
    sendFile: async (id, fileKey, key) => {
      if (process.env.LARK_AGENT_TEST_DATABASE === "1") throw new Error("Test runtime cannot send a real file");
      const source = taskSource(id);
      if (!source) throw new Error("Original task message disappeared");
      const sent = await sendLarkFileReply(source.message_id, fileKey, key, Boolean(source.thread_id));
      if (!sent.ok) throw new Error("Task file did not return a success receipt");
      return { receipt: sent.messageId };
    },
    readback: async (id, text, attemptedAt, signal, fileKey) => {
      if (process.env.LARK_AGENT_TEST_DATABASE === "1") return;
      const source = taskSource(id);
      if (!source) return;
      let presentation: ReturnType<typeof renderLarkReply> | undefined;
      if (!fileKey) {
        try {
          const { overflowMarkdown: _overflow, ...rendered } = renderLarkReply(text);
          presentation = rendered;
        } catch { presentation = undefined; }
      }
      const receipt = await readLarkReplyReceipt({ chatId: source.chat_id, threadId: source.thread_id,
        replyTo: source.message_id, attemptedAt,
        msgType: fileKey ? "file" : (presentation?.msgType ?? "text"),
        content: fileKey ? { file_key: fileKey } : (presentation?.content ?? { text }) }, signal);
      return receipt?.messageId;
    },
    report: () => app.log.warn("lark_task_orchestration_operation_unconfirmed")
  }));
  if (taskOrchestration) {
    registerTaskOrchestrationReadRoutes(app, store.db, pluginApiAuthorized);
    pluginHost.own(() => taskOrchestration.close());
    pluginHost.maintenance("task-orchestration", () => taskOrchestration.tick());
  }
  let listener: { stop(): void; running(): boolean } | null = null;

  const capabilities = (): StoredCapability[] => (store.db.prepare("SELECT id, title, description, input_schema, risk FROM capabilities ORDER BY id")
    .all() as StoredCapability[]).filter(entry => larkBuiltinCapabilityEnabled(store.db, entry.id));
  const liveTurn = (messageId: number, turnId: string) => {
    const row = store.db.prepare("SELECT codex_status,codex_turn_id FROM lark_messages WHERE id=?").get(messageId) as { codex_status: string; codex_turn_id: string } | undefined;
    return row?.codex_status === "running" && row.codex_turn_id === turnId;
  };
  const confirmTurn = async (messageId: number, turnId: string) => {
    if (!liveTurn(messageId, turnId)) return false;
    if (confirmExternalLarkMcpTurn(messageId, turnId) || confirmExternalLarkNativeTurn(messageId, turnId)) return true;
    return Boolean(config.turnActivityProbe && await config.turnActivityProbe(messageId,turnId) && liveTurn(messageId,turnId));
  };
  const approvalDetails = (approvalId: number, messageId: number, operation: string, capabilityId?: string | null) => {
    const prefix = "向指定飞书群提问: ";
    let operationPreview: string | undefined;
    if (operation.startsWith("acp.agy.run_command: ")) {
      const summary = approvalToolSummary(operation);
      operationPreview = (summary ? "AGY 操作摘要：" + summary + "\n" : "") + "审批编号：#" + approvalId;
    }
    if (capabilityId === groupAskCapability && operation.startsWith(prefix)) {
      // Only the scoped tool's validated destination and text are included in this private approval preview.
      try {
        const payload = JSON.parse(operation.slice(prefix.length)) as { chatId: string; recipientId: string; text: string };
        operationPreview = `目标群：${payload.chatId}\n答复人：${payload.recipientId}\n提问正文：\n${payload.text}`;
      } catch { /* Keep the standard summary for legacy records. */ }
    }
    const source = store.db.prepare("SELECT m.content,m.sender_id,c.name FROM lark_messages m LEFT JOIN contacts c ON c.open_id=m.sender_id WHERE m.id=?").get(messageId) as { content?: string; sender_id?: string; name?: string } | undefined;
    const sender = source?.sender_id ?? null;
    const quote = loadApprovalDirectQuote(store.db, messageId, sender);
    return { operation, operationPreview, originalMessage: source?.content ?? "", requester: source?.name ?? source?.sender_id ?? "未知发送人", cwd: workspaceRoot,
      taskContext: [quote && `[直接引用] ${quote.slice(0, 300)}`, formatApprovalTaskContext(loadApprovalTaskContext(store.db, messageId, sender))]
        .filter(Boolean).join("\n") };
  };
  const approvalIdentityMatches = (row: NonNullable<ReturnType<typeof store.approval>>) => {
    const source = store.db.prepare("SELECT sender_id,codex_session_id FROM lark_messages WHERE id=?").get(row.lark_message_id) as { sender_id: string; codex_session_id: string | null } | undefined;
    return source?.sender_id === row.requester_id && source?.codex_session_id === row.thread_id;
  };
  const approvalIsCurrent = (row: NonNullable<ReturnType<typeof store.approval>>, pending?: PendingApproval) =>
    Boolean(pending && (pending.stillCurrent?.() ?? true)
      && (pending.confirmWorkerRequest || liveTurn(row.lark_message_id, row.turn_id ?? ""))
      && approvalIdentityMatches(row) && row.approver_id === approverId);
  const cardOperations = new Set<Promise<unknown>>();
  const trackCard = <T>(operation: Promise<T>) => {
    cardOperations.add(operation);
    const release = () => { cardOperations.delete(operation); };
    void operation.then(release, release);
    return operation;
  };
  const settleApproval = (id: number, status: "approved" | "rejected" | "expired" | "failed", scope: "once" | "turn" = "once", reason: string | null = null) => {
    const row = store.approval(id);
    const pending = pendingApprovals.get(id);
    if (row && status === "approved" && (!ownerAssistMayExecute(row.lark_message_id) || pending?.stillCurrent && !pending.stillCurrent())) {
      status = "failed"; reason = "工具回合或协同上下文已变化，未放行操作。";
    }
    if (!row || row.status !== "pending") return false;
    if (status === "approved" && (pending?.wholeTask && scope !== "turn" || pending?.exactManualOnly && scope !== "once")) return false;
    if (status === "approved" && pending?.plan && currentApprovalPlan(store.db, pending.planInput) !== pending.plan) return false;
    if (status === "approved" && scope === "turn" && pending?.requiresPlan && !pending.plan) return false;
    const planApproved = status === "approved" && scope === "turn" && Boolean(pending?.plan) && !pending?.wholeTask;
    if (planApproved && (!pending || !pending.plan || !applyPlanAuthorization(store.db, pending.planInput, pending.plan, row.approver_id, [pending.planInput]))) return false;
    const storedScope = pending?.wholeTask ? "turn" : planApproved ? "once" : scope;
    if (!store.db.prepare("UPDATE lark_capability_approvals SET status=?,approval_scope=?,error=?,decided_at=? WHERE id=? AND status='pending'")
      .run(status, storedScope, reason, new Date().toISOString(), id).changes) return false;
    if (planApproved && pending?.plan) pending.planApplied(pending.plan, row.approver_id);
    if (pending) { clearTimeout(pending.timer); pending.cleanup(); pendingApprovals.delete(id); pending.resolve(status); }
    // A Worker may have asked for a single operation before a parallel
    // whole-task request was denied. Its older card must no longer be usable.
    if (pending?.wholeTask && pending.confirmWorkerRequest && (status === "rejected" || status === "expired")) {
      for (const [otherId, other] of pendingApprovals) {
        if (other.exactManualOnly && other.confirmWorkerRequest && other.planInput.turnId === row.turn_id
          && other.planInput.messageId === row.lark_message_id)
          settleApproval(otherId, "failed", "once", "委托任务整轮授权未通过。");
      }
    }
    if (row.card_message_id) {
      const shownPlan = pending?.planInput.readOnlyWholeTask ? boundedReadApprovalPlan(pending.plan) : pending?.plan;
      try { const update = (config.approvalCardUpdater ?? updateApprovalCard)(row.card_message_id, { ...approvalDetails(id, row.lark_message_id, row.operation, row.capability_id),
        ...(pending?.confirmWorkerRequest && { cwd: pending.planInput.cwd }),
        taskPlan: shownPlan ? approvalPlanSummary(shownPlan) : undefined, wholeTask: pending?.wholeTask, supplementalRead: pending?.planInput.supplementalRead,
        taskIntent: pending?.planInput.taskIntent,
        operationIntents: pending?.planInput.operationIntent ? [pending.planInput.operationIntent] : undefined,
        status, approvalScope: storedScope, planApproved, decidedAt: new Date().toISOString(), reason });
        if (update instanceof Promise) void trackCard(update).catch(() => app.log.warn("capability_approval_card_update_failed"));
      }
      catch { app.log.warn("capability_approval_card_update_failed"); }
    }
    return true;
  };
  const retainedApproval = (id: number) => store.db.prepare("SELECT request_id FROM lark_retained_approval_links WHERE approval_id=?")
    .pluck().get(id) as string | undefined;
  const awaitApproval = async (input: { messageId: number; turnId: string; capabilityId?: string; operation: string },
    signal: AbortSignal, planInput: TurnApprovalInput, planApplied: PendingApproval["planApplied"], stillCurrent?: () => boolean,
    exactManualOnly = false, confirmWorkerRequest?: PendingApproval["confirmWorkerRequest"]): Promise<LarkApprovalStatus> => {
    if (!approverId || signal.aborted || !(confirmWorkerRequest ? stillCurrent?.() : liveTurn(input.messageId, input.turnId))) return "failed";
    const plan = exactManualOnly || planInput.supplementalRead ? undefined : currentApprovalPlan(store.db, planInput);
    const requiresPlan = !exactManualOnly && !planInput.wholeTask && store.setting("turnAutoApprovalEnabled", "false") === "true";
    const retainedRequest = planInput.retainedRequestId;
    const policyHash = (planInput.supplementalRead ? "read-scope-v1:" : "") + createHash("sha256").update(JSON.stringify([plan ?? null, requiresPlan, exactManualOnly,
      Boolean(planInput.wholeTask), Boolean(planInput.readOnlyWholeTask), planInput.cwd])).digest("hex");
    const old = retainedRequest ? store.db.prepare("SELECT approval_id,policy_hash FROM lark_retained_approval_links WHERE turn_id=? AND request_id=?")
      .get(input.turnId, retainedRequest) as { approval_id: number; policy_hash: string } | undefined : undefined;
    const previous = old && store.approval(old.approval_id);
    if (old && (!previous || old.policy_hash !== policyHash || previous.approver_id !== approverId
      || previous.lark_message_id !== input.messageId || previous.operation !== input.operation
      || previous.capability_id !== (input.capabilityId ?? null) || !previous.card_message_id
      || !approvalIdentityMatches(previous))) return "failed";
    if (previous && Date.parse(previous.expires_at) <= Date.now()) {
      settleApproval(previous.id, "expired");
      return "expired";
    }
    if (previous && previous.status !== "pending") {
      if (previous.status === "approved" && planInput.wholeTask && previous.approval_scope !== "turn") return "failed";
      return previous.status === "approved" || previous.status === "rejected" || previous.status === "expired" ? previous.status : "failed";
    }
    const approvalId = previous?.id ?? store.db.transaction(() => {
      const id = store.createApproval({ larkMessageId: input.messageId, turnId: input.turnId, capabilityId: input.capabilityId,
        operation: input.operation, approverId: approverId!, expiresAt: new Date(Date.now() + 600000).toISOString() });
      if (planInput.wholeTask) store.db.prepare("UPDATE lark_capability_approvals SET approval_scope='turn' WHERE id=?").run(id);
      if (retainedRequest) store.db.prepare("INSERT INTO lark_retained_approval_links(turn_id,request_id,approval_id,policy_hash) VALUES(?,?,?,?)")
        .run(input.turnId, retainedRequest, id, policyHash);
      return id;
    })();
    const result = new Promise<LarkApprovalStatus>(resolve => {
      const abort = () => {
        if (retainedRequest && (runtimeClosing.signal.aborted || signal.reason === larkNativeSocketReconnecting)) {
          const pending = pendingApprovals.get(approvalId);
          if (pending) { clearTimeout(pending.timer); pending.cleanup(); pendingApprovals.delete(approvalId); }
          resolve("failed");
        } else settleApproval(approvalId, "failed", "once", "会话已结束或调用已断开，操作未执行。");
      };
      const timer = setTimeout(() => settleApproval(approvalId, "expired"),
        previous ? Math.max(0, Date.parse(previous.expires_at) - Date.now()) : 600000);
      signal.addEventListener("abort", abort, { once: true });
      pendingApprovals.set(approvalId, { resolve, timer, cleanup: () => signal.removeEventListener("abort", abort),
        plan, requiresPlan, exactManualOnly, planInput, planApplied, stillCurrent, confirmWorkerRequest, wholeTask: planInput.wholeTask });
    });
    if (exactManualOnly && !planInput.taskIntent) planInput.taskIntent = wholeTaskIntent(planInput);
    if (previous) return result;
    try {
      const shownPlan = planInput.readOnlyWholeTask ? boundedReadApprovalPlan(plan) : plan;
      const sending = (config.approvalCardSender ?? sendApprovalCard)(approverId, { approvalId, ...approvalDetails(approvalId, input.messageId, input.operation, input.capabilityId),
        ...(confirmWorkerRequest && { cwd: planInput.cwd }),
        taskIntent: planInput.taskIntent,
        operationIntents: planInput.operationIntent ? [planInput.operationIntent] : undefined,
        taskPlan: shownPlan ? approvalPlanSummary(shownPlan) : undefined, wholeTask: planInput.wholeTask, supplementalRead: planInput.supplementalRead,
        allowPlanApproval: exactManualOnly ? false : planInput.wholeTask ? true : plan ? planCoversOperation(plan, planInput) : requiresPlan ? false : undefined,
        reason: planInput.readOnlyWholeTask && planInput.wholeTask ? "仅授权本轮限定只读查询，不含写入或部署。" :
          planInput.wholeTask ? "人工允许后，当前轮不按原计划逐项复审；既有权限和安全限制仍有效。" :
            "仅在本 turn 仍有效时执行；批准不代表操作已完成。" });
      const pending = pendingApprovals.get(approvalId);
      if (pending && sending instanceof Promise) pending.receipt = trackCard(sending);
      const card = sending instanceof Promise ? await sending : sending;
      // The callback can be withdrawn or the turn can end during CLI I/O.
      // A late receipt cannot revive an expired request.
      if (!store.db.open || store.approval(approvalId)?.status !== "pending") return result;
      if (card.ok && card.messageId) store.setApprovalCardMessage(approvalId, card.messageId);
      else settleApproval(approvalId, "failed", "once", "审批卡未取得发送回执，操作未执行。");
    } catch { if (store.db.open) settleApproval(approvalId, "failed", "once", "审批卡发送失败，操作未执行。"); }
    return result;
  };
  const isReadOnlyTask = (input: TurnApprovalInput) => {
    if (input.readOnlyWholeTask) return true;
    const task = approvalTask(input.originalMessage, configuredTurnAutoApprovalDataSources(store.db));
    return task?.type === "deployment_query" || task?.type === "data_query";
  };
  const workerApprovalReason = (input: TurnApprovalInput, source?: "automatic" | "manual") => {
    if (input.operation.startsWith("Request additional permissions")) return "申请额外本机权限";
    if (source === "automatic" && input.operation.startsWith("Modify workspace files")) return "修改工作区文件";
    const boundary = turnOperationBoundary(input, source ? "continuation" : "initial");
    if (boundary) return boundary;
    if (isProtectedTurnWrite(input.operation, input.nativeEngineId, isReadOnlyTask(input))) return "执行整轮授权未覆盖的写操作";
  };
  // Recover only an actual whole-turn decision for this exact Worker input.
  // Once-only cards from older versions and approvals for other jobs cannot qualify.
  const workerDecision = (input: TurnApprovalInput, approver: string): WholeTaskDecision | undefined => {
    const identity = [input.turnId, input.messageId, input.senderId, approver];
    const manual = store.db.prepare(`SELECT status FROM lark_capability_approvals
      WHERE turn_id=? AND lark_message_id=? AND requester_id=? AND approver_id=?
      AND capability_id=? AND approval_scope='turn' AND card_message_id IS NOT NULL
      AND status IN ('approved','rejected','expired') ORDER BY id DESC LIMIT 1`)
      .pluck().get(...identity, wholeTaskApprovalCapabilityId);
    if (manual === "approved") return { approved: true, source: "manual" };
    if (manual === "rejected" || manual === "expired") return { approved: false, status: manual };
    if (store.db.prepare(`SELECT 1 FROM lark_turn_auto_reviews
      WHERE turn_id=? AND lark_message_id=? AND requester_id=? AND approver_id=? AND cwd IS ?
      AND decision='approved' AND approval_scope='turn' AND applied_at IS NOT NULL LIMIT 1`)
      .get(...identity, input.cwd)) return { approved: true, source: "automatic" };
  };
  const wholeTaskIdentity = (input: TurnApprovalInput, approver: string) =>
    JSON.stringify([input.messageId, input.senderId, input.originalMessage, approver]);
  const authorizeWholeTask = async (input: TurnApprovalInput, options: {
    allowModelReview: boolean; display: string; capabilityId?: string; signal: AbortSignal; assertActive(): void; stillCurrent?: () => boolean;
    confirmWorkerRequest?: PendingApproval["confirmWorkerRequest"];
  }) => {
    if (!approverId || !input.senderId || !input.operationKind) throw new Error("未能确认本轮任务的操作范围。");
    options.assertActive();
    const approver = approverId;
    const senderId = input.senderId;
    const worker = options.confirmWorkerRequest ? taskOrchestration?.workerTurn(input.turnId) : undefined;
    const approveWorkerOnce = async (reason: string, validate: () => void) => {
      validate();
      const status = await awaitApproval({ messageId: input.messageId, turnId: input.turnId, operation: options.display,
        capabilityId: options.capabilityId }, options.signal,
        { ...input, wholeTask: false, taskIntent: wholeTaskIntent(input), operationIntent: "委托任务追加审批（仅本次）：" + reason },
        () => {}, options.stillCurrent, true, options.confirmWorkerRequest);
      if (status !== "approved") throw new LarkApprovalError(status);
      validate();
      return { source: "manual" as const, reviewId: undefined, validate, markApplied() {} };
    };
    if (options.confirmWorkerRequest) {
      if (!worker || (input.operationKind === "command" && worker.workspace !== input.cwd))
        throw new LarkApprovalError("blocked");
      const source = taskSource(worker.sourceId);
      if (!source || source.sender_id !== input.senderId) throw new LarkApprovalError("failed");
      input = { ...input, messageId: worker.sourceId, originalMessage: source.content ?? "", cwd: worker.workspace };
      const original = options;
      const workerCurrent = () => {
        if (!store.db.open || original.signal.aborted || !original.stillCurrent?.()) return false;
        const live = taskOrchestration?.workerTurn(input.turnId);
        return approverId === approver && live?.sourceId === worker.sourceId && live.revision === worker.revision && live.workspace === worker.workspace;
      };
      options = { ...original, stillCurrent: workerCurrent, assertActive() {
        original.assertActive();
        if (!workerCurrent()) throw new LarkApprovalError("failed");
      } };
      // Only the job bound to this accepted input can use its turn approval. Extra
      // permission packages and independently protected operations keep their gates.
      const cached = wholeTasks.get(input.turnId);
      if (cached && cached.messageId !== worker.sourceId) wholeTasks.delete(input.turnId);
      const recovered = !worker.grant && !wholeTasks.has(input.turnId) ? workerDecision(input, approver) : undefined;
      if (recovered && !recovered.approved) throw new LarkApprovalError(recovered.status);
      const inherited = worker.grant ?? recovered?.source;
      if (inherited) {
        const validate = () => {
          options.assertActive();
          if (approverId !== approver || (inherited === "automatic" && store.setting("turnAutoApprovalEnabled", "false") !== "true"))
            throw new LarkApprovalError("failed");
        };
        const reason = workerApprovalReason(input, inherited);
        if (reason) return approveWorkerOnce(reason, validate);
        validate();
        return { source: inherited, reviewId: undefined, validate, markApplied() {} };
      }
      if (cached && !cached.settled) {
        // A new native request may replace a withdrawn request before the expiry sweep.
        for (const [id, pending] of pendingApprovals) {
          if (pending.planInput.turnId !== input.turnId || !pending.confirmWorkerRequest || !pending.wholeTask) continue;
          const active = await pending.confirmWorkerRequest();
          if (!active && pendingApprovals.get(id) === pending && wholeTasks.get(input.turnId) === cached) {
            settleApproval(id, "failed", "once", "原 Worker 请求已撤回。");
            wholeTasks.delete(input.turnId);
          }
          options.assertActive();
          break;
        }
      }
      // A sensitive first request can be approved on its own. It must never
      // seed a whole-turn grant or override an existing rejection.
      if (!wholeTasks.has(input.turnId)) {
        const reason = workerApprovalReason(input);
        if (reason) return approveWorkerOnce(reason, options.assertActive);
      }
    }
    const identity = wholeTaskIdentity(input, approver);
    let state = wholeTasks.get(input.turnId);
    if (state && state.identity !== identity) {
      if (state.senderId !== input.senderId || state.approverId !== approver || input.messageId <= state.messageId
        || !store.db.prepare(`SELECT 1 FROM lark_messages next JOIN lark_messages previous
          ON next.chat_id=previous.chat_id AND next.thread_id IS previous.thread_id
          LEFT JOIN lark_topic_engine_runs n ON n.lark_message_id=next.id
          LEFT JOIN lark_topic_engine_runs p ON p.lark_message_id=previous.id
          WHERE next.id=? AND previous.id=? AND COALESCE(n.turn_id,next.codex_turn_id)=? AND COALESCE(p.turn_id,previous.codex_turn_id)=?
            AND COALESCE(n.session_id,next.codex_session_id)=COALESCE(p.session_id,previous.codex_session_id)`)
          .get(input.messageId, state.messageId, input.turnId, input.turnId)) {
        throw new Error("本轮请求身份已变化，请在新一轮重新授权。");
      }
      state = undefined;
    }
    const additionalScope = () => supplementalReadScope(input) ?? "核对新操作与已批准的排查意图及只读边界";
    const createGrant = (supplement?: string, approvedIntent?: string): ScopeGrant => {
      const plan = currentApprovalPlan(store.db, input);
      // If the effect is not known, only the originating callback may use
      // this decision until the reviewer has explicitly confirmed a read.
      let reusable = !input.readOnlyWholeTask || hasWholeTurnReadScope(input);
      const allows = wholeTurnScope(input, supplement || !reusable ? undefined : plan, isReadOnlyTask(input));
      if (!allows(input)) throw new LarkApprovalError("blocked");
      const reviewed: TurnApprovalInput = { ...input, wholeTask: true, taskIntent: approvedIntent ?? wholeTaskIntent(input),
        ...(supplement && { supplementalRead: true, operationIntent: supplement }) };
      const stillCurrent = () => store.db.open && approverId === approver && wholeTasks.get(input.turnId) === state
        && !options.signal.aborted && (options.stillCurrent?.() ?? true)
        && currentApprovalPlan(store.db, input) === plan;
      const automaticReviewEnabled = () => store.setting("turnAutoApprovalEnabled", "false") === "true";
      const decision = Promise.resolve().then(async (): Promise<WholeTaskDecision> => {
        if (!stillCurrent()) return { approved: false, status: "failed" };
        const hasOriginalCard = input.retainedRequestId && store.db.prepare(
          "SELECT 1 FROM lark_retained_approval_links WHERE turn_id=? AND request_id=?").get(input.turnId, input.retainedRequestId);
        if (!hasOriginalCard && options.allowModelReview && automaticReviewEnabled()) {
          const result = await waitForTurnAuthorization(reviewLarkTurnAutoApproval(reviewed), options.signal);
          options.assertActive();
          if (!stillCurrent()) return { approved: false, status: "failed" };
          if (!supplement && result.taskIntent) reviewed.taskIntent = result.taskIntent;
          if (automaticReviewEnabled() && result.approved && result.scope === "turn") {
            reusable = true;
            return { approved: true, source: "automatic", reviewId: result.reviewId, taskIntent: reviewed.taskIntent };
          }
        }
        // An unverified effect cannot be presented as an established read-only
        // grant. A person can authorize this exact request without widening it.
        const once = !reusable;
        const manual = once ? { ...reviewed, wholeTask: false, supplementalRead: false,
          operationIntent: "当前操作的只读范围尚未核实，请核对本地审批记录，仅允许本次。" } : reviewed;
        const status = await awaitApproval({ messageId: input.messageId, turnId: input.turnId, operation: options.display,
          capabilityId: once ? options.capabilityId : wholeTaskApprovalCapabilityId },
          options.signal, manual, () => {}, stillCurrent, once, options.confirmWorkerRequest);
        return status === "approved" ? { approved: true, source: "manual", taskIntent: once ? undefined : reviewed.taskIntent } : { approved: false, status };
      });
      // Withdrawal of the first callback must not poison a later, live
      // request. Rejections and expiry still belong to the accepted input.
      const forgetFailed = () => {
        if (!state || wholeTasks.get(input.turnId) !== state) return;
        if (state.decision === decision) wholeTasks.delete(input.turnId);
        else state.supplements = state.supplements.filter(g => g.decision !== decision);
      };
      void decision.then(result => { if (!result.approved && result.status === "failed") forgetFailed(); }, forgetFailed);
      return { matches: allows, allows: (candidate, manual) => (reusable || candidate === input) && allows(candidate, manual), decision };
    };
    if (!state) {
      const restoredSupplement = input.retainedRequestId && store.db.prepare(
        "SELECT 1 FROM lark_retained_approval_links WHERE turn_id=? AND request_id=? AND policy_hash GLOB 'read-scope-v1:*'")
        .get(input.turnId, input.retainedRequestId);
      const supplement = restoredSupplement ? additionalScope() : undefined;
      if (restoredSupplement && !input.readOnlyWholeTask) throw new LarkApprovalError("blocked");
      state = { identity, messageId: input.messageId, senderId, approverId: approver,
        ...createGrant(supplement), limitedReadOnly: input.readOnlyWholeTask === true, cwd: input.cwd,
        supplements: [] };
      wholeTasks.set(input.turnId, state);
    }
    const assertCurrent = () => {
      options.assertActive();
      if (wholeTasks.get(input.turnId) !== state || approver !== approverId) throw new LarkApprovalError("failed");
    };
    let grant: ScopeGrant = state;
    // A resolved turn decision avoids another wait, model call or card.
    // Identity, protected writes, live policy and supplemental scopes are
    // still validated for every operation below.
    let result = state.settled ?? await waitForTurnAuthorization(state.decision, options.signal);
    state.settled = result;
    assertCurrent();
    if (!result.approved) throw new LarkApprovalError(result.status);
    if (state.limitedReadOnly && input.readOnlyWholeTask && !state.allows(input)) {
      if (requiresManualTurnApproval(input) || requiresSeparateWriteApproval(input)
        || result.source === "automatic" && store.setting("turnAutoApprovalEnabled", "false") !== "true")
        throw new LarkApprovalError("blocked");
      // Wait for an equivalent in-flight review. It may still turn into
      // a one-off card, in which case each distinct callback needs its own decision.
      const existing = state.supplements.find(g => g.allows(input) || !g.settled && g.matches(input));
      if (existing) {
        existing.settled ??= await waitForTurnAuthorization(existing.decision, options.signal);
        assertCurrent();
        if (!existing.settled.approved) throw new LarkApprovalError(existing.settled.status);
      }
      if (existing?.allows(input)) grant = existing;
      else {
        grant = createGrant(result.taskIntent ? additionalScope() : undefined, result.taskIntent);
        state.supplements.push(grant);
      }
      result = grant.settled ??= await waitForTurnAuthorization(grant.decision, options.signal);
    }
    const validate = () => {
      assertCurrent();
      if (!result.approved) throw new LarkApprovalError(result.status);
      if (result.source === "automatic") {
        if (store.setting("turnAutoApprovalEnabled", "false") !== "true") throw new LarkApprovalError("failed");
        // Ordinary reviews grant the active turn, not a list of operations.
        if (!state.limitedReadOnly && !input.readOnlyWholeTask) return;
      }
      const manual = result.source === "manual" && !turnOperationBoundary(input, "continuation");
      if (!grant.allows(input, manual))
        throw new LarkApprovalError("blocked");
    };
    if (!result.approved) throw new LarkApprovalError(result.status);
    if (worker) {
      const reason = workerApprovalReason(input, result.source);
      if (reason) return approveWorkerOnce(reason, assertCurrent);
    }
    validate();
    const { source, reviewId, taskIntent } = result;
    return { source, reviewId, validate, markApplied: () => {
      if (reviewId !== undefined) markTurnAutoApprovalApplied(reviewId, taskIntent);
    } };
  };
  const authorizeTurnOperation = async (input: TurnApprovalInput, options: {
    required: boolean; allowModelReview: boolean; explicitlyApproved?: boolean; capabilityId?: string; display: string;
    signal: AbortSignal; assertActive: () => void; stillCurrent?: () => boolean; sessionId?: string | null;
    exactManualOnly?: boolean; confirmActive?: () => Promise<boolean>;
    confirmWorkerRequest?: PendingApproval["confirmWorkerRequest"];
  }) => {
    const { signal, assertActive } = options;
    if (config.wholeTaskAutoApproval !== false && options.required && !options.explicitlyApproved && !options.exactManualOnly) {
      const whole = await authorizeWholeTask(input, options);
      return { legacyRevoked: () => false, validate() { whole.validate(); whole.markApplied(); } };
    }
    const hasLegacyGrant = () => !options.exactManualOnly && store.setting("turnAutoApprovalEnabled", "false") !== "true"
      && !currentApprovalPlan(store.db, input) && hasLarkManualTurnApproval(store.db,
        { turnId: input.turnId, threadId: options.sessionId, senderId: input.senderId, approverId });
    const legacyManualApproved = !options.explicitlyApproved && hasLegacyGrant();
    let approved = options.explicitlyApproved || legacyManualApproved;
    let authorization: { plan: ApprovalPlan | undefined; approver: string; automatic: boolean } | undefined;
    let reviewId: number | undefined;
    const recordGrant = (plan: ApprovalPlan | undefined, approver: string, automatic = false) => { authorization = { plan, approver, automatic }; };
    if (options.required && !approved && approverId && !options.exactManualOnly) {
      const grant = currentApprovalPlanGrant(store.db, input, approverId);
      if (grant && grant.reviewId === undefined) {
        approved = applyPlanAuthorization(store.db, input, grant.plan, approverId, [input]);
        if (approved) recordGrant(grant.plan, approverId);
      }
    }
    if (options.required && !approved && options.allowModelReview && !options.exactManualOnly && store.setting("turnAutoApprovalEnabled", "false") === "true") {
      const reviewerApprover = approverId;
      const decision = await waitForTurnAuthorization(reviewLarkTurnAutoApproval(input), signal);
      assertActive();
      if (!await (options.confirmActive ? options.confirmActive() : confirmTurn(input.messageId, input.turnId))) throw new Error("自动审核返回时原生会话已失效，操作未执行。");
      assertActive();
      // A recheck applies to its matching pending command, not an unrelated operation sharing the turn.
      approved = decision.approved && !decision.recheckedInput
        && store.setting("turnAutoApprovalEnabled", "false") === "true" && approverId === reviewerApprover
        && decision.reviewedPlan === currentApprovalPlan(store.db, input)
        && (!decision.plan || !!reviewerApprover && applyPlanAuthorization(store.db, input, decision.plan, reviewerApprover, [input], decision.reviewId));
      if (approved && reviewerApprover) recordGrant(decision.reviewedPlan, reviewerApprover, true);
      if (approved) reviewId = decision.reviewId;
    }
    if (options.required && !approved) {
      const status = await awaitApproval({ messageId: input.messageId, turnId: input.turnId,
        capabilityId: options.capabilityId, operation: options.display }, signal, input, recordGrant, options.stillCurrent, options.exactManualOnly, options.confirmWorkerRequest);
      if (status !== "approved") throw new LarkApprovalError(status);
    }
    return {
      legacyRevoked: () => legacyManualApproved && !hasLegacyGrant(),
      validate() {
        if (authorization && (authorization.approver !== approverId || authorization.plan !== currentApprovalPlan(store.db, input)
          || authorization.automatic && store.setting("turnAutoApprovalEnabled", "false") !== "true"))
          throw new Error("任务计划或审批身份已变化，操作未执行。");
        if (reviewId !== undefined) markTurnAutoApprovalApplied(reviewId);
      }
    };
  };
  const removeExternalNativeApprovalHandler = setExternalNativeApprovalHandler(async (messageId, turnId, operation, signal, stillCurrent, retainedRequestId) => {
    const source = store.db.prepare("SELECT sender_id, content, codex_session_id,reply_trigger,sender_type FROM lark_messages WHERE id=?").get(messageId) as
      { sender_id: string | null; content: string; codex_session_id: string | null; reply_trigger:string; sender_type:string } | undefined;
    const assist = source?.reply_trigger === "owner_mention";
    if (!source?.sender_id || !approverId || (!assist && isTrustedLarkSender(source.sender_id)) || !ownerAssistMayExecute(messageId)) return false;
    const permission = operation.text.startsWith("Request additional permissions");
    if (assist && permission) return false;
    const initialApprover = approverId;
    const assertActive = () => {
      if (!store.db.open || signal.aborted || !stillCurrent() || !confirmExternalLarkNativeTurn(messageId, turnId)
        || !liveTurn(messageId, turnId) || approverId !== initialApprover || (!assist && isTrustedLarkSender(source.sender_id)) || !ownerAssistMayExecute(messageId))
        throw new Error("ACP 审批上下文已失效。");
      const current = store.db.prepare("SELECT sender_id FROM lark_messages WHERE id=?").get(messageId) as { sender_id?: string } | undefined;
      if (current?.sender_id !== source.sender_id) throw new Error("ACP 审批发送人已变化。");
    };
    assertActive();
    const stickerToken = agyStickerContextToken(operation);
    if (stickerToken) {
      if (retainedRequestId) {
        const active = await confirmRetainedLarkMcpTurn(messageId, turnId, stickerToken);
        assertActive();
        return active;
      }
      const context = getLocalLarkMcpToolContext(stickerToken);
      return context?.larkMessageId === messageId && context.turnId === turnId;
    }
    const input: TurnApprovalInput = { messageId, turnId, senderId: source.sender_id, originalMessage: source.content ?? "",
      operation: operation.text, operationKind: "command", nativeEngineId: operation.engineId, cwd: operation.cwd, retainedRequestId };
    // Admission follows the task context for all engines and senders. The
    // shape of a command is evidence for reuse, never the admission criterion.
    const separateWrite = assist && requiresSeparateWriteApproval(input);
    if (assist && !separateWrite) {
      input.readOnlyWholeTask = true;
      input.assistSource = source.sender_type === "bot" ? "allowlisted-bot" : "member";
      input.operationIntent = supplementalReadScope(input)?.replace(/^补充只读范围：/, "");
    }
    // An in-flight decision also owns matching callbacks. They wait for the
    // same approval or rejection in authorizeWholeTask below.
    const activeTask = wholeTasks.get(turnId);
    const sameIntent = activeTask && !activeTask.limitedReadOnly && !assist
      && activeTask.identity === wholeTaskIdentity(input, initialApprover);
    const approval = await authorizeTurnOperation(input, { required: true, allowModelReview: true,
      display: operation.text, sessionId: source.codex_session_id, signal, assertActive, stillCurrent,
      exactManualOnly: permission || separateWrite || (assist && config.wholeTaskAutoApproval === false)
        || !!turnOperationBoundary(input, sameIntent ? "continuation" : "initial")
        || isProtectedTurnWrite(operation.text, operation.engineId, isReadOnlyTask(input)) });
    assertActive();
    if (approval.legacyRevoked()) return false;
    approval.validate();
    return true;
  });
  const expirePendingApprovals = () => {
    const rows = store.db.prepare("SELECT * FROM lark_capability_approvals WHERE status='pending'").all() as ReturnType<typeof store.approval>[];
    for (const row of rows) {
      if (!row) continue;
      const pending = pendingApprovals.get(row.id);
      if (!pending && row.turn_id && retainedApproval(row.id) && hasRetainedLarkBinding(row.lark_message_id, row.turn_id)
        && liveTurn(row.lark_message_id, row.turn_id) && approvalIdentityMatches(row) && row.approver_id === approverId) {
        if (Date.parse(row.expires_at) <= Date.now()) settleApproval(row.id, "expired");
        continue;
      }
      if (!pending || !approvalIsCurrent(row, pending))
        settleApproval(row.id, "failed", "once", "对应会话或审批等待已结束，操作未执行。");
      else if (Date.parse(row.expires_at) <= Date.now()) settleApproval(row.id, "expired");
      else {
        const source = store.db.prepare("SELECT sender_id FROM lark_messages WHERE id=?").get(row.lark_message_id) as { sender_id: string };
        if (!pending.exactManualOnly && !pending.wholeTask && !pending.plan && !pending.requiresPlan && hasLarkManualTurnApproval(store.db, { turnId: row.turn_id!, threadId: row.thread_id, senderId: source.sender_id, approverId })) settleApproval(row.id, "approved", "turn");
      }
    }

  };
  const decide = async (id: number, decision: "approve" | "approve-turn" | "reject", actorId?: string, messageId?: string) => {
    let row = store.approval(id);
    // Feishu can deliver the click before the sender returns its message ID.
    const receipt = pendingApprovals.get(id)?.receipt;
    if (receipt && actorId && actorId === row?.approver_id && !row.card_message_id) {
      await receipt.catch(() => {});
      if (!store.db.open || runtimeClosing.signal.aborted) return { ok: false };
      row = store.approval(id);
    }
    if (!row || row.status !== "pending" || (actorId && (actorId !== row.approver_id || messageId !== row.card_message_id))) return { ok: false };
    const retainedRequest = retainedApproval(id);
    const confirmWorkerRequest = pendingApprovals.get(id)?.confirmWorkerRequest;
    if (confirmWorkerRequest) {
      if (!await confirmWorkerRequest().catch(() => false)) {
        settleApproval(id, "failed", "once", "Worker 的审批请求已失效或无法核实，操作未执行。");
        return { ok: false };
      }
    } else if (retainedRequest && row.turn_id && hasRetainedLarkBinding(row.lark_message_id, row.turn_id)) {
      const deadline = Date.now() + 1_500;
      while (!pendingApprovals.has(id) && Date.now() < deadline && !runtimeClosing.signal.aborted) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (runtimeClosing.signal.aborted || !pendingApprovals.has(id)
        || !await confirmRetainedLarkRequest(row.lark_message_id, row.turn_id, retainedRequest)) return { ok: false };
    } else if (!await confirmTurn(row.lark_message_id, row.turn_id ?? "")) {
      settleApproval(id, "failed", "once", "无法确认原生会话仍在执行，操作未执行。"); return { ok: false };
    }
    const pending = pendingApprovals.get(id);
    if (!approvalIsCurrent(row, pending)) {
      settleApproval(id, "failed", "once", "对应会话或审批等待已结束，操作未执行。"); return { ok: false };
    }
    if (Date.parse(row.expires_at) <= Date.now()) { settleApproval(id, "expired"); return { ok: false }; }
    const ok = settleApproval(id, decision === "reject" ? "rejected" : "approved", decision === "approve-turn" ? "turn" : "once");
    if (ok && decision === "approve-turn") expirePendingApprovals();
    return { ok };
  };
  const clearLocalAuthorization = (turnId: string) => {
    wholeTasks.delete(turnId);
    for (const call of authorizations) if (call.turnId === turnId && !call.started) call.controller.abort();
  };
  const removeTurnListener = onLarkTurnEnded(store.db, clearLocalAuthorization);
  const removeDetachListener = onLarkNativeTurnDetached(store.db, clearLocalAuthorization);
  app.addHook("preClose", async () => {
    stopListener();
    await drainLarkIngress();
    runtimeClosing.abort();
    taskOrchestration?.close();
    pluginHost.pause();
    stopRetainedLarkRecovery();
    removeExternalNativeApprovalHandler();

    wholeTasks.clear();
    for (const call of authorizations) if (!call.started) call.controller.abort();
    for (const id of [...pendingApprovals.keys()]) settleApproval(id, "failed", "once", "服务已关闭，操作未执行。");
    while (activeCapabilityCalls > 0) await new Promise(resolve => setTimeout(resolve, 20));
    stopLarkCodexResponder();
    await taskOrchestration?.drain();
    await drainLarkDeliveries();
    await Promise.allSettled([...cardOperations]);
    await progress?.drain();
    stopProgressObserver();
    if (pluginHost.enabled("owner-assist")) await drainOwnerAssistNotifications();
    removeTurnListener();
    removeDetachListener();
  });
  const decideApprovalFromCard = (event: Record<string, unknown>) => {
    const action = capabilityApprovalAction(event);
    return action ? decide(action.id, action.decision, action.actorId, action.messageId) : Promise.resolve({ ok: false });
  };
  setAdditionalLarkApprovalHandler((event) => {
    if (!capabilityApprovalAction(event)) return false;
    void decideApprovalFromCard(event);
    return true;
  });
  startRetainedLarkRecovery();
  const invokeHost = async (capability: StoredCapability, input: unknown, context: Record<string, unknown>, contact?: OutreachContact): Promise<unknown> => {
    if (capability.id === "lark.chat.create") return requireManagedChats().create(input);
    if (capability.id === "lark.chat.list_managed") return requireManagedChats().list(input);
    if (capability.id === "lark.message.send") {
      const payload = input && typeof input === "object" ? input as { recipient?: unknown; text?: unknown } : {};
      const recipient = typeof payload.recipient === "string" ? payload.recipient.trim() : "";
      const message = typeof payload.text === "string" ? payload.text.trim() : "";
      if (!recipient || !message) throw new Error("recipient and text are required");
      if (!contact) throw new Error("Missing authorized Lark contact");
      const idempotencyKey = `lag-contact-${createHash("sha1").update(`${contact.open_id}:${message}`).digest("hex").slice(0, 24)}`;
      const sent = await (config.proactiveMessageSender ?? sendLarkTextMessage)(contact.open_id, message, idempotencyKey);
      if (!sent.ok) throw new Error(sent.error);
      if (sent.messageId) {
        try {
          recordOutboundLarkMessage({ messageId: sent.messageId, chatId: sent.chatId ?? contact.p2p_chat_id, chatType: "p2p", recipientId: contact.open_id, content: message, replyToMessageId: null, messageAt: sent.messageAt, messageType: sent.messageType, source: "proactive" });
        } catch (error) {
          app.log.error(`lark_outbound_record_failed source=proactive recipientId=${contact.open_id} platformMessageId=${sent.messageId} error=${error instanceof Error ? error.message : String(error)}`);
        }
      }
      else app.log.warn(`lark_outbound_record_skipped source=proactive recipientId=${contact.open_id} reason=missing_platform_message_id`);
      return { sent: true, recipient: contact.name, messageId: sent.messageId, _receipt: { status: sent.messageId ? "verified" : "executed", summary: sent.messageId ? `已向 ${contact.name} 发送飞书消息。` : `已向 ${contact.name} 提交飞书消息发送。`, evidence: sent.messageId ? [`message_id: ${sent.messageId}`] : [] } };
    }
    if (!config.hostBaseUrl) throw new Error("Host integration is not configured");
    const response = await postHostJson(`${config.hostBaseUrl.replace(/\/$/, "")}/api/lark-agent/capabilities/${encodeURIComponent(capability.id)}`, { input, context }, config.hostToken ? { authorization: `Bearer ${config.hostToken}` } : {});
    const body = response.body;
    if (!response.ok) throw new Error(body || `Host returned HTTP ${response.status}`);
    try { return JSON.parse(body); } catch { return body; }
  };
  const executeCapabilityInternal = async (id: string, input: unknown,
    context: { larkMessageId?: unknown; chatId?: unknown; trustScope?: unknown; turnId?: unknown; callId?: unknown; hostReceiptKey?: string },
    requestSignal?: AbortSignal, contextStillCurrent?: () => boolean,
    beforeExecution?: (signal: AbortSignal) => Promise<void>, confirmContext?: () => Promise<boolean>,
    workerContext = false): Promise<unknown> => {
    const capability = capabilities().find((entry) => entry.id === id);
    if (!capability) throw new Error("Capability is not registered");
    const larkMessageId = Number(context.larkMessageId);
    const message = Number.isInteger(larkMessageId) && typeof context.chatId === "string"
      ? store.db.prepare("SELECT chat_id, chat_type, sender_id, content, codex_session_id, codex_turn_id, codex_status, message_type, sender_type, direction, reply_trigger, listener_verified FROM lark_messages WHERE id=?").get(larkMessageId) as { chat_id?: string | null; chat_type?: string | null; sender_id?: string | null; content?: string; codex_session_id?: string | null; codex_turn_id?: string | null; codex_status?: string; message_type?: string; sender_type?: string; direction?: string; reply_trigger?: string; listener_verified: number } | undefined
      : undefined;
    if (!message || message.chat_id !== context.chatId) throw new Error("Invalid capability context");
    if (!ownerAssistMayExecute(larkMessageId)) throw new Error("Owner assistance has not accepted this request; publishing a draft does not authorize execution");
    if (message.chat_type === "group" && conversationConfig.groupPrivacyEnforced) throw new Error("群消息不能调用旧宿主能力；请使用群聊隐私单次审批。");
    const expectedScope = message.reply_trigger !== "owner_mention" && isTrustedLarkSender(message.sender_id) ? "trusted" : "untrusted";
    if (context.trustScope !== expectedScope) throw new Error("Capability trust scope does not match the current sender");
    const managedChat = isManagedChatCapability(id);
    const ownerCanManage = () => Boolean(contextStillCurrent?.() && approverId && message.sender_id === approverId
      && isTrustedLarkSender(message.sender_id) && message.sender_type === "user" && message.direction === "inbound"
      && message.listener_verified === 1 && message.chat_type === "p2p" && message.reply_trigger === "p2p");
    if (managedChat && !ownerCanManage()) throw new Error("建群工具仅限机器人所有者在飞书私聊中使用。");
    const turnId = typeof context.turnId === "string" && context.turnId ? context.turnId : message.codex_turn_id ?? `capability:${id}`;
    const confirmActive = confirmContext ?? (() => confirmTurn(larkMessageId, turnId));
    const turnStillLive = () => workerContext ? Boolean(contextStillCurrent?.()) : liveTurn(larkMessageId, turnId);
    const groupQuestion = id === groupAskCapability || id === groupReplyCapability;
    const questionThread = (() => {
      if (!groupQuestion || !message.codex_session_id || !contextStillCurrent) return;
      const external = store.db.prepare("SELECT engine_id FROM lark_topic_engine_runs WHERE lark_message_id=? AND turn_id=? AND session_id=?")
        .get(larkMessageId, turnId, message.codex_session_id) as { engine_id: string } | undefined;
      // ACP session IDs are opaque and only unique within their engine.
      if (external) return "acp:" + createHash("sha256").update(JSON.stringify([external.engine_id, message.codex_session_id])).digest("hex");
      if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(message.codex_session_id)) return message.codex_session_id;
    })();
    const questionApprover = approverId;
    const checkQuestionOrigin = () => {
      if (!agentMessaging || !questionTarget || id === groupAskCapability && (!questionApprover || approverId !== questionApprover)
        || groupPrivacy.enabled() || !contextStillCurrent?.() || !requestSignal || requestSignal.aborted || runtimeClosing.signal.aborted
        || !liveTurn(larkMessageId, turnId) || message.sender_type !== "user" || message.direction !== "inbound"
        || message.listener_verified !== 1 || !["p2p", "mention"].includes(message.reply_trigger ?? "")
        || !message.sender_id || !isTrustedLarkSender(message.sender_id) || !questionThread
        || message.chat_id === questionTarget.chatId) throw new Error("跨群提问仅限可信用户发起的原生飞书回合，且目标须与来源群不同、群隐私模式须关闭。");
    };
    if (groupQuestion) checkQuestionOrigin();
    const questionSource = () => ({ senderId: message.sender_id!, chatId: message.chat_id!, threadId: questionThread! });
    const capabilityInput = (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
    const questionText = typeof capabilityInput.text === "string" ? capabilityInput.text.trim() : "";
    if (id === groupAskCapability && (!questionText || questionText.length > 1000 || Object.keys(capabilityInput).length !== 1))
      throw new Error("请仅提供 1–1000 字的提问正文。");
    if (id === groupReplyCapability) {
      const { requestId, waitSeconds = 90 } = capabilityInput;
      if (typeof requestId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)
        || typeof waitSeconds !== "number" || !Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 90
        || Object.keys(capabilityInput).some(key => !["requestId", "waitSeconds"].includes(key)))
        throw new Error("请提供发送回执中的 requestId，等待时间须为 0–90 秒的整数。");
      const signal = AbortSignal.any([requestSignal!, runtimeClosing.signal]);
      if (beforeExecution) await beforeExecution(signal);
      if (!await confirmActive()) throw new Error("原回合已结束。");
      return agentMessaging!.readGroupReply(requestId, questionSource(), questionTarget!, waitSeconds, signal, () => {
        signal.throwIfAborted();
        checkQuestionOrigin();
      });
    }
    const checkOutreach = () => {
      if (id !== "lark.message.send" && id !== groupAskCapability) return;
      const sourceId = workerContext ? taskOrchestration?.workerRequestSource(turnId) : larkMessageId;
      if (!sourceId || !message.sender_id || !message.chat_id) throw new Error("无法确认本轮外联请求来源。");
      return authorizeOutreach(store.db, sourceId, message.chat_id, message.sender_id,
        id === groupAskCapability ? "group" : "direct", capabilityInput);
    };
    const outreach = checkOutreach();
    const encodedInput = JSON.stringify(input ?? null);
    const inputHash = createHash("sha256").update(encodedInput).digest("hex");
    const createdAt = new Date().toISOString();
    const inserted = store.db.prepare("INSERT OR IGNORE INTO lark_capability_invocations (lark_message_id, turn_id, capability_id, input_hash, status, created_at) VALUES (?, ?, ?, ?, 'running', ?)").run(larkMessageId, turnId, id, inputHash, createdAt);
    if (inserted.changes === 0) {
      const existing = store.db.prepare(`SELECT i.status, i.result_json, i.error, m.sender_id FROM lark_capability_invocations i
        LEFT JOIN lark_messages m ON m.id=i.lark_message_id WHERE i.turn_id=? AND i.capability_id=? AND i.input_hash=?`)
        .get(turnId, id, inputHash) as { status: string; result_json: string | null; error: string | null; sender_id: string | null };
      if (!message.sender_id || message.sender_id !== existing.sender_id) throw new Error("Capability invocation belongs to a different requester");
      if (existing.status === "completed") {
        if (beforeExecution && requestSignal) {
          requestSignal.throwIfAborted();
          await beforeExecution(requestSignal);
          if (requestSignal.aborted || !turnStillLive() || !contextStillCurrent?.() || managedChat && !ownerCanManage())
            throw new Error("MCP 审批对应回合已结束，未返回历史结果。");
        }
        if (id === "lark.chat.list_managed") return requireManagedChats().list(input);
        return JSON.parse(existing.result_json ?? "null");
      }
      if (existing.status === "failed" || existing.status === "unknown") throw new Error(existing.error ?? "Previous capability result is unconfirmed");
      throw new Error("The same capability invocation is already running in this turn");
    }
    const trustedConversation = expectedScope === "trusted" && message.reply_trigger !== "owner_mention";
    const approvalRequired = groupQuestion || !trustedConversation
      && (capability.risk === "external-write" || capability.risk === "local-write" && expectedScope !== "trusted");
    const call = { turnId, messageId: larkMessageId, controller: new AbortController(), started: false };
    authorizations.add(call);
    const signal = requestSignal ? AbortSignal.any([requestSignal, call.controller.signal]) : call.controller.signal;
    const cancelled = () => {
      if (!call.started && store.db.open) store.db.prepare("UPDATE lark_capability_invocations SET status='failed',error=?,finished_at=? WHERE turn_id=? AND capability_id=? AND input_hash=? AND status='running'")
        .run("授权等待已取消，操作未执行。", new Date().toISOString(), turnId, id, inputHash);
    };
    signal.addEventListener("abort", cancelled, { once: true });
    const assertActive = () => {
      if (groupQuestion) checkQuestionOrigin();
      if (managedChat && !ownerCanManage()) throw new Error("飞书建群工具的会话或所有者已变化。");
      if (!ownerAssistMayExecute(larkMessageId)) throw new Error("协同上下文或开关已变化，未放行新的操作。");
      if (signal.aborted || !turnStillLive() || contextStillCurrent && !contextStillCurrent())
        throw new Error("会话已结束、turn 已变化或调用已断开，未开始新的操作。");
      const current = store.db.prepare("SELECT sender_id,chat_id,codex_session_id FROM lark_messages WHERE id=?").get(larkMessageId) as { sender_id: string; chat_id: string; codex_session_id: string | null };
      if (current.sender_id !== message.sender_id || current.chat_id !== context.chatId || current.codex_session_id !== message.codex_session_id || (message.reply_trigger !== "owner_mention" && isTrustedLarkSender(current.sender_id) ? "trusted" : "untrusted") !== expectedScope)
        throw new Error("Capability identity changed while awaiting authorization");
    };
    const isOwnerMessageExempt = () => {
      if (id === "lark.message.send" && message.codex_status === "running" && message.codex_turn_id === turnId) {
        const payload = input as { recipient?: unknown; text?: unknown } | null;
        if (payload && typeof payload.recipient === "string" && typeof payload.text === "string") {
          const recipient = payload.recipient.trim();
          const matches = store.db.prepare(`SELECT DISTINCT contacts.open_id, contacts.name, contacts.is_activated, contacts.is_cross_tenant
            FROM contacts LEFT JOIN contact_aliases ON contact_aliases.open_id=contacts.open_id
            WHERE contacts.open_id=? OR contacts.name=? OR contact_aliases.alias=?`).all(recipient, recipient, recipient) as Array<{ open_id: string; name: string; is_activated: number; is_cross_tenant: number }>;
          const contact = matches.length === 1 ? matches[0] : undefined;
          const aliases = contact ? store.db.prepare("SELECT alias FROM contact_aliases WHERE open_id=?").all(contact.open_id) as Array<{ alias: string }> : [];
          return ownerMessageAllowed({
            enabled: store.setting("ownerMessageFastPathEnabled", "false") === "true",
            ownerId: store.setting("ownerMessageFastPathOwnerId", ""), approverId: approverId ?? "",
            senderId: message.sender_id ?? "", trusted: expectedScope === "trusted",
            chatType: message.chat_type ?? "", messageType: message.message_type ?? "",
            senderType: message.sender_type ?? "", direction: message.direction ?? "",
            originalText: message.content ?? "", recipient, text: payload.text,
            contact: { identities: contact ? [contact.open_id, contact.name, ...aliases.map((row) => row.alias)] : [],
              active: contact?.is_activated === 1, internal: contact?.is_cross_tenant === 0, unique: matches.length === 1 }
          });
        }
      }
      return false;
    };
    try {
      assertActive();
      const ownerMessageApproved = isOwnerMessageExempt();
      const approvalInput: TurnApprovalInput = { messageId: larkMessageId, turnId, senderId: message.sender_id ?? null,
        originalMessage: outreach?.request.content ?? message.content ?? "", operation: `${capability.id}: ${encodedInput}`, operationKind: "capability", cwd: workspaceRoot };
      // An explicit external-write plan still pins its targets and argument types.
      const declared = currentApprovalPlan(store.db, approvalInput);
      if (capability.risk === "external-write" && declared?.steps.some(step =>
        step.kind === "capability" && step.effect === "remote-write" && step.operation.startsWith(capability.id + ":"))
        && !planCoversOperation(declared, approvalInput)) throw new LarkApprovalError("blocked");
      const deploymentInScope=deploymentOperationMatchesTask(approvalTask(message.content ?? ""),approvalInput.operation);
      const approval = await authorizeTurnOperation(approvalInput, { required: approvalRequired, explicitlyApproved: ownerMessageApproved,
        allowModelReview: capability.risk === "local-write" || id === "forge.deploy.production" && deploymentInScope,
        capabilityId: id, display: groupQuestion
          ? `${capability.title}: ${JSON.stringify({ ...questionTarget!, text: questionText })}`
          : `${capability.title}: ${textResult(input)}`, signal, assertActive, exactManualOnly: groupQuestion || message.reply_trigger === "owner_mention",
        sessionId: message.codex_session_id, stillCurrent: contextStillCurrent,
        confirmActive, confirmWorkerRequest: workerContext ? confirmActive : undefined });
      const reviewApprover = approverId;
      const plan = currentApprovalPlan(store.db, approvalInput);
      const { hostReceiptKey, ...hostContext } = context;
      const durable = Boolean(forgeReceipts && hostReceiptKey && id.startsWith("forge.") && await forgeReceipts.supported());
      assertActive();
      if (!await confirmActive()) throw new Error("无法确认原生 turn 仍有效，未执行操作。");
      assertActive();
      if (beforeExecution) {
        await beforeExecution(signal);
        assertActive();
        if (!await confirmActive()) throw new Error("MCP 审批对应回合已结束，未执行操作。");
        assertActive();
      }
      if ((beforeExecution || durable) && (reviewApprover !== approverId || plan !== currentApprovalPlan(store.db, approvalInput)))
        throw new Error("MCP 审批身份或任务计划已变化，未执行操作。");
      if (approvalRequired && (ownerMessageApproved && !isOwnerMessageExempt() || approval.legacyRevoked()))
        throw new Error("MCP 授权条件已变化，未执行操作。");
      approval.validate();
      if (outreach) {
        const current = checkOutreach();
        if (current?.request.id !== outreach.request.id || current.contact?.open_id !== outreach.contact?.open_id)
          throw new Error("外联请求或收件人已变化，未发送。");
      }
      call.started = true;
      const hostResult = id === groupAskCapability
        ? await agentMessaging!.askGroup({ source: questionSource(), sourceCwd: workspaceRoot, target: questionTarget!,
          requestKey: createHash("sha256").update(JSON.stringify([larkMessageId, turnId, questionText])).digest("hex"),
          text: questionText, assertActive: () => { assertActive(); approval.validate(); } })
        : durable ? await forgeReceipts!.execute(id, turnId, inputHash, hostReceiptKey!, {
          input, context: { ...hostContext, senderId: message.sender_id, chatType: message.chat_type ?? null }
        }, signal)
        : await invokeHost(capability, input, { ...hostContext, senderId: message.sender_id, chatType: message.chat_type ?? null }, outreach?.contact);
      const result = ownerMessageApproved
        ? { ...(hostResult as Record<string, unknown>), _authorization: { mode: "explicit-owner-message", policyVersion: 1 } }
        : hostResult;
      store.db.prepare("UPDATE lark_capability_invocations SET status='completed', result_json=?, error=NULL, finished_at=? WHERE turn_id=? AND capability_id=? AND input_hash=?").run(JSON.stringify(result ?? null), new Date().toISOString(), turnId, id, inputHash);
      return result;
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      if (store.db.open) store.db.prepare("UPDATE lark_capability_invocations SET status='failed', error=?, finished_at=? WHERE turn_id=? AND capability_id=? AND input_hash=? AND host_request_id IS NULL").run(messageText, new Date().toISOString(), turnId, id, inputHash);
      throw error;
    } finally { signal.removeEventListener("abort", cancelled); authorizations.delete(call); }
  };
  const executeCapability = async (...args: Parameters<typeof executeCapabilityInternal>): Promise<unknown> => {
    activeCapabilityCalls++;
    try { return await executeCapabilityInternal(...args); }
    finally { activeCapabilityCalls--; }
  };
  let agentMessaging: AgentMessaging | undefined;
  const groupPrivacy = new GroupPrivacy(store, { ownerId: () => approverId ?? "", model: configuredLarkCodexModel,
    canChangeEnabled: () => !hasActiveLarkDeliveries() && !taskOrchestration?.sending && activeCapabilityCalls === 0 && larkExecutionStatus().activeTurns === 0
      && !store.db.prepare("SELECT 1 FROM lark_messages WHERE codex_status IN ('queued','running') LIMIT 1").get(),
    enabledChanged: enabled => { conversationConfig.groupPrivacyEnforced = enabled; },
    canDispatchOutreach: id => pluginHost.enabled("agent-outreach") &&
      (pluginHost.enabled("group-question") || !store.db.prepare("SELECT 1 FROM agent_group_questions WHERE outreachId=?").get(id)),
    approvedReceipt: (outreachId, messageId, chatId) => agentMessaging?.approvedGroupReceipt(outreachId, messageId, chatId),
    forward: (message, identity) => agentMessaging?.ingest(message, identity) ?? false });
  registerGroupPrivacyRoutes(app, groupPrivacy, pluginApiAuthorized);
  agentMessaging = pluginHost.mount("agent-outreach", () => mountOutreachPlugin({
    app, store, active: false, authorized: pluginApiAuthorized,
    options: { ownerId: () => approverId ?? "", cli: config.groupQuestionCli,
      groupReviewRequired: () => groupPrivacy.enabled(), queueGroup: input => groupPrivacy.propose(input) }
  }));
  if (questionTarget && agentMessaging) {
    const outreach = agentMessaging;
    const dispose = pluginHost.mount("group-question", () => mountGroupQuestionPlugin({ store, agentMessaging: outreach }));
    if (dispose) pluginHost.own(dispose);
  }
  for (const plugin of config.plugins ?? []) pluginHost.register(plugin);
  setExternalMessageHandler(event => groupPrivacy.ingestEvent(event), event => agentMessaging?.ingestEvent(event) ?? false);
  if (config.mode === "active") pluginHost.startup("agent-outreach", () => { agentMessaging?.start(); });
  app.addHook("onClose", async () => { setExternalMessageHandler(null); pluginHost.close(); });
  const personalInbox = pluginHost.mount("personal-inbox", () => mountPersonalInboxPlugin({
    app, store, active: false, authorized: pluginApiAuthorized,
    options: { ownerId: () => approverId ?? "", model: configuredLarkCodexModel,
      routeMessage: message => groupPrivacy.ingest(message, "user") || (agentMessaging?.ingest(message, "user") ?? false),
      botAssistClaimed: message => message.chatType === "group" && ownerMentionAssistSettings(message.chatId).effectiveEnabled
        && Boolean(store.db.prepare(`SELECT 1 FROM lark_owner_mention_assists a JOIN lark_messages m ON m.id=a.lark_message_id WHERE m.message_id=? AND a.owner_id=?`)
          .get(message.messageId,store.setting("personalInbox.ownerId",approverId ?? ""))) }
  }));
  if (config.mode === "active") pluginHost.startup("personal-inbox", () => { personalInbox?.start(); });
  if (pluginHost.enabled("owner-assist")) registerOwnerMentionAssistRoutes(app, pluginApiAuthorized);
  app.get("/v1/plugins", async (request, reply) => {
    if (!pluginApiAuthorized(request)) return reply.code(401).send({ error: "Runtime authorization required" });
    return { plugins: pluginHost.status() };
  });
  registerPersonaRoutes(app, authenticated, Boolean(config.runtimeToken));
  registerPersonRoutes(app, pluginApiAuthorized, configuredPersonEntityEnabled);
  const discoverCodexModels = cachedDiscovery(listLarkCodexModels);
  registerTopicExecutionRoutes(app, pluginApiAuthorized, configuredPersonEntityEnabled, discoverCodexModels);
  registerHostOutboundRoutes(app, store, authenticated, {
    sendDirect: config.proactiveMessageSender ?? sendLarkTextMessage,
    sendReply: config.textReplySender ?? sendLarkTextReply,
    record: recordOutboundLarkMessage
  });

  app.get("/v1/live", async () => ({ ok: true, pid: process.pid }));
  const runtimeHealth = async () => {
    const larkCli = await probeLarkCli();
    const listenerRunning = listener?.running() ?? false;
    const approvalListenerRunning = larkMessageWorkerStatus().approvalRunning;
    const listenersRequired = config.mode === "active" && process.env.LARK_AGENT_LISTEN !== "false" && store.setting("listenerEnabled", "true") === "true";
    const ok = larkCli.ok && (!listenersRequired || (listenerRunning && approvalListenerRunning));
    return { ok, mode: config.mode, pid: process.pid, node: process.execPath,
      listenerRunning, approvalListenerRunning, dependencies: { larkCli },
      activeTurns: larkExecutionStatus().activeTurns,
      activeOwnerAssists: activeOwnerAssistRequests(),
      activeTaskJobs: taskOrchestration?.activeJobCount() ?? 0,
      delivery: {
        pendingText: (store.db.prepare("SELECT count(*) AS count FROM lark_messages WHERE reply_status='pending' AND reply_delivery_text IS NOT NULL").get() as { count: number }).count,
        failedText: (store.db.prepare("SELECT count(*) AS count FROM lark_messages WHERE reply_status='failed' AND reply_delivery_text IS NOT NULL").get() as { count: number }).count
      },
      archivePending: (store.db.prepare("SELECT count(*) AS count FROM lark_codex_archive_queue WHERE attempts<5").get() as { count: number }).count,
      archiveFailed: (store.db.prepare("SELECT count(*) AS count FROM lark_codex_archive_queue WHERE attempts>=5").get() as { count: number }).count };
  };
  app.get("/v1/health", async (_request, reply) => {
    const health = await runtimeHealth();
    return reply.code(health.ok ? 200 : 503).send(health);
  });
  app.get("/v1/readiness", async (_request, reply) => {
    const health = await runtimeHealth();
    const larkAuth = health.dependencies.larkCli.ok ? await probeLarkAuth() : { ok: false, checkedAt: new Date().toISOString(), error: "CLI is unavailable" };
    const ok = health.ok && larkAuth.ok;
    return reply.code(ok ? 200 : 503).send({ ...health, ok, dependencies: { ...health.dependencies, larkAuth } });
  });
  app.get<{ Querystring: { probe?: string } }>("/v1/models", async (request, reply) => {
    try { return { models: await discoverCodexModels(request.query.probe === "1") }; }
    catch (error) {
      app.log.warn({ err: error }, "Unable to load Codex models");
      return reply.code(503).send({ error: "Codex model catalog is unavailable" });
    }
  });
  app.get("/v1/conversations", async () => store.db.prepare("SELECT * FROM lark_codex_sessions ORDER BY updated_at DESC LIMIT 200").all());
  app.get("/v1/contact-conversations/:contactId/sessions", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ code: "UNAUTHORIZED", message: "Unauthorized", traceId: request.id });
    const chatId = contactIdFromPath((request.params as { contactId: string }).contactId);
    if (!chatId) return reply.code(400).send({ code: "INVALID_CONTACT_ID", message: "Invalid contactId", traceId: request.id });
    return {
      active: store.db.prepare("SELECT session_key AS sessionKey, trust_scope AS trustScope, codex_session_id AS codexSessionId, created_at AS createdAt FROM lark_codex_sessions WHERE chat_id=? ORDER BY updated_at DESC").all(chatId),
      previous: store.db.prepare("SELECT id, session_key AS sessionKey, trust_scope AS trustScope, codex_session_id AS codexSessionId, reset_at AS resetAt FROM lark_codex_session_resets WHERE chat_id=? ORDER BY id DESC LIMIT 50").all(chatId)
    };
  });
  app.post("/v1/contact-conversations/:contactId/sessions/reset", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ code: "UNAUTHORIZED", message: "Unauthorized", traceId: request.id });
    const chatId = contactIdFromPath((request.params as { contactId: string }).contactId);
    const body = request.body as { sessionKey?: unknown; expectedSessionId?: unknown } | null;
    if (!chatId || typeof body?.sessionKey !== "string" || body.sessionKey.length > 300 || typeof body.expectedSessionId !== "string" || body.expectedSessionId.length > 100) {
      return reply.code(400).send({ code: "INVALID_SESSION_RESET", message: "Invalid session reset request", traceId: request.id });
    }
    if (larkExecutionStatus().activeTurns > 0) return reply.code(409).send({ code: "CODEX_TURN_ACTIVE", message: "Wait for the current Codex turn to finish", traceId: request.id });
    const result = store.db.transaction(() => {
      const session = store.db.prepare("SELECT session_key, chat_id, trust_scope, codex_session_id FROM lark_codex_sessions WHERE session_key=? AND chat_id=?")
        .get(body.sessionKey, chatId) as { session_key: string; chat_id: string; trust_scope: string; codex_session_id: string } | undefined;
      if (!session || session.codex_session_id !== body.expectedSessionId) return null;
      const resetAt = new Date().toISOString();
      store.db.prepare("INSERT INTO lark_codex_session_resets (session_key, chat_id, trust_scope, codex_session_id, reset_at) VALUES (?,?,?,?,?)")
        .run(session.session_key, session.chat_id, session.trust_scope, session.codex_session_id, resetAt);
      store.db.prepare("DELETE FROM lark_codex_sessions WHERE session_key=?").run(session.session_key);
      const binding = store.setting("acp.binding:" + session.session_key, "");
      if (binding.startsWith("topicExecutionSession:")) {
        store.db.prepare("DELETE FROM settings WHERE key=? AND value=?").run(binding,session.codex_session_id);
        store.db.prepare("DELETE FROM settings WHERE key=?").run("acp.binding:"+session.session_key);
        store.db.prepare("DELETE FROM lark_group_context_cursors WHERE chat_id=?").run(binding);
      }
      const cursorKey = session.session_key.slice(0, -`::${session.trust_scope}`.length);
      store.db.prepare("DELETE FROM lark_group_context_cursors WHERE chat_id=? AND trust_scope=?").run(cursorKey, session.trust_scope);
      return { sessionKey: session.session_key, oldSessionId: session.codex_session_id, resetAt };
    })();
    if (!result) return reply.code(409).send({ code: "SESSION_CHANGED", message: "Session changed; refresh before resetting", traceId: request.id });
    return result;
  });
  app.get("/v1/contact-conversations", async (request, reply) => {
    const query = request.query as { keyword?: unknown; limit?: unknown; offset?: unknown; chat_type?: unknown };
    if (query.chat_type !== undefined && query.chat_type !== "group" && query.chat_type !== "p2p") return reply.code(400).send({ code: "INVALID_CHAT_TYPE", message: "Invalid chat type", traceId: request.id });
    const chatType = query.chat_type === "group" ? "group" : "p2p";
    const namesRefreshing = chatType === "group" && config.mode === "active" ? groupNames.refresh() : false;
    const identity = chatType === "group" ? "chat_id" : "CASE WHEN direction='outbound' THEN recipient_id ELSE sender_id END";
    if (query.keyword !== undefined && (typeof query.keyword !== "string" || query.keyword.length > 200)) return reply.code(400).send({ code: "INVALID_KEYWORD", message: "Keyword must be a string up to 200 characters", traceId: request.id });
    const keyword = typeof query.keyword === "string" ? query.keyword.trim().toLowerCase() : "";
    const pattern = `%${keyword}%`;
    const limit = boundedLimit(query.limit, 50, 100);
    const offset = nonNegativeOffset(query.offset);
    if (limit === null) return reply.code(400).send({ code: "INVALID_LIMIT", message: "Limit must be a positive integer", traceId: request.id });
    if (offset === null) return reply.code(400).send({ code: "INVALID_OFFSET", message: "Offset must be a non-negative integer", traceId: request.id });
    const joins = "LEFT JOIN lark_contacts ON lark_contacts.open_id=summaries.contact_id LEFT JOIN settings group_names ON group_names.key='lark.chat.name:' || summaries.contact_id";
    const where = keyword ? "WHERE (lower(COALESCE(group_names.value, lark_contacts.name, '')) LIKE ? OR lower(summaries.contact_id) LIKE ? OR lower(COALESCE(summaries.chat_id, '')) LIKE ?)" : "";
    const values = keyword ? [pattern, pattern, pattern] : [];
    const summaryCte = `
      WITH p2p_messages AS (
        SELECT id, content, direction, chat_id,
          ${identity} AS contact_id,
          COALESCE(message_at, received_at, created_at) AS effective_message_at
        FROM lark_messages
        WHERE chat_type='${chatType}'
          AND ${identity} IS NOT NULL
      ), ranked AS (
        SELECT *,
          row_number() OVER (PARTITION BY contact_id ORDER BY effective_message_at DESC, id DESC) AS position,
          count(*) OVER (PARTITION BY contact_id) AS message_count,
          sum(CASE WHEN direction='outbound' THEN 0 ELSE 1 END) OVER (PARTITION BY contact_id) AS inbound_count,
          sum(CASE WHEN direction='outbound' THEN 1 ELSE 0 END) OVER (PARTITION BY contact_id) AS outbound_count
        FROM p2p_messages
      ), summaries AS (SELECT * FROM ranked WHERE position=1)
    `;
    const total = (store.db.prepare(`${summaryCte} SELECT count(*) AS total FROM summaries ${joins} ${where}`).get(...values) as { total: number }).total;
    const items = store.db.prepare(`
      ${summaryCte}
      SELECT summaries.contact_id AS contactId,
        '${chatType}' AS chatType, summaries.chat_id AS chatId,
        (SELECT json_group_array(codex_session_id) FROM (
          SELECT codex_session_id FROM lark_codex_sessions WHERE chat_id=summaries.chat_id
          UNION SELECT codex_session_id FROM lark_codex_session_resets WHERE chat_id=summaries.chat_id
        )) AS session_ids,
        COALESCE(group_names.value, lark_contacts.name, summaries.contact_id) AS contactName,
        summaries.effective_message_at AS lastMessageAt,
        substr(COALESCE(summaries.content, ''), 1, 160) AS lastMessagePreview,
        summaries.message_count AS messageCount,
        summaries.inbound_count AS inboundCount,
        summaries.outbound_count AS outboundCount
      FROM summaries
      ${joins}
      ${where}
      ORDER BY summaries.effective_message_at DESC, summaries.id DESC
      LIMIT ? OFFSET ?
    `).all(...values, limit, offset) as Array<Record<string, unknown>>;
    return { namesRefreshing, items: items.map(({ session_ids, ...item }) => ({ ...item, codexSessionIds: JSON.parse(String(session_ids ?? "[]")) })), pagination: { total, limit, offset, hasMore: offset + items.length < total } };
  });
  app.get("/v1/contact-conversations/:contactId/messages", async (request, reply) => {
    const contactId = contactIdFromPath((request.params as { contactId: string }).contactId);
    if (!contactId) return reply.code(400).send({ code: "INVALID_CONTACT_ID", message: "Invalid contactId", traceId: request.id });
    const query = request.query as { cursor?: unknown; limit?: unknown };
    const limit = boundedLimit(query.limit, 50, 100);
    if (limit === null) return reply.code(400).send({ code: "INVALID_LIMIT", message: "Limit must be a positive integer", traceId: request.id });
    if (query.cursor !== undefined && typeof query.cursor !== "string") return reply.code(400).send({ code: "INVALID_CURSOR", message: "Invalid message cursor", traceId: request.id });
    const cursor = query.cursor ? decodeMessageCursor(query.cursor) : null;
    if (query.cursor && !cursor) return reply.code(400).send({ code: "INVALID_CURSOR", message: "Invalid message cursor", traceId: request.id });
    const group = contactId.startsWith("oc_");
    const conditions = group
      ? ["lark_messages.chat_type='group'", "lark_messages.chat_id=?"]
      : ["lark_messages.chat_type='p2p'", "(lark_messages.sender_id=? OR lark_messages.recipient_id=?)"];
    const values: unknown[] = group ? [contactId] : [contactId, contactId];
    if (cursor) {
      conditions.push("(lark_messages.message_at < ? OR (lark_messages.message_at = ? AND lark_messages.id < ?))");
      values.push(cursor.messageAt, cursor.messageAt, cursor.id);
    }
    const rows = store.db.prepare(`
      SELECT ${messageSelectColumns}
      FROM lark_messages
      ${messageContactJoins}
      WHERE ${conditions.join(" AND ")}
      ORDER BY lark_messages.message_at DESC, lark_messages.id DESC
      LIMIT ?
    `).all(...values, limit + 1) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    const nextCursor = hasMore && last
      ? encodeMessageCursor({ messageAt: String(last.messageAt ?? last.message_at ?? last.received_at ?? last.created_at), id: Number(last.id) })
      : null;
    return { items, pagination: { limit, hasMore, nextCursor } };
  });
  app.get("/v1/messages", async (request) => {
    const query = request.query as { after_id?: string; include_ids?: string; chat_type?: string; sender_id?: string; chat_id?: string; status?: string; q?: string; limit?: string };
    const conditions: string[] = [];
    const values: unknown[] = [];
    const afterId = Number(query.after_id);
    const includeIds = (query.include_ids ?? "").split(",").map(Number).filter((value) => Number.isSafeInteger(value) && value > 0).slice(0, 100);
    if (Number.isSafeInteger(afterId) && afterId > 0) {
      if (includeIds.length > 0) { conditions.push(`(lark_messages.id > ? OR lark_messages.id IN (${includeIds.map(() => "?").join(",")}))`); values.push(afterId, ...includeIds); }
      else { conditions.push("lark_messages.id > ?"); values.push(afterId); }
    } else if (includeIds.length > 0) { conditions.push(`lark_messages.id IN (${includeIds.map(() => "?").join(",")})`); values.push(...includeIds); }
    if (query.chat_type === "group" || query.chat_type === "p2p") { conditions.push("lark_messages.chat_type = ?"); values.push(query.chat_type); }
    if (query.sender_id) { conditions.push("(lark_messages.sender_id = ? OR lark_messages.recipient_id = ?)"); values.push(query.sender_id, query.sender_id); }
    if (query.chat_id) { conditions.push("lark_messages.chat_id = ?"); values.push(query.chat_id); }
    if (query.status === "active") conditions.push("lark_messages.codex_status IN ('queued','running')");
    if (query.status === "answered") conditions.push("lark_messages.codex_status IN ('answered','no_reply')");
    if (query.status === "failed") conditions.push("lark_messages.codex_status IN ('failed','interrupted','timeout')");
    if (query.q?.trim()) { const pattern = `%${query.q.trim().toLowerCase()}%`; conditions.push("(lower(COALESCE(lark_messages.content,'')) LIKE ? OR lower(COALESCE(lark_messages.codex_reply,'')) LIKE ? OR lower(COALESCE(lark_messages.sender_id,'')) LIKE ? OR lower(COALESCE(lark_messages.recipient_id,'')) LIKE ? OR lower(COALESCE(sender_contacts.name,'')) LIKE ? OR lower(COALESCE(recipient_contacts.name,'')) LIKE ? OR lower(COALESCE(lark_messages.chat_id,'')) LIKE ?)"); values.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern); }
    const limit = Math.min(500, Math.max(1, Number(query.limit) || 150));
    return store.db.prepare(`
      SELECT ${messageSelectColumns}
      FROM lark_messages
      ${messageContactJoins}
      ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""}
      ORDER BY COALESCE(lark_messages.message_at, lark_messages.received_at) DESC, lark_messages.id DESC LIMIT ?
    `).all(...values, limit);
  });
  app.get("/v1/messages/filters", async () => ({
    senders: store.db.prepare(`SELECT COALESCE(lark_messages.sender_id, lark_messages.recipient_id) AS id, lark_contacts.name, lark_contacts.enterprise_email, lark_contacts.department, count(*) AS message_count, sum(CASE WHEN lark_messages.chat_type='group' THEN 1 ELSE 0 END) AS group_count, sum(CASE WHEN lark_messages.chat_type='p2p' THEN 1 ELSE 0 END) AS p2p_count FROM lark_messages LEFT JOIN lark_contacts ON lark_contacts.open_id=COALESCE(lark_messages.sender_id, lark_messages.recipient_id) WHERE COALESCE(lark_messages.sender_id, lark_messages.recipient_id) IS NOT NULL GROUP BY COALESCE(lark_messages.sender_id, lark_messages.recipient_id) ORDER BY message_count DESC`).all(),
    chats: store.db.prepare(`SELECT chat_id AS id, max(chat_type) AS chat_type, NULL AS name, count(*) AS message_count, max(COALESCE(message_at, received_at)) AS last_message_at FROM lark_messages WHERE chat_id IS NOT NULL GROUP BY chat_id ORDER BY last_message_at DESC`).all()
  }));
  app.get("/v1/messages/:id", async (request, reply) => { const id = Number((request.params as { id: string }).id); const row = store.db.prepare("SELECT lark_messages.*, sender_contacts.name AS sender_name, sender_contacts.enterprise_email AS sender_enterprise_email, sender_contacts.department AS sender_department, lark_messages.sender_type AS senderType, lark_messages.recipient_id AS recipientId, recipient_contacts.name AS recipientName, lark_messages.message_at AS messageAt, lark_messages.outbound_source AS outboundSource FROM lark_messages LEFT JOIN lark_contacts sender_contacts ON sender_contacts.open_id=lark_messages.sender_id LEFT JOIN lark_contacts recipient_contacts ON recipient_contacts.open_id=lark_messages.recipient_id WHERE lark_messages.id=?").get(id) as Record<string, unknown> | undefined; return row ? { ...row, executionConfigs: parseLarkExecutionConfigs(messageTaskFile(store, id, "execution-configs.jsonl")) } : reply.code(404).send({ error: "not found" }); });
  app.get("/v1/messages/:id/artifacts", async (request, reply) => {
    const id = Number((request.params as { id: string }).id);
    if (!store.db.prepare("SELECT 1 FROM lark_messages WHERE id=?").get(id)) return reply.code(404).send({ error: "not found" });
    const approvals = [
      ...store.db.prepare("SELECT * FROM lark_execution_approvals WHERE lark_message_id=?").all(id),
        ...store.db.prepare("SELECT id, lark_message_id, approver_id, capability_id AS request_method, operation, NULL AS cwd, capability_id AS reason, status, approval_scope, card_message_id, error AS card_error, created_at, expires_at, decided_at FROM lark_capability_approvals WHERE lark_message_id=?").all(id)
    ].sort((left, right) => Number((left as { id: number }).id) - Number((right as { id: number }).id));
    return { executionConfigs: parseLarkExecutionConfigs(messageTaskFile(store, id, "execution-configs.jsonl")), prompt: messageTaskFile(store, id, "prompt.md"), stdout: messageTaskFile(store, id, "codex.stdout.jsonl"), stderr: messageTaskFile(store, id, "codex.stderr.log"), launcher: messageTaskFile(store, id, "run-codex-lark.sh"), referencedImages: messageTaskFile(store, id, "referenced-images.json"), referencedFiles: messageTaskFile(store, id, "referenced-files.json"), imageDownloadError: messageTaskFile(store, id, "image-download-error.log"), fileDownloadError: messageTaskFile(store, id, "file-download-error.log"), trustedSender: messageTaskFile(store, id, "trusted-sender.json"), resumeSession: messageTaskFile(store, id, "resume-session.json"), outboundMedia: messageTaskFile(store, id, "outbound-media.json"), turnResult: messageTaskFile(store, id, "turn-result.json"), approvals, receipts: store.db.prepare("SELECT * FROM lark_execution_receipts WHERE lark_message_id=? ORDER BY id").all(id), deliveries: store.db.prepare("SELECT id, kind, status, attempts, last_error, sent_at, created_at FROM lark_delivery_outbox WHERE lark_message_id=? ORDER BY id").all(id), events: [] };
  });
  app.get("/v1/messages/:id/images", async (request, reply) => {
    const id = Number((request.params as { id: string }).id);
    if (!store.db.prepare("SELECT 1 FROM lark_messages WHERE id=?").get(id)) return reply.code(404).send({ error: "not found" });
    return messageImages(store, id);
  });
  app.get("/v1/messages/:id/files", async (request, reply) => {
    const id = Number((request.params as { id: string }).id);
    if (!store.db.prepare("SELECT 1 FROM lark_messages WHERE id=?").get(id)) return reply.code(404).send({ error: "not found" });
    return messageFiles(store, id);
  });
  app.get("/v1/approvals", async () => ({ appServer: store.db.prepare("SELECT * FROM lark_execution_approvals ORDER BY id DESC LIMIT 200").all(),
    capabilities: store.db.prepare("SELECT * FROM lark_capability_approvals ORDER BY id DESC LIMIT 200").all(),
    autoReviews: store.db.prepare(`SELECT id,lark_message_id,turn_id,requester_id,approver_id,task_type,target,cwd,source,decision,reason,
      matched_approval_id,model,usage_json,created_at,completed_at,applied_at,approval_scope FROM lark_turn_auto_reviews ORDER BY id DESC LIMIT 200`).all() }));
  registerApprovalHistoryRoutes(app, store, authenticated);
  app.get("/v1/contacts", async () => store.db.prepare("SELECT * FROM contacts ORDER BY name, open_id").all());
  app.post("/v1/contacts/sync", async () => syncLarkContactsFromCli());
  pluginHost.mount("stickers", () => mountStickerLibraryPlugin({ app, store, dataDirectory, authenticated, hasRuntimeToken: Boolean(config.runtimeToken) }));
  app.get("/v1/prompts", async () => { const custom = store.setting("prompt.larkAssistant", "").trim(); const defaultValue = defaultConfigurablePrompt("larkAssistant"); return { larkAssistant: custom || defaultValue, defaultLarkAssistant: defaultValue, customized: Boolean(custom) }; });
  app.route({
    method: ["GET", "PUT"],
    url: "/v1/approval-prompt",
    handler: async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!config.runtimeToken || !authenticated(request) || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip)) {
        return reply.code(403).send({ error: "local runtime token required" });
      }
      if (request.method === "PUT") {
        let value: unknown;
        try {
          value = strictSettingsObject(request.body, ["value"], "approval prompt").value;
          if (value !== null && (typeof value !== "string" || value.length > maxTurnAutoApprovalPromptChars)) {
            throw new Error("value must be null or a prompt up to 50000 characters");
          }
        } catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
        store.setSetting(turnAutoApprovalPromptSetting, typeof value === "string" ? value.trim() : "");
      }
      return configuredTurnAutoApprovalPrompt(store.db);
    }
  });
  app.put("/v1/prompts", async (request, reply) => {
    let payload: Record<string, unknown>;
    try {
      payload = strictSettingsObject(request.body, ["larkAssistant"], "prompts");
      if (typeof payload.larkAssistant !== "string" || payload.larkAssistant.length > 50_000) throw new Error("larkAssistant must be a prompt up to 50000 characters");
    } catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) }); }
    store.setSetting("prompt.larkAssistant", (payload.larkAssistant as string).trim());
    const custom = store.setting("prompt.larkAssistant", "").trim(); const defaultValue = defaultConfigurablePrompt("larkAssistant");
    return { larkAssistant: custom || defaultValue, defaultLarkAssistant: defaultValue, customized: Boolean(custom) };
  });
  for (const decision of ["approve", "approve-turn", "reject"] as const) app.post(`/v1/approvals/:id/${decision}`, async (request, reply) => {
    if (!config.runtimeToken || !authenticated(request)) return reply.code(401).send({ error: "runtime token required" });
    const result = await decide(Number((request.params as { id: string }).id), decision);
    return reply.code(result.ok ? 200 : 409).send(result);
  });
  app.post("/v1/messages", async (request, reply) => {
    if (!request.body || typeof request.body !== "object") return reply.code(400).send({ error: "invalid Lark event" });
    const event = request.body as Record<string, unknown>;
    if (!pluginApiAuthorized(request) && (config.mode === "active" || typeof event.chat_id === "string"
      && hasExternalExecutionRoute(event.chat_id, typeof event.thread_id === "string" ? event.thread_id : null))) {
      return reply.code(401).send({ error: "Runtime authorization required for ACP message injection" });
    }
    return ingestLarkEvent(event);
  });
  app.post("/v1/messages/:id/retry", async (request, reply) => {
    if (config.mode === "active" && !pluginApiAuthorized(request)) return reply.code(401).send({ error: "Runtime token required" });
    const id = Number((request.params as { id: string }).id);
    const message = store.db.prepare("SELECT id, codex_status, codex_dispatch_phase, chat_id, thread_id FROM lark_messages WHERE id=?").get(id) as { id: number; codex_status: string; codex_dispatch_phase: string | null; chat_id: string | null; thread_id: string | null } | undefined;
    if (!message) return reply.code(404).send({ error: "message not found" });
    if (message.codex_dispatch_phase === "needs_review") return reply.code(409).send({
      code: "LARK_EXECUTION_NEEDS_REVIEW", error: "原操作结果未确认，请先核对实际结果；不会重跑原消息。"
    });
    if (topicExecutionPreviouslyDispatched(id) || hasExternalExecutionRoute(message.chat_id, message.thread_id)) {
      return reply.code(409).send({ error: "An external engine requires a new message instead of replay" });
    }
    return enqueueLarkCodexReply(id) ? reply.code(202).send({ id, status: "queued" }) : reply.code(409).send({ error: `message status ${message.codex_status} cannot be retried` });
  });
  app.post("/v1/capabilities/register", async (request, reply) => {
    if (!config.runtimeToken || !authenticated(request)) return reply.code(401).send({ error: "runtime token required" });
    const payload = request.body as { capabilities?: Array<{ id: string; title: string; description: string; inputSchema: Record<string, unknown>; risk: string }> };
    const entries = payload?.capabilities;
    if (!Array.isArray(entries) || entries.length > 100 || !entries.every(entry => entry && typeof entry.id === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,159}$/.test(entry.id)
      && !entry.id.startsWith("lark.") && typeof entry.title === "string" && typeof entry.description === "string" && entry.inputSchema && typeof entry.inputSchema === "object" && !Array.isArray(entry.inputSchema)
      && ["read", "local-write", "external-write"].includes(entry.risk))) return reply.code(400).send({ error: "invalid capability registration or reserved builtin id" });
    store.registerCapabilities(entries); return { registered: entries.length };
  });
  const withToolConnection = async (request: FastifyRequest, reply: FastifyReply, callback: (signal: AbortSignal) => Promise<unknown>) => {
    const controller = new AbortController();
    const aborted = () => controller.abort();
    const closed = () => { if (!reply.raw.writableEnded) controller.abort(); };
    request.raw.once("aborted", aborted); reply.raw.once("close", closed);
    if (request.raw.aborted) controller.abort();
    try { return await callback(controller.signal); }
    catch (error) {
      if (error instanceof TaskCommandError)
        return reply.code(409).send({ error: JSON.stringify(error.diagnostic), diagnostic: error.diagnostic });
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error),
        ...(error instanceof LarkApprovalError ? { approvalStatus: error.status } : {}) });
    }
    finally { request.raw.off("aborted", aborted); reply.raw.off("close", closed); }
  };
  const capabilityRoute = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!config.runtimeToken || !authenticated(request)) return reply.code(401).send({ error: "runtime token required" });
    const payload = request.body as { input?: unknown; context?: Record<string, unknown> };
    return withToolConnection(request, reply, signal =>
      executeCapability((request.params as { id: string }).id, payload?.input ?? {}, { ...payload?.context, hostReceiptKey: undefined }, signal));
  };
  app.post("/v1/capabilities/:id/invoke", capabilityRoute);
  app.post("/v1/internal/capabilities/:id/execute", capabilityRoute);
  const retainedBearer = config.retainedEngineHost ? retainedForegroundMcpBearer(config.retainedEngineHost.token) : undefined;
  const retainedMcp = (request: FastifyRequest) => Boolean(retainedBearer && request.headers.authorization === `Bearer ${retainedBearer}`);
  const taskMcpBearer = config.retainedEngineHost ? retainedTaskMcpBearer(config.retainedEngineHost.token) : undefined;
  const taskMcp = (request: FastifyRequest) => Boolean(taskMcpBearer && request.headers.authorization === `Bearer ${taskMcpBearer}`)
    && ["127.0.0.1", "::1"].includes(request.ip);
  const localRetainedMcp = (request: FastifyRequest) => retainedMcp(request) && ["127.0.0.1", "::1"].includes(request.ip);
  const authenticatedMcp = (request: FastifyRequest) => (request.headers.authorization === `Bearer ${mcpToken}` || retainedMcp(request))
    && ["127.0.0.1", "::1"].includes(request.ip);
  app.get("/v1/internal/mcp/tools", async (request, reply) => {
    const isTaskMcp = taskMcp(request);
    if (!authenticatedMcp(request) && !isTaskMcp) return reply.code(403).send({ error: "local MCP token required" });
    if (isTaskMcp) {
      return { tools: listLarkMcpTools(Boolean(config.runtimeToken)).filter(tool => Boolean(larkMcpHostCapabilityId(tool.name))) };
    }
    return { tools: [...listLarkMcpTools(Boolean(config.runtimeToken)), ...(taskOrchestration ? [{
      name: "lark_task_orchestration", description: larkTaskDispatchGuidance + " " +
        "Dispatch records the goal, constraints, deliverables, resources and optional Worker (omit worker to use the configured default engine and model; set worker only when the user explicitly requests a specific engine/model); the existing skill controls worktree use. " +
        "Read list for the current revision before an update. Follow up with the original Worker; reserve rework for an explicit agent decision " +
        "within an unused preauthorized allowance. Only use accept or amend_review for the requester's explicit instruction. " +
        "The follow-up rule excludes uncertain tasks. Verify their status independently with read-only checks. Never replay them. " +
        "When the Worker alone will answer the user's request and there is no separate review, set delivery to worker_only. " +
        "After admission, finish the foreground without a public answer: the progress card shows the handoff and the Worker delivers. " +
        "For independent subtasks or reviews, omit delivery and continue your own analysis or synthesis. The runtime handles the dispatch receipt.",
      inputSchema: { type: "object", required: ["context_token", "input"], additionalProperties: false,
        properties: { context_token: { type: "string", pattern: "^[A-Za-z0-9_-]{32}$" }, input: taskInputSchema } }
    }] : [])] };
  });
  const mcpToolRoute = async (request: FastifyRequest, reply: FastifyReply) => {

    const isTaskMcp = taskMcp(request);
    if (!authenticatedMcp(request) && !isTaskMcp) return reply.code(403).send({ error: "local MCP token required" });
    const retained = retainedMcp(request);
    const payload = request.body as { tool?: unknown; contextToken?: unknown; input?: unknown; callId?: unknown; threadId?: unknown; turnId?: unknown } | null;
    const keys = ["tool", "contextToken", "input", "callId"];
    if (!payload || typeof payload.tool !== "string" || typeof payload.contextToken !== "string"
      || !/^[A-Za-z0-9_-]{32}$/.test(payload.contextToken) || !("input" in payload)
      || ("callId" in payload && (typeof payload.callId !== "string" || payload.callId.length > 200))
      || Object.keys(payload).some(key => !keys.includes(key))) {
      return reply.code(400).send({ error: "invalid MCP tool request" });
    }
    const token = payload.contextToken;
    if (!configuredPersonEntityEnabled() && payload.tool === personPreferenceToolName) {
      return reply.code(404).send({ error: "Person profiles are disabled" });
    }
    if (isTaskMcp && !larkMcpHostCapabilityId(payload.tool)) {
      return reply.code(403).send({ error: "后台 Worker 仅允许调用受控宿主能力工具。" });
    }
    const taskControlKey = config.retainedEngineHost?.token;
    const readCurrentContext = () => isTaskMcp
      ? (taskOrchestration && taskControlKey
        ? taskOrchestration.activeWorkerToolContext(token, (gen, id) => retainedTaskMcpContextToken(taskControlKey, gen, id))
        : undefined)
      : retained ? getRetainedLarkMcpToolContext(token)
      : getLocalLarkMcpToolContext(token);
    const context = retained ? await resolveRetainedLarkMcpToolContext(token) : readCurrentContext();
    if (!context || (!isTaskMcp && !liveTurn(context.larkMessageId, context.turnId))) return reply.code(409).send({ error: "当前回合的工具令牌不可用。" });
    const confirmContext = () => isTaskMcp
      ? (taskOrchestration && "jobId" in context && "generation" in context
        && typeof context.jobId === "string" && typeof context.generation === "string"
        ? taskOrchestration.confirmActiveWorkerJob(context.jobId, context.generation)
        : Promise.resolve(false))
      : retained ? confirmRetainedLarkMcpTurn(context.larkMessageId, context.turnId, token)
      : confirmTurn(context.larkMessageId, context.turnId);
    if (payload.tool === conversationExecutionToolName) {
      const parsed = conversationExecutionCommand.safeParse(payload.input);
      if (!parsed.success) return reply.code(400).send({ error: "无效的会话配置参数。" });
      const input = parsed.data, target = input.chatId ?? context.chatId;
      const allowed = () => {
        const live = readCurrentContext();
        if (config.mode !== "active" || runtimeClosing.signal.aborted || !approverId || context.senderId !== approverId
          || live?.larkMessageId !== context.larkMessageId || live.turnId !== context.turnId || live.chatId !== context.chatId
          || live.senderId !== approverId || live.trustScope !== "trusted" || !isTrustedLarkSender(approverId)) return false;
        return Boolean(store.db.prepare(`SELECT 1 FROM lark_messages WHERE id=? AND chat_id=? AND sender_id=?
          AND direction='inbound' AND sender_type='user' AND listener_verified=1 AND codex_status='running' AND codex_turn_id=?
          AND ((chat_type='p2p' AND reply_trigger='p2p') OR (chat_type='group' AND reply_trigger IN ('mention','topic') AND ?=1))`)
          .get(context.larkMessageId, context.chatId, approverId, context.turnId, Number(!groupPrivacy.enabled() && target === context.chatId)));
      };
      if (!allowed()) return reply.code(403).send({ error: "需要所有者的已验证飞书回合；跨会话配置请从所有者私聊发起。" });
      return withToolConnection(request, reply, async signal => {
        const confirmed = await confirmContext();
        if (signal.aborted || !confirmed || !allowed()) throw new Error("原请求已失效，未修改配置。");
        return runConversationExecutionCommand(input, target, false);
      });
    }
    if (payload.tool === topicEnrollmentToolName) {
      if (!larkBuiltinPluginEnabled(store.db, "native-topics")) return reply.code(404).send({ error: "话题原生会话插件已禁用。" });
      const parsed = topicEnrollmentCommand.safeParse(payload.input);
      if (!parsed.success) return reply.code(400).send({ error: "无效的话题续聊参数。" });
      const input = parsed.data;
      const readSource = () => {
        const live = readCurrentContext();
        if (config.mode !== "active" || runtimeClosing.signal.aborted || !approverId || context.senderId !== approverId
          || live?.larkMessageId !== context.larkMessageId || live.turnId !== context.turnId || live.chatId !== context.chatId
          || live.senderId !== approverId || live.trustScope !== "trusted" || !isTrustedLarkSender(approverId)
          || groupPrivacy.enabled()) return null;
        return store.db.prepare(`SELECT chat_id, chat_type, thread_id, sender_type, reply_trigger FROM lark_messages
          WHERE id=? AND chat_id=? AND sender_id=? AND direction='inbound' AND sender_type='user'
          AND listener_verified=1 AND codex_status='running' AND codex_turn_id=?
          AND chat_type='group' AND reply_trigger IN ('mention','topic')`)
          .get(context.larkMessageId, context.chatId, approverId, context.turnId) as TopicEnrollmentSource | undefined ?? null;
      };
      const source = readSource();
      if (!source) return reply.code(403).send({ error: "需要所有者在飞书群聊话题内的已验证回合。" });
      return withToolConnection(request, reply, async signal => {
        const confirmed = await confirmContext();
        const liveSource = readSource();
        if (signal.aborted || !confirmed || !liveSource) throw new Error("原请求已失效，未修改话题续聊状态。");
        return runTopicEnrollmentCommand(input, liveSource, false);
      });
    }
    if (payload.tool === approvalPlanToolName) {
      const result = submitLarkMcpApprovalPlan(context, payload.input);
      return result.success ? result : reply.code(409).send({ error: result.text });
    }
    if (payload.tool === approvalStatusToolName) {
      const result = readLarkMcpApprovalStatus(context, payload.input);
      return result.success ? result : reply.code(400).send({ error: result.text });
    }
    if (payload.tool === personPreferenceToolName) {
      const live = readCurrentContext();
      if (!live || live.larkMessageId !== context.larkMessageId || live.senderId !== context.senderId || live.chatId !== context.chatId) {
        return reply.code(409).send({ error: "当前回合上下文已变更，未更新个人偏好。" });
      }
      const msgRow = store.db.prepare("SELECT chat_type, sender_id FROM lark_messages WHERE id = ?")
        .get(context.larkMessageId) as { chat_type?: string | null; sender_id?: string | null } | undefined;
      const openId = msgRow?.sender_id ?? context.senderId;
      if (!openId) return reply.code(400).send({ error: "无法确定当前发送人身份。" });
      const result = applyExplicitPersonPreference(
        { openId, chatId: context.chatId, chatType: msgRow?.chat_type ?? null, messageId: context.larkMessageId },
        payload.input
      );
      return result.success ? { success: true, text: result.text } : reply.code(400).send({ error: result.text });
    }
    if (payload.tool === "lark_task_orchestration") {
      if (!taskOrchestration) return reply.code(404).send({ error: "Task orchestration is disabled" });
      return withToolConnection(request, reply, async requestSignal => {
        const input = taskCommand.safeParse(payload.input);
        if (!input.success) return reply.code(400).send({ error: "无效的任务参数。" });
        const parsed = input.data;
        const source = taskSource(context.larkMessageId);
        if (!source?.sender_id || source.sender_id !== context.senderId || source.chat_id !== context.chatId)
          throw new Error("Task source is no longer current");
        const origin: TaskOrigin = { messageId: context.larkMessageId, senderId: source.sender_id, chatId: source.chat_id,
          threadId: source.thread_id,
          trusted: isTrustedLarkSender(source.sender_id), policy: taskPolicy(source.sender_id), turnId: context.turnId };
        const current = () => {
          const live = readCurrentContext();
          return taskAllowed(origin) && live?.larkMessageId === origin.messageId && live.turnId === context.turnId
            && liveTurn(origin.messageId, context.turnId);
        };
        const run = async (signal: AbortSignal) => {
          const lifetime = AbortSignal.any([signal, runtimeClosing.signal]);
          const active = async () => !lifetime.aborted && current() && await confirmContext() && current();
          if (!taskAllowed(origin))
            throw new TaskCommandError({ reason: "task_access_denied", message: "当前会话无权使用任务委托。" });
          if (!await active()) throw new TaskCommandError({ reason: "turn_inactive", message: "原回合已失效。" });
          // A changed revision already makes this command ineligible at commit.
          // Invalidate its pending card at the next approval sweep instead of waiting ten minutes.
          const stillApplicable = () => current() && (!("expectedRevision" in parsed)
            || taskOrchestration.revisionCurrent(parsed.taskId, parsed.expectedRevision));
          let validateGrant: (() => void) | undefined;
          const result = await taskOrchestration.command(origin, parsed, async (intent, workspace) => {
            if (origin.trusted) return "approved";
            if (!approverId || !current()) return "failed";
            const approval = { messageId: origin.messageId, turnId: context.turnId, senderId: origin.senderId,
              originalMessage: source.content ?? "", operation: "Delegate task: " + intent, operationIntent: intent,
              operationKind: "capability", cwd: workspace ?? workspaceRoot } as const;
            const grant = wholeTasks.get(context.turnId);
            const matching = grant?.identity === wholeTaskIdentity(approval, approverId) ? grant : undefined;
            const shareable = matching && !matching.limitedReadOnly && matching.cwd === approval.cwd
              && !requiresManualTurnApproval(approval) && matching.allows(approval, true);
            if (parsed.action === "dispatch" && approval.cwd === workspaceRoot && (!grant || shareable)) {
              try {
                const whole = await authorizeWholeTask(approval, {
                  signal: lifetime, display: approval.operation, allowModelReview: true, stillCurrent: stillApplicable,
                  assertActive() { if (lifetime.aborted || !stillApplicable()) throw new LarkApprovalError("failed"); }
                });
                validateGrant = () => { whole.validate(); whole.markApplied(); };
                return { turnGrant: whole.source };
              } catch (error) {
                if (error instanceof LarkApprovalError && error.status !== "blocked") return error.status;
                throw error;
              }
            }
            const bindWorker = parsed.action === "dispatch" || parsed.action === "follow_up" && parsed.expandsScope;
            const reviewed: TurnApprovalInput = { ...approval, wholeTask: true };
            let inheritedSource: "manual" | "automatic" | undefined;
            if (bindWorker && matching) {
              const decision = await waitForTurnAuthorization(matching.decision, lifetime);
              if (!decision.approved) return decision.status;
              // Expanding the old Worker contract need not expand this message's grant.
              if (parsed.action === "follow_up" && shareable && decision.taskIntent) {
                const validateInherited = () => {
                  if (wholeTasks.get(context.turnId) !== matching || !stillApplicable()
                    || decision.source === "automatic" && store.setting("turnAutoApprovalEnabled", "false") !== "true")
                    throw new LarkApprovalError("failed");
                };
                validateInherited();
                validateGrant = validateInherited;
                inheritedSource = decision.source;
                reviewed.delegatedTurnIntent = decision.taskIntent;
              }
            }
            const review = await waitForTurnAuthorization(reviewLarkTurnAutoApproval(reviewed), lifetime);
            if (!await active() || !stillApplicable()) return "failed";
            validateGrant?.();
            if (review.approved && review.scope === "turn" && store.setting("turnAutoApprovalEnabled", "false") === "true") {
              if (inheritedSource) return { turnGrant: inheritedSource };
              validateGrant = () => {
                if (store.setting("turnAutoApprovalEnabled", "false") !== "true") throw new LarkApprovalError("failed");
                if (review.reviewId !== undefined) markTurnAutoApprovalApplied(review.reviewId, review.taskIntent);
              };
              return bindWorker ? { turnGrant: "automatic" as const } : "approved";
            }
            const outcome = await awaitApproval({ messageId: origin.messageId, turnId: context.turnId,
              capabilityId: "lark.task.orchestration", operation: approval.operation }, lifetime,
              { ...reviewed, taskIntent: review.taskIntent ?? wholeTaskIntent(approval) }, () => {}, stillApplicable);
            if (outcome === "approved" && bindWorker) return { turnGrant: "manual" as const };
            return outcome;
          }, async () => {
            if (!await active()) return false;
            validateGrant?.();
            return true;
          });
          return result;
        };
        const result = await run(requestSignal);
        return { success: true, text: JSON.stringify(result) };
      });
    }
    const capabilityId = config.runtimeToken ? larkMcpHostCapabilityId(payload.tool) : undefined;
    if (!capabilityId) return reply.code(404).send({ error: "MCP host capability unavailable" });
    const bound = context;
    const stillCurrent = () => {
      const live = readCurrentContext();
      return live?.turnId === bound.turnId && live.larkMessageId === bound.larkMessageId && live.senderId === bound.senderId
        && live.chatId === bound.chatId && live.trustScope === bound.trustScope;
    };
    const input = payload.input ?? {};
    const key = mcpApprovalKey(token, payload.tool, payload.input);
    const boundCall = { ...bound, callId: payload.callId ?? null, hostReceiptKey: key };
    return withToolConnection(request, reply, async signal => {
      const result = await executeCapability(capabilityId, input, boundCall, signal, stillCurrent, undefined, confirmContext, isTaskMcp);
      const visible = result && typeof result === "object" && !Array.isArray(result)
        ? Object.fromEntries(Object.entries(result).filter(([key]) => key !== "_receipt")) : result;
      return { success: true, text: JSON.stringify(visible ?? null) };
    });
  };
  app.post("/v1/internal/mcp/tools/call", mcpToolRoute);
  app.post("/v1/internal/mcp/tools/approve", (_, reply) => reply.code(403).send({ error: "ACP requests use live approval callbacks" }));
  app.post("/v1/internal/mcp/tools/receipt", async (request, reply) => {
    if (!authenticatedMcp(request) && !taskMcp(request)) return reply.code(403).send({ error: "local MCP token required" });
    const body = request.body as { tool?: unknown; contextToken?: unknown; input?: unknown } | null;
    if (!body || typeof body.tool !== "string" || typeof body.contextToken !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(body.contextToken)
      || !("input" in body) || Object.keys(body).some(k => !["tool", "contextToken", "input"].includes(k))) return reply.code(400).send({ error: "invalid receipt query" });
    if (!larkMcpHostCapabilityId(body.tool)?.startsWith("forge.")) return reply.code(404).send({ error: "receipt not found" });
    const receipt = await forgeReceipts?.read(mcpApprovalKey(body.contextToken, body.tool, body.input));
    if (!receipt && runtimeClosing.signal.aborted) return reply.code(503).send({ error: "runtime is restarting" });
    if (!receipt) return reply.code(404).send({ error: "receipt not found" });
    if (receipt.status === "running") return { status: "running" };
    if (receipt.status === "failed" || receipt.status === "unknown") return { status: receipt.status, error: receipt.error };
    const result: unknown = JSON.parse(receipt.result_json ?? "null");
    const visible = result && typeof result === "object" && !Array.isArray(result)
      ? Object.fromEntries(Object.entries(result).filter(([key]) => key !== "_receipt")) : result;
    return { status: "completed", text: JSON.stringify(visible ?? null) };
  });
  app.post("/v1/internal/owner-assist/decision", async (request, reply) => {
    if (!authenticatedMcp(request) && (request.headers.authorization !== `Bearer ${attachmentRuntimeToken}` || !["127.0.0.1", "::1"].includes(request.ip))) return reply.code(403).send({ error: "local runtime token required" });
    const payload = request.body as { contextToken?: unknown; input?: unknown } | null;
    if (!payload || Object.keys(payload).some(key => !["contextToken", "input"].includes(key)) || typeof payload.contextToken !== "string"
      || !/^[A-Za-z0-9_-]{32}$/.test(payload.contextToken) || !payload.input || typeof payload.input !== "object" || Array.isArray(payload.input)) return reply.code(400).send({ error: "invalid owner assistance MCP request" });
    const result = await runLarkOwnerAssistMcpTool(payload.contextToken, payload.input as Record<string, unknown>);
    return reply.code(result.success ? 200 : 409).send(result);
  });
  app.post("/v1/internal/attachments/register", async (request, reply) => {
    const retained = localRetainedMcp(request);
    if (!authenticatedMcp(request) && (request.headers.authorization !== `Bearer ${attachmentRuntimeToken}` || !["127.0.0.1", "::1"].includes(request.ip))) return reply.code(403).send({ error: "local runtime token required" });
    const payload = request.body as { contextToken?: unknown; input?: unknown } | null;
    if (!payload || Object.keys(payload).some(key => !["contextToken", "input"].includes(key))
      || typeof payload.contextToken !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(payload.contextToken)
      || !payload.input || typeof payload.input !== "object" || Array.isArray(payload.input)) return reply.code(400).send({ error: "invalid attachment MCP request" });
    const input = payload.input as Record<string, unknown>;
    const result = retained ? await runRetainedLarkMediaTool(payload.contextToken, "attach", input) : runLarkAttachmentMcpTool(payload.contextToken, input);
    return reply.code(result.success ? 200 : 409).send(result);
  });
  app.post("/v1/internal/stickers/:tool", async (request, reply) => {
    const external = authenticatedMcp(request);
    if (!external && !authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const tool = (request.params as { tool?: unknown }).tool;
    const payload = request.body as { contextToken?: unknown; input?: unknown };
    if ((tool !== "search" && tool !== "select") || typeof payload?.contextToken !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(payload.contextToken) || !payload.input || typeof payload.input !== "object" || Array.isArray(payload.input)) {
      return reply.code(400).send({ error: "invalid sticker MCP request" });
    }
    const input = payload.input as Record<string, unknown>;
    const result = localRetainedMcp(request) ? await runRetainedLarkMediaTool(payload.contextToken, tool === "search" ? "sticker_search" : "sticker_select", input)
      : runLarkStickerMcpTool(payload.contextToken, tool, input, external);
    return reply.code(result.success ? 200 : 409).send(result);
  });
  app.post("/v1/internal/history-images/:tool", async (request, reply) => {
    const retained = localRetainedMcp(request);
    if (!authenticatedMcp(request) && (!config.runtimeToken || !authenticated(request) || !["127.0.0.1", "::1"].includes(request.ip))) return reply.code(403).send({ error: "local runtime token required" });
    const tool = (request.params as { tool?: unknown }).tool;
    const payload = request.body as { contextToken?: unknown; input?: unknown } | null;
    if ((tool !== "search" && tool !== "open") || typeof payload?.contextToken !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(payload.contextToken)
      || !payload.input || typeof payload.input !== "object" || Array.isArray(payload.input)) return reply.code(400).send({ error: "invalid history image MCP request" });
    const input = payload.input as Record<string, unknown>;
    const result = retained ? await runRetainedLarkMediaTool(payload.contextToken, tool === "search" ? "history_search" : "history_open", input)
      : await runLarkHistoryImageMcpTool(payload.contextToken, tool, input);
    return reply.code(result.success ? 200 : 409).send(result);
  });
  app.get("/v1/events", async (request) => { const afterId = Number((request.query as { after_id?: string }).after_id) || 0; return { messages: store.db.prepare("SELECT id, message_id, chat_id, codex_status, reply_status, codex_last_heartbeat_at, codex_finished_at FROM lark_messages WHERE id>? ORDER BY id LIMIT 200").all(afterId), receipts: store.db.prepare("SELECT id, lark_message_id, turn_id, status, delivery_status, delivery_error, created_at, updated_at FROM lark_execution_receipts WHERE id>? ORDER BY id LIMIT 200").all(afterId), deliveries: store.db.prepare("SELECT id, lark_message_id, kind, status, attempts, next_attempt_at, last_error, sent_at, created_at FROM lark_delivery_outbox WHERE id>? ORDER BY id LIMIT 200").all(afterId) }; });
  const startListener = () => {
    if (store.setting("listenerEnabled", "true") !== "true") return listener;
    listener ??= { stop: stopLarkMessageWorker, running: () => larkMessageWorkerStatus().running };
    if (!listener.running() || !larkMessageWorkerStatus().approvalRunning) startLarkMessageWorker();
    return listener;
  };
  const stopListener = () => { listener?.stop(); listener = null; };
  const runtimeSettings = () => ({ groupSpontaneousReplyCooldownMs: groupSpontaneousReplyCooldownMs(), executionReceiptsEnabled: store.setting("executionReceiptsEnabled", "true") !== "false", codexModel: configuredLarkCodexModel(), reasoningEffort: configuredLarkCodexReasoningEffort(), stickerUsageMode: configuredLarkStickerUsageMode(), groupSpontaneousReplyRate: groupSpontaneousReplyRate(), listenerEnabled: store.setting("listenerEnabled", "true") === "true", repliesEnabled: store.setting("repliesEnabled", "true") === "true", interimRepliesEnabled: store.setting("interimRepliesEnabled", "true") === "true", groupMessageReactionEnabled: store.setting("groupMessageReactionEnabled", "false") === "true", groupMessageReactionEmoji: store.setting("groupMessageReactionEmoji", "THUMBSUP"), groupMessageReactionChatIds: groupMessageReactionChatIds(), groupSpontaneousRepliesEnabled: store.setting("groupSpontaneousRepliesEnabled", "false") === "true", groupSpontaneousChatIds: groupSpontaneousChatIds(), groupContextMessageLimit: Number(store.setting("groupContextMessageLimit", "50")), groupContextMaxChars: Number(store.setting("groupContextMaxChars", "6000")), acknowledgeReactionEmoji: store.setting("acknowledgeReactionEmoji", "EYESCLOSED"), trustedSenderIds: [...trustedSenderIds], approverId: approverId ?? "", listenerRunning: listener?.running() ?? false, approvalListenerRunning: larkMessageWorkerStatus().approvalRunning });
  const autoApprovalSettings = () => ({ turnAutoApprovalNotificationsEnabled: configuredTurnAutoApprovalNotificationsEnabled(store.db), turnAutoApprovalEnabled: store.setting("turnAutoApprovalEnabled", "false") === "true", turnAutoApprovalModel: configuredTurnAutoApprovalModel(store.db), turnAutoApprovalModelConfigurable: true, turnAutoApprovalDataSources: configuredTurnAutoApprovalDataSources(store.db) });
  const ownerMessageSettings = () => ({ ownerMessageFastPathEnabled: store.setting("ownerMessageFastPathEnabled", "false") === "true", ownerMessageFastPathOwnerId: store.setting("ownerMessageFastPathOwnerId", "") });
  const ownerAssistSettings = () => ({ ownerMentionAssistEnabled: pluginHost.enabled("owner-assist") && store.setting("ownerMentionAssistEnabled", "false") === "true", ownerMentionAssistOwnerId: store.setting("ownerMentionAssistOwnerId", ""), ownerMentionAssistBotIds: configuredOwnerMentionAssistBotIds() });
  const executionSettings = () => ({ workspaceRoot, trustedExecutionEnabled: configuredTrustedExecutionEnabled() });
  const allSettings = () => {
    const taskConcurrency = configuredTaskOrchestrationConcurrency();
    return { ...runtimeSettings(), ...autoApprovalSettings(), ...ownerMessageSettings(), ...ownerAssistSettings(),
      ...executionSettings(), topicNativeModeEnabled: topicNativeModeEnabled(), personEntityEnabled: configuredPersonEntityEnabled(),
      taskOrchestrationEnabled: Boolean(taskOrchestration), taskOrchestrationGlobalEnabled: taskOrchestrationGlobalEnabled(),
      taskOrchestrationMaxGlobalConcurrency: taskConcurrency.global,
      taskOrchestrationMaxPerEngineConcurrency: taskConcurrency.perEngine };
  };
  app.get("/v1/settings", async () => allSettings());
  app.patch("/v1/settings", async (request, reply) => {
    let payload: RuntimeSettingsPatch;
    try { payload = parseRuntimeSettingsPatch(request.body); }
    catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) }); }
    if (payload.turnAutoApprovalNotificationsEnabled !== undefined && (!config.runtimeToken || !authenticated(request))) return reply.code(401).send({ error: "Runtime token required for notification settings" });
    if ((payload.taskOrchestrationGlobalEnabled !== undefined
      || payload.taskOrchestrationMaxGlobalConcurrency !== undefined
      || payload.taskOrchestrationMaxPerEngineConcurrency !== undefined) && (!config.runtimeToken || !authenticated(request)))
      return reply.code(401).send({ error: "Runtime token required for task orchestration settings" });
    if (payload.taskOrchestrationMaxGlobalConcurrency !== undefined || payload.taskOrchestrationMaxPerEngineConcurrency !== undefined) {
      const currentConcurrency = configuredTaskOrchestrationConcurrency();
      const nextGlobal = payload.taskOrchestrationMaxGlobalConcurrency ?? currentConcurrency.global;
      const nextPerEngine = payload.taskOrchestrationMaxPerEngineConcurrency ?? currentConcurrency.perEngine;
      if (nextPerEngine > nextGlobal) {
        return reply.code(400).send({ error: "taskOrchestrationMaxPerEngineConcurrency cannot exceed taskOrchestrationMaxGlobalConcurrency" });
      }
    }
    if ((payload.ownerMentionAssistEnabled !== undefined || payload.ownerMentionAssistOwnerId !== undefined || payload.ownerMentionAssistBotIds !== undefined) && (!config.runtimeToken || !authenticated(request))) return reply.code(401).send({ error: "Runtime token required for owner assistance settings" });
    if (payload.personEntityEnabled !== undefined && (!config.runtimeToken || !authenticated(request))) return reply.code(401).send({ error: "Runtime token required for person profile settings" });
    const nextApproverId = payload.approverId ?? approverId ?? "";
    const nextTrustedSenderIds = payload.trustedSenderIds ?? [...trustedSenderIds];
    const nextWorkspaceRoot = payload.workspaceRoot ?? workspaceRoot;
    if (payload.ownerMentionAssistEnabled === true && !/^ou_[A-Za-z0-9]+$/.test((payload.ownerMentionAssistOwnerId ?? ownerAssistSettings().ownerMentionAssistOwnerId) || nextApproverId)) return reply.code(400).send({ error: "Configure an owner open_id before enabling group assistance" });
    if (payload.ownerMentionAssistOwnerId !== undefined && payload.ownerMentionAssistOwnerId !== ownerAssistSettings().ownerMentionAssistOwnerId
      && store.db.prepare("SELECT 1 FROM lark_messages WHERE reply_trigger='owner_mention' AND codex_status IN ('queued','running') LIMIT 1").get()) return reply.code(409).send({ error: "Wait for active owner assistance turns before changing the owner" });
    if (payload.ownerMessageFastPathEnabled === true && !nextApproverId) return reply.code(400).send({ error: "An owner approver must be configured before enabling the message exemption" });
    const executionChanged = nextWorkspaceRoot !== workspaceRoot
      || (payload.trustedExecutionEnabled !== undefined && payload.trustedExecutionEnabled !== configuredTrustedExecutionEnabled())
      || nextApproverId !== (approverId ?? "")
      || JSON.stringify([...nextTrustedSenderIds].sort()) !== JSON.stringify([...trustedSenderIds].sort());
    if (executionChanged && (activeCapabilityCalls > 0 || larkExecutionStatus().activeTurns > 0
      || store.db.prepare("SELECT 1 FROM lark_messages WHERE codex_status IN ('queued','running') LIMIT 1").get())) {
      return reply.code(409).send({ code: "CODEX_TURN_ACTIVE", error: "Wait for running and queued Codex tasks to finish before changing workspace or execution permissions" });
    }
    store.db.transaction(() => {
      if (nextWorkspaceRoot !== workspaceRoot) {
        const threads = store.db.prepare("SELECT codex_session_id FROM lark_codex_sessions").all() as Array<{ codex_session_id: string }>;
        for (const thread of threads) {
          const key = `codex.threadWorkspace:${thread.codex_session_id}`;
          if (!store.db.prepare("SELECT 1 FROM settings WHERE key=?").get(key)) store.setSetting(key, workspaceRoot);
        }
      }
      if (payload.topicNativeModeEnabled !== undefined && payload.topicNativeModeEnabled !== (store.setting("topicNativeModeEnabled", "false") === "true")) resetTopicNativeEnrollmentEpoch();
      for (const [key, value] of runtimeSettingEntries(payload)) store.setSetting(key, value);
      if (payload.ownerMessageFastPathEnabled === true) store.setSetting("ownerMessageFastPathOwnerId", nextApproverId);
      if (payload.executionReceiptsEnabled === false) suppressPendingLarkExecutionReceipts();
    })();
    workspaceRoot = nextWorkspaceRoot;
    conversationConfig.workspaceRoot = workspaceRoot;
    approverId = nextApproverId || undefined;
    trustedSenderIds.clear();
    nextTrustedSenderIds.forEach(id => trustedSenderIds.add(id));
    conversationConfig.larkExecutionApproverId = nextApproverId;
    conversationConfig.trustedLarkCodexSenderIds = [...trustedSenderIds];
    conversationConfig.personEntityEnabled = configuredPersonEntityEnabled();
    if (payload.personEntityEnabled === true && runPersonJobs()) anchorGroupDigestWatermark();
    if (pluginHost.enabled("owner-assist")) refreshOwnerAssistPolicies();
    if (payload.trustedSenderIds !== undefined) config.trustedSenderIds.splice(0, config.trustedSenderIds.length, ...trustedSenderIds);
    if (payload.listenerEnabled !== undefined) {
      try { if (payload.listenerEnabled) startListener(); else stopListener(); }
      catch (error) {
        request.log.error(error, "Settings saved, but listener update failed");
        return reply.code(500).send({ error: "Settings saved, but listener update failed", settings: allSettings() });
      }
    }
    return allSettings();
  });
  if (config.mode === "active" && process.env.LARK_AGENT_TEST_DATABASE !== "1") groupPrivacy.start();
  pluginHost.start();
  let lastPersonEvolutionTickMs = 0;
  let lastGroupDigestTickMs = 0;
  const tickPlugins = () => {
    pluginHost.tick();
    forgeReceipts?.tick();
    if (!runPersonJobs() || runtimeClosing.signal.aborted) return;
    const now = Date.now();
    if (now - lastPersonEvolutionTickMs >= 60_000) {
      lastPersonEvolutionTickMs = now;
      void tickPersonEvolution().catch(() => console.warn("person_evolution_tick_failed"));
    }
    if (now - lastGroupDigestTickMs >= 300_000) {
      lastGroupDigestTickMs = now;
      void tickPersonGroupDigest().catch(() => console.warn("person_group_digest_tick_failed"));
    }
  };
  return { app, store, decideApprovalFromCard, expireApprovals: expirePendingApprovals, recoverOrphanedRuns: reconcileOrphanedLarkCodexRuns, startListener,
    tickPlugins, stop: () => { runtimeClosing.abort(); pluginHost.close(); stopRetainedLarkRecovery(); stopListener(); setAdditionalLarkApprovalHandler(null); removeExternalNativeApprovalHandler(); wholeTasks.clear(); stopLarkCodexResponder(); stopProgressObserver(); removeTurnListener(); removeDetachListener(); store.close(); } };
}

if (process.argv[1]?.endsWith("index.ts")) {
  const port = Number(process.env.PORT ?? 4780);
  const retainedEngineHost = process.env.LARK_AGENT_ENGINE_HOST_SOCKET ? {
    socketPath: process.env.LARK_AGENT_ENGINE_HOST_SOCKET,
    token: process.env.LARK_AGENT_ENGINE_HOST_TOKEN ?? "",
    engineIds: (process.env.LARK_AGENT_ENGINE_HOST_ENGINES ?? "").split(",").map(id => id.trim()).filter(Boolean)
  } : undefined;
  delete process.env.LARK_AGENT_ENGINE_HOST_TOKEN;
  const executionEngines = configuredNativeAcpEngines(process.env, id =>
    console.warn("ACP engine is unavailable: check the configured launcher", id));
  const defaultId = process.env.LARK_AGENT_DEFAULT_EXECUTION_ENGINE;
  const runtime = createRuntime({ executionEngines, retainedEngineHost,
    defaultExecution: defaultId ? {engineId:defaultId,model:process.env.LARK_AGENT_DEFAULT_EXECUTION_MODEL || null} : undefined,
    personEntityEnabled: process.env.LARK_AGENT_PERSON_ENTITY_ENABLED === "1",
    taskOrchestrationEnabled: process.env.LARK_AGENT_TASK_ORCHESTRATION === "1",
    taskOrchestrationChatIds: (process.env.LARK_AGENT_TASK_ORCHESTRATION_CHAT_IDS ?? "").split(",").map(id => id.trim()).filter(Boolean),
    disabledBuiltinPlugins: (process.env.LARK_AGENT_DISABLED_PLUGINS ?? "").split(",").map(id => id.trim()).filter(Boolean),
    databasePath: process.env.LARK_AGENT_DATABASE ?? "./lark-agent.sqlite", mode: process.env.LARK_AGENT_MODE === "active" ? "active" : "shadow", trustedSenderIds: (process.env.LARK_AGENT_TRUSTED_SENDERS ?? "").split(",").filter(Boolean), approverId: process.env.LARK_AGENT_APPROVER_ID, workspaceRoot: process.env.LARK_AGENT_WORKSPACE_ROOT, hostBaseUrl: process.env.LARK_AGENT_HOST_URL, hostToken: process.env.LARK_AGENT_HOST_TOKEN, runtimeToken: process.env.LARK_AGENT_RUNTIME_TOKEN, host: "127.0.0.1", port });
  await runtime.app.listen({ host: "127.0.0.1", port });
  const recoveryLifetime = new AbortController();
  resumeQueuedLarkCodexReplies();
  const maintenance = setInterval(() => {
    runtime.expireApprovals();
    runtime.recoverOrphanedRuns();
    void Promise.all([retryPendingLarkTextReplies(), retryPendingLarkMediaReplies(), retryPendingLarkExecutionReceipts()])
      .catch(() => console.warn("lark_delivery_retry_failed"));
    if (!recoveryLifetime.signal.aborted) {
      resumeQueuedLarkCodexReplies();
      void inspectInterruptedLarkReplies(recoveryLifetime.signal).catch(() => console.warn("lark_reply_recovery_readback_failed"));
    }
    runtime.tickPlugins();
    void retryPendingAutoApprovalNotifications().catch((error) => console.warn(`Auto-approval notification retry failed: ${error instanceof Error ? error.message : String(error)}`));
}, 2_000).unref();
  if (process.env.LARK_AGENT_LISTEN !== "false") runtime.startListener();
  registerLarkSignalShutdown(runtime, () => { clearInterval(maintenance); recoveryLifetime.abort(); });
}
