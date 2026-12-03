import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { RetainedExecutionClient, RetainedHostError } from "./retainedExecutionClient.js";

test("only a disconnected status probe is retried, once, on a fresh connection", async t => {
  const dir = mkdtempSync("/tmp/lark-status-"), socketPath = path.join(dir, "host.sock");
  const methods: string[] = [];
  let drops = 1, denied = false;
  const connections = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    methods.push(JSON.parse(Buffer.concat(chunks).toString()).method);
    connections.add(req.socket);
    if (drops-- > 0) { req.socket.destroy(); return; }
    res.writeHead(denied ? 403 : 200).end(JSON.stringify({ generation: "fixture" }));
  });
  server.listen(socketPath);
  await once(server, "listening");
  const client = new RetainedExecutionClient({ socketPath, token: "x".repeat(32), engineIds: ["fixture"] });
  try {
    assert.deepEqual(await client.call({ method: "status" }), { generation: "fixture" });
    assert.deepEqual(methods.splice(0), ["status", "status"]);
    assert.equal(connections.size, 2);
    drops = 2;
    await assert.rejects(client.call({ method: "status" }), { code: "ECONNRESET" });
    assert.deepEqual(methods.splice(0), ["status", "status"]);
    for (const method of ["start", "answerApproval"]) {
      drops = 1;
      await assert.rejects(client.call({ method }), { code: "ECONNRESET" });
      assert.deepEqual(methods.splice(0), [method]);
    }
    denied = true;
    await assert.rejects(client.call({ method: "status" }), RetainedHostError);
    assert.deepEqual(methods.splice(0), ["status"]);
    denied = false;
    // Inject the exact write error seen in production before bytes leave the client.
    const original = http.request;
    const request = t.mock.method(http, "request", (...args: Parameters<typeof http.request>) => {
      const req = original(...args);
      req.destroy(Object.assign(new Error("fixture"), { code: "EPIPE" }));
      return req;
    });
    request.mock.mockImplementationOnce(original, 1);
    assert.deepEqual(await client.call({ method: "status" }), { generation: "fixture" });
    assert.equal(request.mock.callCount(), 2);
    assert.deepEqual(methods, ["status"]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
