import { describe, expect, it } from "vitest";
import {
  mergeIntervals,
  splitIntervalsForParts,
  stealTailSegment,
  type ActiveSegmentState,
} from "./planner";

describe("mergeIntervals", () => {
  it("sorts, drops invalid intervals, and coalesces adjacent/overlapping ranges", () => {
    expect(
      mergeIntervals([
        { start: 500, end: 999 },
        { start: 0, end: 299 },
        { start: 250, end: 499 },
        { start: 1200, end: 1100 },
      ]),
    ).toEqual([
      { start: 0, end: 999 },
    ]);
  });
});

describe("splitIntervalsForParts", () => {
  it("splits a single range equally across 10 parts when large enough", () => {
    const slices = splitIntervalsForParts([{ start: 0, end: 10 * 1024 * 1024 - 1 }], 10);
    expect(slices).toHaveLength(10);
    expect(slices[0]).toEqual({ start: 0, end: 1024 * 1024 - 1 });
    expect(slices[9]).toEqual({ start: 9 * 1024 * 1024, end: 10 * 1024 * 1024 - 1 });
  });

  it("caps part count when file is small relative to minSliceBytes", () => {
    const slices = splitIntervalsForParts([{ start: 0, end: 400 * 1024 - 1 }], 10, 256 * 1024);
    expect(slices).toEqual([{ start: 0, end: 400 * 1024 - 1 }]);
  });

  it("re-splits leftover resume intervals when increasing --parts", () => {
    const remaining = [
      { start: 0, end: 2 * 1024 * 1024 - 1 },
      { start: 6 * 1024 * 1024, end: 10 * 1024 * 1024 - 1 },
    ];
    const slices = splitIntervalsForParts(remaining, 10, 256 * 1024);
    expect(slices.length).toBeGreaterThanOrEqual(8);
    expect(mergeIntervals(slices)).toEqual(remaining);
  });
});

describe("stealTailSegment", () => {
  it("halves the largest slow active interval in place and leaves zero overlap", () => {
    const now = 10_000;
    const active: ActiveSegmentState[] = [
      {
        id: 1,
        start: 0,
        end: 2_000_000,
        cursor: 1_900_000, // 100 KB left, too small
        speedBps: 500_000,
        lastDataAt: now - 100,
      },
      {
        id: 2,
        start: 2_000_001,
        end: 6_000_000,
        cursor: 2_200_000, // ~3.8 MB left at slow 50 KB/s (ETA ~76s)
        speedBps: 50_000,
        lastDataAt: now - 200,
      },
    ];

    const stolen = stealTailSegment(active, { minStealBytes: 512 * 1024, now });
    expect(stolen).not.toBeNull();
    expect(active[1]!.end + 1).toBe(stolen!.start);
    expect(stolen!.end).toBe(6_000_000);
    expect(stolen!.end - stolen!.start + 1).toBeGreaterThan(1_800_000);
  });

  it("skips stealing from a fast segment about to finish inside the ETA window", () => {
    const now = 10_000;
    const active: ActiveSegmentState[] = [
      {
        id: 1,
        start: 0,
        end: 2_000_000,
        cursor: 1_000_000, // 1 MB remaining, moving at 2 MB/s -> ETA 0.5s
        speedBps: 2_000_000,
        lastDataAt: now - 50,
      },
    ];

    expect(stealTailSegment(active, { minStealBytes: 512 * 1024, minStealEtaSec: 1.5, now })).toBeNull();
  });

  it("steals from a stalled segment even if its remaining bytes are moderate", () => {
    const now = 20_000;
    const active: ActiveSegmentState[] = [
      {
        id: 1,
        start: 0,
        end: 300_000,
        cursor: 100_000, // 200 KB remaining, stalled for 10s
        speedBps: 2_000_000,
        lastDataAt: now - 10_000,
      },
    ];

    const stolen = stealTailSegment(active, {
      minStealBytes: 512 * 1024,
      stallMs: 8_000,
      now,
    });
    expect(stolen).toEqual({ start: 200_000, end: 300_000 });
    expect(active[0]!.end).toBe(199_999);
  });
});
