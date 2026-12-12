# Shared Lark tool MCP

`lark_tools` publishes `lark_approval_status` and named host tools from the
runtime capability registry. For example, `forge.deploy.inspect` is exposed as
`forge__deploy__inspect`. Each tool takes `{context_token, input}`, where
`input` uses that capability's registered schema. Tools blocked by the runtime
are not enabled by changing the MCP client. Bot-only installations without a
host runtime credential still expose current approval status, not host calls.
The old `lark_approval_plan` call remains compatible but is not listed or
required before tool execution.

Codex and retained ACP foreground sessions use the same tool catalog and
capability handlers. Each connection verifies its own live turn; changing
engines does not create a separate tool allowlist or change actor, scope, or
approval requirements. Background workers do not inherit foreground access.

| Runtime capability | MCP tool | Existing behavior |
| --- | --- | --- |
| Approval outcome | `lark_approval_status` | Reads the current turn's approval outcomes, never grants access |
| Conversation execution | `lark_conversation_execution` | Owner-only engine/model read and update for new messages |
| Topic continuation | `lark_topic_enrollment` | Owner-only read/join/leave for the current group topic (hidden when `native-topics` is disabled) |
| `forge.deploy.inspect` | `forge__deploy__inspect` | Read-only deployment inspection |
| `forge.deploy.production` | `forge__deploy__production` | Production deployment; existing approval and target checks |
| `forge.gitea.review-pr` | `forge__gitea__review-pr` | PR review with existing write policy |
| `forge.gitea.triage-issue` | `forge__gitea__triage-issue` | Issue analysis with existing write policy |
| `forge.todo.create` | `forge__todo__create` | Task creation with existing write policy |
| `lark.message.send` | `lark__message__send` | Bot sends only on explicit user instruction to a uniquely resolved contact |
| `lark.chat.create` | `lark__chat__create` | Creates a private group for the configured owner and the connected bot |
| `lark.chat.list_managed` | `lark__chat__list_managed` | Lists those groups and their Feishu open links |

Trusted direct sessions do not need a Lark approval card for host calls. Host
service checks and live turn identity checks still apply.

Proactive messages require a direct instruction in the current inbound text
or post, including in trusted sessions. For example, `给 Alex 发消息：你好`
authorizes the literal text `你好` to the unique matching contact.
`私聊 Alex 确认进度` permits a status question. In a group, `私聊我` refers
only to the requester. Use a clear directive and a single name, alias or open ID.
Unrecognized wording, an ambiguous recipient or a changed literal message
stops the send before any approval card. Keep routine checks, questions and
deliveries in the originating conversation. Existing approval rules still apply.

A delegated Worker uses the job's source message or latest accepted input,
even when the result is delivered against the original task message. Earlier
messages and instructions added by an agent do not authorize outreach.
The runtime checks the source and contact again immediately before sending.
For an explicit cross-group question such as `请跨群询问进度`, the configured
destination and exact question still require one-shot approval.

The managed chat tools require a trusted, listener-verified Feishu direct message from
the current runtime owner (the configured approver). HTTP-ingested messages
cannot use them. The create input is `{requestId, name, persona?, execution?}`;
`requestId` is a UUID, `persona` is `{mode: "custom", name, instructions}`,
and `execution` is `{engineId, model}`. Omit either option to keep the default.
Set `model` to `null` to select an engine and use its default model.
Use a new UUID only for a new group. If the outcome is uncertain, look up the
original request in the managed list before doing anything else. The runtime
will not send a second create request with the same UUID.

Local Forge uses the same persisted records and creation flow. Creating groups
requires active mode, the runtime token, a configured owner, and the bot's
Feishu group creation scope (`im:chat:create`). The bot becomes a group admin;
the configured user becomes the owner. This operation does not send a message.

The separate `lark_stickers` server provides stickers, attachments, history
images. Codex also uses it for owner assistance. Retained ACP foreground
sessions share the media tools; legacy process-local external adapters get a
search/select-only instance. Both paths share the conversation's sticker mode, selection logic,
library and delivery queue. A selection belongs to the live message and turn;
it is queued after a successful final response and sent only after the final
text is delivered. Cancelling, declining to reply or disabling stickers
discards the selection.

## Engine adapters

Codex loads the MCP at App Server launch, so old threads can resume without
updating saved dynamic tool definitions. New threads no longer register the
parallel dynamic tools. Previously stored dynamic calls can still be handled
for compatibility, through the same approval plan and capability services.

Local external adapters may opt in with `supportsLarkMcp` and mount the supplied
stdio descriptors on session creation and resume. Native Claude, DSH, OpenCode
and AGY use this path under their existing execution policies. Engine deadlines and
capabilities are unchanged;
for example an engine can end its turn before the human approval deadline.

The gateway uses a separate process-local credential, loopback HTTP, and a
per-message token. The runtime derives actor, chat, turn and trust policy from
the live execution, not from caller-supplied identity fields. It rejects stale
tokens and invalidates tool access on turn completion. Host calls retain the
existing approval, idempotency, cancellation and delivery checks; metadata such
as internal execution receipts is not forwarded to the model.

For a Codex-native `lark_tools` tool confirmation, the runtime first checks
the live origin and exact arguments from Codex's approval event. The same
capability policy decides authorization; approval only opens a short-lived
handoff. The downstream operation starts only when the matching MCP call
actually arrives, after checking that the turn and plan are still current.
Missing, altered, expired or unrelated confirmations do not grant access.

The migration tests use actual MCP stdio with a simulated resumed Codex thread,
mock host operations and approval cards, plus isolated external engine ACP
fixtures. They do not send live messages or deploy real services.
