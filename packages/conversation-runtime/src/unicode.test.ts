import assert from "node:assert/strict";
import test from "node:test";

import { serializeRpcMessage, unicodeSafePrefix } from "./unicode.js";

test("Unicode prefixes retain UTF-16 budgets and never split valid surrogate pairs", () => {
  const samples = ["plain ASCII", "中文文字", "A\u{1f4dd}B\u{1f600}C", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}", "e\u0301\u{1f1e8}\u{1f1f3}"];
  for (const text of samples) for (let budget = 0; budget <= text.length + 1; budget++) {
    const prefix = unicodeSafePrefix(text, budget);
    assert(prefix.length <= budget); assert(text.startsWith(prefix));
    assert.doesNotMatch(prefix, /[\uD800-\uDFFF]/u);
    assert.doesNotThrow(() => serializeRpcMessage({ prefix }));
  }
  assert.equal(unicodeSafePrefix("abcdef", 3), "abc");
  assert.equal(unicodeSafePrefix("A\u{1f4dd}B", 2), "A");
  assert.equal(unicodeSafePrefix("A\u{1f4dd}B", 3), "A\u{1f4dd}");
  assert.equal(unicodeSafePrefix("abc", -1), "");
});

test("JSON-RPC serialization preserves valid payloads exactly and rejects malformed keys and nested text", () => {
  const payload = { id: 1, method: "turn/start", params: { text: "中文\u{1f4dd}", path: "fixture/文本.png", literal: "\\ud83d", ["\u{1f4dd}"]: "valid key", optional: undefined } };
  assert.equal(serializeRpcMessage(payload), JSON.stringify(payload));
  for (const bad of [{ params: { text: "private-value\ud83d" } }, { params: ["\udcdd"] }, { ["private-key\ud83d"]: "x" }]) {
    assert.throws(() => serializeRpcMessage(bad), error => {
      assert(error instanceof Error); assert.match(error.message, /invalid Unicode/);
      assert.doesNotMatch(error.message, /private-|timed out/); return true;
    });
  }
});
