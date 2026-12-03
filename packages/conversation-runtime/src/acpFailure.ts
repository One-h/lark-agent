const phases = { initialize: "协议初始化", session: "创建会话", resume: "恢复会话", model: "选择模型", prompt: "执行请求" } as const;
const reasons = {
  auth: "上游认证失败，请检查该引擎的登录或密钥。",
  quota: "上游额度或频率受限，请核对额度或稍后再试。",
  selector: "未找到唯一可用的模型选择器。",
  model: "未能确认指定模型生效，没有使用其他模型。",
  policy: "未能确认受限权限模式，已停止执行。",
  timeout: "等待引擎响应超时。", session: "原会话无法恢复。",
  transport: "引擎连接已断开，执行结果未确认。", upstream: "上游返回失败。",
  protocol: "引擎未正常完成此阶段。"
} as const;
export type AcpFailure = { stage: keyof typeof phases; code: keyof typeof reasons; exitCode?: number };
export class AcpExecutionError extends Error {
  constructor(readonly diagnostic: AcpFailure) { super(formatAcpFailure(diagnostic)); }
}
export function formatAcpFailure(f: AcpFailure): string {
  return phases[f.stage] + "：" + reasons[f.code] + (Number.isInteger(f.exitCode) ? "（退出码 " + f.exitCode + "）" : "");
}
export function acpDiagnostic(value: unknown): AcpFailure | undefined {
  const f = value as AcpFailure | null;
  if (!f || typeof f.stage !== "string" || typeof f.code !== "string" || !Object.hasOwn(phases, f.stage) || !Object.hasOwn(reasons, f.code)) return;
  return { stage: f.stage, code: f.code, ...(Number.isInteger(f.exitCode) && { exitCode: f.exitCode }) };
}
function providerCode(message: string): AcpFailure["code"] | undefined {
  if (/UNAUTHENTICATED|API[_ ]KEY[_ ](?:INVALID|EXPIRED)|API key not valid|invalid api key|authentication (?:failed|required)|\b401\b/i.test(message)) return "auth";
  if (/RESOURCE_EXHAUSTED|insufficient_quota|quota exceeded|rate limit|\b429\b|insufficient credits/i.test(message)) return "quota";
}
export function classifyAcpError(error: unknown, stage: AcpFailure["stage"], stderr: string, exitCode: number | null) {
  if (error instanceof AcpExecutionError) return error;
  const message = error instanceof Error ? error.message : "";
  const authRequired = error instanceof Error && "code" in error && error.code === -32000;
  const code = (authRequired ? "auth" : providerCode(message)) ?? providerCode(stderr) ?? (/closed|disconnected|broken pipe/i.test(message) ? "transport" :
    stage === "model" ? "model" : stage === "resume" ? "session" : "protocol");
  return new AcpExecutionError({ stage, code, ...(exitCode !== null && {exitCode}) });
}
export function agyFailureNotice(value: string, prompt: string): AcpFailure | undefined {
  const text = value.trim();
  if (!text || text.length > 16_384 || /\n\s*\n/.test(text) || prompt.includes(text)) return;
  if (text === "API key not valid. Please pass a valid API key.") return {stage:"prompt",code:"auth"};
  if (!/^\u26a0\ufe0f?\s+(?:agent executor error:|failed to construct executor:|request failed (?:\(code [45]\d\d\)|with status [45]\d\d):|[A-Z_]+ \(code \d+\):)/u.test(text)) return;
  return { stage: "prompt", code: providerCode(text) ?? "upstream" };
}
