import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { listenRetainedExecutionHost } from "./retainedExecutionHost.js";
import type { ExecutionEngine } from "./executionEngines.js";

const dummyEngine: ExecutionEngine = {
  descriptor: { id: "dsh", label: "DSH", models: [] },
  supportsPolicy: () => true,
  async open() {
    return {
      id: "sess-1",
      async run() { return { status: "completed", text: "ok" }; },
      async close() {}
    };
  }
};

test("listenRetainedExecutionHost removes a stale unowned socket but refuses to hijack a live one", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lark-stale-sock-"));
  fs.chmodSync(dir, 0o700);
  const socketPath = path.join(dir, "acp.sock");
  const token = "t".repeat(40);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Create a real unix socket file in a child process and SIGKILL it so the socket is left stale.
  const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(socketPath)}, () => console.log("READY"))`], {
    stdio: ["ignore", "pipe", "ignore"]
  });
  await new Promise<void>(resolve => child.stdout!.once("data", () => resolve()));
  child.kill("SIGKILL");
  await new Promise<void>(resolve => child.once("exit", () => resolve()));
  assert.equal(fs.lstatSync(socketPath).isSocket(), true);

  // Starting a host on the stale socket should safely clean it up and bind.
  const host = await listenRetainedExecutionHost({ socketPath, token, workspace: dir, engines: [dummyEngine] });
  t.after(() => host.close().catch(() => {}));

  // Starting a second host while the first is live must NOT unlink the live socket.
  await assert.rejects(
    () => listenRetainedExecutionHost({ socketPath, token, workspace: dir, engines: [dummyEngine] }),
    (err: NodeJS.ErrnoException) => err.code === "EADDRINUSE"
  );

  // Clean close unlinks the socket.
  await host.close();
  assert.equal(fs.existsSync(socketPath), false);
});
