import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { jsonFromCliOutput } from "./reply.js";

const execFileAsync = promisify(execFile);

export async function downloadLarkStickerResource(input: {
  messageId: string;
  chatId: string;
  cwd: string;
  output: string;
  signal: AbortSignal;
}): Promise<void> {
  if (!/^om_[A-Za-z0-9_-]{1,128}$/.test(input.messageId) || !input.chatId) {
    throw new Error("Invalid sticker message reference");
  }
  const messagePath = "/open-apis/im/v1/messages/" + input.messageId;
  const get = (route: string, args: string[] = []) => execFileAsync("lark-cli",
    ["api", "GET", route, "--as", "bot", "--format", "json", ...args],
    { cwd: input.cwd, signal: input.signal, maxBuffer: 256 * 1024 });

  const detail = await get(messagePath).catch(() => { throw new Error("Sticker message detail unavailable"); });
  const envelope = jsonFromCliOutput(detail.stdout) as {
    ok?: boolean;
    data?: { items?: Array<{ message_id?: string; chat_id?: string; msg_type?: string; body?: { content?: string } }> };
  } | null;
  const items = envelope?.data?.items;
  const message = envelope?.ok === true && Array.isArray(items)
    ? items.find(item => item?.message_id === input.messageId) : undefined;
  if (message?.chat_id !== input.chatId || message.msg_type !== "sticker") {
    throw new Error("Sticker message did not match the current conversation");
  }
  const content = jsonFromCliOutput(typeof message.body?.content === "string" ? message.body.content : "") as { file_key?: unknown } | null;
  const key = content?.file_key;
  if (typeof key !== "string" || !key.length || key.length > 512 || key === "." || key === ".." || /[/\\%\s\x00-\x1f\x7f]/.test(key)) {
    throw new Error("Sticker message did not contain a valid resource key");
  }

  // The rendered shortcut drops the key and excludes stickers from downloads.
  await get(messagePath + "/resources/" + encodeURIComponent(key),
    ["--params", JSON.stringify({ type: "file" }), "--output", input.output])
    .catch(() => { throw new Error("Sticker resource download failed"); });
}
