// DSH's ACP bridge rejects parallel prompts even though the core accepts
// steering. Extend only the exact bridge builds checked against this ABI.
// No files in the installation or the user's profile are rewritten.
import { registerHooks } from "node:module";
import { createHash } from "node:crypto";
// Only this DSH process needs the bridge. Never propagate the loader to tool children.
delete process.env.NODE_OPTIONS;

const verified = new Set([
  "5893cc3ae1972b5b5826d5847b72d67ed71b105af25ab9b2c50549af5ca0f214",
  "724a2e3858eb7c89be61f83e2f93d746e8174e5a0304f8501f6ba9d815281289"
]);

// Resolve only after the inbox identifies the original turn. Once submitted,
// lack of a receipt is ambiguous and must never cause a second prompt.
async function steer({ params, signal }) {
  const record = requireSession(brandString(params.sessionId));
  record.assertActive();
  const active = record.inflight;
  const usable = () => active && record.inflight === active && active.messageQueued &&
    active.turn !== undefined && !active.cancelStartedIdle && active.endReason === undefined && !record.pendingSteer;
  if (!usable()) return { outcome: "promptRequired" };
  const content = await admitAcpPrompt(record.ctx, record.agent.model.current(), params.prompt, imagePromptEnabled, signal);
  signal?.throwIfAborted();
  if (!usable()) return { outcome: "promptRequired" };
  const message = createUserMessage({ content, source: { kind: "user" } });
  const claim = Promise.withResolvers();
  record.pendingSteer = { id: message.id, turn: active.turn, resolve: claim.resolve };
  const timeout = setTimeout(() => claim.resolve({ outcome: "unconfirmed" }), 60_000).unref();
  try {
    record.agent.steer(message);
    return await claim.promise;
  } finally {
    clearTimeout(timeout);
    if (record.pendingSteer?.id === message.id) record.pendingSteer = undefined;
  }
}

registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith("/@deepseek-ai/dsh-acp/lib/index.js") || !result.source) return result;
    const source = Buffer.from(result.source).toString();
    if (!verified.has(createHash("sha256").update(source).digest("hex"))) return result;
    return { ...result, source: source
      .replace("protocolVersion: PROTOCOL_VERSION,", "protocolVersion: PROTOCOL_VERSION, _meta: {steering: {supported:true}},")
      .replace("onInboxClaimed(message, turn) {", `onInboxClaimed(message, turn) {
        if (this.pendingSteer?.id === message.id)
          this.pendingSteer.resolve({outcome: turn === this.pendingSteer.turn ? "injected" : "unconfirmed"});
      `)
      .replace(".onRequest(methods.agent.session.prompt,",
        `.onRequest("_session/steering", value => value, ${steer.toString()}).onRequest(methods.agent.session.prompt,`) };
  }
});
