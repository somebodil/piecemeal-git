import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { isGit } from "../../tests/server.ts";
import { decode, encode } from "./bytes.ts";
import { addToBlock, BLOCK_END, BLOCK_START, blockPaths, escapePattern, mergeIgnore, takeFromBlock, verdict } from "./ignore.ts";

/**
 * Reads a `.gitignore` the way git does: the last line that matches decides,
 * and what is inside an ignored folder cannot be brought back.
 */
function matcher(gitignore: string): (path: string, isDir: boolean) => boolean {
  const decide = verdict(gitignore);
  return (path, isDir) => {
    for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
      if (decide(path.slice(0, slash), true) === true) {
        return true;
      }
    }
    return decide(path, isDir) === true;
  };
}

describe("escapePattern", () => {
  it("matches the one path, also when its name has characters that mean something", () => {
    const names = ["a.mp4", "Attachments/[Level 2] Data*.zip", "영상/첫 번째?.mov", "#tag.md", "!x", "end ", "back\\slash.md", "a]b.md"];
    for (const name of names) {
      const ignores = matcher(`${escapePattern(name)}\n`);
      assert.equal(ignores(name, false), true, name);
      assert.equal(ignores(`sub/${name}`, false), false, name);
      assert.equal(ignores(`${name}x`, false), false, name);
    }
  });
});

describe("addToBlock", () => {
  it("starts a part of its own at the end and leaves the rest alone", () => {
    const text = addToBlock("node_modules/\n*.tmp", ["big.mp4"]);
    assert.equal(text, `node_modules/\n*.tmp\n\n${BLOCK_START}\n/big.mp4\n${BLOCK_END}\n`);
  });

  it("adds to the part that is there, once", () => {
    const first = addToBlock("", ["a.bin"]);
    const second = addToBlock(first, ["a.bin", "b.bin"]);
    assert.equal(second, `${BLOCK_START}\n/a.bin\n/b.bin\n${BLOCK_END}\n`);
    assert.equal(addToBlock(second, ["b.bin"]), second);
  });

  it("keeps what follows the part", () => {
    const text = addToBlock(`${BLOCK_START}\n/a.bin\n${BLOCK_END}\nlater/\n`, ["b.bin"]);
    assert.equal(text, `${BLOCK_START}\n/a.bin\n/b.bin\n${BLOCK_END}\nlater/\n`);
  });
});

describe("verdict", () => {
  it("takes a line that can match nothing for none", () => {
    assert.equal(matcher("[z-a].md\n*.tmp\n")("x.tmp", false), true);
    assert.equal(matcher("[z-a].md\n")("z.md", false), false);
  });

  // `git check-ignore` before 2.26 also names a file that a rule takes back in
  it("decides as git does", { skip: !isGit(26) }, () => {
    const gitignore = [
      "# a comment",
      "*.tmp",
      "!keep.tmp",
      "build/",
      "/top.md",
      "docs/*.pdf",
      "**/cache",
      "logs/**",
      "a/**/z.md",
      "[Dd]raft?.md",
      "note[!0-9].md",
      "\\#literal",
      "trailing   ",
      "[[:digit:]][[:upper:]x].md",
      "esc[a\\]].md",
      "run[z-ab-c].md",
      "one[!a]two",
      "never[closed",
      "backslash\\",
      ".obsidian/workspace*",
      "!build/kept.md",
      "",
    ].join("\n");
    const paths = [
      "x.tmp", "sub/x.tmp", "keep.tmp", "sub/keep.tmp", "build", "build/out.js", "build/kept.md", "src/build",
      "top.md", "sub/top.md", "docs/a.pdf", "docs/sub/a.pdf", "x/docs/a.pdf", "cache", "a/b/cache", "a/cache/file",
      "logs/x", "logs/a/b", "logs", "a/z.md", "a/b/c/z.md", "b/a/z.md", "Draft1.md", "draftx.md", "drafts/x.md",
      "noteA.md", "note1.md", "#literal", "trailing", "trailing   ", ".obsidian/workspace.json", ".obsidian/app.json",
      "한글.tmp", "폴더/한글.md", "1A.md", "1x.md", "1a.md", "esca.md", "esc].md", "escb.md", "runb.md", "rund.md",
      "onebtwo", "one/two", "never[closed", "neverc", "backslash", "backslash\\",
    ];
    const dir = mkdtempSync(path.join(tmpdir(), "piecemeal-ignore-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      // Git on a Mac and on Windows does not tell capital letters from small ones
      execFileSync("git", ["config", "core.ignorecase", "false"], { cwd: dir });
      writeFileSync(path.join(dir, ".gitignore"), gitignore);
      const ignores = matcher(gitignore);
      for (const candidate of paths) {
        for (const isDir of [false, true]) {
          let git = true;
          try {
            execFileSync("git", ["check-ignore", "-q", "--no-index", isDir ? `${candidate}/` : candidate], { cwd: dir });
          } catch {
            git = false;
          }
          assert.equal(ignores(candidate, isDir), git, `${candidate}${isDir ? "/" : ""}`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the part of .gitignore that the plugin keeps", () => {
  const with_ = (...paths: string[]): string => addToBlock("*.tmp\n", paths);
  const merge = (base: string, ours: string, theirs: string): string | null => {
    const merged = mergeIgnore(encode(base), encode(ours), encode(theirs));
    return merged === null ? null : decode(merged);
  };

  it("tells its paths, and gives them back one by one", () => {
    const names = ["a [1].mp4", "한글 *.mov", "back\\slash", "blank "];
    assert.deepEqual(blockPaths(with_(...names)), names);
    assert.equal(takeFromBlock(with_(...names), names.slice(1)), with_(names[0]));
    assert.equal(takeFromBlock(with_(...names), names), "*.tmp\n");
    assert.equal(takeFromBlock(addToBlock("", ["a"]), ["a"]), "");
    assert.equal(takeFromBlock("/a\n", ["a"]), "/a\n");
    assert.equal(takeFromBlock(`${with_("a")}after\n`, ["a"]), "*.tmp\nafter\n");
  });

  it("leaves a line alone that a person wrote into it", () => {
    const text = with_("a").replace("/a\n", "/a\n*.iso\n# mine\n");
    assert.deepEqual(blockPaths(text), ["a"]);
    assert.match(takeFromBlock(text, ["a"]), /\*\.iso\n# mine\n/);
  });

  it("is put together where one side adds to it and the other takes out", () => {
    assert.equal(merge(with_("a"), with_(), with_("a", "b")), with_("b"));
    assert.equal(merge(with_("a"), "*.tmp\n", with_("a", "b")), with_("b"));
    assert.equal(merge(with_("a"), "*.tmp\n", with_("a")), "*.tmp\n");
    assert.equal(merge("*.tmp\n", with_("a"), with_("b")), with_("a", "b"));
    assert.equal(merge(with_("a"), with_("a", "b"), with_("a", "c").replace("*.tmp", "*.bak")), with_("a", "b", "c").replace("*.tmp", "*.bak"));
    assert.equal(merge(with_("a"), with_("a").replace("*.tmp", "1"), with_("a").replace("*.tmp", "2")), null);
  });
});
