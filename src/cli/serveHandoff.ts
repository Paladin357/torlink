import { promises as fs } from "node:fs";
import path from "node:path";

export const SERVE_API_PORT = 9161;

export type ServeHandoffResult =
  | { kind: "none" }
  | { kind: "added"; message: string }
  | { kind: "stopped" }
  | { kind: "unauthorized" };

export interface ServeHandoffInput {
  initialMagnet?: string;
  initialTorrent?: string;
}

function authHeaders(token: string | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function isHealthy(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(250) });
    return res.ok;
  } catch {
    return false;
  }
}

async function buildAddPayload(input: ServeHandoffInput): Promise<Record<string, string> | null> {
  if (input.initialMagnet) return { magnet: input.initialMagnet };
  if (input.initialTorrent) {
    if (/^https?:\/\//i.test(input.initialTorrent)) {
      return { link: input.initialTorrent };
    }
    const bytes = await fs.readFile(path.resolve(input.initialTorrent));
    return { torrent: bytes.toString("base64") };
  }
  return null;
}

/**
 * Coordinates with an already-running local `torlnk serve` daemon before claiming
 * the TUI singleton so `queue.json` never runs two active engines at once.
 */
export async function handOffToServeDaemon(
  input: ServeHandoffInput | undefined,
  opts: { baseUrl?: string; token?: string; shutdownTimeoutMs?: number } = {},
): Promise<ServeHandoffResult> {
  const baseUrl = opts.baseUrl ?? `http://127.0.0.1:${SERVE_API_PORT}`;
  const token = opts.token ?? process.env.TORLINK_API_TOKEN;
  const shutdownTimeoutMs = opts.shutdownTimeoutMs ?? 1500;

  if (!(await isHealthy(baseUrl))) return { kind: "none" };

  if (input && (input.initialMagnet || input.initialTorrent)) {
    const payload = await buildAddPayload(input).catch(() => null);
    if (payload) {
      const res = await fetch(`${baseUrl}/add`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders(token) },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3000),
      }).catch(() => null);
      if (res?.status === 401) return { kind: "unauthorized" };
      if (res?.ok) {
        const body = (await res.json().catch(() => ({}))) as { outcome?: string };
        return {
          kind: "added",
          message:
            body.outcome === "duplicate"
              ? "Already in the running torlink daemon."
              : "Sent to the running torlink daemon.",
        };
      }
    }
  }

  const stopRes = await fetch(`${baseUrl}/shutdown`, {
    method: "POST",
    headers: authHeaders(token),
    signal: AbortSignal.timeout(500),
  }).catch(() => null);
  if (stopRes?.status === 401) return { kind: "unauthorized" };

  const deadline = Date.now() + shutdownTimeoutMs;
  while (Date.now() < deadline) {
    if (!(await isHealthy(baseUrl))) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return { kind: "stopped" };
}
