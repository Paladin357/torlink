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
});
