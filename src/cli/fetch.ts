import { promises as fs } from "node:fs";
import path from "node:path";
import { loadConfig } from "../config/config";
import { expandHome } from "../config/folder";
import { fetchMultipart, formatBytesCompact, resolveHttpParts } from "../download/multipart";

export interface FetchOptions {
  parts?: number;
  to?: string;
  output?: string;
}

function log(message: string): void {
  const stamp = new Date().toISOString();
  console.log(`[torlnk fetch] ${stamp} ${message}`);
}

export async function runFetch(url: string, options: FetchOptions = {}): Promise<void> {
  const cfg = await loadConfig();
  const destRaw = options.to?.trim() ? expandHome(options.to.trim()) : cfg.downloadDir;
  const destDir = path.resolve(destRaw);
  await fs.mkdir(destDir, { recursive: true });

  const parts = resolveHttpParts(
    options.parts ?? (process.env.TORLINK_PARTS !== undefined ? undefined : cfg.httpParts),
  );

  const ac = new AbortController();
  const abort = (): void => ac.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);

  const isTty = Boolean(process.stdout.isTTY);
  let lastPrintAt = 0;
  let activeLine = false;

  log(`${url} -> ${destDir} (${parts} parts)`);

  try {
    const result = await fetchMultipart({
      url,
      destDir,
      fileName: options.output?.trim() || undefined,
      parts,
      signal: ac.signal,
      onProgress: (p) => {
        const now = Date.now();
        const done = p.total !== null && p.downloaded >= p.total;
        if (!done && now - lastPrintAt < (isTty ? 200 : 1500)) return;
        lastPrintAt = now;
        const pct = p.total ? `${Math.min(100, Math.round((p.downloaded / p.total) * 100))}%` : "?";
        const size = p.total
          ? `${formatBytesCompact(p.downloaded)} / ${formatBytesCompact(p.total)}`
          : formatBytesCompact(p.downloaded);
        const etaNote = p.etaSec !== null ? `  ETA ${Math.ceil(p.etaSec)}s` : "";
        const stealNote = p.steals > 0 ? `, ${p.steals} steal${p.steals === 1 ? "" : "s"}` : "";
        const line = `${pct}  ${size}  ${formatBytesCompact(p.speedBps)}/s  (${p.activeParts}/${p.parts} parts${stealNote})${etaNote}`;
        if (isTty) {
          process.stdout.write(`\r${line.padEnd(72, " ")}`);
          activeLine = true;
        } else {
          log(line);
        }
      },
    });
    if (activeLine) {
      process.stdout.write("\n");
      activeLine = false;
    }
    const secs = (result.elapsedMs / 1000).toFixed(2);
    const resumeNote = result.resumed ? ", resumed" : "";
    const stealNote =
      result.steals > 0 ? `, ${result.steals} steal${result.steals === 1 ? "" : "s"}` : "";
    log(
      `saved ${result.filePath} (${formatBytesCompact(result.bytes)}, ${result.partsUsed} part${result.partsUsed === 1 ? "" : "s"}, ${secs}s${resumeNote}${stealNote})`,
    );
  } finally {
    if (activeLine) process.stdout.write("\n");
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}
