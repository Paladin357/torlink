import { execFile } from "node:child_process";
import { createWriteStream, promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { USER_AGENT } from "../util/net";
import {
  DEFAULT_FETCHES_DIR,
  fetchIdFor,
  removeLiveFetchState,
  writeLiveFetchState,
} from "./fetchState";
import {
  DEFAULT_MIN_SPLIT_BYTES,
  DEFAULT_MIN_STEAL_BYTES,
  DEFAULT_STALL_MS,
  mergeIntervals,
  splitIntervalsForParts,
  stealTailSegment,
  type ActiveSegmentState,
  type ByteInterval,
} from "./planner";

const execFileAsync = promisify(execFile);

export const DEFAULT_HTTP_PARTS = 10;
export const MAX_HTTP_PARTS = 32;
const MIN_SPLIT_SIZE_BYTES = DEFAULT_MIN_SPLIT_BYTES;
const MAX_SEGMENT_RETRIES = 6;
const META_FLUSH_INTERVAL_MS = 1000;
const PROGRESS_INTERVAL_MS = 120;

export interface MultipartProgress {
  downloaded: number;
  total: number | null;
  speedBps: number;
  activeParts: number;
  parts: number;
  resumedBytes: number;
  steals: number;
  etaSec: number | null;
  segments: number[];
  activeSegments: boolean[];
}

export interface MultipartOptions {
  url: string;
  destDir: string;
  fileName?: string;
  parts?: number;
  chunkBytes?: number;
  minStealBytes?: number;
  stallTimeoutMs?: number;
  liveStateDir?: string;
  signal?: AbortSignal;
  onProgress?: (p: MultipartProgress) => void;
}

export interface MultipartResult {
  filePath: string;
  bytes: number;
  partsUsed: number;
  resumed: boolean;
  steals: number;
  elapsedMs: number;
}

interface ProbeInfo {
  finalUrl: string;
  total: number | null;
  acceptRanges: boolean;
  etag: string | null;
  lastModified: string | null;
  fileName: string;
}

interface LegacyResumeMeta {
  total?: number;
  etag?: string | null;
  chunkSize?: number;
  done?: number[];
}

interface IntervalResumeMeta {
  version: 2;
  url: string;
  total: number;
  etag: string | null;
  lastModified: string | null;
  remaining: ByteInterval[];
}

interface RuntimeSegment extends ActiveSegmentState {
  committedEnd: number;
  controller: AbortController;
}

class RateLimitError extends Error {
  readonly retryAfterMs: number;
  constructor(status: number, retryAfterMs: number) {
    super(`HTTP ${status}`);
    this.retryAfterMs = retryAfterMs;
  }
}

class FatalHttpError extends Error {
  constructor(status: number) {
    super(`HTTP ${status}`);
  }
}

export function resolveHttpParts(explicit?: number): number {
  const candidate =
    explicit !== undefined
      ? explicit
      : process.env.TORLINK_PARTS !== undefined
        ? Number(process.env.TORLINK_PARTS)
        : DEFAULT_HTTP_PARTS;
  if (!Number.isFinite(candidate) || candidate < 1) return DEFAULT_HTTP_PARTS;
  return Math.min(MAX_HTTP_PARTS, Math.max(1, Math.floor(candidate)));
}

export function sanitizeFileName(rawUrl: string, contentDisposition?: string | null): string {
  if (contentDisposition) {
    const utfMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(contentDisposition);
    const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(contentDisposition);
    const picked = utfMatch?.[1] ?? plainMatch?.[1];
    if (picked) {
      let decoded = picked.trim();
      try {
        decoded = decodeURIComponent(decoded);
      } catch {}
      const clean = cleanBaseName(decoded);
      if (clean) return clean;
    }
  }
  try {
    const u = new URL(rawUrl);
    const base = path.posix.basename(u.pathname);
    let decoded = base;
    try {
      decoded = decodeURIComponent(base);
    } catch {}
    const clean = cleanBaseName(decoded);
    if (clean && clean !== "/") return clean;
  } catch {}
  return `download-${Date.now()}`;
}

function cleanBaseName(name: string): string {
  const base = path.basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  if (!base || base === "." || base === "..") return "";
  return base;
}

function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const m = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(header.trim());
  if (!m) return null;
  const total = Number(m[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

function parseContentLength(header: string | null): number | null {
  if (!header) return null;
  const n = Number(header.trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 800;
  const secs = Number(header.trim());
  if (Number.isFinite(secs) && secs >= 0) return Math.min(10_000, Math.round(secs * 1000));
  const at = Date.parse(header);
  if (Number.isFinite(at)) return Math.min(10_000, Math.max(0, at - Date.now()));
  return 800;
}

export async function probeHttpTarget(url: string, signal?: AbortSignal): Promise<ProbeInfo> {
  const headers = { "User-Agent": USER_AGENT };
  try {
    const head = await fetch(url, { method: "HEAD", headers, redirect: "follow", signal });
    if (head.ok) {
      const total = parseContentLength(head.headers.get("content-length"));
      const acceptRanges = /\bbytes\b/i.test(head.headers.get("accept-ranges") ?? "");
      const etag = head.headers.get("etag");
      const lastModified = head.headers.get("last-modified");
      const fileName = sanitizeFileName(head.url || url, head.headers.get("content-disposition"));
      if (total !== null && acceptRanges) {
        return {
          finalUrl: head.url || url,
          total,
          acceptRanges: true,
          etag,
          lastModified,
          fileName,
        };
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  // Fallback: 1-byte Range GET resolves redirects, exact total from Content-Range,
  // and true 206 support even when servers reject or strip HEAD.
  const res = await fetch(url, {
    method: "GET",
    headers: { ...headers, Range: "bytes=0-0" },
    redirect: "follow",
    signal,
  });
  const finalUrl = res.url || url;
  const fileName = sanitizeFileName(finalUrl, res.headers.get("content-disposition"));
  const etag = res.headers.get("etag");
  const lastModified = res.headers.get("last-modified");
  try {
    await res.body?.cancel();
  } catch {}

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText || ""}`.trim());
  }
  if (res.status === 206) {
    const total = parseContentRangeTotal(res.headers.get("content-range"));
    return { finalUrl, total, acceptRanges: total !== null, etag, lastModified, fileName };
  }
  const total = parseContentLength(res.headers.get("content-length"));
  return { finalUrl, total, acceptRanges: false, etag, lastModified, fileName };
}

function validatorsCompatible(
  saved: { etag?: string | null; lastModified?: string | null },
  probe: ProbeInfo,
): boolean {
  if (probe.etag && saved.etag && probe.etag !== saved.etag) return false;
  if (probe.lastModified && saved.lastModified && probe.lastModified !== saved.lastModified) {
    return false;
  }
  return true;
}

function intervalsFromLegacyMeta(meta: LegacyResumeMeta, total: number): ByteInterval[] | null {
  const chunkSize = meta.chunkSize;
  if (!chunkSize || !Number.isInteger(chunkSize) || chunkSize <= 0 || !Array.isArray(meta.done)) {
    return null;
  }
  const chunkCount = Math.ceil(total / chunkSize);
  const doneSet = new Set(
    meta.done.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < chunkCount),
  );
  if (doneSet.size === 0) return null;
  const remaining: ByteInterval[] = [];
  for (let i = 0; i < chunkCount; i++) {
    if (!doneSet.has(i)) {
      const start = i * chunkSize;
      const end = Math.min(total - 1, start + chunkSize - 1);
      remaining.push({ start, end });
    }
  }
  return mergeIntervals(remaining);
}

async function setSparseIfSupported(filePath: string): Promise<void> {
  if (process.platform !== "win32") return;
  try {
    await execFileAsync("fsutil", ["sparse", "setflag", filePath], { timeout: 2000 });
  } catch {
    // Non-NTFS or restricted environment: fall back silently to standard preallocation.
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function linkAbortSignal(parent?: AbortSignal): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  if (!parent) return { controller, cleanup: () => {} };
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, cleanup: () => {} };
  }
  const onAbort = (): void => controller.abort(parent.reason);
  parent.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    cleanup: () => parent.removeEventListener("abort", onAbort),
  };
}

async function downloadSingleStream(
  url: string,
  partPath: string,
  finalPath: string,
  parts: number,
  total: number | null,
  signal: AbortSignal | undefined,
  onProgress: ((p: MultipartProgress) => void) | undefined,
  t0: number,
): Promise<MultipartResult> {
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT }, redirect: "follow", signal });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText || ""}`.trim());
  const len = total ?? parseContentLength(res.headers.get("content-length"));
  let downloaded = 0;
  const out = createWriteStream(partPath);
  const src = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  src.on("data", (chunk: Buffer) => {
    downloaded += chunk.length;
    const elapsedSec = Math.max(0.05, (Date.now() - t0) / 1000);
    const speedBps = downloaded / elapsedSec;
    const etaSec = len && speedBps > 0 ? Math.max(0, (len - downloaded) / speedBps) : null;
    const fill = len && len > 0 ? Math.min(1, downloaded / len) : 0;
    onProgress?.({
      downloaded,
      total: len,
      speedBps,
      activeParts: 1,
      parts,
      resumedBytes: 0,
      steals: 0,
      etaSec,
      segments: [fill],
      activeSegments: [fill < 1],
    });
  });
  await pipeline(src, out, { signal });
  await fs.rename(partPath, finalPath);
  return {
    filePath: finalPath,
    bytes: downloaded,
    partsUsed: 1,
    resumed: false,
    steals: 0,
    elapsedMs: Date.now() - t0,
  };
}

export async function fetchMultipart(opts: MultipartOptions): Promise<MultipartResult> {
  const t0 = Date.now();
  const requestedParts = resolveHttpParts(opts.parts);
  await fs.mkdir(opts.destDir, { recursive: true });

  const probe = await probeHttpTarget(opts.url, opts.signal);
  const name = cleanBaseName(opts.fileName ?? "") || probe.fileName;
  const finalPath = path.join(opts.destDir, name);
  const partPath = `${finalPath}.torlink.part`;
  const metaPath = `${finalPath}.torlink.part.json`;

  if (
    !probe.acceptRanges ||
    probe.total === null ||
    probe.total < MIN_SPLIT_SIZE_BYTES ||
    requestedParts === 1
  ) {
    return downloadSingleStream(
      probe.finalUrl,
      partPath,
      finalPath,
      1,
      probe.total,
      opts.signal,
      opts.onProgress,
      t0,
    );
  }

  const total = probe.total;
  let initialRemaining: ByteInterval[] = [{ start: 0, end: total - 1 }];
  let resumed = false;

  try {
    const [metaRaw, stat] = await Promise.all([fs.readFile(metaPath, "utf8"), fs.stat(partPath)]);
    if (stat.size === total) {
      const raw = JSON.parse(metaRaw) as Partial<IntervalResumeMeta & LegacyResumeMeta>;
      if (raw.total === total && validatorsCompatible(raw, probe)) {
        if (raw.version === 2 && Array.isArray(raw.remaining)) {
          initialRemaining = mergeIntervals(raw.remaining);
          resumed = true;
        } else {
          const converted = intervalsFromLegacyMeta(raw, total);
          if (converted !== null) {
            initialRemaining = converted;
            resumed = true;
          }
        }
      }
    }
  } catch {}

  const pending: ByteInterval[] =
    opts.chunkBytes && opts.chunkBytes > 0
      ? splitExplicitChunks(initialRemaining, opts.chunkBytes)
      : splitIntervalsForParts(initialRemaining, requestedParts, MIN_SPLIT_SIZE_BYTES);

  const missingAtStart = pending.reduce((sum, iv) => sum + (iv.end - iv.start + 1), 0);
  const resumedBytes = Math.max(0, total - missingAtStart);
  const workers = Math.min(requestedParts, Math.max(1, pending.length));

  const handle = await fs.open(partPath, resumed ? "r+" : "w+");
  if (!resumed) {
    await setSparseIfSupported(partPath);
    await handle.truncate(total);
  }

  const active = new Map<number, RuntimeSegment>();
  const visualSlots = splitIntervalsForParts([{ start: 0, end: total - 1 }], workers, 1);
  const fetchId = fetchIdFor(finalPath);
  const liveDir = opts.liveStateDir ?? DEFAULT_FETCHES_DIR;
  let nextSegId = 1;
  let committedBytes = resumedBytes;
  let sessionBytes = 0;
  let steals = 0;
  let targetWorkers = workers;
  let lastThrottleAt = 0;
  let cooldownUntil = 0;
  let lastProgressEmitAt = 0;
  let lastDiskFlushAt = 0;
  let lastLiveWriteAt = 0;
  let liveChain = Promise.resolve();
  let metaChain = Promise.resolve();
  let abortedOrFailed = false;

  const sampleSlots = (): { segments: number[]; activeSegments: boolean[] } => {
    const remaining = currentRemaining();
    const activeRanges: ByteInterval[] = [];
    for (const seg of active.values()) {
      if (seg.committedEnd <= seg.end) {
        activeRanges.push({ start: seg.committedEnd, end: seg.end });
      }
    }
    const segments: number[] = new Array<number>(visualSlots.length);
    const activeSegments: boolean[] = new Array<boolean>(visualSlots.length);

    for (let i = 0; i < visualSlots.length; i++) {
      const slot = visualSlots[i]!;
      const slotLen = Math.max(1, slot.end - slot.start + 1);
      let remInSlot = 0;
      for (const iv of remaining) {
        const lo = Math.max(slot.start, iv.start);
        const hi = Math.min(slot.end, iv.end);
        if (hi >= lo) remInSlot += hi - lo + 1;
      }
      segments[i] = Math.max(0, Math.min(1, (slotLen - remInSlot) / slotLen));
      let charging = false;
      for (const iv of activeRanges) {
        if (Math.min(slot.end, iv.end) >= Math.max(slot.start, iv.start)) {
          charging = true;
          break;
        }
      }
      activeSegments[i] = charging && segments[i]! < 1;
    }
    return { segments, activeSegments };
  };

  const currentRemaining = (): ByteInterval[] => {
    const list: ByteInterval[] = [...pending];
    for (const seg of active.values()) {
      if (seg.committedEnd <= seg.end) {
        list.push({ start: seg.committedEnd, end: seg.end });
      }
    }
    return mergeIntervals(list);
  };

  const queueMetaFlush = (force = false): Promise<void> => {
    const now = Date.now();
    if (!force && now - lastDiskFlushAt < META_FLUSH_INTERVAL_MS) return metaChain;
    lastDiskFlushAt = now;
    const payload: IntervalResumeMeta = {
      version: 2,
      url: probe.finalUrl,
      total,
      etag: probe.etag,
      lastModified: probe.lastModified,
      remaining: currentRemaining(),
    };
    metaChain = metaChain
      .then(() => fs.writeFile(metaPath, JSON.stringify(payload)))
      .catch(() => {});
    return metaChain;
  };

  const emitProgress = (force = false): void => {
    const now = Date.now();
    const elapsedSec = Math.max(0.05, (now - t0) / 1000);
    const speedBps = sessionBytes / elapsedSec;
    const remainingBytes = Math.max(0, total - committedBytes);
    const etaSec = speedBps > 0 ? Math.max(0, remainingBytes / speedBps) : null;
    const shouldEmit = Boolean(opts.onProgress) && (force || now - lastProgressEmitAt >= PROGRESS_INTERVAL_MS);
    const shouldPersistLive = force || now - lastLiveWriteAt >= 250;
    if (!shouldEmit && !shouldPersistLive) return;

    const { segments, activeSegments } = sampleSlots();
    if (shouldEmit) {
      lastProgressEmitAt = now;
      opts.onProgress?.({
        downloaded: committedBytes,
        total,
        speedBps,
        activeParts: active.size,
        parts: workers,
        resumedBytes,
        steals,
        etaSec,
        segments,
        activeSegments,
      });
    }
    if (shouldPersistLive) {
      lastLiveWriteAt = now;
      const pct = committedBytes >= total ? 100 : Math.min(99, Math.floor((committedBytes / total) * 100));
      liveChain = liveChain
        .then(() =>
          writeLiveFetchState(
            {
              id: fetchId,
              name,
              url: opts.url,
              dir: opts.destDir,
              pid: process.pid,
              totalBytes: total,
              downloadedBytes: committedBytes,
              progress: pct,
              speed: speedBps,
              parts: workers,
              activeParts: active.size,
              steals,
              eta: etaSec ?? undefined,
              segments,
              activeSegments,
              addedAt: t0,
              updatedAt: now,
            },
            liveDir,
          ),
        )
        .catch(() => {});
    }
  };

  const stallMs = opts.stallTimeoutMs ?? DEFAULT_STALL_MS;
  const minStealBytes = opts.minStealBytes ?? DEFAULT_MIN_STEAL_BYTES;
  const watchdog = setInterval(() => {
    const now = Date.now();
    for (const seg of active.values()) {
      if (now - seg.lastDataAt >= stallMs && !seg.controller.signal.aborted) {
        seg.controller.abort(new Error("stalled segment"));
      }
    }
  }, Math.min(1000, Math.max(50, Math.floor(stallMs / 2))));

  const claimNextWork = (): ByteInterval | null => {
    const queued = pending.shift();
    if (queued) return queued;
    if (opts.chunkBytes && opts.chunkBytes > 0) return null;
    const stolen = stealTailSegment([...active.values()], {
      minStealBytes,
      stallMs,
    });
    if (stolen) {
      steals++;
    }
    return stolen;
  };

  const streamSegment = async (seg: RuntimeSegment): Promise<void> => {
    const res = await fetch(probe.finalUrl, {
      headers: {
        "User-Agent": USER_AGENT,
        Range: `bytes=${seg.start}-${seg.end}`,
      },
      redirect: "follow",
      signal: seg.controller.signal,
    });

    if (res.status === 429 || res.status === 503) {
      try {
        await res.body?.cancel();
      } catch {}
      throw new RateLimitError(res.status, parseRetryAfterMs(res.headers.get("retry-after")));
    }

    if ((res.status !== 206 && !(res.status === 200 && seg.start === 0)) || !res.body) {
      try {
        await res.body?.cancel();
      } catch {}
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 425) {
        throw new FatalHttpError(res.status);
      }
      throw new Error(`HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    let lastBytesCounted = 0;
    let windowStart = Date.now();

    try {
      while (true) {
        if (seg.cursor > seg.end) {
          await reader.cancel("segment-complete").catch(() => {});
          break;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        const allowed = seg.end - seg.cursor + 1;
        if (allowed <= 0) {
          await reader.cancel("segment-complete").catch(() => {});
          break;
        }
        const slice = value.byteLength > allowed ? value.subarray(0, allowed) : value;
        const offset = seg.cursor;
        seg.cursor += slice.byteLength;
        seg.lastDataAt = Date.now();

        lastBytesCounted += slice.byteLength;
        const winElapsed = seg.lastDataAt - windowStart;
        if (winElapsed >= 250) {
          seg.speedBps = (lastBytesCounted * 1000) / Math.max(1, winElapsed);
          windowStart = seg.lastDataAt;
          lastBytesCounted = 0;
        }

        await handle.write(slice, 0, slice.byteLength, offset);
        seg.committedEnd = offset + slice.byteLength;
        sessionBytes += slice.byteLength;
        committedBytes += slice.byteLength;
        emitProgress();
        void queueMetaFlush();

        if (seg.cursor > seg.end) {
          await reader.cancel("segment-complete").catch(() => {});
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (seg.committedEnd <= seg.end) {
      throw new Error(`short stream (${seg.committedEnd - seg.start} < ${seg.end - seg.start + 1})`);
    }
  };

  let consecutiveFailures = 0;

  const runWorker = async (workerIdx: number): Promise<void> => {
    while (true) {
      if (opts.signal?.aborted) throw new Error("aborted");
      if (workerIdx >= targetWorkers) return;
      const now = Date.now();
      if (now < cooldownUntil) {
        await delay(cooldownUntil - now, opts.signal);
      }

      const interval = claimNextWork();
      if (!interval) return;

      const { controller, cleanup } = linkAbortSignal(opts.signal);
      const seg: RuntimeSegment = {
        id: nextSegId++,
        start: interval.start,
        end: interval.end,
        cursor: interval.start,
        committedEnd: interval.start,
        speedBps: 0,
        lastDataAt: Date.now(),
        controller,
      };
      active.set(seg.id, seg);

      try {
        await streamSegment(seg);
        consecutiveFailures = 0;
      } catch (err) {
        if (opts.signal?.aborted) {
          if (seg.committedEnd <= seg.end) {
            pending.unshift({ start: seg.committedEnd, end: seg.end });
          }
          throw err;
        }

        if (seg.committedEnd <= seg.end) {
          pending.unshift({ start: seg.committedEnd, end: seg.end });
        }

        if (err instanceof FatalHttpError) {
          throw err;
        }

        if (err instanceof RateLimitError) {
          const hitAt = Date.now();
          if (hitAt - lastThrottleAt >= 1000) {
            lastThrottleAt = hitAt;
            targetWorkers = Math.max(1, Math.floor(targetWorkers / 2));
          }
          cooldownUntil = Math.max(cooldownUntil, hitAt + err.retryAfterMs);
          continue;
        }

        consecutiveFailures++;
        if (consecutiveFailures > MAX_SEGMENT_RETRIES * Math.max(1, workers)) {
          throw err;
        }
        await delay(Math.min(4000, 250 * 2 ** Math.min(4, consecutiveFailures - 1)), opts.signal);
      } finally {
        cleanup();
        active.delete(seg.id);
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: workers }, (_, i) => runWorker(i)));
    const remaining = currentRemaining();
    if (remaining.length > 0) {
      await queueMetaFlush(true);
      throw new Error(`incomplete multipart download (${remaining.length} interval(s) left)`);
    }
    emitProgress(true);
  } catch (err) {
    abortedOrFailed = true;
    await queueMetaFlush(true);
    throw err;
  } finally {
    clearInterval(watchdog);
    await metaChain;
    await liveChain;
    await removeLiveFetchState(fetchId, liveDir);
    await handle.close();
  }

  if (!abortedOrFailed) {
    await fs.rename(partPath, finalPath);
    await fs.rm(metaPath, { force: true }).catch(() => {});
  }
  return {
    filePath: finalPath,
    bytes: total,
    partsUsed: workers,
    resumed,
    steals,
    elapsedMs: Date.now() - t0,
  };
}

function splitExplicitChunks(intervals: readonly ByteInterval[], chunkBytes: number): ByteInterval[] {
  const out: ByteInterval[] = [];
  for (const iv of mergeIntervals(intervals)) {
    let pos = iv.start;
    while (pos <= iv.end) {
      const end = Math.min(iv.end, pos + chunkBytes - 1);
      out.push({ start: pos, end });
      pos = end + 1;
    }
  }
  return out;
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
