import { createHash } from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { fetchMultipart, resolveHttpParts, sanitizeFileName } from "./multipart";

function sha256(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "torlink-multipart-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("multipart HTTP downloader (10-part concurrent segments)", () => {
  it("defaults to 10 parts and clamps invalid/high values", () => {
    expect(resolveHttpParts(undefined)).toBe(10);
    expect(resolveHttpParts(10)).toBe(10);
    expect(resolveHttpParts(0)).toBe(10);
    expect(resolveHttpParts(99)).toBe(32);
  });

  it("sanitizes filenames from Content-Disposition or URL safely", () => {
    expect(sanitizeFileName("https://cdn.example.com/a/b/archive.zip?token=1")).toBe("archive.zip");
    expect(
      sanitizeFileName("https://cdn.example.com/dl?id=42", 'attachment; filename="../../evil:name.bin"'),
    ).toBe("evil_name.bin");
  });

  it("downloads in 10 concurrent parts, cleans metadata, and matches SHA-256 byte-for-byte", async () => {
    const payload = Buffer.alloc(1024 * 1024, 0);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + (i >> 8)) & 0xff;
    const expectedHash = sha256(payload);

    let inFlight = 0;
    let peakInFlight = 0;
    let rangeGets = 0;

    const server = http.createServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "Content-Length": String(payload.length),
          "Accept-Ranges": "bytes",
          ETag: '"test-etag-1"',
        });
        res.end();
        return;
      }
      const range = req.headers.range;
      const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
      if (!m) {
        res.writeHead(200, { "Content-Length": String(payload.length) });
        res.end(payload);
        return;
      }
      rangeGets++;
      const start = Number(m[1]);
      const end = Number(m[2]);
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      setTimeout(() => {
        inFlight--;
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${payload.length}`,
          "Content-Length": String(end - start + 1),
          "Accept-Ranges": "bytes",
          ETag: '"test-etag-1"',
        });
        res.end(payload.subarray(start, end + 1));
      }, 15);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const destDir = await makeTempDir();

    try {
      const result = await fetchMultipart({
        url: `http://127.0.0.1:${addr.port}/bundle.bin`,
        destDir,
        parts: 10,
        chunkBytes: 64 * 1024,
      });

      expect(result.partsUsed).toBe(10);
      expect(result.bytes).toBe(payload.length);
      expect(result.resumed).toBe(false);
      expect(rangeGets).toBe(payload.length / (64 * 1024));
      expect(peakInFlight).toBeGreaterThanOrEqual(4);

      const diskBytes = await fs.readFile(result.filePath);
      expect(sha256(diskBytes)).toBe(expectedHash);

      const leftover = await fs.readdir(destDir);
      expect(leftover).toEqual(["bundle.bin"]);
    } finally {
      server.close();
    }
  });

  it("falls back to single-stream download when server does not support HTTP Range", async () => {
    const payload = Buffer.from("hello single stream without range support");
    const server = http.createServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(405);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Length": String(payload.length) });
      res.end(payload);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const destDir = await makeTempDir();

    try {
      const result = await fetchMultipart({
        url: `http://127.0.0.1:${addr.port}/plain.txt`,
        destDir,
        parts: 10,
      });
      expect(result.partsUsed).toBe(1);
      expect(await fs.readFile(result.filePath, "utf8")).toBe(payload.toString("utf8"));
    } finally {
      server.close();
    }
  });

  it("resumes from partial .torlink.part checkpoint without re-fetching completed chunks", async () => {
    const payload = Buffer.alloc(512 * 1024, 7);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
    const chunkSize = 64 * 1024;
    const fetchedStarts: number[] = [];

    const server = http.createServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Length": String(payload.length), "Accept-Ranges": "bytes", ETag: '"r1"' });
        res.end();
        return;
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      const start = Number(m![1]);
      const end = Number(m![2]);
      fetchedStarts.push(start);
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": String(end - start + 1),
        ETag: '"r1"',
      });
      res.end(payload.subarray(start, end + 1));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const destDir = await makeTempDir();
    const partPath = path.join(destDir, "resume.bin.torlink.part");
    const metaPath = path.join(destDir, "resume.bin.torlink.part.json");

    // Pre-populate the first 4 chunks on disk as if an earlier run stopped mid-way.
    const partial = Buffer.alloc(payload.length, 0);
    payload.subarray(0, 4 * chunkSize).copy(partial, 0);
    await fs.writeFile(partPath, partial);
    await fs.writeFile(
      metaPath,
      JSON.stringify({
        url: `http://127.0.0.1:${addr.port}/resume.bin`,
        total: payload.length,
        etag: '"r1"',
        chunkSize,
        done: [0, 1, 2, 3],
      }),
    );

    try {
      const result = await fetchMultipart({
        url: `http://127.0.0.1:${addr.port}/resume.bin`,
        destDir,
        parts: 10,
        chunkBytes: chunkSize,
      });
      expect(result.resumed).toBe(true);
      expect(fetchedStarts.sort((a, b) => a - b)).toEqual([
        4 * chunkSize,
        5 * chunkSize,
        6 * chunkSize,
        7 * chunkSize,
      ]);
      expect(sha256(await fs.readFile(result.filePath))).toBe(sha256(payload));
    } finally {
      server.close();
    }
  });

  it("dynamically steals remaining tail bytes when one connection lags behind", async () => {
    const payload = Buffer.alloc(3 * 1024 * 1024, 0);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 5) & 0xff;
    const expectedHash = sha256(payload);

    const reqCount = { n: 0 };
    const server = http.createServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "Content-Length": String(payload.length),
          "Accept-Ranges": "bytes",
          ETag: '"steal-1"',
          "Last-Modified": "Fri, 18 Dec 2026 12:00:00 GMT",
        });
        res.end();
        return;
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      if (!m) {
        res.writeHead(200, { "Content-Length": String(payload.length) });
        res.end(payload);
        return;
      }
      const start = Number(m[1]);
      const end = Number(m[2]);
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": String(end - start + 1),
        "Accept-Ranges": "bytes",
        ETag: '"steal-1"',
        "Last-Modified": "Fri, 18 Dec 2026 12:00:00 GMT",
      });

      const isSlowLead = reqCount.n++ === 0;
      if (!isSlowLead) {
        res.end(payload.subarray(start, end + 1));
        return;
      }

      // First segment streams slowly in tiny slices so fast finished workers halve/steal its tail.
      let pos = start;
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded || pos > end) {
          clearInterval(timer);
          if (!res.writableEnded) res.end();
          return;
        }
        const sliceEnd = Math.min(end, pos + 16 * 1024 - 1);
        res.write(payload.subarray(pos, sliceEnd + 1));
        pos = sliceEnd + 1;
      }, 20);
      req.on("close", () => clearInterval(timer));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const destDir = await makeTempDir();

    try {
      const result = await fetchMultipart({
        url: `http://127.0.0.1:${addr.port}/straggler.bin`,
        destDir,
        parts: 4,
        minStealBytes: 64 * 1024,
      });

      expect(result.steals).toBeGreaterThanOrEqual(1);
      expect(result.bytes).toBe(payload.length);
      expect(sha256(await fs.readFile(result.filePath))).toBe(expectedHash);
    } finally {
      server.close();
    }
  });

  it("resumes interval checkpoints with a higher --parts count and invalidates mismatched Last-Modified", async () => {
    const payload = Buffer.alloc(3 * 1024 * 1024, 0);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 23 + 1) & 0xff;
    const expectedHash = sha256(payload);

    let lastModified = "Fri, 18 Dec 2026 10:00:00 GMT";
    let fetchedTotalBytes = 0;

    const server = http.createServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "Content-Length": String(payload.length),
          "Accept-Ranges": "bytes",
          ETag: '"v2-etag"',
          "Last-Modified": lastModified,
        });
        res.end();
        return;
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      const start = Number(m![1]);
      const end = Number(m![2]);
      fetchedTotalBytes += end - start + 1;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": String(end - start + 1),
        "Last-Modified": lastModified,
      });
      res.end(payload.subarray(start, end + 1));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const destDir = await makeTempDir();
    const partPath = path.join(destDir, "replan.bin.torlink.part");
    const metaPath = path.join(destDir, "replan.bin.torlink.part.json");

    // Simulate a prior 2-part run that already committed the middle third of the file.
    const partial = Buffer.alloc(payload.length, 0);
    payload.subarray(1024 * 1024, 2 * 1024 * 1024).copy(partial, 1024 * 1024);
    await fs.writeFile(partPath, partial);
    await fs.writeFile(
      metaPath,
      JSON.stringify({
        version: 2,
        url: `http://127.0.0.1:${addr.port}/replan.bin`,
        total: payload.length,
        etag: '"v2-etag"',
        lastModified,
        remaining: [
          { start: 0, end: 1024 * 1024 - 1 },
          { start: 2 * 1024 * 1024, end: 3 * 1024 * 1024 - 1 },
        ],
      }),
    );

    try {
      const resumed = await fetchMultipart({
        url: `http://127.0.0.1:${addr.port}/replan.bin`,
        destDir,
        parts: 10,
      });
      expect(resumed.resumed).toBe(true);
      expect(fetchedTotalBytes).toBe(2 * 1024 * 1024);
      expect(sha256(await fs.readFile(resumed.filePath))).toBe(expectedHash);

      // Next, seed stale checkpoint with an older Last-Modified and confirm full re-fetch.
      fetchedTotalBytes = 0;
      await fs.rm(resumed.filePath, { force: true });
      await fs.writeFile(partPath, Buffer.alloc(payload.length, 99));
      await fs.writeFile(
        metaPath,
        JSON.stringify({
          version: 2,
          url: `http://127.0.0.1:${addr.port}/replan.bin`,
          total: payload.length,
          etag: '"v2-etag"',
          lastModified: "Thu, 17 Dec 2026 09:00:00 GMT",
          remaining: [{ start: payload.length - 1024, end: payload.length - 1 }],
        }),
      );
      lastModified = "Fri, 18 Dec 2026 12:30:00 GMT";
      const fresh = await fetchMultipart({
        url: `http://127.0.0.1:${addr.port}/replan.bin`,
        destDir,
        parts: 10,
      });
      expect(fresh.resumed).toBe(false);
      expect(fetchedTotalBytes).toBe(payload.length);
      expect(sha256(await fs.readFile(fresh.filePath))).toBe(expectedHash);
    } finally {
      server.close();
    }
  });

  it("adapts concurrency downward on HTTP 429 rate limits and still completes cleanly", async () => {
    const payload = Buffer.alloc(2 * 1024 * 1024, 0);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 13 + 9) & 0xff;
    const expectedHash = sha256(payload);

    let inFlight = 0;
    let saw429 = false;
    const server = http.createServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Length": String(payload.length), "Accept-Ranges": "bytes" });
        res.end();
        return;
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      const start = Number(m![1]);
      const end = Number(m![2]);
      if (inFlight >= 2) {
        saw429 = true;
        res.writeHead(429, { "Retry-After": "0" });
        res.end();
        return;
      }
      inFlight++;
      setTimeout(() => {
        inFlight--;
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${payload.length}`,
          "Content-Length": String(end - start + 1),
        });
        res.end(payload.subarray(start, end + 1));
      }, 15);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const destDir = await makeTempDir();

    try {
      const result = await fetchMultipart({
        url: `http://127.0.0.1:${addr.port}/limited.bin`,
        destDir,
        parts: 8,
      });
      expect(saw429).toBe(true);
      expect(sha256(await fs.readFile(result.filePath))).toBe(expectedHash);
    } finally {
      server.close();
    }
  });
});
