import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { agree, commit, LINES, send, world } from "../../tests/world.ts";
import { type Plan } from "./sync.ts";

test("what changed on one side goes to the other, and the history stays a line", async () => {
  const w = await world();
  await w.a.write("a.md", LINES.replace("one", "ONE"));
  await w.a.write("새 노트.md", "안녕\n");
  await w.a.fs.remove("d/b.md");
  await w.b.write("c.md", "c\n");
  send(w.b);
  const result = await w.sync();
  assert.deepEqual(result.uploaded.sort(), ["a.md", "새 노트.md"]);
  assert.deepEqual(result.deletedThere, ["d/b.md"]);
  assert.deepEqual(result.downloaded, ["c.md"]);
  assert.equal(result.commit, w.a.git("rev-parse", "HEAD"));
  assert.equal(w.a.git("rev-list", "--count", "--merges", "HEAD"), "0");
  assert.equal(w.a.git("log", "-1", "--format=%an <%ae> %s"), `${path.basename(w.a.dir)} <${path.basename(w.a.dir)}@example.com> Sync from a computer`);
  assert.equal(result.versions.get("a.md")!.afterSize, LINES.length);
  assert.equal(existsSync(path.join(w.a.dir, ".piecemeal")), false);
  await agree(w);
  const again = await w.sync();
  assert.equal(again.uploaded.length + again.downloaded.length + again.deletedHere.length, 0);
  assert.equal(again.commit, result.commit);
});

test("a removal of the other side goes where a person can get it back, with the folder that is empty then", async () => {
  const w = await world();
  await w.b.fs.remove("d/b.md");
  send(w.b);
  assert.deepEqual((await w.sync()).deletedHere, ["d/b.md"]);
  assert.equal(existsSync(path.join(w.a.dir, "d")), false);
  assert.deepEqual(await w.a.trashed(), ["b\n"]);
  await agree(w);
});

test("other lines of the same text are put together", async () => {
  const w = await world();
  await w.a.write("a.md", LINES.replace("one", "ONE"));
  await w.b.write("a.md", LINES.replace("nine", "NINE"));
  send(w.b);
  const result = await w.sync();
  assert.deepEqual(result.merged, ["a.md"]);
  assert.equal(await w.a.read("a.md"), LINES.replace("one", "ONE").replace("nine", "NINE"));
  assert.equal(w.a.git("rev-list", "--count", "--merges", "HEAD"), "0");
  await agree(w);
});

for (const choice of ["theirs", "mine", "both"] as const) {
  test(`the same line stops the sync and leaves all as it is, until a person takes ${choice}`, async () => {
    const w = await world();
    await w.a.write("a.md", LINES.replace("one", "mine"));
    await w.a.write("other.md", "waits\n");
    await w.b.write("a.md", LINES.replace("one", "theirs"));
    await w.b.write("c.md", "c\n");
    send(w.b);
    const before = await w.a.files();
    const head = w.a.git("rev-parse", "HEAD");
    const index = w.a.git("ls-files", "-s");
    const there = w.a.git("ls-remote", "origin");
    for (let i = 0; i < 2; i++) {
      assert.deepEqual((await w.sync()).conflicts, ["a.md"]);
      assert.deepEqual(await w.a.files(), before);
      assert.equal(w.a.git("rev-parse", "HEAD"), head);
      assert.equal(w.a.git("ls-files", "-s"), index);
      assert.equal(w.a.git("ls-remote", "origin"), there);
      assert.equal(existsSync(path.join(w.a.dir, ".git/MERGE_HEAD")), false);
    }
    const repository = await w.a.repository();
    const [conflict] = await repository.conflicts();
    assert.equal(conflict.path, "a.md");
    assert.equal(conflict.theirsSize, LINES.length + 3);
    assert.equal(new TextDecoder().decode(await repository.content("a.md", conflict.theirs.oid)), LINES.replace("one", "theirs"));
    await repository.resolve(new Map([["a.md", choice === "both" ? new TextEncoder().encode(LINES.replace("one", "both")) : choice]]));
    assert.deepEqual(await repository.conflicts(), []);
    const result = await w.sync();
    assert.deepEqual(result.conflicts, []);
    assert.equal(await w.a.read("a.md"), LINES.replace("one", choice));
    assert.deepEqual(await w.a.trashed(), choice === "mine" ? [] : [LINES.replace("one", "mine")]);
    assert.equal(await w.a.read("c.md"), "c\n");
    await agree(w);
  });
}

test("a file that was settled stops the sync again where the repository changed the same line once more", async () => {
  const w = await world();
  await w.a.write("a.md", LINES.replace("one", "mine"));
  await w.b.write("a.md", LINES.replace("one", "theirs"));
  send(w.b);
  await w.sync();
  await (await w.a.repository()).resolve(new Map([["a.md", "mine"]]));
  await w.b.write("a.md", LINES.replace("one", "theirs again"));
  send(w.b);
  assert.deepEqual((await w.sync()).conflicts, ["a.md"]);
  await (await w.a.repository()).resolve(new Map([["a.md", "mine"]]));
  // Another line this time: put together
  await w.b.write("a.md", LINES.replace("one", "theirs again").replace("nine", "NINE"));
  send(w.b);
  assert.deepEqual((await w.sync()).merged, ["a.md"]);
  assert.equal(await w.a.read("a.md"), LINES.replace("one", "mine").replace("nine", "NINE"));
  await agree(w);
});

test("a person can settle a file with git, or by hand", async () => {
  const w = await world();
  await w.a.write("a.md", LINES.replace("one", "mine"));
  await w.b.write("a.md", LINES.replace("one", "theirs"));
  send(w.b);
  await w.sync();
  commit(w.a);
  assert.throws(() => w.a.git("merge", "-q", "origin/main"));
  await assert.rejects(w.sync(), /in the middle of a merge/);
  await w.a.write("a.md", LINES.replace("one", "by hand"));
  commit(w.a);
  assert.deepEqual(await (await w.a.repository()).conflicts(), []);
  assert.deepEqual((await w.sync()).conflicts, []);
  await agree({ ...w });

  w.b.git("pull", "-q");
  await w.b.write("a.md", LINES.replace("one", "theirs"));
  send(w.b);
  await w.a.write("a.md", LINES.replace("one", "mine"));
  assert.deepEqual((await w.sync()).conflicts, ["a.md"]);
  await w.a.write("a.md", LINES.replace("one", "theirs"));
  assert.deepEqual((await w.sync()).conflicts, []);
  await agree(w);
});

test("files that are no text, and all files where putting together is off, wait for a person", async () => {
  const w = await world({ "a.bin": "\0a", "a.md": LINES });
  await w.a.write("a.bin", "\0b");
  await w.b.write("a.bin", "\0c");
  await w.a.write("a.md", LINES.replace("one", "ONE"));
  await w.b.write("a.md", LINES.replace("nine", "NINE"));
  send(w.b);
  assert.deepEqual((await w.sync()).conflicts, ["a.bin"]);
  assert.deepEqual((await w.sync({ mergeText: false })).conflicts, ["a.bin", "a.md"]);
});

test("a change wins over a removal, whichever side made it", async () => {
  const w = await world({ "a.md": LINES, "b.md": LINES + "b\n", "c.md": "c" });
  await w.a.write("a.md", "changed here\n");
  await w.a.fs.remove("b.md");
  await w.b.fs.remove("a.md");
  await w.b.write("b.md", "changed there\n");
  send(w.b);
  const result = await w.sync();
  assert.deepEqual([result.uploaded, result.downloaded], [["a.md"], ["b.md"]]);
  await agree(w);
  assert.equal(await w.a.read("a.md"), "changed here\n");
  assert.equal(await w.a.read("b.md"), "changed there\n");
});

test("a file that got another name there keeps what was changed here", async () => {
  const w = await world();
  await w.a.write("a.md", LINES.replace("one", "ONE"));
  w.b.git("mv", "a.md", "moved.md");
  send(w.b);
  const result = await w.sync();
  if (w.a.git("--version") >= "git version 2.38") {
    assert.equal(await w.a.read("a.md"), null);
    assert.equal(await w.a.read("moved.md"), LINES.replace("one", "ONE"));
    assert.deepEqual(result.merged, ["moved.md"]);
  }
  await agree(w);
});

test("commits of the person that were not sent are merged, and never made anew", async () => {
  const w = await world();
  await w.a.write("mine.md", "mine\n");
  commit(w.a, "my commit");
  const mine = w.a.git("rev-parse", "HEAD");
  await w.a.write("later.md", "not committed\n");
  await w.b.write("c.md", "c\n");
  send(w.b);
  const theirs = w.b.git("rev-parse", "HEAD");
  const result = await w.sync();
  assert.deepEqual(result.uploaded.sort(), ["later.md", "mine.md"]);
  w.a.git("merge-base", "--is-ancestor", mine, "HEAD");
  w.a.git("merge-base", "--is-ancestor", theirs, "HEAD");
  assert.equal(w.a.git("rev-list", "--count", "--merges", "HEAD"), "1");
  await agree(w);
  // Without anything new there, they go as they are
  await w.a.write("mine.md", "more\n");
  commit(w.a, "my second commit");
  const second = w.a.git("rev-parse", "HEAD");
  await w.sync();
  assert.equal(w.a.git("rev-parse", "HEAD"), second);
  await agree(w);
});

test("what is staged beside other changes is asked about, and becomes a commit of its own", async () => {
  const w = await world();
  await w.a.write("a.md", "staged\n");
  w.a.git("add", "a.md");
  await w.a.write("a.md", "staged and more\n");
  await w.a.write("new.md", "not staged\n");
  const before = [w.a.git("status", "--porcelain"), w.a.git("ls-files", "-s"), w.a.git("rev-parse", "HEAD")];
  let plan: Plan | null = null;
  await assert.rejects(w.sync({ confirm: (asked) => Promise.resolve(((plan = asked), false)) }), /stopped before it changed anything/);
  assert.deepEqual(plan!.staged, ["a.md"]);
  assert.deepEqual([w.a.git("status", "--porcelain"), w.a.git("ls-files", "-s"), w.a.git("rev-parse", "HEAD")], before);
  await w.sync({ confirm: () => Promise.resolve(true) });
  assert.equal(w.a.git("show", "HEAD~1:a.md"), "staged");
  assert.equal(w.a.git("show", "HEAD:a.md"), "staged and more");
  assert.equal(w.a.git("rev-list", "--count", "HEAD"), "3");
  await agree(w);
  // All of it staged is nothing to ask about
  await w.a.write("a.md", "all\n");
  w.a.git("add", "-A");
  await w.sync({ confirm: (asked) => Promise.resolve(asked.staged!.length === 0) });
  await agree(w);
});

test("a file that git was told to add later is sent", async () => {
  const w = await world();
  await w.a.write("empty.md", "");
  await w.a.write("noted.md", "text\n");
  w.a.git("add", "-N", "empty.md", "noted.md");
  assert.deepEqual((await w.sync()).uploaded.sort(), ["empty.md", "noted.md"]);
  await agree(w);
});

test("changes of a device that only reads give way, and can be had back", async () => {
  const w = await world({ "a.md": "a\n", "Daily/x.md": "x\n", "Daily/y.md": "y\n" });
  await w.a.write("a.md", "sent\n");
  await w.a.write("Daily/x.md", "dropped\n");
  await w.a.write("Daily/new.md", "dropped too\n");
  await w.a.write("Daily/keep.json", "needed\n");
  await w.a.fs.remove("Daily/y.md");
  await w.a.write("Daily/z.md", "committed by hand\n");
  w.a.git("add", "Daily/z.md");
  w.a.git("commit", "-qm", "by hand");
  await w.b.write("Daily/x.md", "theirs\n");
  send(w.b);
  const result = await w.sync({ dropLocal: (p) => p.startsWith("Daily/"), keepHere: (p) => p === "Daily/keep.json" });
  assert.deepEqual(result.uploaded, ["a.md"]);
  assert.deepEqual(result.dropped.sort(), ["Daily/new.md", "Daily/x.md", "Daily/y.md", "Daily/z.md"]);
  assert.equal(await w.a.read("Daily/x.md"), "theirs\n");
  assert.equal(await w.a.read("Daily/keep.json"), "needed\n");
  assert.deepEqual((await w.a.trashed()).sort(), ["committed by hand\n", "dropped\n", "dropped too\n"]);
  await agree(w, { dirty: "?? Daily/keep.json" });
});
