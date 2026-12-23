import type { ActivityAction, ActivityPayload } from "@/types/vault";

export interface DiffLine {
  type: "context" | "added" | "removed";
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface LineDiffResult {
  lines: DiffLine[];
  addedCount: number;
  removedCount: number;
  approximate: boolean;
}

export type CollapsedDiffItem =
  | { kind: "line"; line: DiffLine }
  | { kind: "gap"; count: number };

export interface ActivityDiffSummary {
  addedLines: string[];
  addedCount: number;
  removedCount: number;
  truncated: boolean;
}

const VALID_ACTIONS = new Set<ActivityAction>([
  "created",
  "edited",
  "renamed",
  "moved",
  "trashed",
  "restored",
  "deleted",
]);

const MAX_LCS_CELLS = 250_000;

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").split("\n");
}

function truncateLine(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars - 1)}…`;
}

/**
 * Computes a line-level diff between two snapshots.
 * Uses prefix/suffix trimming plus exact LCS for small/medium changed windows,
 * falling back to an O(N+M) multiset diff on huge rewrites so the UI never freezes.
 */
export function computeLineDiff(prevText: string, nextText: string): LineDiffResult {
  const oldLines = splitLines(prevText);
  const newLines = splitLines(nextText);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const lines: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    lines.push({
      type: "context",
      text: oldLines[i],
      oldLine: i + 1,
      newLine: i + 1,
    });
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  let addedCount = 0;
  let removedCount = 0;
  let approximate = false;

  if (oldMid.length === 0 && newMid.length === 0) {
    // Identical content
  } else if (oldMid.length === 0) {
    for (let j = 0; j < newMid.length; j++) {
      lines.push({
        type: "added",
        text: newMid[j],
        newLine: prefix + j + 1,
      });
      addedCount++;
    }
  } else if (newMid.length === 0) {
    for (let i = 0; i < oldMid.length; i++) {
      lines.push({
        type: "removed",
        text: oldMid[i],
        oldLine: prefix + i + 1,
      });
      removedCount++;
    }
  } else if (oldMid.length * newMid.length <= MAX_LCS_CELLS) {
    const n = oldMid.length;
    const m = newMid.length;
    const stride = m + 1;
    const dp = new Int32Array((n + 1) * stride);

    for (let i = n - 1; i >= 0; i--) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      const a = oldMid[i];
      for (let j = m - 1; j >= 0; j--) {
        if (a === newMid[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (oldMid[i] === newMid[j]) {
        lines.push({
          type: "context",
          text: oldMid[i],
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        lines.push({
          type: "removed",
          text: oldMid[i],
          oldLine: prefix + i + 1,
        });
        removedCount++;
        i++;
      } else {
        lines.push({
          type: "added",
          text: newMid[j],
          newLine: prefix + j + 1,
        });
        addedCount++;
        j++;
      }
    }
    while (i < n) {
      lines.push({
        type: "removed",
        text: oldMid[i],
        oldLine: prefix + i + 1,
      });
      removedCount++;
      i++;
    }
    while (j < m) {
      lines.push({
        type: "added",
        text: newMid[j],
        newLine: prefix + j + 1,
      });
      addedCount++;
      j++;
    }
  } else {
    // Large middle window: linear multiset diff prevents UI stalls
    approximate = true;
    const newCounts = new Map<string, number>();
    for (const line of newMid) {
      newCounts.set(line, (newCounts.get(line) ?? 0) + 1);
    }
    const oldCounts = new Map<string, number>();
    for (const line of oldMid) {
      oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
    }

    for (let i = 0; i < oldMid.length; i++) {
      const text = oldMid[i];
      const avail = newCounts.get(text) ?? 0;
      if (avail > 0) {
        newCounts.set(text, avail - 1);
      } else {
        lines.push({
          type: "removed",
          text,
          oldLine: prefix + i + 1,
        });
        removedCount++;
      }
    }
    for (let j = 0; j < newMid.length; j++) {
      const text = newMid[j];
      const avail = oldCounts.get(text) ?? 0;
      if (avail > 0) {
        oldCounts.set(text, avail - 1);
      } else {
        lines.push({
          type: "added",
          text,
          newLine: prefix + j + 1,
        });
        addedCount++;
      }
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = oldLines.length - suffix + k;
    const newIdx = newLines.length - suffix + k;
    lines.push({
      type: "context",
      text: oldLines[oldIdx],
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
    });
  }

  return { lines, addedCount, removedCount, approximate };
}

/**
 * Collapses long stretches of unchanged lines so diffs stay readable on huge notes.
 */
export function collapseDiffContext(
  lines: DiffLine[],
  contextRadius = 3
): CollapsedDiffItem[] {
  const keep = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].type !== "context") {
      const start = Math.max(0, i - contextRadius);
      const end = Math.min(lines.length - 1, i + contextRadius);
      for (let k = start; k <= end; k++) {
        keep[k] = 1;
      }
    }
  }

  const out: CollapsedDiffItem[] = [];
  let gap = 0;
  for (let i = 0; i < lines.length; i++) {
    if (keep[i]) {
      if (gap > 0) {
        out.push({ kind: "gap", count: gap });
        gap = 0;
      }
      out.push({ kind: "line", line: lines[i] });
    } else {
      gap++;
    }
  }
  if (gap > 0) {
    out.push({ kind: "gap", count: gap });
  }
  return out;
}

/**
 * Extracts a compact preview of newly added lines for storing encrypted in activity_log.
 */
export function buildActivityDiffSummary(
  prevText: string,
  nextText: string,
  maxLines = 8,
  maxLineChars = 160
): ActivityDiffSummary {
  const diff = computeLineDiff(prevText, nextText);
  const allAdded = diff.lines.filter((l) => l.type === "added").map((l) => l.text);
  const nonEmptyAdded = allAdded.filter((l) => l.trim().length > 0);
  const source = nonEmptyAdded.length > 0 ? nonEmptyAdded : allAdded;

  const addedLines = source.slice(0, maxLines).map((l) => truncateLine(l, maxLineChars));
  const truncated = source.length > maxLines;

  return {
    addedLines,
    addedCount: diff.addedCount,
    removedCount: diff.removedCount,
    truncated,
  };
}

/**
 * Builds a short preview of initial content for a newly created note.
 */
export function buildCreatedPreview(
  content: string,
  maxLines = 6,
  maxLineChars = 160
): Pick<ActivityDiffSummary, "addedLines" | "addedCount" | "truncated"> {
  const rawLines = splitLines(content);
  const nonEmpty = rawLines.filter((l) => l.trim().length > 0);
  return {
    addedLines: nonEmpty.slice(0, maxLines).map((l) => truncateLine(l, maxLineChars)),
    addedCount: rawLines.length,
    truncated: nonEmpty.length > maxLines,
  };
}

export function normalizeActivityPayload(input: unknown): ActivityPayload | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  const action = obj.action;
  if (typeof action !== "string" || !VALID_ACTIONS.has(action as ActivityAction)) {
    return null;
  }
  if (typeof obj.noteId !== "string" || !obj.noteId) return null;

  const noteTitle =
    typeof obj.noteTitle === "string" && obj.noteTitle.trim() ? obj.noteTitle : "untitled.txt";
  const noteFolder = typeof obj.noteFolder === "string" ? obj.noteFolder : "";

  const addedLines = Array.isArray(obj.addedLines)
    ? obj.addedLines.filter((l): l is string => typeof l === "string").slice(0, 20)
    : undefined;

  return {
    action: action as ActivityAction,
    noteId: obj.noteId,
    noteTitle,
    noteFolder,
    ...(typeof obj.previousTitle === "string" ? { previousTitle: obj.previousTitle } : {}),
    ...(typeof obj.previousFolder === "string" ? { previousFolder: obj.previousFolder } : {}),
    ...(typeof obj.version === "number" ? { version: obj.version } : {}),
    ...(addedLines ? { addedLines } : {}),
    ...(typeof obj.addedCount === "number" ? { addedCount: obj.addedCount } : {}),
    ...(typeof obj.removedCount === "number" ? { removedCount: obj.removedCount } : {}),
    ...(typeof obj.truncated === "boolean" ? { truncated: obj.truncated } : {}),
  };
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const diffMs = Math.max(0, now - timestamp);
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 45) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return `${diffDays}d ago`;
  const d = new Date(timestamp);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
