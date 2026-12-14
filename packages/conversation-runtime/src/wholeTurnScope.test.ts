import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { boundedReadNamespace, hasWholeTurnReadScope, supplementalReadScope, wholeTurnScope } from "./wholeTurnScope.js";
import type { TurnApprovalInput } from "./turnAutoApproval.js";

test("a whole-turn grant can run a script with --execute without authorizing production deployment or a read-only write", () => {
  const base: TurnApprovalInput = { messageId: 1, turnId: "fixture-turn", senderId: "ou_sender",
    originalMessage: "Run the planned batch", operationKind: "command", cwd: "/tmp", operation: "python3 batch.py --plan" };
  const allows = wholeTurnScope(base);
  const readOnly = wholeTurnScope(base, undefined, true);
  const run = (command: string) => ({ ...base, nativeEngineId: "agy",
    operation: "acp.agy.run_command: " + JSON.stringify({ CommandLine: command }) });
  const batch = run("python3 batch.py --execute");
  assert.equal(allows(batch, true), true);
  assert.equal(allows(batch, false), false);
  assert.equal(readOnly(batch, true), false);
  assert.equal(allows(run("node scripts/deploy-app.mjs --repo demo-api --execute"), true), false);
  assert.equal(allows({ ...batch, turnId: "other-turn" }, true), false);
});

test("managed observability reuse keeps exact source, service, namespace and safe query controls", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "lark-observe-scope-"));
  const relative = ".agents/skills/grafana-observability/scripts/grafana_observe.py";
  fs.mkdirSync(path.dirname(path.join(cwd, relative)), { recursive: true });
  fs.writeFileSync(path.join(cwd, relative), "");
  try {
    const shell = (text: string) => `/bin/zsh -lc ${JSON.stringify(text)}`;
    const base: TurnApprovalInput = { messageId: 1, turnId: "fixture-turn", senderId: "ou_sender", originalMessage: "检查示例服务的生产日志",
      operationKind: "command", cwd, operation: "" };
    const logs = (service: string, filter: string, source = "fixture", ns = "prod", limit = 30) =>
      `python3 ${relative} --insecure logs --uid ${source} --query '{namespace="${ns}",app="${service}"} ${filter}' --since 8m --limit ${limit}`;
    const filters = ["|= \"error\"", "|~ \"500|timeout\""];
    const supplement = (operation: string) => supplementalReadScope({ ...base, operation, readOnlyWholeTask: true });
    assert.match(supplement(shell(logs("store", filters[1], "fixture", "infra")))!, /app=store, namespace=infra/);
    assert.match(supplement("kubectl logs deploy/store -n infra --tail=30")!, /infra \/ deploy\/store/);
    assert.equal(supplement(logs("store", filters[1]) + " && echo unexpected"), undefined);
    assert.equal(supplement("kubectl apply -f change.yaml"), undefined);
    assert.equal(supplementalReadScope({ ...base, operation: logs("store", filters[1]) }), undefined);
    const allows = wholeTurnScope({ ...base, operation: shell(logs("demo-api", filters[0])) }, undefined, true);
    assert.equal(allows({ ...base, operation: logs("demo-api", filters[1], "fixture", "prod", 90) }), true);
    assert.equal(allows({ ...base, operation: logs("demo-worker", filters[1]) }), false);
    assert.equal(allows({ ...base, operation: logs("demo-api", filters[1], "other-source") }), false);
    assert.equal(allows({ ...base, operation: logs("demo-api", filters[1], "fixture", "staging") }), false);
    assert.equal(allows({ ...base, operation: logs("demo-api", filters[1], "fixture", "prod", 200) }), false);
    assert.equal(allows({ ...base, operation: logs("demo-api", filters[0] + ' or {app="another"}') }), false);
    assert.equal(allows({ ...base, operation: logs("demo-api", filters[0]) + " && echo out-of-scope" }), false);
    const prom = (name: string, range: string) => `python3 ${relative} prom --query 'increase(req{app="${name}"}[${range}])'`;
    const metrics = wholeTurnScope({ ...base, operation: prom("demo[10m]", "2m") }, undefined, true);
    assert.equal(metrics({ ...base, operation: prom("demo[10m]", "3m") }), true);
    assert.equal(metrics({ ...base, operation: prom("demo[11m]", "3m") }), false);

    const selector = '{namespace="prod",pod=~"demo-api-.*"}';
    const observe = (query: string, uid = "metrics") => `python3 ${relative} prom --uid ${uid} --query '${query}'`;
    const bot = { ...base, readOnlyWholeTask: true, operation: observe(`sum(increase(requests_total${selector}[2m]))`) };
    const matchesBot = wholeTurnScope(bot);
    assert(matchesBot({ ...bot, operation: observe('sum by (status) (increase(other_total{pod=~"demo-api-.*",namespace="prod",route="/fixture"}[5m])) > 0') }));
    assert(!matchesBot({ ...bot, operation: observe(`sum(increase(other_total${selector}[3m]))`, "other-source") }));
    assert(!matchesBot({ ...bot, operation: observe('sum(requests_total{namespace="prod",pod=~"other-api-.*"})') }));
    assert(!matchesBot({ ...bot, operation: observe('sum(requests_total{namespace="staging",pod=~"demo-api-.*"})') }));
    assert(!matchesBot({ ...bot, operation: observe(`sum(requests_total${selector}) + other_total`) }));
    assert(!matchesBot({ ...bot, operation: observe(`sum(requests_total${selector}) + sum(other_total${selector})`) }));
    assert(!matchesBot({ ...bot, operation: observe('sum(requests_total{namespace="prod",pod=~".*"})') }));

    // Default-datasource logs (without --uid) are also recognized as bounded read-only.
    const defaultUidLogs = `python3 ${relative} --insecure logs --query '{namespace="prod",app="demo-api"} |= "503"' --since 15m --limit 40 --max-line-chars 650`;
    assert.equal(hasWholeTurnReadScope({ ...base, operation: shell(defaultUidLogs) }), true);
    assert.equal(boundedReadNamespace({ ...base, operation: shell(defaultUidLogs) }), "prod");
    assert.equal(boundedReadNamespace({ ...base, operation: observe(`sum(increase(requests_total${selector}[2m]))`) }), "prod");
    assert.equal(boundedReadNamespace({ ...base, operation: "kubectl logs deploy/store -n infra --tail=30" }), "infra");
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("all five ACP envelopes reuse a verified target but preserve setup, cwd and permission boundaries", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "lark-intent-"));
  const dir = ".agents/skills/grafana-observability/scripts";
  const loader = dir + "/lib/load-super-env.sh";
  fs.mkdirSync(path.dirname(path.join(cwd, loader)), {recursive:true});
  fs.writeFileSync(path.join(cwd,loader),"");
  fs.writeFileSync(path.join(cwd,dir,"grafana_observe.py"),"");
  try {
    const setup = "CONFIG_DIR=/fixture; export CONFIG_DIR; source " + loader + " fixture; ";
    const query = (filter:string, app="fixture") => "python3 " + dir + "/grafana_observe.py logs --uid demo --query '" +
      '{namespace="test",app="' + app + '"} |= "' + filter + '"' + "' --since 10m --limit 10";
    for (const [engine,tool] of [["codex","command"],["agy","run_command"],["claude","Bash"],["dsh","bash"],["opencode","bash"]]) {
      const operation = (command:string, extra = {}):TurnApprovalInput => ({
        messageId:1, senderId:"ou_fixture", turnId:"active", originalMessage:"检查服务报错", cwd,
        operationKind:"command", nativeEngineId:engine, readOnlyWholeTask:true,
        operation:(engine==="codex" ? "Run command (Codex): " : "acp."+engine+"."+tool+": ") +
          JSON.stringify({...(engine==="agy" ? {CommandLine:command} : {command}),...extra})
      });
      const first = operation(setup+query("408"));
      assert.equal(hasWholeTurnReadScope(first), false, "setup requires full review");
      const allows = wholeTurnScope(first);
      assert.ok(allows(operation(setup+query("Timeout"))),engine);
      assert.ok(!allows(operation(setup+query("Timeout","other"))),engine);
      assert.ok(!allows(operation(setup+"other-command; "+query("408"))),engine);
      assert.ok(!allows(operation(setup.replace(loader,"unmanaged.sh")+query("408"))),engine);
      assert.ok(!allows(operation(setup+query("408"),{[engine==="agy"?"Cwd":engine==="codex"?"cwd":"workdir"]:"/elsewhere"})),engine);
      assert.ok(!allows(operation(setup+query("408"),{BypassSandbox:true})),engine);
      assert.ok(!allows(operation(setup+query("408")+"; git push")),engine);
    }
  } finally { fs.rmSync(cwd,{recursive:true,force:true}); }
});
