import { requestVaultPassword } from "./key-dialog";
import { createKeyBox } from "./keybox";
import { deriveKeys } from "../shared/src/crypto";
import { getLanguage, Modal, Notice } from "obsidian";
import type InkwellPlugin from "./main";
import { openBoundClient } from "./sync";
import { SyncClient, resolveSyncHost } from "./client";
import { copyFile, duplicateGroups, planFile, type FilePlan, type Point, type Source, type Timeline } from "./timeline-files";

const tr = (zh: string, en: string) => getLanguage().startsWith("zh") ? zh : en;
const date = (t:number) => new Date(t).toLocaleString();
const size = (n:number) => n < 1024 ? n+" B" : n < 1048576 ? (n/1024).toFixed(1)+" KB" : (n/1048576).toFixed(1)+" MB";
type Bookmark = Point & { name: string };

function key(plugin: InkwellPlugin) {
  const {host,accountId,boundVaultId} = plugin.settings;
  return "inkwell.timeline." + JSON.stringify([host.trim(),accountId,boundVaultId]);
}
function readBookmarks(id:string): Bookmark[] {
  try {
    const items = JSON.parse(localStorage.getItem(id) ?? "[]");
    return items.filter((p:Bookmark)=>Number.isSafeInteger(p?.cursor) && Number.isSafeInteger(p.now) && typeof p.name==="string");
  } catch { return []; }
}

export async function saveRestorePoint(plugin:InkwellPlugin, name:string, required=false): Promise<void> {
  try {
    const {host,apiToken,boundVaultId} = plugin.settings;
    const id = key(plugin);
    const client = new SyncClient(resolveSyncHost(host), apiToken);
    const {cursor,now} = await client.timeline<Point>(boundVaultId,undefined,undefined,true);
    if (!Number.isSafeInteger(cursor) || !Number.isSafeInteger(now)) throw Error("Invalid cursor");
    localStorage.setItem(id,JSON.stringify([{name:name.slice(0,64),cursor,now}, ...readBookmarks(id)].slice(0,100)));
    new Notice(tr("已保存本机恢复点","Saved a local restore point") + " · " + name);
  } catch {
    const message = tr("恢复点未保存，请检查网络和本机存储","Could not save restore point. Check the connection and local storage.");
    if (required) throw Error(message);
    new Notice(message);
  }
}

export function openTimeMachine(plugin:InkwellPlugin) { new TimelineModal(plugin,false).open(); }
export function openDuplicates(plugin:InkwellPlugin) { new TimelineModal(plugin,true).open(); }

class TimelineModal extends Modal {
  private closed = false;
  private readonly vaultKey: string;

  constructor(private plugin:InkwellPlugin,private duplicates:boolean) {
    super(plugin.app);
    this.vaultKey = key(plugin);
  }

  onOpen() {
    this.modalEl.addClass("inkwell-history-modal");
    this.setTitle(this.duplicates ? tr("重复附件","Duplicate attachments") : tr("时间机器与仓库克隆","Time machine & vault cloning"));
    void this.show();
  }
  onClose() { this.closed = true; }

  private async show(at?: number, cursor?: number) {
    this.contentEl.empty();
    this.contentEl.setText(tr("正在读取远端清单…","Reading remote manifest…"));
    try {
      const ready = await openBoundClient(this.plugin);
      const data = await ready.client.timeline<Timeline>(ready.vaultId,at,cursor);
      if (!Array.isArray(data.files)) throw Error(tr("请更新同步服务器","Update the sync server"));
      const files: FilePlan[] = [];
      const seen = new Map<string,FilePlan>();
      // Only changed files need a version lookup. Cap concurrency, including decryption, on phones.
      for (let i=0; i<data.files.length; i+=4) {
        if (this.closed) return;
        const plans = await Promise.all(data.files.slice(i,i+4).map(item=>planFile(ready,item)));
        for (const file of plans) {
          const prev = seen.get(file.path);
          if (prev) prev.unavailable = file.unavailable = tr("路径冲突","Duplicate path");
          seen.set(file.path,file);
          files.push(file);
        }
        if (i && i % 100 === 0) this.contentEl.setText(tr("正在核对文件","Checking files")+" · "+files.length+" / "+data.files.length);
      }
      if (this.closed || this.vaultKey!==key(this.plugin)) return;
      this.contentEl.empty();
      if (this.duplicates) this.showDuplicates(files);
      else this.preview(ready,data,files);
    } catch (e) {
      this.contentEl.setText(e instanceof Error ? e.message : String(e));
    }
  }

  private showDuplicates(files:FilePlan[]) {
    const groups = duplicateGroups(files,this.app.vault.configDir);
    const extra = groups.reduce((sum,group)=>sum+group[0].size*(group.length-1),0);
    this.contentEl.createEl("p",{text:tr("按远端内容指纹与大小识别，仅供核对，不自动删除或修改引用。","Grouped by remote content fingerprint and size. No links or files will be changed.")});
    this.contentEl.createEl("strong",{text:tr("重复组","Groups")+" "+groups.length+" · "+tr("重复容量","Duplicate bytes")+" "+size(extra)});
    const skipped = files.filter(f=>f.unavailable).length;
    if (skipped) this.contentEl.createEl("p",{text:tr("无法读取的路径","Unavailable paths")+" · "+skipped});
    for (const group of groups) {
      const section = this.contentEl.createEl("details");
      section.createEl("summary",{text:group[0].path+" · "+group.length+" × "+size(group[0].size)});
      for (const f of group) section.createEl("div",{text:f.path});
    }
  }

  private preview(ready: Source, data: Timeline, files: FilePlan[]) {
    const root = this.contentEl;
    root.createEl("strong",{text:ready.vaultName+" · "+(data.cursor===data.head ? tr("最新远端","Latest remote") : tr("历史位置","History cursor"))+" #"+data.cursor});
    root.createEl("p",{cls:"inkwell-status-line",text:tr(
      "恢复点仅在此设备记住远端位置，不保存正文或延长保留期。未同步的本地编辑不包含在内。过期历史、被覆盖的大附件可能无法恢复。",
      "Local bookmarks point to remote revisions. They don’t retain content or include unsynced edits. Expired versions and overwritten attachments may be unavailable.")});
    const points = root.createEl("select");
    points.setAttr("aria-label",tr("选择恢复点","Select restore point"));
    points.createEl("option",{text:tr("最新远端","Latest remote"),value:String(data.head)});
    for (const b of readBookmarks(this.vaultKey)) points.createEl("option",{text:b.name+" · "+date(b.now),value:String(b.cursor)});
    for (const p of data.recent) points.createEl("option",{
      text:date(p.at)+" · #"+p.cursor+" "+(p.op==="delete"?tr("删除","Delete"):tr("写入","Write")),
      value:String(p.cursor),
    });
    if (!Array.from(points.options).some(o=>o.value===String(data.cursor))) points.createEl("option",{text:"#"+data.cursor,value:String(data.cursor)});
    points.value = String(data.cursor);
    points.onchange = () => void this.show(undefined,Number(points.value));
    const choose = root.createDiv({cls:"inkwell-actions"});
    const input = choose.createEl("input",{type:"datetime-local"});
    input.step = "1";
    input.setAttr("aria-label",tr("本地时间","Local time"));
    choose.createEl("button",{text:tr("按时间预览","Preview time")}).onclick = () => {
      const value = Date.parse(input.value);
      if (Number.isFinite(value)) void this.show(value);
    };
    const bookmark = root.createDiv({cls:"inkwell-actions"});
    const name = bookmark.createEl("input",{placeholder:tr("恢复点名称","Bookmark name")});
    name.maxLength = 64;
    bookmark.createEl("button",{text:tr("标记最新远端","Bookmark latest")}).onclick = async () => {
      if (!name.value.trim() || key(this.plugin)!==this.vaultKey) return;
      await saveRestorePoint(this.plugin,name.value.trim());
      if (!this.closed) await this.show();
    };
    if (data.approximate) root.createEl("p",{cls:"mod-warning",text:tr("早期日志缺少精确删除时间或原路径，此清单可能不完整。","Legacy history lacks exact deletion times or paths. The listing may be incomplete.")});
    const filter = root.createEl("input",{placeholder:tr("可选，指定目录或文件","Optional path or folder")});
    const results = root.createDiv();
    const dest = root.createDiv({cls:"inkwell-actions"});
    const target = dest.createEl("input",{placeholder:tr("新远端仓库名称","New remote vault name")});
    target.maxLength = 120;
    const create = dest.createEl("button",{cls:"mod-cta"});
    root.createEl("p",{cls:"inkwell-status-line",text:tr(
      "只写入新建的远端仓库，保留原路径与加密方式，不复制历史。需传输选中文件并占用新仓库空间。原库和当前绑定不变。",
      "Only a new remote vault will be written, retaining paths and encryption. Copying uses transfer and storage, excludes history, and leaves the source and binding unchanged.")});
    const refresh = () => {
      results.empty();
      const prefix = filter.value.trim().replace(/\/+$/,"");
      const selected = files.filter(f=>!prefix || f.path===prefix || f.path.startsWith(prefix+"/"));
      const available = selected.filter(f=>!f.unavailable);
      const missing = selected.length-available.length;
      results.createEl("p",{text:tr("可恢复","Recoverable")+" "+available.length+" / "+selected.length+" · "+size(available.reduce((sum,f)=>sum+f.size,0))});
      const listing = results.createEl("details");
      listing.createEl("summary",{text:tr("查看文件及缺失项","Files and missing items")+" · "+tr("不可用","Unavailable")+" "+missing});
      listing.open = missing>0;
      listing.ontoggle = () => {
        if (!listing.open || listing.children.length>1) return;
        for (const f of [...selected].sort((a,b)=>Number(!!b.unavailable)-Number(!!a.unavailable))) {
          listing.createEl("div",{text:f.path+" · "+(f.unavailable ?? size(f.size))});
        }
      };
      create.disabled = !available.length;
      create.setText(missing || data.approximate ? tr("仅复制可用文件","Copy available files only") :
        data.cursor===data.head ? tr("克隆到新仓库","Clone to new vault") : tr("恢复到新仓库","Restore to new vault"));
      create.onclick = () => {
        const title = target.value.trim();
        if (!title || /[\u0000-\u001f\u007f\\/]/.test(title) || title===ready.vaultName) {
          new Notice(tr("请填写不同的新仓库名","Use a different vault name"));
          return;
        }
        void this.copy(ready,title,available);
      };
    };
    filter.oninput = refresh;
    refresh();
  }

  private async copy(ready:Source, name:string, files:FilePlan[]) {
    if (this.vaultKey!==key(this.plugin)) return;
    const password = ready.keys || files.some(file=>file.encoding==="e2ee") ? await requestVaultPassword(this.app,name,"encrypt",files.length) : "";
    if (password === null || this.closed || this.vaultKey !== key(this.plugin)) return;
    this.contentEl.empty();
    const progress = this.contentEl.createEl("p",{text:tr("正在新建仓库…","Creating vault…")});
    let copied = 0;
    let created = false;
    try {
      const dest = await ready.client.ensureVault(name,false,true);
      created = true;
      let targetKeys: Source["keys"] = null;
      if (password) {
        const access = await createKeyBox(dest.id,password);
        const state = await ready.client.changeEncryption(dest.id,{ action:"encrypt", cursor:0, box:access.box, proof:access.proof });
        if (!state.encrypted || state.conversion) throw Error(tr("请检查新仓库的加密状态","Review destination encryption"));
        dest.encrypted = true;
        targetKeys = await deriveKeys(access.secret);
      }
      for (const f of files.sort((a,b)=>a.size-b.size)) {
        if (this.closed || this.vaultKey!==key(this.plugin)) throw Error(tr("已停止","Stopped"));
        progress.setText(name+" · "+copied+" / "+files.length+" · "+f.path);
        await copyFile(ready,dest,f,targetKeys);
        copied++;
      }
      progress.setText(tr("已写入新仓库","New vault ready")+" "+name+" · "+copied);
      new Notice(progress.textContent ?? name);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      progress.setText(error+(created ? " · "+name+tr(" 未完成，已写入 "," incomplete, copied ")+copied+" / "+files.length : ""));
      new Notice(progress.textContent ?? error);
      if (!this.closed) this.contentEl.createEl("button",{text:tr("返回预览","Back to preview")}).onclick = () => void this.show();
    }
  }
}
