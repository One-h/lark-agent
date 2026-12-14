import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildLarkExecutionApprovalCard, buildLarkExecutionApprovalResultCard } from "./reply.js";

export type CapabilityApprovalCardInput = { approvalId: number; operation: string; originalMessage: string;
  requester?: string; operationPreview?: string; cwd?: string | null; reason?: string | null; operationIntents?: readonly (string | null)[]; taskContext?: string; taskIntent?: string; taskPlan?: string; allowPlanApproval?: boolean; wholeTask?: boolean; supplementalRead?: boolean };
type CapabilityApprovalResultInput = Omit<CapabilityApprovalCardInput, "approvalId"> & {
  status: "approved" | "rejected" | "expired" | "failed"; approvalScope: "once" | "turn"; planApproved?: boolean; decidedAt: string;
};

const delegationPrefix = "Delegate task: ";

function delegationCardIntent(operation: string): string | null {
  try {
    const payload = JSON.parse(operation.slice(delegationPrefix.length));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
    if (payload.action === "dispatch") return text(payload.goal) || null;
    if (!payload.authorizedTask || typeof payload.authorizedTask !== "object" || Array.isArray(payload.authorizedTask)) return null;
    const addition = text(payload.requestedAddition);
    if (addition) return `补充委托任务范围：${addition}`;
    if (payload.requestedReview === null) return "取消委托任务的验收要求";
    const criteria = text(payload.requestedReview?.criteria);
    return criteria ? `调整委托任务的验收要求：${criteria}` : null;
  } catch { return null; }
}

export function formatCapabilityApprovalOperation(operation: string): string {
  if (operation.startsWith(delegationPrefix)) return "委托任务";
  if (operation.startsWith("Request additional permissions: ")) {
    try {
      const { permissions } = JSON.parse(operation.slice("Request additional permissions: ".length));
      const scope = [permissions?.network?.enabled && "网络访问", permissions?.fileSystem && "文件系统访问"].filter(Boolean);
      if (scope.length) return scope.join("、");
    } catch { /* Older hosts supply only the reason. */ }
    return "额外本机权限";
  }
  if (operation.startsWith("Modify workspace files")) return "工作区文件修改";
  if (operation.startsWith("acp.agy.run_command: ")) return "AGY 本机命令";
  if (operation.startsWith("Run command: ") || operation.startsWith("Run command (Codex): ")) return "本机命令";
  if (/^acp\.[a-z0-9-]+\.read_file: /.test(operation)) {
    try {
      const args = JSON.parse(operation.slice(operation.indexOf(": ") + 2));
      const file = args?.Path ?? args?.path ?? args?.file_path;
      if (typeof file === "string" && /(?:^|\/)SKILL\.md$/i.test(file)) return "读取技能说明（只读）";
    } catch { /* Do not expose raw arguments on the card. */ }
    return "读取文件（只读）";
  }
  const boundary = operation.indexOf(": ");
  if (boundary < 1 || boundary > 80) return "宿主操作";
  try {
    const payload = JSON.parse(operation.slice(boundary + 1));
    const title = operation.slice(0, boundary);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return title;
    const { repo, apps, expectedRevision } = payload;
    const identifier = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_./-]{1,80}$/.test(value);
    const appNames: string[] = (Array.isArray(apps) ? apps.slice(0, 4) : [apps]).filter(identifier);
    const appSuffix = Array.isArray(apps) && apps.length > 4 ? `（共 ${apps.length} 项）` : "";
    const parts = [title, identifier(repo) ? `仓库：${repo}` : "",
      appNames.length ? `应用：${appNames.join("、")}${appSuffix}` : "",
      identifier(expectedRevision) ? `目标版本：${expectedRevision}` : ""];
    return parts.filter(Boolean).join("；");
  } catch { return "宿主操作"; }
}

function capabilityApprovalCardDetails<T extends Omit<CapabilityApprovalCardInput, "approvalId">>(input: T) {
  return { ...input, operationSummary: formatCapabilityApprovalOperation(input.operation),
    requester: input.requester ?? "未知发送人", cwd: input.cwd ?? null, reason: input.reason ?? null,
    // Keep the stored operation for approval and audit; only project its intent on the card.
    operationIntents: input.operation.startsWith(delegationPrefix) ? [delegationCardIntent(input.operation)] : input.operationIntents };
}

export function buildCapabilityApprovalCard(input: CapabilityApprovalCardInput) {
  return buildLarkExecutionApprovalCard(capabilityApprovalCardDetails(input));
}

export function buildCapabilityApprovalResultCard(input: CapabilityApprovalResultInput) {
  return buildLarkExecutionApprovalResultCard(capabilityApprovalCardDetails(input));
}

const run = promisify(execFile);
export async function sendApprovalCard(approverId: string, input: CapabilityApprovalCardInput): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  const content = buildCapabilityApprovalCard(input);
  const result = await run("lark-cli", ["im", "+messages-send", "--as", "bot", "--user-id", approverId, "--msg-type", "interactive", "--content", JSON.stringify(content), "--idempotency-key", `lag-approval-${input.approvalId}`], { encoding: "utf8", timeout: 30_000 }).catch(() => null);
  if (!result) return { ok: false, error: "card send failed" };
  try { const parsed = JSON.parse(result.stdout) as { data?: { message_id?: unknown } }; return { ok: true, messageId: typeof parsed.data?.message_id === "string" ? parsed.data.message_id : null }; } catch { return { ok: true, messageId: null }; }
}

export async function updateApprovalCard(messageId: string, input: CapabilityApprovalResultInput): Promise<void> {
  const content = buildCapabilityApprovalResultCard(input);
  await run("lark-cli", ["im", "messages", "patch", "--as", "bot", "--message-id", messageId, "--data", JSON.stringify({ content: JSON.stringify(content) })], { encoding: "utf8", timeout: 30_000 });
}
