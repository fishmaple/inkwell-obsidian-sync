import { EditQueue } from "./activity";
import { openTimeMachine, openDuplicates } from "./time-machine";
import { loadSyncHistory, prependSyncRecord, type SyncRecord } from "./sync-log";
import { MarkdownView, Notice, Plugin, TFile, type ObsidianProtocolData } from "obsidian";
import { clampAutoVersionLimit } from "../shared/src/history";
import { UnsafeSyncError, SyncCancelledError, type SyncRun } from "./cancel";
import { normalizeCheckpointRetries, type CheckpointRetry } from "./checkpoint-retry";
import type { EncryptionState } from "../shared/src/protocol";
import type { KeyAction } from "./vault-key";
import { SyncClient, SessionExpiredError, exchangeLogin, resolveSyncHost } from "./client";
import { DEFAULT_MAX_FILE_BYTES, clampMaxFileBytes, clampNonNegative, clampTrashDays } from "./limits";
import { offerGitignore } from "./gitignore-prompt";
import { t } from "./i18n";
import { openLocal, sealLocal } from "./local-secret";
import { readSharedConfig, SHARED_CONFIG_VERSION, vaultHasLogin, writeSharedConfig, type SharedSyncConfig } from "./shared-config";
import { resolveStoredServerChoice, type ServerKind } from "./server-mode";
import { promptBind } from "./bind-prompt";
import { hasActiveBinding } from "./binding";
import { allSuffixes } from "./file-kinds";
import { DEFAULT_OBSIDIAN_CONFIG, normalizeObsidianConfig, type ObsidianConfigSettings } from "./obsidian-config";
import { FileHistoryModal } from "./history";
import { InkwellSettingTab, SyncSettingsModal } from "./settings";
import { formatLiveStatus, normalizeSyncMode, passForPull, passForSync, shouldNoticePendingPull, showsPullCommand, statusBarActivatesPull, type SyncMode } from "./sync-mode";
import { changeVaultKey, RestoreModal, clampTransferParallel, isPathSyncSelected, isSyncablePath, propagatePlugin, pushVault, restoreVault, type RestoreMode } from "./sync";

export interface FileIndexEntry {
  path: string;
  mtime: number;
  size: number;
  contentMac: string;
  encoding?: "e2ee" | "plain";
  syncedAt?: number;
  /** Last revision successfully synced with the server. */
  rev?: number;
  /** The path changed locally and still needs to be uploaded. */
  pathDirty?: boolean;
}

export interface VaultBinding {
  vaultId: string;
  vaultName: string;
  encryptNotes: boolean;
}

export interface SyncSettings {
  host: string;
  /** Which login path the user chose. Empty means no choice has been made yet. */
  serverKind: ServerKind;
  /** Saved address while the Business server is selected, so switching back restores it. */
  selfHostedHost: string;
  /** Use the shared login file across vaults, and write this vault's login into it. */
  sharedConfig: boolean;
  accountId: string;
  /** Pairing code shown as this vault's account identity. */
  loginCode: string;
  displayName: string;
  apiToken: string;
  secretKey: string;
  accessToken: string;
  encryptNotes: boolean;
  boundVault: string;
  boundVaultId: string;
  boundAccountId: string;
  vaultBindings: Record<string, VaultBinding>;
  /**
   * Per vault. Plugin data already lives with the vault, so this is not stored
   * on vaultBindings (that map is only the account's remote vault).
   */
  syncMode: SyncMode;
  /** Remote content mode A did not apply. Zero in mode B. */
  pendingPullCount: number;
  /**
   * This vault logged out or the session expired. An empty login then stays
   * empty instead of taking the shared login on the next launch.
   */
  skipSharedLogin: boolean;
  autoSync: boolean;
  autoSyncSeconds: number;
  transferParallel: number;
  excludePatterns: string[];
  maxFileBytes: number;
  lastAppliedPolicy?: string;
  vaultMaxFiles: number;
  vaultMaxBytes: number;
  trashDays: number;
  trashMaxFiles: number;
  conflictPolicy: "ask" | "snapshot" | "overwrite";
  /** Default auto-version retention applied to files without their own limit. */
  autoVersionLimit: number;
  /** Per-file auto retention overrides. Manual caps stay on the server. */
  versionLimitOverrides: Record<string, number>;
  /** Checkpoints that failed after the tip was stored. One latest tip per file. */
  checkpointRetries: Record<string, CheckpointRetry>;
  syncSuffixes: string[];
  customSuffixes: string[];
  syncOther: boolean;
  /** Selected Obsidian config-folder categories. Small files are stored inline. */
  obsidianConfig: ObsidianConfigSettings;
  lastSyncAt: number | null;
  lastSyncSummary: string;
  syncLog: SyncRecord[];
  pendingPreview: boolean;
  gitignorePrompted: boolean;
  /** Change-log cursor for the bound vault. Null until a full snapshot has been applied. */
  changeCursor: number | null;
  index: Record<string, FileIndexEntry>;
}

const DEFAULT_SETTINGS: SyncSettings = {
  host: "",
  serverKind: "business",
  selfHostedHost: "",
  sharedConfig: true,
  accountId: "",
  loginCode: "",
  displayName: "",
  apiToken: "",
  secretKey: "",
  accessToken: "",
  encryptNotes: false,
  boundVault: "",
  boundVaultId: "",
  boundAccountId: "",
  vaultBindings: {},
  syncMode: "bidirectional",
  pendingPullCount: 0,
  skipSharedLogin: false,
  autoSync: true,
  autoSyncSeconds: 30,
  transferParallel: 10,
  excludePatterns: [],
  maxFileBytes: DEFAULT_MAX_FILE_BYTES,
  vaultMaxFiles: 0,
  vaultMaxBytes: 0,
  trashDays: 30,
  trashMaxFiles: 200,
  conflictPolicy: "snapshot",
  autoVersionLimit: 100,
  versionLimitOverrides: {},
  checkpointRetries: {},
  syncSuffixes: allSuffixes(),
  customSuffixes: [],
  syncOther: true,
  obsidianConfig: { ...DEFAULT_OBSIDIAN_CONFIG },
  lastSyncAt: null,
  lastSyncSummary: "",
  syncLog: [],
  pendingPreview: false,
  gitignorePrompted: false,
  changeCursor: null,
  index: {},
};

export default class InkwellPlugin extends Plugin {
  settings: SyncSettings = structuredClone(DEFAULT_SETTINGS);
  onStatus?: (text: string) => void;
  onProgress?: () => void;
  private progressNotice: Notice | null = null;
  private progressAt = 0;
  private progressText: string | null = null;
  private progressDone = 0;
  private progressTotal = 0;
  private progressStartedAt = 0;
  private lastSyncErrorText: string | null = null;
  private syncing = false;
  keyTag = "";
  // Preserve an existing OS-sealed legacy credential until an explicit lock
  // or conversion. New passwords and unwrapped keys only live in this session.
  private legacyKeyBox?: unknown;
  private syncEpoch = 0;
  private syncAbort: AbortController | null = null;
  private cancelRequested = false;
  private edits = new EditQueue();
  private editTimer?: number;
  private flushingEdit = false;
  private lastEditor?: string;
  private reconnect = false;
  private pending = false;
  private pendingPull = false;
  private loginToken = 0;
  private stopTimer: (() => void) | null = null;
  private statusBar: HTMLElement | null = null;
  private ribbonEl: HTMLElement | null = null;
  readonly verifiedFiles = new Map<string, { mac: string; at: number; size: number; mtime: number }>();
  private dirtyPaths = new Set<string>();
  private tooltipTimer: number | null = null;
  private pendingLogin: { host: string; state: string; expiresAt: number } | null = null;
  onAccountFilled?: (accountId: string) => void;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new InkwellSettingTab(this));
    this.ribbonEl = this.addRibbonIcon("refresh-cw", t("syncNow"), () => {
      void this.syncNow(true);
    });
    this.ribbonEl.addClass("inkwell-ribbon");
    this.refreshRibbon();
    this.app.workspace.onLayoutReady(() => this.pinRibbonToBottom());
    this.registerEvent(this.app.workspace.on("layout-change", () => this.pinRibbonToBottom()));
    this.statusBar = this.addStatusBarItem();
    this.statusBar.addClass("mod-clickable");
    this.statusBar.addClass("inkwell-live");
    this.statusBar.onclick = () => {
      if (statusBarActivatesPull(this.settings.syncMode, this.settings.pendingPullCount)) void this.pullNow(true);
      else void this.syncNow(true);
    };
    this.refreshLiveStatus();
    this.registerObsidianProtocolHandler("inkwell", (params) => {
      void this.completeProtocolLogin(params);
    });

    this.addCommand({
      id: "sync-now",
      name: t("commandSync"),
      callback: () => {
        void this.syncNow(true);
      },
    });
    this.addCommand({
      id: "pull-remote",
      name: t("commandPull"),
      checkCallback: (checking) => {
        if (!showsPullCommand(this.settings.syncMode)) return false;
        if (!checking) void this.pullNow(true);
        return true;
      },
    });
    this.addCommand({
      id: "restore",
      name: t("commandRestore"),
      callback: () => {
        this.confirmRestore();
      },
    });
    this.addCommand({
      id: "file-history",
      name: t("commandHistory"),
      callback: () => {
        this.openFileHistory();
      },
    });

    this.addCommand({ id:"preview-sync", name:t("previewSync"), callback:()=>void this.previewSync() });
    this.addCommand({ id:"time-machine", name:t("timeMachine"), callback:()=>void openTimeMachine(this) });
    this.addCommand({ id:"duplicates", name:t("duplicates"), callback:()=>void openDuplicates(this) });

    const bump = (changed: { path: string }) => {
      this.verifiedFiles.delete(changed.path);
      this.dirtyPaths.delete(changed.path);
      if (this.edits.written(changed.path)) this.armEdits();
      this.refreshLiveStatus();
    };
    this.registerEvent(this.app.vault.on("create", bump));
    this.registerEvent(this.app.vault.on("modify", bump));
    this.registerEvent(this.app.vault.on("delete", file => { this.edits.forget(file.path); bump(file); }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      this.verifiedFiles.delete(oldPath);
      if (file instanceof TFile && isPathSyncSelected(this, file.path)) this.edits.rename(oldPath, file.path);
      else this.edits.forget(oldPath);
      if (this.lastEditor === oldPath) this.lastEditor = file.path;
      this.armEdits();
      this.verifiedFiles.delete(file.path);
      if (file instanceof TFile) {
        for (const entry of Object.values(this.settings.index)) {
          if (entry.path !== oldPath) continue;
          entry.path = file.path;
          entry.pathDirty = true;
          entry.mtime = file.stat.mtime;
          entry.size = file.stat.size;
          break;
        }
        this.dirtyPaths.delete(oldPath);
        if (isSyncablePath(file.path, this.settings.obsidianConfig)) this.dirtyPaths.add(file.path);
        void this.saveSettings();
      }
      this.refreshLiveStatus();
    }));
    this.registerEvent(this.app.workspace.on("file-open", file => {
      if (this.lastEditor && this.lastEditor !== file?.path) this.edits.leave(this.lastEditor);
      this.lastEditor = file?.path;
      const idle = this.edits.isIdle();
      this.edits.touch();
      if (idle) this.reschedule();
      else this.armEdits();
      this.refreshLiveStatus();
    }));
    this.registerEvent(this.app.workspace.on("editor-change", (editor, info) => {
      const file = info.file;
      if (!file || !isPathSyncSelected(this, file.path)) return;
      this.lastEditor = file.path;
      if (this.settings.autoSync && hasActiveBinding(this.settings)) {
        if (this.edits.isIdle()) { this.edits.touch(); this.reschedule(); }
        this.edits.edit(file.path, Date.now(), info instanceof MarkdownView ? async () => {
          // Obsidian can reuse a leaf for a different file before file-open.
          // In that case wait for the original file's vault write signal.
          if (info.file !== file || info.editor !== editor) return false;
          await info.save();
          return true;
        } : undefined);
        this.armEdits();
      }
      if (!this.dirtyPaths.has(file.path)) {
        this.dirtyPaths.add(file.path);
        this.refreshLiveStatus();
      }
    }));
    this.registerDomEvent(window, "focus", () => {
      if (!this.settings.autoSync || !this.edits.isIdle()) return;
      this.edits.touch();
      this.reschedule();
      if (!this.isBusy()) void this.syncNow(false);
    });
    this.registerDomEvent(window, "online", () => {
      if (!this.settings.autoSync) return;
      this.edits.touch();
      this.reschedule();
      this.reconnect = true;
      if (!this.isBusy()) this.followQueued();
    });
    this.registerInterval(window.setInterval(() => this.decorateExplorer(), 1500));
    this.app.workspace.onLayoutReady(() => this.decorateExplorer());
    this.registerDomEvent(this.app.workspace.containerEl, "pointerover", (event) => {
      const title = (event.target as HTMLElement | null)?.closest<HTMLElement>(".nav-file-title[data-path]");
      if (title?.dataset.path) this.queueSyncTooltip(title.dataset.path);
    });
    this.registerDomEvent(this.app.workspace.containerEl, "pointerout", (event) => {
      const title = (event.target as HTMLElement | null)?.closest<HTMLElement>(".nav-file-title[data-path]");
      if (!title) return;
      const next = event.relatedTarget;
      if (next instanceof Node && title.contains(next)) return;
      this.cancelSyncTooltip();
    });
    const tooltipObserver = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof HTMLElement)) continue;
          const tooltip = node.classList.contains("tooltip") ? node : node.querySelector<HTMLElement>(".tooltip");
          if (!tooltip) continue;
          const hovered = document.querySelector<HTMLElement>(".nav-file-title:hover");
          if (hovered?.dataset.path) this.augmentSyncTooltip(hovered.dataset.path);
          return;
        }
      }
    });
    tooltipObserver.observe(document.body, { childList: true });
    this.register(() => tooltipObserver.disconnect());
    this.register(() => {
      this.loginToken++;
      this.stopTimer?.();
      this.edits.clear();
      window.clearTimeout(this.editTimer);
      this.cancelSync();
    });
    this.reschedule();
    this.spreadPlugin();
    offerGitignore(this);
  }

  async loadSettings(): Promise<void> {
    const stored = await this.loadData() as Record<string, unknown> | null;
    const legacyPlain = Boolean(stored && (typeof stored.secretKey === "string" || typeof stored.apiToken === "string"));
    const secretKey = openLocal(stored?.secretKeyBox) || (typeof stored?.secretKey === "string" ? stored.secretKey : "");
    const apiToken = openLocal(stored?.apiTokenBox) || (typeof stored?.apiToken === "string" ? stored.apiToken : "");
    const rest: Record<string, unknown> = { ...(stored ?? {}) };
    const legacyDebounce = typeof rest.debounceSeconds === "number" ? rest.debounceSeconds : 30;
    const legacyInterval = typeof rest.intervalMinutes === "number" ? rest.intervalMinutes : 5;
    const hadAutoSync = typeof rest.autoSync === "boolean";
    const hadAutoSyncSeconds = typeof rest.autoSyncSeconds === "number";
    delete rest.secretKey;
    delete rest.secretKeyBox;
    delete rest.apiToken;
    delete rest.apiTokenBox;
    delete rest.debounceSeconds;
    delete rest.intervalMinutes;
    delete rest.lastSyncKind;
    this.settings = { ...structuredClone(DEFAULT_SETTINGS), ...rest, secretKey, apiToken };
    if (!this.settings.encryptNotes || !this.settings.boundVaultId || this.settings.boundAccountId !== this.settings.accountId) {
      this.settings.secretKey = "";
    } else if (secretKey) {
      const box = sealLocal(secretKey);
      if (box.v === 1) this.legacyKeyBox = box;
    }
    Object.assign(this.settings, loadSyncHistory(rest.syncLog, this.settings.lastSyncAt, this.settings.lastSyncSummary));
    if (!hadAutoSync) this.settings.autoSync = true;
    if (!hadAutoSyncSeconds) {
      const seconds = legacyDebounce > 0 ? legacyDebounce : legacyInterval * 60;
      this.settings.autoSyncSeconds = clampAutoSyncSeconds(seconds);
    } else {
      this.settings.autoSyncSeconds = clampAutoSyncSeconds(this.settings.autoSyncSeconds);
    }
    const parallel = this.settings.transferParallel;
    this.settings.transferParallel = clampTransferParallel(typeof parallel === "number" ? parallel : 10);
    this.settings.excludePatterns = Array.isArray(rest.excludePatterns)
      ? rest.excludePatterns.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 200)
      : [];
    this.settings.maxFileBytes = clampMaxFileBytes(rest.maxFileBytes);
    this.settings.vaultMaxFiles = clampNonNegative(rest.vaultMaxFiles, 0, 1_000_000);
    this.settings.vaultMaxBytes = clampNonNegative(rest.vaultMaxBytes, 0, 1024 * 1024 * 1024 * 1024);
    this.settings.trashDays = clampTrashDays(rest.trashDays);
    this.settings.trashMaxFiles = clampNonNegative(rest.trashMaxFiles, 200, 100_000);
    this.settings.conflictPolicy = rest.conflictPolicy === "ask" || rest.conflictPolicy === "overwrite" ? rest.conflictPolicy : "snapshot";
    this.settings.syncMode = normalizeSyncMode(rest.syncMode);
    const storedPending = rest.pendingPullCount;
    this.settings.pendingPullCount = typeof storedPending === "number" && Number.isSafeInteger(storedPending) && storedPending > 0
      ? Math.min(storedPending, 1_000_000)
      : 0;
    this.settings.skipSharedLogin = rest.skipSharedLogin === true;
    const storedLimit = rest.autoVersionLimit;
    this.settings.autoVersionLimit = clampAutoVersionLimit(typeof storedLimit === "number" ? storedLimit : 100);
    this.settings.versionLimitOverrides = normalizeVersionLimits(rest.versionLimitOverrides);
    this.settings.checkpointRetries = normalizeCheckpointRetries(rest.checkpointRetries);
    const known = new Set(allSuffixes());
    const storedCustom = rest.customSuffixes;
    const custom = Array.isArray(storedCustom)
      ? [...new Set(storedCustom.filter((item): item is string => typeof item === "string" && !known.has(item) && /^[a-z0-9]{1,16}$/.test(item)))]
      : [];
    this.settings.customSuffixes = custom;
    const allowed = new Set([...known, ...custom]);
    const storedSuffixes = rest.syncSuffixes;
    this.settings.syncSuffixes = Array.isArray(storedSuffixes)
      ? storedSuffixes.filter((item): item is string => typeof item === "string" && allowed.has(item))
      : allSuffixes();
    if (typeof rest.syncOther !== "boolean") this.settings.syncOther = true;
    this.settings.obsidianConfig = normalizeObsidianConfig(rest.obsidianConfig);
    this.settings.index ??= {};
    const storedCursor = rest.changeCursor;
    this.settings.changeCursor = typeof storedCursor === "number" && Number.isSafeInteger(storedCursor) && storedCursor >= 0
      ? storedCursor
      : null;
    this.settings.boundVaultId = typeof rest.boundVaultId === "string" ? rest.boundVaultId : "";
    this.settings.vaultBindings = normalizeBindings(rest.vaultBindings);
    // One desktop shares one Inkwell account across every vault. The shared
    // file is authoritative, so a stale vault cannot keep a second account.
    this.settings.sharedConfig = true;
    const shared = readSharedConfig();
    let deviceChanged = false;
    if (shared.exists && shared.version >= SHARED_CONFIG_VERSION) {
      deviceChanged = this.adoptDeviceLogin(shared.config, true);
    } else if (vaultHasLogin(this.settings)) {
      // One-time migration: the first vault opened after upgrading keeps its
      // current account and makes it the account for this whole device.
      writeSharedConfig(this.settings, "replace");
    } else if (shared.exists) {
      deviceChanged = this.adoptDeviceLogin(shared.config, true);
      writeSharedConfig(this.settings, "replace");
    }
    const beforeHost = this.settings.host;
    const serverChoice = resolveStoredServerChoice({
      host: this.settings.host,
      serverKind: rest.serverKind,
      selfHostedHost: this.settings.selfHostedHost,
      hasLogin: Boolean(this.settings.apiToken.trim()),
    });
    this.settings.host = serverChoice.host;
    this.settings.serverKind = serverChoice.serverKind;
    this.settings.selfHostedHost = serverChoice.selfHostedHost;
    const migratedHost = beforeHost !== this.settings.host;
    if (this.settings.boundVault && this.settings.accountId && !this.settings.boundAccountId) {
      this.settings.boundAccountId = this.settings.accountId;
    }
    if (!hasActiveBinding(this.settings)) this.settings.encryptNotes = false;
    if (legacyPlain || shared.hadPlaintext || migratedHost || deviceChanged) await this.saveSettings();
  }

  async saveSettings(): Promise<void> {
    if (this.settings.sharedConfig && this.canWriteShared()) {
      writeSharedConfig(this.settings, "replace");
    }
    const { secretKey, apiToken, ...rest } = this.settings;
    await this.saveData({
      ...rest,
      secretKeyBox: this.legacyKeyBox,
      apiTokenBox: sealLocal(apiToken),
    });
  }

  spreadPlugin(): void {
    try {
      const installed = propagatePlugin(this);
      for (const path of installed) {
        const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
        new Notice(t("propagated", { name }));
      }
    } catch (error) {
      console.warn("Could not install the plugin into other vaults", error);
    }
  }

  openSyncRules(): void {
    new SyncSettingsModal(this.app, this, () => this.refreshLiveStatus()).open();
  }

  openSettings(): void {
    const setting = (this.app as unknown as {
      setting: { open: () => void; openTabById: (id: string) => void };
    }).setting;
    setting.open();
    setting.openTabById(this.manifest.id);
  }

  refreshRibbon(): void {
    if (!this.ribbonEl) return;
    this.ribbonEl.setAttribute("aria-label", t("syncNow"));
    this.ribbonEl.setAttribute("aria-label-position", "right");
  }

  private pinRibbonToBottom(): void {
    const icon = this.ribbonEl;
    if (!icon) return;
    const bottom = this.app.workspace.containerEl.querySelector(".workspace-ribbon.mod-left .side-dock-settings");
    if (!(bottom instanceof HTMLElement)) return;
    if (icon.parentElement !== bottom || bottom.lastElementChild !== icon) bottom.append(icon);
  }

  setAccountId(value: string): void {
    const next = value.trim();
    if (next !== this.settings.accountId) {
      this.forgetVaultKey();
      this.clearFileIndex();
      this.settings.apiToken = "";
    }
    this.settings.accountId = next;
    this.refreshRibbon();
  }

  setLogin(accountId: string, apiToken: string, displayName = "", loginCode = ""): void {
    this.settings.skipSharedLogin = !accountId.trim() && !apiToken.trim();
    const previous = this.settings.accountId;
    if (previous !== accountId) this.forgetVaultKey();
    if (previous && previous !== accountId) this.rememberBinding(previous);
    this.settings.accountId = accountId;
    this.settings.apiToken = apiToken;
    this.settings.displayName = displayName || (accountId === previous ? this.settings.displayName : "");
    if (!accountId.trim()) this.settings.loginCode = "";
    else if (loginCode) this.settings.loginCode = loginCode;
    else if (accountId !== previous) this.settings.loginCode = "";
    const saved = this.settings.vaultBindings[accountId];
    if (saved?.vaultId) {
      if (saved.vaultId !== this.settings.boundVaultId) this.clearFileIndex();
      this.settings.boundVaultId = saved.vaultId;
      this.settings.boundVault = saved.vaultName;
      this.settings.boundAccountId = accountId;
      this.settings.encryptNotes = saved.encryptNotes;
    } else if (this.settings.boundAccountId === accountId && (this.settings.boundVaultId || this.settings.boundVault)) {
      this.rememberBinding(accountId);
    } else {
      if (this.settings.boundVaultId || this.settings.boundVault) this.clearFileIndex();
      this.clearBinding();
    }
    this.refreshRibbon();
    if (this.settings.sharedConfig) this.publishDeviceLogin();
  }

  /** True when this vault's login can safely overwrite the shared device login. */
  private canWriteShared(): boolean {
    const shared = readSharedConfig();
    if (!shared.exists) return true;
    // A vault that is logged out must not erase the device login just because
    // it saved an unrelated setting. Explicit logout writes the empty state.
    if (!vaultHasLogin(this.settings)) return false;
    if (!vaultHasLogin(shared.config)) return false;
    return (shared.config?.accountId ?? "") === this.settings.accountId
      && (shared.config?.apiToken ?? "") === this.settings.apiToken;
  }

  /**
   * Copy the device login into this vault. The shared file wins over any
   * account this vault saved previously, and an empty shared login logs every
   * vault on this device out.
   */
  private adoptDeviceLogin(shared: Partial<SharedSyncConfig> | null, exists: boolean): boolean {
    if (!this.settings.sharedConfig || !exists) return false;
    if (!shared || !vaultHasLogin(shared)) {
      if (!vaultHasLogin(this.settings)) return false;
      this.setLogin("", "");
      return true;
    }
    const sameLogin = (shared.accountId ?? "") === this.settings.accountId
      && (shared.apiToken ?? "") === this.settings.apiToken;
    const sameExtras = (!shared.host?.trim() || shared.host === this.settings.host)
      && (!shared.accessToken || shared.accessToken === this.settings.accessToken);
    if (sameLogin && sameExtras) return false;
    if (shared.host?.trim() && shared.host !== this.settings.host) { this.forgetVaultKey(); this.settings.host = shared.host; }
    if (shared.accessToken) this.settings.accessToken = shared.accessToken;
    const previousAccount = this.settings.accountId;
    this.setLogin(shared.accountId ?? "", shared.apiToken ?? "", shared.displayName ?? "", shared.loginCode ?? "");
    if (previousAccount && previousAccount !== this.settings.accountId) {
      new Notice(t("deviceAccountSwitched", {
        name: shared.displayName || shared.accountId || "",
      }));
    }
    return true;
  }

  /** Re-read the device account, for example before a sync or when settings open. */
  refreshDeviceLogin(): boolean {
    if (!this.settings.sharedConfig) return false;
    const shared = readSharedConfig();
    if (!shared.exists) {
      if (vaultHasLogin(this.settings)) writeSharedConfig(this.settings, "replace");
      return false;
    }
    if (shared.version < SHARED_CONFIG_VERSION) {
      if (vaultHasLogin(this.settings)) {
        writeSharedConfig(this.settings, "replace");
        return false;
      }
      const changed = this.adoptDeviceLogin(shared.config, true);
      if (changed) writeSharedConfig(this.settings, "replace");
      return changed;
    }
    return this.adoptDeviceLogin(shared.config, true);
  }

  rememberBinding(accountId = this.settings.accountId): void {
    if (!accountId) return;
    if (!this.settings.boundVaultId && !this.settings.boundVault) return;
    if (this.settings.boundAccountId && this.settings.boundAccountId !== accountId) return;
    this.settings.vaultBindings[accountId] = {
      vaultId: this.settings.boundVaultId,
      vaultName: this.settings.boundVault,
      encryptNotes: this.settings.encryptNotes,
    };
  }

  clearBinding(): void {
    this.forgetVaultKey();
    this.settings.boundVault = "";
    this.settings.boundVaultId = "";
    this.settings.boundAccountId = "";
    this.settings.encryptNotes = false;
  }

  async alignEncryptionWithRemote(known?: boolean): Promise<boolean> {
    const encrypted = known ?? await this.remoteEncrypted();
    if (this.settings.encryptNotes === encrypted) return false;
    this.clearFileIndex();
    this.forgetVaultKey();
    this.settings.pendingPreview = true;
    this.settings.encryptNotes = encrypted;
    this.rememberBinding();
    await this.saveSettings();
    return true;
  }

  private async remoteEncrypted(): Promise<boolean> {
    if (!hasActiveBinding(this.settings)) return false;
    const host = resolveSyncHost(this.settings.host);
    const { vaults } = await new SyncClient(host, this.settings.apiToken).vaults();
    const match = this.settings.boundVaultId
      ? vaults.find((vault) => vault.id === this.settings.boundVaultId)
      : vaults.find((vault) => vault.name === this.settings.boundVault);
    return Boolean(match?.encrypted);
  }

  async refreshBoundIdentity(): Promise<void> {
    if (!this.settings.apiToken.trim() || this.settings.boundAccountId !== this.settings.accountId) return;
    if (!this.settings.boundVaultId && !this.settings.boundVault) return;
    const host = resolveSyncHost(this.settings.host);
    const { vaults } = await new SyncClient(host, this.settings.apiToken).vaults();
    const match = this.settings.boundVaultId
      ? vaults.find((vault) => vault.id === this.settings.boundVaultId)
      : vaults.find((vault) => vault.name === this.settings.boundVault);
    if (!match?.id) return;
    if (match.id === this.settings.boundVaultId && match.name === this.settings.boundVault && match.encrypted === this.settings.encryptNotes) return;
    await this.bindVault(match.name, match.encrypted, match.id);
  }

  async bindVault(name: string, encrypted: boolean, vaultId: string): Promise<void> {
    this.cancelSync();
    const switched = this.settings.boundVaultId !== vaultId || this.settings.boundAccountId !== this.settings.accountId;
    if (switched || this.settings.encryptNotes !== encrypted) {
      this.forgetVaultKey();
      this.clearFileIndex();
    }
    if (switched) this.settings.pendingPreview = true;
    this.settings.boundVault = name;
    this.settings.boundVaultId = vaultId;
    this.settings.boundAccountId = this.settings.accountId;
    this.settings.encryptNotes = encrypted;
    this.rememberBinding();
    await this.saveSettings();
    if (encrypted && !this.settings.secretKey) new Notice(t("fillKeyThenSync"));
  }

  forgetVaultKey(): void {
    this.keyTag = "";
    this.legacyKeyBox = undefined;
    this.settings.secretKey = "";
    this.verifiedFiles.clear();
  }

  async lockVaultKey() {
    if (this.isBusy()) throw Error(t("syncBusy"));
    this.forgetVaultKey();
    await this.saveSettings();
    this.refreshLiveStatus();
  }

  async manageVaultKey(state: EncryptionState, action: KeyAction, password: string) {
    if (this.isBusy()) throw Error(t("syncBusy"));
    if (!hasActiveBinding(this.settings) || state.id !== this.settings.boundVaultId) throw Error(t("needBind"));
    this.syncing = true;
    const run = this.beginSyncRun();
    try {
      const result = await changeVaultKey(this,state,action,password,run);
      if (this.isRunCancelled(run) || this.settings.boundVaultId !== state.id) throw new SyncCancelledError();
      this.forgetVaultKey();
      this.settings.secretKey = result.secret;
      this.keyTag = result.tag;
      if (result.converted || this.settings.encryptNotes !== result.encrypted) {
        this.clearFileIndex();
        this.settings.pendingPreview = true;
        this.settings.checkpointRetries = {};
      }
      this.settings.encryptNotes = result.encrypted;
      this.rememberBinding();
      await this.saveSettings();
      this.lastSyncErrorText = null;
    } finally {
      this.endSyncRun(run);
      this.hideProgress();
      this.syncing = false;
      this.refreshLiveStatus();
      this.armEdits();
    }
  }

  armLogin(host: string, state: string): void {
    this.pendingLogin = { host, state, expiresAt: Date.now() + 5 * 60 * 1000 };
  }

  async completeProtocolLogin(params: ObsidianProtocolData): Promise<void> {
    const pending = this.pendingLogin;
    const code = params.code ?? "";
    const state = params.state ?? "";
    if (!pending || pending.expiresAt < Date.now()) {
      new Notice(t("loginTimeout"));
      return;
    }
    if (!code || state !== pending.state || pending.host !== this.settings.host) {
      new Notice(t("loginMismatch"));
      return;
    }
    this.pendingLogin = null;
    const attempt = this.loginToken;
    try {
      const result = await exchangeLogin(pending.host, code, state);
      if (!this.isLoginCurrent(attempt) || pending.host !== this.settings.host) return;
      if (!result.accountId || !result.apiToken) throw new Error(t("loginEmpty"));
      this.setLogin(result.accountId, result.apiToken, result.displayName ?? "");
      await this.saveSettings();
      await this.refreshBoundIdentity();
      await this.alignEncryptionWithRemote();
      this.onAccountFilled?.(result.accountId);
      new Notice(t("loggedIn"));
      if (!hasActiveBinding(this.settings)) promptBind(this);
    } catch (error) {
      new Notice(error instanceof Error ? error.message : t("loginReturnFailed"));
    }
  }

  beginLogin(): number {
    this.pendingLogin = null;
    this.loginToken += 1;
    return this.loginToken;
  }

  isLoginCurrent(token: number): boolean {
    return token === this.loginToken;
  }

  isEditingPath(path: string) { return this.edits.editing(path); }
  isUnsavedPath(path: string) { return this.edits.unsaved(path); }

  private canSyncEdit(): boolean {
    return this.settings.autoSync && (!this.settings.encryptNotes || !!this.settings.secretKey) && !this.settings.pendingPreview && !this.isBusy() &&
      navigator.onLine !== false && hasActiveBinding(this.settings);
  }

  private armEdits(): void {
    window.clearTimeout(this.editTimer);
    if (this.flushingEdit || !this.canSyncEdit()) return;
    const task = this.edits.next();
    if (task) this.editTimer = window.setTimeout(() => void this.flushEdit(task.path), task.wait);
  }

  private async flushEdit(path: string) {
    if (this.flushingEdit || !this.canSyncEdit()) return;
    this.flushingEdit = true;
    try {
      await this.edits.prepare(path);
      // While saving, the user can keep typing, switch bindings or go offline.
      if (this.canSyncEdit() && this.edits.take(path)) await this.runBoundSync(false, "sync", path);
    } catch (error) {
      console.warn("[inkwell] Could not flush the pending editor change", error);
    } finally {
      this.flushingEdit = false;
      this.armEdits();
    }
  }

  reschedule(): void {
    if (!this.settings.autoSync) this.edits.clear();
    this.armEdits();
    this.stopTimer?.();
    this.armAutoTimer();
  }

  private armAutoTimer(): void {
    if (!this.settings.autoSync) {
      this.stopTimer = null;
      return;
    }
    const wait = clampAutoSyncSeconds(this.settings.autoSyncSeconds);
    this.settings.autoSyncSeconds = wait;
    let cancel: (() => void) | null = null;
    const timer = window.setTimeout(() => {
      void this.syncNow(false).finally(() => {
        if (this.stopTimer !== cancel) return;
        this.armAutoTimer();
      });
    }, this.edits.interval(wait));
    cancel = () => window.clearTimeout(timer);
    this.stopTimer = cancel;
  }

  /**
   * `settings` updates the settings line and leaves the status bar alone, so a
   * finished summary cannot cover the pending-pull cue.
   */
  showProgress(text: string): void {
    const now = Date.now();
    if (this.progressText === null) this.progressStartedAt = now;
    this.progressText = text;
    const match = /(\d+)\s*\/\s*(\d+)/.exec(text);
    if (match) {
      this.progressDone = Number(match[1]);
      this.progressTotal = Number(match[2]);
    }
    this.onProgress?.();
    if (!this.progressNotice) {
      this.progressNotice = new Notice(text, 0);
      this.progressAt = now;
      return;
    }
    if (now - this.progressAt < 100) return;
    this.progressAt = now;
    this.progressNotice.noticeEl.textContent = text;
  }

  currentSyncProgress(): { text: string; done: number; total: number; startedAt: number } | null {
    return this.progressText === null
      ? null
      : {
        text: this.progressText,
        done: this.progressDone,
        total: this.progressTotal,
        startedAt: this.progressStartedAt,
      };
  }

  isSyncing(): boolean {
    return this.syncing;
  }

  // Checking the cursor and local files must be cancellable and serialized,
  // without making the status bar or settings show a transfer in progress.
  isBusy(): boolean {
    return this.syncing || this.syncAbort !== null;
  }

  isCancelling(): boolean {
    return this.syncing && this.cancelRequested;
  }

  /**
   * Stop the current sync before it touches any more files or writes its index.
   * Rebinding, unbinding, and deleting a vault all call this so an in-flight run
   * cannot keep uploading to, or saving state for, the previous vault.
   */
  cancelSync(): void {
    if (!this.isBusy()) return;
    this.syncEpoch += 1;
    this.syncAbort?.abort();
    this.cancelRequested = true;
    this.pending = false;
    this.pendingPull = false;
    if (this.syncing) {
      this.hideProgress();
      this.setStatus(t("cancellingSync"), "settings");
    }
  }

  private beginSyncRun(): SyncRun {
    this.syncEpoch += 1;
    this.syncAbort = new AbortController();
    this.cancelRequested = false;
    return { id: this.syncEpoch, signal: this.syncAbort.signal, files: [] };
  }

  private endSyncRun(run: SyncRun): void {
    if (this.syncAbort?.signal === run.signal) this.syncAbort = null;
  }

  private isRunCancelled(run: SyncRun): boolean {
    return run.signal.aborted || run.id !== this.syncEpoch;
  }

  lastSyncError(): string | null {
    return this.lastSyncErrorText;
  }

  hideProgress(): void {
    this.progressNotice?.hide();
    this.progressNotice = null;
    this.progressAt = 0;
    this.progressText = null;
    this.progressDone = 0;
    this.progressTotal = 0;
    this.progressStartedAt = 0;
    this.onProgress?.();
  }

  setStatus(text: string, target: "all" | "settings" = "all"): void {
    if (target === "all") {
      const short = text.length > 80 ? `${text.slice(0, 80)}…` : text;
      this.statusBar?.setText(short);
      this.statusBar?.removeClass("is-pending-pull");
    }
    this.onStatus?.(text);
    this.onProgress?.();
  }

  /** Write this vault's login over the shared file. The device account is authoritative. */
  publishDeviceLogin(): boolean {
    return writeSharedConfig(this.settings, "replace");
  }

  /** Backwards-compatible alias for the old explicit "copy login" action. */
  publishSharedLogin(): boolean {
    return this.publishDeviceLogin();
  }

  /** Opt in to the shared login after this vault has logged out. */
  useSharedLogin(): boolean {
    if (vaultHasLogin(this.settings)) return false;
    const shared = readSharedConfig().config;
    if (!shared || !vaultHasLogin(shared)) return false;
    if (shared.host?.trim() && shared.host !== this.settings.host) { this.forgetVaultKey(); this.settings.host = shared.host; }
    if (!this.settings.accessToken.trim() && shared.accessToken) this.settings.accessToken = shared.accessToken;
    this.setLogin(shared.accountId ?? "", shared.apiToken ?? "", shared.displayName ?? "", shared.loginCode ?? "");
    return true;
  }

  private queueSyncTooltip(path: string): void {
    this.cancelSyncTooltip();
    this.tooltipTimer = window.setTimeout(() => {
      this.tooltipTimer = null;
      this.augmentSyncTooltip(path);
    }, 1100);
  }

  private cancelSyncTooltip(): void {
    if (this.tooltipTimer !== null) {
      window.clearTimeout(this.tooltipTimer);
      this.tooltipTimer = null;
    }
  }

  private augmentSyncTooltip(path: string): void {
    const hovered = document.querySelector<HTMLElement>(".nav-file-title:hover");
    if (hovered?.dataset.path !== path) return;
    const tooltip = document.querySelector<HTMLElement>(".tooltip");
    if (!tooltip || !tooltip.isConnected || tooltip.querySelector(".inkwell-sync-tooltip")) return;
    const line = document.createElement("div");
    line.className = "inkwell-sync-tooltip";
    line.textContent = this.syncTooltipText(path);
    tooltip.appendChild(line);
    tooltip.style.width = "";
    tooltip.style.height = "";
  }

  private syncTooltipText(path: string): string {
    const entry = Object.values(this.settings.index).find((item) => item.path === path);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      return entry?.syncedAt
        ? t("tooltipSyncedAt", { time: formatTooltipStamp(entry.syncedAt) })
        : t("tooltipPending");
    }
    if (!isPathSyncSelected(this, path)) return t("tooltipNotSelected");
    if (file.stat.size > clampMaxFileBytes(this.settings.maxFileBytes)) return t("tooltipTooLarge");
    if (entry?.syncedAt && !this.isPending(path, file.stat.mtime, file.stat.size, entry)) {
      return t("tooltipSyncedAt", { time: formatTooltipStamp(entry.syncedAt) });
    }
    if (!this.settings.apiToken.trim() || !this.settings.accountId.trim()) return t("tooltipNotLoggedIn");
    if (!this.settings.boundVault.trim() || !this.settings.boundVaultId.trim() || this.settings.boundAccountId !== this.settings.accountId) {
      return t("tooltipNotBound");
    }
    return t("tooltipPending");
  }

  private decorateExplorer(): void {
    const maxBytes = clampMaxFileBytes(this.settings.maxFileBytes);
    const titles = this.app.workspace.containerEl.querySelectorAll<HTMLElement>(".nav-file-title[data-path]");
    for (const title of Array.from(titles)) {
      const path = title.dataset.path ?? "";
      const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
      const skipped = file instanceof TFile
        && (!isPathSyncSelected(this, path) || file.stat.size > maxBytes);
      if (skipped) {
        title.addClass("inkwell-not-synced");
        if (title.getAttribute("data-inkwell-sync-label") !== t("notSyncedBadge")) {
          title.setAttribute("data-inkwell-sync-label", t("notSyncedBadge"));
        }
      } else if (title.hasClass("inkwell-not-synced")) {
        title.removeClass("inkwell-not-synced");
        title.removeAttribute("data-inkwell-sync-label");
      }
    }
  }

  refreshLiveStatus(): void {
    if (this.syncing || !this.statusBar) return;
    const byPath = new Map<string, FileIndexEntry>();
    for (const entry of Object.values(this.settings.index)) {
      if (entry.path) byPath.set(entry.path, entry);
    }
    const files = this.app.vault.getFiles().filter((file) => isSyncablePath(file.path, this.settings.obsidianConfig));
    let pending = 0;
    let synced = 0;
    for (const file of files) {
      if (this.isPending(file.path, file.stat.mtime, file.stat.size, byPath.get(file.path))) pending++;
      else synced++;
    }
    const active = this.app.workspace.getActiveFile();
    let current = "";
    if (active && isSyncablePath(active.path, this.settings.obsidianConfig)) {
      const entry = byPath.get(active.path);
      if (this.isPending(active.path, active.stat.mtime, active.stat.size, entry)) {
        current = ` · ${t("thisPending")}`;
      } else if (entry?.syncedAt) {
        current = ` · ${t("thisSynced", { time: formatStamp(entry.syncedAt) })}`;
      }
    }
    const pullFirst = statusBarActivatesPull(this.settings.syncMode, this.settings.pendingPullCount);
    this.statusBar.setText(this.settings.encryptNotes && !this.settings.secretKey ? t("lockedKey") : this.settings.pendingPreview && hasActiveBinding(this.settings) ? t("reviewPending") : formatLiveStatus({
      pendingPull: pullFirst ? t("pendingPull", { n: this.settings.pendingPullCount }) : "",
      pending: t("pending", { n: pending }),
      synced: t("synced", { n: synced }),
      current,
      pullFirst,
    }));
    if (pullFirst) this.statusBar.addClass("is-pending-pull");
    else this.statusBar.removeClass("is-pending-pull");
    const label = pullFirst ? t("pendingPullClick") : t("syncNow");
    this.statusBar.setAttribute("aria-label", label);
    this.statusBar.setAttribute("title", label);
  }

  clearFileIndex(): void {
    window.clearTimeout(this.editTimer);
    this.edits.clear();
    this.verifiedFiles.clear();
    this.settings.index = {};
    this.settings.changeCursor = null;
    this.settings.pendingPullCount = 0;
  }

  private isPending(path: string, mtime: number, size: number, entry: FileIndexEntry | undefined): boolean {
    if (this.dirtyPaths.has(path)) return true;
    if (!entry?.syncedAt) return true;
    return entry.mtime !== mtime || entry.size !== size;
  }

  async previewSync(): Promise<boolean> {
    if (this.isBusy()) { new Notice(t("syncBusy")); return false; }
    return this.runBoundSync(true, "sync", undefined, true);
  }

  async syncNow(manual: boolean): Promise<boolean> {
    return this.runBoundSync(manual, "sync");
  }

  async pullNow(manual: boolean): Promise<boolean> {
    return this.runBoundSync(manual, "pull");
  }

  private async runBoundSync(manual: boolean, intent: "sync" | "pull", targetPath?: string, preview = false): Promise<boolean> {
    if (!manual && (this.settings.pendingPreview || !this.settings.autoSync || navigator.onLine === false)) return false;
    if (this.isBusy()) {
      if (manual) {
        this.pending = true;
        this.pendingPull = intent === "pull";
        if (this.syncing) new Notice(t("syncing"));
      }
      return false;
    }
    this.refreshDeviceLogin();
    if (!this.settings.apiToken.trim()) {
      if (manual) new Notice(t("needLogin"));
      this.refreshLiveStatus();
      return false;
    }
    if (!hasActiveBinding(this.settings)) {
      if (manual) new Notice(t("needBind"));
      this.refreshLiveStatus();
      return false;
    }
    if (this.settings.encryptNotes && !this.settings.secretKey) {
      if (manual) new Notice(t("fillKeyThenSync"));
      this.refreshLiveStatus();
      return false;
    }
    const startedAt = Date.now();
    const vault = this.settings.boundVault;
    const run = this.beginSyncRun();
    run.targetPath = targetPath;
    run.preview = preview || this.settings.pendingPreview;
    run.onTransfer = () => {
      this.syncing = true;
      this.lastSyncErrorText = null;
      this.setStatus(intent === "pull" ? t("pullingNow") : t("syncingNow"));
      this.onProgress?.();
    };
    const pass = intent === "pull" ? passForPull(this.settings.syncMode) : passForSync(this.settings.syncMode);
    const pendingBefore = this.settings.pendingPullCount;
    const record = (result: SyncRecord["result"], summary = "") => {
      this.settings.lastSyncAt = startedAt;
      this.settings.syncLog = prependSyncRecord(this.settings.syncLog, {
        startedAt, durationMs: Math.max(0, Date.now() - startedAt), vault, manual, pass, result, summary, files: run.files,
      });
    };
    try {
      const summary = await pushVault(this, manual ? "manual" : "auto", pass, run);
      if (this.isRunCancelled(run)) throw new SyncCancelledError();
      if (run.preview && this.settings.pendingPreview) {
        this.settings.pendingPreview = false;
        run.needsSave = true;
      }
      const notifyPull = shouldNoticePendingPull({
        pass,
        before: pendingBefore,
        after: this.settings.pendingPullCount,
        manual,
      });
      if (run.checkedOnly) {
        if (run.needsSave) await this.saveSettings();
        if (manual && !notifyPull && !run.preview) new Notice(t("noChanges"));
      } else {
        // Persist the completed run with its index in the same settings write.
        const previous = this.settings.syncLog;
        record("success", summary);
        try {
          await this.saveSettings();
        } catch (error) {
          this.settings.syncLog = previous;
          throw error;
        }
        this.lastSyncErrorText = null;
        this.setStatus(summary, "settings");
        if (manual) new Notice(summary);
      }
      if (notifyPull) {
        new Notice(t("pendingPullNotice", { n: this.settings.pendingPullCount }), 10000);
      }
      return true;
    } catch (error) {
      const cancelled = error instanceof SyncCancelledError || this.isRunCancelled(run);
      if (cancelled && !this.syncing) return false;
      if (error instanceof UnsafeSyncError && !cancelled) this.settings.pendingPreview = true;
      // Do not persist raw request errors (they can include signed URLs).
      record(cancelled ? "cancelled" : "failed");
      await this.saveSettings().catch(() => console.warn("Could not save sync history"));
      if (cancelled) {
        this.lastSyncErrorText = null;
        this.setStatus(t("syncCanceled"), "settings");
        return false;
      }
      if (error instanceof SessionExpiredError) {
        this.setLogin("", "", "");
        await this.saveSettings();
      }
      const message = error instanceof Error ? error.message : t("syncFailed");
      this.lastSyncErrorText = message;
      if (/remote vault does not exist|vault does not exist/i.test(message)) {
        const accountId = this.settings.accountId;
        if (accountId) delete this.settings.vaultBindings[accountId];
        this.clearBinding();
        this.clearFileIndex();
        await this.saveSettings();
        this.refreshRibbon();
        this.lastSyncErrorText = t("remoteVaultMissing");
        this.setStatus(t("notSynced"), "settings");
        new Notice(t("remoteVaultMissing"), 10000);
        if (manual) promptBind(this);
        return false;
      }
      this.setStatus(this.settings.lastSyncSummary || t("notSynced"), "settings");
      new Notice(message, 8000);
      return false;
    } finally {
      this.endSyncRun(run);
      const refresh = this.syncing || !run.checkedOnly || run.needsSave || this.lastSyncErrorText;
      this.syncing = false;
      if (this.progressText !== null) this.hideProgress();
      this.cancelRequested = false;
      if (refresh) {
        this.onProgress?.();
        this.refreshLiveStatus();
      }
      this.followQueued();
    }
  }

  private followQueued(): void {
    const pull = this.pendingPull;
    this.pendingPull = false;
    if (this.pending) {
      this.pending = false;
      if (pull) void this.pullNow(true);
      else void this.syncNow(true);
    } else if (this.reconnect) {
      this.reconnect = false;
      void this.syncNow(false).finally(() => this.armEdits());
    } else this.armEdits();
  }

  confirmRestore(): void {
    new RestoreModal(this.app, this).open();
  }

  openFileHistory(): void {
    new FileHistoryModal(this.app, this).open();
  }

  markClean(path: string): void {
    this.dirtyPaths.delete(path);
    this.refreshLiveStatus();
  }

  async restoreNow(remote: { id: string; name: string }, mode: RestoreMode, folder = "", password = ""): Promise<void> {
    if (this.isBusy()) {
      new Notice(t("syncBusy"));
      return;
    }
    this.syncing = true;
    this.setStatus(t("restoring"));
    try {
      const summary = await restoreVault(this, remote, mode, folder, password);
      this.setStatus(summary);
      new Notice(summary);
    } catch (error) {
      const message = error instanceof Error ? error.message : t("restoreFailed");
      this.setStatus(message);
      new Notice(message);
    } finally {
      this.syncing = false;
      this.refreshLiveStatus();
      this.followQueued();
    }
  }
}

function normalizeVersionLimits(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object") return {};
  const limits: Record<string, number> = {};
  for (const [fileId, raw] of Object.entries(value)) {
    if (!/^[0-9a-f]{64}$/.test(fileId) || typeof raw !== "number") continue;
    limits[fileId] = clampAutoVersionLimit(raw);
  }
  return limits;
}

function normalizeBindings(value: unknown): Record<string, VaultBinding> {
  if (!value || typeof value !== "object") return {};
  const bindings: Record<string, VaultBinding> = {};
  for (const [accountId, raw] of Object.entries(value)) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as { vaultId?: unknown; vaultName?: unknown; encryptNotes?: unknown };
    if (typeof row.vaultId !== "string" || typeof row.vaultName !== "string") continue;
    bindings[accountId] = {
      vaultId: row.vaultId,
      vaultName: row.vaultName,
      encryptNotes: row.encryptNotes === true,
    };
  }
  return bindings;
}

export function clampAutoSyncSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return 30;
  return Math.min(86400, Math.max(30, Math.floor(seconds)));
}

function formatTooltipStamp(ms: number): string {
  const date = new Date(ms);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatStamp(ms: number): string {
  const date = new Date(ms);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
