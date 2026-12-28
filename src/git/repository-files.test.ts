import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { Computer } from "../../tests/computer.ts";
import { isGit } from "../../tests/server.ts";
import { agree, commit, isBlind, LINES, send, server, there, world } from "../../tests/world.ts";
import { diskOf } from "../platform/disk.ts";

test("a file that .gitignore leaves out here and the repository has is not written over", async () => {
  const w = await world({ "a.md": "a\n", ".gitignore": "x.md\nsame.md\n" });
  await w.a.write("x.md", "mine\n");
  await w.a.write("same.md", "same\n");
  await w.b.write("x.md", "theirs\n");
  await w.b.write("same.md", "same\n");
  w.b.git("add", "-f", "x.md", "same.md");
  send(w.b);
  assert.deepEqual((await w.sync()).conflicts, ["x.md"]);
  assert.equal(await w.a.read("x.md"), "mine\n");
  await (await w.a.repository()).resolve(new Map([["x.md", "theirs"]]));
  await w.sync();
  assert.deepEqual(await w.a.trashed(), ["mine\n"]);
  await agree(w);
});

test("an empty folder makes way for a file, and one that holds something ignored does not", async () => {
  const w = await world({ "a.md": "a\n", ".gitignore": "*.tmp\n", "f/x.md": "x\n", "g/x.md": "x\n" });
  await w.a.write("g/keep.tmp", "precious");
  await w.b.fs.remove("f/x.md");
  await w.b.fs.removeDir("f");
  await w.b.write("f", "a file\n");
  await w.b.fs.remove("g/x.md");
  await w.b.fs.removeDir("g");
  await w.b.write("g", "a file\n");
  send(w.b);
  // Git knows nothing of folders without a file
  mkdirSync(path.join(w.a.dir, "f/empty/deeper"), { recursive: true });
  mkdirSync(path.join(w.a.dir, "g/empty"));
  const result = await w.sync();
  assert.equal(await w.a.read("f"), "a file\n");
  assert.equal(await w.a.read("g/keep.tmp"), "precious");
  assert.equal(existsSync(path.join(w.a.dir, "g/empty")), true);
  assert.deepEqual(result.busy, ["g"]);
});

test("a name that is a file on one side and a folder on the other is kept on both", async () => {
  const w = await world();
  await w.a.write("n", "a file here\n");
  await w.a.write("m/x.md", "a folder here\n");
  await w.b.write("n/y.md", "a folder there\n");
  await w.b.write("m", "a file there\n");
  send(w.b);
  const result = await w.sync({ now: () => new Date(2026, 10, 22, 9, 15) });
  assert.deepEqual(result.clashes, [
    { path: "m", copy: "m (conflict 2026-11-22 0915)" },
    { path: "n/y.md", copy: "n (conflict 2026-11-22 0915)/y.md" },
  ]);
  assert.equal(await w.a.read("n"), "a file here\n");
  assert.equal(await w.a.read("n (conflict 2026-11-22 0915)/y.md"), "a folder there\n");
  await agree(w);
});

test("line breaks, filters and links are as git has them, by the rules that come with the files", async () => {
  const w = await world({ "a.md": "a\nb\n", "b.md": "b\n" });
  w.a.git("config", "core.autocrlf", "true");
  await w.a.write("a.md", "a\r\nb\r\nc\r\n");
  await w.b.write("new.md", "1\n2\n");
  await w.b.write(".gitattributes", "*.unix text eol=lf\n*.dos text eol=crlf\n*.up -text filter=up\n");
  await w.b.write("x.unix", "1\n");
  await w.b.write("x.dos", "1\r\n");
  await w.b.write("x.up", "text\n");
  if (process.platform !== "win32") {
    symlinkSync("a.md", path.join(w.b.dir, "link"));
    await w.b.write("run.sh", "#!/bin/sh\n");
    chmodSync(path.join(w.b.dir, "run.sh"), 0o755);
  }
  send(w.b);
  w.a.git("config", "filter.up.smudge", "tr a-z A-Z");
  w.a.git("config", "filter.up.clean", "tr A-Z a-z");
  await w.sync();
  assert.equal(await w.a.read("new.md"), "1\r\n2\r\n");
  assert.equal(await w.a.read("x.unix"), "1\n");
  assert.equal(await w.a.read("x.dos"), "1\r\n");
  assert.equal(await w.a.read("x.up"), "TEXT\n");
  assert.equal(w.a.git("show", "HEAD:a.md"), "a\nb\nc");
  if (process.platform !== "win32") {
    assert.equal(await w.a.fs.links.read("link"), "a.md");
    assert.match(w.a.git("ls-files", "-s", "run.sh"), /^100755/);
  }
  assert.equal(w.a.git("status", "--porcelain"), "");
  // What is compared is what the vault would hold
  const repository = await w.a.repository();
  await w.a.write("new.md", "1\r\n2\r\n3\r\n");
  const [change] = (await repository.localChanges()).changes;
  assert.equal(new TextDecoder().decode(await repository.content("new.md", change.before!.oid)), "1\r\n2\r\n");
});

test("a link takes the place of a file, and a file that of a link, without writing through it", { skip: process.platform === "win32" }, async () => {
  const w = await world({ "a.md": "a\n", "b.md": "b\n" });
  symlinkSync("a.md", path.join(w.a.dir, "l"));
  await w.sync();
  w.b.git("pull", "-q");
  rmSync(path.join(w.b.dir, "l"));
  await w.b.write("l", "a file now\n");
  rmSync(path.join(w.b.dir, "b.md"));
  symlinkSync("a.md", path.join(w.b.dir, "b.md"));
  send(w.b);
  await w.sync();
  assert.equal(await w.a.read("a.md"), "a\n");
  await agree(w);
});

test("a folder that is a link is not written through", { skip: process.platform === "win32" }, async () => {
  const w = await world({ "a.md": "a\n", ".gitignore": "out\n" });
  const outside = path.join(server.root, `${w.name}-outside`);
  mkdirSync(outside);
  symlinkSync(outside, path.join(w.a.dir, "out"));
  await w.b.write("out/x.md", "x\n");
  w.b.git("add", "-f", "out/x.md");
  send(w.b);
  assert.deepEqual((await w.sync()).busy, ["out/x.md"]);
  assert.equal(existsSync(path.join(outside, "x.md")), false);
});

test("names of all kinds go both ways", async () => {
  const names = ["한글 노트.md", "é.md", " lead.md", "quote'd.md", "#tag [x].md", "-dash.md", "日本/深い/フォルダ.md", ...(process.platform === "win32" ? [] : ['dq"x.md', "new\nline.md", "tab\there.md", "back\\slash.md", "a:b.md", "star*.md"])];
  const w = await world();
  for (const name of names) {
    await w.a.write(name, `${name}\n`);
  }
  assert.deepEqual((await w.sync()).uploaded.sort(), [...names].sort());
  await agree(w);
  w.b.git("pull", "-q");
  for (const name of names) {
    await w.b.write(name, `changed ${name}\n`);
  }
  send(w.b);
  assert.equal((await w.sync()).downloaded.length, names.length);
  await agree(w);
  for (const name of names) {
    await w.b.fs.remove(name);
  }
  send(w.b);
  assert.equal((await w.sync()).deletedHere.length, names.length);
  await agree(w);
});

test("a name that only changes its capital letters is a change of name, both ways", { skip: !isBlind }, async () => {
  const w = await world({ "Note.md": "n\n", "Dir/a.md": "a\n", "Dir/b.md": "b\n", "other.md": "o\n" });
  await w.a.fs.rename("Note.md", "note.md");
  await w.a.fs.rename("Dir", "dir");
  await w.a.write("dir/b.md", "b changed\n");
  await w.sync();
  assert.deepEqual(w.a.git("ls-tree", "-r", "--name-only", "HEAD").split("\n"), ["dir/a.md", "dir/b.md", "note.md", "other.md"]);
  await agree(w);
  server.commit(w.name, { "note.md": null, "NOTE.md": "n2\n", "dir/a.md": null, "dir/b.md": null, "DIR/a.md": "a\n", "DIR/b.md": "b changed\n" }, "names");
  await w.sync();
  assert.deepEqual([...(await w.a.files()).keys()], ["DIR/a.md", "DIR/b.md", "NOTE.md", "other.md"]);
  await agree(w);
  const again = await w.sync();
  assert.equal(again.uploaded.length + again.downloaded.length, 0);
});

test("two files that differ in capital letters only: the one that the disk has is synced, and the other stays there", { skip: !isBlind }, async () => {
  const w = await world({ "Note.md": "upper\n" });
  server.commit(w.name, { "note.md": "lower\n" }, "twin");
  const result = await w.sync();
  assert.deepEqual(result.sameName, ["note.md"]);
  await w.a.write("Note.md", "upper changed\n");
  const next = await w.sync();
  assert.deepEqual([next.sameName, next.uploaded], [[], ["Note.md"]]);
  assert.equal(server.git(`${w.name}.git`, "show", "main:note.md"), "lower");
  assert.equal(server.git(`${w.name}.git`, "show", "main:Note.md"), "upper changed");
  // The other one changes there, and nothing happens here
  server.commit(w.name, { "note.md": "lower 2\n" }, "twin");
  await w.sync();
  assert.equal(await w.a.read("Note.md"), "upper changed\n");
  assert.equal(server.git(`${w.name}.git`, "show", "main:note.md"), "lower 2");
});

test("a name that the repository spells in parts stays as it is", { skip: process.platform !== "darwin" }, async () => {
  const apart = "한글.md".normalize("NFD");
  const w = await world();
  server.commit(w.name, { [apart]: "1\n" }, "in parts");
  await w.sync();
  assert.equal((await w.sync()).uploaded.length, 0);
  await w.a.write("한글.md", "2\n");
  assert.equal((await w.sync()).uploaded.length, 1);
  assert.equal(server.git(`${w.name}.git`, "-c", "core.quotepath=false", "ls-tree", "-r", "--name-only", "main").split("\n").filter((name) => name.normalize("NFC") === "한글.md").length, 1);
});

test("a repository inside the vault, tracked or not, is left alone", async () => {
  const w = await world();
  const inner = new Computer(path.join(w.a.dir, "inner"));
  mkdirSync(inner.dir);
  inner.git("init", "-q");
  await inner.write("x.md", "x\n");
  assert.equal((await w.sync()).uploaded.length, 0);
  inner.git("add", "-A");
  inner.git("-c", "user.name=x", "-c", "user.email=x@y", "commit", "-qm", "x");
  w.a.git("-c", "advice.addEmbeddedRepo=false", "add", "inner");
  commit(w.a, "a submodule");
  await inner.write("x.md", "y\n");
  inner.git("-c", "user.name=x", "-c", "user.email=x@y", "commit", "-qam", "y");
  await w.a.write("a.md", "changed\n");
  assert.deepEqual((await w.sync()).uploaded.sort(), ["a.md", "inner"]);
  assert.equal(w.a.git("status", "--porcelain", "--ignore-submodules=all"), "");
  assert.equal(await inner.read("x.md"), "y\n");
});

test("a worktree and a submodule are vaults like any other", async () => {
  const w = await world();
  const tree = new Computer(path.join(server.root, `${w.name}-tree`));
  w.a.git("worktree", "add", "-q", "-b", "side", tree.dir, "origin/main");
  await tree.write("a.md", "in the worktree\n");
  await (await tree.repository()).sync();
  assert.equal(tree.git("status", "--porcelain"), "");
  assert.equal(w.a.git("status", "--porcelain"), "");
  assert.equal(server.git(`${w.name}.git`, "show", "main:a.md"), "in the worktree");
  await w.sync();
  await agree(w);

  const outer = await world({ "o.md": "o\n" });
  outer.a.git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", path.join(server.root, `${w.name}.git`), "vault");
  const sub = new Computer(path.join(outer.a.dir, "vault"));
  sub.git("config", "user.name", "s");
  sub.git("config", "user.email", "s@example.com");
  await sub.write("a.md", "in the submodule\n");
  await (await sub.repository()).sync();
  assert.equal(server.git(`${w.name}.git`, "show", "main:a.md"), "in the submodule");
});

test("files that git was told not to look at stay as they are", async () => {
  const w = await world({ "a.md": "a\n", "s.json": "{}\n", "t.json": "{}\n" });
  w.a.git("update-index", "--skip-worktree", "s.json");
  w.a.git("update-index", "--assume-unchanged", "t.json");
  await w.a.write("s.json", "local\n");
  await w.a.write("t.json", "local\n");
  await w.b.write("s.json", '{"new":1}\n');
  await w.b.write("t.json", '{"new":1}\n');
  send(w.b);
  await w.a.write("a.md", "x\n");
  const result = await w.sync();
  assert.deepEqual([result.uploaded, result.downloaded], [["a.md"], []]);
  assert.equal(await w.a.read("s.json"), "local\n");
  assert.equal(await w.a.read("t.json"), "local\n");
  assert.equal(w.a.git("ls-files", "-v", "s.json", "t.json"), "S s.json\nh t.json");
  assert.equal(server.git(`${w.name}.git`, "show", "main:s.json"), '{"new":1}');
});

test("what a device keeps for itself is not sent, also where the repository tracks it", async () => {
  const w = await world({ "a.md": "a\n", ".obsidian/workspace.json": "1" });
  await w.a.write(".obsidian/workspace.json", "2");
  assert.equal((await w.sync()).uploaded.length, 0);
  await w.b.write(".obsidian/workspace.json", "3");
  await w.b.write("a.md", "b\n");
  send(w.b);
  assert.deepEqual((await w.sync()).downloaded, ["a.md"]);
  assert.equal(await w.a.read(".obsidian/workspace.json"), "2");
  assert.equal((await w.sync()).conflicts.length, 0);
});

test("a file that is only noted to be added is not sent where the device keeps it for itself", async () => {
  const w = await world();
  await w.a.write(".obsidian/workspace.json", "local");
  w.a.git("add", "-N", ".obsidian/workspace.json");
  await w.a.write("a.md", "x\n");
  assert.deepEqual((await w.sync()).uploaded, ["a.md"]);
  assert.doesNotMatch(there(w, "ls-tree -r --name-only main"), /workspace/);
  assert.equal(await w.a.read(".obsidian/workspace.json"), "local");
});

test("a link comes as one also where the folder of git is on another disk", { skip: process.platform === "win32" }, async () => {
  const w = await world();
  const outside = path.join(server.root, `${w.name}-outside`);
  writeFileSync(outside, "of somebody else\n");
  symlinkSync(outside, path.join(w.b.dir, "l"));
  send(w.b);
  const inGit = (p: string): boolean => p.includes("/.git/");
  const across =
    (job: (from: string, to: string) => Promise<void>) =>
    async (from: string, to: string): Promise<void> => {
      if (inGit(from) !== inGit(to)) {
        throw Object.assign(new Error("on another disk"), { code: "EXDEV" });
      }
      return job(from, to);
    };
  const disk = diskOf({ ...fsp, rename: across(fsp.rename), link: across(fsp.link) } as typeof fsp);
  await w.sync({ disk });
  assert.equal(await w.a.fs.links.read("l"), outside);
  assert.deepEqual((await w.sync({ disk })).uploaded, []);
  assert.equal(there(w, "show main:l"), outside);
  await agree(w);
});

test("changes under a folder that became a link are taken back without a look into where it leads", { skip: process.platform === "win32" }, async () => {
  const w = await world();
  const outside = path.join(server.root, `${w.name}-outside`);
  await w.a.fs.rename("d", "moved");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "b.md"), "of somebody else\n");
  symlinkSync(outside, path.join(w.a.dir, "d"));
  const repository = await w.a.repository();
  await repository.revert((await repository.localChanges()).changes);
  assert.equal(readFileSync(path.join(outside, "b.md"), "utf8"), "of somebody else\n");
  assert.equal(await w.a.read("d/b.md"), "b\n");
  // The link is in no commit, and is kept
  assert.equal(w.a.git("status", "--porcelain"), "?? .trash/");
});

test("a file that became a folder is taken back, and what was in it can be had back", async () => {
  const w = await world();
  await w.a.fs.remove("a.md");
  await w.a.write("a.md/x.md", "deep\n");
  const repository = await w.a.repository();
  await repository.revert((await repository.localChanges()).changes);
  assert.equal(await w.a.read("a.md"), LINES);
  assert.deepEqual(await w.a.trashed(), ["deep\n"]);
  assert.equal(w.a.git("status", "--porcelain"), "");
});

test("a file that cannot be written holds up only itself", { skip: process.platform !== "darwin" }, async () => {
  const w = await world({ "a.md": "a\n", "l.md": "l\n", "z.md": "z\n" });
  const locked = path.join(w.a.dir, "l.md");
  execFileSync("chflags", ["uchg", locked]);
  try {
    await w.b.write("l.md", "l2\n");
    await w.b.write("z.md", "z2\n");
    send(w.b);
    for (const text of ["a2\n", "a3\n"]) {
      await w.a.write("a.md", text);
      const result = await w.sync();
      assert.deepEqual([result.busy, result.conflicts], [["l.md"], []]);
      assert.equal(`${there(w, "show main:a.md")}\n`, text);
      assert.equal(await w.a.read("z.md"), "z2\n");
    }
  } finally {
    execFileSync("chflags", ["nouchg", locked]);
  }
  await w.sync();
  assert.equal(await w.a.read("l.md"), "l2\n");
  await agree(w);
});

test("a name that is not in UTF-8 stops the sync, which says why, and all stays as it is", async () => {
  const w = await world();
  const git = (input: string | Buffer, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.com", ...args], { cwd: path.join(server.root, `${w.name}.git`), input, encoding: "utf8" }).trim();
  const oid = git("x\n", "hash-object", "-w", "--stdin");
  const tree = git(Buffer.from(`100644 blob ${oid}\tcaf\u00e9.md\0`, "latin1"), "mktree", "-z");
  git("", "update-ref", "refs/heads/main", git("", "commit-tree", tree, "-p", "main", "-m", "latin"));
  await w.a.write("a.md", "x\n");
  await assert.rejects(w.sync(), /UTF-8/);
  assert.equal(await w.a.read("a.md"), "x\n");
  assert.equal(w.a.git("status", "--porcelain"), " M a.md");
});

test("a repository that keeps its branches in one table syncs", { skip: !isGit(46) }, async () => {
  const w = await world();
  w.a.git("refs", "migrate", "--ref-format=reftable");
  await w.b.write("a.md", "b\n");
  send(w.b);
  await w.sync();
  assert.equal(await w.a.read("a.md"), "b\n");
  await agree(w);
});

const inParts = "한글".normalize("NFD");
const inOnePiece = "한글".normalize("NFC");
for (const [from, to] of [
  [inParts, inOnePiece],
  [inOnePiece, inParts],
] as const) {
  const how = from === inParts ? "from parts to one piece" : "from one piece to parts";
  test(`a name that the repository spells otherwise, ${how}, is the same file, and what was changed in it here is put together`, async () => {
    const w = await world({ "z.md": "z\n", [`${from}.md`]: LINES, [`${from}/a.md`]: LINES });
    await w.a.write(`${process.platform === "darwin" ? inOnePiece : from}.md`, LINES.replace("one", "mine"));
    server.commit(w.name, { [`${from}.md`]: null, [`${from}/a.md`]: null, [`${to}.md`]: LINES.replace("nine", "NINE"), [`${to}/a.md`]: LINES }, "spelled otherwise");
    await w.sync();
    if (!isGit(38)) {
      // An older git does not follow a name that changed: both versions are in the repository
      const oids = there(w, "ls-tree -r main").split("\n").map((line) => line.split(/\s/)[2]);
      const texts = oids.map((oid) => there(w, `cat-file blob ${oid}`)).join("");
      assert.match(texts, /mine/);
      assert.match(texts, /NINE/);
      return;
    }
    const again = await w.sync();
    assert.deepEqual([again.deletedThere, again.deletedHere, again.conflicts], [[], [], []]);
    const texts = [...(await w.a.files()).values()].join("");
    assert.match(texts, /mine/);
    assert.match(texts, /NINE/);
    if (process.platform === "darwin") {
      assert.equal(await w.a.read(`${inOnePiece}.md`), LINES.replace("one", "mine").replace("nine", "NINE"));
      assert.equal(await w.a.read(`${inOnePiece}/a.md`), LINES);
      assert.equal(there(w, "ls-tree -r --name-only main").split("\n").length, 3);
    }
  });
}
