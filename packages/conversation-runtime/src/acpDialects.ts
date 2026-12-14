import type { NewSessionResponse } from "@agentclientprotocol/sdk";
import type { AdapterCapabilities, ExecutionTrustMode } from "./executionEngines.js";

export type AcpConfigOptions = NonNullable<NewSessionResponse["configOptions"]>;
export type AcpPermissionTool = { name?: string | null; title?: string | null; rawInput?: unknown; _meta?: Record<string, unknown> | null };

export interface AcpDialect {
  readonly id: string;
  readonly label: string;
  readonly baseArgs: readonly string[];
  readonly envPassthrough: readonly string[];
  readonly resumeStrategy: "resume-or-load" | "load-only";
  readonly closeBeforeExit: boolean;
  readonly promptSteering?: boolean;
  readonly requireDefaultModeWhenRestricted?: boolean;
  readonly allowStreamedToolInputUpdate?: boolean;
  readonly capabilities?: Partial<AdapterCapabilities>;
  restrictedArgs?(mode: ExecutionTrustMode): readonly string[];
  restrictedEnv?(mode: ExecutionTrustMode): Record<string, string>;
  sessionMeta?(mode: ExecutionTrustMode): Record<string, unknown> | undefined;
  confirmModel?(requested: string, actual: string, options: AcpConfigOptions): boolean;
  extractToolName?(tool: AcpPermissionTool, knownName?: string): string | null | undefined;
  ignoreUpdate?(meta?: Record<string, unknown> | null): boolean;
  ignorePermission?(meta?: Record<string, unknown> | null): boolean;
  supportsSteering?(agentVersion: string | undefined, meta: Record<string, unknown> | null | undefined): boolean;
}

function supportsOwnedClaudeSteering(version: string | undefined): boolean {
  const [, minor, patch] = /^0\.(\d+)\.(\d+)$/.exec(version ?? "") ?? [];
  // 0.81.1 keeps the prompt pending until the injected message has a result.
  return Number(minor) > 81 || Number(minor) === 81 && Number(patch) >= 1;
}

const isOpenCodeChild = (meta?: Record<string, unknown> | null) => Boolean(meta?.["opencode/child-session"]);

export const builtinAcpDialects = {
  codex: {
    id: "codex",
    label: "Codex",
    baseArgs: [],
    envPassthrough: ["CODEX_HOME"],
    resumeStrategy: "resume-or-load",
    closeBeforeExit: true,
    capabilities: { sameTurnSteer: true, reasoningEffort: true, sessionResume: true }
  },
  claude: {
    id: "claude",
    label: "Claude Code",
    baseArgs: [],
    envPassthrough: ["CLAUDE_CONFIG_DIR"],
    resumeStrategy: "load-only",
    closeBeforeExit: false,
    requireDefaultModeWhenRestricted: true,
    capabilities: { sameTurnSteer: true, reasoningEffort: false, sessionResume: true },
    sessionMeta: mode => mode !== "full-access" ? { claudeCode: { options: { allowDangerouslySkipPermissions: false } } } : undefined,
    extractToolName: tool => {
      const meta = tool._meta?.claudeCode as { toolName?: unknown } | undefined;
      return tool.name ?? (typeof meta?.toolName === "string" ? meta.toolName : tool.title);
    },
    ignoreUpdate: meta => {
      const cc = meta?.claudeCode as { parentToolUseId?: unknown; kind?: unknown } | undefined;
      return Boolean(cc?.parentToolUseId || cc?.kind === "informational" || cc?.kind === "mcpServerStatus");
    },
    ignorePermission: meta => Boolean((meta?.claudeCode as { parentToolUseId?: unknown } | undefined)?.parentToolUseId),
    supportsSteering: (version, meta) =>
      supportsOwnedClaudeSteering(version) && (meta?.steering as { supported?: boolean } | undefined)?.supported === true
  },
  dsh: {
    id: "dsh",
    label: "DeepSeek Harness",
    baseArgs: ["--profile", "acp"],
    envPassthrough: ["DSH_HOME"],
    resumeStrategy: "resume-or-load",
    closeBeforeExit: true,
    capabilities: { sameTurnSteer: true, reasoningEffort: false, sessionResume: true },
    restrictedEnv: (mode): Record<string, string> => mode !== "full-access" ? { DSH_PERMISSION_MODE: "read-only" } : {}
  },
  opencode: {
    id: "opencode",
    label: "OpenCode",
    baseArgs: ["acp"],
    envPassthrough: ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"],
    resumeStrategy: "resume-or-load",
    closeBeforeExit: true,
    allowStreamedToolInputUpdate: true,
    capabilities: { sameTurnSteer: true, reasoningEffort: false, sessionResume: true },
    extractToolName: (tool, knownName) => tool.name ?? knownName ?? tool.title,
    ignoreUpdate: isOpenCodeChild,
    ignorePermission: isOpenCodeChild
  },
  agy: {
    id: "agy",
    label: "Antigravity CLI",
    baseArgs: ["acp", "--disable-telemetry"],
    envPassthrough: [],
    resumeStrategy: "resume-or-load",
    closeBeforeExit: true,
    requireDefaultModeWhenRestricted: true,
    capabilities: { sameTurnSteer: true, reasoningEffort: true, sessionResume: true },
    promptSteering: true,
    restrictedArgs: mode => mode !== "full-access" ? ["--sandbox"] : [],
    confirmModel: (requested, actual, options) => {
      if (actual === requested) return true;
      if (!actual) return false;
      // AGY normalizes a compound selection into two independent config values.
      const levels = options.filter(option => option.id === "thought_level");
      const level = levels[0];
      return levels.length === 1 && level?.type === "select" && !!level.currentValue
        && requested === actual + "-" + level.currentValue;
    }
  }
} as const satisfies Record<string, AcpDialect>;

export type NativeAcpEngineId = keyof typeof builtinAcpDialects;

export function createGenericAcpDialect(input: {
  id: string;
  label?: string;
  args?: readonly string[];
  env?: readonly string[];
  baseDialect?: string;
}): AcpDialect {
  const base = input.baseDialect && input.baseDialect in builtinAcpDialects
    ? builtinAcpDialects[input.baseDialect as NativeAcpEngineId]
    : undefined;
  return {
    ...(base ?? {
      resumeStrategy: "resume-or-load" as const,
      closeBeforeExit: true,
      capabilities: { sameTurnSteer: false, reasoningEffort: false, sessionResume: true }
    }),
    id: input.id,
    label: input.label?.trim() || base?.label || input.id,
    baseArgs: input.args ?? base?.baseArgs ?? ["acp"],
    envPassthrough: input.env ?? base?.envPassthrough ?? []
  };
}
