import { describe, it, expect } from "vitest";
import { mapKnabenHits } from "./knaben";

describe("mapKnabenHits", () => {
  const HASH_A = "a".repeat(40);
  const HASH_B = "b".repeat(40);
  const HASH_C = "c".repeat(40);

  it("maps hits into matching category groups and builds magnets with trackers", () => {
    const hits = [
      {
        hash: HASH_A.toUpperCase(),
        title: "One Piece EP1176 SUBFRENCH 1080p (VOSTFR)",
        bytes: 1_500_000_000,
        seeders: 173,
        peers: 12,
        category: "Anime / non-english translated",
        categoryId: [6008000, 6000000, 3008000, 3000000],
        date: "2026-11-20T12:00:00+00:00",
      },
      {
        hash: HASH_B,
        title: "Inception.2010.FRENCH.1080p.BluRay",
        bytes: 2_200_000_000,
        seeders: 25,
        peers: 3,
        category: "Movies / HD",
        categoryId: [2000000, 3001000],
        magnetUrl: `magnet:?xt=urn:btih:${HASH_B}&tr=udp%3A%2F%2Fcustom.tracker%3A1337`,
      },
      {
        hash: HASH_C,
        title: "Stranger.Things.S05E01.MULTi.FRENCH.VF2.1080p",
        bytes: 3_000_000_000,
        seeders: 14,
        peers: 4,
        category: "TV / HD",
        categoryId: [2000000, 2001000],
      },
    ];

    const anime = mapKnabenHits(hits, "anime", "knaben-anime");
    expect(anime).toHaveLength(1);
    expect(anime[0]!.infoHash).toBe(HASH_A);
    expect(anime[0]!.source).toBe("knaben-anime");
    expect(anime[0]!.seeders).toBe(173);

    const movies = mapKnabenHits(hits, "movies", "knaben-movies");
    expect(movies).toHaveLength(1);
    expect(movies[0]!.infoHash).toBe(HASH_B);
    expect(movies[0]!.magnet).toContain("custom.tracker");
    expect(movies[0]!.magnet).toContain("opentrackr");

    // Movies with [2000000, 3001000] must not leak into TV
    const tv = mapKnabenHits(hits, "tv", "knaben-tv");
    expect(tv).toHaveLength(1);
    expect(tv[0]!.infoHash).toBe(HASH_C);
  });

  it("drops rows without valid 40-char hex infohash", () => {
    const out = mapKnabenHits(
      [{ hash: "bad-hash", title: "Broken", category: "Anime" }],
      "anime",
      "knaben-anime",
    );
    expect(out).toEqual([]);
  });
});
