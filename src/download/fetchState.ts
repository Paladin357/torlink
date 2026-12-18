import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fetchesDir } from "../config/paths";
import type { QueueItem } from "./types";

export const DEFAULT_FETCHES_DIR = fetchesDir;
const STALE_MS = 15_000;

export interface LiveFetchRecord {
  id: string;
  name: string;
  url: string;
  dir: string;
  pid: number;
  totalBytes: number;
  downloadedBytes: number;
  progress: number;
  speed: number;
  parts: number;
  activeParts: number;
  steals: number;
  eta?: number;
  segments: number[];
  activeSegments: boolean[];
  addedAt: number;
  updatedAt: number;
}

export function fetchIdFor(targetPath: string): string {
  return createHash("sha1").update(path.resolve(targetPath)).digest("hex").slice(0, 20);
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

export async function writeLiveFetchState(
  record: LiveFetchRecord,
  dir: string = DEFAULT_FETCHES_DIR,
): Promise<void> {
  if (process.env.VITEST && dir === DEFAULT_FETCHES_DIR) return;
  await fs.mkdir(dir, { recursive: true }).catch(() => {});
  const file = path.join(dir, `${record.id}.json`);
  const tmp = path.join(dir, `${record.id}.${process.pid}.tmp`);
  try {
    await fs.writeFile(tmp, JSON.stringify(record));
    await fs.rename(tmp, file);
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

export async function removeLiveFetchState(
  id: string,
  dir: string = DEFAULT_FETCHES_DIR,
): Promise<void> {
  if (process.env.VITEST && dir === DEFAULT_FETCHES_DIR) return;
  await fs.rm(path.join(dir, `${id}.json`), { force: true }).catch(() => {});
}

export async function readLiveFetchItems(
  dir: string = DEFAULT_FETCHES_DIR,
  now: number = Date.now(),
): Promise<QueueItem[]> {
  if (process.env.VITEST && dir === DEFAULT_FETCHES_DIR) return [];
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  const items: QueueItem[] = [];

  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const full = path.join(dir, entry);
    try {
      const raw = await fs.readFile(full, "utf8");
      const rec = JSON.parse(raw) as Partial<LiveFetchRecord>;
      if (
        typeof rec.id !== "string" ||
        typeof rec.name !== "string" ||
        typeof rec.pid !== "number" ||
        typeof rec.updatedAt !== "number"
      ) {
        continue;
      }
      if (now - rec.updatedAt > STALE_MS || !isPidAlive(rec.pid)) {
        await fs.rm(full, { force: true }).catch(() => {});
        continue;
      }
      items.push({
        id: `http:${rec.id}`,
        name: rec.name,
        magnet: rec.url ?? "",
        dir: rec.dir ?? "",
        status: "downloading",
        progress: typeof rec.progress === "number" ? rec.progress : 0,
        totalBytes: typeof rec.totalBytes === "number" ? rec.totalBytes : 0,
        downloadedBytes: typeof rec.downloadedBytes === "number" ? rec.downloadedBytes : 0,
        speed: typeof rec.speed === "number" ? rec.speed : 0,
        peers: typeof rec.activeParts === "number" ? rec.activeParts : 0,
        eta: typeof rec.eta === "number" ? rec.eta : undefined,
        addedAt: typeof rec.addedAt === "number" ? rec.addedAt : rec.updatedAt,
        segments: Array.isArray(rec.segments) ? rec.segments : undefined,
        activeSegments: Array.isArray(rec.activeSegments) ? rec.activeSegments : undefined,
        parts: typeof rec.parts === "number" ? rec.parts : undefined,
        activeParts: typeof rec.activeParts === "number" ? rec.activeParts : undefined,
        steals: typeof rec.steals === "number" ? rec.steals : undefined,
        isHttp: true,
      });
    } catch {
      // Skip mid-write or corrupted status files gracefully.
    }
  }

  return items.sort((a, b) => b.addedAt - a.addedAt);
}
