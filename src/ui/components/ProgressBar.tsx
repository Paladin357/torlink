import { useEffect, useState } from "react";
import { Text } from "ink";
import { COLOR, RULE, lerpHex } from "../theme";
import { SHEEN_PEAK, SHEEN_TICK_MS, sheenCenter, sheenIntensity, sheenPeriod } from "../sheen";

const DEEP = "#7c5cd6";

interface Run {
  color: string;
  text: string;
}

interface BarCell {
  ch: "█" | "▓" | "▒" | "░";
  color: string;
}

function ramp(t: number, deep: string, mid: string, bright: string): string {
  return t <= 0.5 ? lerpHex(deep, mid, t / 0.5) : lerpHex(mid, bright, (t - 0.5) / 0.5);
}

function groupRuns(cells: readonly BarCell[]): Run[] {
  const out: Run[] = [];
  for (const c of cells) {
    const prev = out[out.length - 1];
    if (prev && prev.color === c.color) prev.text += c.ch;
    else out.push({ color: c.color, text: c.ch });
  }
  return out;
}

function paint(rs: Run[]) {
  return rs.map((r, i) => (
    <Text key={i} color={r.color}>
      {r.text}
    </Text>
  ));
}

function baseCellColor(
  idx: number,
  denom: number,
  color: string,
  animate: boolean,
  center: number,
): string {
  const deep = animate ? DEEP : lerpHex(color, "#000000", 0.3);
  const mid = animate ? COLOR.accent : color;
  const bright = animate ? COLOR.bright : lerpHex(color, COLOR.text, 0.35);
  let c = ramp(idx / denom, deep, mid, bright);
  if (animate) {
    const intensity = sheenIntensity(idx, center);
    if (intensity > 0) c = lerpHex(c, SHEEN_PEAK, intensity);
  }
  return c;
}

function renderSegmentedCells(
  segments: readonly number[],
  activeSegments: readonly boolean[] | undefined,
  width: number,
  color: string,
  animate: boolean,
  tick: number,
): BarCell[] {
  const count = segments.length;
  const denom = Math.max(1, width - 1);
  const center = animate ? sheenCenter(tick, sheenPeriod(width)) : -99;
  const pulse = animate && Math.floor(tick / 5) % 2 === 0;
  const headColor = animate
    ? pulse
      ? SHEEN_PEAK
      : COLOR.bright
    : lerpHex(color, COLOR.text, 0.25);

  const cells: BarCell[] = new Array<BarCell>(width);

  if (count <= width) {
    for (let s = 0; s < count; s++) {
      const colStart = Math.floor((s * width) / count);
      const colEnd = Math.floor(((s + 1) * width) / count) - 1;
      const span = Math.max(1, colEnd - colStart + 1);
      const fill = Math.max(0, Math.min(1, segments[s] ?? 0));
      const local = fill * span;
      const isCharging = Boolean(activeSegments?.[s]) && fill < 1;
      const headCell = Math.min(span - 1, Math.floor(local));

      for (let j = 0; j < span; j++) {
        const idx = colStart + j;
        const cellFill = Math.max(0, Math.min(1, local - j));
        if (cellFill >= 0.99) {
          cells[idx] = { ch: "█", color: baseCellColor(idx, denom, color, animate, center) };
        } else if (cellFill >= 0.66) {
          cells[idx] = { ch: "▓", color: headColor };
        } else if (cellFill >= 0.33) {
          cells[idx] = { ch: "▒", color: headColor };
        } else if (cellFill > 0 || (isCharging && j === headCell)) {
          cells[idx] = { ch: isCharging ? "▒" : "░", color: headColor };
        } else {
          cells[idx] = { ch: "░", color: RULE };
        }
      }
    }
    return cells;
  }

  for (let i = 0; i < width; i++) {
    const lo = Math.floor((i * count) / width);
    const hi = Math.max(lo + 1, Math.floor(((i + 1) * count) / width));
    let sum = 0;
    let isCharging = false;
    for (let s = lo; s < hi; s++) {
      sum += Math.max(0, Math.min(1, segments[s] ?? 0));
      if (activeSegments?.[s]) isCharging = true;
    }
    const avg = sum / (hi - lo);
    if (avg >= 0.99) {
      cells[i] = { ch: "█", color: baseCellColor(i, denom, color, animate, center) };
    } else if (avg >= 0.66) {
      cells[i] = { ch: "▓", color: headColor };
    } else if (avg >= 0.33) {
      cells[i] = { ch: "▒", color: headColor };
    } else if (avg > 0 || isCharging) {
      cells[i] = { ch: isCharging ? "▒" : "░", color: headColor };
    } else {
      cells[i] = { ch: "░", color: RULE };
    }
  }
  return cells;
}

export function ProgressBar({
  pct,
  width,
  color = COLOR.accent,
  animate = false,
  segments,
  activeSegments,
}: {
  pct: number;
  width: number;
  color?: string;
  animate?: boolean;
  segments?: readonly number[];
  activeSegments?: readonly boolean[];
}) {
  const clamped = Math.max(0, Math.min(100, pct));
  const filled = Math.round((clamped / 100) * width);
  const empty = Math.max(0, width - filled);
  const denom = Math.max(1, width - 1);

  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!animate) return;
    const timer = setInterval(() => setTick((v) => v + 1), SHEEN_TICK_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [animate]);

  if (segments && segments.length > 0 && clamped < 100 && width > 0) {
    const cells = renderSegmentedCells(segments, activeSegments, width, color, animate, tick);
    return <Text>{paint(groupRuns(cells))}</Text>;
  }

  const track = empty > 0 ? <Text color={RULE}>{"░".repeat(empty)}</Text> : null;

  if (filled === 0) return <Text>{track}</Text>;

  const center = animate ? sheenCenter(tick, sheenPeriod(width)) : -99;
  const cells: BarCell[] = Array.from({ length: filled }, (_, i) => ({
    ch: "█",
    color: baseCellColor(i, denom, color, animate, center),
  }));

  return (
    <Text>
      {paint(groupRuns(cells))}
      {track}
    </Text>
  );
}
