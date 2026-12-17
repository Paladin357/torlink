import { describe, expect, it, vi } from "vitest";
import { StoreContext } from "../store";
import { fakeQueue, makeTestStore, renderUI } from "../testHarness";
import { Seeding } from "./Seeding";
import type { HistoryItem } from "../../download/history";
import type { SeedItem } from "../../download/types";

const history: HistoryItem[] = Array.from({ length: 30 }, (_, i) => ({
  id: `h${i}`,
  name: `zz${String(i).padStart(2, "0")}`,
  source: "eztv",
  sizeBytes: 1e9,
  magnet: `magnet:?xt=urn:btih:h${i}`,
  dir: "C:/dl",
  completedAt: 1_760_000_000_000,
}));

const seeding: SeedItem[] = history
  .slice(0, 3)
  .map((h) => ({ ...h, status: "seeding", uploadSpeed: 1.2e6, uploaded: 4.5e9, peers: 4 }));

describe("Seeding rows", () => {
  // The summary above the list wraps to one, two or three lines as the panel
  // narrows. Whatever it takes, the rows under it must be an unbroken run that
  // ends on the panel's last line: none dropped, and no line left empty.
  it("fill the panel with an unbroken run at every width", async () => {
    for (const seeds of [[], seeding])
      for (let contentWidth = 44; contentWidth <= 92; contentWidth++) {
        const queue = Object.assign(fakeQueue([], history, seeds), { seedingCount: seeds.length });
        const u = renderUI(
          <StoreContext.Provider value={makeTestStore({ queue, section: "seeding", contentWidth, listRows: 14 })}>
            <Seeding />
          </StoreContext.Provider>,
          { cols: contentWidth, rows: 40 },
        );
        await vi.waitFor(() => expect(u.frame()).toContain("zz00"));
        const lines = u.frame().split("\n");
        const drawn = lines.flatMap((l) => l.match(/zz(\d\d)/)?.[1] ?? []).map(Number);
        const where = `${seeds.length} seeding, width ${contentWidth}`;
        expect(drawn, where).toEqual(drawn.map((_, i) => i));
        expect(lines[lines.findIndex((l) => l.includes("\u2570")) - 1], where).toMatch(/zz\d\d/);
        u.unmount();
      }
  }, 30_000);

  it("shows the Added date column with relative completion time when wide enough", async () => {
    const recentHistory: HistoryItem[] = [
      {
        id: "h-recent",
        name: "Episode.01.mkv",
        source: "nyaa",
        sizeBytes: 1e9,
        magnet: "magnet:?xt=urn:btih:hrecent",
        dir: "C:/dl",
        completedAt: Date.now() - 2 * 3_600_000,
      },
    ];
    const queue = fakeQueue([], recentHistory, []);
    const u = renderUI(
      <StoreContext.Provider
        value={makeTestStore({ queue, section: "seeding", contentWidth: 102, cols: 120, listRows: 14 })}
      >
        <Seeding />
      </StoreContext.Provider>,
      { cols: 120, rows: 40 },
    );
    await vi.waitFor(() => expect(u.frame()).toContain("Episode.01.mkv"));
    expect(u.frame()).toContain("Added");
    expect(u.frame()).toContain("2hr ago");
    u.unmount();
  });
});
