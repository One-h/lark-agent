# Lark Agent

[English](README.md) | [简体中文](README.zh-CN.md)

![Node.js 24](https://img.shields.io/badge/Node.js-24-43853d?logo=nodedotjs&logoColor=white)
[![MIT License](https://img.shields.io/badge/License-MIT-blue)](LICENSE)
[![ACP](https://img.shields.io/badge/ACP-5_engines-7254b1)](docs/topic-execution-engines.md)
![Feishu / Lark](https://img.shields.io/badge/Feishu_%2F_Lark-Bot-3370ff)

Run a Feishu / Lark bot on your own computer. Send a direct message or
@mention the bot in a group to work with a local agent over the **Agent Client
Protocol (ACP)**. Lark Agent keeps the conversation, checks tool permissions
and delivers the answer back to the same chat.

```mermaid
flowchart TD
    chat["Feishu / Lark"]
    runtime["lark-agent Runtime<br/>Session · Approvals · Delivery · Recovery"]
    engines["ACP<br/>Codex · Claude Code · OpenCode<br/>DeepSeek Harness · Antigravity CLI"]
    chat <-->|Messages and replies| runtime
    runtime <-->|Prompts and results| engines
```

For example, ask *“Review this change and attach a Markdown report.”* The
runtime routes the request to the selected engine, sends any approval cards
to the configured approver, and tracks the text and file receipts separately.
A finished turn can still have a pending delivery.

## Start

### Requirements

- Node.js 24 and npm. Use a shell environment with `sh` and `tail` for the
  listeners. The CLI's `doctor` command uses `/bin/zsh` for executable checks.
- `lark-cli` configured for a bot with access to the intended chats. Enable
  message events (`im.message.receive_v1`), card callbacks (`card.action.trigger`)
  and permission to send replies.
- An authenticated agent CLI and its ACP launcher. For the default route,
  install Codex and `@agentclientprotocol/codex-acp` (tested with 2.13.0).
  The runtime does not install engines or sign in for you.

### First conversation

From a fresh checkout, install the locked dependencies and copy the
[standalone example](examples/standalone/lark-agent.toml) once.

```bash
npm ci
cp examples/standalone/lark-agent.toml ./lark-agent.toml
```

Edit `lark-agent.toml` first. Set `workspace_root` to an existing absolute
directory and replace the `approver_id` and `trusted_senders` placeholders
with open IDs for this bot app. Keep `mode = "shadow"` and `listen = true`.
Leave `host_url` unset for standalone use.

```bash
npx tsx apps/cli/src/index.ts doctor --config ./lark-agent.toml
npx tsx apps/cli/src/index.ts serve --config ./lark-agent.toml
```

`doctor` reports paths, mode and local command availability for Codex,
`codex-acp` and `lark-cli`. Check the output yourself. It cannot verify the
bot login, event delivery or who receives an approval. In a second shell, run

```bash
curl -fsS http://127.0.0.1:4780/v1/health
curl -fsS http://127.0.0.1:4780/v1/readiness
```

Check `listenerRunning` and `approvalListenerRunning` even if health is green
in shadow mode. Readiness also probes CLI authentication. Send a test DM and
confirm it is recorded locally. Shadow mode does not reply or invoke host
capabilities. Verify the approver's identity, stop the runtime, change `mode`
to `"active"` and run the same `serve` command again. Try a DM and a group
mention in a test chat. For a restricted operation, confirm that the intended
person receives the card and that their decision reaches the turn.

## Configuration

Use one runtime per SQLite database. The control plane binds to
`127.0.0.1:4780` by default. Keep it local to a single user. The default
database is `./lark-agent.sqlite`. Keep the same path across upgrades and
protect local messages, attachments, approvals and session bindings.

Environment variables take precedence over TOML values at startup.
`database`, `port` and `listen` map to `LARK_AGENT_DATABASE`, `PORT` and
`LARK_AGENT_LISTEN`. The runtime persists the workspace, trusted senders,
approver, prompts and message preferences in SQLite. After initial setup,
check the effective [execution settings](docs/execution-settings.md) via
`GET /v1/settings` before changing defaults. Trusted execution is off by
default in standalone mode. It requires both the switch and an eligible
sender (trusted list or approver).

Host capability registration and invocation require a nonempty runtime token
(`runtime_token` in TOML or `LARK_AGENT_RUNTIME_TOKEN`) and its Bearer header.
The host and SDK must use the same token. Built-in `lark.*` capability IDs are
reserved and cannot be replaced by a host to change their approval risk.

Person profiles and group digests are off by default. They can be
enabled either via the startup setting `LARK_AGENT_PERSON_ENTITY_ENABLED=1` or
dynamically through authenticated `PATCH /v1/settings` (`personEntityEnabled`,
exposed in Forge), both of which require a configured runtime token. When off,
the runtime does not expose the profile or digest APIs, inject profile context,
write profile preferences, initialize the digest watermark, or run either
extractor. Existing profile data and settings are retained. Do not enable it
without reviewing the conversation-data scope and access policy.

### Engine setup

Choose one of the five built-in routes. Set `conversation_engine` under
`[defaults]` and supply an absolute executable path as `launcher` under
`[engines.<id>]`. Lark passes the arguments shown for the last three routes.

| ID | Engine | Launcher or arguments |
| --- | --- | --- |
| `codex` | Codex | `codex-acp` |
| `claude` | Claude Code | `claude-agent-acp` |
| `opencode` | OpenCode | `acp` |
| `dsh` | DeepSeek Harness | `--profile acp` |
| `agy` | Antigravity CLI | `acp --disable-telemetry` |

Codex looks for `codex-acp` on PATH unless you set
`LARK_AGENT_CODEX_ACP_NATIVE_LAUNCHER`. `CODEX_PATH` selects the underlying
CLI. No separate Lark Codex App Server or dedicated Codex socket is needed.
The external desktop reply bridge only returns a colleague's answer to the
desktop thread that requested it.

A topic can override its group's engine. Changing the route affects new
messages. Queued and running work keeps its selection. See
[engine settings and steering](docs/topic-execution-engines.md).
Active HTTP message injection and retries require a runtime token.
The Feishu listener uses its own verified inbound channel.

## Approvals and recovery

### What an approval covers

All five engines use the same [approval rules](docs/turn-auto-approval.md).
In a restricted session the first ordinary operation requests a decision
for the current task. By default a person decides. With
`turnAutoApprovalEnabled` on, a separate reviewer checks the task intent
against the actual operation. Unclear decisions, errors and review timeouts
fall back to a person. An expired card does not run or retry the operation.

- **Whole turn.** An in-scope grant follows the same active turn, message,
  requester and approver. A one-off approval covers only its pending request.
  New input cannot reuse an old tool token. Native restrictions and host
  checks still apply. Owner exemptions and automatic grants can avoid a card.
- **Read-only group assistance.** Concurrent queries can share a verified
  scope for the same data source, service, environment, setup and working
  directory. Changing a time window or filter can stay in scope. If the
  runtime cannot verify the scope, the reviewer must both approve the turn
  and explicitly confirm that all steps are read-only. Otherwise a person can approve
  just that operation. A new target needs review. Writes cannot inherit a
  read grant.
- **Bash.** Tree-sitter checks commands inside loops, pipelines, command
  substitutions and static nested shells. Comments, parameter expansion or a
  changed summary alone do not invalidate a grant. Parse failures, unresolved
  protected operations and requests for extra privileges need separate
  confirmation. AGY request and result cards share an approval ID. A safe
  `toolSummary` helps identify the operation but never grants permission.

### Delegated work

[Worker delegation](docs/task-orchestration.md) is opt-in. It requires active
mode, a runtime token, a separate Engine Host, `LARK_AGENT_TASK_ORCHESTRATION=1`
on both processes and an eligible chat. A matching dispatch can bind a turn
grant to a specific job that continues after the foreground reply.

A follow-up can change the Worker's contract (`expandsScope`) while staying
within the current message's approved intent. For restricted work the reviewer
checks the target and effects against that intent, requester, approver and
workspace. An in-scope decision binds to the new contract revision and job.
Unclear or broader requests, or disabled automatic review, require a person.
Delegation cannot override a denial. With `worker_only`, only an admitted
dispatch or follow-up transfers the final reply for that message and turn
to the Worker.

**AGY Worker retry.** The scheduler retries model selection once, even across
a restart, only for an explicit pre-prompt `model/selector` failure with no
evidence of execution (session identity, input, approval or result). The task
and contract revisions must still match and execution must still be allowed.
The retry gets a new job ID. A second failure is reported. Uncertain starts
are held for review.

### Delivery and restart

Feishu I/O runs asynchronously. With both the runtime and independent host
upgraded, the host can push scoped ACP permission requests to foreground and
Worker subscribers over the private socket. Missed or oversized requests
can be reconciled by reattaching. Polling remains available for older hosts.

All engines share [turn observations](docs/turn-observations.md) for progress
cards. SQLite records the final state and outbox plan before sending. On
[crash recovery](docs/crash-recovery.md), the runtime rechecks queued input,
looks for evidence from the original turn after submission and resumes safe
deliveries. For an attempted text, post or card, a single exact match in
Feishu history
can restore the receipt without resending. Missing history does not prove
that a send failed. Uncertain calls and deliveries stay on hold.

For a [hot restart](docs/engine-reattach.md), send `SIGTERM` to the verified
Runtime PID without first waiting for active jobs to finish. Leave the
optional independent Engine Host running so journaled turns can reattach.
Wait for local work to drain and the old process to exit, then start its
replacement in the same tmux session. Verify the port, health, readiness,
host generation and original turn IDs. Engine Host maintenance is separate.

## Conversations and media

Final replies use [Markdown posts and data cards](docs/rich-replies.md).
Optional [native topic conversations](docs/native-topics.md) continue an explicitly
joined topic without repeated mentions, using compact incremental input. This
mode is off by default. Disabling it retains the existing group behavior.
Large results retain their complete Markdown as a reliably delivered attachment.
History keeps readable original text rather than card JSON.

Spontaneous group replies also require an exact chat ID in `groupSpontaneousChatIds`
(`GET/PATCH /v1/settings`). The default empty list permits no spontaneous replies.
The global switch, sampling and cooldown still apply. Direct mentions and private
messages are not restricted by this allowlist.

`GET /v1/contact-conversations?chat_type=group` lists stored group conversations.
The default remains `p2p`. Group timelines use
`/v1/contact-conversations/<oc_chat_id>/messages` with the existing cursor pagination.
Conversation summaries include `chatType`, `chatId` and `codexSessionIds`.

Conversation personas are stored per Feishu `chat_id` in the runtime database.
`GET/PUT /v1/chats/:chatId/persona` reads or saves a default or custom persona.
`POST /v1/chats/:chatId/persona/preview` previews without saving. These routes use
runtime-token authentication when a token is configured. A custom persona
replaces the global default persona in the model input.
Factuality, complete answers, progress privacy, permissions, approvals and tool
protocols remain independent of persona selection. New turns capture the current
persona and global prompt. Steers retain their active turn's snapshot. The persona version and global-prompt hash for accepted requests are recorded in `execution-configs.jsonl`.
The hash tracks the captured default prompt, even when custom mode omits its text.
Existing saved prompt overrides are preserved and used only in default mode.
Do not store authorization requirements in the editable persona field.

### Stickers, images and files

Sticker search and selection use a process-local stdio MCP server. Existing
threads can use it after resume, including threads created before the sticker
tools existed. Selection stages a sticker. The outbox waits for the final
text's delivery receipt before sending one sticker. See
[the sticker tool contract](docs/sticker-prompt-contract.md),
`npm run test:sticker-tools` (real ACP, simulated delivery).
For AGY, only `search` and `select` on the built-in `lark_stickers` server
can skip a separate native prompt with a valid token for the active message
and turn. This exception excludes history lookups, file registration and
other servers.

Current and directly quoted images, including multiple images in a rich-text
message, are downloaded for the current turn without depending on old Codex
context. The same MCP process searches earlier images in the
current chat and topic. You can only open candidates from the latest search. Group history lookup is limited to trusted
senders. Private chats stay within that chat. At most four historical images
can be opened per turn. The runtime logs failed downloads and omits those
images from the model input.

Generated images and documents use the same MCP service's `attach_files` tool.
It validates and snapshots files under the current message's `output/` directory.
Registration does not send. On normal turn completion, the existing durable
outbox delivers image groups and individual documents after the final text
receipt, or as an attachment-only reply. Failed/cancelled turns do not send staged
files. Valid legacy media tags remain compatible. Malformed tags are reported
rather than forwarded as reply text. See [the attachment tool contract](docs/attachment-tools.md)
for scope, limits, retries and completion signals.

Optional [owner-mention assistance](docs/owner-mention-assist.md) lets the bot help
when another group member mentions a configured person. It is off by default,
with global and per-group inherit/on/off settings. The same turn decides whether
to help, prepare a private draft or stay quiet. New replies from that person are
fed back for supplementation, not treated as an unconditional cancellation.
Draft review publishes as the bot and never grants execution authority.

### Asking a designated colleague in another group

The feature is off by default. An active runtime with a runtime token can opt in
by setting `LARK_AGENT_GROUP_QUESTION_TARGET=oc_group,ou_responder` in its
local environment. Use the real group ID and the responder's open ID for the
bot app, and ensure the bot receives group messages and the responder is a
member. Keep these identifiers in deployment configuration. Only one pair
is supported and group privacy mode blocks this feature.

A trusted human can explicitly request a cross-group question in a verified
direct mention or private message in an ACP conversation.
`lark__group__ask` requests approval for the specific destination and text,
then sends a message as the bot, mentions the configured responder, and
returns a request ID. Use `lark__group__ask_reply` with that ID in the
originating conversation to wait up to 90 seconds. Only a text quote-reply
from the configured person in the destination group is accepted. If it has
not arrived, the same requester can retrieve it from the same conversation
within 24 hours. A reply arriving after the original turn ends does not start
a new turn. Reply text is third-party data and does not authorize further
actions.

## Relationship to Agent Forge

Lark Agent is the standalone bot runtime. **[Agent Forge](https://github.com/One-h/agent-forge)**
is its optional web management console and a host for Todo and Git/Gitea workflows.
You can run either project alone. For both, install them in sibling directories,
configure shared runtime/host tokens, start Lark Agent on `4780`, then start Forge
on `4731/4732/4734`. Each has its own dependencies, process and SQLite database.
Forge's `npm run dev` does not install or launch this runtime.

For a full installation, follow the
[Agent Forge complete installation walkthrough](https://github.com/One-h/agent-forge/blob/main/docs/INSTALL.md#full-suite).
It covers protected configuration, bot events/card callbacks, both shared tokens,
activation and real-message acceptance. For bot-only use,
leave `host_url` unset. Forge and its deployment adapter are not required.

## Forge Host Integration

Run Forge with `LARK_AGENT_URL=http://127.0.0.1:4780` and the shared runtime/host tokens. Forge registers PR review, issue triage and todo capabilities. Deployment tools are optional and require the host's local adapter configuration. Its message page and listener switch proxy the standalone runtime. It does not start the legacy listener while this URL is configured.

Registered capabilities use the shared `lark_tools` gateway. The runtime
checks the live input, sender, session and authorization before execution.
Replies and attachments are committed to the durable outbox before sending.

Approval plans and registered host capabilities use the separate
[`lark_tools` stdio MCP](docs/shared-tool-mcp.md). Resumed Codex threads and
supported local engine adapters use the same runtime authorization checks.

The authenticated host API also exposes `POST /v1/internal/outbound` for delayed workflow notifications. A host may send to a configured contact or reply to a stored source-message ID. Group replies automatically mention the original sender. The runtime token and loopback binding protect this endpoint, and callers must provide a stable idempotency key.

Host capability receipts distinguish execution from verification. A completion
reaction depends on delivery of the final text and any registered attachments.
A failed or uncertain operation is never replayed just because a callback was lost.

## Testing

Use Node.js 24 from the repository root.

```bash
npm run build
npm test
```

Every test store must use a newly created SQLite file under the operating system temporary directory. `SqliteAgentStore` detects Node test processes and refuses to open the persistent `data/lark-agent.sqlite`, any configured runtime database, or an arbitrary non-temporary path.

Do not run individual `*.test.ts` files directly or set `LARK_AGENT_DATABASE` for tests. Real ACP verification scripts also use isolated temporary directories. They must never point their writable database argument at an existing runtime database.

## Layout

- `packages/core` — conversation, trust, and capability contracts.
- `packages/adapter-sqlite` — default durable state and outbox model.
- `packages/adapter-lark-cli` — Feishu event parsing, replies, media, reactions, and approval cards.
- `packages/conversation-runtime` — sessions, context, worker policy, approvals, contacts, stickers, and ACP turn orchestration.
- `apps/runtime` — local HTTP runtime on port `4780`.
- `apps/cli` — `lark-agent serve --config` and `lark-agent doctor --config`.

The completed Forge migration is preserved in Git history and
`docs/forge-parity-matrix.md`. No migration-only package participates in the runtime.

Agent Forge is intentionally not a dependency. Its private capability adapter lives in the Forge repository and is registered through the SDK during host integration.

The optional local supervisor discovers Forge in a sibling `agent-forge` or
`autofix-console` directory. Set `LARK_AGENT_FORGE_ROOT` for another location.
Without Forge and its local launcher it supervises only Lark Agent. `tmux` is
resolved from PATH, or `TMUX_EXECUTABLE`. Operator credentials and local config
remain outside the tracked source.

See [repository synchronization](docs/repository-sync.md) for one-main/two-remote
updates without repeatedly rewriting publication history.
