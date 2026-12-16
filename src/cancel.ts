/** Thrown when the user rebinds, unbinds, or otherwise cancels a running sync. */
export class SyncCancelledError extends Error {
  constructor() {
    super("Sync cancelled");
    this.name = "SyncCancelledError";
  }
}

/** Identifies one sync run and lets network requests observe cancellation. */
export interface SyncRun {
  readonly id: number;
  readonly signal: AbortSignal;
}

export function throwIfCancelled(run: SyncRun | undefined): void {
  if (run?.signal.aborted) throw new SyncCancelledError();
}
