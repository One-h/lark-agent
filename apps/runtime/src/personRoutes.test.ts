import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setGroupDigestExtractor, setPersonEvolutionExtractor } from "@lark-agent/conversation-runtime";
import { createRuntime } from "./index.js";

test("person entity REST API supports list, detail, patch/lock, facets, memories, evolutions, and dry-run evolve", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "lark-person-routes-"));
  const runtime = createRuntime({
    databasePath: path.join(root, "test.sqlite"),
    mode: "shadow",
    trustedSenderIds: [],
    runtimeToken: "person-secret"
  });
  const headers = { authorization: "Bearer person-secret" };
  try {
    // Auth & validation guards.
    assert.equal((await runtime.app.inject({ method: "GET", url: "/v1/persons" })).statusCode, 401);
    assert.equal((await runtime.app.inject({ method: "GET", url: "/v1/persons/invalid", headers })).statusCode, 400);

    // Seed contact and confirm list/detail auto-syncs.
    const now = new Date().toISOString();
    runtime.store.db.prepare("INSERT INTO contacts (open_id, name, department, updated_at) VALUES (?, ?, ?, ?)")
      .run("ou_alpha", "林夏", "产品部", now);

    const listRes = await runtime.app.inject({ method: "GET", url: "/v1/persons?q=林夏", headers });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.json().items.length, 1);
    assert.equal(listRes.json().items[0].openId, "ou_alpha");

    // Patch entity + lock preferred_address.
    const patchRes = await runtime.app.inject({
      method: "PATCH",
      url: "/v1/persons/ou_alpha",
      headers,
      payload: {
        preferredAddress: "夏姐",
        roleTitle: "增长产品负责人",
        domainTags: ["图文增长", "选品"],
        lockedFields: ["preferred_address"]
      }
    });
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.json().entity.preferredAddress, "夏姐");
    assert.deepEqual(patchRes.json().entity.lockedFields, ["preferred_address"]);

    // Reject unknown fields.
    assert.equal(
      (await runtime.app.inject({ method: "PATCH", url: "/v1/persons/ou_alpha", headers, payload: { unknownField: "x" } })).statusCode,
      400
    );

    // Facet CRUD.
    const createFacet = await runtime.app.inject({
      method: "POST",
      url: "/v1/persons/ou_alpha/facets",
      headers,
      payload: { dimension: "style", statement: "看方案先看用户价值和转化路径", scope: "shared", lockedByOwner: true }
    });
    assert.equal(createFacet.statusCode, 200);
    const facetId = createFacet.json().facet.id as number;
    assert.equal(createFacet.json().facet.lockedByOwner, true);

    const updateFacet = await runtime.app.inject({
      method: "PATCH",
      url: `/v1/persons/ou_alpha/facets/${facetId}`,
      headers,
      payload: { statement: "看方案习惯先看北极星指标与转化路径" }
    });
    assert.equal(updateFacet.statusCode, 200);
    assert.equal(updateFacet.json().facet.statement, "看方案习惯先看北极星指标与转化路径");

    // Memory CRUD.
    const createMemory = await runtime.app.inject({
      method: "POST",
      url: "/v1/persons/ou_alpha/memories",
      headers,
      payload: { category: "commitment", content: "私聊约定：双周同步一次实验复盘", scope: "private", importance: 4 }
    });
    assert.equal(createMemory.statusCode, 200);
    const memoryId = createMemory.json().memory.id as number;

    // Prompt preview enforces private vs group separation.
    const detailRes = await runtime.app.inject({ method: "GET", url: "/v1/persons/ou_alpha", headers });
    assert.equal(detailRes.statusCode, 200);
    assert.match(detailRes.json().promptPreview.privateChat, /双周同步一次实验复盘/);
    assert.doesNotMatch(detailRes.json().promptPreview.groupChat, /双周同步一次实验复盘/);
    assert.match(detailRes.json().promptPreview.groupChat, /北极星指标与转化路径/);

    // Manual evolve endpoint with dryRun + real run.
    runtime.store.db.prepare(`
      INSERT INTO lark_messages (
        chat_id, chat_type, sender_id, sender_type, direction, content,
        reply_status, reply_delivery_text, reply_sent_at, raw_json, received_at, created_at
      ) VALUES ('oc_p2p_alpha', 'p2p', 'ou_alpha', 'user', 'inbound', '以后帮我多关注欧美区投放数据', 'sent', '好的夏姐', ?, '{}', ?, ?)
    `).run(now, now, now);

    setPersonEvolutionExtractor(async () => ({
      profilePatch: { domainTagsAdd: ["欧美投放"] },
      facetOps: [{ op: "add", dimension: "domain", keySlug: "us_ads", statement: "重点关注欧美区投放数据", promoteToShared: true, reason: "用户提及" }],
      memoryOps: []
    }));

    const dryRes = await runtime.app.inject({ method: "POST", url: "/v1/persons/ou_alpha/evolve", headers, payload: { dryRun: true } });
    assert.equal(dryRes.statusCode, 200);
    assert.equal(dryRes.json().status, "dry_run");

    const evolveRes = await runtime.app.inject({ method: "POST", url: "/v1/persons/ou_alpha/evolve", headers, payload: {} });
    assert.equal(evolveRes.statusCode, 200);
    assert.equal(evolveRes.json().status, "updated");
    assert(evolveRes.json().entity.domainTags.includes("欧美投放"));

    // Evolution history endpoint records manual + async logs.
    const logsRes = await runtime.app.inject({ method: "GET", url: "/v1/persons/ou_alpha/evolutions", headers });
    assert.equal(logsRes.statusCode, 200);
    assert(logsRes.json().items.length >= 3);

    // Delete memory & facet.
    assert.equal((await runtime.app.inject({ method: "DELETE", url: `/v1/persons/ou_alpha/memories/${memoryId}`, headers })).statusCode, 200);
    assert.equal((await runtime.app.inject({ method: "DELETE", url: `/v1/persons/ou_alpha/facets/${facetId}`, headers })).statusCode, 200);

    // Group ambient digest settings (default all -> allowlist) and manual run route.
    runtime.store.setSetting("lark.chat.name:oc_ambient_1", "算法讨论群");
    runtime.store.db.prepare(`
      INSERT INTO lark_messages (
        chat_id, chat_type, sender_id, sender_type, direction, content,
        reply_status, raw_json, received_at, created_at
      ) VALUES ('oc_ambient_1', 'group', 'ou_alpha', 'user', 'inbound', '我在群里同步一下增长实验的新口径和归因规则', 'skipped', '{}', ?, ?)
    `).run(now, now);

    const gdGet = await runtime.app.inject({ method: "GET", url: "/v1/persons/group-digest/settings", headers });
    assert.equal(gdGet.statusCode, 200);
    assert.equal(gdGet.json().enabled, true);
    assert.equal(gdGet.json().mode, "all");
    assert.equal(gdGet.json().groups[0].chatId, "oc_ambient_1");
    assert.equal(gdGet.json().groups[0].title, "算法讨论群");

    const gdPut = await runtime.app.inject({
      method: "PUT",
      url: "/v1/persons/group-digest/settings",
      headers,
      payload: { mode: "allowlist", allowlist: ["oc_ambient_1"], batchThreshold: 25, idleHours: 4 }
    });
    assert.equal(gdPut.statusCode, 200);
    assert.equal(gdPut.json().mode, "allowlist");
    assert.deepEqual(gdPut.json().allowlist, ["oc_ambient_1"]);
    assert.equal(gdPut.json().batchThreshold, 25);

    setGroupDigestExtractor(async () => ({
      participants: [{
        openId: "ou_alpha",
        patch: {
          profilePatch: { domainTagsAdd: ["增长归因"] },
          facetOps: [{ op: "add", dimension: "domain", keySlug: "growth_attr", statement: "负责增长实验口径与归因规则", promoteToShared: true, reason: "群内同步" }],
          memoryOps: []
        }
      }]
    }));
    const gdRun = await runtime.app.inject({
      method: "POST",
      url: "/v1/persons/group-digest/run",
      headers,
      payload: { chatId: "oc_ambient_1" }
    });
    assert.equal(gdRun.statusCode, 200);
    assert.equal(gdRun.json().status, "updated");
    assert.equal(gdRun.json().updatedPersons[0].openId, "ou_alpha");
  } finally {
    setGroupDigestExtractor(null);
    setPersonEvolutionExtractor(null);
    runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
