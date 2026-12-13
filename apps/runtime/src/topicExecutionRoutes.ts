import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  cancelExternalTopicTurns,
  codexEngineCatalogEntry,
  configuredLarkCodexModel,
  getApprovalReviewerExecutionRoute,
  getConversationExecutionSettings,
  getGlobalDefaultExecutionRoute,
  getPersonEvolutionExecutionRoute,
  getTaskWorkerExecutionRoute,
  getTopicExecutionSettings,
  larkCodexAppServerStatus,
  listLarkCodexModels,
  listRegisteredEngineCatalog,
  listRegisteredEngines,
  updateApprovalReviewerExecutionRoute,
  updateConversationExecutionSettings,
  updateGlobalDefaultExecutionRoute,
  updatePersonEvolutionExecutionRoute,
  updateTaskWorkerExecutionRoute,
  updateTopicExecutionSettings,
  validExternalExecutionModel,
  validLarkCodexModel,
  type EngineCatalogEntry,
  type EngineProbeResult,
  type ExecutionEngineRoute
} from "@lark-agent/conversation-runtime";

function validRouteSelection(value: unknown): value is ExecutionEngineRoute {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as { engineId?: unknown; model?: unknown };
  const keys = Object.keys(candidate);
  if (keys.length !== 2 || !keys.includes("engineId") || !keys.includes("model")) return false;
  if (typeof candidate.engineId !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(candidate.engineId)) return false;
  if (candidate.model !== null && (typeof candidate.model !== "string" || (candidate.engineId === "codex"
    ? !validLarkCodexModel(candidate.model) : !validExternalExecutionModel(candidate.model)))) {
    return false;
  }
  return true;
}

// Scope the cache to one runtime. Never cache the user's current route or defaults.
export function cachedDiscovery<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  let cached: { value: T; expires: number } | undefined;
  return (force = false) => {
    if (pending) return pending;
    if (!force && cached && cached.expires > Date.now()) return Promise.resolve(cached.value);
    cached = undefined;
    pending = load().then(value => {
      cached = { value, expires: Date.now() + 60_000 };
      return value;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}

function withModels(entry: EngineCatalogEntry, result: EngineProbeResult) {
  const valid = entry.id === "codex" ? validLarkCodexModel : validExternalExecutionModel;
  const options = new Map<string, string>();
  for (const { id, displayName } of result.modelOptions ?? []) {
    if (typeof id === "string" && valid(id)) options.set(id, typeof displayName === "string" ? displayName.trim().slice(0, 200) || id : id);
  }
  const modelDiscovery = !result.ok ? "unavailable" : result.discoveryFailed ? "failed" : options.size ? "ready" : "empty";
  // Configured ACP IDs supplement discovery. Codex only needs a fallback if listing failed or was empty.
  const hints = entry.id === "codex" && options.size ? [] : entry.models;
  for (const id of [...(result.models ?? []), ...hints]) {
    if (valid(id) && !options.has(id)) options.set(id, id);
  }
  const { ok, version, detail } = result;
  return {
    ...entry, available: ok, modelDiscovery, models: [...options.keys()],
    modelOptions: Array.from(options, ([id, displayName]) => ({ id, displayName })),
    probe: { ok, version: version?.slice(0, 80), detail: detail?.slice(0, 400) }
  };
}

function engineDiscovery(codexModels: (force: boolean) => ReturnType<typeof listLarkCodexModels>) {
  const probes = new Map<string, (force: boolean) => Promise<EngineProbeResult>>();
  return async (force: boolean) => {
    const status = larkCodexAppServerStatus();
    const codex = codexEngineCatalogEntry({
      models: [configuredLarkCodexModel()], available: true,
      detail: status.running ? `App Server running (${status.activeTurns} active)` : "App Server on-demand"
    });
    const registered = new Map(listRegisteredEngines().map(engine => [engine.descriptor.id, engine]));
    return Promise.all([codex, ...listRegisteredEngineCatalog()].map(async entry => {
      try {
        if (entry.id === "codex") return withModels(entry, { ok: true, modelOptions: await codexModels(force) });
        const engine = registered.get(entry.id);
        if (!engine?.probe) return withModels(entry, { ok: entry.available });
        let probe = probes.get(entry.id);
        if (!probe) {
          probe = cachedDiscovery(() => engine.probe!(AbortSignal.timeout(12_000)));
          probes.set(entry.id, probe);
        }
        return withModels(entry, await probe(force));
      } catch {
        return withModels(entry, { ok: entry.available, discoveryFailed: true, detail: "Model discovery failed" });
      }
    }));
  };
}

function buildEnginesSnapshot(engines: EngineCatalogEntry[], personEntityEnabled: boolean) {
  return {
    defaults: {
      conversation: getGlobalDefaultExecutionRoute(),
      taskWorker: getTaskWorkerExecutionRoute(),
      approvalReviewer: getApprovalReviewerExecutionRoute(),
      ...(personEntityEnabled ? { personEvolution: getPersonEvolutionExecutionRoute() } : {})
    },
    engines
  };
}

export function registerTopicExecutionRoutes(
  app: FastifyInstance,
  authorized: (request: FastifyRequest) => boolean,
  personEntityEnabled: boolean | (() => boolean),
  codexModels = cachedDiscovery(listLarkCodexModels)
) {
  const discover = engineDiscovery(codexModels);
  const isPersonEntityEnabled = () => (typeof personEntityEnabled === "function" ? personEntityEnabled() : personEntityEnabled);
  const base = "/v1/chats/:chatId/topics/:threadId/execution";
  const valid = ({ chatId, threadId }: { chatId: string; threadId?: string }) =>
    /^oc_[a-z0-9_-]{1,196}$/i.test(chatId ?? "") && (threadId === undefined || /^[a-z0-9_-]{1,200}$/i.test(threadId));

  app.get("/v1/engines", async (request, reply) => {
    if (!authorized(request)) return reply.code(401).send({ error: "Runtime authorization required" });
    const query = request.query as { probe?: string } | undefined;
    return buildEnginesSnapshot(await discover(query?.probe === "1" || query?.probe === "true"), isPersonEntityEnabled());
  });

  app.put("/v1/engines/defaults", async (request, reply) => {
    if (!authorized(request)) return reply.code(401).send({ error: "Runtime authorization required" });
    const body = request.body as { conversation?: unknown; taskWorker?: unknown; approvalReviewer?: unknown; personEvolution?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: "Invalid engine defaults payload" });
    }
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some(key => !["conversation", "taskWorker", "approvalReviewer", "personEvolution"].includes(key))) {
      return reply.code(400).send({ error: "Invalid engine defaults payload" });
    }
    if (!isPersonEntityEnabled() && body.personEvolution !== undefined) {
      return reply.code(404).send({ error: "Person profiles are disabled" });
    }
    if (body.conversation !== undefined) {
      if (!validRouteSelection(body.conversation)) return reply.code(400).send({ error: "Invalid conversation engine selection" });
      const result = updateGlobalDefaultExecutionRoute(body.conversation);
      if (result === "unavailable") return reply.code(409).send({ error: "Selected conversation engine is not registered" });
      if (result === "invalid") return reply.code(400).send({ error: "Invalid conversation model ID" });
    }
    if (body.taskWorker !== undefined) {
      if (!validRouteSelection(body.taskWorker)) return reply.code(400).send({ error: "Invalid task worker engine selection" });
      const result = updateTaskWorkerExecutionRoute(body.taskWorker);
      if (result === "unavailable") return reply.code(409).send({ error: "Selected task worker engine is not registered" });
      if (result === "invalid") return reply.code(400).send({ error: "Invalid task worker model ID" });
    }
    if (body.approvalReviewer !== undefined) {
      if (!validRouteSelection(body.approvalReviewer)) return reply.code(400).send({ error: "Invalid approval reviewer engine selection" });
      const result = updateApprovalReviewerExecutionRoute(body.approvalReviewer);
      if (result === "unavailable") return reply.code(409).send({ error: "Selected approval reviewer engine is not registered" });
      if (result === "unsupported") return reply.code(409).send({ error: "Selected approval reviewer engine does not support structured output" });
      if (result === "invalid") return reply.code(400).send({ error: "Invalid approval reviewer model ID" });
    }
    if (body.personEvolution !== undefined) {
      if (!validRouteSelection(body.personEvolution)) return reply.code(400).send({ error: "Invalid person evolution engine selection" });
      const result = updatePersonEvolutionExecutionRoute(body.personEvolution);
      if (result === "unavailable") return reply.code(409).send({ error: "Selected person evolution engine is not registered" });
      if (result === "unsupported") return reply.code(409).send({ error: "Selected person evolution engine does not support structured output" });
      if (result === "invalid") return reply.code(400).send({ error: "Invalid person evolution model ID" });
    }
    return buildEnginesSnapshot(await discover(false), isPersonEntityEnabled());
  });

  for (const url of [base, "/v1/chats/:chatId/execution"]) app.route({
    method: ["GET", "PUT"],
    url,
    async handler(request, reply) {
      if (!authorized(request)) return reply.code(401).send({ error: "Runtime authorization required" });
      const target = request.params as { chatId: string; threadId?: string };
      if (!valid(target)) return reply.code(400).send({ error: "Invalid chat or topic ID" });
      const { chatId, threadId } = target;
      const read = () => threadId ? getTopicExecutionSettings(chatId, threadId) : getConversationExecutionSettings(chatId);
      if (request.method === "GET") return read();
      const body = request.body as { override?: unknown } | null;
      if (!body || Object.keys(body).length !== 1 || !Object.hasOwn(body, "override")) return reply.code(400).send({ error: "Invalid topic execution settings" });
      const override = body.override as ExecutionEngineRoute | null;
      if (override !== null && (!validRouteSelection(override) || (threadId && override.engineId === "codex" && override.model !== null))) {
        return reply.code(400).send({ error: "Invalid engine or model" });
      }
      const result = threadId ? updateTopicExecutionSettings(chatId, threadId, override) : updateConversationExecutionSettings(chatId, override);
      if (result === "missing") return reply.code(404).send({ error: "No observed messages for this conversation" });
      if (result === "busy") return reply.code(409).send({ error: "Wait for queued or running work to finish" });
      if (result === "unavailable") return reply.code(409).send({ error: "The selected engine or model is unavailable" });
      return read();
    }
  });
  app.post(`${base}/cancel`, async (request, reply) => {
    if (!authorized(request)) return reply.code(401).send({ error: "Runtime authorization required" });
    const target = request.params as { chatId: string; threadId: string };
    if (!valid(target)) return reply.code(400).send({ error: "Invalid chat or topic ID" });
    const requested = cancelExternalTopicTurns(target.chatId, target.threadId);
    return reply.code(202).send({ requested });
  });
}
