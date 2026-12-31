import test from "node:test";
import assert from "node:assert/strict";
import { EditQueue } from "./src/activity";
import { bulkDelete } from "./shared/src/guard";

test("editing postpones just the active note and leaving flushes the previous one", () => {
  const queue = new EditQueue();
  queue.edit("a", 100);
  queue.written("a");
  queue.edit("a", 3000);
  assert.equal(queue.unsaved("a"), true);
  queue.written("a");
  assert.equal(queue.editing("a", 5999), true);
  assert.equal(queue.editing("a", 6000), false);
  queue.edit("b",3100);
  queue.written("b");
  queue.leave("a");
  assert.deepEqual(queue.next(3100), { path:"a", wait:0 });
  queue.forget("a");
  assert.deepEqual(queue.next(3200), { path:"b", wait:2900 });
  assert.equal(queue.interval(30,303100),60000);
  assert.equal(queue.interval(30,903100),150000);
  queue.touch(903101);
  assert.equal(queue.interval(30,903102),30000);
  queue.clear();
  assert.equal(queue.next(),undefined);
});

test("switching before Obsidian writes waits for the original note without polling", async () => {
  const queue = new EditQueue();
  assert.equal(queue.written("remote.md"), false);
  queue.edit("a.md", 100, async () => false); // reused leaf now shows b.md
  queue.leave("a.md");
  assert.deepEqual(queue.next(150), {path:"a.md",wait:0});
  await queue.prepare("a.md", 150);
  assert.equal(queue.take("a.md", 151), false);
  assert.equal(queue.editing("a.md", 10_000), true);
  assert.equal(queue.next(10_000), undefined);
  queue.edit("b.md", 155, async () => true);
  assert.deepEqual(queue.next(200), {path:"b.md",wait:2955});
  assert.equal(queue.written("a.md"), true);
  assert.deepEqual(queue.next(200), {path:"a.md",wait:0});
  assert.equal(queue.take("a.md", 200), true);
  assert.equal(queue.take("a.md", 200), false);
});

test("a delayed save cannot release an edit made while that save was in flight", async () => {
  const queue = new EditQueue();
  let finish!: (value: boolean) => void;
  queue.edit("a", 0, () => new Promise(resolve => { finish = resolve; }));
  const first = queue.prepare("a", 3000);
  let saves = 0;
  queue.edit("a", 3050, async () => { saves++; return true; });
  queue.written("a"); // event for the older write
  finish(true);
  await first;
  await queue.prepare("a", 6049);
  assert.equal(saves, 0);
  assert.equal(queue.unsaved("a"), true);
  assert.equal(queue.take("a", 6050), false);
  await queue.prepare("a", 6050);
  assert.equal(saves, 1);
  assert.equal(queue.unsaved("a"), false);
  assert.equal(queue.take("a", 6050), true);
});

test("offline and rename retain a saved edit, rebind discards an in-flight one", async () => {
  const queue = new EditQueue();
  queue.edit("a", 100, async () => true);
  await queue.prepare("a", 3100);
  // Offline at the moment of dispatch. The task remains ready on reconnect.
  queue.rename("a","b");
  assert.deepEqual(queue.next(20000), {path:"b",wait:0});
  assert.equal(queue.take("a", 20000), false);
  assert.equal(queue.take("b", 20000), true);
  queue.edit("b", 22000, async () => true);
  const task = queue.prepare("b", 25000);
  queue.clear();
  await task;
  assert.equal(queue.take("b", 25001), false);
});

test("failed save blocks reads until Obsidian acknowledges a disk write", async () => {
  const queue = new EditQueue();
  queue.edit("a", 100, async () => { throw new Error("save failed"); });
  await assert.rejects(queue.prepare("a", 3100), /save failed/);
  assert.equal(queue.next(5000), undefined);
  assert.equal(queue.editing("a",5000), true);
  queue.written("a");
  assert.equal(queue.take("a",5001), true);
});

test("mass deletion thresholds and complete wipes", () => {
  assert.equal(bulkDelete(0,0),false);
  assert.equal(bulkDelete(1,1),true);
  assert.equal(bulkDelete(9,10),false);
  assert.equal(bulkDelete(10,50),true);
  assert.equal(bulkDelete(10,51),false);
  assert.equal(bulkDelete(100,1000),false);
  assert.equal(bulkDelete(101,1000),true);
  assert.equal(bulkDelete(3,500,{deleteLimit:2}),true);
});

test("the default sync limit includes large attachments and preserves a user's lower cap", async () => {
  const { clampMaxFileBytes } = await import("./src/limits");
  const { MAX_FILE_BYTES, MAX_BODY_BYTES } = await import("./shared/src/protocol");
  assert.equal(clampMaxFileBytes(undefined), MAX_FILE_BYTES);
  assert.equal(clampMaxFileBytes(16 * 1024 * 1024), 16 * 1024 * 1024);
  assert.ok(MAX_BODY_BYTES > Math.ceil((MAX_FILE_BYTES + 16) / 3) * 4);
});

test("long idle polling slows to five and ten minutes and activity resets it", () => {
  const queue=new EditQueue();
  queue.touch(0);
  assert.equal(queue.interval(30,30*60_000),300_000);
  assert.equal(queue.interval(30,60*60_000),600_000);
  assert.equal(queue.interval(1800,61*60_000),1_800_000);
  queue.touch(61*60_000);
  assert.equal(queue.interval(30,61*60_000),30_000);
});
