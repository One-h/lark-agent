# Lark execution engines

Codex remains the default. An operator can select a registered engine and model
for an existing direct chat or group. A topic override takes precedence over
its group; it can also explicitly select Codex. Changing the engine does not
enroll a topic in automatic reply mode. Use the normal topic join flow for that.
The same dispatcher handles interactive, assistant and delegated work.
Owner assistance retains its own decision and private-delivery rules. Group
privacy enforcement runs its isolated planner before any ordinary reply.

## Configure conversations through MCP

Natural-language requests are interpreted by the foreground agent. The shared
`lark_tools` MCP tool `lark_conversation_execution` takes the usual turn-bound
`context_token` and an `input` object. It does not require the management token.
Examples of `input`:

- `{"action":"get"}`: read the current chat route and registered engines with their model suggestions.
- `{"action":"set","engineId":"agy","model":"gemini-4-hydrogen-medium"}`: set the engine and model for new messages.
- `{"action":"set","model":null}`: use the selected engine's default model.
- `{"action":"reset","chatId":"oc_example"}`: clear the specified chat override.

Only the configured owner in a trusted, listener-verified live foreground turn can use this tool.
In a group, it is scoped to that group; from the owner's private chat, an explicit `chatId` can target another known group or DM.
The receipt is a readback of configuration, not confirmation of upstream model availability.
Model suggestions are not an allowlist. Topic overrides remain independent. Queued and running messages
keep their original selection. Forge/API busy checks remain unchanged.

If the current engine cannot even start, the owner can still directly mention the bot in a group
with the explicit recovery command `/model <engine> <model-id|default>`. Ordinary text is not parsed as a switch command.

## Feishu context and media

The runtime builds the initial and incremental prompt for every engine.
It includes the applicable persona, time, sender and message identifiers,
scoped person profile, references, group history, workspace guidance and
permissions. Cursor updates follow accepted input. Model changes do not
transfer permissions. A fresh binding can include bounded delivered context.

A retained foreground engine with MCP gets `lark_stickers`: register files from
the task output directory, search and open scoped history images, and select a
sticker if allowed by the chat setting. The MCP bearer and the active turn
token must both match. Image input is still negotiated with the native engine.
Attachment and sticker delivery use the same outbox as Codex.

## Enable a native ACP engine

Codex uses `codex-acp` from PATH by default. The following variables select explicit launchers.

| Engine ID | Launcher variable | Arguments supplied by Lark |
| --- | --- | --- |
| `codex` | `LARK_AGENT_CODEX_ACP_NATIVE_LAUNCHER` | stdio via codex-acp |
| `claude` | `LARK_AGENT_CLAUDE_ACP_NATIVE_LAUNCHER` | None; the executable starts pinned `claude-agent-acp` |
| `dsh` | `LARK_AGENT_DSH_ACP_NATIVE_LAUNCHER` | `--profile acp` |
| `opencode` | `LARK_AGENT_OPENCODE_ACP_NATIVE_LAUNCHER` | `acp` |
| `agy` | `LARK_AGENT_AGY_ACP_NATIVE_LAUNCHER` | `acp --disable-telemetry` |

Use an absolute executable path, not a shell command. The CLI or an
operator-owned wrapper uses the supplied working directory and existing
authentication; the runtime never installs a CLI or signs in at startup. The
previous Claude pilot launcher and workspace settings are not used. An invalid
launcher leaves only that engine unavailable. Each optional
`LARK_AGENT_<ENGINE>_ACP_MODELS` value is a comma-separated list of suggested
engine model IDs for selectors. Explicit model IDs do not require registration;
they are passed to the native engine, which must confirm the requested selection.
Forge reads the authenticated GET /v1/engines catalog. Each native ACP adapter
opens an empty session in a temporary directory without MCP servers or a prompt,
reads model choices from configOptions or legacy availableModels, then closes
the session. The CLI may retain an empty session in its own history. The
configured IDs supplement discovered choices. Codex models also come from ACP session options.
Concurrent requests share discovery for each engine. Results are cached for
60 seconds and ?probe=1 refreshes them. Route defaults are always read fresh.
The models array retains IDs for older clients. modelOptions adds display names
and modelDiscovery distinguishes ready, empty, failed and unavailable.
A listed model still requires the bridge to confirm selection at execution time.

The configured Codex workspace and sender trust settings also govern these engines.
Codex ACP selects a verified read-only mode and a private configuration home
for restricted callers. The other built-in engines use separate restricted launchers. To admit other senders,
set `LARK_AGENT_<ENGINE>_ACP_RESTRICTED_LAUNCHER` to a **different** absolute
executable that the operator has configured and validated for the workspace's
read, credential, network and write policy. This is an operator trust boundary:
ACP permission callbacks do not sandbox a process, and copying the ordinary
launcher to a different path does not make it restricted. Use separate provider
state and do not import trusted sessions or stored grants. Missing or invalid
restricted launchers leave that engine unavailable to non-trusted senders;
there is no silent fallback to an unrestricted launcher or to Codex.

A restricted launcher can be a small policy wrapper around the same installed
CLI. It does not require a second CLI installation, a container, or a change
to the configured workspace or model. Before registering it, verify that
protected tools are blocked before approval and that saved grants, settings
and provider state cannot weaken that policy.

DSH receives `DSH_PERMISSION_MODE=read-only` on the restricted path. Use a
controlled profile that retains its shell and file sandbox backends and does
not override that setting. This setting alone is a write policy, not a
read/network or credential isolation mechanism. For Claude, OpenCode and AGY
the restricted executable must set the corresponding provider policy itself;
this runtime does not change a provider's managed settings or claim that its
stock launcher enforces read-only operation. Restricted Claude requests also
disable native permission bypass; restricted AGY receives `--sandbox`. Both
must confirm `default` mode on session open or restore, and switching away
from that mode ends the session. These checks do not replace the launcher's
tool policy.

For an active turn, a request from that exact ACP session can grant the offered
single-use option. The first restricted native callback opens the shared Lark
turn approval. With automatic review off it goes straight to a manual turn
card, as with Codex. The task model does not need to register a plan or
organize approval. Each callback must match an observed tool call and its
original parameters; the engine receives only `allow_once`. No grant survives
cancellation or the end of the turn. Trusted sessions keep their ordinary
launcher and selected model, and do not open Lark execution approval cards.
The operator launcher supplies
authentication and persistent native sessions. A small environment
allowlist retains the local profile and executable search paths without
forwarding Lark or Forge API tokens. The host does not expose filesystem,
terminal or an unrestricted ACP tool relay. The trusted adapter passes the
fixed [`lark_tools` stdio MCP](shared-tool-mcp.md) on session creation and resume.
Only that subprocess receives the limited MCP transport credential. Its calls
still need a live turn token and the applicable runtime and host-service checks.

DSH, OpenCode and AGY use the advertised `session/resume` and preserve their
native conversation across processes. A failed resume never starts a new
conversation silently. Claude retains its existing `session/load` behavior.

## Steering

The runtime attempts a live correction only for a compatible session, sender,
model and trust scope. A pending permission or already staged media can defer
the next input. When a driver explicitly declines injection, keep the input
for the next prompt. An ambiguous receipt must never trigger an automatic retry.

| Engine | Input while running |
| --- | --- |
| Codex ACP, Claude ACP, OpenCode | Negotiate `_session/steering` with host-owned idle fallback. Claude requires a compatible version. |
| AGY | A new `session/prompt` takes over the existing response stream. The earlier RPC can end before its tool finishes. |
| DSH | A process-local Node 24 loader connects the ACP extension to core steer. A same-turn inbox claim confirms admission. |

The DSH hook is pinned to verified bridge file hashes. It does not rewrite
the installed CLI. Version 0.2.2-rc.1 was exercised with a real model.
An unknown build without a steering extension uses queued follow-up until
validated. Check that the restricted launcher retains the loader during startup.
Steering may interrupt an active tool. Confirm its business result separately.

## Progress and replies

ACP notices, assistant-only content, and commentary before tool calls are not
part of the final Feishu reply. The adapter keeps the last foreground answer
and uses ACP message IDs to join its chunks when available. Tool activity
feeds the existing single progress card with short status labels, not tool
arguments, outputs, or raw transcript text. With progress enabled, tool-driven
turns can show a card after 8 seconds (or the configured delay if shorter);
turns without tool activity retain the existing delay. A turn that finishes
before its threshold emits only the final reply.

Successful external-engine replies use the same Markdown delivery as Codex:
rich text for normal replies, data cards for tables and structured lists,
and a Markdown attachment for content that exceeds display limits.

## Configure and verify

`GET` and `PUT /v1/chats/:chatId/topics/:threadId/execution` use the runtime
token, as do `GET` and `PUT /v1/chats/:chatId/execution` for chat settings.
A PUT accepts `{"override":{"engineId":"claude","model":null}}` or a
valid explicit model ID in place of null. A null override inherits the group
selection for a topic, or restores the global Codex model for a chat.
Choosing Codex at chat level updates the existing per-chat Codex model rather
than creating a separate model setting. Selecting an external engine preserves
that Codex preference. Changes of external routing while work is queued or running are
rejected. `POST .../execution/cancel` requests cancellation; a 202 response
on the topic endpoint reports admission, not proof that the agent stopped.

Foreground engines prepare the current message, its direct quote, supported text
files and images through the same attachment pipeline as Codex. No unrelated
history is imported. ACP receives image blocks only if initialize advertises
promptCapabilities.image; otherwise the prompt explicitly notes unavailable
images. For ACP the combined image budget is 8 MiB (up to eight images).
The retained host accepts bounded inline image data, never client-supplied
filesystem paths. Upgrade the independent host to enable this protocol;
older hosts still receive text and an explicit missing-image note.
Conversation-level routes include the configured
assistant persona on each new turn. External sessions are tracked separately by
binding, trust scope and workspace, and an inherited topic never shares the
main group's session. Switching a chat back to an engine can reuse its own
session; Codex and external session histories stay independent. Explicit model replacements are
verified on the next turn. Switching a model to or from the engine default
opens a separate external session. Resume or admission failures do not replay
work or fall back to Codex. The legacy manual retry endpoint does not resend
messages from an external engine run.

Add another adapter by implementing `ExecutionEngine` and registering its
descriptor and session factory at bootstrap. It must explicitly support the
policy it is asked to enforce. The optional `steer` method only
reports `idle` when the engine explicitly says the input was not consumed; a
transport error is never inferred to be safe to resend. Engines without steer
receive the input in a subsequent turn.
