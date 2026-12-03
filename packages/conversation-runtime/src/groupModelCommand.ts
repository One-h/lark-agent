import { validLarkCodexModel } from "./context.js";
import { getConversationExecutionSettings, selectGroupModelForNewMessages, topicExecutionRoute } from "./topicExecution.js";

type Command = { engine?: string; model?: string };
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._:/@+\[\]-]{0,119}$/;

export function parseGroupModelCommand(content: unknown, mention: { key?: unknown; name?: unknown }): Command | null {
  if (typeof content !== "string") return null;
  let text = content.trim();
  for (const prefix of [mention.key, typeof mention.name === "string" && "@" + mention.name]) {
    if (typeof prefix === "string" && prefix && text.startsWith(prefix)) { text = text.slice(prefix.length).trim(); break; }
  }
  if (/^\/model(?:\s|$)/.test(text)) {
    const parts = text.split(/\s+/);
    if (parts.length === 2 && modelId.test(parts[1]!)) return { model: parts[1] };
    if (parts.length === 3 && /^[a-z][a-z0-9-]{0,39}$/.test(parts[1]!) && modelId.test(parts[2]!))
      return { engine: parts[1], model: parts[2] };
    return {};
  }
  const match = /^(?:请)?(?:切换到|切换成|切换为|切到)\s*(模型\s*)?(\*\*|`?)([A-Za-z0-9][A-Za-z0-9._:/@+\[\]-]{0,119})\2\s*(模型)?[。！!]?$/u.exec(text);
  if (!match || (!match[1] && !match[4] && !/^(?:hydrogen(?:$|-)|gemini-|gpt-|claude-)/i.test(match[3]!))) return null;
  return { model: match[3] };
}

export function applyGroupModelCommand(chatId: string, thread: string | null, command: Command): string {
  if (!command.model) return "用法：@机器人 /model 引擎 模型名。使用 default 可选回该引擎的默认模型。";
  const hydrogen = /^(?:hydrogen|gemini-4-hydrogen)(-(?:low|medium|high))?$/i.exec(command.model);
  const engineId = command.engine ?? (hydrogen ? "agy" : getConversationExecutionSettings(chatId).effective.engineId);
  const model = command.model === "default" ? null : hydrogen && engineId === "agy"
    ? "gemini-4-hydrogen" + (hydrogen[1]?.toLowerCase() ?? "") : command.model;
  if (engineId === "codex" && model && !validLarkCodexModel(model)) return "无效的 Codex 模型名，未更改本群配置。";
  if (selectGroupModelForNewMessages(chatId, { engineId, model }) !== "ok") return "该引擎不可用，未更改本群配置。";
  return `本群新消息将使用 ${engineId} / ${model ?? "默认模型"}；已排队和运行中的任务保持原模型。`
    + (topicExecutionRoute(chatId, thread) ? " 当前话题设有独立配置，仍以话题配置为准。" : "");
}
