import { requestUrl, type RequestUrlResponse } from "obsidian";
import { SyncCancelledError } from "./cancel";
import type { FlushWindow, RetentionView, SyncTrigger, VersionDownload, VersionKind, VersionListResponse } from "../shared/src/history";
import {
  normalizeHost,
  remoteRev,
  type ChangesResponse,
  type EncryptionState,
  type EncryptionCommand,
  type ConflictBody,
  type DownloadUrl,
  type Manifest,
  type ObjectPayload,
  type PayloadCipher,
  type PutResult,
  type RemoteFile,
  type UrlListResponse,
  type VaultStat,
} from "../shared/src/protocol";
import { t } from "./i18n";

export function resolveSyncHost(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error(t("hostRequired"));
  return normalizeHost(trimmed);
}

export interface ServerHealth {
  ok: boolean;
  mode: "central" | "single";
  storage: "file" | "database" | "qiniu" | "r2";
  database: "sqlite" | "postgres" | "mysql";
  requireEncryption: boolean;
  oidc: boolean;
  devLogin: boolean;
  batchSize?: number;
  syncPolicy?: import("../shared/src/protocol").SyncPolicy;
}

export interface Bootstrap {
  mode: "central" | "single";
  accountId: string | null;
  displayName?: string;
  apiToken?: string;
  requireEncryption: boolean;
  registration: boolean;
}

export async function fetchHealth(host: string): Promise<ServerHealth> {
  return publicJson(host, "GET", "/api/v1/health");
}

export async function fetchBootstrap(host: string, accessToken: string, issue = false): Promise<Bootstrap> {
  const path = issue ? "/api/v1/bootstrap?issue=1" : "/api/v1/bootstrap";
  return publicJson(host, "GET", path, undefined, accessToken);
}

export async function exchangeLogin(host: string, code: string, state: string): Promise<{ accountId: string; apiToken: string; displayName?: string }> {
  return publicJson(host, "POST", "/api/v1/auth/exchange", { code, state });
}

export async function startDeviceLogin(host: string): Promise<{ deviceCode: string; expiresAt: number }> {
  return publicJson(host, "POST", "/api/v1/device/start");
}

export async function pollDevice(host: string, code: string): Promise<{ pending: boolean; accountId?: string; displayName?: string; apiToken?: string }> {
  const response = await send("GET", `${host}/api/v1/device/poll?code=${encodeURIComponent(code)}`);
  if (response.status === 202) return { pending: true };
  if (response.status === 200) {
    return {
      pending: false,
      accountId: String(response.json.accountId ?? ""),
      displayName: String(response.json.displayName ?? ""),
      apiToken: String(response.json.apiToken ?? ""),
    };
  }
  throw new Error(errorMessage(response));
}

export class SessionExpiredError extends Error {
  constructor() {
    super(t("sessionExpired"));
    this.name = "SessionExpiredError";
  }
}

export interface BatchUploadRequest {
  fileId: string;
  parentRev: number | null;
  bytes: number;
  sha256: string;
  content: string;
  commit: Record<string, unknown>;
  /** Human-readable path for local diagnostics; never sent to the server. */
  label?: string;
  /** Keep small config files in the server database instead of object storage. */
  inline?: boolean;
  onUploaded?: () => void;
}

export type BatchUploadOutcome =
  | { fileId: string; result: PutResult & { versionId?: string; historyKind?: VersionKind; flush?: FlushWindow } }
  | { fileId: string; conflict: SyncConflictError }
  | { fileId: string; error: Error; status?: number };

export function includeCheckpoint(policy: import("../shared/src/protocol").SyncPolicy | undefined, bytes: number, inline: boolean) {
  if (!policy) return bytes <= 512 * 1024;
  return !inline && policy.inlineBytes > 0 && bytes >= policy.inlineBytes && bytes < policy.checkpointBytes;
}

export class SyncClient {
  constructor(
    private readonly host: string,
    private readonly token: string,
    private readonly onRetry?: (seconds: number) => void,
  ) {}

  vaults(counts = false): Promise<{ vaults: VaultStat[] }> {
    return this.authed("GET", counts ? "/api/v1/vaults?counts=1" : "/api/v1/vaults");
  }

  profile(): Promise<{ accountId: string; displayName: string }> {
    return this.authed("GET", "/api/v1/account");
  }

  timeline<T>(vaultId: string, at?: number, cursor?: number, summary = false): Promise<T> {
    return this.authed("GET", "/api/v1/vaults/" + encodeURIComponent(vaultId) + "/timeline?" + new URLSearchParams(cursor !== undefined ? {cursor:String(cursor)} : at!==undefined ? {at:String(at)} : summary ? { summary:"1" } : {}));
  }

  timelineTrash(vaultId: string, fileId: string): Promise<DownloadUrl> {
    return this.authed("GET", "/api/v1/vaults/" + encodeURIComponent(vaultId) + "/timeline?trash=" + encodeURIComponent(fileId));
  }

  manifest(vault: string): Promise<Manifest> {
    return this.authed("GET", `/api/v1/manifest?vault=${encodeURIComponent(vault)}`);
  }

  changes(vault: string, since: number, check?: { known?: string; accessToken: string }): Promise<ChangesResponse> {
    const query = new URLSearchParams({ vault, since: String(since) });
    if (check) {
      query.set("check", "auto");
      if (check.known) query.set("known", check.known);
    }
    return this.authed("GET", `/api/v1/changes?${query.toString()}`, undefined, check?.accessToken);
  }

  async putObject(
    fileId: string,
    payload: ObjectPayload,
    history?: {
      skipHistory?: boolean;
      syncTrigger?: SyncTrigger;
      autoLimit?: number;
      historyKind?: VersionKind;
      patchCipher?: PayloadCipher;
    },
    inline = false,
    policy?: import("../shared/src/protocol").SyncPolicy,
  ): Promise<PutResult & { versionId?: string; historyKind?: VersionKind; flush?: FlushWindow }> {
    const content = JSON.stringify(payload.contentCipher);
    const bytes = new TextEncoder().encode(content).byteLength;
    const parentRev = payload.parentRev ?? null;
    const perfStarted = Date.now();
    const listed = await this.urlList(payload.vaultId || payload.vault, {
      uploads: [{ fileId, parentRev, bytes, sha256: sha256Hex(content), inline }],
    });
    const urlMs = Date.now() - perfStarted;
    const conflict = listed.conflicts.find((item) => item.fileId === fileId);
    if (conflict) throw new SyncConflictError(conflict.reason, conflictFile(conflict.file));
    const upload = listed.uploads.find((item) => item.fileId === fileId);
    if (!upload) throw new Error("The server did not return an upload URL");
    const sent = await transfer("PUT", upload.url, content, upload.headers);
    const putMs = Date.now() - perfStarted - urlMs;
    if (sent.status >= 400) throw new Error(errorMessage(sent));
    const response = await send("POST", `${this.host}/api/v1/objects/${fileId}/commit`, {
      authorization: `Bearer ${this.token}`,
      "content-type": "application/json; charset=utf-8",
    }, JSON.stringify({
      vault: payload.vault,
      conversionProof: payload.conversionProof,
      skipHistory: payload.skipHistory === true || history?.skipHistory === true,
      vaultId: payload.vaultId,
      pathCipher: payload.pathCipher,
      pathMac: payload.pathMac,
      renamed: payload.renamed === true,
      contentMac: payload.contentMac,
      size: payload.size,
      mtime: payload.mtime,
      encoding: payload.encoding,
      parentRev,
      parent_rev: parentRev,
      blobBytes: bytes,
      blobHash: sha256Hex(content),
      ...(history?.syncTrigger ? { syncTrigger: history.syncTrigger } : {}),
      ...(typeof history?.autoLimit === "number" ? { autoLimit: history.autoLimit } : {}),
      ...(history?.historyKind ? { historyKind: history.historyKind } : {}),
      ...(history?.patchCipher ? { patchCipher: history.patchCipher } : {}),
      ...(history?.historyKind === "checkpoint" && includeCheckpoint(policy, bytes, inline)
        ? { checkpointCipher: payload.contentCipher }
        : {}),
    }), this.onRetry);
    const body = response.json as Partial<ConflictBody & PutResult> | null;
    if (response.status === 401) throw new SessionExpiredError();
    if (response.status === 409 && body && (body.reason === "parent_rev" || body.reason === "deleted")) {
      throw new SyncConflictError(body.reason, conflictFile(body.file));
    }
    if (response.status >= 400) throw new Error(errorMessage(response));
    const totalMs = Date.now() - perfStarted;
    if (totalMs >= 2000) {
      console.log(`[inkwell][perf] slow upload file=${fileId.slice(0, 12)} bytes=${bytes} url=${urlMs}ms put=${putMs}ms commit=${totalMs - urlMs - putMs}ms total=${totalMs}ms`);
    }
    return {
      ok: true,
      rev: typeof body?.rev === "number" ? body.rev : 0,
      contentMac: typeof body?.contentMac === "string" ? body.contentMac : payload.contentMac,
      mtime: typeof body?.mtime === "number" ? body.mtime : payload.mtime,
      encoding: body?.encoding === "plain" || body?.encoding === "e2ee" ? body.encoding : payload.encoding,
      size: typeof body?.size === "number" ? body.size : payload.size,
      updatedAt: typeof body?.updatedAt === "number" ? body.updatedAt : Date.now(),
      ...readHistory(body),
    };
  }

  deltaHeads(vault: string, fileId?: string): Promise<{ heads: Record<string, import("../shared/src/protocol").DeltaHead>; now: number }> {
    return this.authed("GET", "/api/v1/delta-heads?vault=" + encodeURIComponent(vault) + (fileId ? "&file=" + encodeURIComponent(fileId) : ""));
  }

  async putObjects(requests: BatchUploadRequest[], concurrency = 10, signal?: AbortSignal): Promise<BatchUploadOutcome[]> {
    if (requests.length === 0) return [];
    if (signal?.aborted) throw new SyncCancelledError();
    const first = requests[0];
    const vault = String(first.commit.vaultId ?? first.commit.vault ?? "");
    const urlStarted = Date.now();
    const full = requests.filter(item => !item.commit.liveDelta);
    const listed: UrlListResponse = !full.length ? { downloads: [], uploads: [], conflicts: [], missing: [] } : await this.urlList(vault, {
      uploads: full.map((item) => ({
        fileId: item.fileId,
        parentRev: item.parentRev,
        bytes: item.bytes,
        sha256: item.sha256,
        inline: item.inline === true,
      })),
    });
    if (requests.length >= 20) {
      console.log(`[inkwell][perf] batch urls files=${requests.length} ms=${Date.now() - urlStarted}`);
    }
    const conflicts = new Map(listed.conflicts.map((item) => [item.fileId, item]));
    const uploads = new Map(listed.uploads.map((item) => [item.fileId, item]));
    const outcomes = new Map<string, BatchUploadOutcome>();
    for (const item of requests) {
      const conflict = conflicts.get(item.fileId);
      if (conflict) {
        outcomes.set(item.fileId, {
          fileId: item.fileId,
          conflict: new SyncConflictError(conflict.reason, conflictFile(conflict.file)),
        });
        continue;
      }
      if (!item.commit.liveDelta && !uploads.has(item.fileId)) {
        outcomes.set(item.fileId, { fileId: item.fileId, error: new Error("The server did not return an upload URL") });
      }
    }
    const pending = requests.filter((item) => !outcomes.has(item.fileId));
    await runPoolMap(pending, concurrency, async (item) => {
      if (signal?.aborted) throw new SyncCancelledError();
      const upload = uploads.get(item.fileId);
      if (!upload) { item.onUploaded?.(); return; }
      const putStarted = Date.now();
      const label = item.label ?? item.fileId.slice(0, 12);
      const heartbeat = window.setInterval(() => {
        console.warn(`[inkwell][perf] upload still running path=${label} bytes=${item.bytes} elapsed=${Math.round((Date.now() - putStarted) / 1000)}s`);
      }, 15_000);
      try {
        const sent = await abortable(transfer("PUT", upload.url, item.content, upload.headers), signal);
        const putMs = Date.now() - putStarted;
        if (putMs >= 5_000) {
          console.log(`[inkwell][perf] slow PUT path=${label} bytes=${item.bytes} ms=${putMs}`);
        }
        if (sent.status >= 400) {
          outcomes.set(item.fileId, { fileId: item.fileId, error: new Error(errorMessage(sent)) });
          return;
        }
        item.onUploaded?.();
      } catch (error) {
        if (error instanceof SyncCancelledError) throw error;
        console.warn(`[inkwell] upload failed path=${label} bytes=${item.bytes}`, error);
        outcomes.set(item.fileId, { fileId: item.fileId, error: error instanceof Error ? error : new Error(String(error)) });
      } finally {
        window.clearInterval(heartbeat);
      }
    });
    if (signal?.aborted) throw new SyncCancelledError();
    const committed = requests.filter((item) => !outcomes.has(item.fileId));
    if (committed.length === 0) return finalOutcomes(requests, outcomes);
    const commitStarted = Date.now();
    const response = await abortable(send("POST", `${this.host}/api/v1/objects/commit-batch`, {
      authorization: `Bearer ${this.token}`,
      "content-type": "application/json; charset=utf-8",
    }, JSON.stringify({
      commits: committed.map((item) => ({
        fileId: item.fileId,
        body: { ...item.commit, blobBytes: item.bytes, blobHash: item.commit.liveDelta ? undefined : item.sha256 },
      })),
    }), this.onRetry), signal);
    if (Date.now() - commitStarted >= 2_000) {
      console.log(`[inkwell][perf] batch commit files=${committed.length} ms=${Date.now() - commitStarted}`);
    }
    if (response.status === 401) throw new SessionExpiredError();
    if (response.status >= 400) {
      const message = errorMessage(response);
      for (const item of committed) outcomes.set(item.fileId, { fileId: item.fileId, error: new Error(message) });
      return finalOutcomes(requests, outcomes);
    }
    const body = response.json as { results?: Array<{ fileId?: unknown; status?: unknown; body?: unknown }> } | null;
    const results = new Map<string, { status: number; body: unknown }>();
    for (const item of body?.results ?? []) {
      if (typeof item?.fileId === "string" && typeof item.status === "number") {
        results.set(item.fileId, { status: item.status, body: item.body });
      }
    }
    for (const item of committed) {
      const result = results.get(item.fileId);
      if (!result) {
        outcomes.set(item.fileId, { fileId: item.fileId, error: new Error("The server did not return a commit result") });
        continue;
      }
      const payload = result.body as Partial<ConflictBody & PutResult> | null;
      const commit = item.commit;
      if (result.status >= 200 && result.status < 300) {
        const rawEncoding = payload?.encoding ?? commit.encoding;
        const encoding: "plain" | "e2ee" = rawEncoding === "e2ee" ? "e2ee" : "plain";
        outcomes.set(item.fileId, {
          fileId: item.fileId,
          result: {
            ok: true,
            rev: typeof payload?.rev === "number" ? payload.rev : 0,
            contentMac: typeof payload?.contentMac === "string" ? payload.contentMac : String(commit.contentMac ?? ""),
            mtime: typeof payload?.mtime === "number" ? payload.mtime : Number(commit.mtime ?? 0),
            encoding,
            size: typeof payload?.size === "number" ? payload.size : Number(commit.size ?? 0),
            updatedAt: typeof payload?.updatedAt === "number" ? payload.updatedAt : Date.now(),
            ...readHistory(payload),
          },
        });
      } else if (result.status === 409 && payload && (payload.reason === "parent_rev" || payload.reason === "deleted")) {
        outcomes.set(item.fileId, {
          fileId: item.fileId,
          conflict: new SyncConflictError(payload.reason, conflictFile(payload.file as RemoteFile | null)),
        });
      } else {
        const message = typeof payload?.error === "string" ? payload.error : `Commit failed (${result.status})`;
        outcomes.set(item.fileId, { fileId: item.fileId, status: result.status, error: new Error(message) });
      }
    }
    return finalOutcomes(requests, outcomes);
  }

  async putCheckpoint(
    fileId: string,
    body: {
      vault: string;
      vaultId: string;
      contentCipher: PayloadCipher;
      contentMac: string;
      size: number;
      mtime: number;
      encoding: "e2ee" | "plain";
      tipRev: number;
      syncTrigger: SyncTrigger;
    },
  ): Promise<{ versionId: string; flush?: FlushWindow }> {
    const response = await send("POST", `${this.host}/api/v1/files/${fileId}/checkpoints`, {
      authorization: `Bearer ${this.token}`,
      "content-type": "application/json; charset=utf-8",
    }, JSON.stringify({
      vault: body.vault,
      vaultId: body.vaultId,
      contentCipher: body.contentCipher,
      contentMac: body.contentMac,
      size: body.size,
      mtime: body.mtime,
      encoding: body.encoding,
      tipRev: body.tipRev,
      syncTrigger: body.syncTrigger,
    }), this.onRetry);
    const parsed = response.json as Partial<ConflictBody & { versionId?: unknown; flush?: unknown }> | null;
    if (response.status === 409 && parsed && (parsed.reason === "parent_rev" || parsed.reason === "deleted")) {
      throw new SyncConflictError(parsed.reason, conflictFile(parsed.file));
    }
    if (response.status >= 400) throw new Error(errorMessage(response));
    return {
      versionId: typeof parsed?.versionId === "string" ? parsed.versionId : "",
      flush: readFlush(parsed?.flush),
    };
  }

  historyFlush(
    vaultId: string,
    syncTrigger: SyncTrigger = "auto",
  ): Promise<{ files: { fileId: string; pendingCount: number; pendingBytes: number; earliest: number | null; reason: string }[] }> {
    const query = syncTrigger === "manual" ? "?syncTrigger=manual" : "";
    return this.authed("GET", `/api/v1/vaults/${encodeURIComponent(vaultId)}/history-flush${query}`);
  }

  loginPassword(loginId: string, password: string): Promise<{ accountId: string; displayName: string; apiToken: string }> {
    return publicJson(this.host, "POST", "/api/v1/login", { loginId, password });
  }

  redeemPairing(code: string, secret: string): Promise<{ accountId: string; displayName: string; apiToken: string; loginCode?: string }> {
    return publicJson(this.host, "POST", "/api/v1/pairing/redeem", { code, secret });
  }

  changePassword(current: string, next: string): Promise<{ ok: boolean }> {
    return this.authed("POST", "/api/v1/password", { current, next });
  }

  putPolicy(body: { trashDays: number; trashMaxFiles: number; vaultId?: string; maxFiles?: number; maxBytes?: number }): Promise<{ ok: boolean }> {
    return this.authed("POST", "/api/v1/policy", body);
  }

  listTrash(vaultId: string): Promise<{ items: { fileId: string; pathCipher: PayloadCipher; size: number; deletedAt: number; rev: number }[] }> {
    return this.authed("GET", `/api/v1/trash?vault=${encodeURIComponent(vaultId)}`);
  }

  restoreTrash(vaultId: string, fileId: string): Promise<{ ok: boolean; rev: number }> {
    return this.authed("POST", `/api/v1/trash/${fileId}/restore`, { vaultId });
  }

  urlList(vault: string, query: { downloads?: string[]; uploads?: { fileId: string; parentRev?: number | null; bytes: number; sha256?: string; inline?: boolean }[] }): Promise<UrlListResponse> {
    return this.authed<UrlListResponse>("POST", "/api/v1/urls", {
      vault,
      cumulative: true,
      downloads: query.downloads ?? [],
      uploads: query.uploads ?? [],
    }).then(normalizeUrlList);
  }

  async fetchCipher(url: string, sha256?: string): Promise<PayloadCipher> {
    const response = await transfer("GET", url);
    if (response.status === 404) throw new Error("This file is not on the server");
    if (response.status >= 400) throw new Error(errorMessage(response));
    if (sha256 && sha256Hex(response.text ?? "") !== sha256) throw new Error("The downloaded object hash does not match");
    try {
      const parsed = JSON.parse(response.text) as PayloadCipher;
      if (!parsed || (parsed.v !== 0 && parsed.v !== 1)) throw new Error("invalid");
      return parsed;
    } catch {
      throw new Error("The downloaded file was not valid ciphertext");
    }
  }

  listVersions(fileId: string, vault: string, match?: {contentMac:string; encoding:string}): Promise<VersionListResponse> {
    const query = new URLSearchParams({ vault });
    if (match) {
      query.set("contentMac", match.contentMac);
      query.set("encoding", match.encoding);
    }
    return this.authed("GET", `/api/v1/files/${fileId}/versions?${query.toString()}`);
  }

  versionDownloads(fileId: string, vault: string, versionIds: string[]): Promise<{ downloads: VersionDownload[] }> {
    return this.authed("POST", `/api/v1/files/${fileId}/version-urls`, { vault, versionIds });
  }

  saveRetention(fileId: string, body: { autoLimit?: number; manualLimit?: number | null }): Promise<RetentionView> {
    return this.authed("PUT", `/api/v1/files/${fileId}/retention`, body);
  }

  deletePlaintextHistory(vaultId: string): Promise<{ deleted: number }> {
    return this.authed("POST", `/api/v1/vaults/${encodeURIComponent(vaultId)}/plaintext-history`);
  }

  async tipRevision(fileId: string, vaultId: string): Promise<number | null> {
    const listed = await this.urlList(vaultId, { downloads: [fileId] });
    if (listed.missing.includes(fileId)) return null;
    const item = listed.downloads.find((entry) => entry.fileId === fileId);
    return item ? item.rev : null;
  }

  async restoreVersion(fileId: string, versionId: string, vault: string, parentRev: number | null): Promise<PutResult> {
    const response = await send("POST", `${this.host}/api/v1/files/${fileId}/versions/${versionId}/restore`, {
      authorization: `Bearer ${this.token}`,
      "content-type": "application/json; charset=utf-8",
    }, JSON.stringify({
      vault,
      vaultId: vault,
      parentRev,
      parent_rev: parentRev,
    }), this.onRetry);
    const body = response.json as Partial<ConflictBody & PutResult> | null;
    if (response.status === 409 && body && (body.reason === "parent_rev" || body.reason === "deleted")) {
      throw new SyncConflictError(body.reason, conflictFile(body.file));
    }
    if (response.status >= 400) throw new Error(errorMessage(response));
    return {
      ok: true,
      rev: typeof body?.rev === "number" ? body.rev : 0,
      contentMac: typeof body?.contentMac === "string" ? body.contentMac : "",
      mtime: typeof body?.mtime === "number" ? body.mtime : 0,
      encoding: body?.encoding === "plain" || body?.encoding === "e2ee" ? body.encoding : "e2ee",
      size: typeof body?.size === "number" ? body.size : 0,
      updatedAt: typeof body?.updatedAt === "number" ? body.updatedAt : Date.now(),
    };
  }

  deleteObjects(vault: string, ids: string[], localCount: number, clearUnnamed = false, expected?: Record<string, number>, confirmed = false): Promise<{ deleted: number }> {
    return this.authed("POST", "/api/v1/deletions", { vault, ids, localCount, clearUnnamed, expected, confirmed });
  }

  deleteVault(vaultId: string): Promise<{ ok: boolean; deleted: number }> {
    return this.authed("DELETE", `/api/v1/vaults/${encodeURIComponent(vaultId)}`);
  }

  webSession(): Promise<{ code: string }> {
    return this.authed("POST", "/api/v1/web-session");
  }

  encryption(vaultId:string): Promise<EncryptionState> {
    return this.authed("GET", "/api/v1/vaults/" + encodeURIComponent(vaultId) + "/encryption");
  }

  changeEncryption(vaultId:string, command:EncryptionCommand, accessToken?: string): Promise<Pick<EncryptionState,"encrypted"|"conversion">> {
    return this.authed("POST", "/api/v1/vaults/" + encodeURIComponent(vaultId) + "/encryption",command,accessToken);
  }

  async ensureVault(name: string, encrypted = false, create = false): Promise<VaultStat> {
    const bodyText = JSON.stringify({ name, encrypted, create });
    const response = await send("POST", `${this.host}/api/v1/vaults`, {
      authorization: `Bearer ${this.token}`,
      "content-type": "application/json; charset=utf-8",
    }, bodyText, this.onRetry);
    if (response.status === 409) throw new DuplicateVaultError();
    if (response.status >= 400) throw new Error(errorMessage(response));
    return response.json as VaultStat;
  }

  logout(): Promise<{ ok: boolean }> {
    return this.authed("POST", "/api/v1/logout");
  }

  private async authed<T>(method: string, path: string, payload?: unknown, accessToken?: string): Promise<T> {
    const bodyText = payload === undefined ? "" : JSON.stringify(payload);
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    if (accessToken) headers["x-access-token"] = accessToken;
    if (bodyText) headers["content-type"] = "application/json; charset=utf-8";
    const response = await send(method, this.host + path, headers, bodyText || undefined, this.onRetry);
    if (response.status === 401) throw new SessionExpiredError();
    if (response.status >= 400) throw new Error(errorMessage(response));
    return response.json as T;
  }
}

async function publicJson<T>(host: string, method: string, path: string, payload?: unknown, accessToken = ""): Promise<T> {
  const headers: Record<string, string> = {};
  if (payload !== undefined) headers["content-type"] = "application/json; charset=utf-8";
  if (accessToken) headers["x-access-token"] = accessToken;
  const response = await send(
    method,
    host + path,
    Object.keys(headers).length ? headers : undefined,
    payload === undefined ? undefined : JSON.stringify(payload),
  );
  if (response.status >= 400) throw new Error(errorMessage(response));
  return response.json as T;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("Request timed out")), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function readHistory(value: unknown): { versionId?: string; historyKind?: VersionKind; flush?: FlushWindow } {
  if (!value || typeof value !== "object") return {};
  const body = value as { versionId?: unknown; historyKind?: unknown; flush?: unknown };
  const flush = readFlush(body.flush);
  return {
    ...(typeof body.versionId === "string" ? { versionId: body.versionId } : {}),
    ...(body.historyKind === "delta" || body.historyKind === "checkpoint" ? { historyKind: body.historyKind } : {}),
    ...(flush ? { flush } : {}),
  };
}

function readFlush(value: unknown): FlushWindow | undefined {
  if (!value || typeof value !== "object") return undefined;
  const body = value as Partial<FlushWindow>;
  if (typeof body.due !== "boolean") return undefined;
  const reason = body.reason;
  return {
    pendingCount: typeof body.pendingCount === "number" ? body.pendingCount : 0,
    pendingBytes: typeof body.pendingBytes === "number" ? body.pendingBytes : 0,
    earliest: typeof body.earliest === "number" ? body.earliest : null,
    due: body.due,
    reason: reason === "count" || reason === "bytes" || reason === "age" || reason === "manual" || reason === "restore" ? reason : null,
  };
}

function normalizeUrlList(value: UrlListResponse): UrlListResponse {
  return {
    downloads: Array.isArray(value?.downloads) ? value.downloads : [],
    uploads: Array.isArray(value?.uploads) ? value.uploads : [],
    conflicts: Array.isArray(value?.conflicts) ? value.conflicts : [],
    missing: Array.isArray(value?.missing) ? value.missing : [],
  };
}

async function transfer(method: "GET" | "PUT", url: string, body?: string, extra?: Record<string, string>): Promise<RequestUrlResponse> {
  const headers = body === undefined ? extra : { "content-type": "application/json; charset=utf-8", ...extra };
  return send(method, url, headers, body, undefined, 120_000);
}

export function sha256Hex(text: string): string {
  try {
    const crypto = require("crypto") as { createHash: (algorithm: string) => { update: (value: string) => { digest: (encoding: string) => string } } };
    return crypto.createHash("sha256").update(text).digest("hex");
  } catch {
    return "";
  }
}

async function runPoolMap<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]);
    }
  }));
  return results;
}

function finalOutcomes(
  requests: BatchUploadRequest[],
  outcomes: Map<string, BatchUploadOutcome>,
): BatchUploadOutcome[] {
  return requests.map((item) => outcomes.get(item.fileId) ?? {
    fileId: item.fileId,
    error: new Error("The upload did not finish"),
  });
}

/**
 * Stop waiting for a request when the sync is cancelled. The underlying
 * requestUrl call cannot be aborted, so it keeps running in the background;
 * its result is ignored and the sync never commits that batch.
 */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new SyncCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(new SyncCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function send(
  method: string,
  url: string,
  headers?: Record<string, string>,
  body?: string,
  onRetry?: (seconds: number) => void,
  timeoutMs = 0,
): Promise<RequestUrlResponse> {
  const path = new URL(url).pathname;
  const retryable = method === "GET" || method === "PUT";
  const attempts = retryable ? 3 : 1;
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const ms = timeoutMs || (path.startsWith("/api/v1/objects/") ? 120_000 : 30_000);
      const response = await withTimeout(requestUrl({
        url,
        method,
        headers,
        body,
        throw: false,
      }), ms);
      if (response.status >= 500 && retryable && attempt < attempts - 1) {
        throw new Error(errorMessage(response));
      }
      return response;
    } catch (error) {
      last = error;
      if (!retryable || attempt === attempts - 1) break;
      const seconds = 2 ** (attempt + 1);
      onRetry?.(seconds);
      await delay(seconds * 1000);
    }
  }
  throw last instanceof Error ? last : new Error("Request failed");
}

export class SyncConflictError extends Error {
  readonly status = 409;

  constructor(
    readonly reason: ConflictBody["reason"],
    readonly file: RemoteFile | null,
  ) {
    super(reason === "deleted"
      ? "The remote copy was deleted since this device last synced"
      : "The remote copy changed since this device last synced");
    this.name = "SyncConflictError";
  }
}

function conflictFile(value: RemoteFile | null | undefined): RemoteFile | null {
  if (!value || typeof value !== "object") return null;
  if (typeof value.fileId !== "string" || typeof value.contentMac !== "string") return null;
  return { ...value, rev: remoteRev(value) };
}

export class DuplicateVaultError extends Error {
  constructor() {
    super("duplicate-vault");
    this.name = "DuplicateVaultError";
  }
}

function errorMessage(response: RequestUrlResponse): string {
  const body = response.json as { error?: unknown } | null;
  if (body && typeof body.error === "string" && body.error) return body.error;
  const text = response.text?.trim();
  return text || `Request failed (${response.status})`;
}

declare function require(moduleName: string): {
  shell?: { openExternal?: (target: string) => void };
};

export function openExternal(url: string): void {
  try {
    const open = require("electron").shell?.openExternal;
    if (open) {
      open(url);
      return;
    }
  } catch {
    // Mobile has no electron. Open the page in the browser instead.
  }
  window.open(url);
}
