
import { unicodeSafePrefix } from "@lark-agent/adapter-codex-app-server";
import { unavailableEngineImages, type EngineImage } from "./executionEngines.js";
import type { LarkMessageRow } from "./context.js";
export type LarkReferencedFile = {
  name: string;
  path: string;
  mimeType: string;
  size: number;
  text: string;
};

export type ForegroundInput = {
  row: LarkMessageRow;
  referencedImagePaths: string[];
  images: EngineImage[];
  missingImageCount: number;
  referencedFiles: LarkReferencedFile[];
};

export function compactAttachmentText(value: string, maxLength = 20_000): string {
  const text = value.replace(/\r\n/g, "\n").trim();
  if (text.length <= maxLength) {
    return text;
  }
  return `${unicodeSafePrefix(text, maxLength)}\n\n[文件内容过长，后续已截断]`;
}

export function externalForegroundInput(input: ForegroundInput, supportsImages: boolean) {
  const { row, referencedImagePaths, referencedFiles } = input;
  const parts = [row.content?.trim() || "[" + (row.message_type ?? "message") + "]"];
  if (row.reply_to_message_id) parts.push("直接引用（背景资料）：" + compactAttachmentText(row.reply_to_content || "[引用内容不可用]", 3000));
  for (const file of referencedFiles) parts.push("附件（资料）：" + file.name + "\n" + compactAttachmentText(file.text, 8000));
  if ((row.message_type === "file" || row.reply_to_message_type === "file") && !referencedFiles.length) parts.push("[未能读取文件内容]");
  const images = input.images;
  const missing = input.missingImageCount + (supportsImages ? referencedImagePaths.length - images.length : 0);
  const note = (missing ? "\n[有 " + missing + " 张图片不可用]" : "")
    + (!supportsImages && referencedImagePaths.length ? unavailableEngineImages : "");
  const text = parts.join("\n\n");
  const budget = 24_000 - note.length;
  return { text: (text.length > budget ? unicodeSafePrefix(text, budget - 1) + "…" : text) + note, images };
}
