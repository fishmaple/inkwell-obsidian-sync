import { fileSuffix } from "./file-kinds";
import { bulkDelete } from "../shared/src/guard";
import { mergeTexts } from "../shared/src/merge";
import type { SyncPolicy } from "../shared/src/protocol";
import type { SyncFileRecord } from "./sync-log";

export const LARGE_TRANSFER = 1024 * 1024;

const TEXT = new Set(
  "md markdown txt json jsonl css js ts jsx tsx yml yaml xml html htm csv tsv base log toml ini conf tex rst org".split(
    " ",
  ),
);

export function canDelta(path: string): boolean {
  return TEXT.has(fileSuffix(path));
}

export function indexPaths(index: Record<string, { path: string }>): Map<string, string> {
  const result = new Map<string, string>();
  for (const [id, entry] of Object.entries(index)) {
    if (!result.has(entry.path)) result.set(entry.path, id);
  }
  return result;
}

// Each phase processes only one such group at a time. A file bigger than
// the budget is given a group of its own, never discarded.
export function transferGroups<T>(jobs: readonly T[], count: number, bytes: number, size: (job: T) => number): T[][] {
  const groups: T[][] = [];
  let group: T[] = [];
  let total = 0;
  for (const job of [...jobs].sort((a, b) => size(a) - size(b))) {
    const n = size(job);
    if (group.length && (n >= LARGE_TRANSFER || group.length >= count || total + n > bytes)) {
      groups.push(group);
      group = [];
      total = 0;
    }
    group.push(job);
    total += n;
  }
  if (group.length) groups.push(group);
  return groups;
}

interface SafetyReason {
  key: "guardDeleteLocal" | "guardDeleteRemote" | "guardEmpty" | "guardOverwrite";
  n: number;
}

export function safetyReasons(
  input: {
    localDeletes: number;
    remoteDeletes: number;
    localCount: number;
    remoteCount: number;
    overwrites: number;
    emptied: number;
  },
  policy?: Partial<SyncPolicy>,
): SafetyReason[] {
  const reasons: SafetyReason[] = [];
  if (bulkDelete(input.localDeletes, input.localCount, policy))
    reasons.push({ key: "guardDeleteLocal", n: input.localDeletes });
  if ((!input.localCount && input.remoteDeletes > 0) || bulkDelete(input.remoteDeletes, input.remoteCount, policy))
    reasons.push({ key: "guardDeleteRemote", n: input.remoteDeletes });
  if (input.emptied >= (policy?.emptyWriteLimit ?? 10)) reasons.push({ key: "guardEmpty", n: input.emptied });
  if (input.overwrites >= (policy?.overwriteLimit ?? 100)) reasons.push({ key: "guardOverwrite", n: input.overwrites });
  return reasons;
}

export function cleanMerge(local: string | null, remote: string | null, base: string | null): string | null {
  if (local === null || remote === null || base === null) return null;
  const result = mergeTexts(local, remote, base);
  if (!result.threeWay || /^(<<<< LOCAL|==== REMOTE|<<<< END|\|\|\|\| BASE)$/m.test(result.text)) return null;
  if (local !== base && remote !== base && local !== remote && (result.text === local || result.text === remote))
    return null;
  return result.text;
}

export function logFile(
  files: SyncFileRecord[] | undefined,
  action: SyncFileRecord["action"],
  path: string,
  bytes: number,
) {
  if (!files || !canDelta(path)) return;
  // Bound persisted log size. Prefer errors over successes in huge batches.
  if (files.length < 500) files.push({ action, path, bytes });
  else if (action === "failed") {
    const replace = files.findIndex((f) => f.action !== "failed");
    if (replace >= 0) files[replace] = { action, path, bytes };
  }
}
