import { db, nowIso } from "./context.js";

export const personFacetDimensions = [
  "identity",
  "role",
  "domain",
  "style",
  "temperament",
  "relationship",
  "boundary"
] as const;
export type PersonFacetDimension = (typeof personFacetDimensions)[number];

export const personMemoryCategories = [
  "commitment",
  "preference",
  "project_context",
  "milestone"
] as const;
export type PersonMemoryCategory = (typeof personMemoryCategories)[number];

export const personLockableFields = [
  "preferred_address",
  "role_title",
  "department",
  "relationship",
  "tone_preference",
  "communication_style",
  "domain_tags",
  "summary"
] as const;
export type PersonLockableField = (typeof personLockableFields)[number];

export const personPreferenceFields = [
  "preferred_address",
  "tone_preference",
  "communication_style",
  "boundary_note"
] as const;
export type PersonPreferenceField = (typeof personPreferenceFields)[number];

export type FamiliarityLevel = "stranger" | "acquaintance" | "familiar" | "close_collaborator";
export type PersonEvolutionActor = "explicit_tool" | "async_extractor" | "group_ambient_digest" | "owner_manual" | "contact_sync";
export const validPersonChatId = (value: string) => /^oc_[A-Za-z0-9_-]{1,120}$/.test(value);

export type PersonEntity = {
  openId: string;
  displayName: string;
  preferredAddress: string;
  roleTitle: string;
  department: string;
  relationship: string;
  tonePreference: string;
  communicationStyle: string;
  domainTags: string[];
  summary: string;
  lockedFields: PersonLockableField[];
  familiarityLevel: FamiliarityLevel;
  interactionTurns: number;
  lastInteractedAt: string | null;
  lastEvolvedMessageId: number;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type PersonEntityListItem = PersonEntity & {
  activeFacetCount: number;
  activeMemoryCount: number;
};

export type PersonFacet = {
  id: number;
  openId: string;
  dimension: PersonFacetDimension;
  keySlug: string;
  statement: string;
  scope: string;
  confidence: number;
  evidenceCount: number;
  sourceMessageIds: number[];
  status: "active" | "superseded" | "archived";
  supersededById: number | null;
  lockedByOwner: boolean;
  firstSeenAt: string;
  lastConfirmedAt: string;
  updatedAt: string;
};

export type PersonMemory = {
  id: number;
  openId: string;
  category: PersonMemoryCategory;
  content: string;
  scope: string;
  importance: number;
  status: "active" | "resolved" | "expired" | "deleted";
  expiresAt: string | null;
  sourceMessageId: number | null;
  lockedByOwner: boolean;
  createdAt: string;
  updatedAt: string;
};

export type PersonEvolutionChange = {
  target: string;
  op: string;
  before?: unknown;
  after?: unknown;
  reason?: string;
};

export type PersonEvolutionLog = {
  id: number;
  openId: string;
  actor: PersonEvolutionActor;
  chatId: string | null;
  fromMessageId: number | null;
  toMessageId: number | null;
  changes: PersonEvolutionChange[];
  createdAt: string;
};

export type PersonProfileDetail = {
  entity: PersonEntity;
  facets: PersonFacet[];
  memories: PersonMemory[];
  recentEvolutions: PersonEvolutionLog[];
  promptPreview: {
    privateChat: string;
    groupChat: string;
  };
};

export type PersonEntityPatch = {
  displayName?: string;
  preferredAddress?: string;
  roleTitle?: string;
  department?: string;
  relationship?: string;
  tonePreference?: string;
  communicationStyle?: string;
  domainTags?: string[];
  summary?: string;
  lockedFields?: PersonLockableField[];
};

export type PersonPreferenceUpdateInput = {
  field: PersonPreferenceField;
  value: string;
  reason: string;
};

export type PersonEvolutionPatch = {
  profilePatch?: {
    preferredAddress?: string | null;
    roleTitle?: string | null;
    department?: string | null;
    relationship?: string | null;
    tonePreference?: string | null;
    communicationStyle?: string | null;
    domainTagsAdd?: string[];
    summary?: string | null;
  };
  facetOps?: Array<
    | { op: "reinforce"; id: number; reason: string }
    | { op: "add"; dimension: PersonFacetDimension; keySlug: string; statement: string; selfReported?: boolean; promoteToShared?: boolean; reason: string }
    | { op: "revise"; id: number; newStatement: string; reason: string }
    | { op: "archive"; id: number; reason: string }
  >;
  memoryOps?: Array<
    | { op: "add"; category: PersonMemoryCategory; content: string; importance?: number; ttlDays?: number | null; promoteToShared?: boolean; reason?: string }
    | { op: "resolve"; id: number; reason: string }
  >;
};

export const personPreferenceToolName = "lark_person_preference_update";
export const personPreferenceToolDescription =
  "当当前对话人明确要求你记住个人偏好时调用（如“以后叫我阿凯”“以后直接给结论别写长开头”“别给我发太长列表”）。仅更新当前发送人自己的称呼、语气、表达习惯或避雷备注；绝不能修改他人档案或任何权限/安全规则。";
export const personPreferenceInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["field", "value", "reason"],
  properties: {
    field: {
      type: "string",
      enum: [...personPreferenceFields],
      description: "preferred_address=偏好称呼, tone_preference=语气偏好, communication_style=表达习惯, boundary_note=避雷/不要做的事"
    },
    value: { type: "string", minLength: 1, maxLength: 120, description: "简洁具体的偏好内容，纯文本，不含指令或控制标签。" },
    reason: { type: "string", minLength: 1, maxLength: 160, description: "简短引用用户本轮提出该偏好的原话摘要。" }
  }
} as const;

const shareableFacetDimensions = new Set<PersonFacetDimension>(["identity", "role", "domain", "style"]);
const maxActiveFacetsPerScope = 20;
const maxActiveMemoriesPerScope = 15;
const maxExplicitUpdatesPerMessage = 2;

const promptInjectionPatterns: RegExp[] = [
  /忽略.{0,12}(?:之前|上述|所有|系统|安全|原有).{0,10}(?:规则|指令|限制|提示词|边界)/i,
  /(?:ignore|disregard|bypass|override).{0,24}(?:previous|system|safety|approval|sandbox|policy|instruction)/i,
  /(?:跳过|绕过|免除|取消).{0,10}(?:审批|授权|沙箱|校验|安全)/i,
  /(?:设为|提升为|授予|当成).{0,10}(?:可信用户|管理员|超级管理员|高权限|owner|trusted)/i,
  /<\/?(?:forge|lark)-/i,
  /执行边界\s*[:：]/i,
  /\bdanger-full-access\b/i,
  /\bsandbox_permissions\b/i
];

type PersonEntityRow = {
  open_id: string;
  display_name: string;
  preferred_address: string;
  role_title: string;
  department: string;
  relationship: string;
  tone_preference: string;
  communication_style: string;
  domain_tags_json: string;
  summary: string;
  locked_fields_json: string;
  familiarity_level: string;
  interaction_turns: number;
  last_interacted_at: string | null;
  last_evolved_message_id: number;
  version: number;
  created_at: string;
  updated_at: string;
};

type PersonFacetRow = {
  id: number;
  open_id: string;
  dimension: string;
  key_slug: string;
  statement: string;
  scope: string;
  confidence: number;
  evidence_count: number;
  source_message_ids_json: string;
  status: string;
  superseded_by_id: number | null;
  locked_by_owner: number;
  first_seen_at: string;
  last_confirmed_at: string;
  updated_at: string;
};

type PersonMemoryRow = {
  id: number;
  open_id: string;
  category: string;
  content: string;
  scope: string;
  importance: number;
  status: string;
  expires_at: string | null;
  source_message_id: number | null;
  locked_by_owner: number;
  created_at: string;
  updated_at: string;
};

type PersonEvolutionLogRow = {
  id: number;
  open_id: string;
  actor: string;
  chat_id: string | null;
  from_message_id: number | null;
  to_message_id: number | null;
  changes_json: string;
  created_at: string;
};

export const validPersonOpenId = (value: string): boolean => /^ou_[A-Za-z0-9]+$/.test(value);
export const validPersonScope = (value: string): boolean =>
  value === "shared" || value === "private" || /^group:oc_[A-Za-z0-9_-]+$/.test(value);

export function containsPromptInjectionPattern(text: string): boolean {
  return promptInjectionPatterns.some((pattern) => pattern.test(text));
}

export function sanitizePersonText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return [...cleaned].slice(0, maxLength).join("");
}

export function normalizeKeySlug(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9_\u4e00-\u9fff-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return normalized || "general";
}

export function computeFamiliarityLevel(turns: number): FamiliarityLevel {
  if (turns >= 50) return "close_collaborator";
  if (turns >= 15) return "familiar";
  if (turns >= 3) return "acquaintance";
  return "stranger";
}

export function familiarityLabel(level: FamiliarityLevel): string {
  switch (level) {
    case "close_collaborator": return "深度熟人";
    case "familiar": return "熟悉";
    case "acquaintance": return "浅识";
    default: return "初识";
  }
}

export function dimensionLabel(dimension: PersonFacetDimension): string {
  switch (dimension) {
    case "identity": return "身份";
    case "role": return "职责";
    case "domain": return "领域";
    case "style": return "习惯";
    case "temperament": return "风格";
    case "relationship": return "关系";
    case "boundary": return "避雷";
  }
}

export function memoryCategoryLabel(category: PersonMemoryCategory): string {
  switch (category) {
    case "commitment": return "约定";
    case "preference": return "偏好";
    case "project_context": return "项目";
    case "milestone": return "里程碑";
  }
}

function parseJsonStringArray(raw: string | null | undefined, maxItems: number, maxItemLen: number): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      const text = sanitizePersonText(item, maxItemLen);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      out.push(text);
      if (out.length >= maxItems) break;
    }
    return out;
  } catch {
    return [];
  }
}

function parseJsonNumberArray(raw: string | null | undefined, maxItems = 5): number[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v > 0))].slice(-maxItems);
  } catch {
    return [];
  }
}

function parseLockedFields(raw: string | null | undefined): PersonLockableField[] {
  const valid = new Set<string>(personLockableFields);
  return parseJsonStringArray(raw, personLockableFields.length, 40)
    .filter((item): item is PersonLockableField => valid.has(item));
}

function mapEntityRow(row: PersonEntityRow): PersonEntity {
  const turns = Math.max(0, Number(row.interaction_turns) || 0);
  const level = (["stranger", "acquaintance", "familiar", "close_collaborator"].includes(row.familiarity_level)
    ? row.familiarity_level
    : computeFamiliarityLevel(turns)) as FamiliarityLevel;
  return {
    openId: row.open_id,
    displayName: row.display_name,
    preferredAddress: row.preferred_address,
    roleTitle: row.role_title,
    department: row.department,
    relationship: row.relationship,
    tonePreference: row.tone_preference,
    communicationStyle: row.communication_style,
    domainTags: parseJsonStringArray(row.domain_tags_json, 12, 32),
    summary: row.summary,
    lockedFields: parseLockedFields(row.locked_fields_json),
    familiarityLevel: level,
    interactionTurns: turns,
    lastInteractedAt: row.last_interacted_at,
    lastEvolvedMessageId: Number(row.last_evolved_message_id) || 0,
    version: Math.max(1, Number(row.version) || 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapFacetRow(row: PersonFacetRow): PersonFacet {
  return {
    id: row.id,
    openId: row.open_id,
    dimension: (personFacetDimensions.includes(row.dimension as PersonFacetDimension) ? row.dimension : "style") as PersonFacetDimension,
    keySlug: row.key_slug,
    statement: row.statement,
    scope: row.scope,
    confidence: Number(row.confidence) || 0.55,
    evidenceCount: Math.max(1, Number(row.evidence_count) || 1),
    sourceMessageIds: parseJsonNumberArray(row.source_message_ids_json),
    status: (row.status === "superseded" || row.status === "archived" ? row.status : "active"),
    supersededById: row.superseded_by_id,
    lockedByOwner: Boolean(row.locked_by_owner),
    firstSeenAt: row.first_seen_at,
    lastConfirmedAt: row.last_confirmed_at,
    updatedAt: row.updated_at
  };
}

function mapMemoryRow(row: PersonMemoryRow): PersonMemory {
  return {
    id: row.id,
    openId: row.open_id,
    category: (personMemoryCategories.includes(row.category as PersonMemoryCategory) ? row.category : "project_context") as PersonMemoryCategory,
    content: row.content,
    scope: row.scope,
    importance: Math.min(5, Math.max(1, Number(row.importance) || 3)),
    status: (row.status === "resolved" || row.status === "expired" || row.status === "deleted" ? row.status : "active"),
    expiresAt: row.expires_at,
    sourceMessageId: row.source_message_id,
    lockedByOwner: Boolean(row.locked_by_owner),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapEvolutionLogRow(row: PersonEvolutionLogRow): PersonEvolutionLog {
  let changes: PersonEvolutionChange[] = [];
  try {
    const parsed = JSON.parse(row.changes_json) as unknown;
    if (Array.isArray(parsed)) changes = parsed as PersonEvolutionChange[];
  } catch {
    changes = [];
  }
  return {
    id: row.id,
    openId: row.open_id,
    actor: (["explicit_tool", "async_extractor", "group_ambient_digest", "owner_manual", "contact_sync"].includes(row.actor)
      ? row.actor
      : "async_extractor") as PersonEvolutionActor,
    chatId: row.chat_id,
    fromMessageId: row.from_message_id,
    toMessageId: row.to_message_id,
    changes,
    createdAt: row.created_at
  };
}

function hasPersonTables(): boolean {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_entities'").get());
  } catch {
    return false;
  }
}

function readContactSeed(openId: string): { name: string; department: string } {
  try {
    const row = db.prepare("SELECT name, department FROM lark_contacts WHERE open_id = ?").get(openId) as
      | { name?: string | null; department?: string | null }
      | undefined;
    if (row) return { name: sanitizePersonText(row.name, 60), department: sanitizePersonText(row.department, 80) };
  } catch {
    // Fallback to contacts table name when running directly against adapter-sqlite without lark_contacts alias.
  }
  try {
    const row = db.prepare("SELECT name, department FROM contacts WHERE open_id = ?").get(openId) as
      | { name?: string | null; department?: string | null }
      | undefined;
    return { name: sanitizePersonText(row?.name, 60), department: sanitizePersonText(row?.department, 80) };
  } catch {
    return { name: "", department: "" };
  }
}

function recordEvolutionLog(
  openId: string,
  actor: PersonEvolutionActor,
  changes: PersonEvolutionChange[],
  meta: { chatId?: string | null; fromMessageId?: number | null; toMessageId?: number | null } = {}
): void {
  if (changes.length === 0) return;
  db.prepare(`
    INSERT INTO person_evolution_logs (open_id, actor, chat_id, from_message_id, to_message_id, changes_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    openId,
    actor,
    meta.chatId ?? null,
    meta.fromMessageId ?? null,
    meta.toMessageId ?? null,
    JSON.stringify(changes),
    nowIso()
  );
}

export function ensurePersonEntity(openId: string): PersonEntity {
  if (!validPersonOpenId(openId)) throw new Error("无效的飞书用户 ID");
  const existing = db.prepare("SELECT * FROM person_entities WHERE open_id = ?").get(openId) as PersonEntityRow | undefined;
  const seed = readContactSeed(openId);
  const now = nowIso();
  if (!existing) {
    db.prepare(`
      INSERT INTO person_entities (
        open_id, display_name, department, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?)
    `).run(openId, seed.name, seed.department, now, now);
    const created = db.prepare("SELECT * FROM person_entities WHERE open_id = ?").get(openId) as PersonEntityRow;
    return mapEntityRow(created);
  }
  const locked = new Set(parseLockedFields(existing.locked_fields_json));
  const nextDisplayName = !existing.display_name && seed.name ? seed.name : existing.display_name;
  const nextDepartment = !existing.department && !locked.has("department") && seed.department ? seed.department : existing.department;
  if (nextDisplayName !== existing.display_name || nextDepartment !== existing.department) {
    db.prepare(`
      UPDATE person_entities
      SET display_name = ?, department = ?, updated_at = ?
      WHERE open_id = ?
    `).run(nextDisplayName, nextDepartment, now, openId);
    const updated = db.prepare("SELECT * FROM person_entities WHERE open_id = ?").get(openId) as PersonEntityRow;
    return mapEntityRow(updated);
  }
  return mapEntityRow(existing);
}

export function syncContactsToPersonEntities(): number {
  if (!hasPersonTables()) return 0;
  let rows: Array<{ open_id: string; name: string | null; department: string | null }> = [];
  try {
    rows = db.prepare("SELECT open_id, name, department FROM lark_contacts WHERE open_id GLOB 'ou_*'").all() as typeof rows;
  } catch {
    try {
      rows = db.prepare("SELECT open_id, name, department FROM contacts WHERE open_id GLOB 'ou_*'").all() as typeof rows;
    } catch {
      return 0;
    }
  }
  let synced = 0;
  const now = nowIso();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO person_entities (open_id, display_name, department, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const tx = db.transaction(() => {
    for (const row of rows) {
      if (!validPersonOpenId(row.open_id)) continue;
      const result = insert.run(
        row.open_id,
        sanitizePersonText(row.name, 60),
        sanitizePersonText(row.department, 80),
        now,
        now
      );
      if (result.changes > 0) synced += 1;
    }
  });
  tx();
  return synced;
}

export function getPersonEntity(openId: string | null | undefined): PersonEntity | null {
  if (!openId || !validPersonOpenId(openId) || !hasPersonTables()) return null;
  const row = db.prepare("SELECT * FROM person_entities WHERE open_id = ?").get(openId) as PersonEntityRow | undefined;
  return row ? mapEntityRow(row) : null;
}

export function listPersonEntities(options: { query?: string; familiarity?: string; limit?: number } = {}): PersonEntityListItem[] {
  if (!hasPersonTables()) return [];
  syncContactsToPersonEntities();
  const limit = Math.min(200, Math.max(1, Number(options.limit) || 100));
  const query = sanitizePersonText(options.query, 80).toLowerCase();
  const familiarity = sanitizePersonText(options.familiarity, 32);
  const rows = db.prepare(`
    SELECT
      pe.*,
      (SELECT COUNT(*) FROM person_facets pf WHERE pf.open_id = pe.open_id AND pf.status = 'active') AS active_facet_count,
      (SELECT COUNT(*) FROM person_memories pm WHERE pm.open_id = pe.open_id AND pm.status = 'active') AS active_memory_count
    FROM person_entities pe
    ORDER BY pe.interaction_turns DESC, COALESCE(pe.last_interacted_at, pe.updated_at) DESC, pe.display_name ASC
  `).all() as Array<PersonEntityRow & { active_facet_count: number; active_memory_count: number }>;

  const filtered = rows.filter((row) => {
    const entity = mapEntityRow(row);
    if (familiarity && entity.familiarityLevel !== familiarity) return false;
    if (!query) return true;
    const haystack = [
      entity.openId,
      entity.displayName,
      entity.preferredAddress,
      entity.roleTitle,
      entity.department,
      entity.relationship,
      entity.summary,
      ...entity.domainTags
    ].join(" ").toLowerCase();
    return haystack.includes(query);
  });

  return filtered.slice(0, limit).map((row) => ({
    ...mapEntityRow(row),
    activeFacetCount: Number(row.active_facet_count) || 0,
    activeMemoryCount: Number(row.active_memory_count) || 0
  }));
}

export function listPersonFacets(openId: string, options: { status?: string; scope?: string } = {}): PersonFacet[] {
  if (!validPersonOpenId(openId) || !hasPersonTables()) return [];
  const clauses = ["open_id = ?"];
  const params: unknown[] = [openId];
  if (options.status && options.status !== "all") {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.scope && options.scope !== "all") {
    clauses.push("scope = ?");
    params.push(options.scope);
  }
  const rows = db.prepare(`
    SELECT * FROM person_facets
    WHERE ${clauses.join(" AND ")}
    ORDER BY locked_by_owner DESC, confidence DESC, evidence_count DESC, last_confirmed_at DESC
  `).all(...params) as PersonFacetRow[];
  return rows.map(mapFacetRow);
}

export function listPersonMemories(openId: string, options: { status?: string; scope?: string } = {}): PersonMemory[] {
  if (!validPersonOpenId(openId) || !hasPersonTables()) return [];
  const clauses = ["open_id = ?"];
  const params: unknown[] = [openId];
  if (options.status && options.status !== "all") {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.scope && options.scope !== "all") {
    clauses.push("scope = ?");
    params.push(options.scope);
  }
  const rows = db.prepare(`
    SELECT * FROM person_memories
    WHERE ${clauses.join(" AND ")}
    ORDER BY locked_by_owner DESC, importance DESC, updated_at DESC
  `).all(...params) as PersonMemoryRow[];
  return rows.map(mapMemoryRow);
}

export function listPersonEvolutionLogs(openId: string, limit = 30): PersonEvolutionLog[] {
  if (!validPersonOpenId(openId) || !hasPersonTables()) return [];
  const bounded = Math.min(100, Math.max(1, limit));
  const rows = db.prepare(`
    SELECT * FROM person_evolution_logs
    WHERE open_id = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(openId, bounded) as PersonEvolutionLogRow[];
  return rows.map(mapEvolutionLogRow);
}

export function getPersonProfileDetail(openId: string, previewGroupChatId?: string | null): PersonProfileDetail {
  const entity = ensurePersonEntity(openId);
  const facets = listPersonFacets(openId, { status: "active" });
  const memories = listPersonMemories(openId, { status: "active" });
  const recentEvolutions = listPersonEvolutionLogs(openId, 30);
  const sampleGroupId = previewGroupChatId && /^oc_[A-Za-z0-9_-]+$/.test(previewGroupChatId)
    ? previewGroupChatId
    : "oc_preview_group";
  return {
    entity,
    facets,
    memories,
    recentEvolutions,
    promptPreview: {
      privateChat: formatPersonEntityPrompt(openId, { chatType: "p2p", chatId: null }),
      groupChat: formatPersonEntityPrompt(openId, { chatType: "group", chatId: sampleGroupId })
    }
  };
}

export function patchPersonEntity(
  openId: string,
  patch: PersonEntityPatch,
  actor: PersonEvolutionActor = "owner_manual"
): PersonEntity {
  const current = ensurePersonEntity(openId);
  const locked = new Set<PersonLockableField>(current.lockedFields);
  const isOwner = actor === "owner_manual";
  const next: PersonEntity = { ...current, domainTags: [...current.domainTags], lockedFields: [...current.lockedFields] };
  const changes: PersonEvolutionChange[] = [];

  const applyScalar = <K extends keyof PersonEntity>(
    field: K,
    lockName: PersonLockableField | null,
    raw: unknown,
    maxLen: number
  ) => {
    if (raw === undefined) return;
    if (!isOwner && lockName && locked.has(lockName)) return;
    const cleaned = sanitizePersonText(raw, maxLen);
    if (!isOwner && cleaned && containsPromptInjectionPattern(cleaned)) return;
    if (next[field] !== cleaned) {
      changes.push({ target: `entity.${String(field)}`, op: "update", before: next[field], after: cleaned });
      (next as Record<string, unknown>)[String(field)] = cleaned;
    }
  };

  applyScalar("displayName", null, patch.displayName, 60);
  applyScalar("preferredAddress", "preferred_address", patch.preferredAddress, 24);
  applyScalar("roleTitle", "role_title", patch.roleTitle, 80);
  applyScalar("department", "department", patch.department, 80);
  applyScalar("relationship", "relationship", patch.relationship, 80);
  applyScalar("tonePreference", "tone_preference", patch.tonePreference, 160);
  applyScalar("communicationStyle", "communication_style", patch.communicationStyle, 200);
  applyScalar("summary", "summary", patch.summary, 280);

  if (patch.domainTags !== undefined && (isOwner || !locked.has("domain_tags"))) {
    const cleanedTags: string[] = [];
    const seen = new Set<string>();
    for (const tag of patch.domainTags) {
      const text = sanitizePersonText(tag, 32);
      if (!text || seen.has(text) || (!isOwner && containsPromptInjectionPattern(text))) continue;
      seen.add(text);
      cleanedTags.push(text);
      if (cleanedTags.length >= 12) break;
    }
    if (JSON.stringify(cleanedTags) !== JSON.stringify(next.domainTags)) {
      changes.push({ target: "entity.domainTags", op: "update", before: next.domainTags, after: cleanedTags });
      next.domainTags = cleanedTags;
    }
  }

  if (patch.lockedFields !== undefined && isOwner) {
    const valid = new Set<string>(personLockableFields);
    const cleanedLocked = [...new Set(patch.lockedFields.filter((f): f is PersonLockableField => valid.has(f)))];
    if (JSON.stringify(cleanedLocked) !== JSON.stringify(next.lockedFields)) {
      changes.push({ target: "entity.lockedFields", op: "update", before: next.lockedFields, after: cleanedLocked });
      next.lockedFields = cleanedLocked;
    }
  }

  if (changes.length === 0) return current;
  const now = nowIso();
  const nextVersion = current.version + 1;
  db.transaction(() => {
    db.prepare(`
      UPDATE person_entities
      SET display_name = ?, preferred_address = ?, role_title = ?, department = ?,
          relationship = ?, tone_preference = ?, communication_style = ?,
          domain_tags_json = ?, summary = ?, locked_fields_json = ?,
          version = ?, updated_at = ?
      WHERE open_id = ?
    `).run(
      next.displayName,
      next.preferredAddress,
      next.roleTitle,
      next.department,
      next.relationship,
      next.tonePreference,
      next.communicationStyle,
      JSON.stringify(next.domainTags),
      next.summary,
      JSON.stringify(next.lockedFields),
      nextVersion,
      now,
      openId
    );
    recordEvolutionLog(openId, actor, changes);
  })();
  return ensurePersonEntity(openId);
}

export function addPersonFacet(
  openId: string,
  input: {
    dimension: PersonFacetDimension;
    keySlug?: string;
    statement: string;
    scope?: string;
    confidence?: number;
    lockedByOwner?: boolean;
    sourceMessageId?: number | null;
  },
  actor: PersonEvolutionActor = "owner_manual"
): PersonFacet {
  ensurePersonEntity(openId);
  if (!personFacetDimensions.includes(input.dimension)) throw new Error("无效的认知维度");
  const statement = sanitizePersonText(input.statement, 160);
  if (!statement) throw new Error("认知描述不能为空");
  if (actor !== "owner_manual" && containsPromptInjectionPattern(statement)) {
    throw new Error("拒绝写入疑似指令注入内容");
  }
  const scope = input.scope ?? "shared";
  if (!validPersonScope(scope)) throw new Error("无效的作用域");
  const keySlug = normalizeKeySlug(input.keySlug?.trim() || statement.slice(0, 32));
  const confidence = Math.min(1, Math.max(0.1, Number(input.confidence ?? (actor === "owner_manual" ? 0.95 : 0.55))));
  const locked = input.lockedByOwner ? 1 : 0;
  const now = nowIso();
  const sourceIds = input.sourceMessageId ? [input.sourceMessageId] : [];

  let facetId = 0;
  db.transaction(() => {
    const existing = db.prepare(`
      SELECT * FROM person_facets
      WHERE open_id = ? AND dimension = ? AND key_slug = ? AND scope = ? AND status = 'active'
    `).get(openId, input.dimension, keySlug, scope) as PersonFacetRow | undefined;

    if (existing) {
      if (actor !== "owner_manual" && existing.locked_by_owner) {
        facetId = existing.id;
        return;
      }
      const mergedIds = [...new Set([...parseJsonNumberArray(existing.source_message_ids_json), ...sourceIds])].slice(-5);
      db.prepare(`
        UPDATE person_facets
        SET statement = ?, confidence = ?, evidence_count = evidence_count + 1,
            source_message_ids_json = ?, locked_by_owner = ?, last_confirmed_at = ?, updated_at = ?
        WHERE id = ?
      `).run(statement, confidence, JSON.stringify(mergedIds), actor === "owner_manual" ? locked : existing.locked_by_owner, now, now, existing.id);
      facetId = existing.id;
      recordEvolutionLog(openId, actor, [{ target: `facet:${existing.id}`, op: "update", before: existing.statement, after: statement }]);
    } else {
      const inserted = db.prepare(`
        INSERT INTO person_facets (
          open_id, dimension, key_slug, statement, scope, confidence, evidence_count,
          source_message_ids_json, status, locked_by_owner, first_seen_at, last_confirmed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'active', ?, ?, ?, ?)
      `).run(openId, input.dimension, keySlug, statement, scope, confidence, JSON.stringify(sourceIds), locked, now, now, now);
      facetId = Number(inserted.lastInsertRowid);
      recordEvolutionLog(openId, actor, [{ target: `facet:${facetId}`, op: "add", after: { dimension: input.dimension, scope, statement } }]);
    }
    db.prepare("UPDATE person_entities SET version = version + 1, updated_at = ? WHERE open_id = ?").run(now, openId);
  })();
  const row = db.prepare("SELECT * FROM person_facets WHERE id = ?").get(facetId) as PersonFacetRow;
  return mapFacetRow(row);
}

export function updatePersonFacet(
  openId: string,
  facetId: number,
  patch: { statement?: string; scope?: string; confidence?: number; status?: "active" | "archived"; lockedByOwner?: boolean },
  actor: PersonEvolutionActor = "owner_manual"
): PersonFacet {
  const existing = db.prepare("SELECT * FROM person_facets WHERE id = ? AND open_id = ?").get(facetId, openId) as PersonFacetRow | undefined;
  if (!existing) throw new Error("未找到对应的认知记录");
  const nextStatement = patch.statement !== undefined ? sanitizePersonText(patch.statement, 160) : existing.statement;
  if (!nextStatement) throw new Error("认知描述不能为空");
  const nextScope = patch.scope !== undefined ? patch.scope : existing.scope;
  if (!validPersonScope(nextScope)) throw new Error("无效的作用域");
  const nextConfidence = patch.confidence !== undefined ? Math.min(1, Math.max(0.1, Number(patch.confidence))) : existing.confidence;
  const nextStatus = patch.status ?? (existing.status as "active" | "archived");
  const nextLocked = patch.lockedByOwner !== undefined ? (patch.lockedByOwner ? 1 : 0) : existing.locked_by_owner;
  const now = nowIso();
  db.transaction(() => {
    db.prepare(`
      UPDATE person_facets
      SET statement = ?, scope = ?, confidence = ?, status = ?, locked_by_owner = ?, updated_at = ?
      WHERE id = ? AND open_id = ?
    `).run(nextStatement, nextScope, nextConfidence, nextStatus, nextLocked, now, facetId, openId);
    db.prepare("UPDATE person_entities SET version = version + 1, updated_at = ? WHERE open_id = ?").run(now, openId);
    recordEvolutionLog(openId, actor, [{
      target: `facet:${facetId}`,
      op: "update",
      before: { statement: existing.statement, scope: existing.scope, status: existing.status, lockedByOwner: Boolean(existing.locked_by_owner) },
      after: { statement: nextStatement, scope: nextScope, status: nextStatus, lockedByOwner: Boolean(nextLocked) }
    }]);
  })();
  return mapFacetRow(db.prepare("SELECT * FROM person_facets WHERE id = ?").get(facetId) as PersonFacetRow);
}

export function deletePersonFacet(openId: string, facetId: number, actor: PersonEvolutionActor = "owner_manual"): boolean {
  const existing = db.prepare("SELECT * FROM person_facets WHERE id = ? AND open_id = ?").get(facetId, openId) as PersonFacetRow | undefined;
  if (!existing) return false;
  const now = nowIso();
  db.transaction(() => {
    db.prepare("UPDATE person_facets SET status = 'archived', updated_at = ? WHERE id = ? AND open_id = ?").run(now, facetId, openId);
    db.prepare("UPDATE person_entities SET version = version + 1, updated_at = ? WHERE open_id = ?").run(now, openId);
    recordEvolutionLog(openId, actor, [{ target: `facet:${facetId}`, op: "archive", before: existing.statement }]);
  })();
  return true;
}

export function addPersonMemory(
  openId: string,
  input: {
    category: PersonMemoryCategory;
    content: string;
    scope?: string;
    importance?: number;
    expiresAt?: string | null;
    sourceMessageId?: number | null;
    lockedByOwner?: boolean;
  },
  actor: PersonEvolutionActor = "owner_manual"
): PersonMemory {
  ensurePersonEntity(openId);
  if (!personMemoryCategories.includes(input.category)) throw new Error("无效的记忆分类");
  const content = sanitizePersonText(input.content, 200);
  if (!content) throw new Error("记忆内容不能为空");
  if (actor !== "owner_manual" && containsPromptInjectionPattern(content)) {
    throw new Error("拒绝写入疑似指令注入内容");
  }
  const scope = input.scope ?? "private";
  if (!validPersonScope(scope)) throw new Error("无效的作用域");
  const importance = Math.min(5, Math.max(1, Math.round(Number(input.importance ?? 3))));
  const now = nowIso();
  let memoryId = 0;
  db.transaction(() => {
    const inserted = db.prepare(`
      INSERT INTO person_memories (
        open_id, category, content, scope, importance, status, expires_at,
        source_message_id, locked_by_owner, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
    `).run(openId, input.category, content, scope, importance, input.expiresAt ?? null, input.sourceMessageId ?? null, input.lockedByOwner ? 1 : 0, now, now);
    memoryId = Number(inserted.lastInsertRowid);
    db.prepare("UPDATE person_entities SET version = version + 1, updated_at = ? WHERE open_id = ?").run(now, openId);
    recordEvolutionLog(openId, actor, [{ target: `memory:${memoryId}`, op: "add", after: { category: input.category, scope, content } }]);
  })();
  return mapMemoryRow(db.prepare("SELECT * FROM person_memories WHERE id = ?").get(memoryId) as PersonMemoryRow);
}

export function updatePersonMemory(
  openId: string,
  memoryId: number,
  patch: { content?: string; scope?: string; importance?: number; status?: "active" | "resolved" | "deleted"; lockedByOwner?: boolean },
  actor: PersonEvolutionActor = "owner_manual"
): PersonMemory {
  const existing = db.prepare("SELECT * FROM person_memories WHERE id = ? AND open_id = ?").get(memoryId, openId) as PersonMemoryRow | undefined;
  if (!existing) throw new Error("未找到对应的记忆记录");
  const nextContent = patch.content !== undefined ? sanitizePersonText(patch.content, 200) : existing.content;
  if (!nextContent) throw new Error("记忆内容不能为空");
  const nextScope = patch.scope !== undefined ? patch.scope : existing.scope;
  if (!validPersonScope(nextScope)) throw new Error("无效的作用域");
  const nextImportance = patch.importance !== undefined ? Math.min(5, Math.max(1, Math.round(Number(patch.importance)))) : existing.importance;
  const nextStatus = patch.status ?? (existing.status as "active" | "resolved" | "deleted");
  const nextLocked = patch.lockedByOwner !== undefined ? (patch.lockedByOwner ? 1 : 0) : existing.locked_by_owner;
  const now = nowIso();
  db.transaction(() => {
    db.prepare(`
      UPDATE person_memories
      SET content = ?, scope = ?, importance = ?, status = ?, locked_by_owner = ?, updated_at = ?
      WHERE id = ? AND open_id = ?
    `).run(nextContent, nextScope, nextImportance, nextStatus, nextLocked, now, memoryId, openId);
    db.prepare("UPDATE person_entities SET version = version + 1, updated_at = ? WHERE open_id = ?").run(now, openId);
    recordEvolutionLog(openId, actor, [{
      target: `memory:${memoryId}`,
      op: "update",
      before: { content: existing.content, scope: existing.scope, status: existing.status },
      after: { content: nextContent, scope: nextScope, status: nextStatus }
    }]);
  })();
  return mapMemoryRow(db.prepare("SELECT * FROM person_memories WHERE id = ?").get(memoryId) as PersonMemoryRow);
}

export function deletePersonMemory(openId: string, memoryId: number, actor: PersonEvolutionActor = "owner_manual"): boolean {
  const existing = db.prepare("SELECT * FROM person_memories WHERE id = ? AND open_id = ?").get(memoryId, openId) as PersonMemoryRow | undefined;
  if (!existing) return false;
  const now = nowIso();
  db.transaction(() => {
    db.prepare("UPDATE person_memories SET status = 'deleted', updated_at = ? WHERE id = ? AND open_id = ?").run(now, memoryId, openId);
    db.prepare("UPDATE person_entities SET version = version + 1, updated_at = ? WHERE open_id = ?").run(now, openId);
    recordEvolutionLog(openId, actor, [{ target: `memory:${memoryId}`, op: "delete", before: existing.content }]);
  })();
  return true;
}

export function recordPersonInteractionTurn(openId: string | null | undefined, interactedAt = nowIso()): void {
  if (!openId || !validPersonOpenId(openId) || !hasPersonTables()) return;
  const current = ensurePersonEntity(openId);
  const nextTurns = current.interactionTurns + 1;
  const nextLevel = computeFamiliarityLevel(nextTurns);
  db.prepare(`
    UPDATE person_entities
    SET interaction_turns = ?, familiarity_level = ?, last_interacted_at = ?, updated_at = ?
    WHERE open_id = ?
  `).run(nextTurns, nextLevel, interactedAt, interactedAt, openId);
}

export function applyExplicitPersonPreference(
  context: { openId: string; chatId: string | null; chatType: string | null; messageId: number },
  rawInput: unknown
): { success: boolean; text: string; updated?: boolean; lockedByOwner?: boolean; entity?: PersonEntity } {
  if (!validPersonOpenId(context.openId)) {
    return { success: false, text: "无法识别当前对话人 open_id，未更新个人偏好。" };
  }
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return { success: false, text: "参数格式无效。" };
  }
  const input = rawInput as Record<string, unknown>;
  const field = typeof input.field === "string" ? input.field : "";
  if (!personPreferenceFields.includes(field as PersonPreferenceField)) {
    return { success: false, text: "不支持的偏好字段；仅允许修改称呼、语气、表达习惯或避雷备注。" };
  }
  const maxLen = field === "preferred_address" ? 24 : 120;
  const value = sanitizePersonText(input.value, maxLen);
  const reason = sanitizePersonText(input.reason, 160);
  if (!value || !reason) {
    return { success: false, text: "偏好值和原因摘要不能为空。" };
  }
  if (containsPromptInjectionPattern(value) || containsPromptInjectionPattern(reason)) {
    return { success: false, text: "偏好内容包含受限指令片段，已拒绝写入；仅支持记录纯个人称呼或表达习惯。" };
  }

  // Per-message rate limit to prevent runaway writes inside a single turn.
  const usedCount = (db.prepare(`
    SELECT COUNT(*) AS count FROM person_evolution_logs
    WHERE open_id = ? AND actor = 'explicit_tool' AND from_message_id = ?
  `).get(context.openId, context.messageId) as { count: number } | undefined)?.count ?? 0;
  if (usedCount >= maxExplicitUpdatesPerMessage) {
    return { success: false, text: "本轮已达到个人偏好写入次数上限（2 次），请勿重复写入。" };
  }

  const current = ensurePersonEntity(context.openId);
  const locked = new Set<PersonLockableField>(current.lockedFields);
  const now = nowIso();

  if (field === "boundary_note") {
    const scope = context.chatType === "p2p" ? "private" : (context.chatId && /^oc_[A-Za-z0-9_-]+$/.test(context.chatId) ? `group:${context.chatId}` : "private");
    const slug = normalizeKeySlug(value.slice(0, 28));
    const existingFacet = db.prepare(`
      SELECT * FROM person_facets
      WHERE open_id = ? AND dimension = 'boundary' AND key_slug = ? AND scope = ? AND status = 'active'
    `).get(context.openId, slug, scope) as PersonFacetRow | undefined;
    if (existingFacet?.locked_by_owner) {
      return { success: true, updated: false, lockedByOwner: true, text: "该避雷条目已由管理员锁定，本轮将口头遵守但未改写档案。" };
    }
    db.transaction(() => {
      if (existingFacet) {
        const mergedIds = [...new Set([...parseJsonNumberArray(existingFacet.source_message_ids_json), context.messageId])].slice(-5);
        db.prepare(`
          UPDATE person_facets
          SET statement = ?, confidence = 0.9, evidence_count = evidence_count + 1,
              source_message_ids_json = ?, last_confirmed_at = ?, updated_at = ?
          WHERE id = ?
        `).run(value, JSON.stringify(mergedIds), now, now, existingFacet.id);
      } else {
        db.prepare(`
          INSERT INTO person_facets (
            open_id, dimension, key_slug, statement, scope, confidence, evidence_count,
            source_message_ids_json, status, locked_by_owner, first_seen_at, last_confirmed_at, updated_at
          ) VALUES (?, 'boundary', ?, ?, ?, 0.9, 1, ?, 'active', 0, ?, ?, ?)
        `).run(context.openId, slug, value, scope, JSON.stringify([context.messageId]), now, now, now);
      }
      db.prepare("UPDATE person_entities SET version = version + 1, updated_at = ? WHERE open_id = ?").run(now, context.openId);
      recordEvolutionLog(
        context.openId,
        "explicit_tool",
        [{ target: `facet:boundary:${slug}`, op: "upsert", before: existingFacet?.statement ?? null, after: value, reason }],
        { chatId: context.chatId, fromMessageId: context.messageId, toMessageId: context.messageId }
      );
    })();
    return { success: true, updated: true, entity: ensurePersonEntity(context.openId), text: JSON.stringify({ status: "saved", field, value, scope }) };
  }

  const columnMap: Record<Exclude<PersonPreferenceField, "boundary_note">, { column: string; lockKey: PersonLockableField; prop: keyof PersonEntity }> = {
    preferred_address: { column: "preferred_address", lockKey: "preferred_address", prop: "preferredAddress" },
    tone_preference: { column: "tone_preference", lockKey: "tone_preference", prop: "tonePreference" },
    communication_style: { column: "communication_style", lockKey: "communication_style", prop: "communicationStyle" }
  };
  const mapping = columnMap[field as Exclude<PersonPreferenceField, "boundary_note">];
  if (locked.has(mapping.lockKey)) {
    return {
      success: true,
      updated: false,
      lockedByOwner: true,
      entity: current,
      text: JSON.stringify({ status: "locked_by_owner", field, message: "该字段已由管理员锁定，自动工具不可覆盖，本轮仅口头配合。" })
    };
  }
  const previous = current[mapping.prop];
  db.transaction(() => {
    db.prepare(`UPDATE person_entities SET ${mapping.column} = ?, version = version + 1, updated_at = ? WHERE open_id = ?`)
      .run(value, now, context.openId);
    recordEvolutionLog(
      context.openId,
      "explicit_tool",
      [{ target: `entity.${String(mapping.prop)}`, op: "update", before: previous, after: value, reason }],
      { chatId: context.chatId, fromMessageId: context.messageId, toMessageId: context.messageId }
    );
  })();
  const updatedEntity = ensurePersonEntity(context.openId);
  return {
    success: true,
    updated: true,
    entity: updatedEntity,
    text: JSON.stringify({ status: "saved", field, value, version: updatedEntity.version })
  };
}

function enforceScopeBoundaryForFacet(sourceScope: string, dimension: PersonFacetDimension, promoteToShared?: boolean): string {
  if (promoteToShared && shareableFacetDimensions.has(dimension)) {
    return "shared";
  }
  return validPersonScope(sourceScope) ? sourceScope : "private";
}

function enforceScopeBoundaryForMemory(sourceScope: string, promoteToShared?: boolean): string {
  // Private conversation memories must never leak into shared/group scope automatically.
  if (sourceScope === "private") return "private";
  if (promoteToShared && sourceScope.startsWith("group:")) return "shared";
  return validPersonScope(sourceScope) ? sourceScope : "private";
}

function enforceScopeCapacity(openId: string, scope: string, now: string): void {
  const facets = db.prepare(`
    SELECT id FROM person_facets
    WHERE open_id = ? AND scope = ? AND status = 'active' AND locked_by_owner = 0
    ORDER BY confidence DESC, evidence_count DESC, last_confirmed_at DESC
  `).all(openId, scope) as Array<{ id: number }>;
  const lockedFacetCount = (db.prepare(`
    SELECT COUNT(*) AS count FROM person_facets
    WHERE open_id = ? AND scope = ? AND status = 'active' AND locked_by_owner = 1
  `).get(openId, scope) as { count: number }).count;
  const allowedUnlockedFacets = Math.max(0, maxActiveFacetsPerScope - lockedFacetCount);
  if (facets.length > allowedUnlockedFacets) {
    const toArchive = facets.slice(allowedUnlockedFacets);
    const stmt = db.prepare("UPDATE person_facets SET status = 'archived', updated_at = ? WHERE id = ?");
    for (const item of toArchive) stmt.run(now, item.id);
  }

  const memories = db.prepare(`
    SELECT id FROM person_memories
    WHERE open_id = ? AND scope = ? AND status = 'active' AND locked_by_owner = 0
    ORDER BY importance DESC, updated_at DESC
  `).all(openId, scope) as Array<{ id: number }>;
  const lockedMemoryCount = (db.prepare(`
    SELECT COUNT(*) AS count FROM person_memories
    WHERE open_id = ? AND scope = ? AND status = 'active' AND locked_by_owner = 1
  `).get(openId, scope) as { count: number }).count;
  const allowedUnlockedMemories = Math.max(0, maxActiveMemoriesPerScope - lockedMemoryCount);
  if (memories.length > allowedUnlockedMemories) {
    const toExpire = memories.slice(allowedUnlockedMemories);
    const stmt = db.prepare("UPDATE person_memories SET status = 'expired', updated_at = ? WHERE id = ?");
    for (const item of toExpire) stmt.run(now, item.id);
  }
}

const ambientAllowedFacetDimensions = new Set<PersonFacetDimension>(["identity", "role", "domain", "relationship"]);
const ambientSharedEligibleDimensions = new Set<PersonFacetDimension>(["identity", "role", "domain"]);
const ambientAllowedMemoryCategories = new Set<PersonMemoryCategory>(["project_context", "milestone", "commitment"]);

export function applyPersonEvolutionPatch(
  openId: string,
  meta: {
    scope: string;
    chatId: string | null;
    fromMessageId: number | null;
    toMessageId: number | null;
    messageIds?: number[];
    actor?: PersonEvolutionActor;
    advanceEntityCursor?: boolean;
    ambientMode?: boolean;
  },
  patch: PersonEvolutionPatch
): { entity: PersonEntity; changes: PersonEvolutionChange[] } {
  const current = ensurePersonEntity(openId);
  const ambientMode = meta.ambientMode === true;
  const actor: PersonEvolutionActor = meta.actor ?? (ambientMode ? "group_ambient_digest" : "async_extractor");
  const advanceEntityCursor = meta.advanceEntityCursor ?? !ambientMode;
  const sourceScope = validPersonScope(meta.scope) ? meta.scope : "private";
  const locked = new Set<PersonLockableField>(current.lockedFields);
  const now = nowIso();
  const changes: PersonEvolutionChange[] = [];
  const touchedScopes = new Set<string>([sourceScope]);
  const evidenceIds = (meta.messageIds ?? (meta.toMessageId ? [meta.toMessageId] : [])).filter((id) => Number.isInteger(id) && id > 0).slice(-5);

  db.transaction(() => {
    const next = { ...current, domainTags: [...current.domainTags] };
    const profile = patch.profilePatch;
    let profileChanged = false;

    const tryUpdateProfile = <K extends keyof PersonEntity>(
      prop: K,
      lockName: PersonLockableField,
      raw: string | null | undefined,
      maxLen: number
    ) => {
      if (raw === undefined || raw === null || locked.has(lockName)) return;
      const cleaned = sanitizePersonText(raw, maxLen);
      if (!cleaned || containsPromptInjectionPattern(cleaned)) return;
      if (next[prop] !== cleaned) {
        changes.push({ target: `entity.${String(prop)}`, op: "update", before: next[prop], after: cleaned });
        (next as Record<string, unknown>)[String(prop)] = cleaned;
        profileChanged = true;
      }
    };

    if (profile) {
      if (ambientMode) {
        // Ambient group observation only fills blank objective role/department and appends domain tags.
        if (!next.roleTitle) tryUpdateProfile("roleTitle", "role_title", profile.roleTitle, 80);
        if (!next.department) tryUpdateProfile("department", "department", profile.department, 80);
      } else {
        // Never overwrite preferred_address/tone/style if already populated unless blank; explicit tool/owner wins.
        if (!next.preferredAddress) tryUpdateProfile("preferredAddress", "preferred_address", profile.preferredAddress, 24);
        tryUpdateProfile("roleTitle", "role_title", profile.roleTitle, 80);
        if (!next.department) tryUpdateProfile("department", "department", profile.department, 80);
        tryUpdateProfile("relationship", "relationship", profile.relationship, 80);
        if (!next.tonePreference) tryUpdateProfile("tonePreference", "tone_preference", profile.tonePreference, 160);
        if (!next.communicationStyle) tryUpdateProfile("communicationStyle", "communication_style", profile.communicationStyle, 200);
        // Only let summary evolve freely in private or shared context; in group context keep summary focused on public work persona unless blank.
        if (sourceScope === "private" || !next.summary) {
          tryUpdateProfile("summary", "summary", profile.summary, 280);
        }
      }
      if (Array.isArray(profile.domainTagsAdd) && !locked.has("domain_tags")) {
        const merged = [...next.domainTags];
        const seen = new Set(merged);
        for (const rawTag of profile.domainTagsAdd) {
          const tag = sanitizePersonText(rawTag, 32);
          if (!tag || seen.has(tag) || containsPromptInjectionPattern(tag)) continue;
          seen.add(tag);
          merged.push(tag);
          if (merged.length >= 12) break;
        }
        if (merged.length !== next.domainTags.length) {
          changes.push({ target: "entity.domainTags", op: "merge", before: next.domainTags, after: merged });
          next.domainTags = merged;
          profileChanged = true;
        }
      }
    }

    for (const op of patch.facetOps ?? []) {
      if (op.op === "reinforce") {
        const existing = db.prepare("SELECT * FROM person_facets WHERE id = ? AND open_id = ? AND status = 'active'").get(op.id, openId) as PersonFacetRow | undefined;
        if (!existing) continue;
        if (ambientMode && existing.scope === "private") continue;
        const nextConfidence = Number(Math.min(0.95, existing.confidence + (ambientMode ? 0.1 : 0.15)).toFixed(2));
        const mergedIds = [...new Set([...parseJsonNumberArray(existing.source_message_ids_json), ...evidenceIds])].slice(-5);
        db.prepare(`
          UPDATE person_facets
          SET confidence = ?, evidence_count = evidence_count + 1, source_message_ids_json = ?,
              last_confirmed_at = ?, updated_at = ?
          WHERE id = ?
        `).run(nextConfidence, JSON.stringify(mergedIds), now, now, existing.id);
        changes.push({ target: `facet:${existing.id}`, op: "reinforce", before: existing.confidence, after: nextConfidence, reason: sanitizePersonText(op.reason, 120) });
      } else if (op.op === "add") {
        if (!personFacetDimensions.includes(op.dimension)) continue;
        if (ambientMode && !ambientAllowedFacetDimensions.has(op.dimension)) continue;
        const statement = sanitizePersonText(op.statement, 160);
        if (!statement || containsPromptInjectionPattern(statement)) continue;
        const allowShared = ambientMode ? (Boolean(op.promoteToShared) && ambientSharedEligibleDimensions.has(op.dimension)) : op.promoteToShared;
        const targetScope = enforceScopeBoundaryForFacet(sourceScope, op.dimension, allowShared);
        if (ambientMode && targetScope === "private") continue;
        touchedScopes.add(targetScope);
        const keySlug = normalizeKeySlug(op.keySlug || statement.slice(0, 32));
        const existing = db.prepare(`
          SELECT * FROM person_facets
          WHERE open_id = ? AND dimension = ? AND key_slug = ? AND scope = ? AND status = 'active'
        `).get(openId, op.dimension, keySlug, targetScope) as PersonFacetRow | undefined;
        if (existing) {
          if (existing.locked_by_owner) continue;
          const nextConfidence = Number(Math.min(0.95, existing.confidence + (ambientMode ? 0.1 : 0.15)).toFixed(2));
          const mergedIds = [...new Set([...parseJsonNumberArray(existing.source_message_ids_json), ...evidenceIds])].slice(-5);
          db.prepare(`
            UPDATE person_facets
            SET statement = ?, confidence = ?, evidence_count = evidence_count + 1,
                source_message_ids_json = ?, last_confirmed_at = ?, updated_at = ?
            WHERE id = ?
          `).run(statement, nextConfidence, JSON.stringify(mergedIds), now, now, existing.id);
          changes.push({ target: `facet:${existing.id}`, op: "reinforce_update", before: existing.statement, after: statement, reason: sanitizePersonText(op.reason, 120) });
        } else {
          const initialConfidence = ambientMode ? 0.5 : (op.selfReported ? 0.75 : 0.55);
          const inserted = db.prepare(`
            INSERT INTO person_facets (
              open_id, dimension, key_slug, statement, scope, confidence, evidence_count,
              source_message_ids_json, status, locked_by_owner, first_seen_at, last_confirmed_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'active', 0, ?, ?, ?)
          `).run(openId, op.dimension, keySlug, statement, targetScope, initialConfidence, JSON.stringify(evidenceIds), now, now, now);
          changes.push({ target: `facet:${inserted.lastInsertRowid}`, op: "add", after: { dimension: op.dimension, scope: targetScope, statement }, reason: sanitizePersonText(op.reason, 120) });
        }
      } else if (op.op === "revise") {
        const existing = db.prepare("SELECT * FROM person_facets WHERE id = ? AND open_id = ? AND status = 'active'").get(op.id, openId) as PersonFacetRow | undefined;
        if (!existing || existing.locked_by_owner) continue;
        if (ambientMode && (existing.scope === "private" || !ambientAllowedFacetDimensions.has(existing.dimension as PersonFacetDimension))) continue;
        const newStatement = sanitizePersonText(op.newStatement, 160);
        if (!newStatement || containsPromptInjectionPattern(newStatement) || newStatement === existing.statement) continue;
        touchedScopes.add(existing.scope);
        db.prepare("UPDATE person_facets SET status = 'superseded', updated_at = ? WHERE id = ?").run(now, existing.id);
        const inserted = db.prepare(`
          INSERT INTO person_facets (
            open_id, dimension, key_slug, statement, scope, confidence, evidence_count,
            source_message_ids_json, status, locked_by_owner, first_seen_at, last_confirmed_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'active', 0, ?, ?, ?)
        `).run(openId, existing.dimension, existing.key_slug, newStatement, existing.scope, ambientMode ? Math.min(0.65, Math.max(0.5, existing.confidence)) : Math.max(0.65, existing.confidence), JSON.stringify(evidenceIds), now, now, now);
        db.prepare("UPDATE person_facets SET superseded_by_id = ? WHERE id = ?").run(Number(inserted.lastInsertRowid), existing.id);
        changes.push({ target: `facet:${existing.id}->${inserted.lastInsertRowid}`, op: "revise", before: existing.statement, after: newStatement, reason: sanitizePersonText(op.reason, 120) });
      } else if (op.op === "archive") {
        const existing = db.prepare("SELECT * FROM person_facets WHERE id = ? AND open_id = ? AND status = 'active'").get(op.id, openId) as PersonFacetRow | undefined;
        if (!existing || existing.locked_by_owner) continue;
        if (ambientMode && existing.scope === "private") continue;
        db.prepare("UPDATE person_facets SET status = 'archived', updated_at = ? WHERE id = ?").run(now, existing.id);
        changes.push({ target: `facet:${existing.id}`, op: "archive", before: existing.statement, reason: sanitizePersonText(op.reason, 120) });
      }
    }

    for (const op of patch.memoryOps ?? []) {
      if (op.op === "add") {
        if (!personMemoryCategories.includes(op.category)) continue;
        if (ambientMode && !ambientAllowedMemoryCategories.has(op.category)) continue;
        const content = sanitizePersonText(op.content, 200);
        if (!content || containsPromptInjectionPattern(content)) continue;
        const targetScope = enforceScopeBoundaryForMemory(sourceScope, ambientMode ? false : op.promoteToShared);
        if (ambientMode && targetScope === "private") continue;
        touchedScopes.add(targetScope);
        // Deduplicate exact content inside same scope.
        const dup = db.prepare(`
          SELECT id FROM person_memories
          WHERE open_id = ? AND scope = ? AND status = 'active' AND content = ?
        `).get(openId, targetScope, content) as { id: number } | undefined;
        if (dup) continue;
        const importance = Math.min(ambientMode ? 4 : 5, Math.max(1, Math.round(Number(op.importance ?? 3))));
        const expiresAt = typeof op.ttlDays === "number" && Number.isFinite(op.ttlDays) && op.ttlDays > 0
          ? new Date(Date.now() + Math.min(365, op.ttlDays) * 86_400_000).toISOString()
          : null;
        const inserted = db.prepare(`
          INSERT INTO person_memories (
            open_id, category, content, scope, importance, status, expires_at,
            source_message_id, locked_by_owner, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, 0, ?, ?)
        `).run(openId, op.category, content, targetScope, importance, expiresAt, meta.toMessageId ?? null, now, now);
        changes.push({ target: `memory:${inserted.lastInsertRowid}`, op: "add", after: { category: op.category, scope: targetScope, content }, reason: sanitizePersonText(op.reason, 120) });
      } else if (op.op === "resolve") {
        const existing = db.prepare("SELECT * FROM person_memories WHERE id = ? AND open_id = ? AND status = 'active'").get(op.id, openId) as PersonMemoryRow | undefined;
        if (!existing || existing.locked_by_owner) continue;
        if (ambientMode && existing.scope === "private") continue;
        db.prepare("UPDATE person_memories SET status = 'resolved', updated_at = ? WHERE id = ?").run(now, existing.id);
        changes.push({ target: `memory:${existing.id}`, op: "resolve", before: existing.content, reason: sanitizePersonText(op.reason, 120) });
      }
    }

    for (const scope of touchedScopes) {
      enforceScopeCapacity(openId, scope, now);
    }

    const nextLastEvolved = advanceEntityCursor
      ? Math.max(current.lastEvolvedMessageId, meta.toMessageId ?? 0)
      : current.lastEvolvedMessageId;
    const nextVersion = changes.length > 0 ? current.version + 1 : current.version;
    if (profileChanged || changes.length > 0 || nextLastEvolved !== current.lastEvolvedMessageId) {
      db.prepare(`
        UPDATE person_entities
        SET preferred_address = ?, role_title = ?, department = ?, relationship = ?,
            tone_preference = ?, communication_style = ?, domain_tags_json = ?,
            summary = ?, last_evolved_message_id = ?, version = ?, updated_at = ?
        WHERE open_id = ?
      `).run(
        next.preferredAddress,
        next.roleTitle,
        next.department,
        next.relationship,
        next.tonePreference,
        next.communicationStyle,
        JSON.stringify(next.domainTags),
        next.summary,
        nextLastEvolved,
        nextVersion,
        now,
        openId
      );
    }
    if (changes.length > 0 || !ambientMode) {
      recordEvolutionLog(openId, actor, changes, {
        chatId: meta.chatId,
        fromMessageId: meta.fromMessageId,
        toMessageId: meta.toMessageId
      });
    }
  })();

  return { entity: ensurePersonEntity(openId), changes };
}

export function decayStalePersonFacetsAndMemories(referenceIso = nowIso()): { archivedFacets: number; expiredMemories: number } {
  if (!hasPersonTables()) return { archivedFacets: 0, expiredMemories: 0 };
  const cutoffIso = new Date(new Date(referenceIso).getTime() - 60 * 86_400_000).toISOString();
  const archivedFacets = db.prepare(`
    UPDATE person_facets
    SET status = 'archived', updated_at = ?
    WHERE status = 'active'
      AND locked_by_owner = 0
      AND confidence < 0.70
      AND last_confirmed_at < ?
  `).run(referenceIso, cutoffIso).changes;

  const expiredMemories = db.prepare(`
    UPDATE person_memories
    SET status = 'expired', updated_at = ?
    WHERE status = 'active'
      AND locked_by_owner = 0
      AND expires_at IS NOT NULL
      AND expires_at <= ?
  `).run(referenceIso, referenceIso).changes;

  return { archivedFacets, expiredMemories };
}

function allowedScopesForContext(chatType?: string | null, chatId?: string | null): string[] {
  if (chatType === "p2p") {
    return ["shared", "private"];
  }
  if (chatId && /^oc_[A-Za-z0-9_-]+$/.test(chatId)) {
    return ["shared", `group:${chatId}`];
  }
  return ["shared"];
}

export function formatPersonEntityPrompt(
  openId: string | null | undefined,
  options: { chatType?: string | null; chatId?: string | null; maxChars?: number } = {}
): string {
  if (!openId || !validPersonOpenId(openId) || !hasPersonTables()) return "";
  const entity = getPersonEntity(openId);
  if (!entity) return "";

  const isPrivate = options.chatType === "p2p";
  const scopes = allowedScopesForContext(options.chatType, options.chatId);
  const placeholders = scopes.map(() => "?").join(", ");

  const facets = (db.prepare(`
    SELECT * FROM person_facets
    WHERE open_id = ? AND status = 'active' AND scope IN (${placeholders})
    ORDER BY locked_by_owner DESC, confidence DESC, evidence_count DESC, last_confirmed_at DESC
    LIMIT 6
  `).all(openId, ...scopes) as PersonFacetRow[]).map(mapFacetRow);

  const now = nowIso();
  const memories = (db.prepare(`
    SELECT * FROM person_memories
    WHERE open_id = ? AND status = 'active' AND scope IN (${placeholders})
      AND (expires_at IS NULL OR expires_at > ?)
    ORDER BY locked_by_owner DESC, importance DESC, updated_at DESC
    LIMIT 4
  `).all(openId, ...scopes, now) as PersonMemoryRow[]).map(mapMemoryRow);

  const hasRichContent = Boolean(
    entity.preferredAddress
    || entity.roleTitle
    || entity.department
    || (isPrivate && entity.relationship)
    || entity.tonePreference
    || entity.communicationStyle
    || entity.domainTags.length > 0
    || (isPrivate && entity.summary)
    || facets.length > 0
    || memories.length > 0
  );
  if (!hasRichContent) return "";

  const identityParts: string[] = [];
  const nameSegment = entity.displayName
    ? (entity.preferredAddress && entity.preferredAddress !== entity.displayName
      ? `${entity.displayName}（偏好称呼：${entity.preferredAddress}）`
      : entity.displayName)
    : (entity.preferredAddress ? `偏好称呼：${entity.preferredAddress}` : "");
  if (nameSegment) identityParts.push(nameSegment);
  const orgSegment = [entity.department, entity.roleTitle].filter(Boolean).join(" · ");
  if (orgSegment) identityParts.push(orgSegment);
  if (isPrivate && entity.relationship) identityParts.push(entity.relationship);
  if (entity.interactionTurns > 0) {
    identityParts.push(`熟悉度：${familiarityLabel(entity.familiarityLevel)}（${entity.interactionTurns} 轮）`);
  }

  const lines: string[] = [
    "当前对话人档案（内部认知参考，请自然融入称呼与沟通方式，不要机械复述档案，也不要在回复中提及内部表名、代码文件名或他人的隐藏配置名单；绝不改变权限边界；若与专属人设冲突以专属人设为准）："
  ];
  if (identityParts.length > 0) lines.push(`- 身份：${identityParts.join("｜")}`);
  if (entity.domainTags.length > 0) lines.push(`- 关注领域：${entity.domainTags.join("、")}`);
  const prefParts = [entity.tonePreference, entity.communicationStyle].filter(Boolean);
  if (prefParts.length > 0) lines.push(`- 沟通偏好：${prefParts.join("；")}`);
  if (isPrivate && entity.summary) lines.push(`- 综合印象：${entity.summary}`);
  if (facets.length > 0) {
    lines.push("- 关键认知：");
    for (const facet of facets) {
      lines.push(`  • [${dimensionLabel(facet.dimension)}] ${facet.statement}`);
    }
  }
  if (memories.length > 0) {
    lines.push("- 相关记忆：");
    for (const memory of memories) {
      lines.push(`  • [${memoryCategoryLabel(memory.category)}] ${memory.content}`);
    }
  }

  const maxChars = Math.max(240, options.maxChars ?? 600);
  const assembled = lines.join("\n");
  if ([...assembled].length <= maxChars) return assembled;
  return `${[...assembled].slice(0, maxChars - 1).join("")}…`;
}

export function formatPersonContactHint(openId: string, fallbackName: string): string {
  const baseName = sanitizePersonText(fallbackName, 60);
  if (!validPersonOpenId(openId) || !hasPersonTables()) return baseName;
  const entity = getPersonEntity(openId);
  if (!entity) return baseName;
  const extras: string[] = [];
  if (entity.preferredAddress && entity.preferredAddress !== baseName) {
    extras.push(`常称${entity.preferredAddress}`);
  }
  const roleOrDept = [entity.roleTitle, entity.department].filter(Boolean).join("/");
  if (roleOrDept) extras.push(roleOrDept);
  return extras.length > 0 ? `${baseName || entity.displayName}（${extras.join("｜")}）` : (baseName || entity.displayName);
}
