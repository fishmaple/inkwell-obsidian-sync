import { openTimeMachine, openDuplicates } from "./time-machine";
import { countFiles } from "../shared/src/counts";
import { Modal, Notice, PluginSettingTab, Setting, setIcon, type App } from "obsidian";
import { randomSecret } from "../shared/src/codec";
import type { VaultStat } from "../shared/src/protocol";
import { DuplicateVaultError, SyncClient, fetchHealth, openExternal, resolveSyncHost } from "./client";
import { businessLoginUrl, BUSINESS_SERVER_HOST, OFFICIAL_WEBSITE, OPEN_SOURCE_REPO, hostForServerKind, type ServerKind } from "./server-mode";
import { t, formatVaultMeta } from "./i18n";
import { canSealSecrets } from "./local-secret";
import { isDesktopApp } from "./obsidian-dir";
import { readSharedConfig, sharedConfigProblem } from "./shared-config";
import { promptBind } from "./bind-prompt";
import { wipePlaintextHistory } from "./history";
import { clampAutoVersionLimit } from "../shared/src/history";
import { clampTransferParallel } from "./sync";
import { hasActiveBinding } from "./binding";
import { TrashModal } from "./trash";
import { clampMaxFileBytes, clampNonNegative, clampTrashDays } from "./limits";
import { FILE_GROUPS, isKnownSuffix, normalizeSuffix } from "./file-kinds";
import { DEFAULT_OBSIDIAN_CONFIG, type ObsidianConfigCategory, type ObsidianConfigSettings } from "./obsidian-config";
import type InkwellPlugin from "./main";

export class InkwellSettingTab extends PluginSettingTab {
  private keyInput: HTMLInputElement | null = null;
  private statusEl: HTMLElement | null = null;
  private progressEl: HTMLElement | null = null;
  private progressTimer: number | null = null;
  private loginKey = "";
  private pairingCode = "";

  constructor(private readonly plugin: InkwellPlugin) {
    super(plugin.app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    if (this.progressTimer !== null) {
      window.clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
    this.plugin.refreshDeviceLogin();
    containerEl.empty();
    containerEl.createEl("h2", { text: t("title") });
    if (!canSealSecrets()) containerEl.createEl("p", { text: t("secretsPlain"), cls: "inkwell-status-line" });
    if (sharedConfigProblem()) containerEl.createEl("p", { text: t("sharedMissing"), cls: "inkwell-status-line" });

    const loggedIn = Boolean(this.plugin.settings.apiToken.trim());
    const kind = this.plugin.settings.serverKind;

    this.renderSharedConfig(containerEl);

    const modeSetting = new Setting(containerEl).setName(t("serverMode"));
    if (kind === "self_hosted") {
      modeSetting.setDesc(t("serverModeOpenSourceDesc"));
      const link = modeSetting.descEl.createEl("a", { text: t("githubLink"), href: OPEN_SOURCE_REPO });
      link.onclick = (event) => {
        event.preventDefault();
        openExternal(OPEN_SOURCE_REPO);
      };
    } else {
      modeSetting.setDesc(t("serverModeBusinessDesc"));
    }
    modeSetting.addDropdown((drop) => {
      drop.addOption("business", t("serverModeBusiness"));
      drop.addOption("self_hosted", t("serverModeSelfHosted"));
      drop.setValue(kind === "self_hosted" ? "self_hosted" : "business");
      drop.onChange(async (value) => {
        const next: ServerKind = value === "self_hosted" ? "self_hosted" : "business";
        const previousHost = this.plugin.settings.host.trim();
        if (next === "business" && previousHost) {
          this.plugin.settings.selfHostedHost = previousHost;
        }
        const nextHost = next === "business" ? BUSINESS_SERVER_HOST : hostForServerKind(next, this.plugin.settings.selfHostedHost);
        if (nextHost !== previousHost) this.clearLoginForHostChange();
        this.plugin.settings.serverKind = next;
        this.plugin.settings.host = nextHost;
        await this.plugin.saveSettings();
        this.display();
      });
    });

    if (kind === "self_hosted") {
      const host = new Setting(containerEl)
        .setName(t("host"))
        .setDesc(t("hostDesc"));
      host.nameEl.createSpan({ text: " *", cls: "inkwell-star" });
      host.addText((text) => {
        text.setPlaceholder("https://sync.example.com")
          .setValue(this.plugin.settings.host)
          .onChange(async (value) => {
            this.plugin.settings.host = value.trim();
            this.plugin.settings.selfHostedHost = this.plugin.settings.host;
            await this.plugin.saveSettings();
          });
      });
      host.addButton((button) => {
        button.setButtonText(t("checkServer")).onClick(() => { void this.checkServer(); });
      });
      host.addButton((button) => {
        button.setButtonText(t("openInBrowser")).onClick(() => { this.openServerInBrowser(); });
      });
    }

    const account = new Setting(containerEl).setName(t("account"));
    account.descEl.addClass("inkwell-account");
    if (!loggedIn) {
      account.setDesc(t("notLoggedIn"));
      account.addButton((button) => {
        button.setButtonText(t("login")).setCta().onClick(() => {
          if (kind === "business") return this.loginBusiness();
          new LoginModal(this.app, this.plugin, () => this.display()).open();
        });
      });
    } else {
      account.setDesc("");
      const shown = this.plugin.settings.loginCode || t("accountCodeMissing");
      account.descEl.createDiv({ text: kind === "business"
        ? this.plugin.settings.displayName || this.plugin.settings.accountId
        : t("accountCodeLine", { code: shown }) });
      account.addButton((button) => {
        button.setButtonText(t("logout")).onClick(() => {
          this.confirmLogout();
        });
      });
      void this.refreshProfile();
    }

    const encrypt = new Setting(containerEl)
      .setName(t("encrypt"))
      .setDesc(this.plugin.settings.encryptNotes ? t("encryptOn") : t("encryptDesc"));
    if (this.plugin.settings.encryptNotes) {
      encrypt.addText((text) => {
        text.inputEl.type = "password";
        this.keyInput = text.inputEl;
        text.setPlaceholder(t("secret"))
          .setValue(this.plugin.settings.secretKey)
          .onChange(async (value) => {
            const previous = this.plugin.settings.secretKey;
            this.plugin.setSecret(value);
            await this.plugin.saveSettings();
            this.plugin.refreshLiveStatus();
            if (previous.trim().length < 16 && value.trim().length >= 16 && this.plugin.settings.boundVault) {
              void this.plugin.syncNow(true);
            }
          });
      });
      encrypt.addButton((button) => {
        button.setButtonText(t("generate")).onClick(async () => {
          const secret = randomSecret();
          if (this.keyInput) {
            this.keyInput.type = "text";
            this.keyInput.value = secret;
          }
          this.plugin.setSecret(secret);
          await this.plugin.saveSettings();
          this.plugin.refreshLiveStatus();
          await navigator.clipboard.writeText(secret).catch(() => undefined);
          new Notice(t("generated"), 10000);
          if (this.plugin.settings.boundVault) void this.plugin.syncNow(true);
        });
      });
      encrypt.addButton((button) => {
        button.setButtonText(t("show")).onClick(() => {
          if (!this.keyInput) return;
          const hidden = this.keyInput.type === "password";
          this.keyInput.type = hidden ? "text" : "password";
          button.setButtonText(hidden ? t("hide") : t("show"));
        });
      });
    }
    encrypt.addToggle((toggle) => {
      toggle.setValue(this.plugin.settings.encryptNotes).onChange(async (value) => {
        if (!value) {
          if (this.plugin.settings.encryptNotes) {
            toggle.setValue(true);
            new Notice(t("encryptLocked"));
          }
          return;
        }
        if (!hasActiveBinding(this.plugin.settings)) {
          toggle.setValue(false);
          new Notice(t("encryptNeedsBind"));
          return;
        }
        if (this.plugin.settings.encryptNotes) return;
        const ok = await confirmEncrypt(this.app);
        if (!ok) {
          toggle.setValue(false);
          return;
        }
        await new SyncClient(resolveSyncHost(this.plugin.settings.host), this.plugin.settings.apiToken).ensureVault(this.plugin.settings.boundVault, true);
        this.plugin.settings.encryptNotes = true;
        this.plugin.clearFileIndex();
        await this.plugin.saveSettings();
        this.display();
        if (this.plugin.settings.secretKey.trim().length >= 16 && this.plugin.settings.boundVault) {
          void this.plugin.syncNow(true);
        } else {
          new Notice(t("fillKeyThenSync"));
        }
      });
    });

    new Setting(containerEl)
      .setName(t("syncLog"))
      .setDesc(t("syncLogDesc"))
      .addButton(button => button.setButtonText(t("syncLogOpen")).onClick(() => {
        new SyncLogModal(this.app, this.plugin).open();
      }));

    new Setting(containerEl)
      .setName(t("timeMachine"))
      .addButton(button => button.setButtonText(t("timeMachine")).onClick(() => void openTimeMachine(this.plugin)))
      .addButton(button => button.setButtonText(t("duplicates")).onClick(() => void openDuplicates(this.plugin)));
    new Setting(containerEl)
      .setName(t("previewSync")).setDesc(this.plugin.settings.pendingPreview ? t("reviewPending") : t("previewHint"))
      .addButton(button => button.setButtonText(t("previewSync")).onClick(() => void this.plugin.previewSync()));
    containerEl.createEl("h3", { text: t("syncBehavior") });

    new Setting(containerEl)
      .setName(t("syncSettings"))
      .setDesc(t("syncSettingsDesc"))
      .addButton((button) => {
        button.setButtonText(t("syncSettings")).onClick(() => {
          new SyncSettingsModal(this.app, this.plugin, () => this.display()).open();
        });
      });

    const bound = hasActiveBinding(this.plugin.settings);
    const vaults = new Setting(containerEl)
      .setName(t("vaultList"))
      .setDesc(bindingText(this.plugin));
    if (this.plugin.settings.apiToken.trim()) {
      vaults.addButton((button) => {
        button.setButtonText(t("manageVaults")).onClick(() => {
          new VaultManageModal(this.app, this.plugin, () => this.display()).open();
        });
      });
    }
    if (bound) {
      vaults.descEl.createDiv({
        text: t("remoteId", { id: this.plugin.settings.boundVaultId }),
        cls: "inkwell-status-line",
      });
      vaults.addButton((button) => {
        button.setButtonText(t("openRemote")).onClick(() => { void this.openRemote(); });
      });
    } else if (this.plugin.settings.apiToken.trim()) {
      vaults.addButton((button) => {
        button.setButtonText(t("pickRemote")).setCta().onClick(() => { promptBind(this.plugin); });
      });
    }
    void this.refreshBinding();

    new Setting(containerEl)
      .setName(t("syncMode"))
      .setDesc(this.plugin.settings.syncMode === "push_only" ? t("syncModePushDesc") : t("syncModeBothDesc"))
      .addDropdown((drop) => {
        drop.addOption("bidirectional", t("syncModeBoth"));
        drop.addOption("push_only", t("syncModePush"));
        drop.setValue(this.plugin.settings.syncMode);
        drop.onChange(async (value) => {
          const mode = value === "push_only" ? "push_only" : "bidirectional";
          if (mode === this.plugin.settings.syncMode) return;
          this.plugin.settings.syncMode = mode;
          await this.plugin.saveSettings();
          this.plugin.refreshLiveStatus();
          this.display();
        });
      });

    new Setting(containerEl)
      .setName(t("conflictPolicy"))
      .setDesc(t("conflictPolicyDesc"))
      .addDropdown((drop) => {
        drop.addOption("snapshot", t("conflictSnapshot"));
        drop.addOption("ask", t("conflictAsk"));
        drop.addOption("overwrite", t("conflictOverwrite"));
        drop.setValue(this.plugin.settings.conflictPolicy || "snapshot");
        drop.onChange(async (value) => {
          if (value !== "ask" && value !== "snapshot" && value !== "overwrite") return;
          this.plugin.settings.conflictPolicy = value;
          await this.plugin.saveSettings();
        });
      });
    new Setting(containerEl)
      .setName(t("advancedSettings"))
      .setDesc(t("advancedSettingsDesc"))
      .addButton((button) => {
        button.setButtonText(t("advancedSettings")).onClick(() => {
          new AdvancedSettingsModal(this.app, this.plugin, () => this.display()).open();
        });
      });

    const actions = new Setting(containerEl)
      .setName(t("actions"))
      .addButton((button) => button.setButtonText(t("syncNow")).setCta().onClick(() => { void this.plugin.syncNow(true); }));
    if (this.plugin.settings.syncMode === "push_only") {
      actions.addButton((button) => button.setButtonText(t("pullRemote")).onClick(() => { void this.plugin.pullNow(true); }));
    }
    actions.addButton((button) => button.setButtonText(t("restore")).onClick(() => { this.plugin.confirmRestore(); }));

    this.statusEl = containerEl.createDiv({ cls: "inkwell-status-line" });
    this.statusEl.hide();
    this.plugin.onStatus = (text) => {
      if (!this.statusEl) return;
      this.statusEl.setText(text);
      this.statusEl.toggle(!this.plugin.isSyncing() && text !== this.plugin.settings.lastSyncSummary && text !== t("notSynced"));
    };
    this.plugin.onAccountFilled = () => {
      this.display();
    };

    new Setting(containerEl)
      .setName(t("about"))
      .setDesc(t("aboutDesc", { version: this.plugin.manifest.version }))
      .addButton((button) => {
        button.setButtonText(t("openWebsite")).onClick(() => openExternal(kind === "business" ? BUSINESS_SERVER_HOST : OFFICIAL_WEBSITE));
      });

    this.progressEl = containerEl.createDiv({ cls: "inkwell-progress-card" });
    this.plugin.onProgress = () => {
      this.renderProgress();
      this.ensureProgressTimer();
    };
    this.renderProgress();
    this.ensureProgressTimer();
  }

  private ensureProgressTimer(): void {
    const syncing = this.plugin.isSyncing();
    if (syncing && this.progressTimer === null) {
      this.progressTimer = window.setInterval(() => this.renderProgress(), 1000);
    } else if (!syncing && this.progressTimer !== null) {
      window.clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
  }

  private renderProgress(): void {
    if (!this.progressEl) return;
    this.progressEl.empty();
    const syncing = this.plugin.isSyncing();
    const progress = this.plugin.currentSyncProgress();
    const error = syncing ? null : this.plugin.lastSyncError();
    const title = this.progressEl.createDiv({
      cls: "inkwell-progress-title",
      text: syncing ? t("syncProgressTitle") : error ? t("lastSyncErrorTitle") : t("lastSyncTitle"),
    });
    if (syncing) {
      const cancelling = this.plugin.isCancelling();
      this.progressEl.createDiv({ cls: "inkwell-progress-text", text: cancelling ? t("cancellingSync") : progress?.text ?? t("syncingNow") });
      if (cancelling) return;
      if (progress && progress.total > 0) {
        const percent = Math.max(0, Math.min(100, Math.round((progress.done / progress.total) * 100)));
        const bar = this.progressEl.createDiv({ cls: "inkwell-progress-bar" });
        bar.createDiv({ cls: "inkwell-progress-fill" }).style.width = `${percent}%`;
        const note = this.progressEl.createDiv({ cls: "inkwell-progress-note" });
        note.createSpan({ text: `${percent}%` });
        if (progress.startedAt > 0) {
          note.createSpan({ text: t("syncElapsed", { time: formatDuration(Date.now() - progress.startedAt) }) });
        }
      } else {
        this.progressEl.createDiv({
          cls: "inkwell-progress-note",
          text: t("syncElapsed", { time: formatDuration(progress?.startedAt ? Date.now() - progress.startedAt : 0) }),
        });
      }
    } else {
      const { lastSyncAt, lastSyncSummary, index, syncLog } = this.plugin.settings;
      const latest = syncLog[0];
      const outcome = latest && latest.startedAt === lastSyncAt ? latest.result : undefined;
      const [previous, restoredCounts] = lastSyncSummary.split("\n");
      const result = outcome === "cancelled" ? t("syncCanceled") : outcome === "failed" ? t("syncFailed") : previous;
      const summary = this.progressEl.createDiv({ cls: "inkwell-progress-text" });
      if (error) summary.addClass("inkwell-progress-error");
      summary.createSpan({ text: error || result || t("notSynced") });
      if (lastSyncAt) {
        summary.createSpan({ cls: "inkwell-sync-time", text: " · " + formatStamp(lastSyncAt) });
      }
      const entries = Object.values(index);
      if (restoredCounts && !error && result === previous) {
        this.progressEl.createDiv({ cls: "inkwell-progress-note", text: restoredCounts });
      } else if (entries.length || outcome === "success") {
        title.createSpan({ text: " · " + t("indexedFiles", { files: entries.length }) });
        const counts = countFiles(entries.map(entry => entry.path), this.app.vault.configDir);
        counts.folders = this.app.vault.getAllFolders(false)
          .filter(folder => !folder.path.split("/").some(part => part.startsWith("."))).length;
        this.progressEl.createDiv({
          cls: "inkwell-progress-note",
          text: t("fileCounts", { ...counts }),
          attr: { title: t("countsHelp") },
        });
      }
    }
  }

  hide(): void {
    if (this.progressTimer !== null) {
      window.clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
    this.progressEl = null;
    this.plugin.onStatus = undefined;
    this.plugin.onProgress = undefined;
    this.plugin.onAccountFilled = undefined;
    this.plugin.onSyncMeta = undefined;
    super.hide();
  }

  private renderSharedConfig(containerEl: HTMLElement): void {
    const available = isDesktopApp() && !sharedConfigProblem();
    if (!available) return;
    const shared = readSharedConfig().config;
    const name = shared?.displayName || shared?.accountId || "";
    const state = name ? t("sharedConfigOn", { name }) : t("sharedConfigOnEmpty");
    new Setting(containerEl)
      .setName(t("sharedConfig"))
      .setDesc(`${t("sharedConfigRequired")}\n${state}`);
  }

  private async refreshProfile(): Promise<void> {
    const token = this.plugin.settings.apiToken.trim();
    if (!token) return;
    try {
      const profile = await new SyncClient(resolveSyncHost(this.plugin.settings.host), token).profile();
      const name = profile.displayName.trim();
      if (!name || name === this.plugin.settings.displayName) return;
      this.plugin.settings.displayName = name;
      await this.plugin.saveSettings();
      this.display();
    } catch {
      // Older servers do not expose the account name.
    }
  }

  private confirmLogout(): void {
    new LogoutConfirm(this.app, (ok) => {
      if (ok) void this.logout();
    }).open();
  }

  private async logout(): Promise<void> {
    const token = this.plugin.settings.apiToken.trim();
    if (token) {
      try {
        await new SyncClient(resolveSyncHost(this.plugin.settings.host), token).logout();
      } catch {
        // The remote token may already be invalid. Clear the local login anyway.
      }
    }
    this.plugin.rememberBinding();
    this.plugin.settings.skipSharedLogin = true;
    this.plugin.settings.apiToken = "";
    this.plugin.settings.accountId = "";
    this.plugin.settings.loginCode = "";
    this.plugin.settings.displayName = "";
    this.plugin.settings.encryptNotes = false;
    this.plugin.publishDeviceLogin();
    await this.plugin.saveSettings();
    this.plugin.refreshRibbon();
    new Notice(t("loggedOut"));
    this.display();
  }

  private async refreshBinding(): Promise<void> {
    const before = `${this.plugin.settings.boundVaultId}|${this.plugin.settings.encryptNotes}`;
    try {
      await this.plugin.refreshBoundIdentity();
    } catch {
      return;
    }
    const after = `${this.plugin.settings.boundVaultId}|${this.plugin.settings.encryptNotes}`;
    if (after !== before) this.display();
  }

  private async openRemote(): Promise<void> {
    try {
      const host = resolveSyncHost(this.plugin.settings.host);
      const token = this.plugin.settings.apiToken.trim();
      const vaultId = this.plugin.settings.boundVaultId.trim();
      if (!token || !vaultId) throw new Error(t("needBind"));
      const { code } = await new SyncClient(host, token).webSession();
      openExternal(`${host}/account/enter?code=${encodeURIComponent(code)}&vault=${encodeURIComponent(vaultId)}`);
    } catch (error) {
      new Notice(error instanceof Error ? error.message : t("cannotOpen"));
    }
  }

  private loginBusiness(): void {
    if (this.plugin.settings.host !== BUSINESS_SERVER_HOST) {
      new Notice(t("loginMismatch"));
      return;
    }
    this.plugin.beginLogin();
    try {
      const state = randomSecret();
      this.plugin.armLogin(BUSINESS_SERVER_HOST, state);
      openExternal(businessLoginUrl(state, this.app.vault.getName()));
      new Notice(t("loginBrowser"));
    } catch (error) {
      new Notice(error instanceof Error ? error.message : t("cannotOpen"));
    }
  }

  private clearLoginForHostChange(): void {
    this.plugin.beginLogin();
    if (!this.plugin.settings.apiToken.trim()) return;
    this.plugin.rememberBinding();
    this.plugin.clearFileIndex();
    this.plugin.settings.apiToken = "";
    this.plugin.settings.accountId = "";
    this.plugin.settings.loginCode = "";
    this.plugin.settings.displayName = "";
    this.plugin.settings.boundAccountId = "";
    this.plugin.settings.encryptNotes = false;
    this.plugin.settings.skipSharedLogin = true;
    this.plugin.publishDeviceLogin();
    this.plugin.refreshRibbon();
    new Notice(t("serverChanged"));
  }

  private async checkServer(): Promise<void> {
    if (!this.plugin.settings.host.trim()) {
      new Notice(t("hostRequired"));
      return;
    }
    const pending = new Notice(t("checkingServer"), 0);
    try {
      const health = await fetchHealth(resolveSyncHost(this.plugin.settings.host));
      pending.hide();
      const mode = health.oidc ? t("modeSso") : health.devLogin ? t("modeDev") : t("modeOk");
      new Notice(t("serverReachable", { mode }));
    } catch (error) {
      pending.hide();
      new Notice(error instanceof Error ? error.message : t("connectionFailed"));
    }
  }

  private openServerInBrowser(): void {
    try {
      openExternal(resolveSyncHost(this.plugin.settings.host));
    } catch (error) {
      new Notice(error instanceof Error ? error.message : t("cannotOpen"));
    }
  }

}

function autoSyncText(plugin: InkwellPlugin): string {
  const at = plugin.settings.lastSyncAt;
  const time = at ? formatSyncTime(at) : t("notSynced");
  const desc = plugin.settings.syncMode === "push_only" ? t("autoSyncPushDesc") : t("autoSyncDesc");
  return `${desc}\n${t("lastSyncLine", { time })}`;
}

function formatSyncTime(ms: number): string {
  const date = new Date(ms);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function confirmEncrypt(app: App): Promise<boolean> {
  return new Promise((resolve) => {
    const modal = new EncryptWarning(app, resolve);
    modal.open();
  });
}

function numberSetting(
  containerEl: HTMLElement,
  name: string,
  desc: string,
  value: number,
  save: (value: number) => Promise<void>,
): void {
  new Setting(containerEl).setName(name).setDesc(desc).addText((text) => {
    text.setValue(String(value));
    text.inputEl.addEventListener("change", () => {
      const parsed = Number(text.getValue());
      void save(Number.isFinite(parsed) ? parsed : value).then(() => {
        text.setValue(text.getValue());
      });
    });
  });
}

class SyncLogModal extends Modal {
  constructor(app: App, private readonly plugin: InkwellPlugin) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("syncLog"));
    const entries = this.plugin.settings.syncLog;
    this.contentEl.createDiv({ cls: "inkwell-status-line", text: entries.length ? t("syncLogDesc") : t("syncLogEmpty") });
    for (const entry of entries) {
      const row = this.contentEl.createDiv({ cls: "inkwell-log-row" });
      const header = row.createDiv({ cls: "inkwell-log-header" });
      const result = entry.result === "success" ? t("logSuccess") : entry.result === "failed" ? t("logFailed") : t("logCancelled");
      header.createEl("strong", { text: result, cls: "inkwell-log-" + entry.result });
      const mode = entry.pass === "pull" ? t("pullRemote") : entry.pass === "push" ? t("syncModePush") : t("syncModeBoth");
      const seconds = String(new Date(entry.startedAt).getSeconds()).padStart(2, "0");
      header.createSpan({ text: [
        formatStamp(entry.startedAt) + ":" + seconds,
        entry.manual ? t("logManual") : t("logAuto"), mode, formatDuration(entry.durationMs),
      ].join(" · ") });
      row.createDiv({ text: entry.summary || entry.vault });
      if (entry.files?.length) {
        const details = row.createEl("details");
        details.createEl("summary", { text: t("fileChanges") + " · " + entry.files.length });
        const actions = ["upload","download","delete-local","delete-remote","merge","conflict","failed","skip"];
        const names = t("logActions").split(",");
        details.ontoggle = () => {
          if (!details.open || details.childElementCount > 1) return;
          for (const file of entry.files ?? []) {
            details.createDiv({ cls:"inkwell-status-line", text:
              [names[actions.indexOf(file.action)] ?? file.action, file.path, formatBytes(file.bytes)].join(" · ") });
          }
        };
      }
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class LoginModal extends Modal {
  private code = "";
  private key = "";

  constructor(app: App, private readonly plugin: InkwellPlugin, private readonly done: () => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("login"));
    this.contentEl.createEl("p", { text: t("pairingContactAdmin"), cls: "inkwell-status-line" });
    new Setting(this.contentEl)
      .setName(t("pairingCode"))
      .addText((text) => {
        text.setPlaceholder("HOME-7K2Q");
        text.inputEl.maxLength = 40;
        text.inputEl.style.textTransform = "uppercase";
        text.inputEl.addEventListener("input", () => {
          const cleaned = text.inputEl.value.toUpperCase().replace(/[^A-Z0-9\u4e00-\u9fff-]/g, "");
          if (text.inputEl.value !== cleaned) text.inputEl.value = cleaned;
          this.code = cleaned.trim();
        });
        text.onChange((value) => { this.code = value.trim().toUpperCase(); });
      });
    new Setting(this.contentEl)
      .setName(t("syncKey"))
      .setDesc(t("syncKeyDesc"))
      .addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder(t("syncKey"));
        text.onChange((value) => { this.key = value.trim(); });
      });
    const actions = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const submit = actions.createEl("button", { text: t("pairingLogin"), cls: "mod-cta" });
    submit.onclick = () => { void this.login(); };
    const cancel = actions.createEl("button", { text: t("cancel") });
    cancel.onclick = () => this.close();
  }

  private async login(): Promise<void> {
    if (!this.plugin.settings.host.trim()) {
      new Notice(t("hostRequired"));
      return;
    }
    if (!this.code) {
      new Notice(t("pairingNeedCode"));
      return;
    }
    if (!this.key) {
      new Notice(t("loginKeyRequired"));
      return;
    }
    try {
      const host = resolveSyncHost(this.plugin.settings.host);
      const session = await new SyncClient(host, "").redeemPairing(this.code, this.key);
      this.plugin.setLogin(session.accountId, session.apiToken, session.displayName ?? "", session.loginCode ?? this.code);
      await this.plugin.saveSettings();
      await this.plugin.refreshBoundIdentity();
      await this.plugin.alignEncryptionWithRemote();
      new Notice(t("loggedIn"));
      this.close();
      this.done();
      if (!hasActiveBinding(this.plugin.settings)) promptBind(this.plugin);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/pairing code or key is incorrect/i.test(message)) new Notice(t("pairingInvalid"));
      else if (/too many/i.test(message)) new Notice(t("pairingTooMany"));
      else if (/login key must be at least/i.test(message)) new Notice(t("loginKeyTooShort"));
      else new Notice(message || t("pairingFailed"));
    }
  }
}

class AdvancedSettingsModal extends Modal {
  private draft: {
    maxFileMb: number;
    vaultMaxFiles: number;
    vaultMaxBytesMb: number;
    trashDays: number;
    trashMaxFiles: number;
    autoSync: boolean;
    autoSyncSeconds: number;
    transferParallel: number;
    autoVersionLimit: number;
  };

  constructor(app: App, private readonly plugin: InkwellPlugin, private readonly done: () => void) {
    super(app);
    const settings = plugin.settings;
    this.draft = {
      maxFileMb: Math.round(settings.maxFileBytes / (1024 * 1024)),
      vaultMaxFiles: settings.vaultMaxFiles,
      vaultMaxBytesMb: Math.round(settings.vaultMaxBytes / (1024 * 1024)),
      trashDays: settings.trashDays,
      trashMaxFiles: settings.trashMaxFiles,
      autoSync: settings.autoSync,
      autoSyncSeconds: settings.autoSyncSeconds,
      transferParallel: settings.transferParallel,
      autoVersionLimit: settings.autoVersionLimit,
    };
  }

  onOpen(): void {
    this.titleEl.setText(t("advancedTitle"));
    this.contentEl.createEl("p", { text: t("advancedSettingsDesc"), cls: "inkwell-status-line" });

    numberSetting(this.contentEl, t("maxFile"), t("maxFileDesc"), this.draft.maxFileMb, async (value) => {
      this.draft.maxFileMb = value;
    });
    numberSetting(this.contentEl, t("vaultMaxFiles"), t("vaultMaxFilesDesc"), this.draft.vaultMaxFiles, async (value) => {
      this.draft.vaultMaxFiles = value;
    });
    numberSetting(this.contentEl, t("vaultMaxBytes"), t("vaultMaxBytesDesc"), this.draft.vaultMaxBytesMb, async (value) => {
      this.draft.vaultMaxBytesMb = value;
    });
    numberSetting(this.contentEl, t("trashDays"), t("trashDaysDesc"), this.draft.trashDays, async (value) => {
      this.draft.trashDays = value;
    });
    numberSetting(this.contentEl, t("trashFiles"), "", this.draft.trashMaxFiles, async (value) => {
      this.draft.trashMaxFiles = value;
    });
    new Setting(this.contentEl).setName(t("trashTitle")).addButton((button) => {
      button.setButtonText(t("trashOpen")).onClick(() => { new TrashModal(this.app, this.plugin).open(); });
    });

    new Setting(this.contentEl)
      .setName(t("autoSync"))
      .setDesc(t("autoSyncDesc"))
      .addToggle((toggle) => {
        toggle.setValue(this.draft.autoSync).onChange((value) => { this.draft.autoSync = value; });
      })
      .addText((text) => {
        text.setPlaceholder("30")
          .setValue(String(this.draft.autoSyncSeconds));
        text.onChange((value) => {
          const seconds = Number(value.trim());
          if (Number.isFinite(seconds) && Number.isInteger(seconds)) this.draft.autoSyncSeconds = seconds;
        });
      });

    numberSetting(this.contentEl, t("transferParallel"), t("transferParallelDesc"), this.draft.transferParallel, async (value) => {
      this.draft.transferParallel = value;
    });
    numberSetting(this.contentEl, t("autoVersionLimit"), t("autoVersionLimitDesc"), this.draft.autoVersionLimit, async (value) => {
      this.draft.autoVersionLimit = value;
    });

    new Setting(this.contentEl)
      .setName(t("openHistory"))
      .setDesc(t("openHistoryDesc"))
      .addButton((button) => {
        button.setButtonText(t("openHistory")).onClick(() => { this.plugin.openFileHistory(); });
      });

    if (this.plugin.settings.encryptNotes && this.plugin.settings.boundVaultId) {
      new Setting(this.contentEl)
        .setName(t("wipePlainHistory"))
        .setDesc(t("wipePlainHistoryDesc"))
        .addButton((button) => {
          button.setButtonText(t("wipePlainHistory")).setWarning().onClick(() => {
            wipePlaintextHistory(this.plugin);
          });
        });
    }

    const actions = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const save = actions.createEl("button", { text: t("save"), cls: "mod-cta" });
    save.onclick = () => { void this.save(); };
    const cancel = actions.createEl("button", { text: t("cancel") });
    cancel.onclick = () => this.close();
  }

  private async save(): Promise<void> {
    const settings = this.plugin.settings;
    settings.maxFileBytes = clampMaxFileBytes(this.draft.maxFileMb * 1024 * 1024);
    settings.vaultMaxFiles = clampNonNegative(this.draft.vaultMaxFiles, 0, 1_000_000);
    settings.vaultMaxBytes = clampNonNegative(this.draft.vaultMaxBytesMb * 1024 * 1024, 0, 1024 * 1024 * 1024 * 1024);
    settings.trashDays = clampTrashDays(this.draft.trashDays);
    settings.trashMaxFiles = clampNonNegative(this.draft.trashMaxFiles, 200, 100_000);
    settings.autoSync = this.draft.autoSync;
    settings.autoSyncSeconds = Math.min(86400, Math.max(30, Math.floor(this.draft.autoSyncSeconds || 30)));
    settings.transferParallel = clampTransferParallel(this.draft.transferParallel);
    settings.autoVersionLimit = clampAutoVersionLimit(this.draft.autoVersionLimit);
    await this.plugin.saveSettings();
    this.plugin.reschedule();
    new Notice(t("advancedSaved"));
    this.close();
  }

  onClose(): void {
    this.done();
  }
}

export class SyncSettingsModal extends Modal {
  private selected = new Set<string>();
  private includeOther = true;
  private custom: string[] = [];
  private customBox: HTMLElement | null = null;
  private excludePatterns: string[] = [];
  private excludeBox: HTMLElement | null = null;
  private obsidianConfig: ObsidianConfigSettings = { ...DEFAULT_OBSIDIAN_CONFIG };
  private groupButtons: Array<{ button: HTMLButtonElement; suffixes: string[] }> = [];
  private dirty = false;
  private saveTimer: number | null = null;

  constructor(app: App, private readonly plugin: InkwellPlugin, private readonly done: () => void) {
    super(app);
    this.selected = new Set(plugin.settings.syncSuffixes);
    this.includeOther = plugin.settings.syncOther;
    this.custom = [...plugin.settings.customSuffixes];
    this.excludePatterns = [...(plugin.settings.excludePatterns ?? [])];
    this.obsidianConfig = { ...DEFAULT_OBSIDIAN_CONFIG, ...plugin.settings.obsidianConfig };
  }

  onOpen(): void {
    this.groupButtons = [];
    this.modalEl.addClass("inkwell-live-modal");
    this.containerEl.addClass("inkwell-live-modal-container");
    const removeNativeClose = () => {
      this.containerEl.querySelectorAll(".modal-header-button, .modal-close-button").forEach((button) => button.remove());
    };
    removeNativeClose();
    // Obsidian may add its close button after onOpen; remove it once more on
    // the next tick so only our single custom icon remains.
    window.setTimeout(removeNativeClose, 0);
    const close = this.modalEl.createEl("button", {
      cls: "inkwell-modal-close",
      attr: { "aria-label": t("close") },
    });
    setIcon(close, "x");
    close.onclick = () => this.close();
    this.containerEl.querySelector<HTMLElement>(".modal-bg")?.addEventListener("click", () => this.close());
    this.titleEl.setText(t("syncSettings"));
    this.titleEl.addClass("inkwell-sync-title");
    this.contentEl.addClass("inkwell-sync-modal");
    this.contentEl.createEl("p", { text: t("syncSettingsDesc") });
    this.contentEl.createEl("p", { text: t("syncTypesDesc"), cls: "inkwell-status-line" });
    const names = {
      image: t("groupImage"),
      video: t("groupVideo"),
      audio: t("groupAudio"),
      document: t("groupDocument"),
      obsidian: t("groupObsidian"),
    } as const;
    for (const group of FILE_GROUPS) {
      const head = this.contentEl.createDiv({ cls: "inkwell-group-head" });
      head.createEl("h3", { text: names[group.id] });
      const selectAll = head.createEl("button", {
        text: t("selectAll"),
        cls: "inkwell-select-all",
      });
      const grid = this.contentEl.createDiv({ cls: "inkwell-suffixes" });
      for (const suffix of group.suffixes) {
        this.suffixCheck(grid, suffix);
      }
      this.groupButtons.push({ button: selectAll, suffixes: group.suffixes });
      selectAll.onclick = () => {
        const all = group.suffixes.every((suffix) => this.selected.has(suffix));
        for (const suffix of group.suffixes) {
          if (all) this.selected.delete(suffix);
          else this.selected.add(suffix);
        }
        const inputs = grid.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
        inputs.forEach((input, index) => {
          input.checked = this.selected.has(group.suffixes[index] ?? "");
        });
        this.refreshGroupButtons();
        this.scheduleSave();
      };
    }
    this.refreshGroupButtons();
    this.contentEl.createEl("h3", { text: t("groupOther") });
    const other = this.contentEl.createEl("label", { cls: "inkwell-check" });
    const otherInput = other.createEl("input", { type: "checkbox" });
    otherInput.checked = this.includeOther;
    otherInput.onchange = () => {
      this.includeOther = otherInput.checked;
      this.scheduleSave();
    };
    other.createSpan({ text: t("groupOtherDesc") });
    this.contentEl.createEl("h3", { text: t("customSuffixes") });
    this.contentEl.createEl("p", { text: t("customSuffixDesc"), cls: "inkwell-status-line" });
    this.customBox = this.contentEl.createDiv({ cls: "inkwell-suffixes inkwell-custom-suffixes" });
    this.renderCustom();
    const addRow = this.contentEl.createDiv({ cls: "inkwell-name" });
    const input = addRow.createEl("input", { type: "text" });
    input.placeholder = "mdx";
    const add = addRow.createEl("button", { text: t("addSuffix") });
    add.onclick = () => {
      const suffix = normalizeSuffix(input.value);
      if (!suffix) {
        new Notice(t("badSuffix"));
        return;
      }
      if (isKnownSuffix(suffix)) {
        new Notice(t("suffixKnown"));
        return;
      }
      if (!this.custom.includes(suffix)) this.custom.push(suffix);
      this.selected.add(suffix);
      input.value = "";
      this.renderCustom();
      this.scheduleSave();
    };
    this.contentEl.createEl("h3", { text: t("obsidianConfigTitle") });
    this.contentEl.createEl("p", { text: t("obsidianConfigDesc"), cls: "inkwell-status-line" });
    const configRows = [
      ["app", "configApp", "configAppDesc"],
      ["pluginSwitches", "configPluginSwitches", "configPluginSwitchesDesc"],
      ["themes", "configThemes", "configThemesDesc"],
      ["other", "configOther", "configOtherDesc"],
      ["thirdPartyPlugins", "configThirdPartyPlugins", "configThirdPartyPluginsDesc"],
      ["hotkeys", "configHotkeys", "configHotkeysDesc"],
      ["workspace", "configWorkspace", "configWorkspaceDesc"],
    ] as const satisfies ReadonlyArray<readonly [ObsidianConfigCategory, Parameters<typeof t>[0], Parameters<typeof t>[0]]>;
    for (const [category, labelKey, descKey] of configRows) {
      const row = this.contentEl.createEl("label", { cls: "inkwell-check inkwell-config-row" });
      const toggle = row.createEl("input", { type: "checkbox" });
      toggle.checked = this.obsidianConfig[category];
      toggle.onchange = () => {
        this.obsidianConfig[category] = toggle.checked;
        this.scheduleSave();
      };
      row.createSpan({ text: t(labelKey), cls: "inkwell-config-name" });
      row.createEl("div", { text: t(descKey), cls: "inkwell-status-line" });
    }
    this.contentEl.createEl("h3", { text: t("excludePatterns") });
    this.contentEl.createEl("p", { text: t("excludePatternsDesc"), cls: "inkwell-status-line" });
    const excludeAdd = this.contentEl.createDiv({ cls: "inkwell-exclude-add" });
    const excludeInput = excludeAdd.createEl("input", {
      type: "text",
      cls: "inkwell-exclude-input",
      attr: {
        list: "inkwell-exclude-suggestions",
        "aria-label": t("excludeAddPlaceholder"),
      },
    });
    excludeInput.placeholder = t("excludeAddPlaceholder");
    const suggestions = this.contentEl.createEl("datalist", { attr: { id: "inkwell-exclude-suggestions" } });
    const folders = this.app.vault.getAllFolders(false)
      .map((folder) => `${folder.path}/`)
      .filter((path) => path && !path.split("/").some((part) => part.startsWith(".")))
      .sort((a, b) => a.localeCompare(b));
    const files = this.app.vault.getFiles()
      .map((file) => file.path)
      .filter((path) => path && !path.split("/").some((part) => part.startsWith(".")))
      .sort((a, b) => a.localeCompare(b));
    const renderSuggestions = (query: string) => {
      suggestions.empty();
      for (const value of folders) suggestions.createEl("option", { value });
      const needle = query.trim().toLowerCase();
      if (!needle) return;
      let shown = 0;
      for (const value of files) {
        if (!value.toLowerCase().includes(needle)) continue;
        suggestions.createEl("option", { value });
        shown += 1;
        if (shown >= 500) break;
      }
    };
    renderSuggestions("");
    excludeInput.addEventListener("input", () => renderSuggestions(excludeInput.value));
    const addPattern = () => {
      const pattern = excludeInput.value.trim();
      if (!pattern) return;
      if (!this.excludePatterns.includes(pattern)) this.excludePatterns.push(pattern);
      excludeInput.value = "";
      this.renderExcludePatterns();
      this.scheduleSave();
    };
    const addButton = excludeAdd.createEl("button", { text: t("excludeAdd") });
    addButton.onclick = addPattern;
    excludeInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      addPattern();
    });
    this.excludeBox = this.contentEl.createDiv({ cls: "inkwell-exclude-list" });
    this.renderExcludePatterns();
  }

  private refreshGroupButtons(): void {
    for (const { button, suffixes } of this.groupButtons) {
      const all = suffixes.every((suffix) => this.selected.has(suffix));
      button.setText(all ? t("deselectAll") : t("selectAll"));
    }
  }

  private suffixCheck(grid: HTMLElement, suffix: string, removable = false): void {
    const row = grid.createDiv({ cls: removable ? "inkwell-suffix-item" : "inkwell-check" });
    const label = row.createEl("label", { cls: "inkwell-check" });
    const input = label.createEl("input", { type: "checkbox" });
    input.checked = this.selected.has(suffix);
    input.onchange = () => {
      if (input.checked) this.selected.add(suffix);
      else this.selected.delete(suffix);
      this.refreshGroupButtons();
      this.scheduleSave();
    };
    label.createSpan({ text: `.${suffix}` });
    if (!removable) return;
    const remove = row.createEl("button", { text: t("removeSuffix") });
    remove.onclick = () => {
      this.custom = this.custom.filter((item) => item !== suffix);
      this.selected.delete(suffix);
      this.renderCustom();
      this.scheduleSave();
    };
  }

  private renderCustom(): void {
    if (!this.customBox) return;
    this.customBox.empty();
    for (const suffix of this.custom) this.suffixCheck(this.customBox, suffix, true);
  }

  private renderExcludePatterns(): void {
    if (!this.excludeBox) return;
    this.excludeBox.empty();
    this.excludePatterns.forEach((pattern, index) => {
      const row = this.excludeBox!.createDiv({ cls: "inkwell-exclude-item" });
      row.createSpan({
        text: pattern.replace(/^\/+|\/+$/g, ""),
        cls: "inkwell-exclude-item-name",
      });
      const remove = row.createEl("button", { text: t("removeSuffix"), cls: "inkwell-exclude-remove" });
      remove.onclick = () => {
        this.excludePatterns.splice(index, 1);
        this.renderExcludePatterns();
        this.scheduleSave();
      };
    });
    if (this.excludePatterns.length === 0) {
      this.excludeBox.createEl("p", { text: t("excludeEmpty"), cls: "inkwell-status-line" });
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.persist();
    }, 150);
  }

  private async persist(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    this.plugin.settings.customSuffixes = [...this.custom];
    this.plugin.settings.syncSuffixes = [...this.selected];
    this.plugin.settings.syncOther = this.includeOther;
    this.plugin.settings.obsidianConfig = { ...this.obsidianConfig };
    this.plugin.settings.excludePatterns = this.excludePatterns
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 200);
    this.plugin.settings.changeCursor = null;
    this.plugin.settings.pendingPullCount = 0;
    await this.plugin.saveSettings();
  }

  onClose(): void {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    void this.persist()
      .catch((error) => console.warn("Could not save sync settings", error))
      .finally(() => this.done());
  }

}

class VaultManageModal extends Modal {
  private vaults: VaultStat[] = [];
  private deleting = new Set<string>();

  constructor(app: App, private readonly plugin: InkwellPlugin, private readonly done: () => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("manageVaultsTitle"));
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
    this.vaults = vaults;
    this.contentEl.empty();
    const toolbar = this.contentEl.createDiv({ cls: "inkwell-actions inkwell-vault-toolbar" });
    const newVault = toolbar.createEl("button", { text: t("newVaultAndBind"), cls: "mod-cta" });
    newVault.onclick = () => {
      this.close();
      new NewVaultModal(this.app, this.plugin, this.done, () => {
        new VaultManageModal(this.app, this.plugin, this.done).open();
      }).open();
    };
    const bound = hasActiveBinding(this.plugin.settings);
    const unbind = toolbar.createEl("button", { text: t("unbind") });
    unbind.disabled = !bound;
    unbind.onclick = () => {
      if (!hasActiveBinding(this.plugin.settings)) return;
      const name = this.plugin.settings.boundVault;
      new UnbindConfirm(this.app, name, (ok) => {
        if (ok) void this.unbind();
      }).open();
    };
    this.contentEl.createEl("h3", { text: t("vaultListTitle"), cls: "inkwell-vault-list-title" });
    if (vaults.length === 0) {
      this.contentEl.createEl("p", { text: t("manageVaultsEmpty") });
    } else {
      const list = this.contentEl.createDiv({ cls: "inkwell-vaults" });
      for (const vault of vaults) {
        const current = hasActiveBinding(this.plugin.settings) && vault.id === this.plugin.settings.boundVaultId;
        const row = list.createDiv({ cls: "inkwell-vault" });
        row.createEl("div", { text: current ? `${vault.name} · ${t("currentRemote")}` : vault.name });
        row.createEl("div", {
          text: formatVaultMeta(vault, formatBytes(vault.bytes), formatStamp(vault.lastSyncAt)),
          cls: "inkwell-status-line",
        });
        const actions = row.createDiv({ cls: "inkwell-actions" });
        if (current) {
          const rebind = actions.createEl("button", { text: t("switchVaultCurrent") });
          rebind.onclick = () => {
            this.close();
            this.done();
            promptBind(this.plugin);
          };
        } else {
          const rebind = actions.createEl("button", { text: t("rebind") });
          rebind.onclick = () => {
            new RebindConfirm(this.app, vault.name, (ok) => {
              if (ok) void this.rebind(vault);
            }).open();
          };
        }
        const busy = this.deleting.has(vault.id);
        const remove = actions.createEl("button", { text: busy ? t("deletingVault") : t("deleteVault"), cls: "mod-warning" });
        remove.disabled = busy;
        remove.onclick = () => {
          if (this.deleting.has(vault.id)) return;
          new DeleteVaultConfirm(this.app, vault.name, (ok) => {
            if (ok) void this.remove(vault);
          }).open();
        };
      }
    }
  }

  private async rebind(vault: VaultStat): Promise<void> {
    await this.plugin.bindVault(vault.name, vault.encrypted, vault.id);
    new Notice(t("rebindDone", { name: vault.name }));
    void this.plugin.previewSync();
    this.close();
    this.done();
  }

  private async unbind(): Promise<void> {
    this.plugin.cancelSync();
    const accountId = this.plugin.settings.accountId;
    if (accountId) delete this.plugin.settings.vaultBindings[accountId];
    this.plugin.clearBinding();
    this.plugin.clearFileIndex();
    await this.plugin.saveSettings();
    this.plugin.refreshRibbon();
    this.done();
    new Notice(t("unbindDone"));
    await this.load();
  }

  private async remove(vault: VaultStat): Promise<void> {
    if (this.deleting.has(vault.id)) return;
    const wasCurrent = this.plugin.settings.boundVaultId === vault.id;
    if (wasCurrent) this.plugin.cancelSync();
    this.deleting.add(vault.id);
    this.render(this.vaults);
    try {
      const token = this.plugin.settings.apiToken.trim();
      if (!token) throw new Error(t("needLogin"));
      await new SyncClient(resolveSyncHost(this.plugin.settings.host), token).deleteVault(vault.id);
      if (wasCurrent) {
        const accountId = this.plugin.settings.accountId;
        if (accountId) delete this.plugin.settings.vaultBindings[accountId];
        this.plugin.clearBinding();
        this.plugin.clearFileIndex();
        await this.plugin.saveSettings();
        this.plugin.refreshRibbon();
      }
      new Notice(t("deleteVaultDone", { name: vault.name }));
      this.done();
      if (wasCurrent) {
        this.close();
        promptBind(this.plugin);
      } else {
        await this.load();
      }
    } catch (error) {
      new Notice(error instanceof Error ? error.message : t("syncFailed"));
    } finally {
      this.deleting.delete(vault.id);
      if (!wasCurrent && this.contentEl.isShown()) this.render(this.vaults);
    }
  }
}

class NewVaultModal extends Modal {
  private busy = false;
  private settled = false;
  private nameInput: HTMLInputElement | null = null;

  constructor(
    app: App,
    private readonly plugin: InkwellPlugin,
    private readonly done: () => void,
    private readonly onBack: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("newVaultTitle"));
    this.contentEl.createEl("p", { text: t("newVaultDesc"), cls: "inkwell-status-line" });
    this.nameInput = this.contentEl.createEl("input", { type: "text" });
    this.nameInput.value = this.plugin.app.vault.getName();
    this.nameInput.placeholder = t("newVaultPlaceholder");
    this.nameInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void this.create();
      }
    });
    const actions = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const create = actions.createEl("button", { text: t("newVaultCreate"), cls: "mod-cta" });
    create.onclick = () => { void this.create(); };
    const back = actions.createEl("button", { text: t("back") });
    back.onclick = () => this.close();
  }

  onClose(): void {
    if (!this.settled) window.setTimeout(() => this.onBack(), 0);
  }

  private async create(): Promise<void> {
    if (this.busy) return;
    const name = (this.nameInput?.value ?? "").trim();
    if (!name || /[\u0000-\u001f\u007f\\/]/.test(name) || name.length > 120) {
      new Notice(t("badVaultName"));
      return;
    }
    this.busy = true;
    try {
      const token = this.plugin.settings.apiToken.trim();
      if (!token) throw new Error(t("needLogin"));
      const remote = await new SyncClient(resolveSyncHost(this.plugin.settings.host), token).ensureVault(name, false, true);
      if (!remote.id) throw new Error(t("needBind"));
      await this.plugin.bindVault(remote.name, remote.encrypted, remote.id);
      new Notice(t("rebindDone", { name: remote.name }));
      this.plugin.refreshRibbon();
      this.plugin.onAccountFilled?.(this.plugin.settings.accountId);
      this.settled = true;
      this.close();
      this.done();
      void this.plugin.syncNow(true);
    } catch (error) {
      this.busy = false;
      new Notice(error instanceof DuplicateVaultError ? t("duplicateVault") : error instanceof Error ? error.message : t("needBind"));
    }
  }
}

class UnbindConfirm extends Modal {
  private settled = false;

  constructor(app: App, private readonly vaultName: string, private readonly choose: (ok: boolean) => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("unbindTitle"));
    this.contentEl.createEl("p", { text: t("unbindBody", { name: this.vaultName }) });
    const row = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const ok = row.createEl("button", { text: t("unbind"), cls: "mod-warning" });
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

class DeleteVaultConfirm extends Modal {
  private settled = false;

  constructor(app: App, private readonly vaultName: string, private readonly choose: (ok: boolean) => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("deleteVaultTitle"));
    this.contentEl.createEl("p", { text: t("deleteVaultBody", { name: this.vaultName }) });
    const row = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const ok = row.createEl("button", { text: t("deleteVault"), cls: "mod-warning" });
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

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 1024) return `${Math.max(0, Math.round(value))} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function formatStamp(ms: number): string {
  if (!ms) return t("notSynced");
  const date = new Date(ms);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function bindingText(plugin: InkwellPlugin): string {
  if (!plugin.settings.apiToken.trim()) return t("notLoggedIn");
  if (!hasActiveBinding(plugin.settings)) return t("remoteUnbound");
  return t("remoteBound", { name: plugin.settings.boundVault });
}

class RebindConfirm extends Modal {
  private settled = false;

  constructor(app: App, private readonly vaultName: string, private readonly choose: (ok: boolean) => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("rebindTitle"));
    this.contentEl.createEl("p", { text: t("rebindBody", { name: this.vaultName }) });
    const row = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const ok = row.createEl("button", { text: t("rebind"), cls: "mod-warning" });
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

class LogoutConfirm extends Modal {
  private settled = false;

  constructor(app: App, private readonly choose: (ok: boolean) => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("logoutTitle"));
    this.contentEl.createEl("p", { text: t("logoutBody") });
    const row = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const ok = row.createEl("button", { text: t("logout"), cls: "mod-warning" });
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

class EncryptWarning extends Modal {
  private settled = false;

  constructor(app: App, private readonly choose: (ok: boolean) => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t("encryptTitle"));
    this.contentEl.createEl("p", { text: t("encryptWarn") });
    const list = this.contentEl.createEl("ol");
    list.createEl("li", { text: t("losePreview") });
    list.createEl("li", { text: t("loseShare") });
    const row = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const ok = row.createEl("button", { text: t("encryptContinue"), cls: "mod-warning" });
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
