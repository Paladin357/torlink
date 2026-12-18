import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreContext } from "../store";
import { fakeQueue, makeTestStore, renderUI, type RenderedUI } from "../testHarness";
import { Downloads } from "./Downloads";
import type { QueueItem } from "../../download/types";
import type { HistoryItem } from "../../download/history";

const NOW_MS = 1_760_000_000_000;

const activeItem = (id: string, name: string): QueueItem => ({
  id,
  name,
  source: "yts",
  magnet: `magnet:?xt=urn:btih:${id}`,
  dir: "C:/dl",
  status: "downloading",
  progress: 40,
  totalBytes: 2e9,
  downloadedBytes: 8e8,
  speed: 5e6,
  peers: 12,
  eta: 240,
  addedAt: NOW_MS,
});

const recentItem = (id: string, name: string): HistoryItem => ({
  id,
  name,
  source: "eztv",
  sizeBytes: 1.5e9,
  magnet: `magnet:?xt=urn:btih:${id}`,
  dir: "C:/dl",
  completedAt: NOW_MS,
});

const ACTIVE = [activeItem("q1", "fedora workstation 42 iso")];
const RECENT = [
  recentItem("h1", "ubuntu 24.04 desktop iso"),
  recentItem("h2", "debian 12 netinst iso"),
  recentItem("h3", "arch linux 2026.07 iso"),
];

let ui: RenderedUI | null = null;
afterEach(() => {
  ui?.unmount();
  ui = null;
});

function mount(items: QueueItem[] = ACTIVE, history: HistoryItem[] = RECENT): RenderedUI {
  ui = renderUI(
    <StoreContext.Provider
      value={makeTestStore({ queue: fakeQueue(items, history), section: "downloads" })}
    >
      <Downloads />
    </StoreContext.Provider>,
  );
  return ui;
}

const lineWith = (u: RenderedUI, needle: string): string =>
  u.frame().split("\n").find((l) => l.includes(needle)) ?? "";

// Two immediate press() calls can coalesce into one input chunk, which Ink
// delivers as a single unmatched keypress; settle between no-op keys instead.
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 25));

describe("Downloads clear/remove keys", () => {
  it("c removes only the selected recent entry", async () => {
    const u = mount();
    await vi.waitFor(() => expect(u.frame()).toContain("Recently downloaded  (3)"));
    u.press("j");
    await vi.waitFor(() => expect(lineWith(u, "ubuntu 24.04")).toContain("❯"));

    u.press("c");
    await vi.waitFor(() => expect(u.frame()).toContain("Recently downloaded  (2)"));
    expect(u.frame()).not.toContain("ubuntu 24.04");
    expect(u.frame()).toContain("debian 12");
    expect(u.frame()).toContain("arch linux");
  });

  it("shift+c clears all recent entries from recent focus", async () => {
    const u = mount();
    await vi.waitFor(() => expect(u.frame()).toContain("Recently downloaded  (3)"));
    u.press("j");
    await vi.waitFor(() => expect(lineWith(u, "ubuntu 24.04")).toContain("❯"));

    u.press("C");
    await vi.waitFor(() => expect(u.frame()).not.toContain("Recently downloaded"));
    expect(u.frame()).toContain("fedora workstation");
    expect(u.frame()).not.toContain("ubuntu 24.04");
  });

  it("shift+c does nothing while an active download is focused", async () => {
    const u = mount();
    await vi.waitFor(() => expect(u.frame()).toContain("Recently downloaded  (3)"));

    u.press("C");
    await tick();
    u.press("x");
    await tick();
    // Navigation still works afterwards, and the history is untouched.
    u.press("j");
    await vi.waitFor(() => expect(lineWith(u, "ubuntu 24.04")).toContain("❯"));
    expect(u.frame()).toContain("Recently downloaded  (3)");
  });

  it("x is no longer bound anywhere in the panel", async () => {
    const u = mount();
    await vi.waitFor(() => expect(u.frame()).toContain("Recently downloaded  (3)"));
    u.press("j");
    await vi.waitFor(() => expect(lineWith(u, "ubuntu 24.04")).toContain("❯"));

    u.press("x");
    await tick();
    u.press("j");
    await vi.waitFor(() => expect(lineWith(u, "debian 12")).toContain("❯"));
    expect(u.frame()).toContain("Recently downloaded  (3)");
  });
});

describe("Downloads queued rows", () => {
  it("renders a waiting item as queued, not failed", async () => {
    const queued: QueueItem = {
      ...activeItem("q2", "kubuntu 25.10 iso"),
      status: "queued",
      progress: 0,
      downloadedBytes: 0,
      speed: 0,
      peers: 0,
      eta: undefined,
    };
    const u = mount([queued], []);
    await vi.waitFor(() => expect(u.frame()).toContain("kubuntu 25.10"));
    expect(u.frame()).toContain("queued  0%");
    expect(u.frame()).not.toContain("failed");
    expect(lineWith(u, "kubuntu 25.10")).toContain("·");
  });
});

describe("Downloads and a private torrent its tracker turned down", () => {
  it("shows what the tracker said in place of numbers that will not come", async () => {
    const refused: QueueItem = {
      ...activeItem("q9", "closed release"),
      speed: 0,
      peers: 0,
      eta: undefined,
      private: true,
      trackerError: "tracker returned 403",
    };
    const u = mount([refused, activeItem("q1", "fedora workstation 42 iso")], []);
    // The numbers sit on the line under the name.
    await vi.waitFor(() => expect(lineWith(u, "tracker returned 403")).toContain("40%"));
    expect(u.frame().split("tracker returned").length).toBe(2);
  });

  it("r starts a queued item, a starts all, and A pauses all", async () => {
    const queued: QueueItem = {
      ...activeItem("q2", "kubuntu 25.10 iso"),
      status: "queued",
      progress: 0,
      downloadedBytes: 0,
      speed: 0,
      peers: 0,
      eta: undefined,
    };
    const q = fakeQueue([queued], []);
    const startNow = vi.spyOn(q, "startNow");
    const startAll = vi.spyOn(q, "startAll");
    const pauseAll = vi.spyOn(q, "pauseAll");
    ui = renderUI(
      <StoreContext.Provider value={makeTestStore({ queue: q, section: "downloads" })}>
        <Downloads />
      </StoreContext.Provider>,
    );
    await vi.waitFor(() => expect(ui!.frame()).toContain("kubuntu 25.10"));

    ui!.press("r");
    await vi.waitFor(() => expect(startNow).toHaveBeenCalledWith("q2"));
    ui!.press("a");
    await vi.waitFor(() => expect(startAll).toHaveBeenCalledTimes(1));
    ui!.press("A");
    await vi.waitFor(() => expect(pauseAll).toHaveBeenCalledTimes(1));
  });
});

describe("Downloads page keys", () => {
  it("End and Home jump to the last and first row, and a page stops at the end", async () => {
    const u = mount();
    await vi.waitFor(() => expect(u.frame()).toContain("Recently downloaded  (3)"));
    u.press("\u001b[F"); // End
    await vi.waitFor(() => expect(lineWith(u, "arch linux")).toContain("❯"));

    u.press("\u001b[6~"); // PgDn on the last row has nowhere to go, and does not wrap
    await tick();
    expect(lineWith(u, "arch linux")).toContain("❯");

    u.press("\u001b[5~"); // PgUp
    await vi.waitFor(() => expect(lineWith(u, "arch linux")).not.toContain("❯"));

    u.press("\u001b[H"); // Home
    await vi.waitFor(() => expect(lineWith(u, "fedora workstation")).toContain("❯"));
  });
});

describe("Downloads segmented multi-part bar", () => {
  it("renders segmented charging bars using original █/░ blocks without premature completion", async () => {
    const httpFetch: QueueItem = {
      id: "http:abc123",
      name: "ubuntu-24.04-desktop.iso",
      magnet: "https://releases.ubuntu.com/24.04/ubuntu.iso",
      dir: "C:/dl",
      status: "downloading",
      progress: 50,
      totalBytes: 5_000_000_000,
      downloadedBytes: 2_500_000_000,
      speed: 24_000_000,
      peers: 10,
      parts: 10,
      activeParts: 10,
      steals: 2,
      eta: 104,
      isHttp: true,
      addedAt: NOW_MS,
      segments: [1, 0, 0.5, 1, 0.25, 0.75, 0, 1, 0.4, 0.99],
    };

    ui = renderUI(
      <StoreContext.Provider
        value={makeTestStore({
          queue: fakeQueue([], []),
          section: "downloads",
          liveFetches: [httpFetch],
        })}
      >
        <Downloads />
      </StoreContext.Provider>,
    );

    await vi.waitFor(() => expect(ui!.frame()).toContain("ubuntu-24.04-desktop.iso"));
    const statsRow = lineWith(ui, "10/10p");
    expect(statsRow).toContain("50%");
    expect(statsRow).toContain("2st");
    // Original █ and ░ glyphs only — no ▓/▒ noise, and still shows empty slots until segments reach 100%.
    expect(statsRow).not.toMatch(/[▓▒]/);
    expect(statsRow).toMatch(/█+░+█+/);
    expect(lineWith(ui, "ubuntu-24.04-desktop.iso")).toContain("HTTP");

    // Never looks 100% full when any segment is still < 1.0.
    ui.unmount();
    const almostDone: QueueItem = {
      ...httpFetch,
      progress: 95,
      segments: Array(10).fill(0.95),
    };
    ui = renderUI(
      <StoreContext.Provider
        value={makeTestStore({
          queue: fakeQueue([], []),
          section: "downloads",
          liveFetches: [almostDone],
        })}
      >
        <Downloads />
      </StoreContext.Provider>,
    );
    await vi.waitFor(() => expect(lineWith(ui!, "95%")).toContain("░"));

    // Only solid █ across all segments once every segment reaches 100%.
    ui.unmount();
    const completed: QueueItem = {
      ...httpFetch,
      progress: 100,
      segments: Array(10).fill(1),
    };
    ui = renderUI(
      <StoreContext.Provider
        value={makeTestStore({
          queue: fakeQueue([], []),
          section: "downloads",
          liveFetches: [completed],
        })}
      >
        <Downloads />
      </StoreContext.Provider>,
    );
    await vi.waitFor(() => expect(lineWith(ui!, "100%")).toContain("█"));
    expect(lineWith(ui, "100%")).not.toContain("░");
  });
});
