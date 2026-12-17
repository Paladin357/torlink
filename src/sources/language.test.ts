import { describe, it, expect, vi } from "vitest";
import {
  expandSearchQueries,
  matchesLanguage,
  matchesVf,
  matchesVostfr,
  nextSearchLanguage,
  parseSearchLanguage,
  searchSourceWithLanguage,
} from "./language";
import type { Source, TorrentResult } from "./types";

const row = (infoHash: string, name: string, seeders = 10): TorrentResult => ({
  infoHash,
  name,
  sizeBytes: 1000,
  seeders,
  leechers: 1,
  source: "knaben-anime",
  magnet: `magnet:?xt=urn:btih:${infoHash}`,
});

describe("VOSTFR / VF / FR language matching", () => {
  it("matches VOSTFR across underscores, brackets, and subfrench variants", () => {
    expect(matchesVostfr("Naruto_Shippuden_01_VOSTFR_1080p.mkv")).toBe(true);
    expect(matchesVostfr("One Piece [SUBFRENCH][VOST-FR] 1080p")).toBe(true);
    expect(matchesVostfr("Anime Title French Subbed 720p")).toBe(true);
    expect(matchesVostfr("Frieren.S01E01.STFR.1080p.WEB")).toBe(true);
    expect(matchesVostfr("Series.S02.SUB.FR.FR.SUB.1080p")).toBe(true);
    expect(matchesVostfr("Anime Title [English Sub] 1080p")).toBe(false);
    expect(matchesVostfr("Video.subframe.1080p.mkv")).toBe(false);
  });

  it("matches VF, VFF, VFQ, FRENCH, TRUEFRENCH, and MULTi+FR without false positives", () => {
    expect(matchesVf("Inception.2010.FRENCH.1080p.BluRay")).toBe(true);
    expect(matchesVf("Dune.Part.Two.2024.TRUEFRENCH.2160p")).toBe(true);
    expect(matchesVf("Stranger.Things.S05.MULTi.VF2.1080p")).toBe(true);
    expect(matchesVf("Film.2025.VFF.WEB.x264")).toBe(true);
    expect(matchesVf("Naruto [VF+VOSTFR] 1080p")).toBe(true);
    expect(matchesVf("ovf-image-tool.iso")).toBe(false);
    expect(matchesVf("Movie.2024.English.1080p")).toBe(false);
  });

  it("combines VOSTFR, VF, and delimited FR in fr mode", () => {
    expect(matchesLanguage("One.Piece.VOSTFR.1080p", "fr")).toBe(true);
    expect(matchesLanguage("Inception.FRENCH.1080p", "fr")).toBe(true);
    expect(matchesLanguage("Movie (2024) [FR] 1080p", "fr")).toBe(true);
    expect(matchesLanguage("Movie From Paris With Love", "fr")).toBe(false);
  });

  it("cycles and parses language modes", () => {
    expect(nextSearchLanguage("all")).toBe("vostfr");
    expect(nextSearchLanguage("vostfr")).toBe("vf");
    expect(nextSearchLanguage("vf")).toBe("fr");
    expect(nextSearchLanguage("fr")).toBe("all");
    expect(parseSearchLanguage("VOSTFR")).toBe("vostfr");
    expect(parseSearchLanguage("french")).toBe("fr");
    expect(parseSearchLanguage("invalid")).toBeNull();
  });
});

describe("expandSearchQueries & searchSourceWithLanguage", () => {
  it("expands queries per source and skips non-French video exclusions", () => {
    expect(expandSearchQueries("one piece", "vostfr", "knaben-anime")).toEqual([
      "one piece VOSTFR",
      "one piece SUBFRENCH",
    ]);
    expect(expandSearchQueries("inception", "vf", "tpb-movies")).toEqual([
      "inception FRENCH",
      "inception VF",
    ]);
    expect(expandSearchQueries("inception", "fr", "knaben-movies")).toEqual([
      "inception VOSTFR",
      "inception SUBFRENCH",
      "inception FRENCH",
      "inception VF",
    ]);
    expect(expandSearchQueries("", "vostfr", "knaben-anime")).toEqual(["VOSTFR", "SUBFRENCH"]);
    expect(expandSearchQueries("one piece", "vostfr", "subsplease")).toEqual([]);
    expect(expandSearchQueries("inception", "vf", "fitgirl")).toEqual([]);
    expect(expandSearchQueries("inception", "vf", "yts")).toEqual(["inception"]);
    expect(expandSearchQueries("inception vf", "all", "tpb-movies")).toEqual([
      "inception vf",
      "inception FRENCH",
    ]);
  });

  it("respects dedicated source language and rawQuery policies", async () => {
    const vostfrFeed: Source = {
      id: "custom:fansub",
      label: "Fansub",
      groups: ["Anime"],
      homepage: "https://fansub.example",
      reportsHealth: false,
      language: "vostfr",
      search: vi.fn(),
    };
    const rawFeed: Source = {
      id: "custom:raw",
      label: "Raw",
      groups: ["Anime"],
      homepage: "https://raw.example",
      reportsHealth: false,
      rawQuery: true,
      search: vi.fn(),
    };

    expect(expandSearchQueries("frieren", "vostfr", vostfrFeed)).toEqual(["frieren"]);
    expect(expandSearchQueries("frieren", "fr", vostfrFeed)).toEqual(["frieren"]);
    expect(expandSearchQueries("frieren", "vf", vostfrFeed)).toEqual([]);
    expect(expandSearchQueries("frieren", "vostfr", rawFeed)).toEqual(["frieren"]);

    const trustedRunner = vi.fn(async () => [
      row("4".repeat(40), "[Team] Frieren - 01 [1080p].mkv", 10),
    ]);
    const trustedOut = await searchSourceWithLanguage(vostfrFeed, "frieren", "vostfr", trustedRunner);
    expect(trustedRunner).toHaveBeenCalledWith(vostfrFeed, "frieren", {});
    expect(trustedOut.map((r) => r.name)).toEqual(["[Team] Frieren - 01 [1080p].mkv"]);

    const rawRunner = vi.fn(async () => [
      row("5".repeat(40), "Frieren.VOSTFR.1080p", 10),
      row("6".repeat(40), "Frieren.English.1080p", 10),
    ]);
    const rawOut = await searchSourceWithLanguage(rawFeed, "frieren", "vostfr", rawRunner);
    expect(rawRunner).toHaveBeenCalledWith(rawFeed, "frieren", {});
    expect(rawOut.map((r) => r.name)).toEqual(["Frieren.VOSTFR.1080p"]);
  });

  it("deduplicates and filters results by active French language mode", async () => {
    const source: Source = {
      id: "knaben-movies",
      label: "Knaben",
      groups: ["Movies"],
      homepage: "https://knaben.org",
      reportsHealth: true,
      search: vi.fn(),
    };
    const runner = vi.fn(async (_s: Source, q: string) => {
      if (q.endsWith("FRENCH")) {
        return [
          row("1".repeat(40), "Inception.FRENCH.1080p", 20),
          row("2".repeat(40), "Inception.English.1080p", 50),
        ];
      }
      return [
        row("1".repeat(40), "Inception.FRENCH.1080p", 20),
        row("3".repeat(40), "Inception.VFF.2160p", 15),
      ];
    });

    const out = await searchSourceWithLanguage(source, "inception", "vf", runner);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(out.map((r) => r.name)).toEqual(["Inception.FRENCH.1080p", "Inception.VFF.2160p"]);
  });
});
