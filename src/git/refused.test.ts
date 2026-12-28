import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Sent, stillRefused, turnedAway } from "./refused.ts";

const MB = 1024 * 1024;
const URL = "https://example.com/r.git";
const file = (path: string, mb: number, oid = "0".repeat(40)): Sent => ({ path, oid, size: mb * MB });

describe("what a server does not take for its size", () => {
  it("finds the file that GitHub names, and not the one that it only gives advice on", () => {
    const said =
      "remote: warning: File b.bin is 60.00 MB; this is larger than GitHub's recommended maximum file size of 50.00 MB remote: error: Trace: 1f2e remote: error: See https://gh.io/lfs for more information. remote: error: File a.bin is 120.00 MB; this exceeds GitHub's file size limit of 100.00 MB remote: error: GH001: Large files detected. You may want to try Git Large File Storage - https://git-lfs.github.com.";
    assert.equal(turnedAway(said, [file("a.bin", 120), file("b.bin", 60), file("bin", 1)], URL, 5)?.size, 120 * MB);
  });

  it("finds the file that is named by its id, and takes the smallest of several", () => {
    const said = `GitLab: You are attempting to check in one or more blobs which exceed the 100MiB limit: - ${"a".repeat(40)} (120 MiB) - ${"b".repeat(40)} (110 MiB)`;
    assert.equal(turnedAway(said, [file("x", 120, "a".repeat(40)), file("y", 110, "b".repeat(40)), file("z", 99)], URL, 5)?.size, 110 * MB);
  });

  it("takes the largest where none is named", () => {
    assert.equal(turnedAway("a file is too large", [file("x", 50), file("y", 48), file("z", 9)], URL, 5)?.size, 48 * MB);
  });

  it("sends half as much at once where all of it was too much, and then finds the file", () => {
    const said = "fatal: pack exceeds maximum allowed size (2.00 GiB)";
    const first = turnedAway(said, [file("x", 60), file("y", 40)], URL, 5)!;
    assert.deepEqual([first.atOnce, first.size], [50 * MB, undefined]);
    assert.equal(turnedAway("HTTP 413", [file("x", 60)], URL, 5, first)?.size, 60 * MB);
  });

  it("is not about what a server says of other things", () => {
    for (const said of ["pre-receive hook declined", "protected branch hook declined", "GH013: Repository rule violations found", "a limit of nothing", "denied to user"]) {
      assert.equal(turnedAway(said, [file("a.bin", 120)], URL, 5), null, said);
    }
  });

  it("holds for a while, and for that server only", () => {
    const refused = { url: URL, size: 5, said: "", at: 1000 };
    assert.equal(stillRefused(refused, URL, 2000), refused);
    assert.equal(stillRefused(refused, `${URL}2`, 2000), undefined);
    assert.equal(stillRefused(refused, URL, 1000 + 31 * 24 * 60 * 60_000), undefined);
  });
});
