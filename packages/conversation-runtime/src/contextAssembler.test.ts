import assert from "node:assert/strict";
import test from "node:test";
import { assembleExternalPrompt } from "./contextAssembler.js";

test("assembleExternalPrompt keeps current message at tail and includes shared context sections", () => {
  const prompt = assembleExternalPrompt({
    currentText: "帮我看下线上日志",
    persona: "你是简洁的工程助手。",
    chartGuidance: "[chart guidance]",
    groupContext: "普通群聊上下文：\nL10 张三: 刚刚报错 502",
    contactDirectory: "本轮相关联系人：\n- 张三 = ou_zhangsan",
    pluginContext: "插件上下文：任务队列空闲"
  });
  assert.ok(prompt.endsWith("帮我看下线上日志"));
  assert.match(prompt, /\[chart guidance\]/);
  assert.match(prompt, /普通群聊上下文/);
  assert.match(prompt, /本轮相关联系人/);
  assert.match(prompt, /你是简洁的工程助手/);
  assert.match(prompt, /插件上下文：任务队列空闲/);
});

test("assembleExternalPrompt trims optional sections when tight on budget and rejects oversized base", () => {
  const tight = assembleExternalPrompt({
    currentText: "hi",
    persona: "p".repeat(40),
    chartGuidance: "c".repeat(10),
    groupContext: "g".repeat(200),
    budget: 80
  });
  assert.ok(tight.length <= 80);
  assert.ok(tight.includes("cccccccccc"));
  assert.ok(!tight.includes("gggggggggg"));
  assert.ok(tight.endsWith("hi"));

  assert.throws(() => assembleExternalPrompt({
    currentText: "x".repeat(100),
    persona: "p".repeat(50),
    budget: 80
  }), /prompt_too_large/);
});
