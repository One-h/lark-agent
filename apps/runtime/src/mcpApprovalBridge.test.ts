import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { agyStickerContextToken, McpApprovalBridge, mcpApprovalKey } from "./mcpApprovalBridge.js";

test("MCP handoff keeps input values and types in the approval key", () => {
  const key = (input: unknown) => mcpApprovalKey("fixture", "fixture_tool", input);
  assert.equal(key({ b: 2, a: 1 }), key({ a: 1, b: 2 }));
  assert.notEqual(key({ a: 1 }), key('{"a":1}'));
  assert.notEqual(key(null), key({}));
});

test("MCP handoff does not execute if its turn is aborted after approval", async () => {
  const bridge = new McpApprovalBridge();
  const request = new AbortController(), turn = new AbortController();
  let writes = 0;
  assert.equal(await bridge.prepare("fixture", request.signal, async (lifetime, before) => {
    const signal = AbortSignal.any([lifetime, turn.signal]);
    await before(signal);
    signal.throwIfAborted();
    return ++writes;
  }), true);
  assert.equal(writes, 0);
  turn.abort();
  await setImmediate();
  assert.equal(bridge.take("fixture", request.signal), undefined);
  assert.equal(writes, 0);
});

test("AGY sticker exemption only recognizes search and select on the builtin server", () => {
  const token = "a".repeat(32);
  const call = (ToolName: string, ServerName = "lark_stickers", engineId = "agy", context_token = token) => ({
    engineId, text: "acp.agy.call_mcp_tool: " + JSON.stringify({ Arguments: { context_token }, ServerName, ToolName })
  });
  for (const tool of ["search", "select"]) assert.equal(agyStickerContextToken(call(tool)), token);
  for (const operation of [call("history_images_search"), call("attach_files"), call("search", "other"),
    call("select", "lark_stickers", "codex"), call("search", "lark_stickers", "agy", ""),
    { engineId: "agy", text: "acp.agy.call_mcp_tool: {" }])
    assert.equal(agyStickerContextToken(operation), undefined);
});
