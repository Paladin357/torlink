import { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import { useStore, useQueueItems, useQueueHistory, type DownloadFocus } from "../store";
import { Panel } from "./Panel";
import { ProgressBar } from "./ProgressBar";
import { pageStep, wrapStep, windowStart } from "../move";
import { COLOR, GUTTER, ICON, sourceStyle } from "../theme";
import {
  cleanText,
  formatBytes,
  formatBytesPerSec,
  formatEtaShort,
  formatRelative,
  truncate,
} from "../../util/format";
import type { QueueItem } from "../../download/types";
import type { HistoryItem } from "../../download/history";

const ROWS_PER_ACTIVE = 2;
const MARK = 2;

const PAUSED = "#7c7785";

function statusColor(status: QueueItem["status"]): string {
  if (status === "failed") return COLOR.bad;
  if (status === "paused" || status === "queued") return PAUSED;
  return COLOR.accent;
}

function statusIcon(status: QueueItem["status"]): string {
  if (status === "failed") return ICON.error;
  if (status === "paused") return ICON.pause;
  if (status === "queued") return ICON.pending;
  return ICON.down;
}

function rightStats(it: QueueItem): string {
  if (it.status === "downloading") {
    // A private torrent its tracker turned down has nobody else to ask for
    // peers, so the reason takes the place of numbers that will not come.
    if (it.trackerError && it.peers === 0) return `${it.progress}%  ${it.trackerError}`;
    const speed = formatBytesPerSec(it.speed) || "…";
    const eta = it.eta ? `  ${formatEtaShort(it.eta)}` : "";
    if (it.parts !== undefined) {
      const activeP = it.activeParts ?? it.parts;
      const steals = it.steals && it.steals > 0 ? `  ${it.steals}st` : "";
      return `${it.progress}%  ${speed}  ${activeP}/${it.parts}p${steals}${eta}`;
    }
    return `${it.progress}%  ${speed}  ${ICON.peer}${it.peers}${eta}`;
  }
  if (it.status === "paused") return `paused  ${it.progress}%`;
  if (it.status === "queued") return `queued  ${it.progress}%`;
  return truncate(it.error || "failed", 28);
}

export function Downloads() {
  const {
    queue,
    liveFetches,
    region,
    contentWidth,
    listRows,
    startDownload,
    openDownloadFolder,
    setDownloadFocus,
    exportTorrent,
  } = useStore();
  const queueItems = useQueueItems(queue);
  const active = liveFetches && liveFetches.length > 0 ? [...liveFetches, ...queueItems] : queueItems;
  const recent = useQueueHistory(queue);
  const focused = region === "content";

  const total = active.length + recent.length;
  const [cursor, setCursor] = useState(0);
  const clamped = Math.min(cursor, Math.max(0, total - 1));
  const inActive = clamped < active.length;
  const recentCursor = clamped - active.length;

  // Rows a page key moves by: set once the layout below knows how many of the
  // cursor's section fit, and read when a key arrives, after this render.
  let page = 1;

  useInput(
    (input, key) => {
      const paged = pageStep(key, clamped, total, page);
      if (paged !== undefined) setCursor(paged);
      else if (key.upArrow || input === "k") setCursor(wrapStep(clamped, -1, total));
      else if (key.downArrow || input === "j") setCursor(wrapStep(clamped, 1, total));
      else if (input === "f") queue.retryFailed();
      else if (input === "a") queue.startAll();
      else if (input === "A") queue.pauseAll();
      else if (input === "e") {
        const dir = inActive ? active[clamped]?.dir : recent[recentCursor]?.dir;
        if (dir) openDownloadFolder(dir);
      } else if (input === "s") {
        const item = inActive ? active[clamped] : recent[recentCursor];
        if (item) exportTorrent({ id: item.id, name: item.name });
      } else if (inActive) {
        const it = active[clamped];
        if (!it || it.isHttp) return;
        if (input === "c") queue.cancel(it.id);
        else if (input === "p") queue.togglePause(it.id);
        else if ((input === "r" || key.return) && (it.status === "queued" || it.status === "paused")) {
          queue.startNow(it.id);
        }
      } else {
        const h = recent[recentCursor];
        if (!h) return;
        if (key.return || input === "d")
          startDownload({
            id: h.id,
            name: h.name,
            magnet: h.magnet,
            source: h.source,
            sizeBytes: h.sizeBytes,
          });
        else if (input === "c") queue.removeHistory(h.id);
        // Clear-all lives here, not at the top of the chain, so it can only
        // fire while the cursor is actually on the recent list.
        else if (input === "C") queue.clearHistory();
      }
    },
    { isActive: focused && total > 0 },
  );

  let focusKind: DownloadFocus | null = null;
  if (focused && total > 0) {
    if (!inActive) focusKind = "recent";
    else {
      const st = active[clamped]?.status;
      if (st === "downloading" || st === "queued" || st === "paused" || st === "failed") {
        focusKind = st;
      }
    }
  }
  useEffect(() => {
    setDownloadFocus(focusKind);
    return () => setDownloadFocus(null);
  }, [focusKind, setDownloadFocus]);

  const panelH = Math.max(5, listRows - 1);

  if (total === 0) {
    return (
      <Panel title="downloads" width={contentWidth} focused={focused} height={panelH}>
        <Text dimColor>No downloads yet. Find something and press d to grab it.</Text>
      </Panel>
    );
  }

  const hasActive = active.length > 0;
  const hasRecent = recent.length > 0;
  const headerRows = hasRecent ? 1 : 0;
  const ceiling = Math.max(1, panelH - 1);

  let gapRows = hasActive && hasRecent ? 1 : 0;
  let maxActive = 0;
  let maxRecent = 0;
  if (!hasRecent) {
    maxActive = Math.max(1, Math.floor(ceiling / ROWS_PER_ACTIVE));
  } else if (!hasActive) {
    maxRecent = Math.max(1, ceiling - headerRows);
  } else {
    let budget = ceiling - headerRows - gapRows;
    if (budget < ROWS_PER_ACTIVE + 1) {
      gapRows = 0;
      budget = ceiling - headerRows;
    }
    const activeRowCap = Math.max(ROWS_PER_ACTIVE, Math.floor(budget * 0.55));
    maxActive = Math.min(active.length, Math.max(1, Math.floor(activeRowCap / ROWS_PER_ACTIVE)));
    maxRecent = Math.max(1, budget - maxActive * ROWS_PER_ACTIVE);
  }

  page = Math.max(1, (inActive ? maxActive : maxRecent) - 1);
  const activeStart = windowStart(inActive ? clamped : 0, active.length, maxActive);
  const activeVisible = active.slice(activeStart, activeStart + maxActive);
  const recentStart = windowStart(inActive ? 0 : recentCursor, recent.length, maxRecent);
  const recentVisible = recent.slice(recentStart, recentStart + maxRecent);

  const inner = contentWidth - 4;
  const gap = 2;
  const barW = Math.max(10, Math.min(30, Math.floor(inner * 0.4)));
  const statsW = Math.max(6, inner - MARK - GUTTER - barW - gap);

  const totalSpeed = active.reduce((sum, it) => sum + (it.status === "downloading" ? it.speed : 0), 0);
  const speedText = totalSpeed > 0 ? ` · ${formatBytesPerSec(totalSpeed)}` : "";
  const count = hasActive ? `(${active.length}${speedText})` : undefined;

  return (
    <Panel title="downloads" width={contentWidth} focused={focused} count={count} height={panelH}>
      {activeVisible.map((it, i) => {
        const here = activeStart + i === clamped && focused && inActive;
        const sc = statusColor(it.status);
        const ss = sourceStyle(it.source);
        return (
          <Box key={it.id} flexDirection="column">
            <Box>
              <Box width={MARK} flexShrink={0}>
                <Text color={COLOR.accent} bold>
                  {here ? ICON.pointer : ""}
                </Text>
              </Box>
              <Box width={GUTTER} flexShrink={0}>
                <Text color={sc}>{statusIcon(it.status)}</Text>
              </Box>
              <Box flexGrow={1} minWidth={0}>
                <Text
                  wrap="truncate-end"
                  bold={here}
                  color={here ? COLOR.accent : undefined}
                  dimColor={!here}
                >
                  {cleanText(it.name)}
                </Text>
              </Box>
              <Box width={10} flexShrink={0} marginLeft={1} justifyContent="flex-end">
                <Text
                  dimColor={!here}
                  bold={here}
                >{it.totalBytes > 0 ? formatBytes(it.totalBytes) : "-"}
                </Text>
              </Box>
              <Box width={4} flexShrink={0} marginLeft={1} justifyContent="flex-end">
                <Text
                  color={it.isHttp ? COLOR.bright : it.source ? ss.color : undefined}
                  dimColor={(!it.source && !it.isHttp) || !here}
                  bold={here}
                >{it.isHttp ? "HTTP" : it.source ? ss.tag : "mag"}
                </Text>
              </Box>
            </Box>
            <Box>
              <Box width={MARK + GUTTER} flexShrink={0} />
              <ProgressBar
                pct={it.progress}
                width={barW}
                color={sc}
                animate={it.status === "downloading"}
                segments={it.segments}
                activeSegments={it.activeSegments}
              />
              <Box marginLeft={gap} flexShrink={0}>
                <Text dimColor>{truncate(rightStats(it), statsW)}</Text>
              </Box>
            </Box>
          </Box>
        );
      })}

      {hasRecent ? (
        <Box marginTop={gapRows ? 1 : 0}>
          <Text dimColor>{`Recently downloaded${recent.length > 1 ? `  (${recent.length})` : ""}`}</Text>
        </Box>
      ) : null}

      {recentVisible.map((h: HistoryItem, i) => {
        const here = recentStart + i === recentCursor && focused && !inActive;
        const ss = sourceStyle(h.source);
        const when = formatRelative(h.completedAt / 1000);
        return (
          <Box key={h.id}>
            <Box width={MARK} flexShrink={0}>
              <Text color={COLOR.accent} bold>
                {here ? ICON.pointer : ""}
              </Text>
            </Box>
            <Box width={GUTTER} flexShrink={0}>
              <Text color={COLOR.good} dimColor={!here}>
                {ICON.done}
              </Text>
            </Box>
            <Box flexGrow={1} minWidth={0}>
              <Text
                wrap="truncate-end"
                bold={here}
                color={here ? COLOR.accent : undefined}
                dimColor={!here}
              >
                {cleanText(h.name)}
              </Text>
            </Box>
            <Box width={10} flexShrink={0} marginLeft={1} justifyContent="flex-end">
              <Text
                dimColor={!here}
                bold={here}
              >{h.sizeBytes > 0 ? formatBytes(h.sizeBytes) : "-"}
              </Text>
            </Box>
            <Box width={12} flexShrink={0} marginLeft={1} justifyContent="flex-end">
              <Text
                dimColor={!here}
                bold={here}
              >{when || "-"}
              </Text>
            </Box>
            <Box width={4} flexShrink={0} marginLeft={1} justifyContent="flex-end">
              <Text
                color={h.source ? ss.color : undefined}
                dimColor={!h.source || !here}
                bold={here}
              >{h.source ? ss.tag : "mag"}
              </Text>
            </Box>
          </Box>
        );
      })}
    </Panel>
  );
}
