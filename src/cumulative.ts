import { bytesToBase64 } from "../shared/src/codec";
import { contentMac, type deriveKeys, openBytes, plainMac, sealBytes } from "../shared/src/crypto";
import { applyPatch, bodyAad, diffBytes, patchAad } from "../shared/src/patch";
import { MAX_FILE_BYTES, type DeltaHead, type DownloadUrl, type LiveDelta, type PayloadCipher, type SyncPolicy } from "../shared/src/protocol";

type Keys = Awaited<ReturnType<typeof deriveKeys>> | null;
type Snapshot = { mac: string; cipher: PayloadCipher; tip?: { mac:string; patch:PayloadCipher; size:number } };
let opened: Promise<IDBDatabase> | undefined;

// One replaceable physical base per file. Storage failure only disables the optimization.
async function snapshot(key: string, value?: Snapshot | null): Promise<Snapshot | undefined> {
  try {
    opened ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("inkwell-sync-bases", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("bases");
      request.onerror = request.onblocked = () => reject(new Error("Snapshot cache unavailable"));
      request.onsuccess = () => resolve(request.result);
    });
    const db = await opened;
    return await new Promise<Snapshot | undefined>((resolve, reject) => {
      const tx = db.transaction("bases", value === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore("bases");
      const request = value === undefined ? store.get(key) : value ? store.put(value, key) : store.delete(key);
      tx.oncomplete = () => resolve(value === undefined ? request.result : undefined);
      tx.onabort = () => reject(tx.error);
    });
  } catch { return undefined; }
}

async function mac(keys: Keys, bytes: Uint8Array) {
  return keys ? contentMac(keys.idKey, bytes) : plainMac(bytes);
}

export async function envelope(keys: Keys, bytes: Uint8Array, aad: string): Promise<PayloadCipher> {
  return keys ? sealBytes(keys.encKey, bytes, aad, true) : { v: 0, raw: bytesToBase64(bytes) };
}

export class Bases {
  constructor(readonly scope: string, readonly keys: Keys, readonly policy?: SyncPolicy) {}

  async forget(id: string) { await snapshot(this.scope + id, null); }

  async save(id: string, hash: string, bytes: Uint8Array, cipher?: PayloadCipher) {
    if (!this.policy || bytes.length > this.policy.snapshotBytes) return;
    if (!cipher && (await snapshot(this.scope + id))?.mac === hash) return;
    await snapshot(this.scope + id, { mac: hash, cipher: cipher ?? await envelope(this.keys, bytes, bodyAad(id)) });
  }

  async read(id: string, hash: string) {
    if (!this.policy) return;
    const cached = await snapshot(this.scope + id);
    if (cached?.mac !== hash) return;
    try {
      const bytes = await openBytes(this.keys?.encKey ?? null, cached.cipher, bodyAad(id));
      if (await mac(this.keys, bytes) === hash) return bytes;
    } catch { /* corrupt or rotated key */ }
    await this.forget(id);
  }

  // Keep only the cumulative patch alongside the physical base. A stale or
  // missing cache can never qualify as a three-way merge ancestor.
  async rememberTip(id:string, hash:string, size:number, delta:LiveDelta) {
    if (!this.policy || size > this.policy.snapshotBytes) return;
    const entry = await snapshot(this.scope+id);
    if (entry?.mac===delta.baseMac) await snapshot(this.scope+id,{...entry,tip:{mac:hash,patch:delta.patchCipher,size}});
  }

  async common(id:string, hash:string): Promise<Uint8Array|undefined> {
    if (!this.policy) return;
    const cached = await snapshot(this.scope+id);
    if (!cached || cached.mac===hash) return this.read(id, hash);
    if (cached.tip?.mac!==hash || cached.tip.size > this.policy.snapshotBytes) return;
    try {
      const bytes = await this.read(id,cached.mac);
      if (!bytes) return;
      const patch = await openBytes(this.keys?.encKey ?? null,cached.tip.patch,patchAad(id));
      const tip = applyPatch(bytes,patch,cached.tip.size);
      if (tip.length===cached.tip.size && await mac(this.keys,tip)===hash) return tip;
    } catch { /* A bad cache falls back to a conflict copy. */ }
  }

  async delta(id: string, parentMac: string, bytes: Uint8Array, head: DeltaHead | undefined, now: number) {
    const policy = this.policy;
    if (!policy || bytes.length > policy.snapshotBytes || (head?.edits ?? 0) + 1 >= policy.deltaEdits ||
        (head && now - head.startedAt >= policy.deltaAgeMs)) return;
    const baseMac = head?.baseMac ?? parentMac;
    const base = await this.read(id, baseMac);
    if (!base || base.length > policy.snapshotBytes) return;
    const patch = diffBytes(base, bytes);
    if (patch.length >= policy.deltaBytes || patch.length >= bytes.length) return;
    return { baseMac, parentMac, patchCipher: await envelope(this.keys, patch, patchAad(id)) };
  }

  async materialize(item: DownloadUrl, fetch: () => Promise<PayloadCipher>, cache=true) {
    const { fileId: id, liveDelta, contentMac: hash } = item;
    const baseMac = liveDelta?.baseMac ?? hash;
    let bytes = cache ? await this.read(id, baseMac) : undefined;
    if (!bytes) {
      const cipher = await fetch();
      bytes = await openBytes(this.keys?.encKey ?? null, cipher, bodyAad(id));
      if (await mac(this.keys, bytes) !== baseMac) throw new Error("Base fingerprint mismatch");
      if (cache) await this.save(id, baseMac, bytes, cipher);
    }
    if (liveDelta) {
      const patch = await openBytes(this.keys?.encKey ?? null, liveDelta.patchCipher, patchAad(id));
      bytes = applyPatch(bytes, patch, Math.min(MAX_FILE_BYTES, item.size));
      if (await mac(this.keys, bytes) !== hash) throw new Error("Delta fingerprint mismatch");
    }
    if (bytes.length !== item.size) throw new Error("File size mismatch");
    if (cache && liveDelta) await this.rememberTip(id, hash, bytes.length, liveDelta);
    return bytes;
  }
}
