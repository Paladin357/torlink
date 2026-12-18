import { useEffect, useState } from "react";
import { Text } from "ink";
import { COLOR, RULE, lerpHex } from "../theme";
import { SHEEN_PEAK, SHEEN_TICK_MS, sheenCenter, sheenIntensity, sheenPeriod } from "../sheen";

const DEEP = "#7c5cd6";
const MIN_VISIBLE_SEGMENT_FILL = 0.02;

interface Run {
  color: string;
  text: string;
}

function ramp(t: number, deep: string, mid: string, bright: string): string {
  return t <= 0.5 ? lerpHex(deep, mid, t / 0.5) : lerpHex(mid, bright, (t - 0.5) / 0.5);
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

function paintRuns(runs: readonly Run[]) {
  return runs.map((r, i) => (
    <Text key={i} color={r.color}>
      {r.text}
    </Text>
  ));
}

function fillFlagsForSegments(segments: readonly number[], width: number): boolean[] {
  const filled = new Array<boolean>(width).fill(false);
  const count = segments.length;
  if (count === 0 || width <= 0) return filled;

  if (count <= width) {
    for (let s = 0; s < count; s++) {
      const colStart = Math.floor((s * width) / count);
      const colEnd = Math.floor(((s + 1) * width) / count) - 1;
      const span = Math.max(1, colEnd - colStart + 1);
      const fill = Math.max(0, Math.min(1, segments[s] ?? 0));

      let cellsToFill = 0;
      if (fill >= 0.999) {
        cellsToFill = span;
      } else if (fill >= MIN_VISIBLE_SEGMENT_FILL) {
        cellsToFill =
          span === 1 ? 0 : Math.min(span - 1, Math.max(1, Math.floor(fill * span)));
      }

      for (let j = 0; j < cellsToFill; j++) {
        filled[colStart + j] = true;
      }
    }
    return filled;
  }

  for (let i = 0; i < width; i++) {
    const lo = Math.floor((i * count) / width);
    const hi = Math.max(lo + 1, Math.floor(((i + 1) * count) / width));
    let sum = 0;
    for (let s = lo; s < hi; s++) sum += Math.max(0, Math.min(1, segments[s] ?? 0));
    const avg = sum / (hi - lo);
    filled[i] = avg >= 0.5;
  }
  return filled;
}

function buildSegmentedRuns(
  segments: readonly number[],
  width: number,
  color: string,
  animate: boolean,
  center: number,
): Run[] {
  const flags = fillFlagsForSegments(segments, width);
  const denom = Math.max(1, width - 1);
  const out: Run[] = [];

  for (let i = 0; i < width; i++) {
    const isFilled = flags[i]!;
    const ch = isFilled ? "█" : "░";
    const cellColor = isFilled ? baseCellColor(i, denom, color, animate, center) : RULE;
    const prev = out[out.length - 1];
    if (prev && prev.color === cellColor && prev.text[0] === ch) prev.text += ch;
    else out.push({ color: cellColor, text: ch });
  }
  return out;
}

export function ProgressBar({
  pct,
  width,
  color = COLOR.accent,
  animate = false,
  segments,
}: {
  pct: number;
  width: number;
  color?: string;
  animate?: boolean;
  segments?: readonly number[];
  activeSegments?: readonly boolean[];
}) {
  const clamped = Math.max(0, Math.min(100, pct));
  const filled =
    clamped >= 100
      ? width
      : clamped <= 0
        ? 0
        : Math.min(Math.max(0, width - 1), Math.round((clamped / 100) * width));
  const empty = Math.max(0, width - Math.max(0, filled));
  const denom = Math.max(1, width - 1);

  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!animate) return;
    const timer = setInterval(() => setTick((v) => v + 1), SHEEN_TICK_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [animate]);

  const center = animate ? sheenCenter(tick, sheenPeriod(width)) : -99;

  if (segments && segments.length > 0 && width > 0) {
    return <Text>{paintRuns(buildSegmentedRuns(segments, width, color, animate, center))}</Text>;
  }

  const track = empty > 0 ? <Text color={RULE}>{"░".repeat(empty)}</Text> : null;

  if (filled <= 0) return <Text>{track}</Text>;

  const runs: Run[] = [];
  for (let i = 0; i < filled; i++) {
    const c = baseCellColor(i, denom, color, animate, center);
    const prev = runs[runs.length - 1];
    if (prev && prev.color === c) prev.text += "█";
    else runs.push({ color: c, text: "█" });
  }

  return (
    <Text>
      {paintRuns(runs)}
      {track}
    </Text>
  );
}
