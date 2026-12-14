import os from "node:os";
import { isolatedAcpJson } from "@lark-agent/conversation-runtime";

export function privateProcessEnvironment(control: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: control, CODEX_HOME: control,
    TMPDIR: os.tmpdir(), LANG: process.env.LANG ?? "en_US.UTF-8", LC_ALL: process.env.LC_ALL,
    SYSTEMROOT: process.env.SYSTEMROOT };
}
export function filesystemProfile(root: string, writable = false): string[] {
  return ['default_permissions="lark-privacy"',
    `permissions.lark-privacy.filesystem={":root"="deny",":minimal"="read",${JSON.stringify(root)}=${JSON.stringify(writable ? "write" : "read")}}`,
    'permissions.lark-privacy.network.enabled=false'];
}
// A separate CODEX_HOME prevents global plugins, MCPs, memories, project rules,
// environment credentials and other conversations from entering the group worker.
export async function isolatedPrivacyPlan<T>(options: { model: string; instructions: string; input: unknown;
  schema: Record<string, unknown>; timeoutMs?: number }): Promise<T> {
  return isolatedAcpJson<T>({ model: options.model, schema: options.schema, timeoutMs: options.timeoutMs,
    prompt: options.instructions + "\n\n" + JSON.stringify(options.input), parse: text => JSON.parse(text) as T });
}
