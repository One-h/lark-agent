import { RetainedHostError } from "./retainedExecutionClient.js";

const stages = {
  route: "选择引擎", workspace: "准备任务目录", input: "准备消息与附件", context: "核对派发上下文",
  prompt: "准备任务提示", host_status: "检查引擎宿主", admission: "核对接单条件", binding: "登记执行回合",
  steer: "向已有回合追加输入", tools: "准备引擎工具", open: "打开引擎会话", start_receipt: "等待宿主接单回执"
} as const;

type Refusal = "engine_unavailable" | "prompt_too_large" | "workspace_mismatch" | "context_changed" | "session_busy" | "admission_changed";
export class DispatchRefusal extends Error {
  constructor(readonly reason: Refusal) { super(reason); }
}

const safeCodes = new Set([
  "ENOENT", "EACCES", "EPERM", "ENOSPC", "ENOTDIR", "EEXIST", "EROFS", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ABORT_ERR",
  "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED", "SQLITE_READONLY", "SQLITE_FULL", "SQLITE_CONSTRAINT",
  "SQLITE_CONSTRAINT_UNIQUE", "SQLITE_CONSTRAINT_PRIMARYKEY", "SQLITE_CONSTRAINT_FOREIGNKEY", "SQLITE_CONSTRAINT_TRIGGER"
]);

// Never include exception messages: they can contain user input, paths, or credentials.
function reasonCode(error: unknown): string {
  if (error instanceof DispatchRefusal) return error.reason;
  if (error instanceof RetainedHostError && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599)
    return "host_http_" + error.status;
  if (error instanceof Error) {
    const code = "code" in error ? error.code : null;
    if (typeof code === "string" && safeCodes.has(code)) return code;
    if (error instanceof SyntaxError) return "invalid_format";
  }
  return "unknown";
}

export class AcpDispatchDiagnostic {
  stage: keyof typeof stages = "route";
  constructor(readonly messageId: number, readonly engineId: string) {}

  record(error: unknown, turnId?: string) {
    const reason = reasonCode(error);
    console.warn("lark_acp_dispatch_diagnostic", { messageId: this.messageId, engineId: this.engineId,
      ...(turnId && { turnId }), stage: this.stage, reason });
    return { error: `ACP dispatch:${this.stage}:${reason}`,
      reply: `外部引擎派发未确认（${stages[this.stage]}），未自动重跑。记录 #${this.messageId}。` };
  }
}
