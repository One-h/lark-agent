import http from "node:http";
import path from "node:path";
import { lstatSync } from "node:fs";
import type { RetainedExecutionTurns } from "./retainedExecutionTurns.js";
import { retainedForegroundMcpContextToken } from "./retainedForegroundMcp.js";

export { retainedForegroundMcpBearer, retainedForegroundMcpPrompt } from "./retainedForegroundMcp.js";

export type RetainedHostConfig = { socketPath: string; token: string; engineIds: readonly string[] };
export type RetainedTurnSnapshot = NonNullable<ReturnType<RetainedExecutionTurns["attach"]>> & { foregroundLarkToolsActive?: boolean };
export type ApprovalNotice = {
  generation: string; id: string; engineId: string;
  approval?: RetainedTurnSnapshot["approvals"][number];
};
export type RetainedHostStatus = { generation: string; workspace: string; plainForegroundGuidance?: boolean; engines?: readonly { id: string; foregroundLarkTools?: boolean;
  foregroundMediaTools?: boolean; imageInput?: boolean }[] };

export class RetainedHostError extends Error {
  constructor(readonly status: number) { super(`Retained engine host returned HTTP ${status}`); }
}

export class RetainedExecutionClient {
  constructor(private readonly config: RetainedHostConfig) {
    if (!path.isAbsolute(config.socketPath) || config.token.length < 32) throw new Error("Invalid retained engine host configuration");
  }

  supports(engineId: string): boolean { return this.config.engineIds.includes(engineId); }

  foregroundMcpContextToken(generation: string, turnId: string): string {
    return retainedForegroundMcpContextToken(this.config.token, generation, turnId);
  }

  async call<T>(input: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    if (input.method !== "status") return this.request<T>(input, signal);
    try {
      return await this.request<T>(input, signal);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (signal?.aborted || (code !== "EPIPE" && code !== "ECONNRESET")) throw error;
      // Status is read-only. A lost response to start (or an approval) is never replayed.
      return this.request<T>({ method: "status" }, signal);
    }
  }

  private verifySocket() {
    const dir = lstatSync(path.dirname(this.config.socketPath));
    const socket = lstatSync(this.config.socketPath);
    const uid = process.getuid?.();
    if (uid === undefined || !dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0
      || !socket.isSocket() || socket.uid !== uid) throw new Error("Engine host socket is not private");
  }

  watchApprovals(lane: "foreground" | "task", signal: AbortSignal, notify: (notice: ApprovalNotice) => void): void {
    let backoff = 500;
    const connect = () => {
      if (signal.aborted) return;
      const retry = () => {
        if (signal.aborted) return;
        setTimeout(connect, backoff).unref();
        backoff = Math.min(15_000, backoff * 2);
      };
      try {
        this.verifySocket();
        const request = http.request({
          socketPath: this.config.socketPath, method: "POST", path: "/turns", signal, agent: false,
          headers: { authorization: `Bearer ${this.config.token}`, "content-type": "application/json" }
        }, response => {
          if (response.statusCode !== 200 || response.headers["content-type"] !== "application/x-ndjson") {
            response.resume();
            return;
          }
          backoff = 500;
          let buffer = "";
          response.setEncoding("utf8");
          response.on("error", () => {});
          response.on("data", (chunk: string) => {
            if (signal.aborted) return;
            buffer += chunk;
            try {
              let end: number;
              while ((end = buffer.indexOf("\n")) >= 0) {
                const notice: ApprovalNotice = JSON.parse(buffer.slice(0, end));
                buffer = buffer.slice(end + 1);
                if (!signal.aborted && this.supports(notice.engineId)) notify(notice);
              }
              if (buffer.length > 256_000) response.destroy();
            } catch { response.destroy(); }
          });
        });
        request.once("error", () => {});
        request.once("close", retry);
        request.end(JSON.stringify({ method: "watchApprovals", lane }));
      } catch { retry(); }
    };
    connect();
  }

  private request<T>(input: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.verifySocket();
      const payload = JSON.stringify(input);
      const request = http.request({ socketPath: this.config.socketPath, method: "POST", path: "/turns", signal,
        ...(input.method === "status" || input.method === "start" ? { agent: false as const } : {}),
        headers: { authorization: `Bearer ${this.config.token}`, "content-type": "application/json",
          ...(Array.isArray(input.images) ? { "x-lark-input-images": "1" } : {}), "content-length": Buffer.byteLength(payload) } }, response => {
        const acpApproval = input.method === "attach" && response.headers["x-lark-acp-approval"] === "1";
        const chunks: Buffer[] = [];
        let length = 0;
        response.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (!acpApproval && length > 2_000_000) response.destroy(new Error("Engine host response is too large"));
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          if (status < 200 || status >= 300) return reject(new RetainedHostError(status));
          try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T); }
          catch (error) { reject(error); }
        });
      });
      request.setTimeout(4_000, () => request.destroy(Object.assign(new Error("Engine host request timed out"), { code: "ETIMEDOUT" })));
      request.on("error", reject);
      request.end(payload);
    });
  }
}
