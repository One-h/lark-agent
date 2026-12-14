#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [command = "serve", ...args] = process.argv.slice(2);
const value = (flag: string) => args[args.indexOf(flag) + 1];

type ParsedToml = {
  root: Record<string, string>;
  defaults: Record<string, string>;
  engines: Record<string, Record<string, string>>;
};

function stripQuotes(raw: string): string {
  return raw.trim().replace(/^"|"$/g, "").replace(/^'|'$/g, "");
}

function parseArrayValue(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return trimmed ? trimmed.split(",").map(stripQuotes).filter(Boolean) : [];
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(",").map(stripQuotes).filter(Boolean);
}

export function parseStructuredToml(content: string): ParsedToml {
  const parsed: ParsedToml = { root: {}, defaults: {}, engines: {} };
  let section: { kind: "root" } | { kind: "defaults" } | { kind: "engine"; id: string } = { kind: "root" };
  for (const line of content.split(/\r?\n/)) {
    const cleaned = line.replace(/\s+#.*$/, "").trim();
    if (!cleaned || cleaned.startsWith("#")) continue;
    const header = cleaned.match(/^\[([A-Za-z0-9_.-]+)\]$/);
    if (header) {
      const name = header[1];
      if (name === "defaults") section = { kind: "defaults" };
      else if (name.startsWith("engines.")) {
        const id = name.slice("engines.".length);
        if (/^[a-z][a-z0-9-]{0,39}$/.test(id)) {
          parsed.engines[id] ??= {};
          section = { kind: "engine", id };
        }
      } else section = { kind: "root" };
      continue;
    }
    const match = cleaned.match(/^([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!match) continue;
    const [, key, rawVal] = match;
    if (section.kind === "root") parsed.root[key] = stripQuotes(rawVal);
    else if (section.kind === "defaults") parsed.defaults[key] = stripQuotes(rawVal);
    else parsed.engines[section.id][key] = rawVal.trim();
  }
  return parsed;
}

function applyConfig(file: string): void {
  const parsed = parseStructuredToml(fs.readFileSync(file, "utf8"));
  const mapping: Record<string, string> = {
    mode: "LARK_AGENT_MODE",
    database: "LARK_AGENT_DATABASE",
    port: "PORT",
    workspace_root: "LARK_AGENT_WORKSPACE_ROOT",
    bot_open_id: "LARK_AGENT_BOT_OPEN_ID",
    owner_id: "LARK_AGENT_OWNER_ID",
    approver_id: "LARK_AGENT_APPROVER_ID",
    trusted_senders: "LARK_AGENT_TRUSTED_SENDERS",
    host_url: "LARK_AGENT_HOST_URL",
    host_token: "LARK_AGENT_HOST_TOKEN",
    runtime_token: "LARK_AGENT_RUNTIME_TOKEN",
    listen: "LARK_AGENT_LISTEN",
    codex_transport: "LARK_CODEX_TRANSPORT",
    codex_http_base_url: "LARK_CODEX_HTTP_BASE_URL"
  };
  for (const [key, environment] of Object.entries(mapping)) {
    if (parsed.root[key] !== undefined && process.env[environment] === undefined) {
      process.env[environment] = parsed.root[key].replace(/^\[|\]$/g, "").replaceAll('"', "").replaceAll("'", "").replace(/\s+/g, "");
    }
  }
  const defaultMapping: Record<string, string> = {
    conversation_engine: "LARK_AGENT_DEFAULT_EXECUTION_ENGINE",
    conversation_model: "LARK_AGENT_DEFAULT_EXECUTION_MODEL",
    task_worker_engine: "LARK_AGENT_TASK_WORKER_ENGINE",
    task_worker_model: "LARK_AGENT_TASK_WORKER_MODEL",
    approval_reviewer_engine: "LARK_AGENT_APPROVAL_REVIEWER_ENGINE",
    approval_reviewer_model: "LARK_AGENT_APPROVAL_REVIEWER_MODEL"
  };
  for (const [key, environment] of Object.entries(defaultMapping)) {
    if (parsed.defaults[key] && process.env[environment] === undefined) {
      process.env[environment] = parsed.defaults[key];
    }
  }
  const engineSpecs = Object.entries(parsed.engines).flatMap(([id, entry]) => {
    const launcher = entry.launcher ? stripQuotes(entry.launcher) : "";
    if (!launcher) return [];
    if (["codex","agy","dsh","opencode","claude"].includes(id)) {
      const prefix = "LARK_AGENT_" + id.toUpperCase() + "_ACP_";
      process.env[prefix + "NATIVE_LAUNCHER"] ??= launcher;
      if (entry.restricted_launcher) process.env[prefix + "RESTRICTED_LAUNCHER"] ??= stripQuotes(entry.restricted_launcher);
      if (entry.models) process.env[prefix + "MODELS"] ??= parseArrayValue(entry.models).join(",");
      return [];
    }
    return [{
      id,
      label: entry.label ? stripQuotes(entry.label) : undefined,
      driver: entry.driver ? stripQuotes(entry.driver) : "acp",
      dialect: entry.dialect ? stripQuotes(entry.dialect) : undefined,
      launcher,
      restrictedLauncher: entry.restricted_launcher ? stripQuotes(entry.restricted_launcher) : undefined,
      models: entry.models ? parseArrayValue(entry.models) : [],
      args: entry.args ? parseArrayValue(entry.args) : undefined,
      env: entry.env ? parseArrayValue(entry.env) : undefined
    }];
  });
  if (engineSpecs.length > 0 && process.env.LARK_AGENT_ENGINES_JSON === undefined) {
    process.env.LARK_AGENT_ENGINES_JSON = JSON.stringify(engineSpecs);
  }
}

if (process.argv[1]?.endsWith("index.ts")) {
  const configPath = value("--config");
  const resolvedConfig = configPath ? path.resolve(configPath) : null;
  if (resolvedConfig && !fs.existsSync(resolvedConfig)) throw new Error(`Config file not found: ${resolvedConfig}`);
  if (resolvedConfig) applyConfig(resolvedConfig);

  if (command === "doctor") {
    const commandAvailable = (name: string) => spawnSync("/bin/zsh", ["-lc", `command -v ${name}`], { encoding: "utf8" }).status === 0;
    const database = process.env.LARK_AGENT_DATABASE ?? "./lark-agent.sqlite";
    const workspace = process.env.LARK_AGENT_WORKSPACE_ROOT ?? process.cwd();
    console.log(JSON.stringify({ config: resolvedConfig, node: process.versions.node, codex: commandAvailable("codex"), codexAcp: process.env.LARK_AGENT_CODEX_ACP_NATIVE_LAUNCHER ? fs.existsSync(process.env.LARK_AGENT_CODEX_ACP_NATIVE_LAUNCHER) : commandAvailable("codex-acp"), larkCli: commandAvailable("lark-cli"), workspace: { path: workspace, exists: fs.existsSync(workspace) }, database: path.resolve(database), mode: process.env.LARK_AGENT_MODE ?? "shadow" }, null, 2));
    process.exit(0);
  }
  if (command === "serve") {
    await import("../../runtime/src/index.ts");
  } else {
    console.error("Usage: lark-agent serve --config ./lark-agent.toml | lark-agent doctor --config ./lark-agent.toml");
    process.exit(1);
  }
}
