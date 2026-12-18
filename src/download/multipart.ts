import { createWriteStream, promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { USER_AGENT } from "../util/net";

export const DEFAULT_HTTP_PARTS = 10;
export const MAX_HTTP_PARTS = 32;
export const DEFAULT_HTTP_CHUNK_BYTES = 4 * 1024 * 1024;
const MIN_SPLIT_SIZE_BYTES = 256 * 1024;
const MAX_CHUNK_RETRIES = 4;

export interface MultipartProgress {
  downloaded: number;
  total: number | null;
  speedBps: number;
  activeParts: number;
  parts: number;
  resumedBytes: number;
}

export interface MultipartOptions {
  url: string;
  destDir: string;
  fileName?: string;
  parts?: number;
  chunkBytes?: number;
  signal?: AbortSignal;
  onProgress?: (p: MultipartProgress) => void;
}

export interface MultipartResult {
  filePath: string;
  bytes: number;
  partsUsed: number;
  resumed: boolean;
  elapsedMs: number;
}

interface ProbeInfo {
  finalUrl: string;
  total: number | null;
  acceptRanges: boolean;
  etag: string | null;
  fileName: string;
}

interface ResumeMeta {
  url: string;
  total: number;
  etag: string | null;
  chunkSize: number;
  done: number[];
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

export async function probeHttpTarget(url: string, signal?: AbortSignal): Promise<ProbeInfo> {
  const headers = { "User-Agent": USER_AGENT };
  try {
    const head = await fetch(url, { method: "HEAD", headers, redirect: "follow", signal });
    if (head.ok) {
      const total = parseContentLength(head.headers.get("content-length"));
      const acceptRanges = /\bbytes\b/i.test(head.headers.get("accept-ranges") ?? "");
      const etag = head.headers.get("etag");
      const fileName = sanitizeFileName(head.url || url, head.headers.get("content-disposition"));
      if (total !== null && acceptRanges) {
        return { finalUrl: head.url || url, total, acceptRanges: true, etag, fileName };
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
  try {
    await res.body?.cancel();
  } catch {}

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText || ""}`.trim());
  }
  if (res.status === 206) {
    const total = parseContentRangeTotal(res.headers.get("content-range"));
    return { finalUrl, total, acceptRanges: total !== null, etag, fileName };
  }
  const total = parseContentLength(res.headers.get("content-length"));
  return { finalUrl, total, acceptRanges: false, etag, fileName };
}

function chooseChunkSize(total: number, parts: number, override?: number): number {
  if (override && override > 0) return override;
  // Aim for at least `2 * parts` chunks (capped at 4 MiB) so fast workers help
  // finish remaining slices if one TCP stream slows down.
  const target = Math.ceil(total / (parts * 2));
  const clamped = Math.max(64 * 1024, Math.min(DEFAULT_HTTP_CHUNK_BYTES, target));
  return total < parts * 64 * 1024 ? Math.ceil(total / parts) : clamped;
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

async function fetchRangeChunk(
  url: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const expected = end - start + 1;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_CHUNK_RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Range: `bytes=${start}-${end}` },
        redirect: "follow",
        signal,
      });
      if (res.status !== 206 && !(res.status === 200 && start === 0)) {
        throw new Error(`HTTP ${res.status}`);
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (res.status === 206 && buf.byteLength !== expected) {
        throw new Error(`short range read (${buf.byteLength} != ${expected})`);
      }
      return buf.byteLength > expected ? buf.subarray(0, expected) : buf;
    } catch (err) {
      lastErr = err;
      if (signal?.aborted || attempt === MAX_CHUNK_RETRIES) break;
      await delay(Math.min(5000, 300 * 2 ** attempt), signal);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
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
    onProgress?.({
      downloaded,
      total: len,
      speedBps: downloaded / elapsedSec,
      activeParts: 1,
      parts,
      resumedBytes: 0,
    });
  });
  await pipeline(src, out, { signal });
  await fs.rename(partPath, finalPath);
  return { filePath: finalPath, bytes: downloaded, partsUsed: 1, resumed: false, elapsedMs: Date.now() - t0 };
}

export async function fetchMultipart(opts: MultipartOptions): Promise<MultipartResult> {
  const t0 = Date.now();
  const parts = resolveHttpParts(opts.parts);
  await fs.mkdir(opts.destDir, { recursive: true });

  const probe = await probeHttpTarget(opts.url, opts.signal);
  const name = cleanBaseName(opts.fileName ?? "") || probe.fileName;
  const finalPath = path.join(opts.destDir, name);
  const partPath = `${finalPath}.torlink.part`;
  const metaPath = `${finalPath}.torlink.part.json`;

  if (!probe.acceptRanges || probe.total === null || probe.total < MIN_SPLIT_SIZE_BYTES || parts === 1) {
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
  const chunkSize = chooseChunkSize(total, parts, opts.chunkBytes);
  const chunkCount = Math.ceil(total / chunkSize);
  const workers = Math.min(parts, chunkCount);

  let done = new Set<number>();
  let resumed = false;
  try {
    const [metaRaw, stat] = await Promise.all([fs.readFile(metaPath, "utf8"), fs.stat(partPath)]);
    const parsed = JSON.parse(metaRaw) as Partial<ResumeMeta>;
    if (
      stat.size === total &&
      parsed.total === total &&
      parsed.chunkSize === chunkSize &&
      (probe.etag === null || parsed.etag === null || parsed.etag === probe.etag) &&
      Array.isArray(parsed.done)
    ) {
      done = new Set(parsed.done.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < chunkCount));
      resumed = done.size > 0;
    }
  } catch {}

  const handle = await fs.open(partPath, resumed ? "r+" : "w+");
  let writeChain = Promise.resolve();
  let sessionBytes = 0;
  let completedBytes = 0;
  for (const idx of done) {
    const start = idx * chunkSize;
    completedBytes += Math.min(chunkSize, total - start);
  }
  const resumedBytes = completedBytes;

  try {
    if (!resumed) {
      await handle.truncate(total);
    }

    const todo: number[] = [];
    for (let i = 0; i < chunkCount; i++) {
      if (!done.has(i)) todo.push(i);
    }

    let cursor = 0;
    let activeParts = 0;
    const persistMeta = (): Promise<void> =>
      fs.writeFile(
        metaPath,
        JSON.stringify({ url: probe.finalUrl, total, etag: probe.etag, chunkSize, done: [...done].sort((a, b) => a - b) }),
      );

    const runWorker = async (): Promise<void> => {
      while (cursor < todo.length) {
        if (opts.signal?.aborted) throw new Error("aborted");
        const idx = todo[cursor++]!;
        const start = idx * chunkSize;
        const end = Math.min(total - 1, start + chunkSize - 1);
        activeParts++;
        let buf: Uint8Array;
        try {
          buf = await fetchRangeChunk(probe.finalUrl, start, end, opts.signal);
        } finally {
          activeParts--;
        }
        const writeTask = writeChain.then(async () => {
          await handle.write(buf, 0, buf.byteLength, start);
          done.add(idx);
          sessionBytes += buf.byteLength;
          completedBytes += buf.byteLength;
          await persistMeta();
          const elapsedSec = Math.max(0.05, (Date.now() - t0) / 1000);
          opts.onProgress?.({
            downloaded: completedBytes,
            total,
            speedBps: sessionBytes / elapsedSec,
            activeParts,
            parts: workers,
            resumedBytes,
          });
        });
        writeChain = writeTask;
        await writeTask;
      }
    };

    await Promise.all(Array.from({ length: workers }, () => runWorker()));
    await writeChain;
  } finally {
    await handle.close();
  }

  await fs.rename(partPath, finalPath);
  await fs.rm(metaPath, { force: true }).catch(() => {});
  return { filePath: finalPath, bytes: total, partsUsed: workers, resumed, elapsedMs: Date.now() - t0 };
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
