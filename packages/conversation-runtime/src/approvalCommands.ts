import path from "node:path";
import { parse, type ParseEntry } from "shell-quote";

export function isNativeAcpOperation(operation: string, engineId?: string): boolean {
  return !!engineId && operation.startsWith("acp." + engineId + ".");
}

function argv(command: string): string[] | undefined {
  if (/[\r\n$\x60]/.test(command)) return;
  try {
    const tokens = parse(command);
    return tokens.every((token): token is string => typeof token === "string") ? tokens : undefined;
  } catch { return; }
}

export function simpleShellArgs(command: string): string[] | undefined {
  const args = argv(command);
  if (args?.length === 3 && /^\/(?:usr\/)?bin\/(?:ba|z|da)?sh$/.test(args[0]) && ["-c", "-lc"].includes(args[1]))
    return argv(args[2]);
  return args;
}

// Classify only a plain, standalone print as data. Pipelines, redirections,
// expansions and compound commands still go through all command guards.
function shellPolicyInputs(command: string): string[] {
  const joined = /#|\\\\\r?\n/.test(command) ? command : command.replace(/\\\r?\n/g, "");
  if (/\b(?:echo|printf)\b/.test(joined) && !/[()]/.test(joined)) {
    const args = simpleShellArgs(joined);
    if (args && (args[0] === "echo" || args[0] === "printf")) return [];
  }
  return [joined];
}

// Only native callbacks carry an engine identity. Keep the original operation
// for review, equality, size limits and audit. Never infer a file write from
// plain command text, an MCP tool name or an arbitrary "content" key.
export function commandPolicyInputs(operation: string, nativeEngineId?: string): string[] {
  if (nativeEngineId === "codex" && operation.startsWith("Run command (Codex): ")) {
    try {
      const { command } = JSON.parse(operation.slice("Run command (Codex): ".length));
      if (typeof command === "string" && command.trim()) return shellPolicyInputs(command);
    } catch { /* Unknown envelopes retain the full policy input. */ }
  }
  if (!isNativeAcpOperation(operation, nativeEngineId))
    return shellPolicyInputs(nativeEngineId === "codex" ? operation.replace(/^Run command: /, "") : operation);
  const match = /^acp\.(agy|claude|opencode|dsh)\.(\w+): (\{.*\})$/s.exec(operation);
  if (!match) return [operation];
  let args: Record<string, unknown>;
  try { args = JSON.parse(match[3]); } catch { return [operation]; }
  const tool = match[1] + "." + match[2];
  const file = (pathKey: string, bodyKeys: string[], flag?: string) =>
    typeof args[pathKey] === "string" && !!args[pathKey].trim()
    && bodyKeys.every(key => typeof args[key] === "string")
    && Object.keys(args).every(key => key === pathKey || bodyKeys.includes(key)
      || (key === flag && typeof args[key] === "boolean"));
  if ((tool === "agy.write_file" && file("Path", ["Content"], "Overwrite"))
    || (tool === "agy.write_to_file" && file("TargetFile", ["CodeContent"], "Overwrite"))
    || (["claude.Write", "dsh.write", "agy.write_to_file", "opencode.edit"].includes(tool) && file("file_path", ["content"]))
    || (tool === "claude.Edit" && file("file_path", ["old_string", "new_string"], "replace_all"))
    || (tool === "opencode.write" && file("filePath", ["content"]))
    || (tool === "opencode.edit" && file("filePath", ["oldString", "newString"], "replaceAll"))) {
    return [];
  }
  // Keep the full operation on the approval record. Only a recognized native
  // shell request can separate presentation metadata from executable text.
  if (tool === "agy.run_command" && typeof args.CommandLine === "string" && args.CommandLine.trim()
    && Object.keys(args).every(key => ["CommandLine", "toolSummary", "BypassSandbox", "NotificationTimeoutSeconds",
      "WaitMsBeforeAsync", "Cwd", "SafeToAutoRun"].includes(key))) return shellPolicyInputs(args.CommandLine);
  if (["claude.Bash", "claude.run_command", "opencode.bash", "dsh.bash"].includes(tool)
    && typeof args.command === "string" && args.command.trim()
    && Object.keys(args).every(key => ["command", "description", "timeout", "workdir", "run_in_background"].includes(key)))
    return shellPolicyInputs(args.command);
  const commands = [args.CommandLine, args.command].filter((value): value is string => typeof value === "string");
  return [operation, ...commands.flatMap(shellPolicyInputs)];
}

export function executesDeploymentScript(command: string): boolean {
  return /deploy-app\.[cm]?js[^\n]*--execute/i.test(command);
}

type Tool = "git" | "kubectl" | "argocd";

const valueOptions: Record<Tool, ReadonlySet<string>> = {
  git: new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--exec-path"]),
  kubectl: new Set(["--context", "--kubeconfig", "--namespace", "-n", "--cluster", "--user", "--server", "-s", "--request-timeout", "--token", "--certificate-authority", "--client-certificate", "--client-key", "--as", "--as-group", "--as-uid", "--cache-dir", "--tls-server-name", "-v", "--v", "--vmodule"]),
  argocd: new Set(["--server", "--auth-token", "--config", "--context", "--kube-context", "--namespace", "--header", "-H", "--loglevel", "--logformat", "--port-forward-namespace", "--grpc-web-root-path"])
};
const booleanOptions: Record<Tool, ReadonlySet<string>> = {
  git: new Set(["--no-pager", "--paginate", "--bare", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks", "--no-replace-objects", "--no-lazy-fetch", "--no-advice"]),
  kubectl: new Set(["--insecure-skip-tls-verify", "--warnings-as-errors", "--disable-compression", "--match-server-version"]),
  argocd: new Set(["--core", "--grpc-web", "--insecure", "--plaintext", "--port-forward", "--prompts-enabled"])
};

function word(token: ParseEntry | undefined): string | null {
  return typeof token === "string" ? token.replace(/[\r\n]/g, "") : null;
}

function commandIndex(tokens: ParseEntry[], start: number, tool: Tool): number | null {
  for (let index = start; index < tokens.length; index++) {
    const token = word(tokens[index]);
    if (token === null) return null;
    if (token === "--") return typeof tokens[index + 1] === "string" ? index + 1 : null;
    if (!token.startsWith("-")) return token.includes("$") ? null : index;
    const option = token.split("=", 1)[0];
    if (tool === "git" && ["--version", "-v", "--help", "-h"].includes(token)) return index;
    if (valueOptions[tool].has(option)) {
      if (!token.includes("=")) {
        if (typeof tokens[++index] !== "string") return null;
      }
    } else if (booleanOptions[tool].has(option)) {
      continue;
    } else if ((tool === "git" && /^-[Cc].+/.test(token))
      || (tool === "kubectl" && /^-[nsv].+/.test(token))
      || (tool === "argocd" && /^-H.+/.test(token))) {
      continue;
    } else {
      // Unknown global option arity cannot safely identify the subcommand.
      return null;
    }
  }
  return null;
}

// shell-quote returns everything after an unquoted '#' as one comment,
// including later commands. Resume at the next line in the same shell.
// Only entering an actual nested interpreter consumes a depth level.
export function requiresManualCliApproval(operation: string, depth = 0, readOnly = false): boolean {
  if (depth > 4 || /\\\r?\n/.test(operation)) return true;
  let rest = operation;
  while (rest) {
    let tokens: ParseEntry[];
    try { tokens = parse(rest, name => "$" + name); }
    catch { return true; }
    if (requiresManualTokens(tokens, depth, readOnly)) return true;
    const last = tokens.at(-1);
    if (!last || typeof last === "string" || !("comment" in last)) break;
    const newline = last.comment.indexOf("\n");
    if (newline < 0) break;
    rest = last.comment.slice(newline + 1).replace(/^(?:[ \t]*#[^\n]*\n)+/, "");
  }
  return false;
}

function requiresManualTokens(tokens: ParseEntry[], depth: number, readOnly: boolean): boolean {
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (typeof token !== "string") {
      if (readOnly && "op" in token && typeof token.op === "string" && token.op.includes(">")) return true;
      continue;
    }
    const executable = path.basename(word(token)!);
    if (readOnly && /^(?:rm|mv|cp|touch|chmod|chown|tee|mkdir|rmdir|truncate|deploy)$/.test(executable)) return true;
    if (["sh", "bash", "zsh", "dash", "fish"].includes(executable)) {
      for (let argument = index + 1; argument < tokens.length; argument++) {
        const flag = word(tokens[argument]);
        if (flag === null) break;
        if (/^-[^-]*c/.test(flag) || flag === "--command") {
          const script = tokens[argument + 1];
          if (typeof script !== "string" || requiresManualCliApproval(script, depth + 1, readOnly)) return true;
          break;
        }
        if (flag.startsWith("--command=")) {
          if (requiresManualCliApproval(flag.slice("--command=".length), depth + 1, readOnly)) return true;
          break;
        }
      }
    }
    if (!["git", "kubectl", "argocd"].includes(executable)) continue;
    const tool = executable as Tool;
    const verbIndex = commandIndex(tokens, index + 1, tool);
    if (verbIndex === null) return true;
    const verb = word(tokens[verbIndex]);
    if (readOnly && (tool === "git" && ["commit", "add", "restore", "checkout"].includes(String(verb))
      || tool === "kubectl" && ["create", "replace", "set", "rollout", "annotate", "label", "patch", "apply", "scale"].includes(String(verb)))) return true;
    if (tool === "git" && ["push", "merge", "reset", "clean"].includes(String(verb))) return true;
    if (tool === "kubectl" && ["delete", "edit"].includes(String(verb))) return true;
    if (tool === "argocd" && verb === "app" && word(tokens[verbIndex + 1]) === "delete") return true;
  }
  return false;
}
