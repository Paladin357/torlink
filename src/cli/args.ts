import { isIPv6 } from "node:net";
import { isInfoHash } from "../sources/magnet";
import { parseSearchLanguage, type SearchLanguage } from "../sources/language";
import { parseDuration } from "../util/duration";
import { validPort, type NetworkOptions } from "../download/network";
import { isHelpTopic, type HelpTopic } from "./help";

export type SearchCategory = "games" | "movies" | "tv" | "anime";

export interface PerformanceOptions {
  maxDownloads?: number;
  maxConns?: number;
}

export type CliCommand =
  | { kind: "version" }
  | { kind: "help"; topic?: HelpTopic }
  | {
      kind: "run";
      initialMagnet?: string;
      initialTorrent?: string;
      playlist?: boolean;
      network?: NetworkOptions;
      maxDownloads?: number;
      maxConns?: number;
    }
  | {
      kind: "watch";
      playlist?: boolean;
      network?: NetworkOptions;
      maxDownloads?: number;
      maxConns?: number;
      dir: string;
      downloadDir?: string;
      seedTimeMs?: number;
      deleteFiles?: boolean;
      daemon?: boolean;
    }
  | {
      kind: "serve";
      playlist?: boolean;
      network?: NetworkOptions;
      maxDownloads?: number;
      maxConns?: number;
      port?: number;
      host?: string;
      token?: string;
      downloadDir?: string;
      seedTimeMs?: number;
      deleteFiles?: boolean;
      daemon?: boolean;
    }
  | {
      kind: "seed";
      path: string;
      network?: NetworkOptions;
      maxConns?: number;
      seedTimeMs?: number;
      deleteFiles?: boolean;
      daemon?: boolean;
    }
  | { kind: "files"; port?: number; host?: string; token?: string; dir?: string; daemon?: boolean }
  | {
      kind: "fetch";
      url: string;
      parts?: number;
      downloadDir?: string;
      output?: string;
      daemon?: boolean;
    }
  | { kind: "attach" }
  | { kind: "update"; force?: boolean }
  | {
      kind: "search";
      query: string;
      category?: SearchCategory;
      lang?: SearchLanguage;
      timeoutMs?: number;
      network?: NetworkOptions;
    }
  | { kind: "invalid"; arg: string };

// Valueless boolean flags for the headless subcommands (everything else is a
// `--flag value` pair).
const BOOL_FLAGS = new Set(["delete-files", "daemon"]);

function splitBooleans(args: string[]): { bools: Set<string>; rest: string[] } {
  const bools = new Set<string>();
  const rest: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("--") && BOOL_FLAGS.has(arg.slice(2))) bools.add(arg.slice(2));
    else rest.push(arg);
  }
  return { bools, rest };
}

// Minimal `--flag value` reader for the headless subcommands. Unknown tokens are
// left in `rest` so the caller can decide what to do with them.
function readFlags(args: string[]): { flags: Record<string, string>; rest: string[] } {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--") && i + 1 < args.length) {
      flags[arg.slice(2)] = args[++i]!;
    } else {
      rest.push(arg);
    }
  }
  return { flags, rest };
}

function parsePort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function seedTimeFrom(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  return parseDuration(raw) ?? undefined;
}

export function parseCliArgs(argv: string[]): CliCommand {
  const perf = takePerformanceFlags(argv);
  if (perf.error !== undefined) return { kind: "invalid", arg: perf.error };
  const taken = takeNetworkFlags(perf.rest);
  if (taken.error !== undefined) return { kind: "invalid", arg: taken.error };
  return withPerformance(withNetwork(withPlaylist(taken.rest), taken.network), perf.perf);
}

function takePerformanceFlags(argv: string[]): {
  rest: string[];
  perf?: PerformanceOptions;
  error?: string;
} {
  const rest: string[] = [];
  const perf: PerformanceOptions = {};
  let any = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg !== "--max-downloads" && arg !== "--max-conns") {
      rest.push(arg);
      continue;
    }
    // Keep `cmd --help` returning help even if --max-downloads is incomplete?
    // When followed by a value, validate strictly like network flags.
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--") || !value.trim()) {
      return { rest, error: `${arg} (missing value)` };
    }
    i++;
    const n = Number(value.trim());
    if (arg === "--max-downloads") {
      if (!Number.isInteger(n) || n < 0) {
        return { rest, error: `${arg} (expected non-negative integer, got '${value}')` };
      }
      perf.maxDownloads = n;
    } else {
      if (!Number.isInteger(n) || n < 1) {
        return { rest, error: `${arg} (expected positive integer, got '${value}')` };
      }
      perf.maxConns = n;
    }
    any = true;
  }
  return any ? { rest, perf } : { rest };
}

function withPerformance(cmd: CliCommand, perf?: PerformanceOptions): CliCommand {
  if (!perf) return cmd;
  switch (cmd.kind) {
    case "run":
    case "watch":
    case "serve":
      return { ...cmd, ...perf };
    case "seed":
      if (perf.maxDownloads !== undefined) {
        return { kind: "invalid", arg: "--max-downloads (use with the TUI, watch, or serve)" };
      }
      return { ...cmd, ...(perf.maxConns !== undefined ? { maxConns: perf.maxConns } : {}) };
    case "invalid":
    case "help":
    case "version":
      return cmd;
    default:
      return {
        kind: "invalid",
        arg: perf.maxDownloads !== undefined
          ? "--max-downloads (use with the TUI, watch, or serve)"
          : "--max-conns (use with the TUI, watch, serve, or seed)",
      };
  }
}

function withPlaylist(argv: string[]): CliCommand {
  const noPlaylist = argv.includes("--no-playlist");
  const cmd = parseCommand(argv.filter((arg) => arg !== "--no-playlist"));
  if (!noPlaylist || cmd.kind === "invalid" || cmd.kind === "help" || cmd.kind === "version") return cmd;
  if (cmd.kind === "run" || cmd.kind === "watch" || cmd.kind === "serve") {
    return { ...cmd, playlist: false };
  }
  return { kind: "invalid", arg: "--no-playlist (use with the TUI, watch, or serve)" };
}

// Global `--flag value` pairs, taken out before the command is read so the
// per-command readers never see them. Strict on purpose, unlike parsePort: a
// kill-switch flag that was silently dropped would run unbound.
const NETWORK_FLAGS: Record<string, keyof NetworkOptions> = {
  "--interface": "interface",
  "--peer-port": "peerPort",
  "--dht-port": "dhtPort",
};

function takeNetworkFlags(argv: string[]): { rest: string[]; network?: NetworkOptions; error?: string } {
  const rest: string[] = [];
  const network: NetworkOptions = {};
  let any = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const key = NETWORK_FLAGS[arg];
    if (!key) {
      rest.push(arg);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--") || !value.trim()) {
      return { rest, error: `${arg} (missing value)` };
    }
    i++;
    if (key === "interface") {
      if (isIPv6(value.trim())) return { rest, error: `${arg} (IPv4 only: '${value}')` };
      network.interface = value.trim();
    } else {
      const n = Number(value);
      if (!validPort(n)) return { rest, error: `${arg} (invalid port '${value}')` };
      network[key] = n;
    }
    any = true;
  }
  if (network.peerPort !== undefined && network.peerPort === network.dhtPort) {
    return { rest, error: "--dht-port (must differ from --peer-port)" };
  }
  return any ? { rest, network } : { rest };
}

function withNetwork(cmd: CliCommand, network?: NetworkOptions): CliCommand {
  if (!network) return cmd;
  switch (cmd.kind) {
    case "run":
    case "watch":
    case "serve":
    case "seed":
      return { ...cmd, network };
    case "search":
      if (network.peerPort !== undefined || network.dhtPort !== undefined) {
        return { kind: "invalid", arg: "--peer-port / --dht-port (use with the TUI, watch, serve, or seed)" };
      }
      return { ...cmd, network };
    case "invalid":
    case "help":
    case "version":
      return cmd;
    default:
      return { kind: "invalid", arg: "--interface (use with the TUI, watch, serve, seed, or search)" };
  }
}

function parseCommand(argv: string[]): CliCommand {
  const args = argv.filter((a) => a.trim() !== "");
  if (args.length === 0) return { kind: "run" };
  const a = args[0]!;
  if (a === "--version" || a === "-v") return { kind: "version" };
  if (a === "help") {
    const topic = args[1];
    if (topic === undefined) return { kind: "help" };
    return isHelpTopic(topic)
      ? { kind: "help", topic }
      : { kind: "invalid", arg: `help (no topic '${topic}')` };
  }
  // Asking a command for help opens its page. Left to the readers below,
  // serve and files ignored --help and ran anyway, and watch and seed took
  // it for the folder to watch or the path to seed.
  if (args.includes("--help") || args.includes("-h")) {
    return isHelpTopic(a) ? { kind: "help", topic: a } : { kind: "help" };
  }
  if (a === "attach") return { kind: "attach" };
  if (a === "update") return { kind: "update", force: args.slice(1).includes("--force") };
  if (a === "search") {
    const rawArgs = args.slice(1);
    const hasVostfr = rawArgs.includes("--vostfr");
    const hasVf = rawArgs.includes("--vf");
    const stripped = rawArgs.filter((x) => x !== "--vostfr" && x !== "--vf");
    const { flags, rest } = readFlags(stripped);
    const unknownFlag = Object.keys(flags).find(
      (flag) => flag !== "category" && flag !== "timeout" && flag !== "lang",
    );
    const danglingFlag = rest.find((arg) => arg.startsWith("--"));
    if (unknownFlag) return { kind: "invalid", arg: `search (unknown --${unknownFlag})` };
    if (danglingFlag) return { kind: "invalid", arg: `search (invalid ${danglingFlag})` };

    const query = rest.join(" ").trim();
    if (!query && !hasVostfr && !hasVf && flags.lang === undefined) {
      return { kind: "invalid", arg: "search (missing query)" };
    }

    let lang: SearchLanguage | undefined;
    if (flags.lang !== undefined) {
      const parsedLang = parseSearchLanguage(flags.lang);
      if (!parsedLang) return { kind: "invalid", arg: `search (invalid lang '${flags.lang}')` };
      lang = parsedLang;
    } else if (hasVostfr && hasVf) {
      lang = "fr";
    } else if (hasVostfr) {
      lang = "vostfr";
    } else if (hasVf) {
      lang = "vf";
    }

    // Unlike --seed-time, 0 is refused rather than read as "no limit": a
    // caller passing down what is left of its own budget should get an error
    // when that reaches zero, not a search that never gives up.
    const timeoutMs = flags.timeout === undefined ? undefined : parseDuration(flags.timeout);
    if (timeoutMs === null || timeoutMs === 0) {
      return { kind: "invalid", arg: `search (invalid timeout '${flags.timeout}')` };
    }

    const category = flags.category;
    if (category === undefined) {
      return {
        kind: "search",
        query,
        timeoutMs,
        ...(lang !== undefined ? { lang } : {}),
      };
    }
    if (
      category === "games" ||
      category === "movies" ||
      category === "tv" ||
      category === "anime"
    ) {
      return {
        kind: "search",
        query,
        category,
        timeoutMs,
        ...(lang !== undefined ? { lang } : {}),
      };
    }
    return { kind: "invalid", arg: `search (invalid category '${category}')` };
  }
  if (a === "watch") {
    const { bools, rest: r0 } = splitBooleans(args.slice(1));
    const { flags, rest } = readFlags(r0);
    const dir = rest[0];
    if (!dir) return { kind: "invalid", arg: "watch (missing directory)" };
    return {
      kind: "watch",
      dir,
      downloadDir: flags.to ?? flags.dir,
      seedTimeMs: seedTimeFrom(flags["seed-time"]),
      deleteFiles: bools.has("delete-files"),
      daemon: bools.has("daemon"),
    };
  }
  if (a === "serve") {
    const { bools, rest: r0 } = splitBooleans(args.slice(1));
    const { flags } = readFlags(r0);
    return {
      kind: "serve",
      port: parsePort(flags.port),
      host: flags.host,
      token: flags.token,
      downloadDir: flags.to ?? flags.dir,
      seedTimeMs: seedTimeFrom(flags["seed-time"]),
      deleteFiles: bools.has("delete-files"),
      daemon: bools.has("daemon"),
    };
  }
  if (a === "seed") {
    const { bools, rest: r0 } = splitBooleans(args.slice(1));
    const { flags, rest } = readFlags(r0);
    const target = rest[0];
    if (!target) return { kind: "invalid", arg: "seed (missing path)" };
    return {
      kind: "seed",
      path: target,
      seedTimeMs: seedTimeFrom(flags["seed-time"]),
      deleteFiles: bools.has("delete-files"),
      daemon: bools.has("daemon"),
    };
  }
  if (a === "files") {
    const { bools, rest: r0 } = splitBooleans(args.slice(1));
    const { flags } = readFlags(r0);
    return {
      kind: "files",
      port: parsePort(flags.port),
      host: flags.host,
      token: flags.token,
      dir: flags.dir,
      daemon: bools.has("daemon"),
    };
  }
  if (a === "fetch") {
    const { bools, rest: r0 } = splitBooleans(args.slice(1));
    if (bools.has("delete-files")) return { kind: "invalid", arg: "fetch (--delete-files)" };
    const normalized = r0.map((x) => (x === "-o" ? "--output" : x));
    const { flags, rest } = readFlags(normalized);
    const unknownFlag = Object.keys(flags).find(
      (f) => f !== "parts" && f !== "to" && f !== "dir" && f !== "output",
    );
    if (unknownFlag) return { kind: "invalid", arg: `fetch (unknown --${unknownFlag})` };
    const danglingFlag = rest.find((arg) => arg.startsWith("-"));
    if (danglingFlag) return { kind: "invalid", arg: `fetch (invalid ${danglingFlag})` };
    const url = rest[0];
    if (!url) return { kind: "invalid", arg: "fetch (missing URL)" };
    if (!/^https?:\/\//i.test(url)) return { kind: "invalid", arg: `fetch (expected http/https URL, got '${url}')` };
    let parts: number | undefined;
    if (flags.parts !== undefined) {
      const n = Number(flags.parts);
      if (!Number.isInteger(n) || n < 1 || n > 32) {
        return { kind: "invalid", arg: `fetch (invalid parts '${flags.parts}')` };
      }
      parts = n;
    }
    return {
      kind: "fetch",
      url,
      ...(parts !== undefined ? { parts } : {}),
      ...(flags.to ?? flags.dir ? { downloadDir: flags.to ?? flags.dir } : {}),
      ...(flags.output !== undefined ? { output: flags.output } : {}),
      ...(bools.has("daemon") ? { daemon: true } : {}),
    };
  }
  if (/^magnet:\?/i.test(a)) return { kind: "run", initialMagnet: a };
  if (isInfoHash(a)) return { kind: "run", initialMagnet: a };
  if (/\.torrent$/i.test(a)) return { kind: "run", initialTorrent: a };
  if (/^https?:\/\//i.test(a)) return { kind: "fetch", url: a };
  return { kind: "invalid", arg: a };
}
