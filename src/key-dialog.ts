import { Modal, Notice, type App } from "obsidian";
import { t, type MessageKey } from "./i18n";
import { generatePassword, passwordProblem } from "./keybox";

export type PasswordPurpose = "encrypt" | "remove-encryption" | "resume-removal" | "unlock" | "unlock-history" |
  "resume-encrypt" | "reencrypt" | "cancel-pending";

const titles: Record<PasswordPurpose, MessageKey> = {
  encrypt: "encryptTitle",
  reencrypt: "encryptTitle",
  "resume-encrypt": "resumeEncrypt",
  "remove-encryption": "removeEncryption",
  "resume-removal": "resumeRemoval",
  "cancel-pending": "cancelPending",
  unlock: "unlockKey",
  "unlock-history": "keyHistory",
};

export function passwordDialogTitle(purpose: PasswordPurpose) {
  return t(titles[purpose]);
}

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
    const history = this.purpose === "unlock-history";
    const unlock = this.purpose === "unlock" || history;
    const resume = this.purpose === "resume-removal";
    const remove = this.purpose === "remove-encryption" || resume;
    const encrypt = !unlock && !remove && !cancelPending;
    const title = passwordDialogTitle(this.purpose);
    this.titleEl.setText(title + " · " + this.vault);
    const root = this.contentEl;
    root.addClass("inkwell-password");
    if (!unlock) {
      const risk = root.createDiv({cls:"inkwell-key-risk"});
      risk.setAttribute("role","alert");
      risk.createEl("strong",{text:t(encrypt ? "encryptWarn" : cancelPending ? "cancelPendingWarn" : "removeEncryptionWarn")});
      if (!cancelPending) risk.createDiv({text:t(encrypt ? "encryptScope" :
        resume ? "removeEncryptionResume" : "removeEncryptionScope",{n:this.count})});
      if (remove) root.createDiv({cls:"inkwell-key-history",text:t("removeEncryptionHistory")});
    }
    if (this.purpose === "reencrypt") root.createEl("p",{text:t("reusePassword")});
    if (unlock) root.createEl("p",{text:t(history ? "unlockHistoryScope" : "unlockScope")});
    const input = (label:string, newKey:boolean, reveal=false) => {
      const row = root.createDiv({cls:"inkwell-password-field"});
      const fieldLabel = row.createEl("label");
      fieldLabel.createSpan({text:label});
      const field = fieldLabel.createEl("input",{type:"password"});
      field.autocomplete = newKey ? "new-password" : "current-password";
      field.spellcheck = false;
      field.autocapitalize = "off";
      if (reveal) {
        const show = row.createEl("button",{text:t("show")});
        show.onclick = () => {
          field.type = field.type === "password" ? "text" : "password";
          show.setText(t(field.type === "password" ? "show" : "hide"));
          field.focus();
        };
      }
      return field;
    };
    const first = cancelPending ? null : input(t(fresh ? "passwordNew" : "passwordCurrent"),fresh,true);
    if (fresh) root.createEl("div",{text:t("passwordRule"),cls:"inkwell-status-line"});
    const tools = fresh ? root.createDiv({cls:"inkwell-actions"}) : null;
    const repeat = encrypt ? input(t("passwordRepeat"),true) : null;
    let ack:HTMLInputElement | undefined;
    if (!unlock) {
      const label = root.createEl("label",{cls:"inkwell-key-ack"});
      ack = label.createEl("input",{type:"checkbox"});
      label.createSpan({text:t(encrypt ? "encryptAck" : cancelPending ? "cancelPendingAck" : "removeEncryptionAck")});
    }
    const issue = root.createDiv({cls:"inkwell-password-error"});
    issue.setAttribute("aria-live","polite");
    const actions = root.createDiv({cls:"modal-button-container"});
    actions.createEl("button",{text:t("cancel")}).onclick = () => this.close();
    const submit = actions.createEl("button",{text:unlock || resume ? title : t("keyConfirm",{action:title}),cls:unlock?"mod-cta":"mod-warning"});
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
      if (tools && repeat) {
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
