import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  readLiveFetchItems,
  removeLiveFetchState,
  writeLiveFetchState,
  type LiveFetchRecord,
} from "./fetchState";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "torlink-fetchstate-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("fetchState live HTTP progress bridge", () => {
  it("writes, reads, and removes active fetch records as segmented QueueItems", async () => {
    const dir = await makeTempDir();
    const now = Date.now();
    const rec: LiveFetchRecord = {
      id: "abc123",
      name: "archive.tar.gz",
      url: "https://example.com/archive.tar.gz",
      dir: "C:/Downloads/torlink",
      pid: process.pid,
      totalBytes: 100_000_000,
      downloadedBytes: 42_000_000,
      progress: 42,
      speed: 12_500_000,
      parts: 10,
      activeParts: 10,
      steals: 2,
      eta: 5,
      segments: [1, 0.4, 0.5, 0.2, 0.9, 0.1, 0.6, 0.3, 0.8, 0.4],
      activeSegments: [false, true, true, true, true, true, true, true, true, true],
      addedAt: now - 3000,
      updatedAt: now,
    };

    await writeLiveFetchState(rec, dir);
    const items = await readLiveFetchItems(dir, now + 500);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "http:abc123",
      name: "archive.tar.gz",
      status: "downloading",
      progress: 42,
      parts: 10,
      activeParts: 10,
      steals: 2,
      isHttp: true,
      segments: rec.segments,
      activeSegments: rec.activeSegments,
    });

    await removeLiveFetchState("abc123", dir);
    expect(await readLiveFetchItems(dir, now + 500)).toEqual([]);
  });

  it("prunes stale or dead-PID fetch state files automatically", async () => {
    const dir = await makeTempDir();
    const now = Date.now();
    await writeLiveFetchState(
      {
        id: "stale",
        name: "old.bin",
        url: "https://example.com/old.bin",
        dir: "C:/Downloads",
        pid: process.pid,
        totalBytes: 1000,
        downloadedBytes: 100,
        progress: 10,
        speed: 0,
        parts: 10,
        activeParts: 0,
        steals: 0,
        segments: [0.1],
        activeSegments: [false],
        addedAt: now - 60_000,
        updatedAt: now - 30_000,
      },
      dir,
    );

    expect(await readLiveFetchItems(dir, now)).toEqual([]);
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
