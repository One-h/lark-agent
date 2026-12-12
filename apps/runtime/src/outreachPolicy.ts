import type { SqliteAgentStore } from "@lark-agent/adapter-sqlite";

type Db = SqliteAgentStore["db"];
export type OutreachContact = { open_id: string; name: string; p2p_chat_id: string | null };
type Request = { id: number; chat_type: string; sender_id: string; content: string };

function uniqueContact(db: Db, recipient: string): OutreachContact | undefined {
  const rows = db.prepare(`SELECT DISTINCT c.open_id,c.name,c.p2p_chat_id FROM contacts c
    LEFT JOIN contact_aliases a ON a.open_id=c.open_id
    WHERE c.open_id=? OR c.name=? OR a.alias=? LIMIT 2`).all(recipient, recipient, recipient) as OutreachContact[];
  return rows.length === 1 ? rows[0] : undefined;
}

// Match a direct instruction, never a word inside a quoted example, task summary or tool result.
function directive(content: string): string {
  return content.trim().replace(/^@\S+[ \t]+/u, "").replace(/^(?:请|麻烦)?\s*(?:帮我|你帮我|你)?\s*/u, "");
}

// Capture the recipient from the user's words independently of the tool arguments.
// For literal messages, also bind the text. A status request may leave wording to the worker.
const directCommands = [
  /^(?:给|向|跟|和)\s*@?([^：:，,、\n]{1,60}?)\s*(?:发(?:送)?(?:一?条|个)?消息|说一声|说句话|私聊|私信|(?:发|发送|说)(?=\s*[:：]))([\s\S]*)$/u,
  /^(?:私聊|私信|发消息给|发送消息给)\s*@?([^：:，,、\n]{1,60}?)(?=$|[:：，,]|问|确认|核实|告诉|说|让|提醒|发消息)([\s\S]*)$/u,
  /^(?:dm|message|send(?: a message)? to)\s+@?([^:\n]{1,60}?)(?=$|:)([\s\S]*)$/iu
];

function directRecipient(db: Db, request: Request, recipient: string, text: string): OutreachContact | undefined {
  const source = directive(request.content);
  const match = directCommands.map(pattern => source.match(pattern)).find(Boolean);
  if (!match || !text) return;
  const target = match[1].trim(), body = match[2].trim();
  if (/^(?:他|她|他们|她们|大家|所有人|全体成员)$/u.test(target)) return;
  if (/^[:：]/u.test(body)) {
    if (body.slice(1).trim() !== text) return;
  } else {
    // Exclude mentions of a past send or a draft, even if the recipient is unambiguous.
    if (/^(?:失败|报错|没成功|了|吗|的|给|到|往|至)|不要(?:发|私聊|联系)|不用发|取消发送|先别发|是什么意思|能否|是否可以发送|草稿/u.test(body)) return;
  }
  const expected = target === "我"
    ? request.chat_type === "group" && request.sender_id
    : uniqueContact(db, target)?.open_id;
  const contact = uniqueContact(db, recipient === "我" && target === "我" ? request.sender_id : recipient);
  if (expected && contact?.open_id === expected) return contact;
}

export function authorizeOutreach(db: Db, sourceId: number, chatId: string, senderId: string,
  kind: "direct" | "group", input: Record<string, unknown>) {
  const request = db.prepare(`SELECT id,chat_type,sender_id,content FROM lark_messages
    WHERE id=? AND chat_id=? AND sender_id=? AND direction='inbound' AND sender_type='user'
      AND message_type IN ('text','post')`).get(sourceId, chatId, senderId) as Request | undefined;
  if (!request?.content) throw new Error("缺少用户本轮外联指令，请在当前会话回复。");
  if (kind === "group") {
    // The configured destination and exact text still require the existing one-shot approval.
    const source = directive(request.content);
    const explicit = /^跨群(?:协作|提问|询问|问|联系|确认|咨询)/u.test(source)
      || /^(?:去|在|到|向)(?!本群|这个群|当前群|此群)[\p{L}0-9_-]{1,40}群(?:里|中)?\s*(?:问|提问|询问|咨询)/u.test(source)
      || /^ask (?:in )?(?:the )?(?:other group|group chat)\b/iu.test(source);
    if (!explicit)
      throw new Error("本轮没有明确的跨群提问要求，请在当前会话回复。");
    return { request };
  }
  const recipient = typeof input.recipient === "string" ? input.recipient.trim() : "";
  const text = typeof input.text === "string" ? input.text.trim() : "";
  const contact = recipient && directRecipient(db, request, recipient, text);
  if (!contact) throw new Error("本轮未明确授权向该联系人发送此消息。请在当前会话处理，先查已有记录，不要另行联系或要求重复确认。");
  return { request, contact };
}
