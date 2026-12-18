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

const ACCENT_ANSI = "\x1b[38;2;167;139;250m";
const BRIGHT_ANSI = "\x1b[38;2;216;180;254m";
const DIM_ANSI = "\x1b[38;2;107;101;119m";
const RESET_ANSI = "\x1b[0m";

export function formatSegmentBar(
  segments: readonly number[],
  active: readonly boolean[] | undefined,
  colorize: boolean,
  maxWidth: number = 24,
): string {
  if (segments.length === 0) return "";
  const count = segments.length;
  const cells =
    count <= maxWidth
      ? Math.min(maxWidth, Math.max(count, count * Math.max(1, Math.floor(maxWidth / count))))
      : maxWidth;

  let out = "";
  const paint = (ch: string, ansi: string): string => (colorize ? `${ansi}${ch}${RESET_ANSI}` : ch);

  if (count <= cells) {
    for (let s = 0; s < count; s++) {
      const colStart = Math.floor((s * cells) / count);
      const colEnd = Math.floor(((s + 1) * cells) / count) - 1;
      const span = Math.max(1, colEnd - colStart + 1);
      const fill = Math.max(0, Math.min(1, segments[s] ?? 0));
      const local = fill * span;
      const isCharging = Boolean(active?.[s]) && fill < 1;
      const headCell = Math.min(span - 1, Math.floor(local));
      for (let j = 0; j < span; j++) {
        const cellFill = Math.max(0, Math.min(1, local - j));
        if (cellFill >= 0.99) out += paint("█", ACCENT_ANSI);
        else if (cellFill >= 0.66) out += paint("▓", BRIGHT_ANSI);
        else if (cellFill >= 0.33) out += paint("▒", BRIGHT_ANSI);
        else if (cellFill > 0 || (isCharging && j === headCell)) out += paint("░", BRIGHT_ANSI);
        else out += paint("░", DIM_ANSI);
      }
    }
  } else {
    for (let i = 0; i < cells; i++) {
      const lo = Math.floor((i * count) / cells);
      const hi = Math.max(lo + 1, Math.floor(((i + 1) * count) / cells));
      let sum = 0;
      let isCharging = false;
      for (let s = lo; s < hi; s++) {
        sum += Math.max(0, Math.min(1, segments[s] ?? 0));
        if (active?.[s]) isCharging = true;
      }
      const avg = sum / (hi - lo);
      if (avg >= 0.99) out += paint("█", ACCENT_ANSI);
      else if (avg >= 0.66) out += paint("▓", BRIGHT_ANSI);
      else if (avg >= 0.33) out += paint("▒", BRIGHT_ANSI);
      else if (avg > 0 || isCharging) out += paint("░", BRIGHT_ANSI);
      else out += paint("░", DIM_ANSI);
    }
  }
  return out;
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
        const bar = formatSegmentBar(p.segments, p.activeSegments, isTty, 20);
        const pct = p.total ? `${Math.min(100, Math.round((p.downloaded / p.total) * 100))}%` : "?";
        const size = p.total
          ? `${formatBytesCompact(p.downloaded)} / ${formatBytesCompact(p.total)}`
          : formatBytesCompact(p.downloaded);
        const etaNote = p.etaSec !== null ? `  ETA ${Math.ceil(p.etaSec)}s` : "";
        const stealNote = p.steals > 0 ? `, ${p.steals} steal${p.steals === 1 ? "" : "s"}` : "";
        const barPart = bar ? `[${bar}]  ` : "";
        const line = `${pct}  ${barPart}${size}  ${formatBytesCompact(p.speedBps)}/s  (${p.activeParts}/${p.parts} parts${stealNote})${etaNote}`;
        if (isTty) {
          process.stdout.write(`\r${line.padEnd(96, " ")}`);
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
