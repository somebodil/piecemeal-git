import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { type Computer } from "../../tests/computer.ts";
import { NO_SETTINGS } from "../../tests/env.ts";
import { agree, commit, LINES, send, started, there, world } from "../../tests/world.ts";
import { diskOf } from "../platform/disk.ts";
import { runner } from "../platform/run.ts";
import { type Disk } from "./disk.ts";
import { Git } from "./git.ts";
import { type RepositoryOptions } from "./repository.ts";

function stop(): never {
  throw Object.assign(new Error("stopped"), { code: "EIO" });
}

const real = diskOf(fsp);

/** A disk on which nothing that came gets its place: the app ends after the commit was sent and before the vault is touched */
const noPlace: Disk = {
  ...real,
  move: async (from, to) => (from.includes("/stage/") ? stop() : real.move(from, to)),
  moveNew: async (from, to) => (from.includes("/stage/") ? stop() : real.moveNew(from, to)),
};

/** The files of a vault, with another way to put one into the trash */
function discarding({ fs }: Computer, discard: (path: string) => Promise<void>): RepositoryOptions["fs"] {
  return {
    links: fs.links,
    read: (p) => fs.read(p),
    write: (p, data) => fs.write(p, data),
    remove: (p) => fs.remove(p),
    removeDir: (p) => fs.removeDir(p),
    discard,
  };
}

test("what gives way in a first sync goes to the trash, also by the sync after one that did not get to it", async () => {
  const w = await started({ "0.md": "0\n", "a.md": "theirs\n" });
  await w.a.write("a.md", "mine, in no commit\n");
  await assert.rejects(w.sync({ disk: noPlace }), /stopped/);
  await w.sync();
  assert.equal(await w.a.read("a.md"), "theirs\n");
  assert.deepEqual(await w.a.trashed(), ["mine, in no commit\n"]);
  await agree(w);
});

test("a file that was saved again while the first sync ran is asked about by the next", async () => {
  const w = await started({ "0.md": "0\n", "a.md": "theirs\n" });
  await w.a.write("a.md", "mine, in no commit\n");
  const save = (): Promise<void> => fsp.utimes(path.join(w.a.dir, "a.md"), new Date(0), new Date(0));
  assert.deepEqual((await w.sync({ beforeWrite: save })).busy, ["a.md"]);
  assert.deepEqual((await w.sync()).conflicts, ["a.md"]);
  assert.equal(await w.a.read("a.md"), "mine, in no commit\n");
});

test("a change that was to give way stays a change where the device sends from then on", async () => {
  const w = await world();
  await w.a.write("a.md", "mine, in no commit\n");
  await assert.rejects(w.sync({ dropLocal: () => true, fs: discarding(w.a, async () => stop()) }), /stopped/);
  assert.equal(await w.a.read("a.md"), "mine, in no commit\n");
  await w.sync();
  assert.ok([await w.a.read("a.md"), ...(await w.a.trashed())].includes("mine, in no commit\n"));
  await agree(w);
});

test("a conflict that comes after a stopped sync is settled for good", async () => {
  const w = await world({ "a.md": LINES, "z.md": "z\n" });
  await w.b.write("a.md", LINES.replace("nine", "NINE"));
  send(w.b);
  await assert.rejects(w.sync({ disk: noPlace }), /stopped/);
  await w.a.write("a.md", LINES.replace("nine", "mine"));
  assert.deepEqual((await w.sync()).conflicts, ["a.md"]);
  await (await w.a.repository()).resolve(new Map([["a.md", "mine"]]));
  assert.deepEqual((await w.sync()).conflicts, []);
  assert.match(there(w, "show main:a.md"), /mine/);
  await agree(w);
});

test("what a stopped sync had sent can be taken back, and gone on with", async () => {
  const w = await world({ "a.md": "v0\n", "b.md": "b\n", "c.md": "v0\n" });
  await w.a.write("a.md", "v1\n");
  await w.a.write("c.md", "v1\n");
  await w.a.write("new.md", "new\n");
  await w.b.write("b.md", "b2\n");
  send(w.b);
  await assert.rejects(w.sync({ disk: noPlace }), /stopped/);
  assert.equal(there(w, "show main:a.md"), "v1");
  await w.a.write("a.md", "v0\n");
  await w.a.write("c.md", "v1 and more\n");
  await w.a.fs.remove("new.md");
  assert.deepEqual((await w.sync()).conflicts, []);
  assert.equal(await w.a.read("a.md"), "v0\n");
  assert.equal(await w.a.read("c.md"), "v1 and more\n");
  assert.equal(await w.a.read("new.md"), null);
  await agree(w);
});

test("a commit of the person between a stopped sync and the next is no harm", async () => {
  const w = await world({ "a.md": LINES, "b.md": LINES, "gone.md": "g\n" });
  await w.b.write("a.md", LINES.replace("nine", "NINE"));
  await w.b.fs.remove("gone.md");
  send(w.b);
  await w.a.write("b.md", "mine\n");
  await assert.rejects(w.sync({ fs: discarding(w.a, async () => stop()) }), /stopped/);
  commit(w.a);
  const result = await w.sync();
  assert.deepEqual([result.conflicts, result.busy], [[], []]);
  assert.match(there(w, "show main:a.md"), /NINE/);
  assert.equal(await w.a.read("gone.md"), null);
  await agree(w);
});

test("a file that git is not to look at is not sent after a stop between its new version and the word to git", async () => {
  const w = await world({ "a.md": "a\n", "s.txt": LINES });
  w.a.git("update-index", "--skip-worktree", "s.txt");
  await w.a.write("s.txt", LINES.replace("one", "SECRET, only here"));
  await w.b.write("s.txt", LINES.replace("nine", "NINE"));
  send(w.b);
  const run = runner(spawn, w.a.dir, NO_SETTINGS, process.platform);
  let ended = false;
  const git = new Git(
    (program) => {
      ended ||= program.args.includes("--skip-worktree");
      return ended ? stop() : run(program);
    },
    { composeNames: process.platform === "darwin", windows: process.platform === "win32" },
  );
  await assert.rejects(w.sync({ git }), /stopped/);
  await w.sync();
  assert.doesNotMatch(there(w, "show main:s.txt"), /SECRET/);
  assert.match((await w.a.read("s.txt"))!, /SECRET/);
  assert.equal(w.a.git("ls-files", "-v", "s.txt"), "S s.txt");
});

test("a lock that a stopped sync left in the folder of the plugin does not hold up the next", async () => {
  const w = await world();
  await w.a.write("a.md", "x\n");
  await w.sync();
  await w.a.write("a.md", "y\n");
  writeFileSync(path.join(w.a.dir, ".git/piecemeal-git/index.lock"), "");
  await w.sync();
  assert.equal(there(w, "show main:a.md"), "y");
  await agree(w);
});
