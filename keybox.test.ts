import test from "node:test";
import assert from "node:assert/strict";
import { createKeyBox, generatePassword, passwordProblem, unlockKeyBox } from "./src/keybox";

test("new vault passwords require six characters, letters and numbers, and reject predictable choices",()=>{
  assert.equal(passwordProblem("q2Lp9"),"passwordShort");
  for (const s of ["abcdef","123456","六个中文字符","aB3d7 "]) assert.equal(passwordProblem(s),"passwordMix");
  for (const s of ["abc123","123456a","1q2w3e","123abc","admin123","a1a1a1","Password1!","qwerty123"]) {
    assert.equal(passwordProblem(s),"passwordSimple");
  }
  for (const s of ["h7Vr5q","zT2!#9","bN3dM52",...Array.from({length:20},generatePassword)]) {
    assert.equal(passwordProblem(s),null);
  }
});

test("a wrapped key is scoped to a vault and cannot be opened by an incorrect password",async()=>{
  await assert.rejects(createKeyBox("v","abc123"));
  const vault = await createKeyBox("v","h7Vr5q");
  const json=JSON.stringify(vault.box);
  for (const secret of [vault.secret,vault.proof,"h7Vr5q"]) assert.ok(!json.includes(secret));
  assert.deepEqual(await unlockKeyBox("v","h7Vr5q",vault.box),vault);
  await assert.rejects(unlockKeyBox("v","h7Vr5r",vault.box));
  await assert.rejects(unlockKeyBox("other","h7Vr5q",vault.box));
  await assert.rejects(unlockKeyBox("v","h7Vr5q",{...vault.box,guard:"0".repeat(64)}));
  const second=await createKeyBox("v","h7Vr5q");
  assert.notEqual(second.box.salt,vault.box.salt);
  assert.notEqual(second.secret,vault.secret);
});
