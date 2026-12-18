import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { handOffToServeDaemon } from "./serveHandoff";

const HASH = "abcdef0123456789abcdef0123456789abcdef01";
const MAGNET = `magnet:?xt=urn:btih:${HASH}&dn=Example`;

describe("handOffToServeDaemon", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (s) =>
          new Promise<void>((resolve) => {
            s.closeIdleConnections?.();
            s.close(() => resolve());
          }),
      ),
    );
  });

  async function startMockServer(
    handler: (method: string, url: string, body: string) => { status: number; body: unknown },
  ): Promise<{ baseUrl: string; close: () => void }> {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const out = handler(req.method ?? "GET", req.url ?? "/", Buffer.concat(chunks).toString("utf8"));
        res.writeHead(out.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out.body));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      close: () => {
        server.closeIdleConnections?.();
        server.close();
      },
    };
  }

  it("returns none when no serve daemon is listening", async () => {
    const res = await handOffToServeDaemon(undefined, { baseUrl: "http://127.0.0.1:1" });
    expect(res).toEqual({ kind: "none" });
  });

  it("forwards a magnet via POST /add when serve daemon is running", async () => {
    const seen: string[] = [];
    const srv = await startMockServer((method, url, body) => {
      seen.push(`${method} ${url} ${body}`);
      if (url === "/health") return { status: 200, body: { ok: true } };
      if (method === "POST" && url === "/add") return { status: 200, body: { ok: true, outcome: "added" } };
      return { status: 404, body: { error: "not found" } };
    });

    const res = await handOffToServeDaemon({ initialMagnet: MAGNET }, { baseUrl: srv.baseUrl });
    expect(res).toEqual({ kind: "added", message: "Sent to the running torlink daemon." });
    expect(seen).toContain(`POST /add {"magnet":"${MAGNET}"}`);
  });

  it("calls POST /shutdown and waits until closed when launching the TUI", async () => {
    let stopping = false;
    const srv = await startMockServer((method, url) => {
      if (method === "GET" && url === "/health") return { status: 200, body: { ok: true } };
      if (method === "POST" && url === "/shutdown") {
        stopping = true;
        setTimeout(() => srv.close(), 30);
        return { status: 200, body: { ok: true } };
      }
      return { status: 404, body: { error: "not found" } };
    });

    const res = await handOffToServeDaemon(undefined, { baseUrl: srv.baseUrl, shutdownTimeoutMs: 1000 });
    expect(stopping).toBe(true);
    expect(res).toEqual({ kind: "stopped" });
  });

  it("reports unauthorized if serve daemon rejects with 401", async () => {
    const srv = await startMockServer((method, url) => {
      if (method === "GET" && url === "/health") return { status: 200, body: { ok: true } };
      return { status: 401, body: { error: "unauthorized" } };
    });

    const res = await handOffToServeDaemon(undefined, { baseUrl: srv.baseUrl });
    expect(res).toEqual({ kind: "unauthorized" });
  });
});
