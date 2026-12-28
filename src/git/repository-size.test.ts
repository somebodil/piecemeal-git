import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { NodeFs } from "../../tests/node.ts";
import { agree, commit, LINES, MB, phone, send, server, there, world, type World } from "../../tests/world.ts";
import { apartBy } from "../platform/apart.ts";
import { blockPaths } from "./ignore.ts";
import { parsePack, writePack } from "./pack.ts";
import { sync as syncWithoutGit, type SyncOptions } from "./sync.ts";

test("a file of any size goes, comes, changes and is removed", async () => {
  const w = await world({ "a.md": "a\n" });
  await w.a.write("큰 파일.bin", Buffer.alloc(30 * MB, 1));
  assert.deepEqual((await w.sync()).uploaded, ["큰 파일.bin"]);
  assert.equal(await w.a.read(".gitignore"), null);
  await agree(w);
  await w.a.write("큰 파일.bin", Buffer.alloc(31 * MB, 2));
  await w.sync();
  w.b.git("pull", "-q");
  assert.equal((await w.b.fs.stat("큰 파일.bin"))!.size, 31 * MB);
  await w.b.write("큰 파일.bin", Buffer.alloc(32 * MB, 3));
  send(w.b);
  assert.deepEqual((await w.sync()).downloaded, ["큰 파일.bin"]);
  await agree(w);
  await w.a.write("큰 파일.bin", Buffer.alloc(32 * MB, 4));
  await w.b.write("큰 파일.bin", Buffer.alloc(32 * MB, 5));
  send(w.b);
  assert.deepEqual((await w.sync()).conflicts, ["큰 파일.bin"]);
  await (await w.a.repository()).resolve(new Map([["큰 파일.bin", "theirs"]]));
  await w.sync();
  await agree(w);
  await w.a.fs.remove("큰 파일.bin");
  assert.deepEqual((await w.sync()).deletedThere, ["큰 파일.bin"]);
  await agree(w);
});

test("a file that the server turns away for its size stays here, and the rest goes", async () => {
  const w = await world({ "a.md": "a\n", "big.bin": "small" });
  server.limitFiles(w.name, MB);
  const large = "x".repeat(2 * MB);
  await w.a.write("새 big.bin", large);
  await w.a.write("big.bin", `${large}2`);
  await w.a.write("near.bin", "n".repeat(MB - 1));
  await w.a.write("a.md", "sent\n");
  await w.b.write("c.md", "c\n");
  send(w.b);
  const result = await w.sync();
  assert.deepEqual(result.refused, ["big.bin", "새 big.bin"]);
  assert.match(result.refusedWhy!, /exceeds GitHub's file size limit/);
  assert.deepEqual([result.uploaded.sort(), result.downloaded], [["a.md", "near.bin"], ["c.md"]]);
  assert.equal(await w.a.read(".gitignore"), null);
  assert.equal(there(w, "show main:a.md"), "sent");
  assert.equal(there(w, "show main:big.bin"), "small");
  // Said again by every sync, and not sent again
  const said = w.a.said.length;
  assert.deepEqual((await w.sync()).refused, ["big.bin", "새 big.bin"]);
  assert.equal(w.a.said.slice(said).some((line) => line.includes("turned away")), false);
  // What the other side makes of it does not get lost under the one that is too large
  w.b.git("pull", "-q");
  await w.b.write("big.bin", "theirs");
  send(w.b);
  assert.deepEqual((await w.sync()).conflicts, []);
  assert.equal((await w.a.read("big.bin"))!.length, large.length + 1);
  await w.a.write("big.bin", "mine, small again");
  assert.deepEqual((await w.sync()).conflicts, ["big.bin"]);
  await (await w.a.repository()).resolve(new Map([["big.bin", "mine"]]));
  await w.a.write("새 big.bin", "small now");
  const last = await w.sync();
  assert.deepEqual([last.refused, last.uploaded.sort()], [[], ["big.bin", "새 big.bin"]]);
  assert.equal(there(w, "show main:big.bin"), "mine, small again");
});

test("a server that takes more after a while is sent the file again", async () => {
  const w = await world({ "a.md": "a\n" });
  server.limitFiles(w.name, MB);
  await w.a.write("big.bin", "x".repeat(2 * MB));
  assert.deepEqual((await w.sync()).refused, ["big.bin"]);
  server.limitFiles(w.name, 3 * MB);
  assert.deepEqual((await w.sync()).refused, ["big.bin"]);
  assert.deepEqual((await w.sync({ now: () => new Date(Date.now() + 31 * 24 * 60 * 60_000) })).uploaded, ["big.bin"]);
});

test("a commit of the person with a file that the server does not take is told, and is not sent again and again", async () => {
  const w = await world({ "a.md": "a\n" });
  server.limitFiles(w.name, MB);
  await w.a.write("big.bin", "x".repeat(2 * MB));
  commit(w.a);
  await w.a.write("a.md", "mine\n");
  const head = w.a.git("rev-parse", "HEAD");
  for (let i = 0; i < 2; i++) {
    await assert.rejects(w.sync(), /does not take big\.bin for its size, and a commit/);
  }
  assert.equal(w.a.said.filter((line) => line.includes("turned away")).length, 1);
  assert.equal(w.a.git("rev-parse", "HEAD"), head);
  assert.equal(await w.a.read("a.md"), "mine\n");
});

test("what is too much to send at once goes in parts, whoever made the commits", async () => {
  const w = await world({ "a.md": LINES });
  server.git(`${w.name}.git`, "config", "receive.maxInputSize", String(5 * MB));
  const noise = (mb: number): Buffer => randomBytes(mb * MB);
  for (let i = 0; i < 6; i++) {
    await w.a.write(`own ${i}.bin`, noise(2));
    commit(w.a, `own ${i}`);
  }
  for (let i = 0; i < 6; i++) {
    await w.a.write(`new ${i}.bin`, noise(2));
  }
  await w.a.write("a.md", LINES.replace("one", "ONE"));
  const result = await w.sync();
  assert.deepEqual([result.refused, result.conflicts], [[], []]);
  await agree(w);
  // With something of the other side in between
  for (let i = 0; i < 6; i++) {
    await w.a.write(`more ${i}.bin`, noise(2));
  }
  await w.a.write("a.md", LINES.replace("one", "ONE").replace("five", "mine"));
  await w.a.fs.remove("own 0.bin");
  w.b.git("pull", "-q");
  await w.b.write("a.md", LINES.replace("one", "ONE").replace("nine", "theirs"));
  send(w.b);
  const second = await w.sync();
  assert.deepEqual(second.merged, ["a.md"]);
  assert.equal(await w.a.read("a.md"), LINES.replace("one", "ONE").replace("five", "mine").replace("nine", "theirs"));
  await agree(w);
  // One file that is more than all that goes at once
  await w.a.write("huge.bin", noise(7));
  await w.a.write("small.md", "s\n");
  const third = await w.sync();
  assert.deepEqual([third.refused, third.uploaded], [["huge.bin"], ["small.md"]]);
});

test("commits of the person that are too much at once go also where another device sent something in the meantime", async () => {
  const w = await world({ "a.md": LINES, "folder.md": "x\n", "gone.md": "g\n" });
  server.git(`${w.name}.git`, "config", "receive.maxInputSize", String(5 * MB));
  for (let i = 0; i < 6; i++) {
    await w.a.write(`own ${i}.bin`, randomBytes(2 * MB));
    commit(w.a, `own ${i}`);
  }
  await w.a.fs.remove("folder.md");
  await w.a.fs.remove("gone.md");
  await w.a.write("folder.md/deep.bin", randomBytes(2 * MB));
  commit(w.a, "a folder in the place of a file");
  await w.a.write("not committed.bin", randomBytes(3 * MB));
  await w.a.write("a.md", LINES.replace("one", "mine"));
  await w.b.write("a.md", LINES.replace("nine", "theirs"));
  await w.b.write("b.md", "theirs\n");
  send(w.b);
  const head = w.a.git("rev-parse", "HEAD");
  const result = await w.sync();
  assert.deepEqual([result.refused, result.conflicts, result.merged, result.downloaded], [[], [], ["a.md"], ["b.md"]]);
  assert.equal(await w.a.read("a.md"), LINES.replace("one", "mine").replace("nine", "theirs"));
  // The commits of the person are as they were, in the history that was sent
  w.a.git("merge-base", "--is-ancestor", head, "origin/main");
  await agree(w);
});

test("a file that a phone wrote into .gitignore as too large goes from a computer that has it", async () => {
  const w = await world({ "a.md": "a\n" });
  const dir = path.join(server.root, `${w.name}-phone`);
  mkdirSync(dir);
  const mobile = phone(dir, w.url, { maxFileBytes: 1000 });
  const files = new NodeFs(dir);
  await syncWithoutGit(mobile);
  const video = Buffer.alloc(5000, 7);
  await files.write("video.mp4", video);
  await files.write("only here.mp4", video);
  assert.deepEqual((await syncWithoutGit(mobile)).tooLargeIgnored.sort(), ["only here.mp4", "video.mp4"]);
  await w.sync();
  // The same video gets to the computer, and the phone adds another at the same time
  await w.a.write("video.mp4", video);
  await files.write("third.mp4", video);
  await syncWithoutGit(mobile);
  const result = await w.sync();
  assert.deepEqual([result.conflicts, result.uploaded.concat(result.merged).sort()], [[], [".gitignore", "video.mp4"]]);
  assert.deepEqual(blockPaths((await w.a.read(".gitignore"))!).sort(), ["only here.mp4", "third.mp4"]);
  await agree(w);
  const tip = there(w, "rev-parse main");
  for (let i = 0; i < 3; i++) {
    const again = await syncWithoutGit(mobile);
    assert.deepEqual([again.tooLargeIgnored, again.uploaded, again.deletedThere, again.conflicts], [[], [], [], []]);
    await w.sync();
  }
  assert.equal(there(w, "rev-parse main"), tip);
  assert.equal((await files.read("video.mp4"))!.length, 5000);
  // A line that a person wrote stays
  await w.a.write(".gitignore", "/video 2.mp4\n");
  await w.a.write("video 2.mp4", video);
  await w.sync();
  assert.equal(await w.a.read(".gitignore"), "/video 2.mp4\n");
});

test("a large file that a computer sent is left out of a phone, and not removed", async () => {
  const w = await world({ "a.md": "a\n" });
  await w.a.write("big.bin", "x".repeat(5000));
  await w.sync();
  const dir = path.join(server.root, `${w.name}-phone`);
  mkdirSync(dir);
  const oid = there(w, "rev-parse main:big.bin");
  const mobile = phone(dir, w.url, { maxFileBytes: 1000, sizes: () => Promise.resolve(new Map([[oid, 5000]])) });
  const files = new NodeFs(dir);
  assert.deepEqual((await syncWithoutGit(mobile)).tooLargeThere, ["big.bin"]);
  await files.write("a.md", new TextEncoder().encode("phone\n"));
  const result = await syncWithoutGit(mobile);
  assert.deepEqual([result.uploaded, result.deletedThere], [["a.md"], []]);
  await w.sync();
  await agree(w);
  assert.equal((await w.a.read("big.bin"))!.length, 5000);
});

test("LFS counts by what it sends, and a large file that only got another name goes", async () => {
  const w = await world({ "a.md": "a\n", "big.bin": "x".repeat(2 * MB) });
  server.limitFiles(w.name, MB);
  await w.a.write("other.bin", "y".repeat(2 * MB));
  assert.deepEqual((await w.sync()).refused, ["other.bin"]);
  await w.a.fs.remove("other.bin");
  await w.a.fs.rename("big.bin", "renamed.bin");
  assert.deepEqual((await w.sync()).refused, []);
  await agree(w);
  w.a.git("config", "filter.cut.clean", "wc -c | tr -d ' '");
  w.a.git("config", "filter.cut.smudge", "cat");
  await w.a.write(".gitattributes", "*.lfs filter=cut\n");
  await w.a.write("video.lfs", "y".repeat(3 * MB));
  assert.deepEqual((await w.sync()).refused, []);
  assert.equal(w.a.git("show", "HEAD:video.lfs"), String(3 * MB));
});

test("a vault that was synced without git goes over: what had come is not sent as a change, and what waited is sent", async () => {
  const w = await world({ "a.md": LINES, "b.md": LINES, "c.md": LINES, "gone.md": "g\n", "gone later.md": "g\n", "large.bin": "l".repeat(100) });
  const old = phone(w.a.dir, w.url);
  server.commit(w.name, { "a.md": LINES.replace("one", "came"), "b.md": LINES.replace("one", "came"), "gone.md": null, "gone later.md": "came\n", "new.md": "came\n" }, "1");
  await syncWithoutGit(old);
  assert.notEqual(w.a.git("status", "--porcelain"), "");
  const head = w.a.git("rev-parse", "HEAD");
  // More happens on both sides before the plugin is brought up to date
  server.commit(w.name, { "a.md": LINES.replace("one", "came again"), "b.md": LINES.replace("one", "came").replace("nine", "NINE"), "gone later.md": null }, "2");
  const commits = Number(server.git(`${w.name}.git`, "rev-list", "--count", "main"));
  await w.a.write("b.md", LINES.replace("one", "came").replace("five", "mine"));
  await w.a.write("c.md", LINES.replace("two", "two  "));
  const result = await w.sync({ before: { dir: ".piecemeal", url: w.url } });
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.uploaded.concat(result.merged).sort(), ["b.md"]);
  assert.equal(await w.a.read("a.md"), LINES.replace("one", "came again"));
  assert.equal(await w.a.read("b.md"), LINES.replace("one", "came").replace("five", "mine").replace("nine", "NINE"));
  assert.equal(await w.a.read("gone later.md"), null);
  assert.equal(server.git(`${w.name}.git`, "rev-list", "--count", "main"), String(commits + 1));
  assert.equal(existsSync(path.join(w.a.dir, ".piecemeal")), false);
  assert.equal(existsSync(path.join(w.a.dir, ".git/piecemeal-git/before-git/state.json")), true);
  assert.equal(w.a.git("rev-parse", "HEAD@{1}"), head);
  await agree(w);
});

test("a note that was sent trimmed and kept otherwise is no change after going over", async () => {
  const w = await world({ "a.md": "a\n" });
  await syncWithoutGit(phone(w.a.dir, w.url));
  await w.a.write("a.md", "a  \nb\n\n");
  await syncWithoutGit(phone(w.a.dir, w.url));
  assert.equal(server.git(`${w.name}.git`, "show", "main:a.md"), "a\nb");
  const there = w.a.git("ls-remote", "origin");
  await w.sync({ before: { dir: ".piecemeal", url: w.url } });
  assert.equal(w.a.git("ls-remote", "origin"), there);
  assert.equal(await w.a.read("a.md"), "a\nb\n");
  await agree(w);
});

test("a file that was left out of the vault without git comes with it, and is not taken for one that went", async () => {
  const w = await world({ "a.md": "a\n" });
  await syncWithoutGit(phone(w.a.dir, w.url));
  server.commit(w.name, { "big.bin": "b".repeat(5000) }, "big");
  const { oid } = { oid: server.git(`${w.name}.git`, "rev-parse", "main:big.bin") };
  await syncWithoutGit(phone(w.a.dir, w.url, { maxFileBytes: 1000, sizes: () => Promise.resolve(new Map([[oid, 5000]])) }));
  assert.equal(await w.a.read("big.bin"), null);
  assert.deepEqual((await w.sync({ before: { dir: ".piecemeal", url: w.url } })).downloaded, ["big.bin"]);
  await agree(w);
});

test("a phone and a computer with git take turns", async () => {
  const w = await world();
  const dir = path.join(server.root, `${w.name}-phone`);
  mkdirSync(dir);
  const mobile = phone(dir, w.url);
  const files = new NodeFs(dir);
  await syncWithoutGit(mobile);
  for (let round = 0; round < 5; round++) {
    await files.write("a.md", new TextEncoder().encode(LINES.replace("one", `phone ${round}`)));
    await w.a.write(`c${round}.md`, "c\n");
    await syncWithoutGit(mobile);
    await w.sync();
    await syncWithoutGit(mobile);
    await agree(w);
    assert.equal(new TextDecoder().decode((await files.read(`c${round}.md`))!), "c\n");
  }
});

/** The plugin without git on a computer: no limit of its own, and nothing written into `.gitignore` */
function desktop(dir: string, url: string, more: Partial<SyncOptions> = {}): SyncOptions {
  return phone(dir, url, { maxFileBytes: 512 * MB, batchBytes: 32 * MB, wholeBytes: 8 * MB, leaveLarge: true, apart: apartBy(zlib), ...more });
}

/** A vault that is no git repository, on a computer. */
function plain(w: World): { files: NodeFs; options: SyncOptions } {
  const dir = path.join(server.root, `${w.name}-plain`);
  mkdirSync(dir);
  return { files: new NodeFs(dir), options: desktop(dir, w.url) };
}

test("without git too, a computer sends and gets files of any size", async () => {
  const w = await world({ "a.md": "a\n", "there.bin": Buffer.alloc(30 * MB, 1) });
  const { files, options } = plain(w);
  await syncWithoutGit(options);
  assert.equal((await files.read("there.bin"))!.length, 30 * MB);
  await files.write("here.bin", randomBytes(45 * MB));
  await files.write("there.bin", Buffer.alloc(31 * MB, 2));
  const result = await syncWithoutGit(options);
  assert.deepEqual([result.uploaded.sort(), result.refused, result.tooLargeIgnored, result.tooLargeChanged], [["here.bin", "there.bin"], [], [], []]);
  assert.equal(await files.read(".gitignore"), null);
  await w.sync();
  assert.deepEqual(await w.a.read("here.bin"), new TextDecoder().decode((await files.read("here.bin"))!));
  await agree(w);
});

test("without git too, a file that the server turns away stays here, and the rest goes", async () => {
  const w = await world({ "a.md": "a\n", "big.bin": "small" });
  server.limitFiles(w.name, MB);
  const { files, options } = plain(w);
  await syncWithoutGit(options);
  await files.write("new big.bin", Buffer.alloc(2 * MB, 1));
  await files.write("big.bin", Buffer.alloc(2 * MB + 1, 2));
  await files.write("a.md", new TextEncoder().encode("sent\n"));
  const said: string[] = [];
  const log = (line: string): void => void said.push(line);
  for (let i = 0; i < 3; i++) {
    const result = await syncWithoutGit({ ...options, log });
    assert.deepEqual(result.refused.sort(), ["big.bin", "new big.bin"]);
    assert.match(result.refusedWhy!, /exceeds GitHub's file size limit/);
    assert.deepEqual([result.conflicts, result.tooLargeIgnored, result.tooLargeChanged], [[], [], []]);
  }
  assert.equal(said.filter((line) => line.includes("turned away")).length, 1);
  assert.equal(there(w, "show main:a.md"), "sent");
  assert.equal(there(w, "show main:big.bin"), "small");
  assert.equal(await files.read(".gitignore"), null);
  await files.write("big.bin", new TextEncoder().encode("small again"));
  await files.remove("new big.bin");
  const last = await syncWithoutGit(options);
  assert.deepEqual([last.refused, last.uploaded], [[], ["big.bin"]]);
});

test("without git too, less is sent at once where the server takes less", async () => {
  const w = await world({ "a.md": "a\n" });
  server.git(`${w.name}.git`, "config", "receive.maxInputSize", String(5 * MB));
  const { files, options } = plain(w);
  await syncWithoutGit(options);
  for (let i = 0; i < 6; i++) {
    await files.write(`${i}.bin`, randomBytes(2 * MB));
  }
  await files.write("huge.bin", randomBytes(7 * MB));
  const result = await syncWithoutGit(options);
  assert.deepEqual([result.refused, result.uploaded.length], [["huge.bin"], 6]);
});

test("without git too, a file that a phone wrote into .gitignore goes from a computer that has it", async () => {
  const w = await world({ "a.md": "a\n" });
  const dir = path.join(server.root, `${w.name}-phone`);
  mkdirSync(dir);
  const mobile = phone(dir, w.url, { maxFileBytes: 1000 });
  const onPhone = new NodeFs(dir);
  await syncWithoutGit(mobile);
  const video = Buffer.alloc(5000, 7);
  await onPhone.write("video.mp4", video);
  await syncWithoutGit(mobile);
  const { files, options } = plain(w);
  await syncWithoutGit(options);
  await files.write("video.mp4", video);
  await onPhone.write("other.mp4", video);
  await syncWithoutGit(mobile);
  const result = await syncWithoutGit(options);
  assert.deepEqual([result.conflicts, [...new Set([...result.uploaded, ...result.merged])].sort()], [[], [".gitignore", "video.mp4"]]);
  assert.deepEqual(blockPaths(new TextDecoder().decode((await files.read(".gitignore"))!)), ["other.mp4"]);
  const tip = there(w, "rev-parse main");
  for (let i = 0; i < 3; i++) {
    const again = await syncWithoutGit(mobile);
    assert.deepEqual([again.tooLargeIgnored, again.uploaded, again.deletedThere, again.conflicts], [[], [], [], []]);
    assert.equal((await syncWithoutGit(options)).uploaded.length, 0);
  }
  assert.equal(there(w, "rev-parse main"), tip);
});

test("a large file comes in pieces, and in one where that fails", async () => {
  for (const works of [true, false]) {
    const w = await world({ "a.md": "a\n", "there.bin": Buffer.alloc(9 * MB, 1) });
    const { files, options } = plain(w);
    let asked = 0;
    const oid = there(w, "rev-parse main:there.bin");
    const result = await syncWithoutGit({
      ...options,
      sizes: () => Promise.resolve(new Map([[oid, 9 * MB]])),
      largeBlob: async (file, to) => {
        asked++;
        if (works) {
          await files.write(to, Buffer.alloc(file.size, 1));
        }
        return works;
      },
    });
    assert.deepEqual([asked, result.downloaded.sort(), result.tooLargeThere], [1, ["a.md", "there.bin"], []]);
    assert.equal((await files.read("there.bin"))!.length, 9 * MB);
    assert.deepEqual((await syncWithoutGit(options)).uploaded, []);
  }
});

test("a large object is packed and taken out apart from the app, and a pack that is damaged is noticed", async () => {
  const large = Buffer.from("0123456789".repeat(300_000));
  const objects = [
    { type: "blob" as const, data: Buffer.from("small") },
    { type: "blob" as const, data: large },
  ];
  const apart = apartBy(zlib);
  const pack = await writePack(objects, apart);
  assert.deepEqual((await parsePack(pack)).map(({ data }) => Buffer.from(data).toString()), ["small", large.toString()]);
  assert.deepEqual((await parsePack(await writePack(objects), undefined, apart)).map(({ data }) => Buffer.from(data).toString()), ["small", large.toString()]);
  await assert.rejects(apart.inflate(pack.subarray(30, 2000)));
});
