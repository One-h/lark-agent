import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  addPersonFacet,
  addPersonMemory,
  deletePersonFacet,
  deletePersonMemory,
  digestGroupAmbientMessages,
  evolvePersonEntity,
  getGroupDigestSettings,
  getPersonProfileDetail,
  listGroupDigestStatuses,
  listPersonEntities,
  listPersonEvolutionLogs,
  patchPersonEntity,
  personFacetDimensions,
  personLockableFields,
  personMemoryCategories,
  tickPersonGroupDigest,
  updateGroupDigestSettings,
  updatePersonFacet,
  updatePersonMemory,
  validPersonChatId,
  validPersonOpenId,
  type GroupDigestMode,
  type PersonEntityPatch,
  type PersonFacetDimension,
  type PersonLockableField,
  type PersonMemoryCategory
} from "@lark-agent/conversation-runtime";
import { strictSettingsObject } from "./settingsSchema.js";

function parsePositiveId(value: string): number | null {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

export function registerPersonRoutes(
  app: FastifyInstance,
  authenticated: (request: FastifyRequest) => boolean,
  enabled: () => boolean = () => true
): void {
  void app.register(async (scoped) => {
    scoped.addHook("preHandler", async (_request, reply) => {
      if (!enabled()) return reply.code(404).send({ error: "Person profiles are disabled" });
    });
    registerScopedPersonRoutes(scoped, authenticated);
  });
}

function registerScopedPersonRoutes(
  app: FastifyInstance,
  authenticated: (request: FastifyRequest) => boolean
): void {
  app.get("/v1/persons", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const query = request.query as { q?: string; familiarity?: string; limit?: string } | undefined;
    const limit = query?.limit !== undefined ? Number(query.limit) : undefined;
    return {
      items: listPersonEntities({
        query: query?.q,
        familiarity: query?.familiarity,
        limit: Number.isFinite(limit) ? limit : undefined
      })
    };
  });

  app.get("/v1/persons/group-digest/settings", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    return {
      ...getGroupDigestSettings(),
      groups: listGroupDigestStatuses()
    };
  });

  app.put("/v1/persons/group-digest/settings", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    try {
      strictSettingsObject(
        request.body,
        ["enabled", "mode", "allowlist", "denylist", "batchThreshold", "idleHours"],
        "person group digest settings"
      );
      const body = request.body as Record<string, unknown>;
      const updated = updateGroupDigestSettings({
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        mode: typeof body.mode === "string" ? body.mode as GroupDigestMode : undefined,
        allowlist: Array.isArray(body.allowlist) ? body.allowlist as string[] : undefined,
        denylist: Array.isArray(body.denylist) ? body.denylist as string[] : undefined,
        batchThreshold: typeof body.batchThreshold === "number" ? body.batchThreshold : undefined,
        idleHours: typeof body.idleHours === "number" ? body.idleHours : undefined
      });
      return {
        ...updated,
        groups: listGroupDigestStatuses()
      };
    } catch (error) {
      return reply.code(400).send({
        code: "INVALID_GROUP_DIGEST_SETTINGS",
        message: error instanceof Error ? error.message : String(error),
        traceId: request.id
      });
    }
  });

  app.post("/v1/persons/group-digest/run", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const rawBody = request.body ?? {};
    try {
      strictSettingsObject(
        rawBody,
        ["chatId", "dryRun", "force", "sinceMessageId", "lookbackHours"],
        "person group digest run"
      );
      const body = rawBody as Record<string, unknown>;
      if (body.chatId !== undefined && body.chatId !== null) {
        if (typeof body.chatId !== "string" || !validPersonChatId(body.chatId)) {
          throw new Error("无效的飞书群 ID");
        }
        return await digestGroupAmbientMessages(body.chatId, {
          dryRun: body.dryRun === true,
          force: body.force !== false,
          sinceMessageId: typeof body.sinceMessageId === "number" ? body.sinceMessageId : undefined,
          lookbackHours: typeof body.lookbackHours === "number" ? body.lookbackHours : undefined
        });
      }
      const tickResult = await tickPersonGroupDigest();
      return tickResult ?? { status: "no_candidates" };
    } catch (error) {
      return reply.code(400).send({
        code: "PERSON_GROUP_DIGEST_FAILED",
        message: error instanceof Error ? error.message : String(error),
        traceId: request.id
      });
    }
  });

  app.get("/v1/persons/:openId", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const { openId } = request.params as { openId: string };
    if (!validPersonOpenId(openId)) {
      return reply.code(400).send({ code: "INVALID_OPEN_ID", message: "无效的飞书用户 ID", traceId: request.id });
    }
    const query = request.query as { previewGroupChatId?: string } | undefined;
    return getPersonProfileDetail(openId, query?.previewGroupChatId ?? null);
  });

  app.patch("/v1/persons/:openId", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const { openId } = request.params as { openId: string };
    if (!validPersonOpenId(openId)) {
      return reply.code(400).send({ code: "INVALID_OPEN_ID", message: "无效的飞书用户 ID", traceId: request.id });
    }
    try {
      strictSettingsObject(
        request.body,
        [
          "displayName",
          "preferredAddress",
          "roleTitle",
          "department",
          "relationship",
          "tonePreference",
          "communicationStyle",
          "domainTags",
          "summary",
          "lockedFields"
        ],
        "person entity"
      );
      const body = (request.body ?? {}) as Record<string, unknown>;
      const patch: PersonEntityPatch = {};
      if (body.displayName !== undefined) {
        if (typeof body.displayName !== "string") throw new Error("displayName 必须是字符串");
        patch.displayName = body.displayName;
      }
      if (body.preferredAddress !== undefined) {
        if (typeof body.preferredAddress !== "string") throw new Error("preferredAddress 必须是字符串");
        patch.preferredAddress = body.preferredAddress;
      }
      if (body.roleTitle !== undefined) {
        if (typeof body.roleTitle !== "string") throw new Error("roleTitle 必须是字符串");
        patch.roleTitle = body.roleTitle;
      }
      if (body.department !== undefined) {
        if (typeof body.department !== "string") throw new Error("department 必须是字符串");
        patch.department = body.department;
      }
      if (body.relationship !== undefined) {
        if (typeof body.relationship !== "string") throw new Error("relationship 必须是字符串");
        patch.relationship = body.relationship;
      }
      if (body.tonePreference !== undefined) {
        if (typeof body.tonePreference !== "string") throw new Error("tonePreference 必须是字符串");
        patch.tonePreference = body.tonePreference;
      }
      if (body.communicationStyle !== undefined) {
        if (typeof body.communicationStyle !== "string") throw new Error("communicationStyle 必须是字符串");
        patch.communicationStyle = body.communicationStyle;
      }
      if (body.summary !== undefined) {
        if (typeof body.summary !== "string") throw new Error("summary 必须是字符串");
        patch.summary = body.summary;
      }
      if (body.domainTags !== undefined) {
        if (!Array.isArray(body.domainTags) || body.domainTags.some((v) => typeof v !== "string")) {
          throw new Error("domainTags 必须是字符串数组");
        }
        patch.domainTags = body.domainTags;
      }
      if (body.lockedFields !== undefined) {
        const validLockSet = new Set<string>(personLockableFields);
        if (!Array.isArray(body.lockedFields) || body.lockedFields.some((v) => typeof v !== "string" || !validLockSet.has(v))) {
          throw new Error("lockedFields 包含无效字段名");
        }
        patch.lockedFields = body.lockedFields as PersonLockableField[];
      }
      patchPersonEntity(openId, patch, "owner_manual");
      return getPersonProfileDetail(openId);
    } catch (error) {
      return reply.code(400).send({
        code: "INVALID_PERSON_PATCH",
        message: error instanceof Error ? error.message : String(error),
        traceId: request.id
      });
    }
  });

  app.post("/v1/persons/:openId/facets", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const { openId } = request.params as { openId: string };
    if (!validPersonOpenId(openId)) {
      return reply.code(400).send({ code: "INVALID_OPEN_ID", message: "无效的飞书用户 ID", traceId: request.id });
    }
    try {
      strictSettingsObject(request.body, ["dimension", "keySlug", "statement", "scope", "confidence", "lockedByOwner"], "person facet");
      const body = request.body as Record<string, unknown>;
      if (typeof body.dimension !== "string" || !personFacetDimensions.includes(body.dimension as PersonFacetDimension)) {
        throw new Error("无效的认知维度");
      }
      if (typeof body.statement !== "string" || !body.statement.trim()) throw new Error("认知描述不能为空");
      const facet = addPersonFacet(
        openId,
        {
          dimension: body.dimension as PersonFacetDimension,
          keySlug: typeof body.keySlug === "string" ? body.keySlug : undefined,
          statement: body.statement,
          scope: typeof body.scope === "string" ? body.scope : "shared",
          confidence: typeof body.confidence === "number" ? body.confidence : undefined,
          lockedByOwner: body.lockedByOwner === true
        },
        "owner_manual"
      );
      return { facet, profile: getPersonProfileDetail(openId) };
    } catch (error) {
      return reply.code(400).send({ code: "INVALID_PERSON_FACET", message: error instanceof Error ? error.message : String(error), traceId: request.id });
    }
  });

  app.patch("/v1/persons/:openId/facets/:facetId", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const { openId, facetId } = request.params as { openId: string; facetId: string };
    const id = parsePositiveId(facetId);
    if (!validPersonOpenId(openId) || !id) {
      return reply.code(400).send({ code: "INVALID_PARAMS", message: "无效的用户或认知 ID", traceId: request.id });
    }
    try {
      strictSettingsObject(request.body, ["statement", "scope", "confidence", "status", "lockedByOwner"], "person facet patch");
      const body = request.body as Record<string, unknown>;
      if (body.status !== undefined && body.status !== "active" && body.status !== "archived") {
        throw new Error("无效的认知状态");
      }
      const facet = updatePersonFacet(
        openId,
        id,
        {
          statement: typeof body.statement === "string" ? body.statement : undefined,
          scope: typeof body.scope === "string" ? body.scope : undefined,
          confidence: typeof body.confidence === "number" ? body.confidence : undefined,
          status: body.status as "active" | "archived" | undefined,
          lockedByOwner: typeof body.lockedByOwner === "boolean" ? body.lockedByOwner : undefined
        },
        "owner_manual"
      );
      return { facet, profile: getPersonProfileDetail(openId) };
    } catch (error) {
      return reply.code(400).send({ code: "INVALID_PERSON_FACET", message: error instanceof Error ? error.message : String(error), traceId: request.id });
    }
  });

  app.delete("/v1/persons/:openId/facets/:facetId", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const { openId, facetId } = request.params as { openId: string; facetId: string };
    const id = parsePositiveId(facetId);
    if (!validPersonOpenId(openId) || !id) {
      return reply.code(400).send({ code: "INVALID_PARAMS", message: "无效的用户或认知 ID", traceId: request.id });
    }
    const deleted = deletePersonFacet(openId, id, "owner_manual");
    if (!deleted) return reply.code(404).send({ code: "NOT_FOUND", message: "未找到对应的认知记录", traceId: request.id });
    return { deleted: true, profile: getPersonProfileDetail(openId) };
  });

  app.post("/v1/persons/:openId/memories", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const { openId } = request.params as { openId: string };
    if (!validPersonOpenId(openId)) {
      return reply.code(400).send({ code: "INVALID_OPEN_ID", message: "无效的飞书用户 ID", traceId: request.id });
    }
    try {
      strictSettingsObject(request.body, ["category", "content", "scope", "importance", "expiresAt", "lockedByOwner"], "person memory");
      const body = request.body as Record<string, unknown>;
      if (typeof body.category !== "string" || !personMemoryCategories.includes(body.category as PersonMemoryCategory)) {
        throw new Error("无效的记忆分类");
      }
      if (typeof body.content !== "string" || !body.content.trim()) throw new Error("记忆内容不能为空");
      const memory = addPersonMemory(
        openId,
        {
          category: body.category as PersonMemoryCategory,
          content: body.content,
          scope: typeof body.scope === "string" ? body.scope : "private",
          importance: typeof body.importance === "number" ? body.importance : 3,
          expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : null,
          lockedByOwner: body.lockedByOwner === true
        },
        "owner_manual"
      );
      return { memory, profile: getPersonProfileDetail(openId) };
    } catch (error) {
      return reply.code(400).send({ code: "INVALID_PERSON_MEMORY", message: error instanceof Error ? error.message : String(error), traceId: request.id });
    }
  });

  app.patch("/v1/persons/:openId/memories/:memoryId", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const { openId, memoryId } = request.params as { openId: string; memoryId: string };
    const id = parsePositiveId(memoryId);
    if (!validPersonOpenId(openId) || !id) {
      return reply.code(400).send({ code: "INVALID_PARAMS", message: "无效的用户或记忆 ID", traceId: request.id });
    }
    try {
      strictSettingsObject(request.body, ["content", "scope", "importance", "status", "lockedByOwner"], "person memory patch");
      const body = request.body as Record<string, unknown>;
      if (body.status !== undefined && !["active", "resolved", "deleted"].includes(String(body.status))) {
        throw new Error("无效的记忆状态");
      }
      const memory = updatePersonMemory(
        openId,
        id,
        {
          content: typeof body.content === "string" ? body.content : undefined,
          scope: typeof body.scope === "string" ? body.scope : undefined,
          importance: typeof body.importance === "number" ? body.importance : undefined,
          status: body.status as "active" | "resolved" | "deleted" | undefined,
          lockedByOwner: typeof body.lockedByOwner === "boolean" ? body.lockedByOwner : undefined
        },
        "owner_manual"
      );
      return { memory, profile: getPersonProfileDetail(openId) };
    } catch (error) {
      return reply.code(400).send({ code: "INVALID_PERSON_MEMORY", message: error instanceof Error ? error.message : String(error), traceId: request.id });
    }
  });

  app.delete("/v1/persons/:openId/memories/:memoryId", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const { openId, memoryId } = request.params as { openId: string; memoryId: string };
    const id = parsePositiveId(memoryId);
    if (!validPersonOpenId(openId) || !id) {
      return reply.code(400).send({ code: "INVALID_PARAMS", message: "无效的用户或记忆 ID", traceId: request.id });
    }
    const deleted = deletePersonMemory(openId, id, "owner_manual");
    if (!deleted) return reply.code(404).send({ code: "NOT_FOUND", message: "未找到对应的记忆记录", traceId: request.id });
    return { deleted: true, profile: getPersonProfileDetail(openId) };
  });

  app.get("/v1/persons/:openId/evolutions", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const { openId } = request.params as { openId: string };
    if (!validPersonOpenId(openId)) {
      return reply.code(400).send({ code: "INVALID_OPEN_ID", message: "无效的飞书用户 ID", traceId: request.id });
    }
    const limit = Number((request.query as { limit?: string } | undefined)?.limit);
    return { items: listPersonEvolutionLogs(openId, Number.isFinite(limit) ? limit : 30) };
  });

  app.post("/v1/persons/:openId/evolve", async (request, reply) => {
    if (!authenticated(request)) return reply.code(401).send({ error: "unauthorized" });
    const { openId } = request.params as { openId: string };
    if (!validPersonOpenId(openId)) {
      return reply.code(400).send({ code: "INVALID_OPEN_ID", message: "无效的飞书用户 ID", traceId: request.id });
    }
    const rawBody = request.body ?? {};
    try {
      strictSettingsObject(rawBody, ["chatId", "dryRun", "force"], "person evolve");
      const body = rawBody as { chatId?: unknown; dryRun?: unknown; force?: unknown };
      if (body.chatId !== undefined && body.chatId !== null && (typeof body.chatId !== "string" || !/^oc_[A-Za-z0-9]+$/.test(body.chatId))) {
        throw new Error("无效的飞书会话 ID");
      }
      const result = await evolvePersonEntity(openId, {
        chatId: typeof body.chatId === "string" ? body.chatId : null,
        dryRun: body.dryRun === true,
        force: body.force === true
      });
      return result;
    } catch (error) {
      return reply.code(400).send({ code: "PERSON_EVOLVE_FAILED", message: error instanceof Error ? error.message : String(error), traceId: request.id });
    }
  });
}
