import { type FileVersionInfo, reconstructPlan } from "../shared/src/history";
import { contentMac, fileIdForPath, openBytes, plainFileId, plainMac } from "../shared/src/crypto";
import { type Encoding, type PayloadCipher } from "../shared/src/protocol";
import { applyPatch, bodyAad, patchAad } from "../shared/src/patch";
import { Bases, envelope } from "./cumulative";
import { fileSuffix } from "./file-kinds";
import { canDelta } from "./sync-plan";
import type { openBoundClient } from "./sync";

export type Source = Awaited<ReturnType<typeof openBoundClient>>;
export type Entry = {
  fileId: string; rev: number; contentMac: string; size: number; mtime: number;
  encoding: Encoding; pathCipher: PayloadCipher | null; source: "live" | "history" | "trash";
};
export type Point = { now: number; cursor: number };
export type Timeline = Point & {
  head: number; recent: {cursor:number; at:number; op:string}[]; files: Entry[]; approximate: boolean;
};
export type FilePlan = Entry & { path: string; chain?: string[]; unavailable?: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal:true });

export function historyChain(versions: FileVersionInfo[], file: Entry) {
  for (const candidate of versions) {
    if (candidate.fileId !== file.fileId || candidate.encoding !== file.encoding ||
      candidate.contentMac !== file.contentMac || candidate.size !== file.size) continue;
    const plan = reconstructPlan(versions, candidate.versionId);
    if (plan.mode === "full") return [plan.versionId];
    if (plan.mode === "chain") return [plan.checkpointId, ...plan.deltaIds];
  }
}

function sourceKeys(ready: Source, file: Entry) {
  if (file.encoding === "plain") return null;
  const keys=ready.historyKeys ?? ready.keys;
  if (!keys) throw Error("Missing key");
  return keys;
}

export async function planFile(ready: Source, file: Entry): Promise<FilePlan> {
  const {client, vaultId} = ready;
  let path = file.fileId.slice(0, 12) + "…";
  try {
    let { pathCipher } = file;
    let chain: string[] | undefined;
    const keys = sourceKeys(ready, file);
    if (file.source === "history" || !pathCipher) {
      const {versions} = await client.listVersions(file.fileId, vaultId, pathCipher ? file : undefined);
      if (file.source === "history") chain = historyChain(versions, file);
      if (!pathCipher) {
        const v = versions.find(v => v.tipRev === file.rev && v.contentMac === file.contentMac && !v.sealed);
        if (v) pathCipher = (await client.versionDownloads(file.fileId,vaultId,[v.versionId])).downloads[0]?.pathCipher ?? null;
      }
    }
    if (!pathCipher) throw Error("Path not retained");
    path = decoder.decode(await openBytes(keys?.encKey ?? null, pathCipher, "path:" + file.fileId));
    if (/[\\:\u0000-\u001f\u007f]/.test(path) || path.split("/").some(p => !p || p === "." || p === "..")) {
      throw Error("Invalid vault path");
    }
    if (file.source === "history" && !chain) throw Error("No retained version");
    return { ...file, path, chain };
  } catch (err) {
    return { ...file, path, unavailable: err instanceof Error ? err.message : "Unavailable" };
  }
}

async function readFile(ready: Source, file: FilePlan) {
  const {client,vaultId} = ready;
  const {fileId,chain} = file;
  const keys = sourceKeys(ready,file);
  if (!chain) {
    const item = file.source === "trash" ? await client.timelineTrash(vaultId,fileId)
      : (await client.urlList(vaultId, { downloads:[fileId] })).downloads[0];
    if (!item || item.fileId !== fileId || item.size !== file.size || item.encoding !== file.encoding ||
        item.contentMac !== file.contentMac) throw Error("Source changed");
    return new Bases("",keys).materialize(item, () => client.fetchCipher(item.url,item.sha256), false);
  }
  let bytes: Uint8Array | undefined;
  // Fetch a new set of signed links for each bounded piece of a long delta chain.
  for (let i=0; i<chain.length; i+=20) {
    const ids = chain.slice(i, i+20);
    const { downloads } = await client.versionDownloads(fileId,vaultId,ids);
    for (const id of ids) {
      const item = downloads.find(d=>d.versionId===id && d.fileId===fileId);
      if (!item) throw Error("History expired");
      const next = await openBytes(keys?.encKey ?? null, await client.fetchCipher(item.url),
        bytes ? patchAad(fileId) : bodyAad(fileId));
      bytes = bytes ? applyPatch(bytes,next) : next;
    }
  }
  if (!bytes || bytes.length !== file.size ||
    (keys ? await contentMac(keys.idKey,bytes) : await plainMac(bytes)) !== file.contentMac) {
    throw Error("History verification failed");
  }
  return bytes;
}

// Recompute IDs and authenticated envelopes for the new vault, even for the same path.
// Never change the binding or write into a source vault.
export async function copyFile(ready: Source, target: {name:string; id:string; encrypted:boolean}, file: FilePlan, keys = ready.keys) {
  const {client} = ready;
  if (target.id===ready.vaultId || target.name===ready.vaultName || !target.id || !!keys!==target.encrypted ||
      (file.encoding==="e2ee" && !keys) || file.unavailable) throw Error("Invalid clone target");
  const bytes = await readFile(ready,file);
  const id = keys ? await fileIdForPath(keys.idKey, file.path, target.name) : await plainFileId(target.name,file.path);
  const fingerprint = (data:Uint8Array) => keys ? contentMac(keys.idKey,data) : plainMac(data);
  const path = encoder.encode(file.path);
  const text = canDelta(file.path);
  await client.putObject(id, {
    vault:target.name, vaultId:target.id, encoding: keys ? "e2ee":"plain", mtime:file.mtime,
    size:bytes.length, contentMac: await fingerprint(bytes), parentRev:null,
    pathMac:await fingerprint(path), pathCipher: await envelope(keys,path,"path:"+id),
    contentCipher: await envelope(keys,bytes,bodyAad(id)),
  }, { syncTrigger:"restore", skipHistory:!text, ...(text ? {historyKind:"checkpoint"} : {}) });
}

export function duplicateGroups(files: FilePlan[], configDir: string) {
  const groups = new Map<string, FilePlan[]>();
  for (const file of files) {
    if (!file.contentMac || file.size<=0 || file.unavailable || file.path.startsWith(configDir + "/") ||
        ["md","markdown","canvas","base"].includes(fileSuffix(file.path))) continue;
    const key = [file.encoding,file.size,file.contentMac].join(":");
    const group = groups.get(key) ?? [];
    group.push(file);
    groups.set(key,group);
  }
  return [...groups.values()].filter(g=>g.length>1)
    .sort((a,b) => b[0].size * (b.length-1) - a[0].size * (a.length-1));
}
