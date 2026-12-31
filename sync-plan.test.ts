import assert from "node:assert/strict";
import test from "node:test";
import { loadSyncHistory, type SyncFileRecord, type SyncRecord } from "./src/sync-log";
import { canDelta, cleanMerge, indexPaths, logFile, safetyReasons, transferGroups } from "./src/sync-plan";

test("unusual delete volume, complete wipes, zero-byte overwrites and configured limits pause sync", () => {
  const base = { localDeletes: 0, remoteDeletes: 0, localCount: 5000, remoteCount: 5000, emptied: 0, overwrites: 0 };
  assert.equal(safetyReasons({ ...base, remoteDeletes: 100 }).length, 0);
  assert.equal(safetyReasons({ ...base, localDeletes: 101 }).length, 1);
  assert.equal(safetyReasons({ ...base, localDeletes: 10, localCount: 50 }).length, 1);
  assert.equal(safetyReasons({ ...base, remoteDeletes: 9, remoteCount: 11 }).length, 0);
  assert.equal(safetyReasons({ ...base, remoteDeletes: 1, remoteCount: 1 }).length, 1);
  assert.equal(safetyReasons({ ...base, remoteDeletes: 7 }, { deleteLimit: 6 }).length, 1);
  assert.equal(safetyReasons({ ...base, emptied: 10, overwrites: 100 }).length, 2);
});

test("edits to separate lines, including tasks, merge only with a common ancestor", () => {
  const base = "# Title\n- [ ] tea\n\nparagraph";
  const local = base.replace("[ ]", "[x]");
  const remote = base.replace("paragraph", "longer paragraph");
  assert.equal(cleanMerge(local, remote, base), remote.replace("[ ]", "[x]"));
  assert.equal(cleanMerge(local, remote, null), null);
  assert.equal(cleanMerge(local, base.replace("tea", "coffee"), base), null);
  assert.equal(cleanMerge(local, "x\n".repeat(3000), base), null);
});

test("only delta-capable text produces per-file history; Canvas and media are whole objects", () => {
  assert.ok(canDelta("Work/a.MD"));
  for (const path of ["a.png", "a.canvas", "a.mov", "x/y.MP4", "x.md.pdf"]) assert.equal(canDelta(path), false);
  const files: SyncFileRecord[] = [];
  logFile(files, "upload", "film.mp4", 1200);
  logFile(files, "download", "readme.md", 12);
  assert.deepEqual(files, [{ action: "download", path: "readme.md", bytes: 12 }]);
});

test("reverse index is linear to construct and keeps the first path match", () => {
  const index = indexPaths({ a: { path: "one" }, b: { path: "two" }, c: { path: "one" } });
  assert.equal(index.get("one"), "a");
  assert.equal(index.get("two"), "b");
  assert.equal(index.size, 2);
});

test("transfer groups are bounded by count and bytes and still schedule big files at the end", () => {
  const files = [32, 3, 2, 1, 1, 6, 4, 9];
  assert.deepEqual(
    transferGroups(files, 3, 10, (n) => n),
    [[1, 1, 2], [3, 4], [6], [9], [32]],
  );
  assert.equal(files[0], 32);
  assert.deepEqual(transferGroups([], 3, 10, Number), []);
});

// Bundle the real planner with an in-memory transport and a minimal Obsidian
// adapter. No server or vault on the test machine is read or modified.
import { build } from "esbuild";
import { plainFileId, plainMac } from "./shared/src/crypto";
import { allSuffixes } from "./src/file-kinds";
import { DEFAULT_OBSIDIAN_CONFIG } from "./src/obsidian-config";

const runtime = build({
  stdin: {
    contents: 'export * from "./src/sync"; export {default as InkwellPlugin} from "./src/main"',
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["electron"],
  plugins: [
    {
      name: "sync-fixture",
      setup(ctx) {
        ctx.onResolve({ filter: /^(obsidian|\.\/(client|conflict|preview|time-machine))$/ }, (args) => ({
          path: args.path,
          namespace: "fixture",
        }));
        ctx.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => {
          const stubs: Record<string, string> = {
            obsidian: `export class TFile{};mock.TFile=TFile;export class Modal{};export class Notice{constructor(text){mock.notices.push(text)}};
          export class Plugin{};export class MarkdownView{};export class PluginSettingTab{};export class Setting{};export const setIcon=()=>{};
          export class FileSystemAdapter{};export const getLanguage=()=>mock.lang??"zh"`,
            "./client": `export class SyncClient{constructor(){return mock.client}};export class DuplicateVaultError extends Error{};export const exchangeLogin=()=>{};
          export const resolveSyncHost=x=>x, fetchBootstrap=async()=>{mock.calls.push("bootstrap"); return {}}, fetchHealth=async()=>{mock.calls.push("health"); return {syncPolicy:mock.policy}},
          sha256Hex=()=>"", includeCheckpoint=()=>true,openExternal=()=>{};export class SyncConflictError extends Error{};export class SessionExpiredError extends Error{}`,
            "./conflict": `export const askConflict=(_,view)=>{mock.question=view.kind;return {action:"skip"}}`,
            "./preview": `export const confirmPlan=(...args)=>mock.confirm(...args)`,
            "./time-machine": `export const openTimeMachine=()=>{},openDuplicates=()=>{},saveRestorePoint=(_,name,required)=>{if(required && mock.pointFailure) throw Error("cannot bookmark"); mock.point=true}`,
          };
          return { contents: stubs[args.path] };
        });
      },
    },
  ],
});

async function fixture() {
  const state: any = {
    point: false,
    metadata: 0,
    applied: [],
    calls: [],
    notices: [],
    preview: [],
    read: [],
    remote: [],
    local: [],
    editing: false,
    policy: { batchBytes: 8192, verifyMs: 10000, snapshotBytes: 2048 },
    confirm(_app: unknown, _name: string, rows: unknown[]) {
      state.preview = rows;
      return "apply";
    },
  };
  const module = { exports: {} as any };
  new Function("module", "mock", "window", "navigator", (await runtime).outputFiles[0].text)(module, state, globalThis, {onLine:true});
  state.client = {
    encryption() {
      state.calls.push("encryption");
      return state.encryption ?? { id:"vault", encrypted:false, conversion:"", box:null };
    },
    changes(_vault: string, since: number, options?: {known?:string}) {
      state.calls.push("changes");
      if (!options) return { changes: [], cursor: 4 };
      const version = state.version ?? "version1";
      const details = {
        vaultId:"vault", vaultName:"demo", encrypted:false, requireEncryption:!!state.requireEncryption,
        heads: state.heads ?? {}, syncPolicy:state.policy, batchSize:100,
        limits: {trashDays:30,trashMaxFiles:200,maxBytes:0,maxFiles:0},
      };
      return { since, cursor:since, more:false, changes:[],
        check:{ version, now:Date.now(), flush:state.flush ?? [], state:options.known===version?undefined:details } };
    },
    manifest() {
      state.calls.push("manifest");
      state.metadata++;
      return { files: state.remote, cursor: 4 };
    },
    urlList(_id: string, query: { downloads: string[] }) {
      return { downloads: [], missing: query.downloads };
    },
    putPolicy() {
      state.calls.push("policy");
      state.applied.push("policy");
    },
    deltaHeads: () => {state.calls.push("delta-heads"); return { now: Date.now(), heads: {} };},
    historyFlush: () => {state.calls.push("history-flush"); return { files: [] };},
    deleteObjects(_name: string, ids: string[], _n: number, _u: boolean, _expected: any, confirmed: boolean) {
      state.applied.push(confirmed ? "confirmed" : "unconfirmed");
      return { deleted: ids.length };
    },
    putObjects(requests: any[]) {
      return requests.map((item) => {
        state.applied.push(item);
        item.onUploaded();
        return { fileId: item.fileId, result: { rev: 1 } };
      });
    },
  };
  const data = new Map<string, Buffer>();
  const settings = {
    apiToken: "dummy",
    encryptNotes: false,
    secretKey: "",
    maxFileBytes: 16 * 1024 * 1024,
    changeCursor: undefined as number | undefined,
    checkpointRetries: {},
    vaultMaxFiles:0, vaultMaxBytes:0, trashDays:30, trashMaxFiles:200,
    boundVault: "demo",
    boundVaultId: "vault",
    accountId: "a",
    boundAccountId: "a",
    index: {} as Record<string, any>,
    syncMode: "bidirectional",
    versionLimitOverrides: {},
    obsidianConfig: DEFAULT_OBSIDIAN_CONFIG,
    syncSuffixes: allSuffixes(),
    syncOther: true,
  };
  const plugin = {
    settings,
    alignEncryptionWithRemote(known?:boolean) { if (known===undefined) state.calls.push("vaults"); },
    saveSettings:async()=>{},
    markClean() {},
    verifiedFiles: new Map(),
    showProgress() {},
    isEditingPath() {
      return state.editing;
    },
    app: {
      vault: {
        adapter: { list: () => ({ files: [], folders: [] }) },
        getFiles: () => state.local,
        getAbstractFileByPath: (path: string) => state.local.find((file: any) => file.path === path),
        readBinary(file: any) {
          state.read.push(file.path);
          return data.get(file.path);
        },
        rename(file: any, path: string) {
          data.set(path, data.get(file.path)!);
          data.delete(file.path);
          file.path = path;
        },
        delete(file: any) {
          state.applied.push("deleted " + file.path);
        },
      },
    },
  };
  // Obtain TFile via the same bundle so instanceof checks match Obsidian.
  state.set = (path: string, content: string) => {
    data.set(path, Buffer.from(content));
    const file = Object.assign(new state.TFile(), { path, stat: { mtime: 1, size: Buffer.byteLength(content) } });
    state.local.push(file);
    return file;
  };
  state.track = async (path: string, text: string) => {
    const fileId = await plainFileId("demo", path);
    const entry = {
      path,
      contentMac: await plainMac(Buffer.from(text)),
      size: Buffer.byteLength(text),
      rev: 1,
      mtime: 1,
      syncedAt: 1,
      encoding: "plain",
    };
    settings.index[fileId] = entry;
    state.remote.push({ ...entry, fileId });
  };
  const run = { id: 1, signal: new AbortController().signal, files: [] };
  return {
    state,
    data,
    settings,
    plugin,
    main(useProgressNotices = false) {
      const instance = new module.exports.InkwellPlugin();
      Object.assign(instance.settings, settings, { sharedConfig:false, changeCursor:4, lastSyncAt:123, lastSyncSummary:"previous" });
      instance.app = plugin.app;
      instance.saveSettings = async () => { state.saves++; };
      if (!useProgressNotices) instance.showProgress = () => { state.progress++; };
      instance.onStatus = (text:string) => state.status.push(text);
      Object.assign(state, { saves:0, progress:0, status:[] });
      return instance;
    },
    changeKey:module.exports.changeVaultKey,
    run,
    sync: (manual = false, options = {}) => {
      state.run = { ...run, ...options };
      return module.exports.pushVault(plugin, manual ? "manual" : "auto", "both", state.run);
    },
  };
}

test("a wipe cannot propagate automatically, and approval snapshots before removal", async () => {
  const { state, sync } = await fixture();
  await state.track("lonely.md", "hello");
  await assert.rejects(sync(), { name: "UnsafeSyncError" });
  assert.deepEqual(state.applied, []);
  await sync(true);
  assert.equal(state.point, true);
  assert.deepEqual(state.applied, ["policy", "confirmed"]);
  assert.equal(state.preview[0].action, "deleteRemote");
});

test("preview cancellation and local edits during a preview cannot delete local notes", async () => {
  const { state, sync, data } = await fixture();
  state.set("local.md", "hello");
  await state.track("local.md", "hello");
  state.remote = [];
  state.confirm = () => {
    throw Object.assign(new Error("cancel"), { name: "SyncCancelledError" });
  };
  await assert.rejects(sync(true, { preview: true }), { name: "SyncCancelledError" });
  assert.deepEqual(state.applied, []);
  state.confirm = () => {
    data.set("local.md", Buffer.from("world"));
    return "apply";
  };
  await assert.rejects(sync(true, { preview: true }), /本地文件已改变/);
  assert.equal(
    state.applied.some((a: string) => a.startsWith("deleted")),
    false,
  );
});

test("single-note runs avoid a full vault scan, the global cursor and active edits", async () => {
  const { state, settings, sync } = await fixture();
  state.set("movie.mp4", "abcde");
  state.set("a.md", "x");
  state.editing = true;
  await sync(false, { targetPath: "a.md" });
  assert.equal(state.read.length, 0);
  state.editing = false;
  await sync(false, { targetPath: "a.md" });
  assert.equal(state.metadata, 0);
  assert.ok(state.read.every((p: string) => p === "a.md"));
  assert.equal(state.applied[0].label, "a.md");
  assert.equal((settings as any).changeCursor, undefined);
});

test("full replacement media has no checkpoint, no delta or log; oversize files are never opened", async () => {
  const { state, sync, run } = await fixture();
  state.set("movie.mp4", "media");
  state.set("note.md", "text");
  state.set("skip.mp4", "x").stat.size = 300 * 1024 * 1024;
  await sync();
  assert.equal(state.read.includes("skip.mp4"), false);
  const upload = state.applied.find((job: any) => job.label === "movie.mp4");
  assert.equal(upload.commit.skipHistory, true);
  assert.equal(upload.commit.checkpointCipher, undefined);
  assert.equal(upload.commit.liveDelta, undefined);
  assert.deepEqual(run.files, [{ action: "upload", path: "note.md", bytes: 4 }]);
});

test("verified notes avoid reopening unchanged files and reading remote bodies", async () => {
  const { state, sync } = await fixture();
  state.set("one.md", "original");
  await state.track("one.md", "original");
  await sync();
  await sync();
  assert.deepEqual(state.read, ["one.md"]);
  assert.deepEqual(state.applied, ["policy"]);
});

test("neither a stale cursor nor changing metadata permits an unverified preview", async () => {
  const { state, sync } = await fixture();
  state.set("local.md", "hello");
  state.client.manifest = () => ({ files: [] });
  await assert.rejects(sync(true, { preview: true }), /缺少远端版本/);
  state.client.manifest = () => ({ files: [], cursor: 3 });
  await assert.rejects(sync(true, { preview: true }), /远端仓库已改变/);
  assert.deepEqual(state.applied, []);
});

test("a missing remote blob in a content conflict is a read failure, never a delete", async () => {
  const { state, sync, settings } = await fixture();
  Object.assign(settings, { conflictPolicy: "overwrite" });
  state.set("draft.md", "mine");
  await state.track("draft.md", "base");
  Object.assign(state.remote[0], { contentMac: "changed", rev: 2 });
  await assert.rejects(sync(), /not on the server/);
  assert.equal(state.question, undefined);
  assert.deepEqual(state.applied, ["policy"]);
});

test("editing against a tombstone requires a decision under overwrite policy, including a late conflict", async () => {
  for (const late of [false, true]) {
    const { state, sync, settings } = await fixture();
    Object.assign(settings, { conflictPolicy: "overwrite" });
    state.set("draft.md", "mine");
    await state.track("draft.md", "base");
    if (!late) state.remote = [];
    state.set("other.md", "same");
    await state.track("other.md", "same");
    state.client.putObjects = (jobs: any[]) => jobs.map(({ fileId }) => ({ fileId, conflict: { file: null } }));
    await sync();
    assert.equal(state.question, "remote-deleted");
    assert.deepEqual(state.applied, ["policy"]);
  }
});

for (const preview of [false, true])
  test("unavailable attachments leave the rest of the queue running, preview=" + preview, async () => {
    const { state, sync } = await fixture();
    state.set("clip.mp4", "x".repeat(1048576));
    state.set("video.mp4", "x".repeat(1048577));
    state.set("idea.md", "idea");
    const put = state.client.putObjects;
    state.client.putObjects = (jobs: any[]) => {
      if (jobs[0].label === "clip.mp4") throw Error("attachment unavailable");
      return put(jobs);
    };
    await assert.rejects(sync(preview, { preview }), /attachment unavailable/);
    assert.deepEqual(state.read, ["idea.md", "idea.md", "clip.mp4", "video.mp4"]);
    assert.deepEqual(
      state.applied.slice(1).map((job: any) => job.label),
      ["idea.md", "video.mp4"],
    );
  });

test("a remote file reappearing before local deletion invalidates the plan", async () => {
  const { state, sync } = await fixture();
  state.set("draft.md", "hello");
  await state.track("draft.md", "hello");
  const downloads = state.remote;
  state.remote = [];
  state.client.urlList = () => ({ downloads, missing: [] });
  await assert.rejects(sync(true, { preview: true }), /删除状态已改变/);
  assert.deepEqual(state.applied, ["policy"]);
});

test("cancellation between preview and apply never starts an upload", async () => {
  const { state, sync } = await fixture();
  state.set("local.md", "hello");
  const controller = new AbortController();
  state.confirm = () => {
    controller.abort();
    return "apply";
  };
  await assert.rejects(sync(true, { preview: true, signal: controller.signal }), { name: "SyncCancelledError" });
  assert.deepEqual(state.applied, []);
});

test("a required pre-batch restore point failure stops all changes", async () => {
  const { state, sync } = await fixture();
  await state.track("last.md", "a");
  state.pointFailure = true;
  await assert.rejects(sync(true), /cannot bookmark/);
  assert.deepEqual(state.applied, []);
});

test("a revision-only rename moves the existing file without loading the body, unless a new destination appeared", async () => {
  for (const collision of [true, false]) {
    const { state, sync, data, settings } = await fixture();
    state.set("A.md", "contents");
    await state.track("A.md", "contents");
    const remote = state.remote[0];
    remote.rev = 2;
    remote.pathCipher = { v: 0, raw: Buffer.from("B.md").toString("base64") };
    state.client.urlList = () => ({ downloads: [remote], missing: [] });
    if (collision) {
      state.confirm = () => {
        state.set("B.md", "draft");
        return "apply";
      };
      await assert.rejects(sync(true, { preview: true }), /本地文件已改变/);
      assert.deepEqual(state.applied, []);
      assert.equal(data.get("B.md")!.toString(), "draft");
    } else {
      await sync();
      assert.equal(data.has("A.md"), false);
      assert.equal(data.get("B.md")!.toString(), "contents");
      assert.equal(settings.index[remote.fileId].path, "B.md");
    }
  }
});

test("English locale uses English warnings and pauses before deleting files", async () => {
  const { state, sync } = await fixture();
  state.lang = "en";
  await state.track("draft.md", "hello");
  await assert.rejects(sync(), /Remote files at risk of deletion · 1.*Auto sync paused/);
  assert.deepEqual(state.applied, []);
});

test("a stale preview stops the entire queue even if a large upload hit the conflict", async () => {
  const { state, sync } = await fixture();
  state.lang = "en";
  state.set("a.mp4", "x".repeat(1048576));
  state.set("b.mp4", "y".repeat(1048577));
  state.client.putObjects = (jobs: any[]) => jobs.map(({ fileId }) => ({ fileId, conflict: { file: null } }));
  await assert.rejects(sync(true, { preview: true }), /remote file changed during preview/);
  assert.deepEqual(state.read, ["a.mp4"]);
});

test("old empty summaries disappear from history and the last sync card, including skip-only rows", () => {
  const base: SyncRecord = {
    startedAt: 20, durationMs: 500, manual: false, pass: "both", vault: "demo", result: "success",
    summary: "demo：上传 0，下载 0，未改动 185，跳过超大文件 1 个",
    files: [{ action: "skip", bytes: 9000000, path: "heavy.md" }],
  };
  const silent = [base, { ...base, manual: true, summary: "demo: uploaded 0, downloaded 0, unchanged 32" }];
  const visible = [
    { ...base, startedAt: 19, summary: "demo：上传 0，下载 0，未改动 185，删除 1" },
    { ...base, startedAt: 18, files: [], summary: "demo: uploaded 1, downloaded 0, unchanged 3" },
    { ...base, startedAt: 17, summary: "", result: "failed" },
    { ...base, startedAt: 16, summary: "", result: "cancelled" },
  ];
  assert.deepEqual(loadSyncHistory([...silent, ...visible], 20, base.summary),
    { syncLog: visible, lastSyncAt: 19, lastSyncSummary: visible[0].summary });
  assert.deepEqual(loadSyncHistory(silent, 20, base.summary), { syncLog: [], lastSyncAt: null, lastSyncSummary: "" });
});

test("idle checks, including the first oversized skip, never start a sync, show progress or persist a record", async () => {
  const { state, main } = await fixture();
  const file = state.set("note.md", "one");
  await state.track("note.md", "one");
  state.set("heavy.md", "ignored").stat.size = 32 * 1024 * 1024;
  const app = main();
  const check = state.client.changes;
  state.client.changes = (...args: unknown[]) => {
    assert.equal(app.isBusy(), true);
    assert.equal(app.isSyncing(), false);
    assert.equal(app.settings.lastSyncAt, 123);
    return check(...args);
  };
  await app.syncNow(false);
  await app.syncNow(false);
  assert.equal(state.saves, 0);
  assert.deepEqual(state.calls, ["changes", "changes"]);
  assert.deepEqual(state.notices, []);
  assert.equal(state.progress, 0);
  file.stat.mtime++;
  await app.syncNow(true);
  assert.equal(state.saves, 1);
  assert.deepEqual(state.notices, ["没有需要同步的改动。"]);
  assert.deepEqual(state.status, []);
  assert.equal(app.settings.lastSyncAt, 123);
  assert.equal(app.settings.lastSyncSummary, "previous");
  assert.deepEqual(app.settings.syncLog, []);
  assert.deepEqual(state.applied, []);
  assert.equal(app.isBusy(), false);
});

test("a reverted single-note edit needs no network request and never hides a same-size edit", async () => {
  const { state, data, main } = await fixture();
  const file = state.set("note.md", "one");
  await state.track("note.md", "one");
  const app = main();
  file.stat.mtime++;
  app.dirtyPaths.add(file.path);
  await app.runBoundSync(false, "sync", file.path);
  assert.equal(app.dirtyPaths.has(file.path), false);
  assert.deepEqual(state.calls, []);
  assert.deepEqual(app.settings.syncLog, []);
  assert.equal(app.settings.lastSyncAt, 123);
  assert.equal(app.settings.index[state.remote[0].fileId].mtime, file.stat.mtime);
  data.set(file.path, Buffer.from("two"));
  state.client.urlList = () => ({ downloads: state.remote, missing: [] });
  await app.runBoundSync(false, "sync", file.path);
  assert.equal(state.applied[0].label, file.path);
  assert.equal(app.settings.syncLog.length, 1);
  assert.equal(app.settings.syncLog[0].result, "success");
});

test("an acknowledged cursor and a confirmed empty preview advance state without overwriting sync history", async () => {
  const { state, main } = await fixture();
  state.set("note.md", "one");
  await state.track("note.md", "one");
  const app = main();
  const check = state.client.changes;
  state.client.changes = (...args: unknown[]) => ({
    ...check(...args), cursor: 5, changes: [{ ...state.remote[0], op: "upsert", seq: 5 }],
  });
  await app.syncNow(false);
  assert.equal(app.settings.changeCursor, 5);
  assert.equal(state.saves, 1);
  app.settings.pendingPreview = true;
  state.client.changes = () => ({ since: 5, cursor: 5, changes: [], more: false });
  await app.previewSync();
  assert.equal(app.settings.pendingPreview, false);
  assert.equal(state.saves, 2);
  assert.deepEqual(app.settings.syncLog, []);
  assert.equal(app.settings.lastSyncAt, 123);
  assert.equal(app.settings.lastSyncSummary, "previous");
});

test("binary-only uploads and remote-only deletions are real syncs, even with no text details", async () => {
  const { state, main } = await fixture();
  state.set("image.png", "content");
  state.set("keep.md", "keep");
  await state.track("keep.md", "keep");
  const app = main();
  await app.syncNow(false);
  const id = state.applied[0].fileId;
  assert.match(app.settings.syncLog[0].summary, /上传 1/);
  assert.deepEqual(app.settings.syncLog[0].files, []);
  const check = state.client.changes;
  state.client.changes = (...args: unknown[]) => ({
    ...check(...args), cursor: 5, changes: [{ op: "delete", fileId: id, seq: 5 }],
  });
  await app.syncNow(false);
  assert.equal(app.settings.syncLog.length, 2);
  assert.match(app.settings.syncLog[0].summary, /删除 1/);
  assert.deepEqual(app.settings.syncLog[0].files, []);
  assert.equal(state.applied.at(-1), "deleted image.png");
});

test("remote updates which are excluded or pending a manual pull do not start a sync", async () => {
  for (const pushOnly of [false, true]) {
    const { state, main } = await fixture();
    const app = main();
    const path = "archive.md";
    if (pushOnly) app.settings.syncMode = "push_only";
    else app.settings.excludePatterns = [path];
    const remote = {
      fileId: await plainFileId("demo", path), rev: 2, contentMac: "new", encoding: "plain", size: 3,
      pathCipher: { v: 0, raw: Buffer.from(path).toString("base64") },
    };
    const check = state.client.changes;
    state.client.changes = (...args: unknown[]) => ({
      ...check(...args), cursor: 5, changes: [{ ...remote, op: "upsert", seq: 5 }],
    });
    state.client.urlList = () => ({ downloads: [remote], missing: [] });
    await app.syncNow(false);
    assert.equal(app.settings.pendingPullCount, pushOnly ? 1 : 0);
    assert.equal(app.settings.changeCursor, pushOnly ? 4 : 5);
    assert.equal(state.notices.length, pushOnly ? 1 : 0);
    assert.deepEqual(state.status, []);
    assert.equal(state.progress, 0);
    assert.deepEqual(app.settings.syncLog, []);
    assert.equal(app.settings.lastSyncAt, 123);
  }
});

test("aborting an idle check leaves no phantom cancelled sync or stale metadata", async () => {
  const { state, main } = await fixture();
  const app = main();
  const check = state.client.changes;
  state.client.changes = (...args: unknown[]) => {
    app.cancelSync();
    return { ...check(...args), cursor: 6 };
  };
  assert.equal(await app.syncNow(false), false);
  assert.equal(app.settings.changeCursor, 4);
  assert.equal(app.settings.lastSyncAt, 123);
  assert.deepEqual(app.settings.syncLog, []);
  assert.deepEqual(state.status, []);
  assert.equal(state.saves, 0);
  assert.equal(app.isBusy(), false);
});

test("an unchanged automatic pass makes one request even with a cold cache, and never posts unchanged limits", async () => {
  const {state, settings, sync} = await fixture();
  state.set("hello.md","hello");
  await state.track("hello.md","hello");
  settings.changeCursor = 4;
  for (let round=0;round<3;round++) {
    state.calls.length = 0;
    await sync();
    assert.deepEqual(state.calls, ["changes"]);
    assert.equal(state.run.checkedOnly, true);
    assert.deepEqual(state.applied, []);
    assert.equal(settings.changeCursor, 4);
  }
  assert.deepEqual(state.read, ["hello.md"]);
  settings.trashDays++;
  await sync();
  await sync();
  assert.deepEqual(state.applied, ["policy"]);
  state.calls.length=0;
  await sync(true);
  assert.deepEqual(state.calls, ["changes"]);
  assert.equal(state.run.checkedOnly, true);
  state.set("manual.md", "new text");
  await sync(true);
  assert.ok(state.calls.includes("history-flush"));
  assert.ok(!state.calls.includes("policy"));
});

test("overdue history waits for a real sync and an expired patch only changes the next upload format", async () => {
  const {state,settings,sync,data}=await fixture();
  const file=state.set("note.md","hello");
  await state.track("note.md","hello");
  settings.changeCursor=4;
  const id=Object.keys(settings.index)[0];
  state.policy.deltaAgeMs=100;
  state.heads={ [id]: {baseMac:settings.index[id].contentMac, edits:2, startedAt:1, bytes:35} };
  state.flush=[id];
  state.client.putCheckpoint=async()=>{state.calls.push("checkpoint");};
  await sync();
  assert.deepEqual(state.applied,[]);
  assert.deepEqual(state.calls,["changes"]);
  assert.equal(state.run.checkedOnly,true);
  state.set("other.md","new");
  await sync();
  assert.ok(state.calls.includes("checkpoint"));
  assert.deepEqual(state.applied.map((r:any)=>r.label),["other.md"]);
  state.flush=[];
  data.set("note.md",Buffer.from("world"));
  file.stat.mtime++;
  await sync();
  assert.equal(state.applied[1].label,"note.md");
  assert.equal(state.applied[1].commit.compact,true);
  assert.equal(state.applied[1].commit.liveDelta,undefined);
  state.local.length=0;
  await assert.rejects(sync(), {name:"UnsafeSyncError"});
  state.requireEncryption=true;
  state.version="version2";
  await assert.rejects(sync(),/加密/);
});

test("refuse an unrecognized cache version and do not swallow failed policy writes",async()=>{
  const {state,settings,sync}=await fixture();
  settings.changeCursor=4;
  settings.trashDays=50;
  const original=state.client.putPolicy;
  state.client.putPolicy=async()=>{throw Error("write failed");};
  await assert.rejects(sync(),/write failed/);
  state.client.putPolicy=original;
  await sync();
  assert.deepEqual(state.applied,["policy"]);
  state.client.changes=()=>({since:4,cursor:4,changes:[],more:false,check:{version:"other",now:1000,flush:[]}});
  await assert.rejects(sync(),/Invalid sync state/);
  assert.equal(settings.changeCursor,4);
});

test("a nonempty poll reuses the returned page and conservatively handles remote deletions",async()=>{
  const {state,settings,sync}=await fixture();
  state.set("a.md","one");
  await state.track("a.md","one");
  settings.changeCursor=4;
  const getPage=state.client.changes;
  state.client.changes=(...args:any[])=>({...getPage(...args),cursor:5,
    changes:[{seq:5,op:"delete",fileId:state.remote[0].fileId}]});
  await assert.rejects(sync(),{name:"UnsafeSyncError"});
  assert.deepEqual(state.calls,["changes"]);
  assert.deepEqual(state.applied,[]);
  assert.equal(settings.changeCursor,4);
});

test("an untracked oversized local file does not pin the cursor or fill the log on every idle poll",async()=>{
  const {state,settings,sync}=await fixture();
  settings.maxFileBytes=1024*1024;
  const file=state.set("large.mp4","x");
  file.stat.size=2*1024*1024;
  await sync();
  assert.equal(settings.changeCursor,4);
  state.calls.length=0;
  await sync();
  assert.deepEqual(state.calls,["changes"]);
  assert.equal(state.run.checkedOnly,true);
  assert.deepEqual(state.read,[]);
  file.stat.size=1;
  await sync();
  assert.equal(state.applied.at(-1).label,"large.mp4");
});

test("an idle check retains a real metadata change even if the content is identical",async()=>{
  const {state,settings,sync}=await fixture();
  const file=state.set("a.md","a");
  await state.track("a.md","a");
  settings.changeCursor=4;
  file.stat.mtime=12;
  await sync();
  assert.equal(Object.values(settings.index)[0].mtime,12);
  assert.equal(state.run.checkedOnly,true);
  assert.equal(state.run.needsSave,true);
  assert.equal(Object.values(settings.index)[0].syncedAt,1);
  await sync();
  assert.equal(state.run.checkedOnly,true);
  assert.ok(!state.run.needsSave);
});

test("an ordinary sync cannot turn pending plaintext into ciphertext even after preview",async()=>{
  const {state,settings,sync}=await fixture();
  settings.encryptNotes=true;
  settings.secretKey="old key from an incomplete operation";
  state.encryption={id:"vault",encrypted:true,conversion:"",box:null};
  state.set("a.md","different local draft");
  await state.track("a.md","server copy");
  settings.index={};
  let lists=0;
  state.client.urlList=()=>{lists++;throw Error("unexpected download");};
  await assert.rejects(sync(false,{targetPath:"a.md"}),{name:"UnsafeSyncError"});
  await assert.rejects(sync(true,{preview:true}),{name:"UnsafeSyncError"});
  assert.equal(lists,0);
  assert.deepEqual(state.applied,[]);
  assert.deepEqual(state.read,[]);
  state.encryption.conversion="decrypt";
  await assert.rejects(sync(true),{name:"UnsafeSyncError"});
  assert.deepEqual(state.applied,[]);
});

test("an incomplete old setup cannot be unlocked by guessing a password",async()=>{
  const {state,settings,plugin,run,changeKey}=await fixture();
  settings.encryptNotes=true;
  state.encryption={id:"vault",encrypted:true,conversion:"",box:null,hasProtectedData:false,plain:1,sealed:0,cursor:4,requireEncryption:false};
  await assert.rejects(changeKey(plugin,state.encryption,"unlock","h7Vr5q",run),/加密/);
  await assert.rejects(changeKey(plugin,state.encryption,"encrypt","abc123",run),/简单/);
  assert.deepEqual(state.applied,[]);
  assert.equal(settings.secretKey,"");
});

test("the vault dialog converts stored bytes only, verifies before resuming, and keeps the local draft",async()=>{
  const {state,settings,plugin,run,changeKey,data,main}=await fixture();
  state.set("a.md","different local draft");
  await state.track("a.md","server copy");
  settings.index={};
  const item=state.remote[0];
  item.pathCipher={v:0,raw:Buffer.from("a.md").toString("base64")};
  let body={v:0,raw:Buffer.from("server copy").toString("base64")};
  let writes=0;
  let blocked=true;
  let current:any={id:"vault",encrypted:false,conversion:"",box:null,hasProtectedData:false,plain:1,sealed:0,cursor:4,requireEncryption:false};
  state.client.encryption=()=>current;
  state.client.manifest=()=>({files:[{...item}],cursor:current.cursor});
  state.client.urlList=()=>({downloads:[item],missing:[]});
  state.client.fetchCipher=()=>body;
  state.client.changeEncryption=(_:string,input:any)=>{
    assert.ok(!JSON.stringify(input).includes("h7Vr5q"));
    assert.equal(input.cursor,current.cursor);
    if(input.action==="finish"){
      assert.equal(current.conversion==="encrypt"?current.plain:current.sealed,0);
      current={...current,encrypted:current.conversion==="encrypt",conversion:""};
    }else current={...current,box:input.box??current.box,encrypted:true,conversion:input.action};
    return current;
  };
  state.client.putObject=(id:string,payload:any)=>{
    assert.equal(id,item.fileId);
    assert.equal(payload.parentRev,item.rev);
    assert.equal(payload.conversionProof.length,43);
    if(blocked) throw Error("interrupted");
    writes++;
    body=payload.contentCipher;
    Object.assign(item,payload,{rev:item.rev+1});
    const sealed=Number(payload.encoding==="e2ee");
    current={...current,plain:1-sealed,sealed,hasProtectedData:true,cursor:current.cursor+1};
    return item;
  };
  const apply=(action:string,password="h7Vr5q")=>changeKey(plugin,current,action,password,run);
  await assert.rejects(apply("encrypt"),/interrupted/);
  assert.equal(current.conversion,"encrypt");
  blocked=false;
  await assert.rejects(apply("encrypt","h7Vr5r"),/密码/);
  assert.equal(writes,0);
  const result=await apply("encrypt");
  assert.equal(body.v,1);
  assert.equal(current.encrypted,true);
  assert.equal((await apply("unlock")).secret,result.secret);
  assert.notEqual(result.secret,"h7Vr5q");
  await assert.rejects(apply("decrypt","h7Vr5r"),/密码/);
  assert.equal(writes,1);
  assert.equal(current.conversion,"");
  const app = main(true);
  plugin.showProgress = app.showProgress.bind(app);
  await apply("decrypt");
  assert.equal(app.currentSyncProgress()?.text, "正在移除加密 1/1");
  assert.deepEqual(state.notices, []);
  assert.equal(writes,2);
  assert.equal(current.encrypted,false);
  assert.equal(body.v,0);
  assert.equal(Buffer.from(body.raw,"base64").toString(),"server copy");
  assert.equal(data.get("a.md")!.toString(),"different local draft");
});
