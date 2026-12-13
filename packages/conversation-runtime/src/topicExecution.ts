import { randomUUID } from "node:crypto";
import { appSettingValue, config, configuredLarkCodexModel, conversationCodexModelSettings, db, setAppSettingValue, setConversationCodexModel, validLarkCodexModel, type LarkMessageRow } from "./context.js";
import { ExecutionEngineRegistry, adapterCapabilities, type EngineCatalogEntry, type ExecutionEngine, type ExecutionEngineRoute, type LarkExecutionPolicy } from "./executionEngines.js";

export type StoredTopicExecutionRoute = ExecutionEngineRoute & { bindingId: string; afterMessageId: number };
type StoredRoute = StoredTopicExecutionRoute;
export type ExternalExecutionRoute = StoredRoute & { conversation?: true };

let registry = new ExecutionEngineRegistry();
let bootDefaultExecution: ExecutionEngineRoute | undefined;
let defaultAfterMessageId = 0;

// DSH uses a compact JSON [provider, model] pair as its opaque selector value.
export const validExternalExecutionModel = (model: string) => model.length <= 120
  && /^(?:[A-Za-z0-9][A-Za-z0-9._:/@+~\[\]-]*|\["[A-Za-z0-9._:/@+~\[\]-]+","[A-Za-z0-9._:/@+~\[\]-]+"\])$/.test(model);

export function configureTopicExecutionEngines(engines: readonly ExecutionEngine[], globalDefault?: ExecutionEngineRoute): void {
  const next = new ExecutionEngineRegistry();
  for (const engine of engines) next.register(engine);
  registry = next;
  bootDefaultExecution = globalDefault?.engineId === "codex" ? undefined : globalDefault;
  defaultAfterMessageId = 0;
}

export function anchorDefaultExecutionRoute(): void {
  if (!db?.open) return;
  const active = activeDefaultExternalExecution();
  if (!active) return;
  // Capture before starting the listener or recovering queued work. Inherited
  // routing only handles new admissions, including after rollback or restart.
  defaultAfterMessageId = (db.prepare("SELECT MAX(id) AS id FROM lark_messages WHERE direction='inbound'")
    .get() as { id: number | null }).id ?? 0;
}

const routeKey = (chatId: string, threadId: string) => `topicExecution:${JSON.stringify([chatId, threadId])}`;
const conversationRouteKey = (chatId: string) => `conversation.execution:${chatId}`;
const pinCodexKey = (chatId: string) => `conversation.pinCodex:${chatId}`;
const defaultEngineKey = "execution.defaultEngine";
const defaultModelKey = "execution.defaultModel";
const defaultAfterKey = "execution.defaultAfterMessageId";
const approvalReviewerEngineKey = "execution.approvalReviewerEngine";
const approvalReviewerModelKey = "execution.approvalReviewerModel";
const personEvolutionEngineKey = "execution.personEvolutionEngine";
const personEvolutionModelKey = "execution.personEvolutionModel";
const taskWorkerEngineKey = "execution.taskWorkerEngine";
const taskWorkerModelKey = "execution.taskWorkerModel";
export const topicEngineSessionKey = (route: ExternalExecutionRoute, policy: LarkExecutionPolicy, threadId: string | null) =>
  `topicExecutionSession:${JSON.stringify([route.bindingId, policy.trustScope, policy.cwd, ...(route.conversation ? [threadId] : [])])}`;

function readRoute(key: string): StoredRoute | null {
  const value = appSettingValue(key);
  if (!value) return null;
  const data = JSON.parse(value) as StoredRoute;
  if (typeof data?.engineId !== "string" || typeof data.bindingId !== "string" || !Number.isSafeInteger(data.afterMessageId)
    || (data.model !== null && typeof data.model !== "string")) throw new Error("Invalid stored execution route");
  return data;
}

function activeDefaultExternalExecution(): (ExecutionEngineRoute & { afterMessageId: number }) | undefined {
  if (db?.open) {
    const storedEngine = appSettingValue(defaultEngineKey)?.trim() ?? "";
    if (storedEngine) {
      if (storedEngine === "codex") return undefined;
      const storedModel = appSettingValue(defaultModelKey)?.trim() || null;
      const after = Number(appSettingValue(defaultAfterKey) || "0");
      return { engineId: storedEngine, model: storedModel, afterMessageId: Number.isSafeInteger(after) ? after : 0 };
    }
  }
  return bootDefaultExecution ? { ...bootDefaultExecution, afterMessageId: defaultAfterMessageId } : undefined;
}

export function getGlobalDefaultExecutionRoute(): ExecutionEngineRoute {
  const external = activeDefaultExternalExecution();
  if (external) return { engineId: external.engineId, model: external.model };
  return { engineId: "codex", model: configuredLarkCodexModel() };
}

export function getApprovalReviewerExecutionRoute(): ExecutionEngineRoute {
  if (db?.open) {
    const storedEngine = appSettingValue(approvalReviewerEngineKey)?.trim() ?? "";
    const storedModel = appSettingValue(approvalReviewerModelKey)?.trim() || null;
    if (storedEngine) return { engineId: storedEngine, model: storedModel };
  }
  const envEngine = process.env.LARK_AGENT_APPROVAL_REVIEWER_ENGINE?.trim();
  const envModel = process.env.LARK_AGENT_APPROVAL_REVIEWER_MODEL?.trim() || null;
  if (envEngine) return { engineId: envEngine, model: envModel };
  return { engineId: "codex", model: appSettingValue("turnAutoApprovalModel")?.trim() || "gpt-6.1-sol" };
}

export function getPersonEvolutionExecutionRoute(): ExecutionEngineRoute {
  if (db?.open) {
    const storedEngine = appSettingValue(personEvolutionEngineKey)?.trim() ?? "";
    const storedModel = appSettingValue(personEvolutionModelKey)?.trim() || null;
    if (storedEngine) return { engineId: storedEngine, model: storedModel };
  }
  const envEngine = process.env.LARK_AGENT_PERSON_EVOLUTION_ENGINE?.trim();
  const envModel = process.env.LARK_AGENT_PERSON_EVOLUTION_MODEL?.trim() || null;
  if (envEngine) return { engineId: envEngine, model: envModel };
  const inherited = getGlobalDefaultExecutionRoute();
  if (inherited.engineId !== "codex") {
    const engine = registry.resolve(inherited);
    if (engine && adapterCapabilities(engine).structuredOutput) return inherited;
  }
  return { engineId: "codex", model: configuredLarkCodexModel() };
}

export function getTaskWorkerExecutionRoute(): ExecutionEngineRoute {
  if (db?.open) {
    const storedEngine = appSettingValue(taskWorkerEngineKey)?.trim() ?? "";
    const storedModel = appSettingValue(taskWorkerModelKey)?.trim() || null;
    if (storedEngine) return { engineId: storedEngine, model: storedModel };
  }
  const envEngine = process.env.LARK_AGENT_TASK_WORKER_ENGINE?.trim();
  const envModel = process.env.LARK_AGENT_TASK_WORKER_MODEL?.trim() || null;
  if (envEngine) return { engineId: envEngine, model: envModel };
  return { engineId: "codex", model: null };
}

export function updateGlobalDefaultExecutionRoute(route: ExecutionEngineRoute): "ok" | "unavailable" | "invalid" {
  if (route.engineId !== "codex" && !registry.resolve(route)) return "unavailable";
  if (route.model !== null && (route.engineId === "codex" ? !validLarkCodexModel(route.model) : !validExternalExecutionModel(route.model))) {
    return "invalid";
  }
  const latest = (db.prepare("SELECT MAX(id) AS id FROM lark_messages WHERE direction='inbound'").get() as { id: number | null }).id ?? 0;
  db.transaction(() => {
    const activeChats = db.prepare(`SELECT DISTINCT chat_id FROM lark_messages
      WHERE chat_type IN ('group','p2p') AND codex_status IN ('queued','running')
        AND group_model_snapshot IS NULL AND chat_id IS NOT NULL`).all() as Array<{ chat_id: string }>;
    const pin = db.prepare(`UPDATE lark_messages SET group_model_snapshot=? WHERE chat_id=?
      AND chat_type IN ('group','p2p') AND codex_status IN ('queued','running') AND group_model_snapshot IS NULL`);
    for (const { chat_id } of activeChats) {
      const snapshot: GroupSnapshot = {
        route: externalConversationRoute(chat_id),
        codexModel: conversationCodexModelSettings(chat_id).effectiveModel
      };
      pin.run(JSON.stringify(snapshot), chat_id);
    }
    setAppSettingValue(defaultEngineKey, route.engineId);
    setAppSettingValue(defaultModelKey, route.model ?? "");
    setAppSettingValue(defaultAfterKey, String(latest));
    if (route.engineId === "codex" && route.model) {
      setAppSettingValue("codexModel", route.model);
    }
  })();
  defaultAfterMessageId = latest;
  return "ok";
}

export function updateApprovalReviewerExecutionRoute(route: ExecutionEngineRoute): "ok" | "unavailable" | "unsupported" | "invalid" {
  if (route.engineId !== "codex") {
    const engine = registry.resolve(route);
    if (!engine) return "unavailable";
    if (!adapterCapabilities(engine).structuredOutput) return "unsupported";
  }
  if (route.model !== null && (route.engineId === "codex" ? !validLarkCodexModel(route.model) : !validExternalExecutionModel(route.model))) {
    return "invalid";
  }
  db.transaction(() => {
    setAppSettingValue(approvalReviewerEngineKey, route.engineId);
    setAppSettingValue(approvalReviewerModelKey, route.model ?? "");
    if (route.engineId === "codex" && route.model) {
      setAppSettingValue("turnAutoApprovalModel", route.model);
    }
  })();
  return "ok";
}

export function updatePersonEvolutionExecutionRoute(route: ExecutionEngineRoute): "ok" | "unavailable" | "unsupported" | "invalid" {
  if (route.engineId !== "codex") {
    const engine = registry.resolve(route);
    if (!engine) return "unavailable";
    if (!adapterCapabilities(engine).structuredOutput) return "unsupported";
  }
  if (route.model !== null && (route.engineId === "codex" ? !validLarkCodexModel(route.model) : !validExternalExecutionModel(route.model))) {
    return "invalid";
  }
  db.transaction(() => {
    setAppSettingValue(personEvolutionEngineKey, route.engineId);
    setAppSettingValue(personEvolutionModelKey, route.model ?? "");
  })();
  return "ok";
}

export function updateTaskWorkerExecutionRoute(route: ExecutionEngineRoute): "ok" | "unavailable" | "invalid" {
  if (route.engineId !== "codex" && !registry.resolve(route)) return "unavailable";
  if (route.model !== null && (route.engineId === "codex" ? !validLarkCodexModel(route.model) : !validExternalExecutionModel(route.model))) {
    return "invalid";
  }
  db.transaction(() => {
    setAppSettingValue(taskWorkerEngineKey, route.engineId);
    setAppSettingValue(taskWorkerModelKey, route.model ?? "");
  })();
  return "ok";
}

export function resolveRegisteredExecutionEngine(route: ExecutionEngineRoute): ExecutionEngine | undefined {
  return registry.resolve(route);
}

export function listRegisteredEngineCatalog(): EngineCatalogEntry[] {
  return registry.inspect();
}

export function listRegisteredEngines(): ExecutionEngine[] {
  return registry.entries();
}

export function topicExecutionRoute(chatId: string | null, threadId: string | null): StoredRoute | null {
  return chatId && threadId ? readRoute(routeKey(chatId, threadId)) : null;
}

function conversationExecutionRoute(chatId: string | null): StoredRoute | null {
  return chatId ? readRoute(conversationRouteKey(chatId)) : null;
}

function externalConversationRoute(chatId: string | null): StoredRoute | null {
  if (!chatId) return null;
  const stored = conversationExecutionRoute(chatId);
  if (stored) return stored;
  const fallback = activeDefaultExternalExecution();
  if (!fallback || conversationCodexModelSettings(chatId).override || appSettingValue(pinCodexKey(chatId)) === "true") return null;
  return {
    engineId: fallback.engineId,
    model: fallback.model,
    bindingId: JSON.stringify(["default", chatId, fallback.engineId, fallback.model]),
    afterMessageId: fallback.afterMessageId
  };
}

const selection = (route: ExecutionEngineRoute | null) =>
  route ? { engineId: route.engineId, model: route.model } : null;
const available = (route: ExecutionEngineRoute) => route.engineId === "codex" || Boolean(registry.resolve(route));

export function getConversationExecutionSettings(chatId: string) {
  const external = selection(conversationExecutionRoute(chatId));
  const codexModel = conversationCodexModelSettings(chatId);
  const pinnedCodex = Boolean(chatId && appSettingValue(pinCodexKey(chatId)) === "true");
  const override = external ?? (codexModel.override || pinnedCodex ? { engineId: "codex", model: codexModel.override } : null);
  const defaultExternal = activeDefaultExternalExecution();
  const effective = override?.engineId === "codex"
    ? { engineId: "codex", model: override.model ?? codexModel.globalModel }
    : override
      ?? (defaultExternal ? { engineId: defaultExternal.engineId, model: defaultExternal.model } : { engineId: "codex", model: codexModel.effectiveModel });
  return { override, effective, available: available(effective), engines: registry.list(), codexModel };
}

export function getTopicExecutionSettings(chatId: string, threadId: string) {
  const override = selection(topicExecutionRoute(chatId, threadId));
  const inherited = getConversationExecutionSettings(chatId).effective;
  const effective = override?.engineId === "codex"
    ? { engineId: "codex", model: conversationCodexModelSettings(chatId).effectiveModel }
    : override ?? inherited;
  return {
    override, effective, inherited,
    available: available(effective),
    engines: registry.list()
  };
}

function saveRoute(key: string, previous: StoredRoute | null, route: ExecutionEngineRoute | null, afterMessageId: number): void {
  const reuse = previous && previous.engineId === route?.engineId && (previous.model === null) === (route.model === null);
  setAppSettingValue(key, route ? JSON.stringify({
    ...route, bindingId: reuse ? previous.bindingId : randomUUID(), afterMessageId
  }) : "");
}

export function updateConversationExecutionSettings(chatId: string, route: ExecutionEngineRoute | null) {
  return changeConversationRoute(chatId, route, false);
}

export function selectConversationRouteForNewMessages(chatId: string, route: ExecutionEngineRoute | null) {
  return changeConversationRoute(chatId, route, true);
}

/** @deprecated Use selectConversationRouteForNewMessages for groups and private chats. */
export const selectGroupModelForNewMessages = selectConversationRouteForNewMessages;

type GroupSnapshot = { route: StoredRoute | null; codexModel: string };
function pinnedGroupSettings(row?: Pick<LarkMessageRow, "id" | "chat_type">): GroupSnapshot | null {
  if (!db?.open || !row || !["group", "p2p"].includes(row.chat_type ?? "") || !Number.isSafeInteger(row.id)) return null;
  // A switch can arrive while an async dispatch still holds an older row object.
  const value = db.prepare("SELECT group_model_snapshot FROM lark_messages WHERE id=?").pluck().get(row.id);
  return typeof value === "string" ? JSON.parse(value) as GroupSnapshot : null;
}

export function codexModelForMessage(row?: LarkMessageRow): string {
  return pinnedGroupSettings(row)?.codexModel ?? conversationCodexModelSettings(row?.chat_id).effectiveModel;
}

function changeConversationRoute(chatId: string, route: ExecutionEngineRoute | null, pinActive: boolean): "ok" | "busy" | "unavailable" | "missing" {
  const latest = db.prepare("SELECT MAX(id) AS id FROM lark_messages WHERE chat_id=? AND chat_type IN ('group','p2p') AND direction='inbound'")
    .get(chatId) as { id: number | null };
  if (latest.id === null && !db.prepare("SELECT 1 FROM lark_managed_chats WHERE chat_id=?").get(chatId)) return "missing";
  const external = route?.engineId !== "codex" ? route : null;
  const previous = conversationExecutionRoute(chatId);
  if (external && !available(external)) return "unavailable";
  if (external && previous?.engineId === external.engineId && previous.model === external.model) return "ok";
  const wasPinnedCodex = appSettingValue(pinCodexKey(chatId)) === "true";
  if (!previous && !external && !wasPinnedCodex && !activeDefaultExternalExecution() && conversationCodexModelSettings(chatId).override === (route?.model ?? null)) return "ok";
  if (!pinActive && (previous || external || externalConversationRoute(chatId) || !route && activeDefaultExternalExecution())
    && db.prepare("SELECT 1 FROM lark_messages WHERE chat_id=? AND codex_status IN ('queued','running') LIMIT 1").get(chatId)) return "busy";
  db.transaction(() => {
    if (pinActive) {
      const snapshot: GroupSnapshot = { route: externalConversationRoute(chatId), codexModel: conversationCodexModelSettings(chatId).effectiveModel };
      db.prepare(`UPDATE lark_messages SET group_model_snapshot=? WHERE chat_id=? AND chat_type IN ('group','p2p')
        AND codex_status IN ('queued','running') AND group_model_snapshot IS NULL`).run(JSON.stringify(snapshot), chatId);
    }
    if (external) {
      // Each engine keeps its own native conversation when switching away and back.
      const bindingId = JSON.stringify(["conversation", chatId, external.engineId, external.model === null]);
      setAppSettingValue(conversationRouteKey(chatId), JSON.stringify({ ...external, bindingId, afterMessageId: latest.id ?? 0 }));
      if (wasPinnedCodex) setAppSettingValue(pinCodexKey(chatId), "");
    } else {
      if (previous) setAppSettingValue(conversationRouteKey(chatId), "");
      // Older runtimes ignore this marker and continue to route the chat to Codex.
      if (route?.engineId === "codex" && route.model === null) setAppSettingValue(pinCodexKey(chatId), "true");
      else if (wasPinnedCodex) setAppSettingValue(pinCodexKey(chatId), "");
      setConversationCodexModel(chatId, route?.model ?? null);
    }
  })();
  return "ok";
}

export function updateTopicExecutionSettings(chatId: string, threadId: string, route: ExecutionEngineRoute | null): "ok" | "busy" | "unavailable" | "missing" {
  const latest = db.prepare("SELECT MAX(id) AS id FROM lark_messages WHERE chat_type='group' AND chat_id=? AND thread_id=? AND direction='inbound'")
    .get(chatId, threadId) as { id: number | null };
  if (!latest.id) return "missing";
  if (route && !available(route)) return "unavailable";
  const previous = topicExecutionRoute(chatId, threadId);
  if (previous?.engineId === route?.engineId && previous?.model === route?.model) return "ok";
  if (db.prepare("SELECT 1 FROM lark_messages WHERE chat_id=? AND thread_id=? AND codex_status IN ('queued','running') LIMIT 1").get(chatId, threadId)) return "busy";
  saveRoute(routeKey(chatId, threadId), previous, route, latest.id);
  return "ok";
}

export function hasExternalExecutionRoute(chatId: string | null, threadId: string | null): boolean {
  const topic = topicExecutionRoute(chatId, threadId);
  if (topic) return topic.engineId !== "codex";
  return Boolean(externalConversationRoute(chatId));
}

export function externalExecutionForMessage(message: LarkMessageRow): ExternalExecutionRoute | null {
  if (message.sender_type !== "user") return null;
  if (message.chat_type === "group") {
    if (config.groupPrivacyEnforced || !["mention", "topic"].includes(message.reply_trigger)) return null;
    const topic = topicExecutionRoute(message.chat_id, message.thread_id);
    if (topic) return topic.engineId === "codex" ? null : topic;
  } else if (message.chat_type !== "p2p" || message.reply_trigger !== "p2p") return null;
  const pinned = pinnedGroupSettings(message);
  const route = pinned ? pinned.route : externalConversationRoute(message.chat_id);
  return route ? { ...route, conversation: true } : null;
}

export function resolveTopicExecutionEngine(route: ExecutionEngineRoute): ExecutionEngine | undefined { return registry.resolve(route); }
export function loadTopicExecutionSession(key: string): string | null {
  return appSettingValue(key) || null;
}
export function saveTopicExecutionSession(key: string, sessionId: string): void {
  setAppSettingValue(key, sessionId);
}
export function topicExecutionPreviouslyDispatched(id: number): boolean {
  return Boolean(db.prepare("SELECT 1 FROM lark_topic_engine_runs WHERE lark_message_id=?").get(id));
}
export function recordTopicExecution(messageId: number, route: ExecutionEngineRoute, sessionId?: string, turnId?: string): void {
  db.prepare(`INSERT INTO lark_topic_engine_runs(lark_message_id,engine_id,model,session_id,turn_id) VALUES (?,?,?,?,?)
    ON CONFLICT(lark_message_id) DO UPDATE SET session_id=excluded.session_id,turn_id=excluded.turn_id`).run(messageId, route.engineId, route.model, sessionId ?? null, turnId ?? null);
}
