# Opt-in Lark engine reattachment

This mode is disabled by default. The existing stdio paths are unchanged unless
an operator selects a private independent engine host. Only one Lark runtime
may open the database. Keep the engine host running across Lark restarts.

## Runtime hot restart

Send SIGTERM directly to the verified Lark runtime process. Active turns,
owner assists and background jobs do not need to finish before signaling it.
Its shutdown drains local turns and in-flight submissions, but detaches
already journaled turns owned by an independent engine. Do not restart the
engine hosts or stop the whole process tree during a hot handoff.
Once the old process exits, start the replacement in the same tmux session.
Verify the listener port, health, readiness and the original host generation.
Check that hosted work reattached or finished under its original turn IDs.

## Engine Host maintenance

Before a planned Engine Host restart, wait for `activeTurns`, `activeOwnerAssists` and
`activeTaskJobs` in the runtime's `/v1/health` to reach zero. Background jobs
can outlive the conversation that dispatched them. Also check
`unacknowledgedTurns` in the private host status. The
host defers SIGINT and SIGTERM while work or receipts remain. Keep the runtime
connected so it can collect results, then signal the host again when idle and
verify it exited before starting a replacement. Killing a tmux session or
forcing a process to exit can still lose in-memory turns.

- The ACP host library retains the existing adapter's session, prompt and
  permission callbacks while its client is disconnected. The private Unix
  socket also requires an independent control token. Never pass it to an
  engine, its environment, or an MCP server. Workspace, launchers and MCP
  entries are operator configuration, not RPC input.
- The host assigns a generation; clients address a saved turn by generation
  and caller-assigned turn ID. Attach does not submit a prompt. Older cursors
  can report an event gap; callers should use the terminal snapshot rather
  than infer missing text. A permission response must match a currently
  pending opaque request ID in that turn. A terminal receipt can be acknowledged
  repeatedly without reopening the turn.
- Upgrade both the runtime and host to enable immediate permission requests.
  Foreground and task subscribers listen on the private authenticated socket.
  An accepted input can use the inline request after local policy checks.
  Protected operations still require their own approval. Reconnection hints
  and large operations trigger a fresh attach. Periodic reconciliation remains
  available for missed requests and older hosts. Keep stream contents private.
- These records live in the independent ACP host process. A new host generation
  is not evidence that a previous turn never ran. Do not automatically replay
  against a replacement host, including when the start response was lost.

## Upgrading from the native Codex route

Drain both foreground and background work before replacing the runtime and
host together. Their input, steering and permission messages must agree.
The previous Codex foreground and task sockets are no longer used. Existing
database records stay available for audit. New Codex conversations use an
ACP binding. Do not import a live native writer or replay interrupted work.
A new binding may carry up to three delivered exchanges from the same sender,
chat, topic, trust scope and workspace as context. It carries no grants.

## Configure in an isolated trial

- ACP: run `npm run serve:engine-host` independently with the same configured
  ACP launchers, models, and `LARK_AGENT_WORKSPACE_ROOT`. Set
  `LARK_AGENT_ENGINE_HOST_SOCKET` and the same private
  `LARK_AGENT_ENGINE_HOST_TOKEN` in both processes. The socket's parent
  directory must be user-owned with no group or other access. Select hosted
  engine IDs on Lark with `LARK_AGENT_ENGINE_HOST_ENGINES` (comma-separated).
  A hosted engine never falls back to a different launcher to bypass its policy.

Include `codex` in the hosted IDs to retain Codex ACP turns alongside the
other engines. Set `LARK_AGENT_RUNTIME_URL` on the host to mount foreground
MCP tools. Use matching launchers and the same working directory on both sides.

On a correction, Lark journals the new input before the RPC. While the
receipt is pending the old tool token cannot authorize new work. Only a
confirmed input can become the source of a later approval or reply. Losing
the receipt does not authorize a fresh run. Reattachment reads the same host
generation and input IDs. See [steering](topic-execution-engines.md#steering).

Retained ACP foreground sessions can use the scoped `lark_stickers` MCP alongside
`lark_tools`. History-image search and open stay within the source chat/topic.
Registered output files and sticker selections are saved with the original
turn, so they survive a Lark runtime restart. Files are revalidated and queued
only on a normal final result; stickers also require a delivered text reply.
An in-flight tool call itself is not replayed. Legacy per-operation cards and
Lark MCP calls without receipt support are not reattached. The engine host
itself cannot be hot restarted.

Forge host operations from retained ACP foreground
sessions can recover their original result across a Lark runtime restart when
using an updated Lark MCP helper. Forge claims a request ID
before executing and retains its response; Lark persists that ID before the only
submission. A disconnected helper reads the same receipt instead of submitting
again. An unknown result is not success and will not re-execute the operation.
Upgrade Forge first; versions without the protocol keep the legacy synchronous
path. A running MCP helper must reload its code before it can wait across a
disconnect. If Forge itself is lost, it cannot adopt an already-running child.

To return to in-process ACP, wait for work and receipts to drain before
removing the host settings. In-process sessions cannot outlive the runtime.
