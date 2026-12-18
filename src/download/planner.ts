export interface ByteInterval {
  start: number;
  end: number; // inclusive
}

export interface ActiveSegmentState {
  id: number;
  start: number;
  end: number;
  cursor: number; // next unclaimed/unwritten byte (start <= cursor <= end + 1)
  speedBps: number;
  lastDataAt: number;
}

export interface StealOptions {
  minStealBytes?: number;
  minStealEtaSec?: number;
  stallMs?: number;
  now?: number;
}

export const DEFAULT_MIN_SPLIT_BYTES = 256 * 1024;
export const DEFAULT_MIN_STEAL_BYTES = 512 * 1024;
export const DEFAULT_MIN_STEAL_ETA_SEC = 1.5;
export const DEFAULT_STALL_MS = 8_000;

/**
 * Merges overlapping or adjacent inclusive byte intervals in ascending order.
 */
export function mergeIntervals(intervals: readonly ByteInterval[]): ByteInterval[] {
  const valid = intervals
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end >= iv.start)
    .map((iv) => ({ start: Math.floor(iv.start), end: Math.floor(iv.end) }))
    .sort((a, b) => a.start - b.start);

  const merged: ByteInterval[] = [];
  for (const iv of valid) {
    const prev = merged[merged.length - 1];
    if (prev && iv.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, iv.end);
    } else {
      merged.push(iv);
    }
  }
  return merged;
}

/**
 * Splits remaining byte intervals across up to `parts` worker segments, matching
 * MDM's planner (equal initial splits, and re-splitting tails on resume even if
 * `--parts` increased).
 */
export function splitIntervalsForParts(
  intervals: readonly ByteInterval[],
  parts: number,
  minSliceBytes: number = DEFAULT_MIN_SPLIT_BYTES,
): ByteInterval[] {
  const clean = mergeIntervals(intervals);
  const totalBytes = clean.reduce((sum, iv) => sum + (iv.end - iv.start + 1), 0);
  if (totalBytes <= 0 || clean.length === 0) return [];

  const maxWorkersBySize = Math.max(1, Math.floor(totalBytes / Math.max(1, minSliceBytes)));
  const targetCount = Math.min(Math.max(1, Math.floor(parts)), maxWorkersBySize);
  const sliceTarget = Math.max(1, Math.ceil(totalBytes / targetCount));

  if (clean.length >= targetCount) {
    return clean;
  }

  const out: ByteInterval[] = [];
  for (const iv of clean) {
    const len = iv.end - iv.start + 1;
    if (len < sliceTarget * 1.5 && out.length + clean.length >= targetCount) {
      out.push(iv);
      continue;
    }
    const wantForThis = Math.max(1, Math.round((len / totalBytes) * targetCount));
    const chunks = Math.min(wantForThis, Math.max(1, Math.floor(len / Math.max(1, minSliceBytes))));
    if (chunks <= 1) {
      out.push(iv);
      continue;
    }
    const step = Math.ceil(len / chunks);
    let pos = iv.start;
    while (pos <= iv.end) {
      const end = Math.min(iv.end, pos + step - 1);
      out.push({ start: pos, end });
      pos = end + 1;
    }
  }
  return out;
}

/**
 * Picks the largest remaining active segment and halves `[cursor, end]` in place
 * (`donor.end = split - 1`, returning `{ start: split, end: oldEnd }`) to
 * eliminate slow-connection "straggler tails".
 */
export function stealTailSegment(
  active: readonly ActiveSegmentState[],
  opts: StealOptions = {},
): ByteInterval | null {
  const minStealBytes = Math.max(2, opts.minStealBytes ?? DEFAULT_MIN_STEAL_BYTES);
  const minStealEtaSec = opts.minStealEtaSec ?? DEFAULT_MIN_STEAL_ETA_SEC;
  const stallMs = opts.stallMs ?? DEFAULT_STALL_MS;
  const now = opts.now ?? Date.now();

  let best: ActiveSegmentState | null = null;
  let bestRemaining = 0;
  let bestIsStalled = false;

  for (const seg of active) {
    const rem = seg.end - seg.cursor + 1;
    if (rem <= 1) continue;
    const isStalled = now - seg.lastDataAt >= stallMs;
    const minNeeded = isStalled ? Math.min(minStealBytes, 64 * 1024) : minStealBytes;
    if (rem < minNeeded) continue;

    if (!isStalled && seg.speedBps > 0 && rem / seg.speedBps < minStealEtaSec) {
      continue;
    }

    if (rem > bestRemaining || (isStalled && !bestIsStalled && rem >= bestRemaining * 0.5)) {
      best = seg;
      bestRemaining = rem;
      bestIsStalled = isStalled;
    }
  }

  if (!best) return null;

  const rem = best.end - best.cursor + 1;
  const split = best.cursor + Math.floor(rem / 2);
  if (split <= best.cursor || split > best.end) return null;

  const oldEnd = best.end;
  best.end = split - 1;
  return { start: split, end: oldEnd };
}
