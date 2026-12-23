import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { droppedPaths } from "./drop.ts";

describe("the paths whose changes are dropped", () => {
  const FILES = ["Daily/2026/a.md", "Daily.md", "Daily2/a.md", "Work/Daily/a.md", "Work/pic.png", ".obsidian/app.json", "일기/가.md"];
  const dropped = (list: string): string[] => FILES.filter(droppedPaths(list));

  it("are the whole vault where none is named", () => {
    for (const list of ["", " ", ",", "/", ".*"]) {
      assert.deepEqual(dropped(list), FILES, `"${list}"`);
    }
  });

  it("are a path and all below it, from the top of the vault", () => {
    for (const list of ["Daily", "Daily/", "/Daily", "Daily\\/", "^Daily", "^Daily$", "Daily$", "Daily/.*", "Daily/2026", "Daily/2026/a.md"]) {
      assert.deepEqual(dropped(list), ["Daily/2026/a.md"], `"${list}"`);
    }
  });

  it("are several with commas between them, and an empty place names nothing", () => {
    assert.deepEqual(dropped("Daily, .obsidian,"), ["Daily/2026/a.md", ".obsidian/app.json"]);
  });

  it("are regular expressions", () => {
    assert.deepEqual(dropped(".*\\.png"), ["Work/pic.png"]);
    assert.deepEqual(dropped("Daily|Work/Daily"), ["Daily/2026/a.md", "Work/Daily/a.md"]);
    assert.deepEqual(dropped("Daily/|Work/"), ["Daily/2026/a.md", "Work/Daily/a.md", "Work/pic.png"]);
    assert.deepEqual(dropped("(.*/)?Daily"), ["Daily/2026/a.md", "Work/Daily/a.md"]);
    assert.deepEqual(["a,b/c.md", "a/c.md"].filter(droppedPaths("a\\x2Cb")), ["a,b/c.md"]);
  });

  it("fit a name whichever way its letters are kept", () => {
    assert.equal(droppedPaths("일기".normalize("NFD"))("일기/가.md"), true);
    assert.equal(droppedPaths("일기")("일기/가.md".normalize("NFD")), true);
  });

  it("are refused where one is no regular expression, also one that a comma cut in two", () => {
    for (const list of ["Daily, (Work", "a{1,3}", "*.png", "a)|(b"]) {
      assert.throws(() => droppedPaths(list), /is not a regular expression/, `"${list}"`);
    }
  });
});
