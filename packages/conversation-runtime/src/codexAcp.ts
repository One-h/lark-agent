import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function findExecutable(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const directory of env.PATH?.split(path.delimiter) ?? []) {
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, name);
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* continue PATH resolution */ }
  }
}

export function codexEnvironment(environment: NodeJS.ProcessEnv, restricted: boolean, isolated: boolean, cwd: string) {
  const env: NodeJS.ProcessEnv = { ...environment, INITIAL_AGENT_MODE: restricted ? "read-only" : "agent-full-access",
    CODEX_ACP_PROTOCOL: "v1", CODEX_ACP_PROMPT_SUGGESTIONS: "false" };
  if (!restricted) return { env };
  // The adapter merges user MCP entries into those explicitly requested by
  // the host. Never let a restricted Process inherit that catalog.
  const config = { sandbox_mode: "read-only", approval_policy: "on-request", web_search: "disabled",
    features: { apps: false, plugins: false, hooks: false, browser_use: false, browser_use_external: false,
      computer_use: false, skill_mcp_dependency_install: false, memories: false,
      ...(isolated && { shell_tool: false, code_mode_host: false, skill_search: false, multi_agent: false }) },
    ...(isolated && { project_doc_max_bytes: 0 }) };
  env.CODEX_CONFIG = JSON.stringify(config);
  // A project-local config could add MCP servers independently of CODEX_HOME.
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".codex", "config.toml")) && dir !== environment.HOME)
      throw new Error("Restricted Codex requires a workspace without project MCP configuration");
    if (dir === path.dirname(dir) || existsSync(path.join(dir, ".git")) || dir === environment.HOME) break;
  }
  if (isolated) {
    if (!env.HOME || env.HOME !== env.CODEX_HOME || existsSync(path.join(env.HOME, "config.toml")))
      throw new Error("Tool-free Codex requires a private empty configuration root");
    return { env };
  }
  if (!env.HOME) throw new Error("Missing local home for restricted Codex");
  const source = env.CODEX_HOME ?? path.join(env.HOME, ".codex");
  const sessions = path.join(source, "lark-restricted-sessions");
  mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const stat = lstatSync(sessions);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("Restricted Codex requires private session storage");
  const root = mkdtempSync(path.join(tmpdir(), "lark-restricted-codex-"));
  const cleanup = () => {
    // The bundled backend can still be releasing a thread lock as stdio closes.
    try { rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 }); }
    catch { console.warn("codex_acp_private_home_cleanup_failed"); }
  };
  try {
    const auth = path.join(source, "auth.json");
    if (existsSync(auth)) copyFileSync(auth, path.join(root, "auth.json"));
    symlinkSync(sessions, path.join(root, "sessions"), "dir");
    env.CODEX_HOME = root;
    env.HOME = root;
    return { env, cleanup };
  } catch (error) { cleanup(); throw error; }
}

// Codex may send an approval request without a preceding tool_call. Its
// permission payload, unlike the streamed title, is authoritative.
export function codexApproval(tool: {
  kind?: string | null; name?: string | null; rawInput?: unknown; locations?: unknown; title?: string | null;
}) {
  const input = tool.rawInput as Record<string, unknown> | undefined;
  if (input?.permissions || input?.additionalPermissions || input?.url)
    return { name: "permissions", text: "Request additional permissions: " + JSON.stringify({
      permissions: input.permissions ?? input.additionalPermissions, command: input.command, url: input.url, cwd: input.cwd }) };
  if (tool.kind === "edit")
    return { name: "edit", text: "Modify workspace files " + JSON.stringify({ locations: tool.locations, input }) };
  if (typeof input?.command === "string" && input.command.trim())
    return { name: "command", text: "Run command (Codex): " + JSON.stringify({ command: input.command, cwd: input.cwd }) };
  return undefined;
}
