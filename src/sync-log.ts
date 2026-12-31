import type { SyncPass } from "./sync-mode";

export interface SyncFileRecord {
  path: string;
  action: "upload" | "download" | "delete-local" | "delete-remote" | "merge" | "conflict" | "failed" | "skip";
  bytes: number;
}

export interface SyncRecord {
  files?: SyncFileRecord[];
  startedAt: number;
  durationMs: number;
  manual: boolean;
  pass: SyncPass;
  vault: string;
  result: "success" | "failed" | "cancelled";
  summary: string;
}

const LIMIT = 100;

// Old builds only kept localized totals. Match the entire zero-work suffix:
// binary transfers have no per-file rows, and deletions also have 0 up/down.
function wasEmpty(summary: string): boolean {
  if (typeof summary !== "string") return false;
  return /(?:：上传 0，下载 0，未改动 \d+(?:，跳过超大文件 \d+ 个)?(?:，远端待拉取 \d+)?|: uploaded 0, downloaded 0, unchanged \d+(?:, skipped \d+ large files)?(?:, \d+ remote changes pending pull)?)$/.test(summary);
}

export function loadSyncLog(value: unknown): SyncRecord[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row) => row && Number.isFinite(row.startedAt) && Number.isFinite(row.durationMs)
    && typeof row.manual === "boolean" && typeof row.vault === "string" && typeof row.summary === "string"
    && ["push", "pull", "both"].includes(row.pass)
    && ["success", "failed", "cancelled"].includes(row.result)
    && !(row.result === "success" && wasEmpty(row.summary))).slice(0, LIMIT);
}

export function loadSyncHistory(value: unknown, lastSyncAt: number | null, lastSyncSummary: string) {
  const syncLog = loadSyncLog(value);
  if (wasEmpty(lastSyncSummary)) {
    lastSyncAt = syncLog[0]?.startedAt ?? null;
    lastSyncSummary = syncLog.find(row => row.result === "success")?.summary ?? "";
  }
  return { syncLog, lastSyncAt, lastSyncSummary };
}

export function prependSyncRecord(records: SyncRecord[], entry: SyncRecord): SyncRecord[] {
  return [entry, ...records.slice(0, LIMIT - 1)];
}
