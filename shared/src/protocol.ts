/** Copied in client and open-server. Keep the two copies compatible; this is the sync protocol. */
/** Used when host is left empty. Change this after the public server is deployed. */
export const PUBLIC_SERVER_HOST = "https://e2e.fishmaple.cn";

export const PROTOCOL_VERSION = 1;
export const MIN_SECRET_LENGTH = 6;
export const MAX_FILE_BYTES = 256 * 1024 * 1024;
// Reserve space for base64 expansion, encryption overhead and the JSON envelope.
export const MAX_BODY_BYTES = Math.ceil((MAX_FILE_BYTES + 16) / 3) * 4 + 1024 * 1024;
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const DEVICE_TTL_MS = 5 * 60 * 1000;
export const PAIRING_TTL_MS = 10 * 60 * 1000;

export const HEADER_ACCOUNT = "x-account-id";
export const HEADER_TIMESTAMP = "x-timestamp";
export const HEADER_SIGNATURE = "x-signature";
export const HEADER_BODY_SHA256 = "x-content-sha256";

export interface Envelope {
  v: 1;
  iv: string;
  ct: string;
}

export interface PlainEnvelope {
  v: 0;
  raw: string;
}

export type PayloadCipher = Envelope | PlainEnvelope;
export type Encoding = "e2ee" | "plain";

export interface RemoteFile {
  fileId: string;
  contentMac: string;
  size: number;
  mtime: number;
  updatedAt: number;
  encoding: Encoding;
  /**
   * Monotonic per-file revision. Missing or 0 means the server did not report one
   * (older servers). New servers start at 1.
   */
  rev?: number;
}

export interface Manifest {
  files: RemoteFile[];
  /** Vault change-log head. Older servers omit this. */
  cursor?: number;
}

/** Only the authenticated, password-wrapped vault key is stored by the server. */
export interface VaultKeyBox extends Envelope {
  salt: string;
  guard: string;
}
export type Conversion = "encrypt" | "decrypt";
export interface EncryptionState {
  id: string;
  encrypted: boolean;
  conversion: Conversion | "";
  box: VaultKeyBox | null;
  cursor: number;
  plain: number;
  sealed: number;
  hasProtectedData: boolean;
  requireEncryption: boolean;
}
export interface EncryptionCommand {
  action: Conversion | "finish" | "cancel-pending";
  cursor: number;
  proof?: string;
  box?: VaultKeyBox;
}

export interface ObjectPayload {
  conversionProof?: string;
  skipHistory?: boolean;
  vault: string;
  vaultId?: string;
  pathCipher: PayloadCipher;
  contentCipher: PayloadCipher;
  contentMac: string;
  size: number;
  mtime: number;
  encoding: Encoding;
  /**
   * Revision this device last synced for the file.
   * Null or omitted means first upload / unknown.
   * JSON may use `parentRev` (canonical, same style as contentMac) or `parent_rev`.
   */
  parentRev?: number | null;
  /** Stable fingerprint of the path. Same path keeps the same value across uploads. */
  pathMac?: string;
  /** True when this upload is a rename of an existing file id. */
  renamed?: boolean;
}

export interface PutResult {
  ok: true;
  rev: number;
  contentMac: string;
  mtime: number;
  encoding: Encoding;
  size: number;
  updatedAt: number;
}

export type ChangeOp = "upsert" | "delete";

export interface ChangeEntry {
  seq: number;
  op: ChangeOp;
  fileId: string;
  rev: number;
  contentMac: string;
  size: number;
  mtime: number;
  updatedAt: number;
  encoding: Encoding;
}

export interface SyncLimits {
  trashDays: number;
  trashMaxFiles: number;
  maxFiles: number;
  maxBytes: number;
}

/** Cached only for this account, vault, configuration and change-log head. */
export interface SyncCheckState {
  vaultId: string;
  vaultName: string;
  encrypted: boolean;
  conversion?: Conversion | "";
  keyTag?: string;
  requireEncryption: boolean;
  batchSize: number;
  syncPolicy?: SyncPolicy;
  limits: SyncLimits;
  heads: Record<string, DeltaHead>;
}

export interface SyncCheck {
  version: string;
  state?: SyncCheckState;
  now: number;
  /** Time can make a checkpoint due without advancing the change log. */
  flush: string[];
}

export interface ChangesResponse {
  check?: SyncCheck;
  since: number;
  cursor: number;
  more: boolean;
  changes: ChangeEntry[];
}

export interface ConflictBody {
  error: string;
  reason: "parent_rev" | "deleted";
  file: RemoteFile | null;
}

export interface SignedTransfer {
  fileId: string;
  url: string;
  expiresAt: number;
  headers?: Record<string, string>;
}

export interface SyncPolicy {
  deleteLimit?: number;
  deletePercent?: number;
  deleteMin?: number;
  emptyWriteLimit?: number;
  overwriteLimit?: number;
  checkpointBytes: number;
  inlineBytes: number;
  deltaBytes: number;
  deltaEdits: number;
  deltaAgeMs: number;
  snapshotBytes: number;
  verifyMs: number;
  batchBytes: number;
}
export interface DeltaHead { baseMac: string; edits: number; startedAt: number; bytes: number }
export interface LiveDelta { baseMac: string; patchCipher: PayloadCipher }

export interface DownloadUrl extends SignedTransfer {
  liveDelta?: LiveDelta;
  pathCipher: PayloadCipher;
  contentMac: string;
  size: number;
  mtime: number;
  updatedAt: number;
  encoding: Encoding;
  rev: number;
  sha256?: string;
}

export interface UrlConflict {
  fileId: string;
  reason: "parent_rev" | "deleted";
  file: RemoteFile | null;
}

export interface UrlListResponse {
  downloads: DownloadUrl[];
  uploads: SignedTransfer[];
  conflicts: UrlConflict[];
  missing: string[];
}

/** Positive integer revision, or 0 when the server did not send one. */
export function remoteRev(file: { rev?: unknown }): number {
  const rev = file.rev;
  return typeof rev === "number" && Number.isSafeInteger(rev) && rev > 0 ? rev : 0;
}

export interface VaultStat {
  id: string;
  name: string;
  files: number;
  counts?: import("./counts").FileCounts;
  bytes: number;
  lastSyncAt: number;
  encrypted: boolean;
}

export function canonicalString(method: string, path: string, timestamp: string, bodyHash: string): string {
  return `${timestamp}\n${method.toUpperCase()}\n${path}\n${bodyHash}`;
}

export function normalizeHost(input: string): string {
  const trimmed = input.trim();
  const raw = trimmed || PUBLIC_SERVER_HOST;
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error("Server address must start with http:// or https://");
  }
  return new URL(raw).origin;
}

export function isPlaceholderHost(host: string): boolean {
  return normalizeHost(host) === new URL(PUBLIC_SERVER_HOST).origin;
}
