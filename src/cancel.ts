import type { SyncFileRecord } from "./sync-log";

export class UnsafeSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeSyncError";
  }
}

/** Thrown when the user rebinds, unbinds, or otherwise cancels a running sync. */
export class SyncCancelledError extends Error {
  constructor() {
    super("Sync cancelled");
    this.name = "SyncCancelledError";
  }
}

/** Identifies one sync run and lets network requests observe cancellation. */
export interface SyncRun {
  checkedOnly?: boolean;
  convertedRemote?: boolean;
  targetPath?: string;
  preview?: boolean;
  files?: SyncFileRecord[];
  readonly id: number;
  readonly signal: AbortSignal;
}

export function throwIfCancelled(run: SyncRun | undefined): void {
  if (run?.signal.aborted) throw new SyncCancelledError();
}
