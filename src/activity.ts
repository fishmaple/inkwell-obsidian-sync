const quietMs = 3000;
const idleMs = 5 * 60_000;

interface Edit {
  deadline: number;
  written: boolean;
  /** False when Obsidian already switched the view to a different file. */
  flush?: () => Promise<boolean>;
}

/** Only editor events enter this queue. Vault writes also fire for remote downloads. */
export class EditQueue {
  private edits = new Map<string, Edit>();
  private activity = Date.now();

  touch(now = Date.now()) { this.activity = now; }

  edit(path: string, now = Date.now(), flush?: Edit["flush"]) {
    this.touch(now);
    // Each generation owns its acknowledgement. A save still in flight can
    // only finish the edit it started with.
    this.edits.set(path, { deadline: now + quietMs, written: false, flush });
  }

  leave(path: string) {
    const edit = this.edits.get(path);
    if (edit) edit.deadline = 0;
  }

  rename(from: string, to: string) {
    const edit = this.edits.get(from);
    if (edit) {
      this.edits.delete(from);
      this.edits.set(to, edit);
    }
  }

  written(path: string): boolean {
    const edit = this.edits.get(path);
    if (!edit || edit.written) return false;
    edit.written = true;
    return true;
  }

  async prepare(path: string, now = Date.now()) {
    const edit = this.edits.get(path);
    if (!edit?.flush || edit.deadline > now) return;
    try {
      if (await edit.flush()) edit.written = true;
    } catch (error) {
      edit.written = false;
      if (this.edits.get(path) === edit) throw error;
    } finally {
      // A detached view (or failed save) sleeps until vault.modify/create.
      edit.flush = undefined;
    }
  }

  unsaved(path: string) {
    const edit = this.edits.get(path);
    return !!edit && (!edit.written || !!edit.flush);
  }

  editing(path: string, now = Date.now()) {
    return this.unsaved(path) || (this.edits.get(path)?.deadline ?? 0) > now;
  }

  take(path: string, now = Date.now()) {
    return !this.editing(path, now) && this.edits.delete(path);
  }

  forget(path: string) { this.edits.delete(path); }
  clear() { this.edits.clear(); }

  next(now = Date.now()) {
    let deadline = Infinity;
    let path = "";
    for (const [key, edit] of this.edits) {
      if (!edit.flush && !edit.written) continue;
      if (edit.deadline < deadline) { path = key; deadline = edit.deadline; }
    }
    return path ? { path, wait: Math.max(0, deadline - now) } : undefined;
  }

  isIdle(now = Date.now()) { return now - this.activity >= idleMs; }

  interval(baseSeconds: number, now = Date.now()) {
    const idle = Math.floor(Math.max(0, now - this.activity) / idleMs);
    const factor = idle >= 12 ? 20 : idle >= 6 ? 10 : idle >= 3 ? 5 : idle >= 1 ? 2 : 1;
    // Cap automatic backoff at ten minutes, respecting a longer user interval.
    return Math.min(baseSeconds * factor, Math.max(600, baseSeconds)) * 1000;
  }
}
