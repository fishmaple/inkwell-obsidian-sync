import assert from "node:assert/strict";
import test from "node:test";
import { Bases, envelope } from "./src/cumulative";
import { contentMac, deriveKeys, plainMac } from "./shared/src/crypto";
import { bodyAad } from "./shared/src/patch";
import type { DownloadUrl, SyncPolicy } from "./shared/src/protocol";

const policy: SyncPolicy = {
  deltaBytes: 10240, deltaAgeMs: 1000, deltaEdits: 3, snapshotBytes: 4096,
  batchBytes: 8192, verifyMs: 500, inlineBytes: 10240, checkpointBytes: 524288,
};

for (const encrypted of [false, true]) test("cumulative sync with " + (encrypted ? "encrypted" : "plain") + " base", async () => {
  const keys = encrypted ? await deriveKeys("correct-horse-battery-staple") : null;
  const hash = (bytes: Uint8Array) => keys ? contentMac(keys.idKey, bytes) : plainMac(bytes);
  const fileId = "d".repeat(64);
  const original = Buffer.from("正文".repeat(200));
  const first = Buffer.concat([original, Buffer.from("A")]);
  const next = Buffer.concat([Buffer.from("B"), original, Buffer.from("C")]);
  const baseMac = await hash(original);
  const parentMac = await hash(first);
  const head = {baseMac, edits: 1, startedAt: 100, bytes: 24};
  const sender = new Bases("sender", keys, {...policy});
  sender.read = async (_, mac) => mac === baseMac ? original : undefined;
  const liveDelta = await sender.delta(fileId, parentMac, next, head, 101);
  assert.ok(liveDelta);
  assert.equal(liveDelta.patchCipher.v, encrypted ? 1 : 0);
  const full = await envelope(keys, original, bodyAad(fileId));
  const item: DownloadUrl = {
    fileId, rev: 3, liveDelta, contentMac: await hash(next), size: next.length,
    encoding: encrypted ? "e2ee" : "plain", pathCipher: full, mtime: 1, updatedAt: 1, url: "", expiresAt: 1,
  };
  const receiver = new Bases("receiver", keys);
  const cold = await receiver.materialize(item, async () => full);
  assert.deepEqual(Buffer.from(cold), next);
  const noGet = async () => { throw new Error("unexpected GET"); };
  assert.deepEqual(Buffer.from(await sender.materialize(item, noGet)), next);
  await assert.rejects(sender.materialize({...item, contentMac: parentMac}, noGet), /fingerprint/);
  await assert.rejects(sender.materialize({...item, size: 1}, noGet), /size/);
  assert.equal(await sender.delta(fileId, parentMac, next, head, 1100), undefined);
  assert.equal(await sender.delta(fileId, parentMac, next, {...head, edits: 2}, 101), undefined);
  sender.policy!.deltaBytes = 5;
  assert.equal(await sender.delta(fileId, parentMac, next, head, 101), undefined);
});
