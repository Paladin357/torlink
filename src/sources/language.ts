import { dedupeResults } from "../ui/dedupe";
import type { SearchOptions, Source, SourceId, SourceLanguage, TorrentResult } from "./types";

export type SearchLanguage = "all" | SourceLanguage;

export const SEARCH_LANG_CYCLE: readonly SearchLanguage[] = ["all", "vostfr", "vf", "fr"];

export function nextSearchLanguage(current: SearchLanguage): SearchLanguage {
  const idx = SEARCH_LANG_CYCLE.indexOf(current);
  return SEARCH_LANG_CYCLE[(idx + 1) % SEARCH_LANG_CYCLE.length]!;
}

export function languageLabel(lang: SearchLanguage): string {
  switch (lang) {
    case "all":
      return "all";
    case "vostfr":
      return "VOSTFR";
    case "vf":
      return "VF";
    case "fr":
      return "FR";
  }
}

export function parseSearchLanguage(raw: string | undefined): SearchLanguage | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === "all" || v === "vostfr" || v === "vf" || v === "fr") return v;
  if (v === "french") return "fr";
  return null;
}

const VOSTFR_RE =
  /(?:^|[^a-z0-9])(vostfr|vost[\s._-]?fr|subfrench|sub[\s._-]?french|sub[\s._-]?fr|fr[\s._-]?sub(?:bed|s)?|french[\s._-]?sub(?:bed|s)?|stfr)(?:$|[^a-z0-9])/i;
const VF_RE =
  /(?:^|[^a-z0-9])(vf|vff|vfq|vfi|vf2|vostvf|french|truefrench|fr[\s._-]?dub(?:bed)?|french[\s._-]?dub(?:bed)?|multi[\s._-]?(?:vf|vff|french|truefrench)|(?:vf|vff|french|truefrench)[\s._-]?multi)(?:$|[^a-z0-9])/i;
const FR_TOKEN_RE = /(?:^|[\s._\-\[\]()/+])fr(?:$|[\s._\-\[\]()/+])/i;
const STANDALONE_VF_RE = /(?:^|[\s._-])vf(?:$|[\s._-])/i;

export function matchesVostfr(name: string): boolean {
  return VOSTFR_RE.test(name);
}

export function matchesVf(name: string): boolean {
  return VF_RE.test(name);
}

export function matchesLanguage(name: string, lang: SearchLanguage): boolean {
  if (lang === "all") return true;
  if (lang === "vostfr") return matchesVostfr(name);
  if (lang === "vf") return matchesVf(name);
  return matchesVostfr(name) || matchesVf(name) || FR_TOKEN_RE.test(name);
}

// Sources that carry only English anime or PC game repacks via full-text WP RSS
// add noise or zero matches in French video mode.
const SKIP_IN_FRENCH = new Set<SourceId>(["subsplease", "fitgirl"]);
const TITLE_ONLY_SOURCES = new Set<SourceId>(["yts", "eztv"]);

function uniqueStrings(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of list) {
    const k = s.trim().toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(s.trim());
    }
  }
  return out;
}

interface SourcePolicy {
  id: SourceId;
  language?: SourceLanguage;
  rawQuery?: boolean;
}

function policyOf(sourceOrId: SourceId | Pick<Source, "id" | "language" | "rawQuery">): SourcePolicy {
  return typeof sourceOrId === "string"
    ? { id: sourceOrId }
    : { id: sourceOrId.id, language: sourceOrId.language, rawQuery: sourceOrId.rawQuery };
}

export function trustsSourceLanguage(
  source: Pick<Source, "language">,
  lang: SearchLanguage,
): boolean {
  if (lang === "all" || !source.language) return false;
  if (lang === "fr") return true;
  return source.language === lang;
}

export function expandSearchQueries(
  query: string,
  lang: SearchLanguage,
  sourceOrId: SourceId | Pick<Source, "id" | "language" | "rawQuery">,
): string[] {
  const { id, language, rawQuery } = policyOf(sourceOrId);
  const q = query.trim();

  if (lang === "all") {
    // Even in default "all" mode, if the user explicitly typed "vf" (e.g.
    // "inception vf"), query the "FRENCH" tag variant on tag-capable sources
    // too because scene releases normally use FRENCH/TRUEFRENCH/VF2.
    if (
      q &&
      !rawQuery &&
      language !== "vostfr" &&
      STANDALONE_VF_RE.test(q) &&
      !/french/i.test(q) &&
      !SKIP_IN_FRENCH.has(id) &&
      !TITLE_ONLY_SOURCES.has(id)
    ) {
      const frenchQuery = q.replace(/(?:^|\s)vf(?:\s|$)/gi, " FRENCH ").replace(/\s+/g, " ").trim();
      return uniqueStrings([q, frenchQuery]);
    }
    return [query];
  }

  if (SKIP_IN_FRENCH.has(id)) return [];
  if ((language === "vostfr" && lang === "vf") || (language === "vf" && lang === "vostfr")) {
    return [];
  }
  if (trustsSourceLanguage({ language }, lang) || rawQuery) {
    return [query];
  }
  if (TITLE_ONLY_SOURCES.has(id)) return q ? [q] : [];

  if (lang === "vostfr") {
    if (!q) return ["VOSTFR", "SUBFRENCH"];
    if (VOSTFR_RE.test(q)) return [q];
    return uniqueStrings([`${q} VOSTFR`, `${q} SUBFRENCH`]);
  }

  if (lang === "vf") {
    if (!q) return ["FRENCH", "VF"];
    if (VF_RE.test(q)) {
      if (STANDALONE_VF_RE.test(q) && !/french/i.test(q)) {
        const frenchQuery = q.replace(/(?:^|\s)vf(?:\s|$)/gi, " FRENCH ").replace(/\s+/g, " ").trim();
        return uniqueStrings([q, frenchQuery]);
      }
      return [q];
    }
    return [`${q} FRENCH`, `${q} VF`];
  }

  // "fr" -> both VOSTFR and VF/FRENCH
  if (!q) return ["VOSTFR", "SUBFRENCH", "FRENCH"];
  if (VOSTFR_RE.test(q) || VF_RE.test(q)) return [q];
  return uniqueStrings([`${q} VOSTFR`, `${q} SUBFRENCH`, `${q} FRENCH`, `${q} VF`]);
}

export async function searchSourceWithLanguage(
  source: Source,
  query: string,
  lang: SearchLanguage,
  runner: (source: Source, q: string, opts: SearchOptions) => Promise<TorrentResult[]>,
  opts: SearchOptions = {},
): Promise<TorrentResult[]> {
  const queries = expandSearchQueries(query, lang, source);
  if (queries.length === 0) return [];

  const trust = trustsSourceLanguage(source, lang);

  if (queries.length === 1) {
    const res = await runner(source, queries[0]!, opts);
    return lang === "all" || trust ? res : res.filter((r) => matchesLanguage(r.name, lang));
  }

  const outcomes = await Promise.allSettled(
    queries.map(async (q, idx) => {
      const rows = await runner(source, q, opts);
      // For implicit "vf" expansion in "all" mode, keep extra FRENCH rows only
      // when they actually look like VF/FRENCH releases.
      if (lang === "all" && idx > 0) {
        return rows.filter((r) => matchesLanguage(r.name, "vf"));
      }
      return rows;
    }),
  );

  const collected: TorrentResult[] = [];
  let anyOk = false;
  let firstErr: unknown;
  for (const outcome of outcomes) {
    if (outcome.status === "fulfilled") {
      anyOk = true;
      collected.push(...outcome.value);
    } else if (firstErr === undefined) {
      firstErr = outcome.reason;
    }
  }
  if (!anyOk) throw firstErr;

  const deduped = dedupeResults(collected);
  return lang === "all" || trust ? deduped : deduped.filter((r) => matchesLanguage(r.name, lang));
}
