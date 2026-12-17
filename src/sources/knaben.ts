import { fetchResilient, HttpError, USER_AGENT } from "../util/net";
import { buildMagnet, mergeMagnetTrackers } from "./magnet";
import type { SearchOptions, Source, SourceId, TorrentResult } from "./types";

const API = "https://api.knaben.org/v1";
const RESULT_LIMIT = 80;

interface KnabenHit {
  hash?: string;
  title?: string;
  bytes?: number;
  seeders?: number;
  peers?: number;
  date?: string;
  magnetUrl?: string;
  category?: string;
  categoryId?: number[];
}

interface KnabenResponse {
  hits?: KnabenHit[];
}

function toUnixSeconds(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
}

function hasCategoryRange(ids: number[] | undefined, min: number, max: number): boolean {
  return Array.isArray(ids) && ids.some((id) => id >= min && id < max);
}

function belongsToGroup(hit: KnabenHit, group: "movies" | "tv" | "anime"): boolean {
  const cat = (hit.category ?? "").toLowerCase().trim();
  if (cat) {
    if (group === "movies") return cat.startsWith("movies");
    if (group === "anime") return cat.startsWith("anime");
    return cat.startsWith("tv");
  }
  if (group === "movies") {
    return (
      hasCategoryRange(hit.categoryId, 3_000_000, 4_000_000) &&
      !hasCategoryRange(hit.categoryId, 6_000_000, 7_000_000)
    );
  }
  if (group === "anime") {
    return hasCategoryRange(hit.categoryId, 6_000_000, 7_000_000);
  }
  return (
    hasCategoryRange(hit.categoryId, 2_000_000, 3_000_000) &&
    !hasCategoryRange(hit.categoryId, 3_000_000, 4_000_000) &&
    !hasCategoryRange(hit.categoryId, 6_000_000, 7_000_000)
  );
}

export function mapKnabenHits(
  hits: KnabenHit[],
  group: "movies" | "tv" | "anime",
  source: SourceId,
): TorrentResult[] {
  const out: TorrentResult[] = [];
  for (const h of hits) {
    if (!belongsToGroup(h, group)) continue;
    const infoHash = h.hash?.toLowerCase();
    if (!infoHash || !/^[a-f0-9]{40}$/.test(infoHash)) continue;
    const name = h.title || infoHash;
    const fallbackMagnet = buildMagnet(infoHash, name);
    const magnet =
      typeof h.magnetUrl === "string" && /^magnet:\?/i.test(h.magnetUrl)
        ? mergeMagnetTrackers(h.magnetUrl, [fallbackMagnet])
        : fallbackMagnet;
    out.push({
      infoHash,
      name,
      sizeBytes: typeof h.bytes === "number" && h.bytes > 0 ? h.bytes : 0,
      seeders: typeof h.seeders === "number" && h.seeders > 0 ? h.seeders : 0,
      leechers: typeof h.peers === "number" && h.peers > 0 ? h.peers : 0,
      source,
      magnet,
      added: toUnixSeconds(h.date),
    });
  }
  return out;
}

// Coalesce concurrent category requests for the same query so searching across
// Movies, TV, and Anime sends one POST to api.knaben.org/v1 instead of three,
// even when each source passes its own AbortSignal.
interface SharedRequest {
  ctrl: AbortController;
  consumers: number;
  promise: Promise<KnabenHit[]>;
}

const inFlight = new Map<string, SharedRequest>();

function fetchKnabenHits(query: string, opts: SearchOptions): Promise<KnabenHit[]> {
  const q = query.trim();
  const key = q.toLowerCase();
  let entry = inFlight.get(key);
  if (!entry) {
    const ctrl = new AbortController();
    const promise = (async (): Promise<KnabenHit[]> => {
      const payload: Record<string, unknown> = {
        size: RESULT_LIMIT,
        order_by: q ? "seeders" : "date",
        hide_unsafe: true,
      };
      if (q) payload.query = q;

      const res = await fetchResilient(API, {
        method: "POST",
        headers: {
          "User-Agent": USER_AGENT,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
        retries: 1,
      });
      if (!res.ok) throw new HttpError(res.status, `Knaben returned ${res.status}`);
      const json = (await res.json()) as KnabenResponse;
      return Array.isArray(json.hits) ? json.hits : [];
    })();
    entry = { ctrl, consumers: 0, promise };
    inFlight.set(key, entry);
    void promise.finally(() => {
      if (inFlight.get(key) === entry) inFlight.delete(key);
    });
  }

  entry.consumers += 1;
  const sig = opts.signal;
  if (!sig) {
    return entry.promise.finally(() => {
      entry!.consumers = Math.max(0, entry!.consumers - 1);
    });
  }

  return new Promise<KnabenHit[]>((resolve, reject) => {
    let settled = false;
    const release = (): void => {
      sig.removeEventListener("abort", onAbort);
      entry!.consumers = Math.max(0, entry!.consumers - 1);
      if (entry!.consumers === 0) entry!.ctrl.abort();
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      release();
      reject(new HttpError(0, "aborted"));
    };
    if (sig.aborted) {
      onAbort();
      return;
    }
    sig.addEventListener("abort", onAbort, { once: true });
    entry!.promise.then(
      (hits) => {
        if (settled) return;
        settled = true;
        release();
        resolve(hits);
      },
      (err) => {
        if (settled) return;
        settled = true;
        release();
        reject(err);
      },
    );
  });
}

function makeKnabenSource(
  id: SourceId,
  group: "movies" | "tv" | "anime",
  uiGroup: "Movies" | "TV" | "Anime",
): Source {
  return {
    id,
    label: "Knaben",
    groups: [uiGroup],
    homepage: "https://knaben.org",
    reportsHealth: true,
    search: async (query, opts = {}) => mapKnabenHits(await fetchKnabenHits(query, opts), group, id),
  };
}

export const knabenMovies = makeKnabenSource("knaben-movies", "movies", "Movies");
export const knabenTv = makeKnabenSource("knaben-tv", "tv", "TV");
export const knabenAnime = makeKnabenSource("knaben-anime", "anime", "Anime");
