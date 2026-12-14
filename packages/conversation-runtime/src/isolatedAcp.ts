import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createIsolatedCodexAcpEngine } from "./nativeAcpExecutionEngine.js";
import { larkExecutionPolicy } from "./executionEngines.js";
import { runStructuredOutputWithEngine } from "./universalCapabilities.js";

// Private planners never inherit a chat session, Lark tool bearer, user
// configuration, project instructions, or a write grant.
export async function isolatedAcpJson<T>(options: {
  model: string | null; prompt: string; schema: Record<string, unknown>;
  parse: (raw: string) => T; timeoutMs?: number; signal?: AbortSignal;
}): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lark-isolated-acp-"));
  const control = path.join(root, "control"), cwd = path.join(root, "work");
  try {
    fs.mkdirSync(control, { mode: 0o700 });
    fs.mkdirSync(cwd, { mode: 0o700 });
    const auth = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "auth.json");
    if (fs.existsSync(auth)) {
      fs.copyFileSync(auth, path.join(control, "auth.json"));
      fs.chmodSync(path.join(control, "auth.json"), 0o600);
    }
    const engine = createIsolatedCodexAcpEngine({ HOME: control, CODEX_HOME: control, TMPDIR: root,
      PATH: process.env.PATH, LANG: process.env.LANG ?? "en_US.UTF-8" });
    return await runStructuredOutputWithEngine(engine, {
      ...options, policy: larkExecutionPolicy(cwd, false), signal: options.signal ?? new AbortController().signal,
      reasoningEffort: "low"
    });
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 }); }
}
