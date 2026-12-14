import { realpathSync } from "node:fs";
import path from "node:path";
import { commandPolicyInputs, executesDeploymentScript, requiresManualCliApproval, simpleShellArgs } from "./approvalCommands.js";
import type { ApprovalPlan } from "./approvalPlan.js";
import { planCoversOperation } from "./approvalPlan.js";
import type { TurnApprovalInput } from "./turnAutoApproval.js";

function duration(value: string | undefined): boolean {
  return Boolean(value && /^\d{1,2}[smh]$/.test(value) && (!value.endsWith("h") || Number(value.slice(0, -1)) <= 24));
}

function scopedPrometheusLabels(query: string): string | undefined {
  if (query.length > 4_000) return;
  const series = /^([^{}]*)\{([^{}]+)\}([^{}]*)$/.exec(query);
  if (!series) return;
  // Support one scoped series with common aggregators and a numeric comparison.
  // A second series or a bare vector outside the selector must not inherit it.
  const prefix = /^(?:\s*(?:(?:sum|count|avg|min|max|increase|rate|irate)(?:\s+by\s*\([A-Za-z_0-9,\s]+\))?\s*)?\()*(?:[A-Za-z_:][A-Za-z_0-9:]*)?\s*$/;
  const suffix = /^\s*(?:\[(\d{1,2}[smh])\])?\s*(?:\)\s*)*(?:(?:>=|<=|>|<|==|!=|\/)\s*\d+(?:\.\d+)?)?\s*$/;
  const rest = suffix.exec(series[3]);
  if (!prefix.test(series[1]) || !rest || rest[1] && !duration(rest[1])) return;
  const labels = new Map<string, { op: string; value: string }>();
  for (const text of series[2].split(",")) {
    const m = /^\s*([A-Za-z_]\w*)\s*(=~|!~|!=|=)\s*("(?:\\.|[^"\\])*")\s*$/.exec(text);
    if (!m || labels.has(m[1])) return;
    try { labels.set(m[1], { op: m[2], value: JSON.parse(m[3]) as string }); }
    catch { return; }
  }
  const literal = (name: string) => {
    const entry = labels.get(name);
    return entry?.op === "=" && /^[A-Za-z0-9_.-]{1,120}$/.test(entry.value);
  };
  const pod = labels.get("pod");
  if (!literal("namespace") || (!["app", "app_kubernetes_io_name", "service_name", "pod"].some(literal)
    && !(pod?.op === "=~" && /^\^?[A-Za-z0-9_-]{1,114}-\.\*\$?$/.test(pod.value)))) return;
  const filters = new Set(["status", "status_code", "method", "route", "__name__"]);
  return JSON.stringify([...labels].filter(([name]) => !filters.has(name)).sort());
}

function observabilityScope(args: string[], cwd: string | null, botReadScope: boolean): string | undefined {
  if (!cwd || !path.isAbsolute(cwd) || args[0] !== "python3" || !args[1]) return;
  let managed: string;
  try {
    managed = realpathSync(path.join(cwd, ".agents/skills/grafana-observability/scripts/grafana_observe.py"));
    if (realpathSync(path.resolve(cwd, args[1])) !== managed) return;
  } catch { return; }
  const offset = args[2] === "--insecure" ? 3 : 2;
  const mode = args[offset];
  if (mode !== "logs" && mode !== "prom") return;
  const flags = new Map<string, string>();
  for (let i = offset + 1; i < args.length; i += 2) {
    const name = args[i], value = args[i + 1];
    if (!value || value.startsWith("--") || flags.has(name)
      || !(mode === "logs" ? ["--uid", "--query", "--since", "--limit", "--max-line-chars"] : ["--uid", "--query"]).includes(name)) return;
    flags.set(name, value);
  }
  const query = flags.get("--query");
  if (!query) return;
  const source = ["managed-observability", managed, offset === 3, mode, flags.get("--uid") ?? null];
  if (mode === "prom") {
    const labels = botReadScope ? scopedPrometheusLabels(query) : undefined;
    if (labels) return JSON.stringify([...source, "service-labels", labels]);
    // Preserve all selectors and expressions, varying only ordinary time windows.
    return JSON.stringify([...source,
      query.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\[\d{1,2}[sm]\]/g, token => token.startsWith("[") ? "[range]" : token)]);
  }
  const uid = flags.get("--uid"), limit = flags.get("--limit"), chars = flags.get("--max-line-chars");
  if ((uid !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(uid)) || !limit || !/^\d{1,3}$/.test(limit) || +limit < 1 || +limit > 100
    || !duration(flags.get("--since")) || (chars !== undefined && (!/^\d{1,4}$/.test(chars) || +chars < 1 || +chars > 2000))) return;
  // A single stream selector followed only by literal line filters. Preserve
  // every selector, not just the first namespace or service mentioned.
  const match = /^\s*\{([^{}]+)\}\s*((?:(?:\|=|\|~|!=|!~)\s*"(?:\\.|[^"\\])*"\s*)*)$/.exec(query);
  if (!match) return;
  const selectors = new Map<string, string>();
  for (const token of match[1].split(",")) {
    const label = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([A-Za-z0-9_.-]{1,120})"\s*$/.exec(token);
    if (!label || selectors.has(label[1])) return;
    selectors.set(label[1], label[2]);
  }
  if (!selectors.get("namespace") || !["app", "app_kubernetes_io_name", "service_name"].some(key => selectors.has(key))) return;
  return JSON.stringify([...source, [...selectors].sort()]);
}

function readScope(command: string, cwd: string | null, botReadScope = false): string | undefined {
  const args = simpleShellArgs(command);
  if (!args) return;
  if (args[0] === "python3") return observabilityScope(args, cwd, botReadScope);
  // Vary only bounded output controls; the executable, flags controlling the
  // destination, resource, namespace and selectors remain part of the key.
  const tool = args[0];
  if (tool !== "kubectl" || args[1] !== "logs" || args.length < 3) return;
  const scope = args.slice(0, 2);
  let bounded = false;
  for (let i = 2; i < args.length; i++) {
    const flag = args[i];
    if (flag.startsWith("--tail=") || flag === "--tail") {
      const value = flag === "--tail" ? args[++i] : flag.slice(7);
      if (!value || !/^\d{1,4}$/.test(value) || Number(value) > 1000) return;
      bounded = true;
    } else if (flag.startsWith("--since=") || flag === "--since") {
      const value = flag === "--since" ? args[++i] : flag.slice(8);
      if (!duration(value)) return;
    } else {
      if (/^--(?:follow|all-namespaces|insecure-skip-tls-verify|server|token|as(?:-group|-uid)?)(?:=|$)/.test(flag) || /^-[fAs]$/.test(flag)) return;
      scope.push(flag);
    }
  }
  return bounded && scope.length > 2 ? JSON.stringify(scope) : undefined;
}

// A shell envelope can carry permissions and execution context outside
// the command string. Never drop those when comparing two reads.
function separateNativeEffect(input: TurnApprovalInput) {
  if (!input.nativeEngineId) return false;
  const op = input.operation;
  const codex = op.startsWith("Run command (Codex): ");
  if (!codex && !op.startsWith("acp.")) return false;
  if (codex ? input.nativeEngineId !== "codex" : !op.startsWith("acp." + input.nativeEngineId + ".")) return true;
  const name = op.slice(0, op.indexOf(": "));
  if (!codex && !/^acp\.(?:agy\.run_command|claude\.(?:Bash|run_command)|opencode\.bash|dsh\.bash|\w+\.(?:read_file|Read|read|Glob|Grep|list_dir))$/.test(name)) return true;
  try {
    const args = JSON.parse(op.slice(name.length + 2));
    return [args.cwd, args.Cwd, args.workdir].some(value => value != null && value !== input.cwd)
      || Boolean(args.BypassSandbox || args.run_in_background || args.permissions || args.additionalPermissions);
  } catch { return true; }
}

function scopedCommand(input: TurnApprovalInput): string {
  if (!input.nativeEngineId) return input.operation;
  if (separateNativeEffect(input)) return "";
  const commands = commandPolicyInputs(input.operation, input.nativeEngineId);
  return commands.length === 1 ? commands[0] : "";
}

// Compare two already reviewed reads without discarding the setup that
// selected their environment. A setup is never proof that an operation is
// safe: the complete compound command requires explicit read-only review.
function readEvidence(command: string, cwd: string | null, limited: boolean) {
  const direct = readScope(command, cwd, limited);
  if (direct) return { key: direct, setup: "" };
  if (!limited) return;
  const setup = /^(?:(?:[A-Za-z_]\w*=[\w./-]+|export +[A-Za-z_]\w*|source +[\w./-]+(?: +[\w.-]+)*); *)+/.exec(command)?.[0];
  if (!setup) return;
  const key = readScope(command.slice(setup.length), cwd, true);
  return key ? { key, setup } : undefined;
}

export function supplementalReadScope(input: TurnApprovalInput): string | undefined {
  if (!input.readOnlyWholeTask || input.operationKind !== "command") return;
  const evidence = readEvidence(scopedCommand(input), input.cwd, true);
  if (!evidence) return;
  const parts = JSON.parse(evidence.key) as unknown[];
  if (parts[0] === "kubectl") {
    const args = parts.slice(2).map(String);
    const target = args[0];
    if (!target || !/^(?:deploy(?:ment)?\/|pod\/)?[A-Za-z0-9][A-Za-z0-9.-]*$/.test(target)) return;
    const ns = args.slice(1).join(" ").match(/^(?:--namespace=|--namespace |-n )([A-Za-z0-9.-]+)$/);
    return ns ? "补充只读范围：读取 " + ns[1] + " / " + target + " 的日志" : undefined;
  }
  if (parts[0] !== "managed-observability") return;
  const labels = parts[3] === "logs" ? parts[5] : parts[5] === "service-labels" ? JSON.parse(String(parts[6])) : undefined;
  if (!Array.isArray(labels)) return;
  return "补充只读范围：" + (parts[3] === "logs" ? "日志 " : "指标 ") + labels.map(([name, entry]) =>
    name + "=" + (typeof entry === "string" ? entry : entry.value)).join(", ") + "（数据源 " + (parts[4] ?? "默认") + "）";
}

export function hasWholeTurnReadScope(input: TurnApprovalInput): boolean {
  return input.operationKind === "command" && readScope(scopedCommand(input), input.cwd) !== undefined;
}

export function boundedReadNamespace(input: TurnApprovalInput): string | undefined {
  if (input.operationKind !== "command") return;
  const key = readScope(scopedCommand(input), input.cwd, true);
  if (!key) return;
  const parts = JSON.parse(key) as unknown[];
  if (parts[0] === "kubectl") {
    const ns = parts.slice(3).map(String).join(" ").match(/(?:^|\s)(?:--namespace=|--namespace |-n )([A-Za-z0-9.-]+)/);
    return ns?.[1];
  }
  if (parts[0] === "managed-observability") {
    const labels = parts[3] === "logs" ? parts[5] : parts[5] === "service-labels" ? JSON.parse(String(parts[6])) : undefined;
    if (Array.isArray(labels)) {
      const entry = labels.find((pair: unknown) => Array.isArray(pair) && pair[0] === "namespace");
      if (Array.isArray(entry)) return typeof entry[1] === "string" ? entry[1] : (entry[1] as { value?: string })?.value;
    }
  }
  return undefined;
}

export function boundedReadApprovalPlan(plan?: ApprovalPlan): ApprovalPlan | undefined {
  const steps = plan?.steps.filter(step => step.effect === "read" && step.kind === "command" && readScope(step.operation, step.cwd));
  return steps?.length ? { goal: "本轮只读排查", impact: "仅限已审核的只读查询，不授权写入或部署。", steps } : undefined;
}

export function isProtectedTurnWrite(operation: string, nativeEngineId?: string, readOnlyTask = false): boolean {
  // A script's --execute switch alone is not evidence of deployment. Keep it out of read-only grants.
  return commandPolicyInputs(operation, nativeEngineId).some(text =>
    (readOnlyTask && /--execute/i.test(text)) || executesDeploymentScript(text)
    || /forge\.deploy\.production:|\bargocd\b.*\bapp\s+sync\b|\bkubectl\b.*\b(?:apply|patch|delete|edit|scale|rollout\s+restart)\b/i.test(text));
}

// Collaborative turns may ask for a read investigation, never a blanket
// permission to edit files or change a deployment.
export function requiresSeparateWriteApproval(input: TurnApprovalInput): boolean {
  if (input.operationKind !== "command") return true;
  if (/^(?:Modify workspace files|Request additional permissions)/.test(input.operation) || separateNativeEffect(input)) return true;
  if (isProtectedTurnWrite(input.operation, input.nativeEngineId, true)) return true;
  return commandPolicyInputs(input.operation, input.nativeEngineId).some(text => requiresManualCliApproval(text, 0, true));
}

/** An intent is not a permission to run unrecognized shell commands. The
 * precise declared steps remain usable if no semantic matcher is available. */
export function wholeTurnScope(first: TurnApprovalInput, plan?: ApprovalPlan, readOnlyTask = false) {
  if (first.readOnlyWholeTask) plan = boundedReadApprovalPlan(plan);
  const initial = { operation: first.operation, cwd: first.cwd, kind: first.operationKind };
  const reads = [initial, ...(plan?.steps.filter(step => step.effect === "read") ?? [])].flatMap(step => {
    if (step.kind !== "command") return [];
    const evidence = readEvidence(step === initial ? scopedCommand(first) : step.operation, step.cwd, !!first.readOnlyWholeTask);
    return evidence ? [{ ...evidence, cwd: step.cwd }] : [];
  });
  return (candidate: TurnApprovalInput, manual = false): boolean => {
    if (candidate.messageId !== first.messageId || candidate.senderId !== first.senderId || candidate.turnId !== first.turnId
      || candidate.originalMessage !== first.originalMessage || !candidate.operationKind) return false;
    if (first.readOnlyWholeTask && (!candidate.readOnlyWholeTask || candidate.cwd !== first.cwd
      || candidate.nativeEngineId !== first.nativeEngineId || requiresSeparateWriteApproval(candidate))) return false;
    const remoteWrite = isProtectedTurnWrite(candidate.operation, candidate.nativeEngineId, readOnlyTask);
    if (readOnlyTask && (remoteWrite || plan?.steps.some(step => step.effect === "remote-write"
      && planCoversOperation({ ...plan, steps: [step] }, candidate)))) return false;
    if (manual && !remoteWrite && !first.readOnlyWholeTask && !candidate.readOnlyWholeTask) return true;
    // An opaque operation can only match its own reviewed payload. A different
    // operation needs a proven resource match or a new scope decision.
    if (candidate.operationKind === initial.kind && candidate.operation === initial.operation && candidate.cwd === initial.cwd) return true;
    if (plan && planCoversOperation(plan, candidate)) return true;
    if (candidate.operationKind !== "command") return false;
    const evidence = readEvidence(scopedCommand(candidate), candidate.cwd, !!first.readOnlyWholeTask);
    return !!evidence && reads.some(step => step.cwd === candidate.cwd && step.key === evidence.key && step.setup === evidence.setup);
  };
}
