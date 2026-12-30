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

export function loadSyncLog(value: unknown): SyncRecord[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row) => row && Number.isFinite(row.startedAt) && Number.isFinite(row.durationMs)
    && typeof row.manual === "boolean" && typeof row.vault === "string" && typeof row.summary === "string"
    && ["push", "pull", "both"].includes(row.pass)
    && ["success", "failed", "cancelled"].includes(row.result)).slice(0, LIMIT);
}

export function prependSyncRecord(records: SyncRecord[], entry: SyncRecord): SyncRecord[] {
  return [entry, ...records.slice(0, LIMIT - 1)];
}
