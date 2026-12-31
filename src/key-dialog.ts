import { Modal, Notice, type App } from "obsidian";
import { t } from "./i18n";
import { generatePassword, passwordProblem } from "./keybox";

export type PasswordPurpose = "encrypt" | "decrypt" | "unlock" | "resume-encrypt" | "reencrypt" | "cancel-pending";

// No references to settings, credentials, networking or sync. Closing the
// modal, including Escape, discards both fields without publishing a draft.
export function requestVaultPassword(app:App, vault:string, purpose:PasswordPurpose, count=0) {
  return new Promise<string | null>(resolve => new KeyDialog(app,vault,purpose,count,resolve).open());
}

class KeyDialog extends Modal {
  private result: string | null = null;
  constructor(app:App, private vault:string, private purpose:PasswordPurpose, private count:number,
    private done:(password:string|null)=>void) { super(app); }

  onOpen() {
    const fresh = this.purpose === "encrypt";
    const cancelPending = this.purpose === "cancel-pending";
    const unlock = this.purpose === "unlock";
    const decrypt = this.purpose === "decrypt";
    const encrypt = !unlock && !decrypt && !cancelPending;
    const title = t(unlock ? "unlockKey" : cancelPending ? "cancelPending" : decrypt ? "decryptVault" :
      this.purpose === "resume-encrypt" ? "resumeEncrypt" : "encryptTitle");
    this.titleEl.setText(title + " · " + this.vault);
    const root = this.contentEl;
    root.addClass("inkwell-password");
    if (!unlock) {
      const risk = root.createDiv({cls:"inkwell-key-risk"});
      risk.setAttribute("role","alert");
      risk.createEl("strong",{text:t(encrypt ? "encryptWarn" : cancelPending ? "cancelPendingWarn" : "decryptWarn")});
      if (!cancelPending) risk.createEl("div",{text:t(encrypt ? "encryptScope" : "decryptScope",{n:this.count})});
    }
    if (this.purpose === "reencrypt") root.createEl("p",{text:t("reusePassword")});
    if (unlock) root.createEl("p",{text:t("unlockScope")});
    const input = (label:string, newKey:boolean) => {
      const row = root.createEl("label",{cls:"inkwell-password-field"});
      row.createSpan({text:label});
      const field = row.createEl("input",{type:"password"});
      field.autocomplete = newKey ? "new-password" : "current-password";
      field.spellcheck = false;
      field.autocapitalize = "off";
      return field;
    };
    const first = cancelPending ? null : input(t(fresh ? "passwordNew" : "passwordCurrent"),fresh);
    if (fresh) root.createEl("div",{text:t("passwordRule"),cls:"inkwell-status-line"});
    const tools = root.createDiv({cls:"inkwell-actions"});
    const repeat = encrypt ? input(t("passwordRepeat"),true) : null;
    let ack:HTMLInputElement | undefined;
    if (!unlock) {
      const label = root.createEl("label",{cls:"inkwell-key-ack"});
      ack = label.createEl("input",{type:"checkbox"});
      label.createSpan({text:t(encrypt ? "encryptAck" : cancelPending ? "cancelPendingAck" : "decryptAck")});
    }
    const issue = root.createDiv({cls:"inkwell-password-error"});
    issue.setAttribute("aria-live","polite");
    const actions = root.createDiv({cls:"inkwell-actions"});
    actions.createEl("button",{text:t("cancel")}).onclick = () => this.close();
    const submit = actions.createEl("button",{text:unlock ? title : t("keyConfirm",{action:title}),cls:unlock?"mod-cta":"mod-warning"});
    const validate = () => {
      const problem = fresh && first?.value ? passwordProblem(first.value) : null;
      const mismatch = repeat && repeat.value && first?.value !== repeat.value;
      issue.setText(problem ? t(problem) : mismatch ? t("passwordMismatch") : "");
      submit.disabled = !!problem || !!(first && !first.value) || !!(repeat && first?.value !== repeat.value) ||
        !!(ack && !ack.checked);
    };
    if (first) {
      first.oninput = () => { if (ack) ack.checked=false; validate(); };
      if (repeat) repeat.oninput = first.oninput;
      if (fresh && repeat) {
        tools.createEl("button",{text:t("generate")}).onclick = () => {
          first.value = generatePassword();
          repeat.value = "";
          if (ack) ack.checked=false;
          validate();
          repeat.focus();
        };
        tools.createEl("button",{text:t("copyPassword")}).onclick = async () => {
          if (!first.value) return;
          try { await navigator.clipboard.writeText(first.value); new Notice(t("passwordCopied")); }
          catch { new Notice(t("copyFailed")); }
        };
      }
      const show = tools.createEl("button",{text:t("show")});
      show.onclick = () => {
        first.type = first.type === "password" ? "text" : "password";
        show.setText(t(first.type === "password" ? "show" : "hide"));
      };
      first.focus();
    }
    if (ack) ack.onchange = validate;
    submit.onclick = () => {
      validate();
      if (submit.disabled) return;
      this.result = first?.value ?? "";
      this.close();
    };
    validate();
  }
  onClose() {
    this.contentEl.querySelectorAll("input").forEach(el=>{ el.value = ""; });
    this.contentEl.empty();
    this.done(this.result);
    this.result = null;
  }
}
