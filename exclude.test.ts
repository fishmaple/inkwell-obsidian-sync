import assert from "node:assert/strict";
import test from "node:test";
import { excludedPath } from "./src/exclude";

test("matches files under a folder pattern", () => {
  assert.equal(excludedPath("notes/daily/a.md", ["notes/daily/"]), true);
  assert.equal(excludedPath("notes/other/a.md", ["notes/daily/"]), false);
});

test("accepts a leading slash on path patterns", () => {
  assert.equal(excludedPath("不同步的目录/a.md", ["/不同步的目录"]), true);
  assert.equal(excludedPath("不同步的目录/a.md", ["/不同步的目录/"]), true);
  assert.equal(excludedPath("普通目录/a.md", ["/不同步的目录"]), false);
});

test("keeps glob matching for files and folders", () => {
  assert.equal(excludedPath("notes/tmp-1.md", ["tmp-*"]), true);
  assert.equal(excludedPath("notes/keep.md", ["tmp-*"]), false);
  assert.equal(excludedPath("a/b/c.txt", ["b/"]), false);
});

test("plain keywords match anywhere in the path", () => {
  assert.equal(excludedPath("notes/mytmp.md", ["tmp"]), true);
  assert.equal(excludedPath("archive/old/a.md", ["archive"]), true);
  assert.equal(excludedPath("notes/keep.md", ["tmp"]), false);
});

test("wildcards still match only the requested shapes", () => {
  assert.equal(excludedPath("notes/a.tmp", ["*.tmp"]), true);
  assert.equal(excludedPath("notes/a.md", ["*.tmp"]), false);
  assert.equal(excludedPath("notes/draft-1.md", ["draft-*"]), true);
});
