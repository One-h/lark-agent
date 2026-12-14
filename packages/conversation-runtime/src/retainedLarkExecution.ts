import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { acpDiagnostic, type AcpFailure } from "./acpFailure.js";
import { AcpDispatchDiagnostic, DispatchRefusal } from "./acpDispatchDiagnostic.js";
import type Database from "better-sqlite3";
import { quarantineLarkExecution } from "./crashRecovery.js";
import { unavailableEngineImages, type EngineImage, type ExecutionReasoningEffort, type ExecutionNativeApproval, type ExecutionTurnResult, type ExecutionWorkStage } from "./executionEngines.js";
import type { RetainedInputStatus } from "./retainedExecutionTurns.js";
import { RetainedExecutionClient, RetainedHostError, type ApprovalNotice, type RetainedHostConfig, type RetainedHostStatus, type RetainedTurnSnapshot } from "./retainedExecutionClient.js";

type Binding = { message_id: number; turn_id: string; generation: string; session_key: string;
  engine_id: string; trusted: number; deadline: string; finalized: number;
  input_accepted?: number; steered?: number; steer_closed?: number; pending_message_id?: number | null; media_state?: string | null };
type Local = { controller: AbortController; requests: Set<string>; pending: Set<string>; sequence: number;
  stage?: ExecutionWorkStage; observed?: string };
type Source = { messageId: number; engineId: string; sessionKey: string; trusted: boolean };
type ForegroundInput = Source & {
  prompt: string | ((contextToken: string | undefined, steered: boolean) => string);
  images?: EngineImage[]; model: string | null; sessionId: string | null; larkTools?: boolean;
  mediaInstructions?: () => string; reasoningEffort?: ExecutionReasoningEffort | null;
};
type Operation = Parameters<ExecutionNativeApproval>[0];
type Hooks = {
  workspace(): string;
  admit(source: Source): boolean;
  current(binding: Binding, sessionId?: string): boolean;
  acceptSession(binding: Binding, sessionId: string): void;
  acceptInput(binding: Binding, sessionId: string): void;
  authorize(binding: Binding, requestId: string, operation: Operation, signal: AbortSignal, stillCurrent: () => boolean): Promise<boolean>;
  observe(binding: Binding, sessionId: string, stage?: ExecutionWorkStage): boolean;
  finish(binding: Binding, result: ExecutionTurnResult | null, diagnostic?: AcpFailure): (() => void) | undefined;
  ended(binding: Binding, result: ExecutionTurnResult | null, diagnostic?: AcpFailure): void;
};


export class RetainedLarkExecution {
  private readonly client: RetainedExecutionClient;
  private readonly lifetime = new AbortController();
  private readonly snapshots = new Map<string, symbol>();
  private readonly active = new Map<string, Local>();
  private readonly mcpSessions = new Map<string, string>();
  private readonly offering = new Set<string>();
  private readonly cancelling = new Set<string>();
  private busy = false;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly db: Database.Database, settings: RetainedHostConfig, private readonly hooks: Hooks) {
    this.client = new RetainedExecutionClient(settings);
  }

  supports(engineId: string) { return this.client.supports(engineId); }

  get(messageId: number): Binding | undefined {
    return this.db.prepare("SELECT * FROM lark_retained_turns WHERE message_id=? AND finalized=0").get(messageId) as Binding | undefined;
  }

  tracks(messageId: number): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM lark_retained_turns WHERE (message_id=? OR pending_message_id=?) AND finalized=0").get(messageId, messageId));
  }

  busySession(key: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM lark_retained_turns WHERE session_key=? AND finalized=0").get(key));
  }

  bindings(): Binding[] {
    return this.db.prepare("SELECT * FROM lark_retained_turns WHERE finalized=0").all() as Binding[];
  }

  private isExpired(deadline: string): boolean {
    return Boolean(deadline) && Date.parse(deadline) <= Date.now();
  }

  owns(messageId: number, turnId: string, requestId?: string): boolean {
    const binding = this.get(messageId);
    const local = this.active.get(turnId);
    return Boolean(binding?.turn_id === turnId && !binding.pending_message_id && local && !local.controller.signal.aborted && this.hooks.current(binding)
      && !this.isExpired(binding.deadline) && (!requestId || local.pending.has(requestId)));
  }

  async confirm(messageId: number, turnId: string, requestId: string): Promise<boolean> {
    const binding = this.get(messageId);
    if (!binding || binding.turn_id !== turnId || !this.owns(messageId, turnId, requestId)) return false;
    try {
      const snapshot = await this.call<RetainedTurnSnapshot | null>(binding, { method: "attach", afterSequence: 0 });
      return snapshot?.engineId === binding.engine_id && snapshot.status.state === "active"
        && snapshot.approvals.some(request => request.id === requestId) && this.owns(messageId, turnId, requestId);
    } catch { return false; }
  }

  getForegroundMcpBinding(token: string): Binding | undefined {
    return this.foregroundMcpBinding(token, true);
  }

  async resolveForegroundMcpBinding(token: string): Promise<Binding | undefined> {
    // A tool can arrive immediately after the driver consumed a correction,
    // before the next observer poll moves the durable binding to its source.
    if (!this.db.open || this.lifetime.signal.aborted || !/^[A-Za-z0-9_-]{32}$/.test(token)) return;
    const pending = this.bindings().find(b => b.pending_message_id && this.contextToken(this.candidate(b)) === token);
    if (pending) await this.refresh(pending).catch(() => {});
    const binding = this.foregroundMcpBinding(token, false);
    if (binding && await this.confirmForegroundMcp(binding.message_id, binding.turn_id, token)) return this.getForegroundMcpBinding(token);
  }

  private foregroundMcpBinding(token: string, confirmed: boolean): Binding | undefined {
    if (!this.db.open || this.lifetime.signal.aborted || confirmed && this.mcpSessions.size === 0
      || !/^[A-Za-z0-9_-]{32}$/.test(token)) return;
    return this.bindings().find(binding => {
      const sessionId = this.mcpSessions.get(binding.turn_id);
      return (!confirmed || sessionId !== undefined) && this.contextToken(binding) === token
        && this.foregroundCurrent(binding, confirmed ? sessionId : undefined);
    });
  }

  async confirmForegroundMcp(messageId: number, turnId: string, token: string): Promise<boolean> {
    if (!this.db.open || this.lifetime.signal.aborted) return false;
    const binding = this.get(messageId);
    if (!binding || binding.turn_id !== turnId || this.contextToken(binding) !== token || !this.foregroundCurrent(binding)) return false;
    try {
      const snapshot = await this.call<RetainedTurnSnapshot | null>(binding,
        { method: "attach", afterSequence: this.active.get(turnId)?.sequence ?? 0 });
      if (snapshot?.foregroundLarkToolsActive === true && snapshot.engineId === binding.engine_id
        && snapshot.status.state === "active" && typeof snapshot.status.sessionId === "string" && snapshot.status.sessionId
        && this.foregroundCurrent(binding)) {
        const sessionId = snapshot.status.sessionId;
        // The first tool can arrive before the observer poll, including after a restart.
        this.hooks.acceptSession(binding, sessionId);
        if (this.foregroundCurrent(binding, sessionId)) {
          this.hooks.acceptInput(binding, sessionId);
          this.mcpSessions.set(turnId, sessionId);
          return true;
        }
      }
    } catch { /* An unavailable or changed host cannot authorize a tool. */ }
    this.mcpSessions.delete(turnId);
    return false;
  }

  private foregroundCurrent(binding: Binding, sessionId?: string): boolean {
    if (this.lifetime.signal.aborted || !this.db.open || this.cancelling.has(binding.turn_id)
      || !this.supports(binding.engine_id) || this.isExpired(binding.deadline)) return false;
    const current = this.get(binding.message_id);
    return Boolean(current?.turn_id === binding.turn_id && !current.pending_message_id && current.generation === binding.generation
      && current.engine_id === binding.engine_id && current.session_key === binding.session_key
      && current.trusted === binding.trusted && current.deadline === binding.deadline && this.hooks.current(current, sessionId));
  }

  private contextToken(binding: Binding): string {
    const id = binding.steered ? binding.turn_id + ":" + binding.message_id : binding.turn_id;
    return this.client.foregroundMcpContextToken(binding.generation, id);
  }

  private candidate(binding: Binding): Binding {
    return { ...binding, message_id: binding.pending_message_id!, pending_message_id: null, steered: 1 };
  }

  private canSteer(binding: Binding, input: ForegroundInput): boolean {
    // Already staged files are scoped to the original source's output
    // directory. Let that input deliver instead of losing or rebinding them.
    if (binding.media_state) {
      const media = JSON.parse(binding.media_state);
      if (media.attachments?.files?.length || media.sticker?.selectedId) return false;
    }
    if (binding.steer_closed || binding.pending_message_id || this.cancelling.has(binding.turn_id)
      || this.active.get(binding.turn_id)?.pending.size
      || binding.engine_id !== input.engineId || binding.trusted !== Number(input.trusted)
      || !input.sessionId || !this.hooks.current(binding, input.sessionId)) return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM lark_messages current JOIN lark_messages next
        ON next.chat_id=current.chat_id AND next.thread_id IS current.thread_id
          AND next.sender_id=current.sender_id AND next.sender_type='user' AND current.sender_type='user'
        JOIN lark_topic_engine_runs run ON run.lark_message_id=current.id
        WHERE current.id=? AND next.id=? AND current.id<next.id AND run.model IS ?
          AND current.reply_trigger IN ('p2p','mention','topic') AND next.reply_trigger IN ('p2p','mention','topic')`)
      .get(binding.message_id, input.messageId, input.model));
  }

  private defer(messageId: number) {
    this.db.prepare("UPDATE lark_messages SET codex_dispatch_phase='queued' WHERE id=? AND codex_status='queued' AND codex_dispatch_phase='preparing'").run(messageId);
  }

  async start(input: ForegroundInput, trace: AcpDispatchDiagnostic): Promise<void> {
    trace.stage = "host_status";
    const host = await this.client.call<RetainedHostStatus>({ method: "status" }, this.lifetime.signal);
    if (host.workspace !== this.hooks.workspace()) throw new DispatchRefusal("workspace_mismatch");
    this.lifetime.signal.throwIfAborted();
    const existing = this.db.prepare("SELECT * FROM lark_retained_turns WHERE session_key=? AND finalized=0").get(input.sessionKey) as Binding | undefined;
    if (existing && (existing.generation !== host.generation || !this.canSteer(existing, input))) return this.defer(input.messageId);
    const turnId = existing?.turn_id ?? randomUUID();
    const engine = host.engines?.find(e => e.id === input.engineId);
    const foreground = input.larkTools && engine?.foregroundLarkTools === true;
    const acceptsImages = engine?.imageInput;
    const token = foreground ? this.client.foregroundMcpContextToken(host.generation, existing ? turnId + ":" + input.messageId : turnId) : undefined;
    const preparedPrompt = typeof input.prompt === "function";
    const media = foreground && engine?.foregroundMediaTools && !preparedPrompt ? input.mediaInstructions?.() ?? "" : "";
    const suffix = (input.images?.length && !acceptsImages ? unavailableEngineImages : "") + (media ? "\n\n" + media : "");
    const text = (typeof input.prompt === "function" ? input.prompt(token, Boolean(existing)) : input.prompt) + suffix;
    if (!text.trim() || text.length > 256_000) throw new DispatchRefusal("prompt_too_large");
    const images = acceptsImages && input.images?.length ? input.images : undefined;
    if (existing) {
      trace.stage = "steer";
      const inputId = String(input.messageId);
      this.db.transaction(() => {
        if (!this.hooks.admit(input)) throw new DispatchRefusal("context_changed");
        if (!this.db.prepare(`UPDATE lark_retained_turns SET pending_message_id=?
          WHERE message_id=? AND turn_id=? AND finalized=0 AND pending_message_id IS NULL`)
          .run(input.messageId, existing.message_id, turnId).changes) throw new DispatchRefusal("admission_changed");
        if (!this.db.prepare(`UPDATE lark_messages SET codex_status='running',codex_turn_id=?,codex_dispatch_phase='submitted',
          codex_started_at=?,codex_last_heartbeat_at=? WHERE id=? AND codex_status='queued' AND codex_dispatch_phase='preparing'`)
          .run(turnId, new Date().toISOString(), new Date().toISOString(), input.messageId).changes)
          throw new DispatchRefusal("admission_changed");
      })();
      this.offering.add(turnId);
      try {
        const receipt = await this.call<RetainedInputStatus>(existing, { method: "steer", inputId, text, images });
        // A full host input ledger can refuse without allocating a new entry.
        if (receipt.id === inputId && receipt.state === "notAccepted" && !this.lifetime.signal.aborted) {
          const live = this.get(existing.message_id);
          if (live?.turn_id === turnId && live.pending_message_id === input.messageId) this.settleSteer(live, receipt.state);
        }
      } catch (error) {
        trace.record(error, turnId); // Only observe the original input ID after a lost receipt.
      } finally { this.offering.delete(turnId); }
      void this.poll();
      return;
    }
    const deadline = "";
    trace.stage = "admission";
    this.db.transaction(() => {
      if (!this.hooks.admit(input)) throw new DispatchRefusal("context_changed");
      if (this.busySession(input.sessionKey)) throw new DispatchRefusal("session_busy");
      trace.stage = "binding";
      if (!this.db.prepare(`UPDATE lark_messages SET codex_status='running',codex_turn_id=?,codex_session_id=NULL,
        codex_dispatch_phase='submitted',codex_started_at=?,codex_last_heartbeat_at=? WHERE id=?
        AND codex_status='queued' AND codex_dispatch_phase='preparing'`).run(turnId, new Date().toISOString(),
        new Date().toISOString(), input.messageId).changes) throw new DispatchRefusal("admission_changed");
      this.db.prepare(`INSERT INTO lark_retained_turns(message_id,turn_id,generation,session_key,engine_id,trusted,deadline)
        VALUES(?,?,?,?,?,?,?)`).run(input.messageId, turnId, host.generation, input.sessionKey, input.engineId, Number(input.trusted), deadline);
    })();
    try {
      await this.client.call({ method: "start", generation: host.generation, id: turnId, engineId: input.engineId,
        text, images, sessionId: input.sessionId, model: input.model, trusted: input.trusted,
        ...(preparedPrompt && { preparedPrompt }), reasoningEffort: input.reasoningEffort,
        lane: foreground ? "foreground" : host.plainForegroundGuidance ? "foreground-plain" : undefined }, this.lifetime.signal);
    } catch (error) {
      trace.stage = "start_receipt";
      trace.record(error, turnId);
      // Even a lost response can mean the engine accepted this exact request.
      // Only attach is allowed after the commit above; never resubmit.
    }
    void this.poll();
  }

  async appendOwnerContext(turnId: string, inputId: string, text: string): Promise<void> {
    const binding = this.bindings().find(row => row.turn_id === turnId);
    if (!binding || !this.foregroundCurrent(binding) || !this.db.prepare(
      "SELECT 1 FROM lark_messages WHERE id=? AND reply_trigger='owner_mention'").get(binding.message_id))
      throw new Error("Owner-assist turn is no longer current");
    const id = "context-" + createHash("sha256").update(inputId).digest("hex");
    let result = await this.call<RetainedInputStatus>(binding, { method: "steer", inputId: id, text });
    while (result.state === "pending" && this.foregroundCurrent(binding)) {
      await delay(80, undefined, { signal: this.lifetime.signal });
      const snapshot = await this.call<RetainedTurnSnapshot | null>(binding, { method: "attach", afterSequence: 0 });
      const updated = snapshot?.engineId === binding.engine_id && snapshot.inputs.find(item => item.id === id);
      if (!updated) break;
      result = updated;
    }
    if (result.id !== id || result.state !== "accepted" || !this.foregroundCurrent(binding))
      throw new Error("Owner context update was not confirmed on the original turn");
  }

  private onApproval({ generation, id, engineId, approval }: ApprovalNotice) {
    if (this.lifetime.signal.aborted || !this.db.open) return;
    const binding = this.db.prepare("SELECT * FROM lark_retained_turns WHERE generation=? AND turn_id=? AND finalized=0")
      .get(generation, id) as Binding | undefined;
    if (!binding || binding.engine_id !== engineId) return;
    const local = this.active.get(id);
    if (!local || !approval || !binding.input_accepted || !this.foregroundCurrent(binding)) {
      void this.refresh(binding).catch(() => {});
      return;
    }
    // An existing binding can use the scoped request directly. Invalidate
    // snapshots already in flight so they cannot discard this request.
    this.snapshots.delete(id);
    local.pending.add(approval.id);
    this.processApproval(binding, local, approval);
  }

  resume(): void {
    if (!this.timer) this.client.watchApprovals("foreground", this.lifetime.signal, notice => this.onApproval(notice));
    this.timer ??= setInterval(() => { void this.poll(); }, 400).unref();
    void this.poll();
  }

  stop(): void {
    clearInterval(this.timer);
    this.lifetime.abort();
    for (const local of this.active.values()) local.controller.abort();
    this.active.clear();
    this.mcpSessions.clear();
    this.cancelling.clear();
  }

  async cancel(binding: Binding): Promise<void> {
    this.cancelling.add(binding.turn_id);
    this.mcpSessions.delete(binding.turn_id);
    this.active.get(binding.turn_id)?.controller.abort();
    await this.call(binding, { method: "cancel" }).catch(() => {});
  }

  private call<T>(binding: Binding, request: Record<string, unknown>): Promise<T> {
    return this.client.call<T>({ ...request, generation: binding.generation, id: binding.turn_id }, this.lifetime.signal);
  }

  private async poll(): Promise<void> {
    if (this.busy || this.lifetime.signal.aborted || !this.db.open) return;
    this.busy = true;
    try {
      const rows = this.db.prepare("SELECT * FROM lark_retained_turns ORDER BY finalized, message_id").all() as Binding[];
      await Promise.all(rows.map(async binding => { try { await this.refresh(binding); } catch { /* Retry reads, never start again. */ } }));
    } finally { this.busy = false; }
  }

  // Only an explicit refusal permits the same message to start a new turn.
  // A missing or ambiguous receipt must never reissue a possible write.
  private settleSteer(binding: Binding, state: "accepted" | "notAccepted") {
    const next = this.candidate(binding);
    this.db.transaction(() => {
      if (state === "notAccepted") {
        this.db.prepare(`UPDATE lark_retained_turns SET pending_message_id=NULL,steer_closed=1 WHERE turn_id=?`).run(binding.turn_id);
        this.db.prepare(`UPDATE lark_messages SET codex_status='queued',codex_turn_id=NULL,codex_dispatch_phase='queued',
          codex_started_at=NULL,codex_last_heartbeat_at=NULL WHERE id=? AND codex_turn_id=? AND codex_status='running'`)
          .run(next.message_id, binding.turn_id);
        return;
      }
      // The logical turn and host generation stay fixed; only its latest
      // accepted source may authorize subsequent tools and receive the reply.
      this.db.prepare(`UPDATE lark_messages SET codex_status='no_reply',codex_finished_at=?,codex_last_heartbeat_at=NULL,
        codex_dispatch_phase='finalized',reply_status=CASE WHEN reply_status='pending' THEN 'skipped' ELSE reply_status END
        WHERE id=? AND codex_turn_id=? AND codex_status='running'`)
        .run(new Date().toISOString(), binding.message_id, binding.turn_id);
      this.db.prepare(`UPDATE lark_retained_turns SET message_id=?,pending_message_id=NULL,steered=1,input_accepted=0,
        media_state=NULL WHERE turn_id=?`).run(next.message_id, binding.turn_id);
    })();
    if (state === "notAccepted") return { ...binding, pending_message_id: null, steer_closed: 1 };
    this.active.get(binding.turn_id)?.controller.abort();
    this.active.delete(binding.turn_id);
    this.mcpSessions.delete(binding.turn_id);
    return next;
  }

  private async refresh(binding: Binding): Promise<void> {
    if (binding.finalized) {
      try { if (!(await this.call<{ acknowledged: boolean }>(binding, { method: "acknowledge" })).acknowledged) return; }
      catch (error) { if (!(error instanceof RetainedHostError) || error.status !== 409) return; }
      if (!this.lifetime.signal.aborted) this.db.prepare("DELETE FROM lark_retained_turns WHERE turn_id=? AND finalized=1").run(binding.turn_id);
      return;
    }
    if (!this.supports(binding.engine_id) || !this.hooks.current(binding)) {
      await this.cancel(binding);
      if (!this.lifetime.signal.aborted) this.finish(binding, null);
      return;
    }
    if (this.offering.has(binding.turn_id)) return;
    let local = this.active.get(binding.turn_id);
    // A notification can arrive before the initial attach creates Local.
    // Only the latest read can replace the pending request set.
    const ticket = Symbol();
    this.snapshots.set(binding.turn_id, ticket);
    let snapshot: RetainedTurnSnapshot | null;
    try {
      snapshot = await this.call(binding, { method: "attach", afterSequence: local?.sequence ?? 0 });
      if (this.snapshots.get(binding.turn_id) !== ticket) return;
    } catch (error) {
      if (this.snapshots.get(binding.turn_id) !== ticket) return;
      if (!this.lifetime.signal.aborted && (error instanceof RetainedHostError && error.status === 409
        || this.isExpired(binding.deadline))) this.finish(binding, null);
      return;
    } finally {
      if (this.snapshots.get(binding.turn_id) === ticket) this.snapshots.delete(binding.turn_id);
    }
    if (this.lifetime.signal.aborted || this.active.get(binding.turn_id) !== local) return;
    const live = this.get(binding.message_id);
    if (!live || live.turn_id !== binding.turn_id || live.pending_message_id !== binding.pending_message_id
      || !this.hooks.current(binding) || this.offering.has(binding.turn_id)) return;
    if (snapshot && snapshot.engineId !== binding.engine_id) { this.finish(binding, null); return; }
    if (snapshot && snapshot.status.state !== "starting" && snapshot.foregroundLarkToolsActive !== true) {
      this.mcpSessions.delete(binding.turn_id);
    }
    if (binding.pending_message_id) {
      const state = snapshot?.inputs.find(input => input.id === String(binding.pending_message_id))?.state;
      if (state === "notAccepted") binding = this.settleSteer(binding, state);
      else if (state === "accepted" && this.hooks.current(this.candidate(binding))) {
        binding = this.settleSteer(binding, state);
        local = undefined;
        if (snapshot && "sessionId" in snapshot.status && snapshot.status.sessionId) {
          this.hooks.acceptSession(binding, snapshot.status.sessionId);
          this.hooks.acceptInput(binding, snapshot.status.sessionId);
        }
      } else if (state !== "pending" || snapshot?.status.state !== "active") {
        await this.cancel(binding);
        if (!this.lifetime.signal.aborted) this.finish(binding, null);
        return;
      }
    }
    if (snapshot?.status.state === "failed") {
      this.finish(binding, null, acpDiagnostic(snapshot.status.diagnostic));
      return;
    }
    if (snapshot?.status.state === "finished") {
      this.hooks.acceptSession(binding, snapshot.status.sessionId);
      if (snapshot.status.result.status === "completed" || snapshot.sequence > 0) {
        this.hooks.acceptInput(binding, snapshot.status.sessionId);
      }
      this.finish(binding, snapshot.status.result);
      return;
    }
    if (this.isExpired(binding.deadline)) {
      await this.cancel(binding);
      if (!this.lifetime.signal.aborted) this.finish(binding, null);
      return;
    }
    if (!snapshot) return;
    if (snapshot.status.state === "acknowledged") { this.finish(binding, null); return; }
    if (snapshot.status.state !== "active") return;
    this.hooks.acceptSession(binding, snapshot.status.sessionId);
    if (snapshot.sequence > 0 || snapshot.approvals.length > 0) this.hooks.acceptInput(binding, snapshot.status.sessionId);
    if (!local) {
      local = { controller: new AbortController(), requests: new Set(), pending: new Set(), sequence: 0 };
      this.active.set(binding.turn_id, local);
    }
    const owned = local;
    if (owned.controller.signal.aborted) return;
    owned.sequence = snapshot.sequence;
    owned.pending = new Set(snapshot.approvals.map(request => request.id));
    for (const { event } of snapshot.events) if (event.type === "work") owned.stage = event.stage;
    const progressKey = owned.stage ?? "start";
    if (owned.observed !== progressKey && this.hooks.observe(binding, snapshot.status.sessionId, owned.stage)) {
      owned.observed = progressKey;
    }
    for (const request of snapshot.approvals) this.processApproval(binding, owned, request);
  }

  private processApproval(binding: Binding, owned: Local, request: RetainedTurnSnapshot["approvals"][number]) {
    if (owned.requests.has(request.id) || request.operation.engineId !== binding.engine_id) return;
    if (request.inputId !== (binding.steered ? String(binding.message_id) : undefined)) {
      // Never replay a permission under a later sender instruction.
      void this.call(binding, { method: "answerApproval", requestId: request.id, allow: false }).catch(() => {});
      return;
    }
    owned.requests.add(request.id);
    const current = () => !this.lifetime.signal.aborted && this.owns(binding.message_id, binding.turn_id, request.id);
    void this.hooks.authorize(binding, request.id, request.operation, owned.controller.signal, current)
      .catch(() => false)
      .then(async allow => {
        if (current()) {
          await this.call(binding, { method: "answerApproval", requestId: request.id, allow });
          owned.pending.delete(request.id);
        }
      })
      .catch(() => { owned.requests.delete(request.id); });
  }

  private finish(binding: Binding, result: ExecutionTurnResult | null, diagnostic?: AcpFailure): void {
    this.active.get(binding.turn_id)?.controller.abort();
    this.active.delete(binding.turn_id);
    this.mcpSessions.delete(binding.turn_id);
    this.cancelling.delete(binding.turn_id);
    if (result?.status === "completed") {
      let text = result.text.replaceAll(this.contextToken({ ...binding, steered: 0 }), "[redacted]");
      if (binding.steered) {
        const ids = this.db.prepare("SELECT id FROM lark_messages WHERE codex_turn_id=?").pluck().all(binding.turn_id) as number[];
        for (const message_id of ids) text = text.replaceAll(this.contextToken({ ...binding, message_id }), "[redacted]");
      }
      result = { ...result, text };
    }
    const commit = this.db.transaction(() => {
      if (!this.db.prepare(`UPDATE lark_retained_turns SET finalized=1 WHERE turn_id=? AND finalized=0`).run(binding.turn_id).changes) return;
      if (binding.pending_message_id) quarantineLarkExecution(this.db, binding.pending_message_id, new Date().toISOString());
      return { deliver: this.hooks.finish(binding, result, diagnostic) };
    })();
    if (!commit) return;
    this.hooks.ended(binding, result, diagnostic);
    commit.deliver?.();
  }
}
