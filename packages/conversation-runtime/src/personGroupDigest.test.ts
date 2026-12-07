import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteAgentStore } from "@lark-agent/adapter-sqlite";
import {
  addPersonFacet,
  addPersonMemory,
  anchorGroupDigestWatermark,
  configureConversationRuntime,
  digestGroupAmbientMessages,
  ensurePersonEntity,
  findGroupDigestCandidates,
  getGroupDigestSettings,
  isGroupDigestIncluded,
  isSubstantiveAmbientMessage,
  listGroupDigestStatuses,
  listPersonEvolutionLogs,
  listPersonFacets,
  listPersonMemories,
  patchPersonEntity,
  resetGroupDigestBackoff,
  setGroupDigestExtractor,
  tickPersonGroupDigest,
  updateGroupDigestSettings
} from "./index.js";

function withTempStore<T>(fn: (store: SqliteAgentStore) => Promise<T> | T): Promise<T> | T {
  const root = mkdtempSync(path.join(tmpdir(), "lark-group-digest-"));
  const store = new SqliteAgentStore(path.join(root, "test.sqlite"));
  configureConversationRuntime({
    database: store.db,
    larkStickerDirectory: path.join(root, "stickers"),
    repoRoot: root,
    workspaceRoot: root,
    taskOutputDir: path.join(root, "tasks")
  });
  const finish = () => {
    setGroupDigestExtractor(null);
    resetGroupDigestBackoff();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const result = fn(store);
    if (result && typeof (result as Promise<T>).then === "function") {
      return (result as Promise<T>).finally(finish);
    }
    finish();
    return result;
  } catch (error) {
    finish();
    throw error;
  }
}

test("group ambient digest defaults to all groups, supports denylist and allowlist modes, and filters filler noise", async () => {
  await withTempStore(() => {
    assert.equal(isSubstantiveAmbientMessage("收到"), false);
    assert.equal(isSubstantiveAmbientMessage("OK"), false);
    assert.equal(isSubstantiveAmbientMessage("+1"), false);
    assert.equal(isSubstantiveAmbientMessage("[Image: img_123]"), false);
    assert.equal(isSubstantiveAmbientMessage("我这周负责把 ClickHouse 日报管线切到新表"), true);

    const defaults = getGroupDigestSettings();
    assert.equal(defaults.enabled, true);
    assert.equal(defaults.mode, "all");
    assert.equal(isGroupDigestIncluded("oc_group_a", defaults), true);

    const withDeny = updateGroupDigestSettings({ denylist: ["oc_alert_group"] });
    assert.equal(isGroupDigestIncluded("oc_alert_group", withDeny), false);
    assert.equal(isGroupDigestIncluded("oc_group_a", withDeny), true);

    const allowMode = updateGroupDigestSettings({ mode: "allowlist", allowlist: ["oc_core_team"] });
    assert.equal(isGroupDigestIncluded("oc_core_team", allowMode), true);
    assert.equal(isGroupDigestIncluded("oc_group_a", allowMode), false);
  });
});

test("group ambient digest enforces strict privacy/confidence guardrails, keeps L2 cursor isolated, and backs off failing chats", async () => {
  await withTempStore(async (store) => {
    // Seed existing person with private facet/memory & preferredAddress that MUST NEVER leak or be overwritten.
    patchPersonEntity("ou_alice", {
      preferredAddress: "阿丽",
      tonePreference: "私聊轻松吐槽",
      summary: "私聊专属摘要"
    }, "owner_manual");
    addPersonFacet("ou_alice", { dimension: "temperament", keySlug: "priv_mood", statement: "私聊才说的个人情绪", scope: "private" }, "owner_manual");
    addPersonMemory("ou_alice", { category: "preference", content: "私聊喜欢喝燕麦拿铁", scope: "private" }, "owner_manual");

    store.setSetting("lark.chat.name:oc_prod_team", "产研核心群");

    // Insert 10 substantive ambient messages (reply_status='skipped', NOT mentioning bot!) + 3 filler messages.
    const insertMsg = store.db.prepare(`
      INSERT INTO lark_messages (
        chat_id, chat_type, sender_id, sender_type, direction, content,
        reply_status, raw_json, received_at, created_at
      ) VALUES (?, 'group', ?, 'user', 'inbound', ?, 'skipped', '{}', ?, ?)
    `);
    const baseMs = Date.now() - 2 * 3_600_000;
    const msgs: Array<[string, string]> = [
      ["ou_alice", "这周我把视频复刻的 ClickHouse 指标口径统一掉了"],
      ["ou_bob", "收到"],
      ["ou_bob", "我这边负责 example-brain 的 Hook 召回策略升级，周五前上线"],
      ["ou_alice", "好的"],
      ["ou_bob", "我顺手也接手了数字人资产的线上巡检报警"],
      ["ou_alice", "我下周跟增长部对齐爆款素材分层标准，顺便出评测报告"],
      ["ou_bob", "+1"],
      ["ou_alice", "顺便同步一下，我在研发部负责数据看板与 BI 指标"],
      ["ou_bob", "算法侧的排障和策略灰度我都会跟进到底"],
      ["ou_alice", "周五下午三点前我把新指标文档发群里大家一起评审"],
      ["ou_bob", "太好了，我会同步把 Hook 实验对比表补到文档里"],
      ["ou_alice", "另外 example-studio 的发布页异常我也顺带排查完了"],
      ["ou_bob", "好，明天上午十点我们拉个短会过一下上线清单"]
    ];
    msgs.forEach(([sender, text], idx) => {
      const ts = new Date(baseMs + idx * 60_000).toISOString();
      insertMsg.run("oc_prod_team", sender, text, ts, ts);
    });

    updateGroupDigestSettings({ batchThreshold: 10 });
    const candidates = findGroupDigestCandidates();
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].chatId, "oc_prod_team");
    assert.equal(candidates[0].title, "产研核心群");
    assert.equal(candidates[0].substantiveCount, 10);

    let capturedPromptInput: unknown = null;
    const result = await tickPersonGroupDigest({
      extractor: async (input) => {
        capturedPromptInput = input;
        return {
          participants: [
            {
              openId: "ou_alice",
              patch: {
                profilePatch: {
                  preferredAddress: "非法覆盖称呼",
                  tonePreference: "非法覆盖语气",
                  roleTitle: "数据看板与 BI 研发",
                  department: "研发部",
                  domainTagsAdd: ["ClickHouse", "爆款素材分层"]
                },
                facetOps: [
                  { op: "add", dimension: "role", keySlug: "bi_owner", statement: "负责数据看板与 ClickHouse 指标口径", promoteToShared: true, reason: "群内自述" },
                  { op: "add", dimension: "boundary", keySlug: "forbidden_dim", statement: "旁观不应写入的避雷", promoteToShared: false, reason: "越权测试" }
                ],
                memoryOps: [
                  { op: "add", category: "commitment", content: "周五下午三点前发新指标文档评审", importance: 3, ttlDays: 14, reason: "群内公开承诺" },
                  { op: "add", category: "preference", content: "旁观不应写入的偏好", importance: 3, reason: "越权测试" }
                ]
              }
            },
            {
              openId: "ou_bob",
              patch: {
                profilePatch: {
                  roleTitle: "算法与策略研发",
                  domainTagsAdd: ["example-brain", "Hook召回"]
                },
                facetOps: [
                  { op: "add", dimension: "domain", keySlug: "hook_strategy", statement: "负责 example-brain Hook 召回与数字人巡检", promoteToShared: false, reason: "群内分工" }
                ],
                memoryOps: []
              }
            }
          ]
        };
      }
    });

    assert(result);
    assert.equal(result.status, "updated");
    assert.equal(result.updatedPersons.length, 2);

    // 1. Private facets/memories were NEVER exposed to the group digest prompt!
    const serializedInput = JSON.stringify(capturedPromptInput);
    assert.doesNotMatch(serializedInput, /私聊才说的个人情绪/);
    assert.doesNotMatch(serializedInput, /燕麦拿铁/);

    // 2. Alice's preferredAddress/tone/summary and L2 cursor were NOT touched!
    const alice = ensurePersonEntity("ou_alice");
    assert.equal(alice.preferredAddress, "阿丽");
    assert.equal(alice.tonePreference, "私聊轻松吐槽");
    assert.equal(alice.summary, "私聊专属摘要");
    assert.equal(alice.roleTitle, "数据看板与 BI 研发");
    assert.equal(alice.department, "研发部");
    assert.equal(alice.lastEvolvedMessageId, 0); // L2 cursor untouched!

    // 3. Disallowed ambient facet dimension (boundary) & memory category (preference) were stripped; confidence capped at 0.50!
    const aliceFacets = listPersonFacets("ou_alice", { status: "active" });
    const biFacet = aliceFacets.find((f) => f.keySlug === "bi_owner");
    assert(biFacet);
    assert.equal(biFacet.scope, "shared");
    assert.equal(biFacet.confidence, 0.5);
    assert.equal(aliceFacets.some((f) => f.keySlug === "forbidden_dim"), false);

    const aliceMems = listPersonMemories("ou_alice", { status: "active" });
    assert.equal(aliceMems.some((m) => m.category === "commitment" && m.scope === "group:oc_prod_team"), true);
    assert.equal(aliceMems.some((m) => m.content === "旁观不应写入的偏好"), false);

    // 4. Evolution audit log records group_ambient_digest actor & cursor advanced so pendingCount is now 0!
    const bobLogs = listPersonEvolutionLogs("ou_bob");
    assert.equal(bobLogs[0]?.actor, "group_ambient_digest");
    const statuses = listGroupDigestStatuses();
    assert.equal(statuses[0]?.pendingCount, 0);
    assert.equal(statuses[0]?.digestedBatches, 1);

    // 5. Watermark anchor prevents re-digesting old messages on fresh cursor; backoff skips failing chat.
    const anchored = anchorGroupDigestWatermark();
    assert(anchored >= 13);

    // Insert 10 msgs in a second group that fails -> gets backed off cleanly.
    for (let i = 0; i < 10; i++) {
      const ts = new Date().toISOString();
      insertMsg.run("oc_failing_group", "ou_bob", `失败测试群的业务讨论消息编号 ${i + 1}`, ts, ts);
    }
    await assert.rejects(
      () => digestGroupAmbientMessages("oc_failing_group", {
        extractor: async () => { throw new Error("upstream down"); }
      }),
      /upstream down/
    );
    assert.equal(findGroupDigestCandidates().some((c) => c.chatId === "oc_failing_group"), false);
  });
});
