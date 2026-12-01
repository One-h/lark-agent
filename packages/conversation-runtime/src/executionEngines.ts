export type ExecutionEngineRoute = { engineId: string; model: string | null };

export type LarkExecutionPolicy = { cwd: string } & (
  | { trustScope: "trusted"; sandbox: "danger-full-access"; approvalPolicy: "never" }
  | { trustScope: "untrusted"; sandbox: "read-only"; approvalPolicy: "on-request" }
);

export function larkExecutionPolicy(cwd: string, trustedSender: boolean): LarkExecutionPolicy {
  return trustedSender
    ? { cwd, trustScope: "trusted", sandbox: "danger-full-access", approvalPolicy: "never" }
    : { cwd, trustScope: "untrusted", sandbox: "read-only", approvalPolicy: "on-request" };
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
export type ExecutionEngineEvent =
  | { type: "text-delta"; text: string }
  | { type: "work"; stage: ExecutionWorkStage };
export type ExecutionEngineMcpServer = { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> };
export type ExecutionNativeApproval = (operation: { engineId: string; text: string; cwd: string },
  signal: AbortSignal, stillCurrent: () => boolean) => Promise<boolean>;

export type EngineImage = { mimeType: string; data: string };
export const engineImageBytes = 8 * 1024 * 1024;
export const unavailableEngineImages = "\n[本轮图片未传给模型：当前引擎或宿主未声明支持图片输入。]";

export interface ExecutionEngineSession {
  readonly id: string;
  run(text: string, signal: AbortSignal, onEvent?: (event: ExecutionEngineEvent) => void, images?: EngineImage[]): Promise<ExecutionTurnResult>;
  // "idle" means the engine explicitly did not consume the input.
  steer?(text: string, signal: AbortSignal, images?: EngineImage[]): Promise<"injected" | "idle">;
  close(): void | Promise<void>;
}

export interface ExecutionEngine {
  readonly descriptor: ExecutionEngineDescriptor;
  // Local engine adapters opt in to mounting the trusted stdio gateway.
  readonly supportsImageInput?: boolean;
  readonly supportsLarkMcp?: boolean;
  readonly supportsNativeApproval?: boolean;
  supportsPolicy(policy: LarkExecutionPolicy): boolean;
  open(input: { sessionId: string | null; model: string | null; policy: LarkExecutionPolicy; signal: AbortSignal;
    mcpServers?: ExecutionEngineMcpServer[]; authorizeNative?: ExecutionNativeApproval }): Promise<ExecutionEngineSession>;
}

export class ExecutionEngineRegistry {
  private readonly engines = new Map<string, ExecutionEngine>();

  register(engine: ExecutionEngine): void {
    const id = engine.descriptor.id;
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(id) || id === "codex" || this.engines.has(id)) {
      throw new Error("Invalid or duplicate external execution engine ID");
    }
    this.engines.set(id, engine);
  }

  list(): ExecutionEngineDescriptor[] {
    return [...this.engines.values()].map(({ descriptor }) => descriptor);
  }

  resolve(route: ExecutionEngineRoute): ExecutionEngine | undefined {
    return this.engines.get(route.engineId);
  }
}
