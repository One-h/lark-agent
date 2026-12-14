import { randomUUID } from "node:crypto";
import type { ExecutionEngine, ExecutionTurnResult } from "@lark-agent/conversation-runtime";

// An in-process peer for tests that control the timing of a tool callback,
// a correction and the final answer independently.
export function acpFixture() {
  const calls: Array<{ method: string; params: any; id?: string; result?: any }> = [];
  const sessions = new Map<string, { finish(value:ExecutionTurnResult):void; approve(text:string):Promise<boolean> }>();
  let gate: Promise<void> | undefined, release: (() => void) | undefined;
  const engine: ExecutionEngine = {
    descriptor:{id:"codex",label:"Codex ACP fixture",models:[]},driverKind:"acp",
    supportsNativeApproval:true,supportsLarkMcp:true,supportsPolicy:()=>true,
    async open({sessionId,policy,authorizeNative,signal,model,reasoningEffort}) {
      const id = sessionId ?? randomUUID();
      const params = {...policy,sessionId,id,model,reasoningEffort};
      calls.push({method:sessionId?"session/resume":"session/new",params});
      await gate;
      let resolve!: (result: ExecutionTurnResult) => void;
      const promise = new Promise<ExecutionTurnResult>(done => { resolve = done; });
      const pending = { promise, resolve };
      const current = () => !signal.aborted && sessions.get(id)?.finish === pending.resolve;
      sessions.set(id,{finish:pending.resolve, approve:async text => await authorizeNative?.({engineId:"codex",text,cwd:policy.cwd},signal,current) ?? false});
      return { id, async run(text,_,emit) {
        calls.push({method:"session/prompt",params:{...params,text}});
        emit?.({type:"work",stage:"read"});
        return await pending.promise;
      }, async steer(text) {
        calls.push({method:"_session/steering",params:{...params,text}});
        return "injected";
      },close() {
        if (sessions.get(id)?.finish === pending.resolve) sessions.delete(id);
        pending.resolve({status:"cancelled"});
      }};
    }
  };
  return {engine,calls,active:sessions,
    hold() { gate = new Promise<void>(resolve => { release = resolve; }); },
    release() { release?.(); gate = undefined; },
    finish(id:string,text:string,success=true) {
    const run = sessions.get(id);
    if (!run) throw new Error("No live fixture session");
    run.finish(success ? {status:"completed",text} : {status:"cancelled"});
  }, request(id:string,requestId:string,text:string) {
    const run = sessions.get(id);
    if (!run) throw new Error("No live fixture session");
    void run.approve(text).catch(()=>false).then(allow => calls.push({id:requestId,method:"decision",params:{},result:{decision:allow?"accept":"decline"}}));
  }};
}
