import { promises as fs } from "node:fs";
import { configFile, defaultDownloadDir } from "./paths";
import { OWNER_ONLY, serializeWrites, writeJsonAtomic } from "../util/atomic";
import { decodeText } from "../util/decode";

export type PieceStrategy = "rarest" | "sequential";

export const DEFAULT_MAX_DOWNLOADS = 0; // 0 = unlimited simultaneous downloads
export const DEFAULT_MAX_CONNS = 150;
export const DEFAULT_MAX_WEB_CONNS = 10;
export const DEFAULT_HTTP_PARTS = 10;
export const DEFAULT_STRATEGY: PieceStrategy = "rarest";

export interface Config {
  downloadDir: string;
  trackers: string[];
  // Written by hand: "square" draws every box with square corners, for anyone
  // whose other terminal apps do. Left out, the corners stay round.
  corners?: "square";
  // Written by hand: false keeps the splash plain all year. Left out, it
  // follows the season (snow in December).
  seasonal?: false;
  maxDownloads?: number;
  maxConns?: number;
  maxWebConns?: number;
  httpParts?: number;
  strategy?: PieceStrategy;
}

export const defaultConfig: Config = {
  downloadDir: defaultDownloadDir,
  trackers: [],
};

export async function loadConfig(): Promise<Config> {
  let raw: string;
  try {
    // Written by hand, so in whatever its editor saved it as (decodeText).
    raw = decodeText(await fs.readFile(configFile));
  } catch {
    return { ...defaultConfig, trackers: [] };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Config>;
    const cfg: Config = {
      downloadDir:
        typeof parsed.downloadDir === "string" && parsed.downloadDir
          ? parsed.downloadDir
          : defaultDownloadDir,
      trackers: Array.isArray(parsed.trackers)
        ? parsed.trackers.filter((t): t is string => typeof t === "string" && t.length > 0)
        : [],
    };
    if (
      typeof parsed.maxDownloads === "number" &&
      Number.isFinite(parsed.maxDownloads) &&
      parsed.maxDownloads >= 0
    ) {
      cfg.maxDownloads = Math.floor(parsed.maxDownloads);
    }
    if (
      typeof parsed.maxConns === "number" &&
      Number.isFinite(parsed.maxConns) &&
      parsed.maxConns >= 1
    ) {
      cfg.maxConns = Math.floor(parsed.maxConns);
    }
    if (parsed.strategy === "sequential" || parsed.strategy === "rarest") {
      cfg.strategy = parsed.strategy;
    }
    if (
      typeof parsed.maxWebConns === "number" &&
      Number.isInteger(parsed.maxWebConns) &&
      parsed.maxWebConns >= 1 &&
      parsed.maxWebConns <= 32
    ) {
      cfg.maxWebConns = parsed.maxWebConns;
    }
    if (
      typeof parsed.httpParts === "number" &&
      Number.isInteger(parsed.httpParts) &&
      parsed.httpParts >= 1 &&
      parsed.httpParts <= 32
    ) {
      cfg.httpParts = parsed.httpParts;
    }
    const corners: unknown = parsed.corners;
    if (typeof corners === "string" && corners.trim().toLowerCase() === "square") {
      cfg.corners = "square";
    }
    if (parsed.seasonal === false) cfg.seasonal = false;
    return cfg;
  } catch {
    return { ...defaultConfig, trackers: [] };
  }
}

const write = serializeWrites();

// config.json also holds what the user wrote by hand (their own indexers, see
// indexers.ts), under keys nothing here knows. The known fields are laid over
// whatever the file already has instead of replacing it. A file that does not
// parse is about to be replaced whole, so what was typed into it is set aside
// beside it first.
export function saveConfig(config: Config): Promise<void> {
  return write(async () => {
    const text = await fs.readFile(configFile).then(
      (bytes) => decodeText(bytes),
      () => null,
    );
    let existing: unknown;
    if (text !== null) {
      try {
        existing = JSON.parse(text);
      } catch {
        await fs.writeFile(`${configFile}.invalid`, text, { mode: OWNER_ONLY }).catch(() => {});
      }
    }
    const kept = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
    await writeJsonAtomic(configFile, { ...kept, ...config });
  });
}
