import type Database from "better-sqlite3";
import type { LarkMessageRow } from "./context.js";
import { configuredLarkStickerUsageMode } from "./context.js";
import { createHistoryImageState, historyImagesAllowed, openLarkHistoryImage, searchLarkHistoryImages } from "./historyImages.js";
import { registerReplyAttachments, type AttachmentContext, type AttachmentState } from "./replyAttachments.js";
import { runStickerTool, type StickerToolState } from "./stickerTools.js";

type State = { attachments?: AttachmentState; sticker?: StickerToolState; history?: { candidates: string[]; opened: [string, string][] } };
export type RetainedMediaTool = "attach" | "sticker_search" | "sticker_select" | "history_search" | "history_open";
export const retainedMediaFailure = (text: string) => ({ success: false, contentItems: [{ type: "inputText" as const, text }] });

export function retainedMediaState(db: Database.Database, turnId: string): State {
  const json = db.prepare("SELECT media_state FROM lark_retained_turns WHERE turn_id=?").pluck().get(turnId);
  return typeof json === "string" ? JSON.parse(json) as State : {};
}

// A pending read belongs to this runtime only; its search candidates and budget survive reconnects.
const opening = new Set<string>();

export async function runRetainedMedia(db: Database.Database, row: LarkMessageRow, context: AttachmentContext, trusted: boolean,
  tool: RetainedMediaTool, args: Record<string, unknown>, current: () => boolean, confirm: () => Promise<boolean>) {
  const state = retainedMediaState(db, context.turnId);
  const save = (patch: Partial<State>) => db.prepare(`UPDATE lark_retained_turns SET media_state=?
    WHERE message_id=? AND turn_id=? AND finalized=0`).run(
    JSON.stringify({ ...retainedMediaState(db, context.turnId), ...patch }), row.id, context.turnId).changes === 1;
  const expired = () => retainedMediaFailure("当前飞书回合已失效。");
  if (!current()) return expired();
  if (tool === "attach") {
    const { state: attachments, result } = registerReplyAttachments(args, context, state.attachments);
    return result.success && !save({ attachments }) ? expired() : result;
  }
  if (tool === "sticker_search" || tool === "sticker_select") {
    if (configuredLarkStickerUsageMode(row.chat_id) === "off") return retainedMediaFailure("当前会话已关闭表情包。");
    const { state: sticker, result } = runStickerTool(tool === "sticker_search" ? "lark_stickers_search" : "lark_stickers_select", args, context, state.sticker);
    return result.success && !save({ sticker }) ? expired() : result;
  }
  if (!historyImagesAllowed(trusted, row.chat_type)) return retainedMediaFailure("当前会话不能读取历史图片。");
  if (opening.has(context.turnId)) return retainedMediaFailure("上一张图片仍在读取。");
  const history = createHistoryImageState();
  history.candidates = new Set(state.history?.candidates);
  history.opened = new Map(state.history?.opened);
  history.budget.opened = new Set(history.opened.keys());
  const saveHistory = () => save({ history: { candidates: [...history.candidates], opened: [...history.opened] } });
  if (tool === "history_search") {
    if (Object.keys(args).some(key => !["query", "limit", "before_local_id"].includes(key))
      || args.query !== undefined && typeof args.query !== "string" || args.limit !== undefined && typeof args.limit !== "number"
      || args.before_local_id !== undefined && typeof args.before_local_id !== "number") return retainedMediaFailure("无效的历史图片查询参数。");
    const result = searchLarkHistoryImages(db, row, history, {
      query: args.query as string | undefined, limit: args.limit as number | undefined, beforeLocalId: args.before_local_id as number | undefined });
    return result.success && !saveHistory() ? expired() : result;
  }
  if (Object.keys(args).length !== 2 || typeof args.local_id !== "number" || typeof args.image_index !== "number")
    return retainedMediaFailure("无效的历史图片打开参数。");
  opening.add(context.turnId);
  try {
    const result = await openLarkHistoryImage(db, row, context.taskDir, history, { localId: args.local_id, imageIndex: args.image_index });
    if (!result.success) return result;
    return await confirm() && current() && saveHistory() ? result : expired();
  } finally { opening.delete(context.turnId); }
}
