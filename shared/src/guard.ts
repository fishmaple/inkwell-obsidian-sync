import type { SyncPolicy } from "./protocol";

/** A wipe always requires approval, even for tiny vaults. */
export function bulkDelete(count: number, total: number, policy?: Partial<SyncPolicy>): boolean {
  if (count <= 0) return false;
  return count >= total || count > (policy?.deleteLimit ?? 100) ||
    (count >= (policy?.deleteMin ?? 10) && count * 100 >= total * (policy?.deletePercent ?? 20));
}
