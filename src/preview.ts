import { Modal, type App } from "obsidian";
import { t } from "./i18n";
import { SyncCancelledError } from "./cancel";

function actionLabels() {
  return {
    upload: t("planUpload"),
    download: t("planDownload"),
    deleteLocal: t("planDeleteLocal"),
    deleteRemote: t("planDeleteRemote"),
    conflict: t("planConflict"),
    skip: t("planSkip"),
    pending: t("planPending"),
  };
}
export interface PreviewRow {
  action: keyof ReturnType<typeof actionLabels>;
  path: string;
  size: number;
  count?: number;
}
type Decision = "apply" | "restore" | "cancel";

export async function confirmPlan(
  app: App,
  vault: string,
  rows: PreviewRow[],
  unchanged: number,
  reasons: string[],
  signal?: AbortSignal,
) {
  if (signal?.aborted) throw new SyncCancelledError();
  const decision = await new Promise<Decision>((resolve) => {
    const modal = new PlanModal(app, vault, rows, unchanged, reasons, resolve);
    signal?.addEventListener("abort", () => modal.close(), { once: true });
    modal.open();
  });
  if (decision === "cancel") throw new SyncCancelledError();
  return decision;
}

class PlanModal extends Modal {
  private choice: Decision = "cancel";
  constructor(
    app: App,
    private vault: string,
    private rows: PreviewRow[],
    private unchanged: number,
    private reasons: string[],
    private done: (choice: Decision) => void,
  ) {
    super(app);
  }
  onClose() {
    this.done(this.choice);
  }
  onOpen() {
    const labels = actionLabels();
    this.setTitle(t(this.reasons.length ? "planWarning" : "planTitle") + " · " + this.vault);
    for (const reason of this.reasons) this.contentEl.createEl("p", { text: reason, cls: "mod-warning" });
    const stats = Object.entries(labels).map(
      ([kind, name]) => name + " " + this.rows.reduce((n, r) => n + (r.action === kind ? (r.count ?? 1) : 0), 0),
    );
    const size = this.rows.reduce(
      (sum, row) => sum + (row.action === "upload" || row.action === "download" ? row.size : 0),
      0,
    );
    this.contentEl.createEl("p", { text: [...stats, t("planUnchanged") + " " + this.unchanged].join(" · ") });
    this.contentEl.createEl("p", {
      text: t("planSize", { size: (size / 1048576).toFixed(2) }),
      cls: "inkwell-status-line",
    });
    const search = this.contentEl.createEl("input", { type: "search", placeholder: t("planSearch") });
    const list = this.contentEl.createDiv();
    list.style.maxHeight = "35vh";
    list.style.overflowY = "auto";
    const render = () => {
      list.empty();
      const query = search.value.trim().toLowerCase();
      const matches = this.rows.filter((row) => (labels[row.action] + " " + row.path).toLowerCase().includes(query));
      let offset = 0;
      const more = () => {
        for (const row of matches.slice(offset, offset + 100)) {
          const line = list.createDiv({ text: labels[row.action] + " · " + row.path });
          line.style.overflowWrap = "anywhere";
        }
        offset += 100;
        if (offset < matches.length) {
          const next = list.createEl("button", { text: t("planMore") });
          next.onclick = () => {
            next.remove();
            more();
          };
        }
      };
      more();
    };
    render();
    search.oninput = render;
    const buttons = this.contentEl.createDiv({ cls: "inkwell-actions" });
    const choose = (label: string, value: Decision, cls = "") => {
      const button = buttons.createEl("button", { text: label, cls });
      button.onclick = () => {
        this.choice = value;
        this.close();
      };
    };
    choose(t("cancel"), "cancel");
    if (this.rows.some((row) => row.action === "deleteRemote")) choose(t("planRecover"), "restore");
    choose(
      this.reasons.length ? t("planApply") : t("planStart"),
      "apply",
      this.reasons.length ? "mod-warning" : "mod-cta",
    );
  }
}
