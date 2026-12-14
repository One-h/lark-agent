import { randomUUID } from "node:crypto";
import { AcpExecutionError, type AcpFailure } from "./acpFailure.js";
import type { EngineImage } from "./executionEngines.js";
import type { ExecutionEngine, ExecutionEngineEvent, ExecutionWorkStage, ExecutionWorkSummary, ExecutionEngineSession, ExecutionNativeApproval, ExecutionTurnResult } from "./executionEngines.js";

type OpenOptions = Omit<Parameters<ExecutionEngine["open"]>[0], "signal" | "authorizeNative">;
type NativeOperation = Parameters<ExecutionNativeApproval>[0];
type Event = { sequence: number; event: ExecutionEngineEvent };
type Approval = { id: string; operation: NativeOperation; inputId?: string };
type PendingApproval = { approval: Approval; answer: (allow: boolean) => boolean; stillCurrent: () => boolean };
export type RetainedInputStatus = { id: string; state: "accepted" | "notAccepted" | "uncertain" | "pending" };
type Input = { stop?: AbortController; state: RetainedInputStatus["state"]; done?: Promise<void> };
const inputsPerTurn = 32;
type Status = { state: "starting" } | { state: "active"; sessionId: string }
  | { state: "finished"; sessionId: string; result: ExecutionTurnResult }
  | { state: "failed"; sessionId: string | null; diagnostic?: AcpFailure }
  | { state: "acknowledged"; sessionId: string | null };
type Turn = {
  id: string;
  engineId: string;
  status: Status;
  controller: AbortController;
  events: Event[];
  retainedTextChars: number;
  work: ExecutionWorkSummary;
  sequence: number;
  approvals: Map<string, PendingApproval>;
  inputs: Map<string, Input>;
  activeSession?: ExecutionEngineSession;
  acceptedInputId?: string;
  done: Promise<void>;
};

// Owned by the process that owns the engine connection, not by a Lark subscriber.
export class RetainedExecutionTurns {
  private readonly turns = new Map<string, Turn>();
  private readonly boundSessions = new Set<string>();
  private stopping = false;

  constructor(private readonly limits = { turns: 64, eventsPerTurn: 512, rememberedIds: 16_384 },
    private readonly onApproval?: (turnId: string, engineId: string, approval: Approval) => void) {}

  *pendingApprovalTurns() {
    for (const turn of this.turns.values()) {
      if (turn.status.state === "active" && turn.approvals.size) yield { id: turn.id, engineId: turn.engineId };
    }
  }

  get unacknowledgedCount() {
    return [...this.turns.values()].filter(turn => turn.status.state !== "acknowledged").length;
  }

  start(id: string, engine: ExecutionEngine, options: OpenOptions, text: string, duration?: number, images?: EngineImage[]): void {
    if (this.stopping) throw new Error("Execution host is stopping");
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id) || this.turns.has(id)) throw new Error("Invalid or existing execution turn ID");
    if (this.turns.size >= this.limits.rememberedIds
      || this.unacknowledgedCount >= this.limits.turns) {
      throw new Error("Execution host is at capacity");
    }
    const turn: Turn = {
      id, engineId: engine.descriptor.id, status: { state: "starting" }, controller: new AbortController(),
      events: [], work: { completed: {} }, retainedTextChars: 0, sequence: 0, approvals: new Map(), inputs: new Map(), done: Promise.resolve()
    };
    this.turns.set(id, turn);
    const timer = duration === undefined ? undefined : setTimeout(() => turn.controller.abort(), duration).unref();
    turn.done = this.run(turn, engine, options, text, images).finally(() => clearTimeout(timer));
  }

  attach(id: string, afterSequence = 0) {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) throw new Error("Invalid execution event cursor");
    const turn = this.turns.get(id);
    if (!turn) return null;
    if (afterSequence > turn.sequence) throw new Error("Execution event cursor is ahead of the retained turn");
    return {
      engineId: turn.engineId,
      status: turn.status,
      sequence: turn.sequence,
      work: { stage: turn.work.stage, completed: { ...turn.work.completed } },
      gap: afterSequence < (turn.events[0]?.sequence ?? (turn.sequence + 1)) - 1,
      events: turn.events.filter(entry => entry.sequence > afterSequence),
      approvals: [...turn.approvals.values()].filter(entry => entry.stillCurrent()).map(entry => entry.approval),
      inputs: [...turn.inputs].map(([id, { state }]): RetainedInputStatus => ({ id, state }))
    };
  }

  steer(id: string, inputId: string, text: string, images?: EngineImage[]): RetainedInputStatus {
    const turn = this.turns.get(id);
    if (!turn) throw new Error("Unknown execution turn");
    const previous = turn.inputs.get(inputId);
    if (previous) return { id: inputId, state: previous.state };
    if (turn.inputs.size >= inputsPerTurn) return { id: inputId, state: "notAccepted" };

    const session = turn.activeSession;
    const steer = session?.steer;
    const input: Input = { state: "notAccepted" };
    turn.inputs.set(inputId, input);
    // A permission request must be decided against the input that created it.
    if (steer && !turn.controller.signal.aborted && ![...turn.approvals.values()].some(entry => entry.stillCurrent())) {
      const stop = input.stop = new AbortController();
      input.state = "pending";
      input.done = (async () => {
        try {
          const outcome = await steer.call(session, text, AbortSignal.any([turn.controller.signal, stop.signal]), images);
          if (outcome === "injected" && !inputId.startsWith("context-")) turn.acceptedInputId = inputId;
          input.state = outcome === "injected" ? "accepted" : outcome === "idle" ? "notAccepted" : "uncertain";
        } catch {
          input.state = "uncertain";
        }
      })().finally(() => { delete input.stop; delete input.done; });
    }
    return { id: inputId, state: input.state };
  }

  answerApproval(id: string, requestId: string, allow: boolean): boolean {
    const turn = this.turns.get(id);
    return turn?.status.state === "active" && (turn.approvals.get(requestId)?.answer(allow) ?? false);
  }

  cancel(id: string): boolean {
    const turn = this.turns.get(id);
    if (!turn) {
      if (this.turns.size >= this.limits.rememberedIds) return false;
      this.turns.set(id, { id, engineId: "", status: { state: "acknowledged", sessionId: null }, controller: new AbortController(),
        events: [], work: { completed: {} }, retainedTextChars: 0, sequence: 0, approvals: new Map(), inputs: new Map(), done: Promise.resolve() });
      return true;
    }
    if (turn.status.state !== "active" && turn.status.state !== "starting") return false;
    turn.controller.abort();
    return true;
  }

  // Keep the turn ID reserved until this host exits. Late retries cannot start it twice.
  async acknowledge(id: string): Promise<boolean> {
    const turn = this.turns.get(id);
    if (turn?.status.state === "acknowledged") return true;
    if (!turn || turn.status.state !== "finished" && turn.status.state !== "failed") return false;
    const sessionId = turn.status.sessionId;
    await turn.done;
    turn.events = [];
    turn.retainedTextChars = 0;
    turn.status = { state: "acknowledged", sessionId };
    return true;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const turn of this.turns.values()) turn.controller.abort();
    await Promise.all([...this.turns.values()].map(turn => turn.done));
  }

  private async run(turn: Turn, engine: ExecutionEngine, options: OpenOptions, text: string, images?: EngineImage[]): Promise<void> {
    let session: Awaited<ReturnType<ExecutionEngine["open"]>> | undefined;
    let sessionKey: string | undefined;
    let terminal: Status;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let closing: Promise<void> | undefined;
    const closeSession = () => closing ??= Promise.resolve().then(() => session?.close()).catch(() => {});
    const closeOnAbort = () => { closeTimer = setTimeout(() => { void closeSession(); }, 5_000).unref(); };
    const bindSession = (sessionId: string) => {
      const key = JSON.stringify([engine.descriptor.id, sessionId]);
      if (this.boundSessions.has(key)) throw new Error("Execution engine session is already active");
      this.boundSessions.add(key);
      sessionKey = key;
    };
    try {
      if (options.sessionId !== null) bindSession(options.sessionId);
      const authorizeNative: ExecutionNativeApproval = (operation, signal, stillCurrent) => {
        if (!turn.activeSession || signal.aborted || !stillCurrent()) return Promise.resolve(false);
        const id = randomUUID();
        return new Promise<boolean>(resolve => {
          const active = () => !!turn.activeSession && !signal.aborted && !turn.controller.signal.aborted && stillCurrent();
          const done = (result: boolean) => {
            turn.approvals.delete(id);
            signal.removeEventListener("abort", abort);
            turn.controller.signal.removeEventListener("abort", abort);
            resolve(result);
          };
          const abort = () => done(false);
          const approval = { id, operation, inputId: turn.acceptedInputId };
          turn.approvals.set(id, {
            approval,
            stillCurrent: active,
            answer: allow => {
              if (!active() || !turn.approvals.has(id)) return false;
              done(allow);
              return true;
            }
          });
          signal.addEventListener("abort", abort, { once: true });
          turn.controller.signal.addEventListener("abort", abort, { once: true });
          this.onApproval?.(turn.id, turn.engineId, approval);
        });
      };
      session = await engine.open({ ...options, signal: turn.controller.signal, authorizeNative });
      turn.controller.signal.throwIfAborted();
      if (options.sessionId === null) bindSession(session.id);
      else if (options.sessionId !== session.id) throw new Error("Execution engine returned a different session");
      turn.activeSession = session;
      turn.status = { state: "active", sessionId: session.id };
      turn.controller.signal.addEventListener("abort", closeOnAbort, { once: true });
      const activeStages = new Map<ExecutionWorkStage, number>();
      const result = await session.run(text, turn.controller.signal, event => {
        // Aggregate once at the source: attach calls overlap and the event window can roll over.
        if (event.type === "work") {
          const active = activeStages.get(event.stage) ?? 0;
          if (event.completed !== undefined) {
            if (active > 1) activeStages.set(event.stage, active - 1);
            else activeStages.delete(event.stage);
            if (event.completed) {
              const counts = turn.work.completed;
              counts[event.stage] = (counts[event.stage] ?? 0) + 1;
            }
            if (!activeStages.has(event.stage) && turn.work.stage === event.stage)
              turn.work.stage = Array.from(activeStages.keys()).at(-1);
            return;
          }
          activeStages.set(event.stage, active + 1);
          turn.work.stage = event.stage;
        }
        turn.events.push({ sequence: ++turn.sequence, event });
        if (event.type === "text-delta") turn.retainedTextChars += event.text.length;
        while (turn.events.length > this.limits.eventsPerTurn || turn.retainedTextChars > 128_000) {
          const removed = turn.events.shift()?.event;
          if (removed?.type === "text-delta") turn.retainedTextChars -= removed.text.length;
        }
      }, images);
      terminal = { state: "finished", sessionId: session.id, result };
    } catch (error) {
      if (!turn.controller.signal.aborted) {
        const reason = error instanceof Error ? error.message : String(error ?? "unknown");
        console.warn(`[retained-turn] failed id=${turn.id} engine=${engine.descriptor.id} error=${reason.replace(/\s+/g, " ").slice(0, 240)}`);
      }
      terminal = { state: "failed", sessionId: session?.id ?? null,
        ...(!turn.controller.signal.aborted && error instanceof AcpExecutionError && { diagnostic: error.diagnostic }) };
    }
    // Stop accepting new input before exposing the terminal result or releasing the session.
    turn.activeSession = undefined;
    // A long tool can legitimately delay the next input-consumption boundary.
    // End pending waits with the owning session, never retry on a fixed timer.
    for (const input of turn.inputs.values()) input.stop?.abort();
    const pending = [...turn.inputs.values()].flatMap(input => input.done ? [input.done] : []);
    if (pending.length) await Promise.all(pending);
    turn.status = terminal;
    turn.controller.signal.removeEventListener("abort", closeOnAbort);
    clearTimeout(closeTimer);
    turn.controller.abort();
    await closeSession();
    if (sessionKey) this.boundSessions.delete(sessionKey);
  }
}
