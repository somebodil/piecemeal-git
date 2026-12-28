import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { type Computer } from "../../tests/computer.ts";
import { isGit } from "../../tests/server.ts";
import { agree, commit, isBlind, LINES, send, server, started, there, world, type World } from "../../tests/world.ts";
import { type RepositoryOptions } from "./repository.ts";

const isWindows = process.platform === "win32";

/** A vault with a second branch that changed c.md */
async function withOtherBranch(): Promise<World> {
  const w = await world({ "a.md": LINES, "c.md": LINES });
  w.a.git("switch", "-qc", "other");
  await w.a.write("c.md", LINES.replace("one", "OTHER"));
  commit(w.a);
  w.a.git("switch", "-q", "main");
  return w;
}

/** Runs a line of a shell while the sync sends its commit */
function whileSending(who: Computer, line: string): void {
  writeFileSync(path.join(who.dir, ".git/hooks/pre-push"), `#!/bin/sh\n${line}\n`, { mode: 0o755 });
}

/** The files of a vault in which a file is written again right after it went to the trash */
function writtenAgain(who: Computer, text: string): RepositoryOptions["fs"] {
  const { fs } = who;
  return {
    links: fs.links,
    read: (p) => fs.read(p),
    write: (p, data) => fs.write(p, data),
    remove: (p) => fs.remove(p),
    removeDir: (p) => fs.removeDir(p),
    discard: async (p) => {
      await fs.discard!(p);
      await who.write(p, text);
    },
  };
}

test("a merge that the person begins while files are written is left to them, and takes nothing back", async () => {
  const w = await withOtherBranch();
  await w.b.write("c.md", LINES.replace("nine", "THEIRS"));
  await w.b.write("a.md", "a2\n");
  send(w.b);
  await w.sync({ beforeWrite: async () => void w.a.git("merge", "-q", "--no-ff", "--no-commit", "other") }).catch(() => undefined);
  w.a.git("commit", "-qm", "merged by hand");
  await w.sync();
  assert.match(there(w, "show main:c.md"), /THEIRS/);
});

test("a merge that the person begins while the sync sends is not ended by it", { skip: isWindows }, async () => {
  const w = await withOtherBranch();
  await w.a.write("a.md", "mine\n");
  whileSending(w.a, "git merge -q --no-ff --no-commit other");
  await w.sync().catch(() => undefined);
  assert.equal(w.a.git("log", "-1", "--format=%s"), "start");
  assert.match(w.a.git("rev-parse", "MERGE_HEAD"), /^[0-9a-f]{40}$/);
  assert.equal(await w.a.read("a.md"), "mine\n");
});

test("a branch that the person goes to while the sync sends gets nothing of it staged", { skip: isWindows }, async () => {
  const w = await world();
  w.a.git("branch", "other");
  await w.a.write("a.md", "x\n");
  await w.a.write("new.md", "n\n");
  whileSending(w.a, "git switch -q other");
  await w.sync().catch(() => undefined);
  assert.doesNotMatch(w.a.git("status", "--porcelain"), /^[AM] /m);
  assert.equal(await w.a.read("a.md"), "x\n");
  assert.equal(await w.a.read("new.md"), "n\n");
});

test("an open note is written by its editor first, also where only the letters of its name change", { skip: !isBlind }, async () => {
  const w = await world({ "Note.md": LINES });
  server.commit(w.name, { "Note.md": null, "note.md": LINES.replace("nine", "NINE") }, "another name");
  const asked: string[] = [];
  await w.sync({
    flush: async (p) => {
      if (p?.toLowerCase() === "note.md") {
        asked.push(p);
        await w.a.write("Note.md", LINES.replace("one", "typed"));
      }
    },
  });
  assert.notEqual(asked.length, 0);
  await w.sync();
  // An older git does not follow a name that changed: the note stays as it is here, and the other version in the repository
  assert.equal(await w.a.read("note.md"), LINES.replace("one", "typed").replace("nine", isGit(38) ? "NINE" : "nine"));
});

test("a file that is written again right after it went to the trash stays", async () => {
  const w = await world();
  await w.a.write("a.md", "mine\n");
  const result = await w.sync({ dropLocal: () => true, fs: writtenAgain(w.a, "typed meanwhile\n") });
  assert.deepEqual(result.busy, ["a.md"]);
  assert.equal(await w.a.read("a.md"), "typed meanwhile\n");
  assert.deepEqual(await w.a.trashed(), ["mine\n"]);
});

test("the same while changes are taken back", async () => {
  const w = await world();
  await w.a.write("a.md", "mine\n");
  const repository = await w.a.repository({ fs: writtenAgain(w.a, "typed meanwhile\n") });
  await repository.revert((await repository.localChanges()).changes).catch(() => undefined);
  assert.ok([await w.a.read("a.md"), ...(await w.a.trashed())].includes("typed meanwhile\n"));
});

test("typing in a first sync loses nothing of what was there before", async () => {
  const w = await started({ "a.md": LINES });
  await w.a.write("a.md", LINES.replace("one", "only mine"));
  await w.sync({ beforeWrite: () => w.a.write("a.md", LINES.replace("one", "only mine").replace("nine", "typed")) });
  await w.sync();
  assert.match([await w.a.read("a.md"), ...(await w.a.trashed())].join(""), /only mine/);
});

test("a file that is typed in where the repository made a folder stays, and the next sync goes on", async () => {
  const w = await world({ "a.md": "a\n", n: "file\n" });
  await w.b.fs.remove("n");
  await w.b.write("n/x.md", "x\n");
  send(w.b);
  await w.sync({ beforeWrite: () => w.a.write("n", "typed\n") });
  await w.sync();
  assert.ok([...(await w.a.files()).values()].includes("typed\n"));
  await agree(w);
});

for (const choice of ["mine", "theirs"] as const) {
  test(`a line that is typed over while the sync writes the same one waits for a person, who can settle it: ${choice}`, async () => {
    const w = await world({ "a.md": LINES });
    await w.b.write("a.md", LINES.replace("one", "THEIRS"));
    send(w.b);
    const typed = LINES.replace("one", "typed");
    await w.sync({ beforeWrite: () => w.a.write("a.md", typed) });
    assert.equal(await w.a.read("a.md"), typed);
    const result = await w.sync();
    assert.deepEqual(result.conflicts, ["a.md"]);
    const repository = await w.a.repository();
    assert.deepEqual((await repository.conflicts()).map(({ path: p }) => p), ["a.md"]);
    await repository.resolve(new Map([["a.md", choice]]));
    assert.deepEqual((await w.sync()).conflicts, []);
    assert.equal(await w.a.read("a.md"), choice === "mine" ? typed : LINES.replace("one", "THEIRS"));
    await agree(w);
  });
}
