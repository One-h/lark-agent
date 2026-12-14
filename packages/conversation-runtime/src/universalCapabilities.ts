import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineImage, ExecutionEngine, ExecutionReasoningEffort, LarkExecutionPolicy } from "./executionEngines.js";
import { larkExecutionPolicy } from "./executionEngines.js";

const EFFORT_ORDER: readonly ExecutionReasoningEffort[] = ["low", "medium", "high", "xhigh", "max", "ultra"];

/**
 * Maps a canonical L2 reasoning effort onto the nearest supported level of a target CLI.
 */
export function normalizeReasoningEffort<T extends ExecutionReasoningEffort>(
  effort: ExecutionReasoningEffort | string | null | undefined,
  supported: readonly T[]
): T | undefined {
  if (!effort || supported.length === 0) return undefined;
  const trimmed = effort.trim().toLowerCase() as ExecutionReasoningEffort;
  if ((supported as readonly string[]).includes(trimmed)) return trimmed as T;
  const idx = EFFORT_ORDER.indexOf(trimmed);
  if (idx === -1) return undefined;
  for (let i = idx - 1; i >= 0; i--) {
    const candidate = EFFORT_ORDER[i];
    if (candidate && (supported as readonly string[]).includes(candidate)) return candidate as T;
  }
  for (let i = idx + 1; i < EFFORT_ORDER.length; i++) {
    const candidate = EFFORT_ORDER[i];
    if (candidate && (supported as readonly string[]).includes(candidate)) return candidate as T;
  }
  return supported[0];
}

const effortDirectiveCopy: Record<ExecutionReasoningEffort, string> = {
  low: "推理深度要求（低）：直接给出准确结论，避免冗余展开。",
  medium: "推理深度要求（中）：平衡速度与严谨性，先核对关键事实再回答。",
  high: "推理深度要求（高）：请充分分析边界条件、调用链与潜在风险后再给结论。",
  xhigh: "推理深度要求（很高）：请进行多角度深度推演并交叉核验关键假设后再作答。",
  max: "推理深度要求（最高）：请做最全面、彻底的根因分析与验证，不跳过细节。",
  ultra: "推理深度要求（超高）：请执行极限深度的系统化分析与反例校验后再作答。"
};

export function reasoningEffortPromptDirective(effort: ExecutionReasoningEffort | string | null | undefined): string {
  if (!effort) return "";
  const normalized = effort.trim().toLowerCase() as ExecutionReasoningEffort;
  return effortDirectiveCopy[normalized] ?? "";
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("webp")) return ".webp";
  if (lower.includes("gif")) return ".gif";
  return ".png";
}

/**
 * L2 universal image staging: materializes base64 images as local readable files
 * so any CLI with local file Read capability can inspect images even when its wire
 * protocol lacks an inline image frame.
 */
export function stageUniversalImages(images: readonly EngineImage[], baseDir?: string): {
  paths: string[];
  instruction: string;
  cleanup: () => void;
} {
  if (!images.length) return { paths: [], instruction: "", cleanup: () => {} };
  const dir = fs.mkdtempSync(path.join(baseDir ?? os.tmpdir(), "lark-l2-images-"));
  const paths: string[] = [];
  images.forEach((image, index) => {
    const file = path.join(dir, `image-${index + 1}${extensionForMime(image.mimeType)}`);
    fs.writeFileSync(file, Buffer.from(image.data, "base64"), { mode: 0o600 });
    paths.push(file);
  });
  const listing = paths.map((file, idx) => `- 图片 ${idx + 1}: ${file}`).join("\n");
  const instruction = `\n\n[L2 通用图片输入] 本轮附带 ${paths.length} 张图片，已暂存为本地文件，请先使用文件读取工具查看后再回答：\n${listing}`;
  return {
    paths,
    instruction,
    cleanup: () => { fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

/**
 * Wraps a prompt with a strict JSON Schema output contract for engines without
 * native `--json-schema` wire enforcement.
 */
export function buildStructuredOutputPrompt(prompt: string, schema: Record<string, unknown>): string {
  return [
    prompt,
    "输出格式硬性要求：只输出一个严格合法的 JSON 对象，不要包含任何 Markdown 代码块围栏、前后解释文字或注释。输出必须满足以下 JSON Schema：",
    JSON.stringify(schema)
  ].join("\n\n");
}

/**
 * Extracts a JSON object string from model output (raw JSON, fenced ```json```, or
 * first balanced `{ ... }` block).
 */
export function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (unfenced.startsWith("{") && unfenced.endsWith("}")) {
    try {
      JSON.parse(unfenced);
      return unfenced;
    } catch { /* Fall through to balanced scan. */ }
  }
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    const inner = fenceMatch[1].trim();
    try {
      JSON.parse(inner);
      return inner;
    } catch { /* Fall through to balanced scan. */ }
  }
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start !== -1) {
        const candidate = trimmed.slice(start, i + 1);
        try {
          JSON.parse(candidate);
          return candidate;
        } catch {
          start = -1;
        }
      }
    }
  }
  return unfenced;
}

/**
 * L2 universal structured-output runner:
 * - Passes native `jsonSchema` + `reasoningEffort` into `engine.open(...)` when supported.
 * - Also enforces strict JSON prompt + balanced extraction + 1-shot repair retry so
 *   every CLI (Codex, Claude Native, AGY, OpenCode, DSH, custom) supports structured output.
 */
export async function runStructuredOutputWithEngine<T>(
  engine: ExecutionEngine,
  options: {
    prompt: string;
    schema: Record<string, unknown>;
    parse: (jsonText: string) => T;
    signal: AbortSignal;
    model?: string | null;
    reasoningEffort?: ExecutionReasoningEffort | null;
    policy?: LarkExecutionPolicy;
    timeoutMs?: number;
  }
): Promise<T> {
  if (options.signal.aborted) throw new Error("Structured output request cancelled");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-l2-structured-"));
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  const timer = setTimeout(() => controller.abort(new Error("Structured output request timed out")), options.timeoutMs ?? 90_000);
  options.signal.addEventListener("abort", onAbort, { once: true });
  let session: Awaited<ReturnType<ExecutionEngine["open"]>> | undefined;
  try {
    session = await engine.open({
      sessionId: null,
      model: options.model ?? null,
      policy: options.policy ?? larkExecutionPolicy(root, false),
      authorizeNative: async () => false,
      signal: controller.signal,
      mcpServers: [],
      reasoningEffort: options.reasoningEffort ?? "low",
      jsonSchema: options.schema
    });
    const fullPrompt = buildStructuredOutputPrompt(options.prompt, options.schema);
    const first = await session.run(fullPrompt, controller.signal);
    if (first.status !== "completed") throw new Error("Structured output request cancelled");
    try {
      return options.parse(extractJsonObject(first.text));
    } catch (firstError) {
      const repairPrompt = [
        `你上一条输出未能通过 JSON Schema 校验（错误：${firstError instanceof Error ? firstError.message : String(firstError)}）。`,
        "请只重新输出严格合法的单个 JSON 对象，不要附加任何解释或 Markdown 围栏，满足以下 Schema：",
        JSON.stringify(options.schema)
      ].join("\n\n");
      const retry = await session.run(repairPrompt, controller.signal);
      if (retry.status !== "completed") throw new Error("Structured output request cancelled");
      return options.parse(extractJsonObject(retry.text));
    }
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onAbort);
    await session?.close();
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
    } catch {
      // Best-effort temp cleanup; never fail a completed structured output result.
    }
  }
}
