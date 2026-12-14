export type ExecutionEngineRoute = { engineId: string; model: string | null };

export type ExecutionTrustMode = "full-access" | "restricted-approval" | "read-only";

export type ExecutionReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export type EngineDriverKind = "acp" | "claude-native" | "cli-stream";

export type CapabilityMode = "native" | "l2-universal";

export type AdapterCapabilities = {
  imageInput: boolean;
  mcpServers: boolean;
  sameTurnSteer: boolean;
  nativeApproval: boolean;
  restrictedSandbox: boolean;
  reasoningEffort: boolean;
  sessionResume: boolean;
  structuredOutput: boolean;
};

export type AdapterCapabilityModes = Partial<Record<keyof AdapterCapabilities, CapabilityMode>>;

export type EngineModelOption = { id: string; displayName: string };

export type EngineProbeResult = {
  modelOptions?: EngineModelOption[];
  discoveryFailed?: boolean;
  ok: boolean;
  version?: string;
  models?: string[];
  detail?: string;
};

export type EngineCatalogEntry = {
  id: string;
  label: string;
  driverKind: EngineDriverKind;
  dialect?: string;
  models: readonly string[];
  capabilities: AdapterCapabilities;
  capabilityModes?: AdapterCapabilityModes;
  available: boolean;
  builtin?: boolean;
  detail?: string;
};

export type LarkExecutionPolicy = { cwd: string } & (
  | { trustScope: "trusted"; sandbox: "danger-full-access"; approvalPolicy: "never" }
  | { trustScope: "untrusted"; sandbox: "read-only"; approvalPolicy: "on-request" }
);

export function larkExecutionPolicy(cwd: string, trustedSender: boolean): LarkExecutionPolicy {
  return trustedSender
    ? { cwd, trustScope: "trusted", sandbox: "danger-full-access", approvalPolicy: "never" }
    : { cwd, trustScope: "untrusted", sandbox: "read-only", approvalPolicy: "on-request" };
}

export function trustModeFromPolicy(policy: LarkExecutionPolicy): ExecutionTrustMode {
  if (policy.trustScope === "trusted" && policy.sandbox === "danger-full-access" && policy.approvalPolicy === "never") {
    return "full-access";
  }
  if (policy.approvalPolicy === "on-request") {
    return "restricted-approval";
  }
  return "read-only";
}

export type ExecutionEngineDescriptor = {
  id: string;
  label: string;
  // External engine model IDs are selector suggestions, not an admission allowlist.
  models: readonly string[];
};

export type ExecutionTurnResult =
  | { status: "completed"; text: string }
  | { status: "cancelled" };
export type ExecutionWorkStage = "read" | "search" | "execute" | "change" | "other";
export type ExecutionWorkSummary = {
  stage?: ExecutionWorkStage;
  waitingApproval?: boolean;
  completed: Partial<Record<ExecutionWorkStage, number>>;
};
export type ExecutionEngineEvent =
  | { type: "text-delta"; text: string }
  | { type: "work"; stage: ExecutionWorkStage; completed?: boolean };
export type ExecutionEngineMcpServer = { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> };
export type ExecutionNativeApproval = (operation: { engineId: string; text: string; cwd: string },
  signal: AbortSignal, stillCurrent: () => boolean) => Promise<boolean>;

export type EngineImage = { mimeType: string; data: string };
export const engineImageBytes = 8 * 1024 * 1024;
export const unavailableEngineImages = "\n[本轮图片未传给模型：当前引擎或宿主未声明支持图片输入。]";

export interface ExecutionEngineSession {
  readonly modelOptions?: EngineModelOption[];
  readonly id: string;
  run(text: string, signal: AbortSignal, onEvent?: (event: ExecutionEngineEvent) => void, images?: EngineImage[]): Promise<ExecutionTurnResult>;
  // "idle" means the engine explicitly did not consume the input.
  steer?(text: string, signal: AbortSignal, images?: EngineImage[]): Promise<"injected" | "idle">;
  close(): void | Promise<void>;
}

export interface ExecutionEngine {
  readonly descriptor: ExecutionEngineDescriptor;
  readonly driverKind?: EngineDriverKind;
  readonly dialect?: string;
  readonly capabilities?: AdapterCapabilities;
  readonly capabilityModes?: AdapterCapabilityModes;
  // Local engine adapters opt in to mounting the trusted stdio gateway.
  readonly supportsImageInput?: boolean;
  readonly supportsLarkMcp?: boolean;
  readonly supportsNativeApproval?: boolean;
  supportsPolicy(policy: LarkExecutionPolicy): boolean;
  probe?(signal: AbortSignal): Promise<EngineProbeResult>;
  open(input: {
    sessionId: string | null;
    model: string | null;
    policy: LarkExecutionPolicy;
    signal: AbortSignal;
    mcpServers?: ExecutionEngineMcpServer[];
    authorizeNative?: ExecutionNativeApproval;
    reasoningEffort?: ExecutionReasoningEffort | null;
    jsonSchema?: Record<string, unknown> | null;
  }): Promise<ExecutionEngineSession>;
}

export function adapterCapabilities(engine: ExecutionEngine): AdapterCapabilities {
  if (engine.capabilities) return engine.capabilities;
  const restrictedSandbox = engine.supportsPolicy(larkExecutionPolicy("/tmp", false));
  return {
    imageInput: engine.supportsImageInput === true,
    mcpServers: engine.supportsLarkMcp === true,
    sameTurnSteer: true,
    nativeApproval: engine.supportsNativeApproval === true,
    restrictedSandbox,
    reasoningEffort: true,
    sessionResume: true,
    structuredOutput: true
  };
}

export function adapterCapabilityModes(engine: ExecutionEngine): AdapterCapabilityModes | undefined {
  return engine.capabilityModes;
}

export class ExecutionEngineRegistry {
  private readonly engines = new Map<string, ExecutionEngine>();

  register(engine: ExecutionEngine): void {
    const id = engine.descriptor.id;
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(id) || (id === "codex" && engine.driverKind !== "acp") || this.engines.has(id)) {
      throw new Error("Invalid or duplicate external execution engine ID");
    }
    this.engines.set(id, engine);
  }

  list(): ExecutionEngineDescriptor[] {
    return [...this.engines.values()].map(({ descriptor }) => descriptor);
  }

  entries(): ExecutionEngine[] {
    return [...this.engines.values()];
  }

  inspect(): EngineCatalogEntry[] {
    return [...this.engines.values()].map(engine => ({
      id: engine.descriptor.id,
      label: engine.descriptor.label,
      driverKind: engine.driverKind ?? "acp",
      ...(engine.dialect ? { dialect: engine.dialect } : {}),
      models: engine.descriptor.models,
      capabilities: adapterCapabilities(engine),
      ...(engine.capabilityModes ? { capabilityModes: engine.capabilityModes } : {}),
      available: true
    }));
  }

  resolve(route: ExecutionEngineRoute): ExecutionEngine | undefined {
    return this.engines.get(route.engineId);
  }
}
