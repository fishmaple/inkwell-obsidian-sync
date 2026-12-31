import { createKeyBox, passwordProblem } from "./keybox";
import { pendingSetup, verifyVaultPassword, type KeyAction } from "./vault-key";
import type { EncryptionState, EncryptionCommand } from "../shared/src/protocol";
import { LARGE_TRANSFER, canDelta, cleanMerge, indexPaths, logFile, safetyReasons, transferGroups } from "./sync-plan";
import { confirmPlan, type PreviewRow } from "./preview";
import { Bases, envelope } from "./cumulative";
import type { SyncPolicy, DeltaHead } from "../shared/src/protocol";
import { FileSystemAdapter, Modal, Notice, TFile, type App, type Vault } from "obsidian";
import { bytesToBase64, randomBytes } from "../shared/src/codec";
import { contentMac, deriveKeys, fileIdForPath, openBytes, plainFileId, plainMac, sealBytes } from "../shared/src/crypto";
import { clampAutoVersionLimit, planHistoryKind, type SyncTrigger } from "../shared/src/history";
import { bodyAad, diffBytes, patchAad } from "../shared/src/patch";
import type { ChangesResponse, SyncCheckState, SyncLimits } from "../shared/src/protocol";
import { MIN_SECRET_LENGTH, remoteRev, type ChangeEntry, type DownloadUrl, type LiveDelta, type Encoding, type PayloadCipher, type PutResult, type RemoteFile, type VaultStat } from "../shared/src/protocol";
import { decideSyncAction } from "../shared/src/reconcile";
import {
  checkpointCountsMatter,
  checkpointFailureKind,
  emptyCheckpointCounts,
  forgetCheckpointRetry,
  rememberCheckpointRetry,
  type CheckpointFlushCounts,
} from "./checkpoint-retry";
import { includeCheckpoint, SessionExpiredError, SyncClient, SyncConflictError, fetchBootstrap, fetchHealth, openExternal, resolveSyncHost, sha256Hex, type BatchUploadRequest } from "./client";
import { SyncCancelledError, UnsafeSyncError, throwIfCancelled, type SyncRun } from "./cancel";
import { askConflict, type ConflictChoice, type ConflictView } from "./conflict";
import { excludedPath } from "./exclude";
import { clampMaxFileBytes } from "./limits";
import { suffixSelected } from "./file-kinds";
import { obsidianConfigCategory, obsidianConfigEnabled, isConfigDirPath, isInlineObsidianConfigPath, isObsidianConfigPath, type ObsidianConfigSettings } from "./obsidian-config";
import { countFiles } from "../shared/src/counts";
import { t, formatVaultMeta, formatCounts } from "./i18n";
import { isDesktopApp, obsidianConfigDir, warnMissingObsidianConfig } from "./obsidian-dir";
import type InkwellPlugin from "./main";
import type { FileIndexEntry } from "./main";
import { conflictPolicyForPass, normalizeSyncMode, planDisposition, type SyncPass } from "./sync-mode";

export type RestoreMode = "overwrite" | "create";

const RESTORE_BATCH = 100;
const TRANSFER_PARALLEL_DEFAULT = 10;
const TRANSFER_PARALLEL_MAX = 20;

export function clampTransferParallel(value: number): number {
  if (!Number.isFinite(value)) return TRANSFER_PARALLEL_DEFAULT;
  return Math.min(TRANSFER_PARALLEL_MAX, Math.max(1, Math.floor(value)));
}
const BLOCKED = new Set([".obsidian", ".git", ".trash", "node_modules"]);
const PLUGIN_FILES = new Set([
  ".obsidian/plugins/inkwell/manifest.json",
  ".obsidian/plugins/inkwell/main.js",
  ".obsidian/plugins/inkwell/styles.css",
]);

export function isSyncablePath(
  path: string,
  obsidianConfig?: ObsidianConfigSettings,
  configDir = ".obsidian",
  allowDisabledConfig = false,
): boolean {
  const normalized = path.replaceAll("\\", "/");
  if (PLUGIN_FILES.has(normalized)) return true;
  if (isObsidianConfigPath(normalized, configDir)) {
    return allowDisabledConfig || obsidianConfigEnabled(normalized, obsidianConfig, configDir);
  }
  return normalized.split("/").every((part) => part && !BLOCKED.has(part));
}

// Invalidate the entire plan on stale metadata, even for isolated large transfers.
class StalePlanError extends Error {}

interface LocalFile {
  path: string;
  mtime: number;
  size: number;
  config: boolean;
  inline: boolean;
  readBinary: () => Promise<ArrayBuffer>;
}

/**
 * `Vault.getFiles()` omits the config folder, so the selected Obsidian
 * settings are enumerated through the adapter only for full passes.
 */
async function collectLocalFiles(plugin: InkwellPlugin, target?:string, excluded?:string[]): Promise<LocalFile[]> {
  const vault = plugin.app.vault;
  const configDir = vault.configDir || ".obsidian";
  const settings = plugin.settings.obsidianConfig;
  const patterns = plugin.settings.excludePatterns ?? [];
  const active = target ? vault.getAbstractFileByPath(target) : null;
  const source = target ? (active instanceof TFile ? [active] : []) : vault.getFiles();
  const files: LocalFile[] = source
    .filter((file) => {
      const enabled=shouldSync(plugin,file.path);
      if (!enabled) excluded?.push(file.path);
      return enabled;
    })
    .map((file) => ({
      path: file.path,
      mtime: file.stat.mtime,
      size: file.stat.size,
      config: false,
      inline: false,
      readBinary: () => vault.readBinary(file),
    }));
  if (target) return files;
  const seenPaths = new Set(files.map((file) => file.path));

  const add = async (path: string): Promise<void> => {
    if (seenPaths.has(path)) return;
    const category = obsidianConfigCategory(path, configDir);
    if (!category || !settings[category]) return;
    if (excludedPath(path, patterns)) return;
    try {
      const stat = await vault.adapter.stat(path);
      if (!stat || typeof stat.mtime !== "number") return;
      seenPaths.add(path);
      files.push({
        path,
        mtime: stat.mtime,
        size: typeof stat.size === "number" ? stat.size : 0,
        config: true,
        inline: isInlineObsidianConfigPath(path, configDir),
        readBinary: () => vault.adapter.readBinary(path),
      });
    } catch (error) {
      console.warn(`Could not inspect Obsidian config file ${path}`, error);
    }
  };

  const walk = async (folder: string): Promise<void> => {
    let listed: { files: string[]; folders: string[] };
    try {
      listed = await vault.adapter.list(folder);
    } catch {
      return;
    }
    for (const path of listed.files) await add(path);
    for (const child of listed.folders) await walk(child);
  };

  try {
    const top = await vault.adapter.list(configDir);
    for (const path of top.files) await add(path);
  } catch {
    // No config folder yet, or the adapter cannot see it.
  }
  if (settings.themes) {
    await walk(`${configDir}/themes`);
    await walk(`${configDir}/snippets`);
  }
  if (!settings.thirdPartyPlugins) return files;
  try {
    const plugins = await vault.adapter.list(`${configDir}/plugins`);
    for (const folder of plugins.folders) {
      if (folder.split("/").pop()?.toLowerCase() === "inkwell") continue;
      await walk(folder);
    }
  } catch {
    // No community plugins.
  }
  return files;
}

async function localFileExists(plugin: InkwellPlugin, path: string): Promise<boolean> {
  const configDir = plugin.app.vault.configDir || ".obsidian";
  if (isConfigDirPath(path, configDir)) {
    return plugin.app.vault.adapter.exists(path);
  }
  return plugin.app.vault.getAbstractFileByPath(path) instanceof TFile;
}

async function readLocalFile(plugin: InkwellPlugin, path: string): Promise<{ plain: Uint8Array; mtime: number; size: number } | null> {
  const configDir = plugin.app.vault.configDir || ".obsidian";
  if (isConfigDirPath(path, configDir)) {
    const stat = await plugin.app.vault.adapter.stat(path);
    if (!stat) return null;
    const plain = new Uint8Array(await plugin.app.vault.adapter.readBinary(path));
    return { plain, mtime: stat.mtime, size: plain.byteLength };
  }
  const file = plugin.app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) return null;
  return {
    plain: new Uint8Array(await plugin.app.vault.readBinary(file)),
    mtime: file.stat.mtime,
    size: file.stat.size,
  };
}

async function deleteLocalPath(plugin: InkwellPlugin, path: string): Promise<void> {
  const configDir = plugin.app.vault.configDir || ".obsidian";
  if (isConfigDirPath(path, configDir)) {
    await plugin.app.vault.adapter.remove(path);
    return;
  }
  const file = plugin.app.vault.getAbstractFileByPath(path);
  if (file instanceof TFile) await plugin.app.vault.delete(file);
}

export function propagatePlugin(plugin: InkwellPlugin): string[] {
  if (!isDesktopApp()) return [];
  const adapter = plugin.app.vault.adapter;
  if (!(adapter instanceof FileSystemAdapter)) return [];
  const fs = nodeFs();
  const source = fs.resolve(adapter.getBasePath(), ".obsidian", "plugins", "inkwell");
  if (!fs.existsSync(fs.resolve(source, "main.js"))) return [];
  const configDir = obsidianConfigDir();
  if (!configDir) {
    warnMissingObsidianConfig();
    return [];
  }
  let parsed: { vaults?: Record<string, { path?: string }> } = {};
  try {
    parsed = JSON.parse(fs.readText(fs.resolve(configDir, "obsidian.json"))) as typeof parsed;
  } catch (error) {
    console.warn("Could not read the Obsidian vault list", error);
    return [];
  }
  const current = fs.resolve(adapter.getBasePath());
  const installed: string[] = [];
  for (const vault of Object.values(parsed.vaults ?? {})) {
    if (!vault.path) continue;
    const dest = fs.resolve(vault.path);
    if (dest === current || !fs.existsSync(dest)) continue;
    const marker = fs.resolve(dest, ".obsidian", "plugins", "inkwell", "main.js");
    const fresh = !fs.existsSync(marker);
    const sourceMtime = fs.statMtime(fs.resolve(source, "main.js"));
    if (fresh || sourceMtime > fs.statMtime(marker)) installPluginCopy(plugin, dest);
    else enablePlugin(fs, dest);
    if (fresh) installed.push(vault.path);
  }
  return installed;
}

interface CheckpointRun {
  plugin: InkwellPlugin;
  counts: CheckpointFlushCounts;
  tried: Set<string>;
}

let activeCheckpointRun: CheckpointRun | null = null;

function checkedOnly(plugin: InkwellPlugin, run?: SyncRun) {
  if (run) run.checkedOnly = true;
  return plugin.settings.lastSyncSummary;
}

// Editor events also fire for undo and saves without a content change. A
// single-file timer only needs to send a local edit. The vault check still
// discovers remote changes independently, including remote deletes.
async function unchangedEdit(plugin: InkwellPlugin, path: string, run: SyncRun): Promise<boolean> {
  const { settings, app: { vault } } = plugin;
  const file = vault.getAbstractFileByPath(path);
  // A save can have the same size and mtime as a previous verification.
  plugin.verifiedFiles.delete(path);
  if (!(file instanceof TFile) || !shouldSync(plugin, path) || plugin.isEditingPath(path) ||
      file.stat.size > fileLimit(plugin)) return true;
  const entry = Object.values(settings.index).find(item => item.path === path);
  const { size, mtime } = file.stat;
  if (!entry?.rev || entry.pathDirty || size !== entry.size ||
      entry.encoding !== (settings.encryptNotes ? "e2ee" : "plain")) return false;
  const mark = { mac: "", at: Date.now(), size, mtime };
  plugin.verifiedFiles.set(path, mark);
  const keys = settings.encryptNotes ? await deriveKeys(requireSecret(settings.secretKey)) : null;
  const bytes = new Uint8Array(await vault.readBinary(file));
  const mac = keys ? await contentMac(keys.idKey, bytes) : await plainMac(bytes);
  throwIfCancelled(run);
  if (plugin.isEditingPath(path)) return true;
  if (plugin.verifiedFiles.get(path) !== mark || file !== vault.getAbstractFileByPath(path) ||
      file.stat.mtime !== mtime || file.stat.size !== size ||
      entry.pathDirty || bytes.length !== size || mac !== entry.contentMac) return false;
  if (entry.mtime !== mtime) {
    entry.mtime = mtime;
    run.needsSave = true;
  }
  mark.mac = mac;
  plugin.markClean(path);
  return true;
}

export async function pushVault(
  plugin: InkwellPlugin,
  trigger: "auto" | "manual",
  pass: SyncPass = "both",
  run?: SyncRun,
): Promise<string> {
  throwIfCancelled(run);
  if (trigger === "auto" && run?.targetPath && !run.preview && await unchangedEdit(plugin, run.targetPath, run)) {
    return checkedOnly(plugin, run);
  }
  const ready = await openBoundClient(plugin, trigger, run);
  activeCheckpointRun = { plugin, counts: emptyCheckpointCounts(), tried: new Set() };
  try {
    return await runVaultSync(plugin, ready, pass, run);
  } finally {
    activeCheckpointRun = null;
  }
}

async function runVaultSync(plugin: InkwellPlugin, ready: ReadyClient, pass: SyncPass, run?: SyncRun): Promise<string> {
  throwIfCancelled(run);
  // Check the complete manifest before the first encrypted write, including edits.
  const target = ready.keys && plugin.settings.changeCursor == null ? undefined : run?.targetPath;
  const automatic = ready.syncTrigger === "auto";
  const editing = (path: string) => (automatic ? plugin.isEditingPath(path) : plugin.isUnsavedPath?.(path));
  const excluded = run?.preview ? ([] as string[]) : undefined;
  const files = await collectLocalFiles(plugin, target, excluded);
  if (target && (!files.length || editing(target))) return checkedOnly(plugin, run);
  const index = { ...plugin.settings.index };
  const ids = indexPaths(index);
  const stats = new Map(files.map((file) => [file.path, file]));
  const changed = (path: string) => new StalePlanError(t("planLocalChanged", { path }));
  const assertCurrent = async (path: string) => {
    throwIfCancelled(run);
    const previous = stats.get(path);
    if (!previous || previous.path !== path || editing(path) || !shouldSync(plugin, path)) throw changed(path);
    const entry = plugin.app.vault.getAbstractFileByPath(path);
    const stat = previous.config
      ? await plugin.app.vault.adapter.stat(path)
      : entry instanceof TFile
        ? entry.stat
        : null;
    if (!stat || stat.mtime !== previous.mtime || stat.size !== previous.size) throw changed(path);
  };
  const idFor = (path: string) =>
    ids.get(path) ??
    (ready.keys ? fileIdForPath(ready.keys.idKey, path, ready.vaultName) : plainFileId(ready.vaultName, path));
  const targetId = target ? await idFor(target) : undefined;
  const encoding: Encoding = plugin.settings.encryptNotes ? "e2ee" : "plain";
  if (!target && !ready.poll && encoding === "plain") {
    const boot = await fetchBootstrap(ready.host, plugin.settings.accessToken);
    if (boot.requireEncryption) throw new Error(t("serverEncrypt"));
  }
  throwIfCancelled(run);
  const policy = ready.bases.policy;
  const [loaded, state] = await Promise.all([
    loadRemote(plugin, ready, targetId),
    !ready.poll && policy ? ready.client.deltaHeads(ready.vaultId, targetId) : undefined,
  ]);
  if (state) {
    ready.heads = state.heads;
    ready.clockOffset = state.now - Date.now();
  }
  throwIfCancelled(run);
  const remote = loaded.remote;
  if (!target) {
    const plain = [...remote.values()].filter(file => file.encoding === "plain");
    if (ready.keys && plain.length) throw new UnsafeSyncError(t("conversionPending"));
    // A converted or renamed file retains its ID. A new device must resolve
    // the authenticated path before deciding to create a second copy.
    if ((ready.keys || plugin.settings.changeCursor == null) && files.some(file => !ids.has(file.path))) {
      const unknown = [...remote.values()].filter(file => !index[file.fileId] && (ready.keys || ready.wrapped));
      await resolveRemotePaths(plugin, ready, unknown, ids, run);
    }
  }
  const seen = new Set<string>();
  const before = new Map<string, string>();
  const skip = (path: string, size: number) => {
    logFile(run?.files, "skip", path, size);
    skippedLarge.push(path);
    deferCursor = true;
  };
  let uploaded = 0;
  let downloaded = 0;
  let unchanged = 0;
  let metadataChanged = false;
  let removed = 0;
  let pendingPull = 0;
  let deferCursor = !!target;
  const skippedLarge: string[] = [];
  const remoteDeletes: string[] = [];
  const downloads: { file: RemoteFile; countMiss: boolean }[] = [];
  const uploads: Omit<Parameters<typeof uploadTracked>[3], "plain">[] = [];
  const conflictJobs: Omit<Parameters<typeof pendingConflict>[1], "localBytes">[] = [];
  const localDeletes: { fileId: string; path: string; mac: string; size: number }[] = [];
  const previews: PreviewRow[] = [];
  const destinations = new Map<string, string>();
  const limit = fileLimit(plugin);
  let total = 0;
  let uploadProgress = 0;
  const progressCounts = () => downloaded + unchanged + removed + uploadProgress;
  // A path-only revision has the same body fingerprint. Resolve just the
  // changed path metadata in batches before advancing any of those baselines.
  const revisions = Array.from(remote.values()).filter((item) => {
    const old = index[item.fileId];
    return (
      old &&
      !old.pathDirty &&
      old.contentMac === item.contentMac &&
      old.rev !== remoteRev(item) &&
      stats.has(old.path) &&
      !editing(old.path) &&
      item.size <= limit
    );
  });
  for (const group of chunk(revisions, Math.min(100, ready.batchSize))) {
    throwIfCancelled(run);
    const page = await ready.client.urlList(ready.vaultId, { downloads: group.map((item) => item.fileId) });
    const byId = new Map(page.downloads.map((item) => [item.fileId, item]));
    for (const file of group) {
      const item = byId.get(file.fileId);
      if (!item || item.rev !== file.rev || item.contentMac !== file.contentMac)
        throw new StalePlanError(t("planRemoteChanged"));
      const path = await storedPath(plugin, ready, item);
      if (path !== index[file.fileId].path) destinations.set(file.fileId, path);
    }
  }

  for (const file of files) {
    throwIfCancelled(run);
    const fileId = await idFor(file.path);
    seen.add(fileId);
    if (editing(file.path)) {
      deferCursor = true;
      continue;
    }
    if (file.size > limit) {
      if (!index[fileId] && !remote.has(fileId)) {
        // No remote revision to defer. A skip alone is never a transfer.
        logFile(run?.files, "skip", file.path, file.size);
        skippedLarge.push(file.path);
      } else skip(file.path, file.size);
      continue;
    }
    const cached = index[fileId];
    const remoteFile = remote.get(fileId) ?? null;
    // New attachments need no comparison. Read the body only after the
    // preview has been accepted and smaller transfers have finished.
    if (!cached && !remoteFile && file.size >= LARGE_TRANSFER && !canDelta(file.path)) {
      if (planDisposition(pass, "upload") === "run")
        uploads.push({
          fileId,
          path: file.path,
          mac: "",
          encoding,
          mtime: file.mtime,
          size: file.size,
          parentRev: null,
          base: null,
          remote: null,
          inline: file.inline,
        });
      continue;
    }
    const head = ready.heads[fileId];
    const verified = plugin.verifiedFiles.get(file.path);
    if (
      policy &&
      automatic &&
      verified &&
      cached &&
      remoteFile &&
      cached.path === file.path &&
      !cached.pathDirty &&
      cached.encoding === encoding &&
      remoteFile.encoding === encoding &&
      remoteFile.contentMac === cached.contentMac &&
      verified.mac === cached.contentMac &&
      cached.rev === remoteRev(remoteFile) &&
      file.size === verified.size &&
      file.mtime === verified.mtime &&
      Date.now() - verified.at < policy.verifyMs
    ) {
      unchanged++;
      continue;
    }
    await assertCurrent(file.path);
    const mark = { mac: "", at: Date.now(), size: file.size, mtime: file.mtime };
    // Events during the asynchronous read remove the marker before it becomes usable.
    if (policy) plugin.verifiedFiles.set(file.path, mark);
    const plain = new Uint8Array(await file.readBinary());
    const mac = await fingerprint(ready, plain);
    if (plain.byteLength !== file.size) throw changed(file.path);
    mark.mac = mac;
    if (editing(file.path)) {
      deferCursor = true;
      continue;
    }
    before.set(fileId, mac);
    const action = decideSyncAction({
      local: { contentMac: mac, encoding },
      remote: remoteSide(remoteFile),
      base: baseOf(cached),
    });
    const pathDirty = cached?.path === file.path && cached.pathDirty === true;
    if (action.type === "unchanged" && remoteFile && destinations.has(fileId)) {
      const path = destinations.get(fileId)!;
      if (!shouldSync(plugin, path)) {
        deferCursor = true;
        excluded?.push(path);
      } else if (planDisposition(pass, "download") === "pending-pull") pendingPull++;
      else downloads.push({ file: remoteFile, countMiss: true });
      continue;
    }
    // An expired patch affects the next upload format (Bases.delta).
    // It must not cause an unchanged note to be uploaded on a timer.
    if (action.type === "unchanged" && !pathDirty) {
      const rev = remoteRev(remoteFile ?? {}) || cached?.rev;
      if (!cached?.syncedAt || cached.mtime !== file.mtime || cached.size !== file.size ||
          cached.rev !== rev || cached.encoding !== encoding || cached.contentMac !== mac) {
        metadataChanged = true;
        index[fileId] = syncedEntry(file.path, file.mtime, file.size, mac, encoding, rev,
          cached?.contentMac === mac ? cached.syncedAt : undefined);
      }
      if (!head && canDelta(file.path)) await ready.bases.save(fileId, mac, plain);
      unchanged++;
      continue;
    }
    if (action.type === "delete-local") {
      if (target) {
        deferCursor = true;
        continue;
      }
      localDeletes.push({ fileId, path: file.path, size: file.size, mac });
      continue;
    }
    if (action.type === "download") {
      if (!remoteFile) continue;
      if (remoteFile.size > fileLimit(plugin)) {
        skip(file.path, file.size);
        continue;
      }
      if (planDisposition(pass, "download") === "pending-pull") {
        pendingPull++;
        continue;
      }
      downloads.push({ file: remoteFile, countMiss: true });
      continue;
    }
    if (action.type === "upload" || (action.type === "unchanged" && pathDirty)) {
      if (plain.byteLength > fileLimit(plugin)) {
        skip(file.path, file.size);
        continue;
      }
      if (planDisposition(pass, "upload") === "skip") continue;
      uploads.push({
        fileId,
        path: file.path,
        mac,
        encoding,
        mtime: file.mtime,
        size: file.size,
        parentRev: action.type === "upload" ? action.parentRev : remoteRev(remoteFile ?? {}) || cached?.rev || null,
        base: cached ?? null,
        remote: remoteFile,
        renamed: pathDirty,
        inline: file.inline,
      });
      continue;
    }
    if (action.type === "conflict") {
      if (plain.byteLength > fileLimit(plugin) || (remoteFile && remoteFile.size > fileLimit(plugin))) {
        skip(file.path, file.size);
        continue;
      }
      // Settings are not prose, so there is nothing useful to merge or ask
      // about. The newer side wins; push-only still defers remote content.
      if (file.config && remoteFile) {
        const remoteMtime = typeof remoteFile.mtime === "number" ? remoteFile.mtime : 0;
        if (file.mtime > remoteMtime) {
          const disposition = planDisposition(pass, "upload");
          if (disposition === "pending-pull") pendingPull++;
          else if (disposition === "run") {
            uploads.push({
              fileId,
              path: file.path,
              mac,
              encoding,
              mtime: file.mtime,
              size: file.size,
              parentRev: remoteRev(remoteFile) || null,
              base: cached ?? null,
              remote: remoteFile,
              inline: file.inline,
            });
          }
        } else {
          const disposition = planDisposition(pass, "download");
          if (disposition === "pending-pull") pendingPull++;
          else if (disposition === "run") downloads.push({ file: remoteFile, countMiss: true });
        }
        continue;
      }
      if (planDisposition(pass, "conflict") === "pending-pull") {
        pendingPull++;
        continue;
      }
      conflictJobs.push({
        fileId,
        path: file.path,
        kind: action.kind === "local-deleted" ? "content" : action.kind,
        remote: remoteFile,
        base: cached ?? null,
        encoding,
      });
      continue;
    }
  }

  if (!target)
    for (const [fileId, cached] of Object.entries(index)) {
      throwIfCancelled(run);
      if (seen.has(fileId) || !shouldSync(plugin, cached.path)) continue;
      if (editing(cached.path)) {
        seen.add(fileId);
        deferCursor = true;
        continue;
      }
      if (await localFileExists(plugin, cached.path)) continue;
      const remoteFile = remote.get(fileId) ?? null;
      const action = decideSyncAction({
        local: null,
        remote: remoteSide(remoteFile),
        base: baseOf(cached),
      });
      if (action.type === "unchanged" || action.type === "delete-local") {
        delete index[fileId];
        metadataChanged = true;
        continue;
      }
      if (action.type === "delete-remote") {
        remoteDeletes.push(fileId);
        seen.add(fileId);
        continue;
      }
      if (action.type === "download" && remoteFile) {
        seen.add(fileId);
        if (remoteFile.size > fileLimit(plugin)) {
          skip(cached.path, cached.size);
          continue;
        }
        if (planDisposition(pass, "download") === "pending-pull") {
          pendingPull++;
          continue;
        }
        downloads.push({ file: remoteFile, countMiss: true });
        continue;
      }
      if (action.type === "conflict") {
        seen.add(fileId);
        if (remoteFile && remoteFile.size > fileLimit(plugin)) {
          skip(cached.path, cached.size);
          continue;
        }
        if (planDisposition(pass, "conflict") === "pending-pull") {
          pendingPull++;
          continue;
        }
        conflictJobs.push({
          fileId,
          path: cached.path,
          kind: "local-deleted",
          remote: remoteFile,
          base: cached,
          encoding,
        });
      }
    }

  if (!target)
    for (const remoteFile of remote.values()) {
      throwIfCancelled(run);
      if (seen.has(remoteFile.fileId)) continue;
      const known = index[remoteFile.fileId];
      if (known && !shouldSync(plugin, known.path)) continue;
      if (remoteFile.size > limit) {
        skip(remoteFile.fileId, remoteFile.size);
        continue;
      }
      if (planDisposition(pass, "download") === "pending-pull") {
        pendingPull++;
        continue;
      }
      downloads.push({ file: remoteFile, countMiss: false });
    }

  const limits: SyncLimits = {
    trashDays: plugin.settings.trashDays, trashMaxFiles: plugin.settings.trashMaxFiles,
    maxFiles: plugin.settings.vaultMaxFiles, maxBytes: plugin.settings.vaultMaxBytes,
  };
  const policyKey = JSON.stringify([ready.host, plugin.settings.accountId, ready.vaultId, limits]);
  const remoteLimits = ready.poll?.state.limits;
  const policyChanged = !target && policyKey !== plugin.settings.lastAppliedPolicy &&
    (!remoteLimits || (Object.keys(limits) as (keyof SyncLimits)[]).some(k => limits[k] !== remoteLimits[k]));

  const hasFileWork = () => uploads.length + downloads.length + conflictJobs.length + localDeletes.length + remoteDeletes.length > 0;
  const finishCheck = (unresolved: number) => {
    const settings = plugin.settings;
    const cursor = !deferCursor && loaded.cursor !== null ? loaded.cursor : settings.changeCursor;
    const pending = target ? settings.pendingPullCount : pass === "push" ? pendingPull : pass === "pull" ? unresolved : 0;
    if (run && (metadataChanged || policyChanged || cursor !== settings.changeCursor ||
        pending !== settings.pendingPullCount)) run.needsSave = true;
    if (metadataChanged || hasFileWork()) settings.index = index;
    settings.changeCursor = cursor;
    settings.pendingPullCount = pending;
  };
  // Check the actual queues, not counts of scanned, oversized or deferred
  // files. A cursor acknowledgement or mtime correction isn't a sync.
  if (!hasFileWork() && !run?.preview && !policyChanged) {
    throwIfCancelled(run);
    if (!target) plugin.settings.lastAppliedPolicy = policyKey;
    if (pass === "push" && pendingPull) deferCursor = true;
    finishCheck(0);
    return checkedOnly(plugin, run);
  }

  const replacing = uploads.filter((u) => u.remote && u.remote.contentMac !== u.mac);
  const incoming = downloads.filter((d) => before.has(d.file.fileId));
  const reasons = safetyReasons(
    {
      localDeletes: localDeletes.length + conflictJobs.filter((j) => j.kind === "remote-deleted").length,
      remoteDeletes: remoteDeletes.length + conflictJobs.filter((j) => j.kind === "local-deleted").length,
      localCount: files.length,
      remoteCount: remote.size,
      overwrites:
        replacing.length + incoming.length + conflictJobs.filter((j) => j.remote && before.has(j.fileId)).length,
      emptied:
        replacing.filter((u) => u.size === 0 && u.remote!.size > 0).length +
        incoming.filter((d) => d.file.size === 0 && index[d.file.fileId]?.size > 0).length,
    },
    policy,
  ).map(({ key, n }) => t(key, { n }));
  if (reasons.length && automatic) throw new UnsafeSyncError(t("guardPaused", { reasons: reasons.join(" · ") }));
  const preview = !!run?.preview || reasons.length > 0;
  const parallel = clampTransferParallel(plugin.settings.transferParallel);
  const budget = Math.min(policy?.batchBytes ?? 8 * 1024 * 1024, 16 * 1024 * 1024);
  if (preview) {
    for (const item of uploads) previews.push({ action: "upload", path: item.path, size: item.size });
    for (const item of localDeletes) previews.push({ action: "deleteLocal", path: item.path, size: item.size });
    for (const id of remoteDeletes)
      previews.push({ action: "deleteRemote", path: index[id].path, size: index[id].size });
    for (const item of conflictJobs) previews.push({ action: "conflict", path: item.path, size: 0 });
    for (const path of [...skippedLarge, ...(excluded ?? [])]) previews.push({ action: "skip", path, size: 0 });
    // Preview resolves names via batched metadata requests only. Never fetch
    // remote content before the user accepts the plan.
    const ignored = new Set<string>();
    for (const group of chunk(downloads, Math.min(100, ready.batchSize))) {
      throwIfCancelled(run);
      const urls = await ready.client.urlList(ready.vaultId, { downloads: group.map((d) => d.file.fileId) });
      const byId = new Map(urls.downloads.map((d) => [d.fileId, d]));
      for (const { file } of group) {
        const entry = byId.get(file.fileId);
        if (!entry || entry.rev !== file.rev || entry.contentMac !== file.contentMac)
          throw new StalePlanError(t("planExpired"));
        const path = await storedPath(plugin, ready, entry);
        const enabled = shouldSync(plugin, path);
        if (!enabled) ignored.add(file.fileId);
        else destinations.set(file.fileId, path);
        previews.push({ action: enabled ? "download" : "skip", path, size: file.size });
      }
    }
    if (ignored.size) {
      deferCursor = true;
      const kept = downloads.filter((d) => !ignored.has(d.file.fileId));
      downloads.length = 0;
      for (const entry of kept) downloads.push(entry);
    }
    if (pendingPull)
      previews.push({
        action: "pending",
        path: t("planPendingCount", { n: pendingPull }),
        size: 0,
        count: pendingPull,
      });
    const decision = await confirmPlan(plugin.app, ready.vaultName, previews, unchanged, reasons, run?.signal);
    throwIfCancelled(run);
    if (decision === "restore") {
      // A recovery choice never approves unrelated destructive work.
      deferCursor = true;
      uploads.length = downloads.length = localDeletes.length = conflictJobs.length = 0;
      for (const id of remoteDeletes) {
        const file = remote.get(id)!;
        if (file.size > limit) throw new StalePlanError(t("planRestoreSize"));
        downloads.push({ file, countMiss: true });
      }
      remoteDeletes.length = 0;
    }
    // Nothing has been applied. Reject a stale plan as a whole before the
    // first deletion, including changes made while the preview was open.
    for (const file of files) await assertCurrent(file.path);
    const absent = new Set(remoteDeletes.map((id) => index[id].path));
    for (const job of conflictJobs) if (job.kind === "local-deleted") absent.add(job.path);
    for (const { file } of downloads) {
      const path = destinations.get(file.fileId) ?? index[file.fileId]?.path;
      if (!path) throw new StalePlanError(t("planPathChanged"));
      if (!before.has(file.fileId) || path !== index[file.fileId]?.path) absent.add(path);
    }
    for (const path of absent) {
      if (editing(path) || (await localFileExists(plugin, path)) || plugin.app.vault.getAbstractFileByPath(path))
        throw changed(path);
    }
    if (loaded.cursor === null) throw new StalePlanError(t("planMissingCursor"));
    const check = await ready.client.changes(ready.vaultId, loaded.cursor);
    if (check.changes.length || check.more || check.cursor !== loaded.cursor) {
      throw new StalePlanError(t("planVaultChanged"));
    }
    throwIfCancelled(run);
    if (reasons.length) await (await import("./time-machine")).saveRestorePoint(plugin, t("planBookmark"), true);
  }
  throwIfCancelled(run);
  if (!target) {
    if (policyChanged) await ready.client.putPolicy({ ...limits, vaultId: ready.vaultId });
    throwIfCancelled(run);
    plugin.settings.lastAppliedPolicy = policyKey;
  }
  // A remote-only change may still resolve to an excluded path. Delay
  // reporting a download until its name has passed the local rules.
  let started = false;
  const startTransfer = () => {
    throwIfCancelled(run);
    if (started) return;
    started = true;
    run?.onTransfer?.();
  };
  if (uploads.length || localDeletes.length || remoteDeletes.length || conflictJobs.length) startTransfer();
  total = unchanged + localDeletes.length + remoteDeletes.length + uploads.length + downloads.length;
  const checkLocal = async (path: string, expected: string | null) => {
    throwIfCancelled(run);
    if (expected === null) {
      if (editing(path) || (await localFileExists(plugin, path))) throw changed(path);
      return null;
    }
    await assertCurrent(path);
    const current = await readLocalFile(plugin, path);
    if (
      !current ||
      current.plain.byteLength !== stats.get(path)?.size ||
      (expected && (await fingerprint(ready, current.plain)) !== expected)
    )
      throw changed(path);
    await assertCurrent(path);
    return current;
  };
  for (const batch of chunk(remoteDeletes, 10000)) {
    throwIfCancelled(run);
    for (const id of batch) {
      const path = index[id].path;
      if ((await localFileExists(plugin, path)) || editing(path))
        throw new StalePlanError(t("planReappeared", { path }));
    }
    throwIfCancelled(run);
    const result = await ready.client.deleteObjects(
      ready.vaultName,
      batch,
      files.length,
      false,
      Object.fromEntries(batch.map((id) => [id, remoteRev(remote.get(id) ?? {})])),
      preview,
    );
    if (result.deleted !== batch.length) throw new StalePlanError(t("planRemoteChanged"));
    for (const fileId of batch) {
      const path = index[fileId].path;
      logFile(run?.files, "delete-remote", path, index[fileId].size);
      await ready.bases.forget(fileId);
      delete index[fileId];
      removed++;
    }
  }
  for (const batch of chunk(localDeletes, Math.min(100, ready.batchSize))) {
    throwIfCancelled(run);
    const check = await ready.client.urlList(ready.vaultId, { downloads: batch.map((item) => item.fileId) });
    const missing = new Set(check.missing);
    if (check.downloads.length || batch.some((item) => !missing.has(item.fileId))) {
      throw new StalePlanError(t("planDeleteChanged"));
    }
    for (const item of batch) {
      throwIfCancelled(run);
      await checkLocal(item.path, item.mac);
      throwIfCancelled(run);
      await deleteLocalPath(plugin, item.path);
      logFile(run?.files, "delete-local", item.path, item.size);
      await ready.bases.forget(item.fileId);
      delete index[item.fileId];
      removed++;
    }
  }
  const enqueue = createSerial();
  const downloadWork = async (batch: typeof downloads) => {
    await runPoolMap(batch, parallel, async (item) => {
      throwIfCancelled(run);
      const id = item.file.fileId;
      try {
        const saved = await pullRemote(
          plugin,
          ready,
          item.file,
          index,
          enqueue,
          before.get(id),
          startTransfer,
          async (known, path) => {
            throwIfCancelled(run);
            if (destinations.has(id) && destinations.get(id) !== path) throw changed(path);
            const source = known ?? path;
            await checkLocal(source, before.get(id) ?? null);
            if (source !== path) await checkLocal(path, null);
            throwIfCancelled(run);
          },
        );
        if (saved) {
          downloaded++;
          logFile(run?.files, "download", index[id].path, item.file.size);
          plugin.showProgress(t("syncProgress", { done: progressCounts(), total }));
        } else if (item.countMiss) unchanged++;
      } catch (error) {
        logFile(run?.files, "failed", index[id]?.path ?? "", item.file.size);
        throw error;
      }
    });
  };
  const uploadWork = async (batch: typeof uploads) => {
    let uploadError: Error | null = null;
    throwIfCancelled(run);
    const prepared = await runPoolMap(batch, parallel, async (job) => {
      const local = await checkLocal(job.path, job.mac).catch((error) => {
        logFile(run?.files, "failed", job.path, job.size);
        throw error;
      });
      if (!local) throw new StalePlanError(t("planDeleted", { path: job.path }));
      if (!job.mac) {
        job.mac = await fingerprint(ready, local.plain);
        before.set(job.fileId, job.mac);
      }
      const input = { ...job, plain: local.plain };
      return {
        input,
        prepared: await prepareUpload(ready, input, () => {
          uploadProgress++;
          plugin.showProgress(t("syncProgress", { done: progressCounts(), total }));
        }),
      };
    });
    throwIfCancelled(run);
    for (const job of batch) await assertCurrent(job.path);
    throwIfCancelled(run);
    const putBatchStarted = Date.now();
    const outcomes = [];
    let group: BatchUploadRequest[] = [];
    let used = 0;
    for (const {
      prepared: { request },
    } of prepared) {
      const cost = new TextEncoder().encode(JSON.stringify(request.commit)).length + request.fileId.length + 160;
      if (policy && group.length && used + cost > policy.batchBytes) {
        outcomes.push(...(await ready.client.putObjects(group, parallel, run?.signal)));
        group = [];
        used = 0;
      }
      group.push(request);
      used += cost;
    }
    outcomes.push(...(await ready.client.putObjects(group, parallel, run?.signal)));
    throwIfCancelled(run);
    console.log(`[inkwell][perf] upload batch PUTs complete files=${batch.length} ms=${Date.now() - putBatchStarted}`);
    const byFile = new Map(prepared.map((item) => [item.prepared.request.fileId, item]));
    for (let outcome of outcomes) {
      const item = byFile.get(outcome.fileId);
      if (!item) continue;
      const { input } = item;
      // The age limit may have passed after the metadata check. Retry once under the same CAS.
      if ("error" in outcome && outcome.status === 428 && item.prepared.request.commit.liveDelta) {
        item.prepared = await prepareUpload(ready, input, () => {}, true);
        [outcome] = await ready.client.putObjects([item.prepared.request], parallel, run?.signal);
      }
      if ("result" in outcome) {
        const result = outcome.result;
        logFile(run?.files, "upload", input.path, input.size);
        if (!canDelta(input.path)) {
          await ready.bases.forget(input.fileId);
        } else if (item.prepared.delta) {
          await ready.bases.rememberTip(input.fileId, input.mac, input.size, item.prepared.delta);
        } else {
          await ready.bases.save(input.fileId, input.mac, input.plain, item.prepared.contentCipher);
        }
        index[input.fileId] = syncedEntry(
          input.path,
          input.mtime,
          input.size,
          input.mac,
          input.encoding,
          result.rev || input.remote?.rev,
        );
        uploaded++;
        if (
          item.prepared.request.commit.historyKind === "delta" &&
          result.historyKind !== "checkpoint" &&
          result.flush?.due &&
          result.rev > 0
        ) {
          const tip = {
            rev: result.rev,
            contentMac: result.contentMac,
            size: result.size,
            mtime: result.mtime,
            encoding: result.encoding,
          };
          const checkpoint = await storeCheckpoint(ready, input.fileId, item.prepared.contentCipher!, tip);
          noteCheckpoint(checkpoint, input.fileId, tip);
        }
      } else if ("conflict" in outcome) {
        if (preview) throw new StalePlanError(t("planFileChanged"));
        if (pass === "push") {
          pendingPull++;
        } else {
          conflictJobs.push({
            fileId: input.fileId,
            path: input.path,
            kind: outcome.conflict.file ? "content" : "remote-deleted",
            remote: outcome.conflict.file,
            base: input.base,
            encoding,
          });
        }
      } else {
        logFile(run?.files, "failed", input.path, input.size);
        console.warn(`[inkwell] upload failed path=${input.path}`, outcome.error);
        uploadError ??= new Error(t("uploadFailedFile", { path: input.path, message: outcome.error.message }));
      }
    }
    plugin.showProgress(t("syncProgress", { done: progressCounts(), total }));
    if (uploadError) throw uploadError;
  };

  // All large bodies are deferred until notes have landed in both directions.
  const queue = [
    ...transferGroups(downloads, ready.batchSize, budget, (d) => d.file.size).map((batch) => ({
      size: batch[batch.length - 1].file.size,
      work: () => downloadWork(batch),
    })),
    ...transferGroups(uploads, ready.batchSize, budget, (u) => u.size).map((batch) => ({
      size: batch[batch.length - 1].size,
      work: () => uploadWork(batch),
    })),
  ].sort((a, b) => a.size - b.size);
  let tailFailure: Error | undefined;
  for (const group of queue) {
    try {
      await group.work();
    } catch (error) {
      throwIfCancelled(run);
      if (
        group.size < LARGE_TRANSFER ||
        !(error instanceof Error) ||
        error instanceof StalePlanError ||
        error instanceof UnsafeSyncError ||
        error instanceof SyncCancelledError ||
        error instanceof SessionExpiredError ||
        error instanceof SyncConflictError
      )
        throw error;
      // An unavailable attachment must not starve the rest of the queue.
      tailFailure ??= error;
      deferCursor = true;
    }
  }

  const device = deviceLabel();
  let resolved = 0;
  let unresolved = 0;
  for (let i = 0; i < conflictJobs.length; i++) {
    const job = conflictJobs[i];
    throwIfCancelled(run);
    const local = await checkLocal(job.path, before.get(job.fileId) ?? null);
    let current: PendingConflict | null = await pendingConflict(ready, { ...job, localBytes: local?.plain ?? null });
    while (current) {
      const item: PendingConflict = current;
      current = null;
      throwIfCancelled(run);
      plugin.showProgress(t("conflictTitle", { index: i + 1, total: conflictJobs.length }));
      const policy = conflictPolicyForPass(
        normalizeSyncMode(plugin.settings.syncMode),
        pass,
        plugin.settings.conflictPolicy || "snapshot",
      );
      const view = conflictView(item, i + 1, conflictJobs.length);
      if (view.localText !== null && view.remoteText !== null && item.baseMac) {
        view.baseText = decodeUtf8((await ready.bases.common(item.fileId, item.baseMac)) ?? null);
      }
      const merged = cleanMerge(view.localText, view.remoteText, view.baseText ?? null);
      const needsReview =
        item.kind !== "content" ||
        !!item.attempt ||
        policy === "ask" ||
        (policy === "snapshot" && view.baseText != null && merged === null);
      const choice: ConflictChoice = needsReview
        ? await askConflict(plugin.app, view)
        : policy === "snapshot" && merged !== null
          ? { action: "merge", text: merged }
          : (autoChoice(policy, item) ?? (await askConflict(plugin.app, view)));
      throwIfCancelled(run);
      if (choice.action !== "skip") {
        if (item.kind === "remote-deleted" && choice.action === "remote") {
          const check = await ready.client.urlList(ready.vaultId, { downloads: [item.fileId] });
          if (check.downloads.length || !check.missing.includes(item.fileId))
            throw new StalePlanError(t("planRestored"));
        }
        if (item.attempt) {
          // A failed CAS must not replace text the user wrote in the meantime.
          const now = await readLocalFile(plugin, item.path);
          if (
            editing(item.path) ||
            !now ||
            !item.localBytes ||
            (await fingerprint(ready, now.plain)) !== (await fingerprint(ready, item.localBytes))
          )
            throw changed(item.path);
        } else await checkLocal(item.path, item.localBytes ? await fingerprint(ready, item.localBytes) : null);
        throwIfCancelled(run);
      }
      const outcome: "resolved" | "unresolved" | PendingConflict = await applyConflict(
        plugin,
        ready,
        index,
        item,
        choice,
        device,
        encoding,
      );
      logFile(
        run?.files,
        choice.action === "merge" && outcome === "resolved" ? "merge" : "conflict",
        item.path,
        item.localBytes?.length ?? 0,
      );
      if (outcome === "resolved") {
        resolved++;
        if (choice.action === "remote" && item.kind !== "remote-deleted") downloaded++;
        else if (choice.action === "local" && item.kind === "local-deleted") removed++;
        else if (choice.action === "remote" && item.kind === "remote-deleted") removed++;
        else if (choice.action === "both") uploaded += 2;
        else uploaded++;
      } else if (outcome === "unresolved") unresolved++;
      else if ((outcome.attempt ?? 0) > 1) unresolved++;
      else current = outcome;
    }
  }
  if (unresolved > 0) deferCursor = true;
  if (pass === "push" && pendingPull > 0) deferCursor = true;

  throwIfCancelled(run);
  // Keep history work queued until the next real vault transfer.
  const changedFiles = uploaded + downloaded + removed + resolved + unresolved;
  if (!target && changedFiles) await flushDueCheckpoints(plugin, ready, index);
  throwIfCancelled(run);

  if (tailFailure) {
    plugin.settings.index = index;
    throw tailFailure;
  }
  finishCheck(unresolved);
  const flushCounts = activeCheckpointRun?.counts ?? emptyCheckpointCounts();
  if (flushCounts.failed > 0) new Notice(t("historyFlushFailed", { n: flushCounts.failed }));
  if (!changedFiles) return checkedOnly(plugin, run);
  const large = skippedLarge.length ? t("large", { n: skippedLarge.length }) : "";
  const deleted = removed ? t("deleted", { n: removed }) : "";
  const resolvedNote = resolved ? t("conflictsResolved", { n: resolved }) : "";
  const leftNote = unresolved ? t("conflictsLeft", { n: unresolved }) : "";
  const flushNote = checkpointCountsMatter(flushCounts) ? t("historyFlushSummary", { ...flushCounts }) : "";
  const pullNote = pass === "push" && pendingPull > 0 ? t("pendingPullSummary", { n: pendingPull }) : "";
  plugin.settings.lastSyncSummary = t("summary", {
    vault: ready.vaultName,
    uploaded,
    downloaded,
    unchanged,
    large: `${deleted}${large}${resolvedNote}${leftNote}${flushNote}${pullNote}`,
  });
  return plugin.settings.lastSyncSummary;
}

interface PendingConflict {
  fileId: string;
  path: string;
  kind: "content" | "remote-deleted" | "local-deleted";
  localBytes: Uint8Array | null;
  remoteBytes: Uint8Array | null;
  remote: RemoteFile | null;
  baseRev: number | null;
  baseMac: string | null;
  encoding: Encoding;
  attempt?: number;
}

type ReadyClient = Awaited<ReturnType<typeof openBoundClient>>;

async function resolveRemotePaths(
  plugin: InkwellPlugin, ready: ReadyClient, files: RemoteFile[], ids: Map<string, string>, run?: SyncRun,
) {
  for (const group of chunk(files, Math.min(100, ready.batchSize))) {
    throwIfCancelled(run);
    const page = await ready.client.urlList(ready.vaultId, { downloads: group.map(file => file.fileId) });
    const items = new Map(page.downloads.map(item => [item.fileId, item]));
    for (const file of group) {
      const item = items.get(file.fileId);
      if (!item || !item.rev || item.rev !== file.rev || item.contentMac !== file.contentMac ||
          item.encoding !== file.encoding || (item.pathCipher.v === 0) !== (file.encoding === "plain")) {
        throw new StalePlanError(t("planRemoteChanged"));
      }
      const path = await storedPath(plugin, ready, item);
      if (ids.has(path) && ids.get(path) !== file.fileId) throw new StalePlanError(t("planPathChanged"));
      ids.set(path, file.fileId);
    }
  }
}

// The password dialog is the only entry into encryption changes. Timers,
// previews and ordinary sync can neither start nor reverse a conversion.
export async function changeVaultKey(
  plugin: InkwellPlugin, state: EncryptionState, action: KeyAction, password: string, run: SyncRun,
) {
  const settings = plugin.settings;
  const vaultId = state.id;
  const vaultName = settings.boundVault;
  const host = resolveSyncHost(settings.host);
  const account = settings.accountId;
  const token = settings.apiToken;
  const client = new SyncClient(host,token);
  const check = () => {
    throwIfCancelled(run);
    if (!account || settings.boundVaultId !== vaultId || settings.accountId !== account ||
        settings.boundAccountId !== account || settings.apiToken !== token || resolveSyncHost(settings.host) !== host) {
      throw new SyncCancelledError();
    }
  };
  check();
  const current = await client.encryption(vaultId);
  if (current.id !== state.id || current.conversion !== state.conversion || current.cursor !== state.cursor ||
      current.encrypted !== state.encrypted || current.box?.guard !== state.box?.guard) {
    throw new StalePlanError(t("planVaultChanged"));
  }
  check();
  const send = (command: EncryptionCommand) => client.changeEncryption(vaultId, command, settings.accessToken);
  if (action === "cancel-pending") {
    if (!pendingSetup(current) || current.requireEncryption) throw Error(t("serverEncrypt"));
    await send({action,cursor:current.cursor});
    check();
    return { secret:"", tag:"", encrypted:false, converted:true };
  }
  if (action === "unlock") {
    if (current.conversion || pendingSetup(current)) throw Error(t("conversionPending"));
    const unlocked = await verifyVaultPassword(client,current,password);
    check();
    return { secret:unlocked.secret, tag:unlocked.box?.guard ?? "", encrypted:current.encrypted, converted:false };
  }
  if (action === "decrypt" && current.requireEncryption) throw Error(t("serverEncrypt"));
  if (current.conversion && current.conversion !== action) throw Error(t("conversionPending"));
  const enabling = action === "encrypt";
  const fresh = enabling && !current.box && !current.hasProtectedData;
  const problem = fresh && passwordProblem(password);
  if (problem) throw Error(t(problem));
  const unlocked = fresh ? await createKeyBox(vaultId,password) : await verifyVaultPassword(client,current,password);
  const access = unlocked.box ? unlocked : await createKeyBox(vaultId,password,unlocked.secret);
  const keys = await deriveKeys(access.secret);
  const manifest = await client.manifest(vaultId);
  if (manifest.cursor !== current.cursor) throw new StalePlanError(t("planVaultChanged"));
  const health = await fetchHealth(host);
  const ready: ReadyClient = {
    host, client, vaultId, vaultName, keys, syncTrigger:"manual",
    batchSize: Math.max(1,Math.min(100, health.batchSize || 100)),
    bases:new Bases(JSON.stringify([host, account, vaultId]), keys, health.syncPolicy),
    heads:{},clockOffset:0,autoLimitFor:id=>clampAutoVersionLimit(settings.versionLimitOverrides[id] ?? settings.autoVersionLimit),
  };
  const converting = manifest.files.filter(file => file.encoding === (enabling ? "plain" : "e2ee"));
  if (converting.length !== (enabling ? current.plain : current.sealed)) throw new StalePlanError(t("planVaultChanged"));
  if (converting.some(file => file.size > fileLimit(plugin))) throw new StalePlanError(t("planRestoreSize"));
  const ids = new Map<string,string>();
  // Check all existing encrypted paths before any mutation, including resume.
  await resolveRemotePaths(plugin,ready,manifest.files,ids,run);
  const paths = new Map([...ids].map(([path, id]) => [id,path]));
  check();
  const started = current.conversion ? current : await send({
    action, cursor:current.cursor, proof:access.proof, box:current.box ? undefined : access.box!,
  });
  check();
  if (started.conversion) {
    settings.pendingPreview = true;
    await plugin.saveSettings();
  }
  const source = new Bases("",enabling ? null : keys);
  const destination: ReadyClient = { ...ready, keys: enabling ? keys : null, bases:new Bases("",enabling ? keys : null,health.syncPolicy) };
  let done = 0;
  for (const group of transferGroups(converting, Math.min(50,ready.batchSize), 8 * 1024 * 1024, f=>f.size)) {
    check();
    const page = await client.urlList(vaultId,{ downloads:group.map(file=>file.fileId) });
    const items = new Map(page.downloads.map(item=>[item.fileId,item]));
    for (const file of group) {
      check();
      const path = paths.get(file.fileId)!;
      const item = items.get(file.fileId);
      if (!item || item.encoding !== file.encoding || item.rev !== file.rev || item.contentMac !== file.contentMac ||
          item.size !== file.size || await storedPath(plugin,ready,item) !== path) {
        throw new StalePlanError(t("planRemoteChanged"));
      }
      const bytes = await source.materialize(item,()=>client.fetchCipher(item.url,item.sha256),false);
      const mac = await fingerprint(destination,bytes);
      check();
      await putFile(destination,file.fileId,path,bytes,mac,enabling ? "e2ee" : "plain",file.mtime,item.rev,false,access.proof);
      // No plaintext snapshot or patch from before the conversion should survive.
      await ready.bases.forget(file.fileId);
      plugin.showProgress(t(enabling ? "syncProgress" : "removingEncryption", { done: ++done, total: converting.length }),
        enabling ? "all" : "settings");
    }
  }
  check();
  if (started.conversion) {
    const tip = await client.encryption(vaultId);
    check();
    if (tip.conversion !== action || tip.box?.guard !== access.box?.guard) throw Error(t("planVaultChanged"));
    await send({action:"finish",cursor:tip.cursor,proof:access.proof});
  }
  check();
  return { secret:enabling ? access.secret : "", tag:enabling ? access.box!.guard : "", encrypted:enabling, converted:true };
}

async function loadRemote(plugin: InkwellPlugin, ready: ReadyClient, targetId?:string): Promise<{ remote: Map<string, RemoteFile>; cursor: number | null }> {
  if (targetId) {
    // One note should not replay a backlog for the whole vault. URL metadata
    // carries the current revision and MAC without reading an object body.
    const page=await ready.client.urlList(ready.vaultId,{downloads:[targetId]});
    const item=page.downloads.find(d=>d.fileId===targetId);
    if (!item && !page.missing.includes(targetId)) throw new Error("Incomplete file metadata");
    return {remote:item?new Map([[targetId,item]]):new Map(),cursor:null};
  }
  const saved = plugin.settings.changeCursor;
  if (!(ready.keys && plugin.settings.pendingPreview) && typeof saved === "number" && indexReady(plugin.settings.index) &&
      (!ready.poll || ready.poll.page.cursor >= saved)) {
    try {
      const remote = remoteSnapshot(plugin.settings.index);
      let since = saved;
      let cursor = saved;
      for (let pageNo = 0; pageNo < 100; pageNo++) {
        const page = pageNo === 0 && ready.poll?.page.since === since
          ? ready.poll.page : await ready.client.changes(ready.vaultId, since);
        if (!page || !Array.isArray(page.changes) || typeof page.cursor !== "number") {
          throw new Error("The changes response was incomplete");
        }
        for (const change of page.changes) applyChange(remote, change);
        cursor = page.cursor;
        if (!page.more || page.cursor <= since) return { remote, cursor: usableCursor(cursor, remote) };
        since = page.cursor;
      }
      throw new Error("The change log is too long");
    } catch (error) {
      console.warn("Incremental sync failed; falling back to the full manifest", error);
    }
  }
  const manifest = await ready.client.manifest(ready.vaultId);
  const remote = new Map<string, RemoteFile>();
  for (const file of manifest.files) remote.set(file.fileId, { ...file, rev: remoteRev(file) });
  const cursor = typeof manifest.cursor === "number" && Number.isSafeInteger(manifest.cursor) && manifest.cursor >= 0
    ? manifest.cursor
    : null;
  return { remote, cursor: usableCursor(cursor, remote) };
}

function indexReady(index: Record<string, FileIndexEntry>): boolean {
  return Object.values(index).every((entry) =>
    typeof entry.rev === "number" && entry.rev > 0 && (entry.encoding === "plain" || entry.encoding === "e2ee"));
}

function usableCursor(cursor: number | null, remote: Map<string, RemoteFile>): number | null {
  if (cursor === null) return null;
  for (const file of remote.values()) {
    if (remoteRev(file) <= 0) return null;
  }
  return cursor;
}

function remoteSnapshot(index: Record<string, FileIndexEntry>): Map<string, RemoteFile> {
  const remote = new Map<string, RemoteFile>();
  for (const [fileId, entry] of Object.entries(index)) {
    if (typeof entry.rev !== "number" || entry.rev <= 0) continue;
    if (entry.encoding !== "plain" && entry.encoding !== "e2ee") continue;
    remote.set(fileId, {
      fileId,
      contentMac: entry.contentMac,
      size: entry.size,
      mtime: entry.mtime,
      updatedAt: entry.syncedAt ?? 0,
      encoding: entry.encoding,
      rev: entry.rev,
    });
  }
  return remote;
}

function applyChange(remote: Map<string, RemoteFile>, change: ChangeEntry): void {
  if (change.op === "delete") {
    remote.delete(change.fileId);
    return;
  }
  remote.set(change.fileId, {
    fileId: change.fileId,
    contentMac: change.contentMac,
    size: change.size,
    mtime: change.mtime,
    updatedAt: change.updatedAt,
    encoding: change.encoding,
    rev: remoteRev(change),
  });
}

function remoteSide(file: RemoteFile | null): { contentMac: string; encoding: Encoding; rev: number } | null {
  if (!file) return null;
  return { contentMac: file.contentMac, encoding: file.encoding, rev: remoteRev(file) };
}

function baseOf(entry: FileIndexEntry | undefined): { rev?: number; contentMac: string } | null {
  if (!entry) return null;
  return { rev: entry.rev, contentMac: entry.contentMac };
}

function syncedEntry(
  path: string,
  mtime: number,
  size: number,
  contentMac: string,
  encoding: Encoding,
  rev: number | undefined,
  syncedAt = Date.now(),
): FileIndexEntry {
  const entry: FileIndexEntry = { path, mtime, size, contentMac, encoding, syncedAt };
  if (typeof rev === "number" && rev > 0) entry.rev = rev;
  return entry;
}

async function fingerprint(ready: ReadyClient, plain: Uint8Array): Promise<string> {
  return ready.keys ? contentMac(ready.keys.idKey, plain) : plainMac(plain);
}

async function putFile(
  ready: ReadyClient,
  fileId: string,
  path: string,
  plain: Uint8Array,
  mac: string,
  encoding: Encoding,
  mtime: number,
  parentRev: number | null,
  renamed = false,
  conversionProof?: string,
): Promise<PutResult> {
  const contentCipher = ready.keys
    ? await sealBytes(ready.keys.encKey, plain, bodyAad(fileId), true)
    : { v: 0 as const, raw: bytesToBase64(plain) };
  const history: Awaited<ReturnType<typeof historyUpload>> = conversionProof
    ? {syncTrigger:"manual", autoLimit:ready.autoLimitFor(fileId), historyKind:"checkpoint"}
    : await historyUpload(ready, fileId, plain, parentRev, path);
  const result = await ready.client.putObject(fileId, {
    conversionProof,
    vault: ready.vaultName,
    vaultId: ready.vaultId,
    pathCipher: ready.keys
      ? await sealBytes(ready.keys.encKey, new TextEncoder().encode(path), `path:${fileId}`, true)
      : { v: 0, raw: bytesToBase64(new TextEncoder().encode(path)) },
    pathMac: await fingerprint(ready, new TextEncoder().encode(path)),
    renamed,
    skipHistory: !canDelta(path),
    contentCipher,
    contentMac: mac,
    size: plain.byteLength,
    mtime,
    encoding,
    parentRev,
  }, history, isInlineObsidianConfigPath(path), ready.bases.policy);
  if (conversionProof) return result;
  if (canDelta(path)) await ready.bases.save(fileId, mac, plain, contentCipher);
  else await ready.bases.forget(fileId);
  if (history.historyKind === "delta" && result.historyKind !== "checkpoint" && result.flush?.due && result.rev > 0) {
    const tip = {
      rev: result.rev,
      contentMac: result.contentMac,
      size: result.size,
      mtime: result.mtime,
      encoding: result.encoding,
    };
    const outcome = await storeCheckpoint(ready, fileId, contentCipher, tip);
    noteCheckpoint(outcome, fileId, tip, history.syncTrigger);
  }
  return result;
}

interface PreparedUpload {
  delta?: LiveDelta;
  request: BatchUploadRequest;
  contentCipher?: PayloadCipher;
}

async function prepareUpload(
  ready: ReadyClient,
  input: Parameters<typeof uploadTracked>[3],
  onUploaded: () => void,
  forceFull = false,
): Promise<PreparedUpload> {
  const head = ready.heads[input.fileId];
  const liveDelta = canDelta(input.path) && !forceFull && input.parentRev && !input.renamed && input.remote && input.remote.encoding === input.encoding &&
    input.remote.contentMac === input.base?.contentMac && input.remote.contentMac !== input.mac
    ? await ready.bases.delta(input.fileId, input.remote.contentMac, input.plain, head, Date.now() + ready.clockOffset)
    : undefined;
  const contentCipher = liveDelta ? undefined : await envelope(ready.keys, input.plain, bodyAad(input.fileId));
  const history = await historyUpload(ready, input.fileId, input.plain, input.parentRev, input.path);
  const content = contentCipher ? JSON.stringify(contentCipher) : "";
  const bytes = new TextEncoder().encode(content).byteLength;
  const pathCipher = ready.keys
    ? await sealBytes(ready.keys.encKey, new TextEncoder().encode(input.path), `path:${input.fileId}`, true)
    : { v: 0, raw: bytesToBase64(new TextEncoder().encode(input.path)) };
  const commit: Record<string, unknown> = {
    vault: ready.vaultName,
    vaultId: ready.vaultId,
    pathCipher,
    pathMac: await fingerprint(ready, new TextEncoder().encode(input.path)),
    renamed: input.renamed === true,
    skipHistory: !canDelta(input.path),
    liveDelta,
    compact: !!head && !liveDelta,
    parentMac: input.parentRev ? input.remote?.contentMac : undefined,
    contentMac: input.mac,
    size: input.plain.length,
    mtime: input.mtime,
    encoding: input.encoding,
    parentRev: input.parentRev,
    parent_rev: input.parentRev,
    ...(history.syncTrigger ? { syncTrigger: history.syncTrigger } : {}),
    ...(typeof history.autoLimit === "number" ? { autoLimit: history.autoLimit } : {}),
    ...(history.historyKind ? { historyKind: history.historyKind } : {}),
    ...(history.patchCipher ? { patchCipher: history.patchCipher } : {}),
    ...(history.historyKind === "checkpoint" && includeCheckpoint(ready.bases.policy, bytes, input.inline ?? isInlineObsidianConfigPath(input.path))
      ? { checkpointCipher: contentCipher }
      : {}),
  };
  return {
    contentCipher,
    delta: liveDelta,
    request: {
      fileId: input.fileId,
      parentRev: input.parentRev,
      bytes,
      sha256: sha256Hex(content),
      content,
      commit,
      label: input.path,
      inline: input.inline ?? isInlineObsidianConfigPath(input.path),
      onUploaded,
    },
  };
}

async function historyUpload(
  ready: ReadyClient,
  fileId: string,
  plain: Uint8Array,
  parentRev: number | null,
  path:string,
): Promise<{ syncTrigger: SyncTrigger; autoLimit: number; historyKind?: "delta" | "checkpoint"; patchCipher?: PayloadCipher; skipHistory?:boolean }> {
  const syncTrigger = ready.syncTrigger;
  const autoLimit = ready.autoLimitFor(fileId);
  if (!canDelta(path)) return {syncTrigger,autoLimit,skipHistory:true};
  if (ready.bases.policy || planHistoryKind({ syncTrigger, hasParent: parentRev !== null, patchBytes: parentRev === null ? null : 0 }) === "checkpoint") {
    return { syncTrigger, autoLimit, historyKind: "checkpoint" };
  }
  try {
    const base = await downloadPlain(ready, fileId);
    const patch = diffBytes(base, plain);
    if (planHistoryKind({ syncTrigger, hasParent: true, patchBytes: patch.byteLength }) !== "delta") {
      return { syncTrigger, autoLimit, historyKind: "checkpoint" };
    }
    const patchCipher = ready.keys
      ? await sealBytes(ready.keys.encKey, patch, patchAad(fileId), true)
      : { v: 0 as const, raw: bytesToBase64(patch) };
    return { syncTrigger, autoLimit, historyKind: "delta", patchCipher };
  } catch (error) {
    console.warn("History patch fell back to a checkpoint", error);
    return { syncTrigger, autoLimit, historyKind: "checkpoint" };
  }
}

type CheckpointTip = { rev: number; contentMac: string; size: number; mtime: number; encoding: Encoding };
type CheckpointOutcome = "flushed" | "skippedDiverged" | "skippedTipMoved" | "failed";

function noteCheckpoint(
  outcome: CheckpointOutcome,
  fileId: string,
  tip?: CheckpointTip,
  syncTrigger: SyncTrigger = "auto",
): void {
  const run = activeCheckpointRun;
  if (!run) return;
  run.tried.add(fileId);
  run.counts[outcome] += 1;
  const queue = run.plugin.settings.checkpointRetries;
  if (outcome === "failed" && tip && tip.rev > 0) {
    run.plugin.settings.checkpointRetries = rememberCheckpointRetry(queue, {
      fileId,
      tipRev: tip.rev,
      contentMac: tip.contentMac,
      size: tip.size,
      mtime: tip.mtime,
      encoding: tip.encoding,
      syncTrigger,
    });
    return;
  }
  if (outcome !== "failed") {
    run.plugin.settings.checkpointRetries = forgetCheckpointRetry(queue, fileId);
  }
}

async function storeCheckpoint(
  ready: ReadyClient,
  fileId: string,
  contentCipher: PayloadCipher,
  tip: CheckpointTip,
  syncTrigger: SyncTrigger = "auto",
): Promise<Exclude<CheckpointOutcome, "skippedDiverged">> {
  try {
    await ready.client.putCheckpoint(fileId, {
      vault: ready.vaultName,
      vaultId: ready.vaultId,
      contentCipher,
      contentMac: tip.contentMac,
      size: tip.size,
      mtime: tip.mtime,
      encoding: tip.encoding,
      tipRev: tip.rev,
      syncTrigger,
    });
    return "flushed";
  } catch (error) {
    const kind = checkpointFailureKind(error);
    if (kind === "failed") console.warn("Could not store a history checkpoint", error);
    return kind;
  }
}

async function flushDueCheckpoints(
  plugin: InkwellPlugin,
  ready: ReadyClient,
  index: Record<string, FileIndexEntry>,
): Promise<void> {
  await retryQueuedCheckpoints(plugin, ready, index);
  let due: { files?: { fileId: string }[] };
  try {
    due = ready.poll && ready.syncTrigger === "auto"
      ? { files: ready.poll.flush.map(fileId => ({ fileId })) }
      : await ready.client.historyFlush(ready.vaultId, ready.syncTrigger);
  } catch (error) {
    console.warn("Could not list history checkpoints that are due", error);
    const run = activeCheckpointRun;
    if (run) run.counts.failed += 1;
    return;
  }
  for (const item of due.files ?? []) {
    if (activeCheckpointRun?.tried.has(item.fileId)) continue;
    const entry = index[item.fileId];
    if (!entry || !canDelta(entry.path) || typeof entry.rev !== "number" || entry.rev < 1) {
      noteCheckpoint("skippedDiverged", item.fileId);
      continue;
    }
    const file = plugin.app.vault.getAbstractFileByPath(entry.path);
    if (!(file instanceof TFile)) {
      noteCheckpoint("skippedDiverged", item.fileId);
      continue;
    }
    const tip: CheckpointTip = {
      rev: entry.rev,
      contentMac: entry.contentMac,
      size: entry.size,
      mtime: entry.mtime,
      encoding: entry.encoding === "plain" ? "plain" : "e2ee",
    };
    try {
      const plain = new Uint8Array(await plugin.app.vault.readBinary(file));
      const mac = await fingerprint(ready, plain);
      if (mac !== entry.contentMac) {
        noteCheckpoint("skippedDiverged", item.fileId);
        continue;
      }
      const contentCipher = ready.keys
        ? await sealBytes(ready.keys.encKey, plain, bodyAad(item.fileId), true)
        : { v: 0 as const, raw: bytesToBase64(plain) };
      const outcome = await storeCheckpoint(ready, item.fileId, contentCipher, {
        ...tip,
        contentMac: mac,
        size: plain.byteLength,
      }, ready.syncTrigger);
      noteCheckpoint(outcome, item.fileId, { ...tip, contentMac: mac, size: plain.byteLength }, ready.syncTrigger);
    } catch (error) {
      console.warn("Could not checkpoint an aged history window", error);
      noteCheckpoint("failed", item.fileId, tip, ready.syncTrigger);
    }
  }
}

async function retryQueuedCheckpoints(
  plugin: InkwellPlugin,
  ready: ReadyClient,
  index: Record<string, FileIndexEntry>,
): Promise<void> {
  const queued = Object.values(plugin.settings.checkpointRetries ?? {});
  for (const retry of queued) {
    activeCheckpointRun?.tried.add(retry.fileId);
    const entry = index[retry.fileId];
    const file = entry ? plugin.app.vault.getAbstractFileByPath(entry.path) : null;
    const tip: CheckpointTip = {
      rev: retry.tipRev,
      contentMac: retry.contentMac,
      size: retry.size,
      mtime: retry.mtime,
      encoding: retry.encoding,
    };
    if (!(file instanceof TFile) || !entry || !canDelta(entry.path) || entry.rev !== retry.tipRev || entry.contentMac !== retry.contentMac) {
      noteCheckpoint("skippedDiverged", retry.fileId);
      continue;
    }
    try {
      const plain = new Uint8Array(await plugin.app.vault.readBinary(file));
      const mac = await fingerprint(ready, plain);
      if (mac !== retry.contentMac) {
        noteCheckpoint("skippedDiverged", retry.fileId);
        continue;
      }
      const contentCipher = ready.keys
        ? await sealBytes(ready.keys.encKey, plain, bodyAad(retry.fileId), true)
        : { v: 0 as const, raw: bytesToBase64(plain) };
      const outcome = await storeCheckpoint(ready, retry.fileId, contentCipher, tip, retry.syncTrigger);
      noteCheckpoint(outcome, retry.fileId, tip, retry.syncTrigger);
    } catch (error) {
      console.warn("Could not retry a history checkpoint", error);
      noteCheckpoint("failed", retry.fileId, tip, retry.syncTrigger);
    }
  }
}

export async function applyRestoredFile(
  plugin: InkwellPlugin,
  fileId: string,
  path: string,
  bytes: Uint8Array,
  meta: { mtime: number; contentMac: string; encoding: Encoding; rev: number },
): Promise<void> {
  await writeVaultFile(plugin.app.vault, path, bytes);
  stampMtime(plugin, path, meta.mtime);
  const stat = fileStat(plugin, path, meta.mtime, bytes.byteLength);
  plugin.settings.index[fileId] = syncedEntry(path, stat.mtime, stat.size, meta.contentMac, meta.encoding, meta.rev);
  plugin.markClean(path);
  await plugin.saveSettings();
}

async function uploadTracked(
  plugin: InkwellPlugin,
  ready: ReadyClient,
  index: Record<string, FileIndexEntry>,
  input: {
    fileId: string;
    path: string;
    plain: Uint8Array;
    mac: string;
    encoding: Encoding;
    mtime: number;
    size: number;
    parentRev: number | null;
    base: FileIndexEntry | null;
    remote: RemoteFile | null;
    renamed?: boolean;
    inline?: boolean;
  },
  deferConflict = false,
): Promise<"uploaded" | PendingConflict | "deferred"> {
  try {
    const result = await putFile(ready, input.fileId, input.path, input.plain, input.mac, input.encoding, input.mtime, input.parentRev, input.renamed === true);
    index[input.fileId] = syncedEntry(input.path, input.mtime, input.size, input.mac, input.encoding, result.rev || input.remote?.rev);
    return "uploaded";
  } catch (error) {
    if (!(error instanceof SyncConflictError)) throw error;
    if (deferConflict) return "deferred";
    return pendingFromError(ready, input.fileId, input.path, input.plain, input.base, input.encoding, error, 0);
  }
}

async function pendingConflict(
  ready: ReadyClient,
  input: {
    fileId: string;
    path: string;
    kind: PendingConflict["kind"];
    localBytes: Uint8Array | null;
    remote: RemoteFile | null;
    base: FileIndexEntry | null;
    encoding: Encoding;
  },
): Promise<PendingConflict> {
  // Missing blobs and broken URLs are read errors, never tombstones.
  const kind = input.kind;
  const remoteBytes = input.remote && kind !== "remote-deleted"
    ? await downloadPlain(ready, input.fileId, input.remote) : null;
  return {
    fileId: input.fileId,
    path: input.path,
    kind,
    localBytes: input.localBytes,
    remoteBytes,
    remote: kind === "remote-deleted" ? null : input.remote,
    baseRev: input.base?.rev && input.base.rev > 0 ? input.base.rev : null,
    baseMac: input.base?.contentMac ?? null,
    encoding: input.encoding,
  };
}

async function pendingFromError(
  ready: ReadyClient,
  fileId: string,
  path: string,
  localBytes: Uint8Array | null,
  base: FileIndexEntry | null,
  encoding: Encoding,
  error: SyncConflictError,
  attempt: number,
): Promise<PendingConflict> {
  if (!error.file) {
    return {
      fileId,
      path,
      kind: "remote-deleted",
      localBytes,
      remoteBytes: null,
      remote: null,
      baseRev: base?.rev && base.rev > 0 ? base.rev : null,
      baseMac: base?.contentMac ?? null,
      encoding,
      attempt,
    };
  }
  const remoteBytes = await downloadPlain(ready, fileId, error.file);
  return {
    fileId,
    path,
    kind: "content",
    localBytes,
    remoteBytes,
    remote: error.file,
    baseRev: base?.rev && base.rev > 0 ? base.rev : null,
    baseMac: base?.contentMac ?? null,
    encoding,
    attempt,
  };
}

async function downloadPlain(ready: ReadyClient, fileId: string, expected?: RemoteFile): Promise<Uint8Array> {
  const item = await downloadItem(ready, fileId);
  if (expected && (remoteRev(item)!==remoteRev(expected) || item.contentMac!==expected.contentMac)) {
    throw new StalePlanError(t("planRemoteChanged"));
  }
  return ready.bases.materialize(item, () => ready.client.fetchCipher(item.url, item.sha256), false);
}

async function downloadItem(ready: ReadyClient, fileId: string) {
  const page = await ready.client.urlList(ready.vaultId, { downloads: [fileId] });
  const item = page.downloads.find(entry => entry.fileId === fileId);
  if (!item) throw new Error("This file is not on the server");
  return item;
}

function conflictView(item: PendingConflict, index: number, total: number): ConflictView {
  const markdown = canDelta(item.path);
  return {
    index,
    total,
    path: item.path,
    kind: item.kind,
    localText: markdown ? decodeUtf8(item.localBytes) : null,
    remoteText: markdown ? decodeUtf8(item.remoteBytes) : null,
    baseRev: item.baseRev,
    baseMac: item.baseMac,
    remoteRev: item.remote ? remoteRev(item.remote) || null : null,
    remoteMac: item.remote?.contentMac ?? null,
  };
}

function decodeUtf8(bytes: Uint8Array | null): string | null {
  if (!bytes) return null;
  if (bytes.byteLength === 0) return "";
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\u0000")) return null;
    return text;
  } catch {
    return null;
  }
}

async function applyConflict(
  plugin: InkwellPlugin,
  ready: ReadyClient,
  index: Record<string, FileIndexEntry>,
  item: PendingConflict,
  choice: ConflictChoice,
  device: string,
  encoding: Encoding,
): Promise<"resolved" | "unresolved" | PendingConflict> {
  if (choice.action === "skip") return "unresolved";
  if (item.kind === "remote-deleted") {
    if (choice.action === "remote") {
      await deleteVaultPath(plugin, item.path);
      await ready.bases.forget(item.fileId);
      delete index[item.fileId];
      return "resolved";
    }
    if (choice.action === "local") return uploadCurrent(plugin, ready, index, item, null, encoding);
    return "unresolved";
  }
  if (item.kind === "local-deleted") {
    if (choice.action === "local") {
      const result=await ready.client.deleteObjects(ready.vaultName, [item.fileId], plugin.app.vault.getFiles().length, false,
        item.remote ? { [item.fileId]: remoteRev(item.remote) } : undefined, true);
      if (result.deleted!==1) throw new StalePlanError(t("planDeleteChanged"));
      await ready.bases.forget(item.fileId);
      delete index[item.fileId];
      return "resolved";
    }
    if (choice.action === "remote" && item.remote && item.remoteBytes) {
      await writeVaultFile(plugin.app.vault, item.path, item.remoteBytes);
      stampMtime(plugin, item.path, item.remote.mtime);
      const stat = fileStat(plugin, item.path, item.remote.mtime, item.remoteBytes.byteLength);
      index[item.fileId] = syncedEntry(item.path, stat.mtime, stat.size, item.remote.contentMac, item.remote.encoding, remoteRev(item.remote));
      return "resolved";
    }
    return "unresolved";
  }
  if (choice.action === "remote" && item.remote && item.remoteBytes) {
    await writeVaultFile(plugin.app.vault, item.path, item.remoteBytes);
    stampMtime(plugin, item.path, item.remote.mtime);
    const stat = fileStat(plugin, item.path, item.remote.mtime, item.remoteBytes.byteLength);
    index[item.fileId] = syncedEntry(item.path, stat.mtime, stat.size, item.remote.contentMac, item.remote.encoding, remoteRev(item.remote));
    return "resolved";
  }
  if (choice.action === "local") {
    const parent = item.remote && remoteRev(item.remote) > 0 ? remoteRev(item.remote) : null;
    return uploadCurrent(plugin, ready, index, item, parent, encoding);
  }
  if (choice.action === "both" && item.remoteBytes) {
    const copyPath = await conflictCopyPath(plugin, item.path, device, new Date());
    await writeVaultFile(plugin.app.vault, copyPath, item.remoteBytes);
    new Notice(t("conflictCopy", { path: copyPath }));
    const parent = item.remote && remoteRev(item.remote) > 0 ? remoteRev(item.remote) : null;
    const localOutcome = await uploadCurrent(plugin, ready, index, item, parent, encoding);
    if (localOutcome !== "resolved") return localOutcome;
    try {
      await uploadFreshPath(plugin, ready, index, copyPath, item.remoteBytes, item.remote?.encoding ?? encoding, null);
    } catch (error) {
      if (!(error instanceof SyncConflictError)) throw error;
    }
    return "resolved";
  }
  if (choice.action === "merge") {
    const bytes = new TextEncoder().encode(choice.text);
    if (bytes.byteLength > fileLimit(plugin)) return "unresolved";
    await writeVaultFile(plugin.app.vault, item.path, bytes);
    const mac = await fingerprint(ready, bytes);
    const stat = fileStat(plugin, item.path, Date.now(), bytes.byteLength);
    const parent = item.remote && remoteRev(item.remote) > 0 ? remoteRev(item.remote) : null;
    try {
      const result = await putFile(ready, item.fileId, item.path, bytes, mac, encoding, stat.mtime, parent);
      index[item.fileId] = syncedEntry(item.path, stat.mtime, stat.size, mac, encoding, result.rev);
      return "resolved";
    } catch (error) {
      if (!(error instanceof SyncConflictError)) throw error;
      return pendingFromError(ready, item.fileId, item.path, bytes, index[item.fileId] ?? null, encoding, error, (item.attempt ?? 0) + 1);
    }
  }
  return "unresolved";
}

async function uploadCurrent(
  plugin: InkwellPlugin,
  ready: ReadyClient,
  index: Record<string, FileIndexEntry>,
  item: PendingConflict,
  parentRev: number | null,
  encoding: Encoding,
): Promise<"resolved" | PendingConflict | "unresolved"> {
  const local = await readLocalFile(plugin, item.path);
  if (!local) return "unresolved";
  const { plain } = local;
  if (plain.byteLength > fileLimit(plugin)) return "unresolved";
  const mac = await fingerprint(ready, plain);
  try {
    const result = await putFile(ready, item.fileId, item.path, plain, mac, encoding, local.mtime, parentRev);
    index[item.fileId] = syncedEntry(item.path, local.mtime, local.size, mac, encoding, result.rev);
    return "resolved";
  } catch (error) {
    if (!(error instanceof SyncConflictError)) throw error;
    return pendingFromError(ready, item.fileId, item.path, plain, index[item.fileId] ?? null, encoding, error, (item.attempt ?? 0) + 1);
  }
}

async function uploadFreshPath(
  plugin: InkwellPlugin,
  ready: ReadyClient,
  index: Record<string, FileIndexEntry>,
  path: string,
  plain: Uint8Array,
  encoding: Encoding,
  parentRev: number | null,
): Promise<void> {
  const fileId = ready.keys
    ? await fileIdForPath(ready.keys.idKey, path, ready.vaultName)
    : await plainFileId(ready.vaultName, path);
  const mac = await fingerprint(ready, plain);
  const stat = fileStat(plugin, path, Date.now(), plain.byteLength);
  const result = await putFile(ready, fileId, path, plain, mac, encoding, stat.mtime, parentRev);
  index[fileId] = syncedEntry(path, stat.mtime, stat.size, mac, encoding, result.rev);
}

async function deleteVaultPath(plugin: InkwellPlugin, path: string): Promise<void> {
  await deleteLocalPath(plugin, path);
}

function fileStat(plugin: InkwellPlugin, path: string, fallbackMtime: number, fallbackSize: number): { mtime: number; size: number } {
  const file = plugin.app.vault.getAbstractFileByPath(path);
  if (file instanceof TFile) return { mtime: file.stat.mtime, size: file.stat.size };
  return { mtime: fallbackMtime, size: fallbackSize };
}

async function writeConfigFile(vault: Vault, path: string, data: Uint8Array): Promise<void> {
  const adapter = vault.adapter;
  const folders = path.split("/");
  folders.pop();
  let current = "";
  for (const folder of folders) {
    current = current ? `${current}/${folder}` : folder;
    if (!(await adapter.exists(current))) {
      try {
        await adapter.mkdir(current);
      } catch (error) {
        if (!(await adapter.exists(current))) throw error;
      }
    }
  }
  if (await adapter.exists(path)) {
    const stat = await adapter.stat(path);
    if (stat && stat.type === "folder") throw new Error(t("folderConflict", { path }));
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  await adapter.writeBinary(path, copy.buffer);
}

function deviceLabel(): string {
  let name = "device";
  try {
    const os = require("os") as { hostname?: () => string };
    const host = os.hostname?.()?.trim();
    if (host) name = host;
  } catch {
    name = "device";
  }
  const cleaned = name.replace(/[\\/:*?"<>|]/g, "-").replace(/\s+/g, " ").trim();
  return (cleaned || "device").slice(0, 40);
}

async function conflictCopyPath(plugin: InkwellPlugin, path: string, device: string, when: Date): Promise<string> {
  const vault = plugin.app.vault;
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  const pad = (part: number) => String(part).padStart(2, "0");
  const stamp = `${when.getFullYear()}${pad(when.getMonth() + 1)}${pad(when.getDate())}${pad(when.getHours())}${pad(when.getMinutes())}`;
  const label = `Conflicted copy ${device} ${stamp}`;
  let candidate = `${dir}${stem} (${label})${ext}`;
  let n = 2;
  while (await localFileExists(plugin, candidate)) {
    candidate = `${dir}${stem} (${label} ${n})${ext}`;
    n++;
  }
  return candidate;
}

async function storedPath(plugin: InkwellPlugin, ready: ReadyClient, stored: DownloadUrl): Promise<string> {
  return safeVaultPath(
    new TextDecoder().decode(await openBytes(ready.keys?.encKey ?? null, stored.pathCipher, `path:${stored.fileId}`)),
    plugin.settings.obsidianConfig,
    plugin.app.vault.configDir || ".obsidian",
    true,
  );
}

async function pullRemote(
  plugin: InkwellPlugin,
  ready: Awaited<ReturnType<typeof openBoundClient>>,
  remoteFile: RemoteFile,
  index: InkwellPlugin["settings"]["index"],
  enqueue: <T>(fn: () => Promise<T>) => Promise<T>,
  localMac: string | undefined,
  startTransfer: () => void,
  guard: (known: string | undefined, path: string) => Promise<void>,
): Promise<boolean> {
  if (remoteFile.size > fileLimit(plugin)) return false;
  const known = index[remoteFile.fileId]?.path;
  if (known && !shouldSync(plugin, known)) return false;
  const stored = await downloadItem(ready, remoteFile.fileId);
  if (stored.contentMac !== remoteFile.contentMac || remoteRev(stored) !== remoteRev(remoteFile)) {
    throw new StalePlanError(t("planRemoteChanged"));
  }
  const path = await storedPath(plugin, ready, stored);
  if (!shouldSync(plugin, path)) return false;
  startTransfer();
  const moveOnly =
    known &&
    known !== path &&
    localMac === stored.contentMac &&
    plugin.app.vault.getAbstractFileByPath(known) instanceof TFile;
  const data = moveOnly
    ? null
    : await ready.bases.materialize(stored, () => ready.client.fetchCipher(stored.url, stored.sha256), canDelta(path));
  await enqueue(async () => {
    await guard(known, path);
    const currentPath = known && known !== path ? known : "";
    const current = currentPath ? plugin.app.vault.getAbstractFileByPath(currentPath) : null;
    if (current instanceof TFile && !plugin.app.vault.getAbstractFileByPath(path)) {
      await ensureVaultFolders(plugin.app.vault, path);
      await guard(known, path);
      await plugin.app.vault.rename(current, path);
    } else if (!data) throw new StalePlanError(t("planRenameChanged"));
    if (data) await writeVaultFile(plugin.app.vault, path, data);
    stampMtime(plugin, path, remoteFile.mtime);
    const rev = remoteRev(remoteFile);
    index[remoteFile.fileId] = {
      path,
      mtime: remoteFile.mtime,
      size: data?.byteLength ?? remoteFile.size,
      contentMac: remoteFile.contentMac,
      encoding: remoteFile.encoding,
      syncedAt: Date.now(),
      ...(rev > 0 ? { rev } : {}),
    };
  });
  return true;
}

export function isPathSyncSelected(plugin: InkwellPlugin, path: string): boolean {
  return shouldSync(plugin, path);
}

function shouldSync(plugin: InkwellPlugin, path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  if (PLUGIN_FILES.has(normalized)) return true;
  const configDir = plugin.app.vault.configDir || ".obsidian";
  if (obsidianConfigCategory(normalized, configDir)) {
    if (!obsidianConfigEnabled(normalized, plugin.settings.obsidianConfig, configDir)) return false;
    return !excludedPath(normalized, plugin.settings.excludePatterns ?? []);
  }
  if (!isSyncablePath(normalized, plugin.settings.obsidianConfig, configDir)) return false;
  if (excludedPath(normalized, plugin.settings.excludePatterns ?? [])) return false;
  return suffixSelected(normalized, plugin.settings.syncSuffixes, plugin.settings.syncOther, plugin.settings.customSuffixes);
}

function fileLimit(plugin: InkwellPlugin): number {
  return clampMaxFileBytes(plugin.settings.maxFileBytes);
}

function autoChoice(policy: string, item: PendingConflict): ConflictChoice | null {
  if (item.kind !== "content" || !item.remoteBytes || !item.localBytes) return null;
  if (policy === "overwrite") return { action: "remote" };
  if (policy === "snapshot") return { action: "both" };
  return null;
}

export async function restoreVault(
  plugin: InkwellPlugin,
  remote: { id: string; name: string },
  mode: RestoreMode,
  folder = "",
  password = "",
): Promise<string> {
  const token = plugin.settings.apiToken.trim();
  if (!token) throw new Error(t("needLogin"));
  const vaultName = remote.name.trim();
  const vaultId = remote.id.trim();
  if (!vaultName || !vaultId) throw new Error(t("needBind"));
  const host = resolveSyncHost(plugin.settings.host);
  const client = new SyncClient(host, token, (seconds) => plugin.setStatus(t("retrying", { n: seconds })));
  const state = await client.encryption(vaultId);
  if (state.conversion || pendingSetup(state)) throw Error(t("conversionPending"));
  const unlocked = state.encrypted ? await verifyVaultPassword(client,state,password) : null;
  const keys = unlocked ? await deriveKeys(unlocked.secret) : null;
  const manifest = await client.manifest(vaultId);
  if (manifest.cursor !== state.cursor) throw Error(t("planVaultChanged"));
  const needsKey = state.encrypted;
  const destination = mode === "create" ? prepareRestoreFolder(plugin, folder) : "";
  const written: Array<{ path: string; fileId: string; contentMac: string; encoding: Encoding; rev: number }> = [];
  let restored = 0;
  const total = manifest.files.length;
  for (const chunk of transferGroups(manifest.files, RESTORE_BATCH, 16*1024*1024, file=>file.size)) {
    const page = await client.urlList(vaultId, { downloads: chunk.map((file) => file.fileId) });
    if (page.missing.length > 0) throw new Error("This file is not on the server");
    const listed = new Map(page.downloads.map((item) => [item.fileId, item]));
    const ordered = chunk.map((file) => {
      const item = listed.get(file.fileId);
      if (!item) throw new Error("This file is not on the server");
      return item;
    });
    await transferWindow(ordered, clampTransferParallel(plugin.settings.transferParallel), async (item) => {
      const bases = new Bases("", item.encoding === "plain" ? null : keys);
      const path = safeVaultPath(new TextDecoder().decode(
        await openBytes(keys?.encKey ?? null, item.pathCipher, `path:${item.fileId}`),
      ), plugin.settings.obsidianConfig, plugin.app.vault.configDir || ".obsidian", true);
      const data = await bases.materialize(item, () => client.fetchCipher(item.url, item.sha256));
      return { item, path, data };
    }, async (loaded) => {
      if (mode === "create") writeOutside(destination, loaded.path, loaded.data);
      else await writeVaultFile(plugin.app.vault, loaded.path, loaded.data);
      written.push({
        path: loaded.path,
        fileId: loaded.item.fileId,
        contentMac: loaded.item.contentMac,
        encoding: loaded.item.encoding,
        rev: remoteRev(loaded.item),
      });
      restored++;
      plugin.setStatus(t("restoreProgress", { done: restored, total }));
    });
  }
  if (mode === "overwrite") {
    await plugin.bindVault(vaultName, needsKey, vaultId);
    if (unlocked) {
      plugin.forgetVaultKey();
      plugin.settings.secretKey = unlocked.secret;
      plugin.keyTag = unlocked.box?.guard ?? "";
    }
    const index = { ...plugin.settings.index };
    const syncedAt = Date.now();
    for (const item of written) {
      const local = plugin.app.vault.getAbstractFileByPath(item.path);
      if (!(local instanceof TFile)) continue;
      index[item.fileId] = {
        path: item.path,
        mtime: local.stat.mtime,
        size: local.stat.size,
        contentMac: item.contentMac,
        encoding: item.encoding,
        syncedAt,
        ...(item.rev > 0 ? { rev: item.rev } : {}),
      };
    }
    plugin.settings.index = index;
    const revisionsKnown = manifest.files.every((file) => remoteRev(file) > 0);
    if (typeof manifest.cursor === "number" && (manifest.files.length === 0 || revisionsKnown)) {
      plugin.settings.changeCursor = manifest.cursor;
    } else {
      plugin.settings.changeCursor = null;
    }
    plugin.settings.pendingPullCount = 0;
  }
  if (mode === "create") {
    installPluginCopy(plugin, destination);
    writeBoundSettings(destination, vaultName, vaultId, needsKey, plugin.settings.accountId);
    registerVault(destination);
    openCreatedVault(plugin, destination);
  }
  plugin.settings.lastSyncSummary = mode === "create"
    ? t("openedVault", { vault: vaultName, path: destination, count: restored })
    : t("overwritten", { vault: vaultName, count: restored });
  plugin.settings.lastSyncSummary += formatCounts(countFiles(written.map((entry) => entry.path), plugin.app.vault.configDir));
  await plugin.saveSettings();
  return plugin.settings.lastSyncSummary;
}

function createSerial(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}

function chunk<T>(items: T[], size: number): T[][] {
  const step = Math.max(1, Math.floor(size));
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += step) chunks.push(items.slice(index, index + step));
  return chunks;
}

async function runPoolMap<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  // Drain in-flight transfers before handing control to the next run.
  const settled = await Promise.allSettled(Array.from({ length: workers }, async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = await worker(items[index]);
      } catch (error) {
        next = items.length;
        throw error;
      }
    }
  }));
  for (const result of settled) if (result.status==="rejected") throw result.reason;
  return results;
}

async function transferWindow<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
  sink: (value: R) => Promise<void>,
): Promise<void> {
  const pending = new Map<number, Promise<R>>();
  const start = (index: number) => {
    const item = items[index];
    if (item !== undefined) pending.set(index, worker(item));
  };
  for (let index = 0; index < items.length && index < limit; index++) start(index);
  let next = Math.min(limit, items.length);
  for (let done = 0; done < items.length; done++) {
    const value = await pending.get(done);
    if (value === undefined) throw new Error("The downloaded file was not valid ciphertext");
    pending.delete(done);
    await sink(value);
    if (next < items.length) {
      start(next);
      next++;
    }
  }
}

export class RestoreModal extends Modal {
  private selected = "";
  private vaults: VaultStat[] = [];
  private keyBox: HTMLElement | null = null;
  private keyInput: HTMLInputElement | null = null;

  constructor(app: App, private readonly plugin: InkwellPlugin) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("restoreTitle"));
    this.contentEl.setText(t("loadingVaults"));
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const token = this.plugin.settings.apiToken.trim();
      if (!token) throw new Error(t("needLogin"));
      const host = resolveSyncHost(this.plugin.settings.host);
      const listed = await new SyncClient(host, token).vaults(true);
      this.render(listed.vaults.filter((vault) => vault.id && vault.name));
    } catch (error) {
      this.contentEl.empty();
      this.contentEl.createEl("p", { text: error instanceof Error ? error.message : t("readFailed") });
    }
  }

  private render(vaults: VaultStat[]): void {
    this.contentEl.empty();
    this.vaults = vaults;
    if (vaults.length === 0) {
      this.contentEl.createEl("p", { text: t("noBackups") });
      return;
    }
    this.selected = vaults[0]?.id ?? "";
    this.contentEl.createEl("p", { text: t("restoreHelp") });
    this.contentEl.createEl("p", { text: t("restoreCurrent", { name: this.plugin.app.vault.getName() }) });
    const list = this.contentEl.createDiv({ cls: "inkwell-vaults" });
    const rows: HTMLElement[] = [];
    for (const vault of vaults) {
      const row = list.createDiv({ cls: "inkwell-vault" });
      row.createEl("div", { text: vault.name });
      row.createEl("div", {
        text: formatVaultMeta(vault, formatBytes(vault.bytes), formatStamp(vault.lastSyncAt)),
        cls: "inkwell-status-line",
      });
      row.onclick = () => {
        this.selected = vault.id;
        for (const item of rows) item.toggleClass("is-selected", item === row);
        this.refreshKey();
      };
      rows.push(row);
    }
    rows[0]?.addClass("is-selected");
    this.keyBox = this.contentEl.createDiv({ cls: "inkwell-name" });
    this.keyBox.createEl("div", { text: t("restoreKey") });
    this.keyBox.createEl("p", { text: t("restoreKeyDesc"), cls: "inkwell-status-line" });
    this.keyInput = this.keyBox.createEl("input", { type: "password" });
    this.keyInput.autocomplete = "off";
    this.refreshKey();
    const actions = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const overwrite = actions.createEl("button", { text: t("overwrite"), cls: "mod-warning" });
    overwrite.onclick = () => this.choose("overwrite");
    const create = actions.createEl("button", { text: t("createVault") });
    create.onclick = () => { void this.chooseCreate(); };
    const cancel = actions.createEl("button", { text: t("cancel") });
    cancel.onclick = () => this.close();
  }

  private refreshKey(): void {
    const vault = this.vaults.find((item) => item.id === this.selected);
    if (!this.keyBox) return;
    if (this.keyInput) this.keyInput.value = "";
    this.keyBox.style.display = vault?.encrypted ? "" : "none";
  }

  private async applyKey(remote: VaultStat): Promise<boolean> {
    if (!remote.encrypted) return true;
    const key = this.keyInput?.value.trim() ?? "";
    if (!key) {
      new Notice(t("needSecret"));
      return false;
    }
    return true;
  }

  private choose(mode: RestoreMode): void {
    const remote = this.vaults.find((vault) => vault.id === this.selected);
    if (!remote) return;
    void this.finish(remote, mode);
  }

  private async chooseCreate(): Promise<void> {
    const remote = this.vaults.find((vault) => vault.id === this.selected);
    if (!remote) return;
    if (!await this.applyKey(remote)) return;
    const folder = await chooseRestoreFolder(this.app);
    if (!folder) return;
    const name = folderName(folder);
    if (!name || vaultNameTaken(folder)) {
      new Notice(t("restoreNameTaken", { name: name || folder }));
      return;
    }
    if (folderHasFiles(folder)) {
      const ok = await confirmOverwrite(this.app);
      if (!ok) return;
    }
    const password = this.keyInput?.value ?? "";
    this.close();
    void this.plugin.restoreNow(remote, "create", folder, password);
  }

  private async finish(remote: VaultStat, mode: RestoreMode): Promise<void> {
    if (!await this.applyKey(remote)) return;
    const password = this.keyInput?.value ?? "";
    this.close();
    void this.plugin.restoreNow(remote, mode, "", password);
  }

  onClose() {
    if (this.keyInput) this.keyInput.value = "";
    this.keyInput = null;
  }
}

export function notifyResult(manual: boolean, summary: string): void {
  if (manual) new Notice(summary);
}

interface Poll {
  page: ChangesResponse;
  state: SyncCheckState;
  now: number;
  flush: string[];
}

// The version covers server settings, encryption, limits and the live patch
// heads at this cursor. Never save the heads, credentials or secrets to disk.
const polls = new WeakMap<InkwellPlugin, { scope: string; version: string; state: SyncCheckState }>();

async function checkChanges(plugin: InkwellPlugin, client: SyncClient, host: string, run: SyncRun): Promise<Poll | undefined> {
  const { boundVaultId, accountId, changeCursor, accessToken, index } = plugin.settings;
  if (changeCursor == null || !indexReady(index)) return;
  const scope = JSON.stringify([host, accountId, boundVaultId]);
  const previous = polls.get(plugin);
  const cache = previous?.scope === scope ? previous : undefined;
  const page = await client.changes(boundVaultId, changeCursor, { known: cache?.version, accessToken });
  throwIfCancelled(run);
  const check = page.check;
  if (!check || !check.version || !Number.isFinite(check.now) || !Array.isArray(check.flush) ||
      page.since !== changeCursor || !Number.isSafeInteger(page.cursor) || page.cursor < 0 ||
      !Array.isArray(page.changes) || typeof page.more !== "boolean" || (page.more && page.cursor <= changeCursor)) {
    throw new Error("Incomplete sync check");
  }
  const state = check.state ?? (cache?.version === check.version ? cache.state : undefined);
  if (!state || state.vaultId !== boundVaultId || typeof state.encrypted !== "boolean" ||
      typeof state.requireEncryption !== "boolean" || !state.heads || !state.limits) {
    polls.delete(plugin);
    throw new Error("Invalid sync state");
  }
  if (plugin.settings.boundVaultId !== boundVaultId || plugin.settings.accountId !== accountId ||
      plugin.settings.changeCursor !== changeCursor) throw new SyncCancelledError();
  polls.set(plugin, { scope, version: check.version, state });
  return { page, state, now: check.now, flush: check.flush };
}

export async function openBoundClient(plugin: InkwellPlugin, syncTrigger: "auto" | "manual" = "manual", run?: SyncRun): Promise<{
  poll?: Poll;
  wrapped?: boolean;
  historyKeys?: Awaited<ReturnType<typeof deriveKeys>> | null;
  host: string;
  client: SyncClient;
  keys: Awaited<ReturnType<typeof deriveKeys>> | null;
  vaultName: string;
  vaultId: string;
  syncTrigger: "auto" | "manual";
  batchSize: number;
  bases: Bases;
  heads: Record<string, DeltaHead>;
  clockOffset: number;
  autoLimitFor: (fileId: string) => number;
}> {
  const token = plugin.settings.apiToken.trim();
  if (!token) throw new Error(t("needLogin"));
  const vaultName = plugin.settings.boundVault.trim();
  const vaultId = plugin.settings.boundVaultId.trim();
  if (!vaultName || !vaultId || plugin.settings.boundAccountId !== plugin.settings.accountId || /[\u0000-\u001f\u007f\\/]/.test(vaultName) || vaultName.length > 120) {
    throw new Error(t("needBind"));
  }
  const host = resolveSyncHost(plugin.settings.host);
  const client = new SyncClient(host, token, (seconds) => plugin.setStatus(t("retrying", { n: seconds })));
  const poll = run && !run.preview && !run.targetPath
    ? await checkChanges(plugin, client, host, run) : undefined;
  const info = poll ? undefined : await client.encryption(vaultId);
  const tag = poll?.state.keyTag ?? info?.box?.guard;
  if (poll?.state.conversion || info?.conversion) throw new UnsafeSyncError(t("conversionPending"));
  if (await plugin.alignEncryptionWithRemote(poll?.state.encrypted ?? info?.encrypted)) throw new UnsafeSyncError(t("keyModeChanged"));
  if (plugin.settings.encryptNotes && (tag ?? "") !== (plugin.keyTag ?? "")) throw new UnsafeSyncError(t("needSecret"));
  throwIfCancelled(run);
  if (poll && !plugin.settings.encryptNotes && poll.state.requireEncryption) throw new Error(t("serverEncrypt"));
  const health = poll?.state ?? await fetchHealth(host).catch(() => undefined);
  const policy = health?.syncPolicy;
  const batchSize = health?.batchSize && health.batchSize > 0 ? Math.min(200, Math.floor(health.batchSize)) : 100;
  const keys = plugin.settings.encryptNotes ? await deriveKeys(requireSecret(plugin.settings.secretKey)) : null;
  return {
    host,
    client,
    poll,
    wrapped:!!tag,
    historyKeys: !keys && syncTrigger==="manual" && tag && tag===plugin.keyTag && plugin.settings.secretKey
      ? await deriveKeys(plugin.settings.secretKey) : keys,
    keys,
    vaultName,
    vaultId,
    syncTrigger,
    batchSize,
    bases: new Bases(JSON.stringify([host, plugin.settings.accountId, vaultId]), keys, policy),
    heads: poll?.state.heads ?? {},
    clockOffset: poll ? poll.now - Date.now() : 0,
    autoLimitFor: (fileId: string) => {
      const override = plugin.settings.versionLimitOverrides[fileId];
      return clampAutoVersionLimit(typeof override === "number" ? override : plugin.settings.autoVersionLimit);
    },
  };
}

function requireSecret(secret: string): string {
  const value = secret.trim();
  if (value.length < MIN_SECRET_LENGTH) throw new Error(t("needSecret"));
  return value;
}

function writeBoundSettings(dest: string, boundVault: string, boundVaultId: string, encryptNotes: boolean, accountId: string): void {
  const fs = nodeFs();
  const path = fs.resolve(dest, ".obsidian", "plugins", "inkwell", "data.json");
  fs.mkdirSync(fs.dirname(path), { recursive: true });
  let current: Record<string, unknown> = {};
  try {
    current = JSON.parse(fs.readText(path)) as Record<string, unknown>;
  } catch {
    current = {};
  }
  // A restored vault must be unlocked explicitly in its own context.
  delete current.secretKey;
  delete current.secretKeyBox;
  current.boundVault = boundVault;
  current.boundVaultId = boundVaultId;
  current.boundAccountId = accountId;
  const bindings = current.vaultBindings && typeof current.vaultBindings === "object"
    ? current.vaultBindings as Record<string, unknown>
    : {};
  bindings[accountId] = { vaultId: boundVaultId, vaultName: boundVault, encryptNotes };
  current.vaultBindings = bindings;
  current.encryptNotes = encryptNotes;
  fs.writeText(path, JSON.stringify(current, null, 2));
}

function prepareRestoreFolder(plugin: InkwellPlugin, folder: string): string {
  const adapter = plugin.app.vault.adapter;
  if (!(adapter instanceof FileSystemAdapter)) throw new Error(t("desktopOnly"));
  const fs = nodeFs();
  const dest = fs.resolve(folder);
  if (!dest || vaultNameTaken(dest)) throw new Error(t("restoreNameTaken", { name: folderName(dest) || dest }));
  fs.mkdirSync(dest, { recursive: true });
  return dest;
}

function folderName(folder: string): string {
  return folder.split(/[\\/]/).filter(Boolean).pop() ?? "";
}

function vaultNameTaken(folder: string): boolean {
  const fs = nodeFs();
  const dest = fs.resolve(folder);
  const name = folderName(dest).toLowerCase();
  if (!name || name === "." || name === "..") return true;
  const configDir = obsidianConfigDir();
  if (!configDir) return false;
  try {
    const parsed = JSON.parse(fs.readText(fs.resolve(configDir, "obsidian.json"))) as {
      vaults?: Record<string, { path?: string }>;
    };
    for (const vault of Object.values(parsed.vaults ?? {})) {
      if (typeof vault.path !== "string" || !vault.path) continue;
      const existing = fs.resolve(vault.path);
      if (existing.toLowerCase() === dest.toLowerCase()) return true;
      if (folderName(existing).toLowerCase() === name) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function folderHasFiles(folder: string): boolean {
  const fs = nodeFs();
  if (!fs.existsSync(folder)) return false;
  return fs.list(folder).some((name) => name !== ".DS_Store");
}

function chooseRestoreFolder(app: App): Promise<string> {
  const picked = pickDirectory();
  if (picked) return picked;
  return askFolderPath(app);
}

function pickDirectory(): Promise<string> | null {
  try {
    const electron = require("electron") as {
      dialog?: { showOpenDialog: (options: { properties: string[] }) => Promise<{ canceled?: boolean; filePaths?: string[] }> };
      remote?: { dialog?: { showOpenDialog: (options: { properties: string[] }) => Promise<{ canceled?: boolean; filePaths?: string[] }> } };
    };
    const dialog = electron.dialog ?? electron.remote?.dialog;
    if (!dialog) return null;
    return dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] }).then((result) => {
      if (result.canceled || !result.filePaths?.[0]) return "";
      return result.filePaths[0];
    });
  } catch {
    return null;
  }
}

function askFolderPath(app: App): Promise<string> {
  return new Promise((resolve) => {
    const modal = new FolderPathModal(app, resolve);
    modal.open();
  });
}

function confirmOverwrite(app: App): Promise<boolean> {
  return new Promise((resolve) => {
    new OverwriteFolderConfirm(app, resolve).open();
  });
}

class FolderPathModal extends Modal {
  private settled = false;
  private input: HTMLInputElement | null = null;

  constructor(app: App, private readonly choose: (path: string) => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("restorePickFolder"));
    this.contentEl.createEl("p", { text: t("restoreFolderPath") });
    this.input = this.contentEl.createEl("input", { type: "text" });
    this.input.style.width = "100%";
    const row = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const ok = row.createEl("button", { text: t("createVault"), cls: "mod-cta" });
    ok.onclick = () => this.finish(this.input?.value.trim() ?? "");
    const cancel = row.createEl("button", { text: t("cancel") });
    cancel.onclick = () => this.finish("");
  }

  onClose(): void {
    this.finish("");
  }

  private finish(path: string): void {
    if (this.settled) return;
    this.settled = true;
    this.choose(path);
    this.close();
  }
}

class OverwriteFolderConfirm extends Modal {
  private settled = false;

  constructor(app: App, private readonly choose: (ok: boolean) => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("createVault"));
    this.contentEl.createEl("p", { text: t("restoreNotEmpty") });
    const row = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const ok = row.createEl("button", { text: t("restoreOverwriteFiles"), cls: "mod-warning" });
    ok.onclick = () => this.finish(true);
    const cancel = row.createEl("button", { text: t("cancel") });
    cancel.onclick = () => this.finish(false);
  }

  onClose(): void {
    this.finish(false);
  }

  private finish(ok: boolean): void {
    if (this.settled) return;
    this.settled = true;
    this.choose(ok);
    this.close();
  }
}

function writeOutside(dest: string, relative: string, data: Uint8Array): void {
  const fs = nodeFs();
  const full = fs.resolve(dest, ...relative.split("/"));
  assertInside(dest, full);
  fs.mkdirSync(fs.dirname(full), { recursive: true });
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  fs.writeFileSync(full, copy);
}

function assertInside(parent: string, target: string): void {
  const fs = nodeFs();
  const root = fs.resolve(parent);
  const full = fs.resolve(target);
  if (full !== root && !full.startsWith(root + fs.sep)) throw new Error(t("pathEscape"));
}

function installPluginCopy(plugin: InkwellPlugin, dest: string): void {
  const adapter = plugin.app.vault.adapter;
  if (!(adapter instanceof FileSystemAdapter)) return;
  const fs = nodeFs();
  const source = fs.resolve(adapter.getBasePath(), ".obsidian", "plugins", "inkwell");
  const target = fs.resolve(dest, ".obsidian", "plugins", "inkwell");
  fs.mkdirSync(target, { recursive: true });
  for (const file of ["manifest.json", "main.js", "styles.css"]) {
    fs.copyFile(fs.resolve(source, file), fs.resolve(target, file));
  }
  enablePlugin(fs, dest);
}

function enablePlugin(fs: NodeFs, dest: string): void {
  const listPath = fs.resolve(dest, ".obsidian", "community-plugins.json");
  let list: string[] = [];
  try {
    const parsed = JSON.parse(fs.readText(listPath)) as unknown;
    if (Array.isArray(parsed)) list = parsed.filter((item) => typeof item === "string");
  } catch {
    list = [];
  }
  if (list.includes("inkwell")) return;
  list.push("inkwell");
  fs.writeText(listPath, JSON.stringify(list, null, 2));
}

function openCreatedVault(plugin: InkwellPlugin, dest: string): void {
  try {
    const electron = require("electron") as {
      ipcRenderer?: { send?: (channel: string, ...args: unknown[]) => void };
    };
    electron.ipcRenderer?.send?.("vault-open", dest, false);
  } catch (error) {
    console.warn("Could not ask Obsidian to open the new vault", error);
  }
  new CreatedVaultModal(plugin.app, dest).open();
}

class CreatedVaultModal extends Modal {
  constructor(app: App, private readonly folder: string) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("restoreCreatedTitle"));
    this.contentEl.createEl("p", { text: t("restoreCreatedGuide", { path: this.folder }) });
    const row = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const open = row.createEl("button", { text: t("restoreOpenFolder"), cls: "mod-cta" });
    open.onclick = () => revealFolder(this.folder);
    const close = row.createEl("button", { text: t("cancel") });
    close.onclick = () => this.close();
  }
}

function revealFolder(folder: string): void {
  try {
    const shell = (require("electron") as {
      shell?: { showItemInFolder?: (target: string) => void; openPath?: (target: string) => Promise<string> };
    }).shell;
    if (shell?.showItemInFolder) shell.showItemInFolder(folder);
    else void shell?.openPath?.(folder);
  } catch (error) {
    console.warn("Could not show the new vault folder", error);
  }
}

function registerVault(dest: string): void {
  if (!isDesktopApp()) return;
  const fs = nodeFs();
  const configDir = obsidianConfigDir();
  if (!configDir) {
    warnMissingObsidianConfig();
    return;
  }
  const configPath = fs.resolve(configDir, "obsidian.json");
  let parsed: { vaults?: Record<string, { path: string; ts: number; open?: boolean }> } = {};
  try {
    parsed = JSON.parse(fs.readText(configPath)) as typeof parsed;
  } catch {
    parsed = {};
  }
  parsed.vaults ??= {};
  const resolved = fs.resolve(dest);
  const existing = Object.entries(parsed.vaults).find(([, vault]) => fs.resolve(vault.path) === resolved);
  const id = existing?.[0] ?? [...randomBytes(8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  parsed.vaults[id] = { ...(existing?.[1] ?? {}), path: dest, ts: Date.now(), open: true };
  fs.writeText(configPath, JSON.stringify(parsed, null, 2));
}

function nodeFs(): NodeFs {
  const fs = require("fs") as unknown as {
    existsSync: (path: string) => boolean;
    mkdirSync: (path: string, options?: { recursive?: boolean }) => void;
    writeFileSync: (path: string, data: Uint8Array | string) => void;
    readFileSync: (path: string, encoding: "utf8") => string;
    copyFileSync: (from: string, to: string) => void;
    statSync: (path: string) => { mtimeMs: number };
    utimesSync: (path: string, atime: Date, mtime: Date) => void;
    readdirSync: (path: string) => string[];
  };
  const path = require("path") as {
    sep: string;
    dirname: (path: string) => string;
    resolve: (...paths: string[]) => string;
  };
  return {
    sep: path.sep,
    existsSync: (target) => fs.existsSync(target),
    mkdirSync: (target, options) => fs.mkdirSync(target, options),
    writeFileSync: (target, data) => fs.writeFileSync(target, data),
    readText: (target) => fs.readFileSync(target, "utf8"),
    writeText: (target, data) => fs.writeFileSync(target, data),
    copyFile: (from, to) => fs.copyFileSync(from, to),
    statMtime: (target) => {
      try {
        return fs.statSync(target).mtimeMs;
      } catch {
        return 0;
      }
    },
    utimes: (target, ms) => {
      const when = new Date(ms);
      fs.utimesSync(target, when, when);
    },
    list: (target) => {
      try {
        return fs.readdirSync(target);
      } catch {
        return [];
      }
    },
    dirname: (target) => path.dirname(target),
    resolve: (...parts) => path.resolve(...parts),
  };
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 1024) return `${Math.max(0, Math.round(value))} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function formatStamp(ms: number): string {
  const date = new Date(ms);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

interface NodeFs {
  sep: string;
  existsSync: (path: string) => boolean;
  mkdirSync: (path: string, options?: { recursive?: boolean }) => void;
  writeFileSync: (path: string, data: Uint8Array) => void;
  readText: (path: string) => string;
  writeText: (path: string, data: string) => void;
  copyFile: (from: string, to: string) => void;
    statMtime: (path: string) => number;
    utimes: (path: string, ms: number) => void;
    list: (path: string) => string[];
  dirname: (path: string) => string;
  resolve: (...paths: string[]) => string;
}

declare function require(moduleName: string): NodeFs;

function safeVaultPath(path: string, obsidianConfig?: ObsidianConfigSettings, configDir = ".obsidian", allowDisabledConfig = false): string {
  const normalized = path.replaceAll("\\", "/").replace(/^\/+/, "");
  const parts = normalized.split("/");
  if (!normalized || parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(t("badBackupPath"));
  }
  if (!isSyncablePath(normalized, obsidianConfig, configDir, allowDisabledConfig)) throw new Error(t("blockedPath", { path: normalized }));
  return normalized;
}

function stampMtime(plugin: InkwellPlugin, path: string, mtime: number): void {
  const adapter = plugin.app.vault.adapter;
  if (!(adapter instanceof FileSystemAdapter) || !Number.isFinite(mtime) || mtime <= 0) return;
  const fs = nodeFs();
  const full = fs.resolve(adapter.getBasePath(), ...path.split("/"));
  try {
    fs.utimes(full, mtime);
  } catch (error) {
    console.warn("Could not keep the synced file time", error);
  }
}

async function ensureVaultFolders(vault: Vault, path:string) {
  const folders = path.split("/");
  folders.pop();
  let current = "";
  for (const folder of folders) {
    current = current ? `${current}/${folder}` : folder;
    if (!vault.getAbstractFileByPath(current)) {
      try {
        await vault.createFolder(current);
      } catch (error) {
        if (!vault.getAbstractFileByPath(current)) throw error;
      }
    }
  }
}

async function writeVaultFile(vault: Vault, path: string, data: Uint8Array): Promise<void> {
  const configDir = vault.configDir || ".obsidian";
  if (isConfigDirPath(path, configDir)) {
    await writeConfigFile(vault, path, data);
    return;
  }
  await ensureVaultFolders(vault,path);
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const buffer = copy.buffer;
  const existing = vault.getAbstractFileByPath(path);
  if (existing instanceof TFile) {
    await vault.modifyBinary(existing, buffer);
    return;
  }
  if (existing) throw new Error(t("folderConflict", { path }));
  await vault.createBinary(path, buffer);
}
