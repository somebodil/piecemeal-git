import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { nodeHttp, NodeFs } from "../../tests/node.ts";
import { FlakyFs } from "../../tests/flaky-fs.ts";
import { canLink, isGit, TestServer } from "../../tests/server.ts";
import { CaseBlindFs, DecomposingFs } from "../../tests/spelling-fs.ts";
import { type FileStat, VerifiedFs } from "./fs.ts";
import { BLOCK_START } from "./ignore.ts";
import { remoteOf } from "./protocol.ts";
import { CancelledError, type Choice, conflictsOf, type LocalChanges, localChanges, type Plan, resolve, revert, sync, type SyncOptions, type SyncResult } from "./sync.ts";

/** Settles one file that the sync waits for. */
const resolveOne = (options: SyncOptions, path: string, choice: Choice): Promise<void> => resolve(options, new Map([[path, choice]]));

/** Requests as they are, with the bodies of the ones that ask for contents of files: no depth, and nothing left out. */
const fetchesOf =
  (bodies: string[]): SyncOptions["http"] =>
  (request) => {
    const body = request.body === undefined ? "" : Buffer.from(request.body).toString("latin1");
    if (request.url.endsWith("/git-upload-pack") && body.includes("command=fetch") && !body.includes("deepen") && !body.includes("filter")) {
      bodies.push(body);
    }
    return nodeHttp(request);
  };

describe("sync", () => {
  const server = new TestServer();
  let counter = 0;

  before(async () => {
    await server.start();
  });

  after(async () => {
    await server.stop();
  });

  /** A repository on the server, a clone of it made by git that plays the computer, and an empty vault that plays the phone. */
  function setup(files: Record<string, string | Buffer> = {}, tellsSizes = false) {
    const name = `repo${++counter}`;
    const url = server.createRepo(name, tellsSizes);
    const pc = `${name}-pc`;
    server.cloneWithGit(name, pc);
    const pcDir = path.join(server.root, pc);
    const phoneDir = mkdtempSync(path.join(server.root, `${name}-phone-`));
    let clock = Date.parse("2026-01-01T00:00:00Z");

    const world = {
      url,
      pcDir,
      phoneDir,
      writePc(file: string, content: string | Buffer): void {
        mkdirSync(path.dirname(path.join(pcDir, file)), { recursive: true });
        writeFileSync(path.join(pcDir, file), content);
      },
      /** Commits everything on the computer and pushes it. */
      pushPc(message = "from the computer"): void {
        server.git(pc, "add", "-A");
        server.git(pc, "commit", "-q", "--allow-empty", "-m", message);
        server.git(pc, "push", "-q", "origin", "HEAD:main");
      },
      /**
       * Commits changes on the remote as a computer would that tells capital letters apart. Null removes a file.
       * @param when the moment that the commit says it was made at. Without it, now.
       */
      commitThere(changes: Record<string, string | Buffer | { link: string } | null>, message = "from another computer", when?: Date): void {
        server.commit(name, changes, message, when);
      },
      pullPc(): void {
        server.git(pc, "pull", "-q", "origin", "main");
      },
      readPc(file: string): string | null {
        return existsSync(path.join(pcDir, file)) ? readFileSync(path.join(pcDir, file), "utf8") : null;
      },
      /**
       * Writes a file of the phone, at a time that differs from every earlier one.
       * @param when the moment that the file says it was changed at, in place of that time
       */
      writePhone(file: string, content: string | Buffer, when?: Date): void {
        const full = path.join(phoneDir, file);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, content);
        clock += 60_000;
        const at = when?.getTime() ?? clock;
        utimesSync(full, at / 1000, at / 1000);
      },
      removePhone(file: string): void {
        unlinkSync(path.join(phoneDir, file));
      },
      readPhone(file: string): string | null {
        return existsSync(path.join(phoneDir, file)) ? readFileSync(path.join(phoneDir, file), "utf8") : null;
      },
      log(): string[] {
        return server.git(`${name}.git`, "log", "--format=%s", "main").split("\n");
      },
      /** The paths of the files that the branch of the remote holds, spelled as it has them. */
      pathsThere(): string[] {
        return server
          .git(`${name}.git`, "-c", "core.quotepath=false", "-c", "core.precomposeunicode=false", "ls-tree", "-r", "--name-only", "main")
          .split("\n")
          .sort();
      },
      syncPhone(extra: Partial<SyncOptions> = {}): Promise<SyncResult> {
        return sync(world.options(extra));
      },
      /** What changed on the phone since its last sync, without a word to the remote. */
      changesPhone(extra: Partial<SyncOptions> = {}): Promise<LocalChanges> {
        return localChanges({
          ...world.options(extra),
          http: () => Promise.reject(new Error("the remote was asked")),
        });
      },
      options(extra: Partial<SyncOptions> = {}): SyncOptions {
        return {
          fs: new NodeFs(phoneDir),
          http: nodeHttp,
          remote: { url },
          storeDir: ".piecemeal",
          author: { name: "Phone", email: "phone@example.com" },
          message: () => "from the phone",
          maxFileBytes: 10_000,
          batchBytes: 4_000,
          // What a host like GitHub can tell: the sizes of the files of a tree
          sizes: async (tree) => {
            const out = new Map<string, number>();
            for (const line of server.git(`${name}.git`, "ls-tree", "-r", "-l", tree).split("\n")) {
              const match = /^\d+ blob ([0-9a-f]{40}) +(\d+)\t/.exec(line);
              if (match !== null) {
                out.set(match[1], Number(match[2]));
              }
            }
            return out;
          },
          now: () => new Date(2026, 10, 22, 9, 15),
          ...extra,
        };
      },
    };
    if (Object.keys(files).length > 0) {
      for (const [file, content] of Object.entries(files)) {
        world.writePc(file, content);
      }
      world.pushPc("first");
    }
    return world;
  }

  it("brings a repository into an empty vault, in responses that stay small", async () => {
    const files: Record<string, string> = { "한글 노트.md": "한글 내용\n", "폴더/깊은/곳.md": "깊다\n", ".gitignore": "*.tmp\n" };
    for (let i = 0; i < 30; i++) {
      files[`notes/note ${i}.md`] = `note ${i}\n${"some text of a note. ".repeat(40)}${Math.random()}\n`;
    }
    const w = setup(files);
    server.responseSizes.length = 0;
    const result = await w.syncPhone();
    assert.equal(result.downloaded.length, 33);
    assert.equal(w.readPhone("한글 노트.md"), "한글 내용\n");
    assert.equal(w.readPhone("폴더/깊은/곳.md"), "깊다\n");
    assert.equal(w.readPhone("notes/note 7.md"), files["notes/note 7.md"]);
    // About 25 kB of notes came in batches of about 4 kB, not in one response
    assert.ok(server.responseSizes.length >= 6, `only ${server.responseSizes.length} responses`);
    assert.ok(Math.max(...server.responseSizes) < 8_000, `a response of ${Math.max(...server.responseSizes)} bytes`);

    const again = await w.syncPhone();
    assert.deepEqual([again.downloaded, again.uploaded, again.commit], [[], [], result.commit]);
    assert.deepEqual(w.log(), ["first"]);
  });

  it("sends what the phone changed as one commit that git accepts", async () => {
    const w = setup({ "a.md": "a\n", "b.md": "b\n", "dir/c.md": "c\n" });
    await w.syncPhone();
    w.writePhone("a.md", "a, changed on the phone\n");
    w.writePhone("새 폴더/새 노트.md", "new\n");
    w.removePhone("dir/c.md");
    const result = await w.syncPhone();
    assert.deepEqual(result.uploaded.sort(), ["a.md", "새 폴더/새 노트.md"]);
    assert.deepEqual(result.deletedThere, ["dir/c.md"]);
    assert.deepEqual(w.log(), ["from the phone", "first"]);
    assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");

    w.pullPc();
    assert.equal(w.readPc("a.md"), "a, changed on the phone\n");
    assert.equal(w.readPc("새 폴더/새 노트.md"), "new\n");
    assert.equal(w.readPc("b.md"), "b\n");
    assert.equal(w.readPc("dir/c.md"), null);
    assert.equal(server.git(path.basename(w.pcDir), "status", "--porcelain"), "");
  });

  it("takes what the computer changed", async () => {
    const w = setup({ "a.md": "a\n", "b.md": "b\n", "c.md": "c\n" });
    await w.syncPhone();
    w.writePc("a.md", "a, changed on the computer\n");
    w.writePc("new/d.md", "d\n");
    unlinkSync(path.join(w.pcDir, "c.md"));
    w.pushPc();
    const result = await w.syncPhone();
    assert.deepEqual(result.downloaded.sort(), ["a.md", "new/d.md"]);
    assert.deepEqual(result.deletedHere, ["c.md"]);
    assert.equal(w.readPhone("a.md"), "a, changed on the computer\n");
    assert.equal(w.readPhone("new/d.md"), "d\n");
    assert.equal(w.readPhone("c.md"), null);
    assert.deepEqual(w.log(), ["from the computer", "first"]);
  });

  it("merges changes to different files, and stops at a file that both changed until a person says what it holds", async () => {
    const w = setup({ "a.md": "a\n", "b.md": "b\n", "both.md": "start\n" });
    await w.syncPhone();
    w.writePc("a.md", "a from the computer\n");
    w.writePc("both.md", "the computer's version\n");
    w.pushPc();
    w.writePhone("b.md", "b from the phone\n");
    w.writePhone("both.md", "the phone's version\n");
    const result = await w.syncPhone();

    // Nothing was taken, sent or written
    assert.deepEqual([result.conflicts, result.downloaded, result.uploaded], [["both.md"], [], []]);
    assert.deepEqual([w.readPhone("a.md"), w.readPhone("b.md"), w.readPhone("both.md")], ["a\n", "b from the phone\n", "the phone's version\n"]);
    assert.deepEqual(w.log(), ["from the computer", "first"]);
    assert.deepEqual(await conflictsOf(w.options()), [
      { path: "both.md", theirs: { oid: server.git(path.basename(w.url), "rev-parse", "main:both.md"), mode: "100644" }, theirsSize: 23 },
    ]);

    // While it waits, a sync does not ask the remote
    const waiting = await w.syncPhone({ http: () => Promise.reject(new Error("the remote was asked")) });
    assert.deepEqual([waiting.conflicts, waiting.downloaded, waiting.uploaded], [["both.md"], [], []]);

    const fs = new NodeFs(w.phoneDir) as NodeFs & { discard?: (file: string) => Promise<void> };
    const discarded: Record<string, string | null> = {};
    fs.discard = async (file) => {
      discarded[file] = w.readPhone(file);
      await fs.remove(file);
    };
    await resolveOne(w.options({ fs }), "both.md", "theirs");
    assert.deepEqual(discarded, { "both.md": "the phone's version\n" });
    assert.equal(w.readPhone("both.md"), "the computer's version\n");
    assert.deepEqual(await conflictsOf(w.options()), []);

    const after = await w.syncPhone();
    assert.deepEqual([after.conflicts, after.downloaded, after.uploaded], [[], ["a.md"], ["b.md"]]);
    assert.equal(w.readPhone("a.md"), "a from the computer\n");
    assert.deepEqual(w.log(), ["from the phone", "from the computer", "first"]);
    w.pullPc();
    assert.deepEqual([w.readPc("b.md"), w.readPc("both.md")], ["b from the phone\n", "the computer's version\n"]);
    const again = await w.syncPhone();
    assert.deepEqual([again.downloaded, again.uploaded, again.conflicts], [[], [], []]);
    assert.equal(w.log().length, 3);
  });

  it("settles many files at once, with one request for the versions of the repository, and touches nothing unless each of them waits", async () => {
    const image = (byte: number): Buffer => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, byte, 10, 1, 10, 2, 10]);
    const w = setup({ "a.png": image(1), "b.png": image(1), "c.png": image(1), "d.md": "start\n" });
    await w.syncPhone();
    w.commitThere({ "a.png": image(2), "b.png": image(4), "c.png": image(2), "d.md": "the computer's\n" }, "from the computer");
    for (const name of ["a.png", "b.png", "c.png"]) {
      w.writePhone(name, image(3));
    }
    w.writePhone("d.md", "the phone's\n");
    assert.deepEqual((await w.syncPhone()).conflicts, ["a.png", "b.png", "c.png", "d.md"]);
    const bytes = (file: string): Buffer => readFileSync(path.join(w.phoneDir, file));

    await assert.rejects(
      resolve(
        w.options(),
        new Map<string, Choice>([
          ["a.png", "theirs"],
          ["e.md", "mine"],
        ]),
      ),
      /e\.md does not wait to be settled/,
    );
    assert.deepEqual(bytes("a.png"), image(3));

    const fetches: string[] = [];
    const told: string[][] = [];
    await resolve(
      w.options({
        http: fetchesOf(fetches),
        beforeWrite: (paths) => {
          told.push(paths);
          return Promise.resolve();
        },
      }),
      new Map<string, Choice>([
        ["a.png", "theirs"],
        ["b.png", "theirs"],
        ["c.png", "mine"],
        ["d.md", "theirs"],
      ]),
    );
    assert.equal(fetches.length, 1);
    assert.deepEqual(told, [["a.png", "b.png", "d.md"]]);
    assert.deepEqual([bytes("a.png"), bytes("b.png"), bytes("c.png"), w.readPhone("d.md")], [image(2), image(4), image(3), "the computer's\n"]);
    assert.deepEqual(await conflictsOf(w.options()), []);
    const after = await w.syncPhone();
    assert.deepEqual([after.conflicts, after.downloaded, after.uploaded], [[], [], ["c.png"]]);
  });

  it("sends the version that a person kept, or put together, over the version of the repository", async () => {
    const w = setup({ "kept.md": "start\n", "chosen.md": "one\n" });
    await w.syncPhone();
    w.writePc("kept.md", "the computer's\n");
    w.writePc("chosen.md", "ONE\n");
    w.pushPc();
    w.writePhone("kept.md", "the phone's\n");
    w.writePhone("chosen.md", "one!\n");
    const result = await w.syncPhone();
    assert.deepEqual(result.conflicts, ["chosen.md", "kept.md"]);

    await resolveOne(w.options(), "kept.md", "mine");
    assert.equal(w.readPhone("kept.md"), "the phone's\n");
    await assert.rejects(resolveOne(w.options(), "kept.md", "theirs"), /does not wait to be settled/);
    // The other one still waits, and with it everything
    const waiting = await w.syncPhone();
    assert.deepEqual([waiting.conflicts, waiting.uploaded], [["chosen.md"], []]);

    await resolveOne(w.options(), "chosen.md", new TextEncoder().encode("ONE!\n"));
    assert.equal(w.readPhone("chosen.md"), "ONE!\n");
    const after = await w.syncPhone();
    assert.deepEqual([after.conflicts, after.downloaded, after.uploaded.sort()], [[], [], ["chosen.md", "kept.md"]]);
    assert.deepEqual(w.log(), ["from the phone", "from the computer", "first"]);
    w.pullPc();
    assert.deepEqual([w.readPc("kept.md"), w.readPc("chosen.md")], ["the phone's\n", "ONE!\n"]);
  });

  it("stops again at a file that the repository changed once more after a person kept the version of the vault", async () => {
    const w = setup({ "note.md": "start\n" });
    await w.syncPhone();
    w.commitThere({ "note.md": "the computer's\n" }, "from the computer");
    w.writePhone("note.md", "the phone's\n");
    assert.deepEqual((await w.syncPhone()).conflicts, ["note.md"]);
    await resolveOne(w.options(), "note.md", "mine");
    w.commitThere({ "note.md": "the computer's, again\n" }, "again from the computer");

    const result = await w.syncPhone();
    assert.deepEqual([result.conflicts, result.uploaded, result.downloaded], [["note.md"], [], []]);
    assert.equal(w.readPhone("note.md"), "the phone's\n");
    const [waiting] = await conflictsOf(w.options());
    assert.equal(waiting.theirs.oid, server.git(path.basename(w.url), "rev-parse", "main:note.md"));
    await resolveOne(w.options(), "note.md", "theirs");
    assert.equal(w.readPhone("note.md"), "the computer's, again\n");
    const after = await w.syncPhone();
    assert.deepEqual([after.conflicts, after.uploaded, after.downloaded], [[], [], []]);
    assert.deepEqual(w.log(), ["again from the computer", "from the computer", "first"]);
  });

  it("lets a person settle a file by hand: by making it the version of the repository, by undoing the change of the vault, or by removing it", async () => {
    const w = setup({ "same.md": "start\n", "undone.md": "start\n", "gone.md": "start\n" });
    await w.syncPhone();
    w.commitThere({ "same.md": "there\n", "undone.md": "there\n", "gone.md": "there\n" }, "from the computer");
    w.writePhone("same.md", "here\n");
    w.writePhone("undone.md", "here\n");
    w.writePhone("gone.md", "here\n");
    assert.deepEqual((await w.syncPhone()).conflicts, ["gone.md", "same.md", "undone.md"]);

    w.writePhone("same.md", "there\n");
    assert.deepEqual((await w.syncPhone()).conflicts, ["gone.md", "undone.md"]);
    w.writePhone("undone.md", "start\n");
    w.removePhone("gone.md");
    const result = await w.syncPhone();
    // None of them holds a change of the vault any more, and a removal gives way to a change
    assert.deepEqual([result.conflicts, result.uploaded, result.downloaded.sort()], [[], [], ["gone.md", "undone.md"]]);
    assert.deepEqual([w.readPhone("same.md"), w.readPhone("undone.md"), w.readPhone("gone.md")], ["there\n", "there\n", "there\n"]);
    assert.deepEqual(w.log(), ["from the computer", "first"]);
  });

  it("puts together what both sides changed in different places of a text", async () => {
    const text = (second: string, last: string): string => `# Title\n${second}\nthree\nfour\nfive\n${last}\n`;
    const w = setup({ "note.md": text("two", "six"), "한글.md": text("둘", "여섯") });
    await w.syncPhone();
    w.writePc("note.md", text("two from the computer", "six"));
    w.writePc("한글.md", text("컴퓨터가 고친 둘", "여섯"));
    w.pushPc();
    w.writePhone("note.md", text("two", "six from the phone"));
    w.writePhone("한글.md", text("둘", "폰이 고친 여섯"));
    const fetches: string[] = [];
    const result = await w.syncPhone({ http: fetchesOf(fetches) });

    assert.deepEqual([result.merged.sort(), result.conflicts, result.downloaded], [["note.md", "한글.md"], [], []]);
    // What the remote holds of the two texts came with one request
    assert.equal(fetches.length, 1);
    assert.deepEqual(result.uploaded.sort(), ["note.md", "한글.md"]);
    assert.equal(w.readPhone("note.md"), text("two from the computer", "six from the phone"));
    assert.equal(w.readPhone("한글.md"), text("컴퓨터가 고친 둘", "폰이 고친 여섯"));
    assert.deepEqual(readdirSync(w.phoneDir).sort(), [".piecemeal", "note.md", "한글.md"]);
    w.pullPc();
    assert.equal(w.readPc("note.md"), text("two from the computer", "six from the phone"));
    assert.equal(w.readPc("한글.md"), text("컴퓨터가 고친 둘", "폰이 고친 여섯"));
    assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");

    const again = await w.syncPhone();
    assert.deepEqual([again.merged, again.downloaded, again.uploaded], [[], [], []]);
  });

  it("tells what each file that it changed held before it and holds after it, as the repository has the two", async () => {
    const w = setup({ "sent.md": "one\n", "taken.md": "two\n", "gone here.md": "three\n", "gone there.md": "four\n", "note.md": "a\nb\nc\nd\ne\n" });
    await w.syncPhone();
    const at = (rev: string): { oid: string; mode: string } => ({ oid: server.git(path.basename(w.url), "rev-parse", rev), mode: "100644" });
    const first = server.git(path.basename(w.url), "rev-parse", "main");
    w.writePc("taken.md", "two, from the computer\n");
    unlinkSync(path.join(w.pcDir, "gone here.md"));
    w.writePc("note.md", "A\nb\nc\nd\ne\n");
    w.pushPc();
    w.writePhone("sent.md", "one, from the phone\n");
    w.writePhone("new.md", "new\n");
    w.removePhone("gone there.md");
    w.writePhone("note.md", "a\nb\nc\nd\nE\n");
    const result = await w.syncPhone();
    assert.deepEqual(result.merged, ["note.md"]);
    assert.deepEqual(Object.fromEntries(result.versions), {
      "sent.md": { before: at(`${first}:sent.md`), beforeSize: 4, after: at("main:sent.md"), afterSize: 20 },
      "new.md": { before: null, beforeSize: null, after: at("main:new.md"), afterSize: 4 },
      "taken.md": { before: at(`${first}:taken.md`), beforeSize: 4, after: at("main:taken.md"), afterSize: 23 },
      "gone here.md": { before: at(`${first}:gone here.md`), beforeSize: 6, after: null, afterSize: null },
      "gone there.md": { before: at(`${first}:gone there.md`), beforeSize: 5, after: null, afterSize: null },
      // Both changes, as both sides hold the text now
      "note.md": { before: at(`${first}:note.md`), beforeSize: 10, after: at("main:note.md"), afterSize: 10 },
    });
    assert.equal(w.readPhone("note.md"), "A\nb\nc\nd\nE\n");

    const again = await w.syncPhone();
    assert.equal(again.versions.size, 0);
  });

  it("takes the text of the remote when it holds the change of the vault too", async () => {
    const w = setup({ "note.md": "one\ntwo\nthree\nfour\nfive\n" });
    await w.syncPhone();
    w.writePc("note.md", "ONE\ntwo\nthree\nfour\nFIVE\n");
    w.pushPc();
    w.writePhone("note.md", "ONE\ntwo\nthree\nfour\nfive\n");
    const result = await w.syncPhone();
    assert.deepEqual([result.merged, result.uploaded, result.conflicts], [["note.md"], [], []]);
    assert.equal(w.readPhone("note.md"), "ONE\ntwo\nthree\nfour\nFIVE\n");
    assert.deepEqual(w.log(), ["from the computer", "first"]);
    const again = await w.syncPhone();
    assert.deepEqual([again.merged, again.downloaded, again.uploaded], [[], [], []]);
  });

  it("stops at what is not a text, and at a text when it is told not to put texts together", async () => {
    const image = (byte: number): Buffer => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, byte, 10, 1, 10, 2, 10]);
    const w = setup({ "image.png": image(1), "note.md": "one\ntwo\nthree\nfour\n" });
    await w.syncPhone();
    w.writePc("image.png", image(2));
    w.writePc("note.md", "ONE\ntwo\nthree\nfour\n");
    w.pushPc();
    w.writePhone("image.png", image(3));
    w.writePhone("note.md", "one\ntwo\nthree\nFOUR\n");
    const result = await w.syncPhone({ mergeText: false });
    assert.deepEqual([result.merged, result.conflicts], [[], ["image.png", "note.md"]]);
    assert.equal(w.readPhone("note.md"), "one\ntwo\nthree\nFOUR\n");
    assert.deepEqual(readFileSync(path.join(w.phoneDir, "image.png")), image(3));
    assert.deepEqual(
      (await conflictsOf(w.options())).map((c) => [c.path, c.theirsSize]),
      [
        ["image.png", 11],
        ["note.md", 19],
      ],
    );

    await resolveOne(w.options(), "image.png", "theirs");
    await resolveOne(w.options(), "note.md", "mine");
    assert.deepEqual(readFileSync(path.join(w.phoneDir, "image.png")), image(2));
    const after = await w.syncPhone({ mergeText: false });
    assert.deepEqual([after.conflicts, after.uploaded, after.downloaded], [[], ["note.md"], []]);
    w.pullPc();
    assert.deepEqual(readFileSync(path.join(w.pcDir, "image.png")), image(2));
    assert.equal(w.readPc("note.md"), "one\ntwo\nthree\nFOUR\n");
  });

  it("writes no text that it put together while another file waits for a person", async () => {
    const image = (byte: number): Buffer => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, byte, 10, 1, 10, 2, 10]);
    const w = setup({ "image.png": image(1), "note.md": "one\ntwo\nthree\nfour\n" });
    await w.syncPhone();
    w.writePc("image.png", image(2));
    w.writePc("note.md", "ONE\ntwo\nthree\nfour\n");
    w.pushPc();
    w.writePhone("image.png", image(3));
    w.writePhone("note.md", "one\ntwo\nthree\nFOUR\n");
    const result = await w.syncPhone();
    assert.deepEqual([result.merged, result.conflicts, result.downloaded, result.uploaded], [[], ["image.png"], [], []]);
    assert.equal(w.readPhone("note.md"), "one\ntwo\nthree\nFOUR\n");

    await resolveOne(w.options(), "image.png", "mine");
    const after = await w.syncPhone();
    assert.deepEqual([after.merged, after.conflicts, after.uploaded.sort()], [["note.md"], [], ["image.png", "note.md"]]);
    assert.equal(w.readPhone("note.md"), "ONE\ntwo\nthree\nFOUR\n");
    w.pullPc();
    assert.deepEqual(readFileSync(path.join(w.pcDir, "image.png")), image(3));
    assert.equal(w.readPc("note.md"), "ONE\ntwo\nthree\nFOUR\n");
  });

  it("asks nothing before it stops at a file that both sides changed, and names a text that it is to put together", async () => {
    const image = (byte: number): Buffer => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, byte, 10, 1, 10, 2, 10]);
    const w = setup({ "pic.png": image(1), "text.md": "one\ntwo\n" });
    await w.syncPhone();
    w.commitThere({ "pic.png": image(2), "text.md": "one\nthe computer's two\n" }, "from the computer");
    w.writePhone("pic.png", image(3));
    w.writePhone("text.md", "one\nthe phone's two\n");
    const plans: Plan[] = [];
    const confirm = (plan: Plan): Promise<boolean> => {
      plans.push(plan);
      return Promise.resolve(false);
    };
    const result = await w.syncPhone({ confirm });
    assert.deepEqual([result.conflicts, plans], [["pic.png", "text.md"], []]);

    // A text that may still be put together is named before that was tried
    await resolveOne(w.options(), "pic.png", "theirs");
    await resolveOne(w.options(), "text.md", "theirs");
    w.commitThere({ "text.md": "ONE\nthe computer's two\n" }, "again from the computer");
    w.writePhone("text.md", "one\nthe computer's two\nthree\n");
    await assert.rejects(w.syncPhone({ confirm }), CancelledError);
    assert.deepEqual(plans, [{ first: false, tracked: 2, take: 0, send: 0, removeHere: [], removeThere: [], replace: [], drop: [], bothChanged: ["text.md"], links: [] }]);
  });

  it("knows a file that a sync wrote before it was cut off, and stops at one that was cut off as it was written", async () => {
    const bin = (byte: number): Buffer => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, byte, byte, byte, byte, byte, byte]);
    const all = ["g.png", "h.png", "i.png", "j.png"];
    const w = setup({ ...Object.fromEntries(all.map((file) => [file, bin(1)])), "k.md": "a\nb\nc\nd\ne\nf\n" });
    await w.syncPhone();
    w.commitThere({ ...Object.fromEntries(all.map((file) => [file, bin(2)])), "k.md": "A\nb\nc\nd\ne\nf\n" }, "computer, first change");
    // The sync takes the files, and the app is stopped before it notes what was agreed on. Of what it
    // notes for itself, only what it wrote before it took the first file is on the device.
    const killed = new NodeFs(w.phoneDir);
    const write = killed.write.bind(killed);
    let taking = false;
    killed.write = async (file, data) => {
      taking = taking || !file.startsWith(".piecemeal/");
      if (taking && file.startsWith(".piecemeal/")) {
        return;
      }
      await write(file, data);
    };
    const cut = await w.syncPhone({ fs: killed });
    assert.deepEqual(cut.downloaded.sort(), [...all, "k.md"]);
    // Three of them were cut off as they were written
    writeFileSync(path.join(w.phoneDir, "h.png"), bin(2).subarray(0, 7));
    writeFileSync(path.join(w.phoneDir, "j.png"), bin(2).subarray(0, 6));
    writeFileSync(path.join(w.phoneDir, "k.md"), "A\nb\nc\n");
    // What the cut-off sync put there whole is no change of the phone to a person who looks, either
    assert.deepEqual(
      (await w.changesPhone()).changes.map((change) => change.path),
      ["h.png", "j.png", "k.md"],
    );

    w.commitThere({ "g.png": bin(5), "h.png": bin(5) }, "computer, second change");
    const result = await w.syncPhone();
    // g.png and i.png hold what the sync was to write: they are no change of the phone. The other three hold something
    // else, and the remote changed them since what was agreed on. The text is not put together: what is missing of it
    // would be taken for lines that the phone took away.
    assert.deepEqual([result.conflicts, result.merged, result.downloaded, result.uploaded], [["h.png", "j.png", "k.md"], [], [], []]);
    assert.equal(w.readPhone("k.md"), "A\nb\nc\n");

    for (const file of ["h.png", "j.png", "k.md"]) {
      await resolveOne(w.options(), file, "theirs");
    }
    const after = await w.syncPhone();
    assert.deepEqual([after.conflicts, after.downloaded, after.uploaded], [[], ["g.png"], []]);
    assert.deepEqual(
      all.map((file) => readFileSync(path.join(w.phoneDir, file))),
      [bin(5), bin(5), bin(2), bin(2)],
    );
    assert.equal(w.readPhone("k.md"), "A\nb\nc\nd\ne\nf\n");
    // Nothing is noted as still to be written once a sync came to its end
    const state = JSON.parse(readFileSync(path.join(w.phoneDir, ".piecemeal/state.json"), "utf8")) as { taking?: unknown };
    assert.equal(state.taking, undefined);
    const again = await w.syncPhone();
    assert.deepEqual([again.conflicts, again.downloaded, again.uploaded], [[], [], []]);
  });

  it("stops at a text that it put together and that was cut off as it was written, and puts together again one that was not", async () => {
    const lines = (first: string, middle: string): string => `${first}\nb\nc\n${middle}\ne\nf\n`;
    const w = setup({ "a.md": lines("a", "d"), "b.md": lines("a", "d"), "c.md": lines("a", "d") });
    await w.syncPhone();
    w.commitThere({ "a.md": lines("A", "d"), "b.md": lines("A", "d"), "c.md": lines("A", "d") }, "from the computer");
    for (const file of ["a.md", "b.md", "c.md"]) {
      w.writePhone(file, lines("a", "D"));
    }
    // The app is stopped in the middle of the second text: nothing reaches the disk after that
    const killed = new NodeFs(w.phoneDir);
    const write = killed.write.bind(killed);
    let dead = false;
    killed.write = async (file, data) => {
      if (!dead) {
        dead = file === "b.md";
        await write(file, dead ? data.subarray(0, 8) : data);
      }
      if (dead) {
        throw new Error("stopped");
      }
    };
    await assert.rejects(w.syncPhone({ fs: killed }), /stopped/);
    assert.deepEqual(["a.md", "b.md", "c.md"].map((file) => w.readPhone(file)), [lines("A", "D"), "A\nb\nc\nD\n", lines("a", "D")]);

    // Put together, the text would have gone to the repository without its last lines
    const result = await w.syncPhone();
    assert.deepEqual([result.conflicts, result.merged, result.uploaded], [["b.md"], [], []]);
    await resolveOne(w.options(), "b.md", "theirs");
    const after = await w.syncPhone();
    assert.deepEqual([after.conflicts, after.merged.sort(), after.uploaded.sort()], [[], ["a.md", "c.md"], ["a.md", "c.md"]]);
    w.pullPc();
    assert.deepEqual(["a.md", "b.md", "c.md"].map((file) => w.readPc(file)), [lines("A", "D"), lines("A", "d"), lines("A", "D")]);
    const state = JSON.parse(readFileSync(path.join(w.phoneDir, ".piecemeal/state.json"), "utf8")) as { merging?: unknown };
    assert.equal(state.merging, undefined);
  });

  it("puts a text together that a person changed again after a sync that was stopped while it sent the result", async () => {
    const w = setup({ "note.md": "one\ntwo\nthree\nfour\nfive\n" });
    await w.syncPhone();
    w.commitThere({ "note.md": "ONE\ntwo\nthree\nfour\nfive\n" }, "from the computer");
    w.writePhone("note.md", "one\ntwo\nthree\nfour\nFIVE\n");
    const killed = new NodeFs(w.phoneDir);
    const write = killed.write.bind(killed);
    let dead = false;
    killed.write = (file, data) => (dead ? Promise.reject(new Error("stopped")) : write(file, data));
    const http: SyncOptions["http"] = (request) => {
      dead = request.url.endsWith("/git-receive-pack");
      return dead ? Promise.reject(new Error("stopped")) : nodeHttp(request);
    };
    await assert.rejects(w.syncPhone({ fs: killed, http }), /stopped/);
    w.writePhone("note.md", "ONE\ntwo\nTHREE\nfour\nFIVE\n");
    const result = await w.syncPhone();
    assert.deepEqual([result.merged, result.conflicts], [["note.md"], []]);
    w.pullPc();
    assert.equal(w.readPc("note.md"), "ONE\ntwo\nTHREE\nfour\nFIVE\n");
  });

  it("changes nothing when the answer that names the branches is cut off", async () => {
    const w = setup({ "a.md": "a\n" });
    await w.syncPhone();
    w.writePhone("a.md", "a from the phone\n");
    const state = (): string => readFileSync(path.join(w.phoneDir, ".piecemeal/state.json"), "utf8");
    const before = state();
    for (const keep of [0, 0.5]) {
      const http: SyncOptions["http"] = async (request) => {
        const response = await nodeHttp(request);
        const asksForBranches = Buffer.from(request.body ?? []).includes("command=ls-refs");
        // The first line of the two that name HEAD and the branch, or nothing at all
        return asksForBranches ? { ...response, body: response.body.subarray(0, keep === 0 ? 0 : parseInt(Buffer.from(response.body.subarray(0, 4)).toString(), 16)) } : response;
      };
      await assert.rejects(w.syncPhone({ http }), /cut off/);
      assert.equal(state(), before);
    }
    assert.deepEqual((await w.syncPhone()).uploaded, ["a.md"]);
  });

  it("stops at a name that is not UTF-8, and leaves it as the repository has it", async () => {
    const w = setup({ "a.md": "a\n" });
    await w.syncPhone();
    const repo = path.basename(w.url);
    const blob = server.gitWith("euc-kr\n", repo, "hash-object", "-w", "--stdin");
    const entry = (name: Buffer): Buffer => Buffer.concat([Buffer.from("100644 "), name, Buffer.from([0]), Buffer.from(blob, "hex")]);
    // Two names of a letter each, as an old Korean Windows writes them. Read as UTF-8 they are the same.
    const tree = server.gitWith(Buffer.concat([entry(Buffer.from([0xb0, 0xa1])), entry(Buffer.from([0xb3, 0xaa]))]), repo, "hash-object", "-t", "tree", "-w", "--stdin");
    const commit = server.git(repo, "commit-tree", tree, "-p", "main", "-m", "old names");
    server.git(repo, "update-ref", "refs/heads/main", commit);
    w.writePhone("b.md", "b\n");
    await assert.rejects(w.syncPhone(), /not UTF-8/);
    assert.equal(server.git(repo, "rev-parse", "main"), commit);
    assert.deepEqual([w.readPhone("a.md"), w.readPhone("b.md")], ["a\n", "b\n"]);
  });

  it("takes a version of the repository that is too large for one answer in pieces, when a person keeps it", async () => {
    const bin = (byte: number, size: number): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, byte]), Buffer.alloc(size - 6, byte)]);
    const w = setup({ "big.png": bin(1, 11) });
    await w.syncPhone();
    w.commitThere({ "big.png": bin(2, 20_000) }, "from the computer");
    w.writePhone("big.png", bin(3, 11));
    const result = await w.syncPhone();
    assert.deepEqual([result.conflicts, result.downloaded, result.uploaded], [["big.png"], [], []]);

    const asked: string[] = [];
    await resolveOne(
      w.options({
        largeBlob: async (file, to) => {
          asked.push(`${file.path} ${file.size}`);
          await new NodeFs(w.phoneDir).write(to, bin(2, 20_000));
          return true;
        },
      }),
      "big.png",
      "theirs",
    );
    assert.deepEqual(asked, ["big.png 20000"]);
    assert.deepEqual(readFileSync(path.join(w.phoneDir, "big.png")), bin(2, 20_000));
    const after = await w.syncPhone();
    assert.deepEqual([after.conflicts, after.downloaded, after.uploaded, after.tooLargeThere, after.tooLargeChanged], [[], [], [], [], []]);
  });

  it("puts a text together again after a sync that stopped before it sent the result", async () => {
    const w = setup({ "note.md": "one\ntwo\nthree\nfour\nfive\n" });
    await w.syncPhone();
    w.writePc("note.md", "ONE\ntwo\nthree\nfour\nfive\n");
    w.pushPc();
    w.writePhone("note.md", "one\ntwo\nthree\nfour\nFIVE\n");
    await assert.rejects(
      w.syncPhone({
        http: (request) => (request.url.endsWith("/git-receive-pack") ? Promise.reject(new Error("no network")) : nodeHttp(request)),
      }),
      /no network/,
    );
    assert.equal(w.readPhone("note.md"), "ONE\ntwo\nthree\nfour\nFIVE\n");
    const result = await w.syncPhone();
    assert.deepEqual([result.merged, result.uploaded, result.conflicts], [["note.md"], ["note.md"], []]);
    w.pullPc();
    assert.equal(w.readPc("note.md"), "ONE\ntwo\nthree\nfour\nFIVE\n");
  });

  it("sends a change with the next sync when the one before failed while it sent", async () => {
    const w = setup({ "a.md": "a\n", "b.md": "b\n" });
    await w.syncPhone();
    w.writePhone("a.md", "a from the phone\n");
    w.removePhone("b.md");
    w.writePhone("new.md", "new\n");
    await assert.rejects(
      w.syncPhone({
        http: (request) => (request.url.endsWith("/git-receive-pack") ? Promise.reject(new Error("no network")) : nodeHttp(request)),
      }),
      /no network/,
    );
    const result = await w.syncPhone();
    assert.deepEqual([result.uploaded.sort(), result.deletedThere], [["a.md", "new.md"], ["b.md"]]);
    w.pullPc();
    assert.deepEqual([w.readPc("a.md"), w.readPc("b.md"), w.readPc("new.md")], ["a from the phone\n", null, "new\n"]);
  });

  it("has an editor write what it did not write yet, before the sync looks and before a file is written", async () => {
    const w = setup({ "a.md": "1\n2\n3\n4\n5\n", "b.md": "1\n2\n3\n4\n5\n" });
    await w.syncPhone();
    w.commitThere({ "a.md": "1\n2\n3\n4\nthere\n", "b.md": "1\n2\n3\n4\nthere\n" });
    // One note was typed in before the sync, and one while the answer came
    const unsaved = new Map([["a.md", "here\n2\n3\n4\n5\n"]]);
    const flush = async (path?: string): Promise<void> => {
      for (const [name, text] of unsaved) {
        if (path === undefined || path === name) {
          w.writePhone(name, text);
          unsaved.delete(name);
        }
      }
    };
    const beforeWrite = async (): Promise<void> => {
      unsaved.set("b.md", "here\n2\n3\n4\n5\n");
    };
    const result = await w.syncPhone({ flush, beforeWrite });
    assert.deepEqual([result.merged, result.busy], [["a.md"], ["b.md"]]);
    assert.equal(w.readPhone("b.md"), "here\n2\n3\n4\n5\n");
    assert.deepEqual((await w.syncPhone({ flush })).merged, ["b.md"]);
    for (const name of ["a.md", "b.md"]) {
      assert.equal(w.readPhone(name), "here\n2\n3\n4\nthere\n");
    }
  });

  it("starts over when another device sent something while the sync ran", async () => {
    const w = setup({ "a.md": "a\n", "b.md": "b\n" });
    await w.syncPhone();
    w.writePhone("a.md", "a from the phone\n");
    let pushes = 0;
    const result = await w.syncPhone({
      http: (request) => {
        if (request.url.endsWith("/git-receive-pack") && ++pushes === 1) {
          // The computer is a moment faster
          w.writePc("b.md", "b from the computer\n");
          w.pushPc();
        }
        return nodeHttp(request);
      },
    });
    assert.equal(pushes, 2);
    assert.deepEqual([result.uploaded, result.downloaded], [["a.md"], ["b.md"]]);
    assert.equal(w.readPhone("b.md"), "b from the computer\n");
    assert.deepEqual(w.log(), ["from the phone", "from the computer", "first"]);
    w.pullPc();
    assert.equal(w.readPc("a.md"), "a from the phone\n");
    // The commit that was refused stays on the server until it tidies up, and nothing points to it
    assert.match(server.git(path.basename(w.url), "fsck", "--strict"), /^dangling commit [0-9a-f]{40}$/);
  });

  it("lets a change win over a removal, on either side", async () => {
    const w = setup({ "x.md": "x\n", "y.md": "y\n" });
    await w.syncPhone();
    unlinkSync(path.join(w.pcDir, "x.md"));
    w.writePc("y.md", "y changed on the computer\n");
    w.pushPc();
    w.writePhone("x.md", "x changed on the phone\n");
    w.removePhone("y.md");
    await w.syncPhone();
    assert.equal(w.readPhone("y.md"), "y changed on the computer\n");
    w.pullPc();
    assert.equal(w.readPc("x.md"), "x changed on the phone\n");
    assert.equal(w.readPc("y.md"), "y changed on the computer\n");
  });

  it("does not send a new file that is too large, and writes it into .gitignore", async () => {
    const w = setup({ "a.md": "a\n", ".gitignore": "*.tmp\n" });
    await w.syncPhone();
    w.writePhone("Attachments/[big] video.mp4", Buffer.alloc(20_000, 1));
    w.writePhone("small.md", "small\n");
    w.writePhone("scratch.tmp", "ignored\n");
    const result = await w.syncPhone();
    assert.deepEqual(result.tooLargeIgnored, ["Attachments/[big] video.mp4"]);
    assert.deepEqual(result.uploaded.sort(), [".gitignore", "small.md"]);
    assert.ok(existsSync(path.join(w.phoneDir, "Attachments/[big] video.mp4")));

    w.pullPc();
    assert.equal(w.readPc("Attachments/[big] video.mp4"), null);
    assert.equal(w.readPc("scratch.tmp"), null);
    const gitignore = w.readPc(".gitignore")!;
    assert.ok(gitignore.startsWith("*.tmp\n"));
    assert.ok(gitignore.includes(BLOCK_START));
    // The line means the same to git: the file is ignored there too
    w.writePc("Attachments/[big] video.mp4", "x");
    assert.equal(server.git(path.basename(w.pcDir), "status", "--porcelain"), "");

    const again = await w.syncPhone();
    assert.deepEqual([again.tooLargeIgnored, again.uploaded], [[], []]);
  });

  it("leaves a file of the remote that is too large out of the vault, and does not remove it from the remote", async () => {
    const w = setup({ "a.md": "a\n", "huge.bin": Buffer.alloc(50_000, 7) });
    const first = await w.syncPhone();
    assert.deepEqual(first.tooLargeThere, ["huge.bin"]);
    assert.equal(w.readPhone("huge.bin"), null);
    w.writePhone("a.md", "a changed\n");
    await w.syncPhone();
    w.pullPc();
    assert.equal(readFileSync(path.join(w.pcDir, "huge.bin")).length, 50_000);
    assert.equal(w.readPc("a.md"), "a changed\n");
  });

  it("leaves a file of the vault as it is when the remote made it too large to come, and does not send it back over that version", async () => {
    const w = setup({ "a.md": "a\n", "grown.bin": Buffer.alloc(100, 0) });
    await w.syncPhone();
    w.commitThere({ "grown.bin": Buffer.alloc(50_000, 0) });
    const sizeThere = (): string => server.git(path.basename(w.url), "cat-file", "-s", "main:grown.bin");
    // Every sync says so, and none of them takes the old version of the vault for a change of this device
    for (let n = 0; n < 2; n++) {
      const result = await w.syncPhone();
      assert.deepEqual([result.tooLargeThere, result.downloaded, result.uploaded], [["grown.bin"], [], []], `sync ${n}`);
      assert.equal(readFileSync(path.join(w.phoneDir, "grown.bin")).length, 100);
      assert.equal(sizeThere(), "50000");
    }
    // What the phone makes of the file later is a change of both sides: the sync waits for a person
    w.writePhone("grown.bin", Buffer.concat([Buffer.alloc(99, 0), Buffer.from([1])]));
    const result = await w.syncPhone();
    assert.deepEqual([result.conflicts, result.tooLargeThere, result.uploaded], [["grown.bin"], [], []]);
    assert.equal(sizeThere(), "50000");
    // Too large to come in one piece, with no other way to have it: nothing is touched
    await assert.rejects(resolveOne(w.options(), "grown.bin", "theirs"), /too large to come to this device/);
    assert.equal(readFileSync(path.join(w.phoneDir, "grown.bin")).length, 100);
    // Once the limit lets it in, the version of the remote comes
    const raised = { maxFileBytes: 100_000, batchBytes: 100_000 };
    await resolveOne(w.options(raised), "grown.bin", "theirs");
    assert.equal(readFileSync(path.join(w.phoneDir, "grown.bin")).length, 50_000);
    const after = await w.syncPhone(raised);
    assert.deepEqual([after.conflicts, after.downloaded, after.uploaded, after.tooLargeThere], [[], [], [], []]);
  });

  it("stops at a new file under the name of one that was left out for its size", async () => {
    const w = setup({ "huge.bin": Buffer.alloc(20_000, 1), "a.md": "a\n" }, true);
    assert.deepEqual((await w.syncPhone()).tooLargeThere, ["huge.bin"]);
    w.writePhone("huge.bin", "mine\n");
    const result = await w.syncPhone();
    assert.deepEqual([result.conflicts, result.uploaded], [["huge.bin"], []]);
    await resolveOne(w.options(), "huge.bin", "mine");
    assert.deepEqual((await w.syncPhone()).uploaded, ["huge.bin"]);
    assert.deepEqual((await w.syncPhone()).conflicts, []);
  });

  it("does not send what a stopped sync left of a file that came in pieces", async () => {
    const w = setup({ "a.md": "a\n" });
    await w.syncPhone();
    w.writePhone("dir/film.mp4.piecemeal-part", "half\n");
    assert.deepEqual((await w.syncPhone()).uploaded, []);
    assert.deepEqual((await w.changesPhone()).changes, []);
  });

  it("knows how large a file was that grew too large, so that it is not asked for whole when it is reverted", async () => {
    const w = setup({ "a.md": "a\n" });
    w.writePhone("big.bin", Buffer.alloc(20_000, 1));
    await w.syncPhone({ maxFileBytes: 30_000, batchBytes: 30_000 });
    w.writePhone("big.bin", Buffer.alloc(21_000, 2));
    for (let i = 0; i < 2; i++) {
      assert.deepEqual((await w.syncPhone()).tooLargeChanged, ["big.bin"]);
    }
    const { changes } = await w.changesPhone();
    assert.deepEqual(changes.map(({ path, beforeSize, size }) => [path, beforeSize, size]), [["big.bin", 20_000, 21_000]]);
    assert.deepEqual(await revert(w.options(), changes), { reverted: [], left: ["big.bin"] });
  });

  it("takes a file that was too large once the limit lets it in, and asks nothing about it until then", async () => {
    const w = setup({ "a.md": "a\n", "huge.bin": Buffer.alloc(50_000, 7) });
    const first = await w.syncPhone();
    assert.deepEqual([first.downloaded, first.tooLargeThere], [["a.md"], ["huge.bin"]]);

    // The same limit: the file is not asked about again, and nothing is said
    const before = server.responseSizes.length;
    const second = await w.syncPhone({
      sizes: async () => {
        throw new Error("the sizes were asked for");
      },
    });
    assert.deepEqual([second.downloaded, second.tooLargeThere, second.uploaded, second.deletedThere], [[], [], [], []]);
    assert.equal(server.responseSizes.length - before, 1);

    const third = await w.syncPhone({ maxFileBytes: 100_000 });
    assert.deepEqual([third.downloaded, third.tooLargeThere, third.uploaded], [["huge.bin"], [], []]);
    assert.equal(readFileSync(path.join(w.phoneDir, "huge.bin")).length, 50_000);
    const fourth = await w.syncPhone({ maxFileBytes: 100_000 });
    assert.deepEqual([fourth.downloaded, fourth.uploaded, fourth.deletedThere], [[], [], []]);
    assert.deepEqual(w.log(), ["first"]);
  });

  it("keeps batches small on a host that does not tell the sizes, by what came before", async () => {
    const files: Record<string, string | Buffer> = {};
    for (let i = 0; i < 24; i++) {
      files[`notes/note ${i}.md`] = `note ${i}\n${"some text of a note. ".repeat(40)}${Math.random()}\n`;
      files[`pictures/picture ${i}.png`] = Buffer.from(Array.from({ length: 3000 }, () => Math.floor(Math.random() * 256)));
    }
    const w = setup(files);
    const before = server.responseSizes.length;
    const result = await w.syncPhone({ sizes: undefined });
    assert.equal(result.downloaded.length, 48);
    const responses = server.responseSizes.slice(before);
    // Notes of 850 bytes come several at a time, pictures of 3000 bytes one at a time
    assert.ok(responses.length < 48, `${responses.length} requests`);
    assert.ok(Math.max(...responses) < 8_000, `largest response ${Math.max(...responses)}`);
    for (const file of Object.keys(files)) {
      assert.equal(server.git(path.basename(w.phoneDir), "hash-object", file), server.git(path.basename(w.url), "rev-parse", `main:${file}`));
    }
  });

  it("leaves out a file that ends the app as it comes, where the host does not tell its size", async () => {
    const w = setup({ "a.md": "a\n", "small.bin": Buffer.alloc(200, 1), "deadly.bin": Buffer.alloc(3000, 2) });
    const deadly = server.git(path.basename(w.url), "rev-parse", "main:deadly.bin");
    // An app that ends does nothing any more: neither a request nor a write
    const run = async (): Promise<{ ended: boolean; result?: SyncResult }> => {
      let ended = false;
      let end = (): void => undefined;
      const over = new Promise<{ ended: boolean }>((resolve) => {
        end = () => {
          ended = true;
          resolve({ ended });
        };
      });
      const fs = new NodeFs(w.phoneDir);
      const syncing = w.syncPhone({
        sizes: undefined,
        fs,
        http: async (request) => {
          if (request.body !== undefined && Buffer.from(request.body).toString("latin1").includes(`want ${deadly}`) && !Buffer.from(request.body).toString("latin1").includes("filter")) {
            end();
            return new Promise(() => undefined);
          }
          const response = await nodeHttp(request);
          // Some versions of git tell sizes whatever they are set to
          return { ...response, body: new Uint8Array(Buffer.from(Buffer.from(response.body).toString("latin1").replace("object-info", "nothing-new"), "latin1")) };
        },
      });
      return Promise.race([
        syncing.then((result) => ({ ended, result })),
        over,
      ]);
    };
    assert.equal((await run()).ended, true);
    assert.equal((await run()).ended, true);
    const { ended, result } = await run();
    assert.deepEqual([ended, result?.tooLargeThere], [false, ["deadly.bin"]]);
    assert.deepEqual([w.readPhone("a.md"), w.readPhone("small.bin")?.length, w.readPhone("deadly.bin")], ["a\n", 200, null]);
    assert.equal(existsSync(path.join(w.phoneDir, ".piecemeal/getting.json")), false);
    // Not asked for again, and not taken for removed
    const again = await run();
    assert.deepEqual([again.ended, again.result?.deletedThere, again.result?.uploaded], [false, [], []]);
    assert.deepEqual(w.pathsThere(), ["a.md", "deadly.bin", "small.bin"]);
  });

  it("asks a server for the sizes that tells them as git does, and leaves a file out that is too large", { skip: !isGit(32) }, async () => {
    const files: Record<string, Buffer> = { "huge.bin": Buffer.alloc(20_000, 9) };
    for (let i = 0; i < 6; i++) {
      files[`image ${i}.png`] = Buffer.from(Array.from({ length: 3_000 }, () => Math.floor(Math.random() * 256)));
    }
    const w = setup(files, true);
    server.responseSizes.length = 0;
    const result = await w.syncPhone({ sizes: undefined });
    assert.deepEqual(result.tooLargeThere, ["huge.bin"]);
    assert.equal(result.downloaded.length, 6);
    assert.equal(w.readPhone("huge.bin"), null);
    // Six images of 3 kB in batches of 4 kB: one to a response, and the file of 20 kB in none
    assert.ok(Math.max(...server.responseSizes) < 5_000, `a response of ${Math.max(...server.responseSizes)} bytes`);
    // The file stays on the remote, and comes when the limit lets it in
    w.writePhone("note.md", "note\n");
    await w.syncPhone({ sizes: undefined });
    assert.ok(w.pathsThere().includes("huge.bin"));
    const raised = await w.syncPhone({ sizes: undefined, maxFileBytes: 50_000 });
    assert.deepEqual(raised.downloaded, ["huge.bin"]);
  });

  it("gives the name and the token to a server that asks for them", async () => {
    const w = setup({ "a.md": "a\n" });
    server.credentials = "누구:secret token";
    try {
      await assert.rejects(w.syncPhone(), /the server wants a token \(401\)/);
      await assert.rejects(w.syncPhone({ remote: { url: w.url, token: "secret token" } }), /the server refuses the token \(401\)/);
      const remote = remoteOf(w.url.replace("//", `//${encodeURIComponent("누구")}@`), "secret token");
      assert.equal(remote.url, w.url);
      const result = await w.syncPhone({ remote });
      assert.deepEqual(result.downloaded, ["a.md"]);
      w.writePhone("b.md", "b\n");
      assert.deepEqual((await w.syncPhone({ remote })).uploaded, ["b.md"]);
    } finally {
      server.credentials = null;
    }
    w.pullPc();
    assert.equal(w.readPc("b.md"), "b\n");
  });

  it("gets a file that is too large for one response through the way the host offers", async () => {
    const w = setup({ "huge.bin": Buffer.alloc(50_000, 7) });
    const fs = new NodeFs(w.phoneDir);
    const result = await w.syncPhone({
      largeBlob: async (file, to) => {
        // A host would be asked for ranges of bytes of the file at that commit. Here it is written in pieces.
        assert.equal(file.size, 50_000);
        assert.equal(server.git(path.basename(w.url), "rev-parse", `${file.commit}:${file.path}`), file.oid);
        await fs.remove(to);
        for (let at = 0; at < file.size; at += 16_000) {
          await fs.append(to, Buffer.alloc(Math.min(16_000, file.size - at), 7));
        }
        return true;
      },
    });
    assert.deepEqual([result.downloaded, result.tooLargeThere], [["huge.bin"], []]);
    assert.equal(readFileSync(path.join(w.phoneDir, "huge.bin")).length, 50_000);
    const again = await w.syncPhone();
    assert.deepEqual([again.downloaded, again.uploaded, again.tooLargeChanged], [[], [], []]);
  });

  it("does not send again what the remote has, when a folder gets another name", async () => {
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 4; i++) {
      files[`album/photo ${i}.jpg`] = Buffer.from(Array.from({ length: 3_000 }, () => Math.floor(Math.random() * 256)));
    }
    const w = setup(files);
    await w.syncPhone();
    renameSync(path.join(w.phoneDir, "album"), path.join(w.phoneDir, "photos"));
    w.writePhone("copy of a photo.jpg", files["album/photo 0.jpg"]);
    let sent = 0;
    const result = await w.syncPhone({
      http: (request) => {
        if (request.url.endsWith("/git-receive-pack")) {
          sent += request.body?.length ?? 0;
        }
        return nodeHttp(request);
      },
    });
    assert.equal(result.uploaded.length, 5);
    assert.equal(result.deletedThere.length, 4);
    // Twelve thousand bytes of photos got new names, and none of them went over the line again
    assert.ok(sent > 0 && sent < 1_500, `${sent} bytes were sent`);
    assert.deepEqual(w.pathsThere(), ["copy of a photo.jpg", "photos/photo 0.jpg", "photos/photo 1.jpg", "photos/photo 2.jpg", "photos/photo 3.jpg"]);
    w.pullPc();
    assert.deepEqual(readFileSync(path.join(w.pcDir, "photos/photo 3.jpg")), files["album/photo 3.jpg"]);
    assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");
  });

  it("takes a file above the limit that got another name for the file it was", async () => {
    const w = setup({ "video.mp4": Buffer.alloc(50_000, 7), "a.md": "a\n" });
    const fs = new NodeFs(w.phoneDir);
    const largeBlob: SyncOptions["largeBlob"] = async (file, to) => {
      await fs.write(to, Buffer.alloc(file.size, 7));
      return true;
    };
    await w.syncPhone({ largeBlob });
    const before = server.git(path.basename(w.url), "rev-parse", "main:video.mp4");
    mkdirSync(path.join(w.phoneDir, "Attachments"));
    renameSync(path.join(w.phoneDir, "video.mp4"), path.join(w.phoneDir, "Attachments/holiday.mp4"));
    const result = await w.syncPhone({ largeBlob });
    // Neither removed from the remote, nor written into .gitignore as a new file that is too large
    assert.deepEqual([result.uploaded, result.deletedThere, result.tooLargeIgnored], [["Attachments/holiday.mp4"], ["video.mp4"], []]);
    assert.deepEqual(w.pathsThere(), ["Attachments/holiday.mp4", "a.md"]);
    assert.equal(server.git(path.basename(w.url), "rev-parse", "main:Attachments/holiday.mp4"), before);
    assert.equal(w.readPhone(".gitignore"), null);
    const again = await w.syncPhone({ largeBlob });
    assert.deepEqual([again.uploaded, again.downloaded, again.deletedThere, again.tooLargeChanged], [[], [], [], []]);
    // Another file of another size that is too large is still not sent
    w.writePhone("other.mp4", Buffer.alloc(50_001, 8));
    const other = await w.syncPhone({ largeBlob });
    assert.deepEqual(other.tooLargeIgnored, ["other.mp4"]);
  });

  it("takes a file above the limit that both sides have for the same file, and does not write it into .gitignore", async () => {
    const w = setup({ "big.pdf": Buffer.alloc(50_000, 7), "other.pdf": Buffer.alloc(40_000, 3), "a.md": "a\n" });
    // A vault that has the files already, as after another kind of sync
    w.writePhone("big.pdf", Buffer.alloc(50_000, 7));
    w.writePhone("other.pdf", Buffer.alloc(41_000, 4));
    w.writePhone("a.md", "a\n");
    const fs = new NodeFs(w.phoneDir);
    const taken: string[] = [];
    const largeBlob: SyncOptions["largeBlob"] = async (file, to) => {
      taken.push(to);
      await fs.write(to, Buffer.alloc(file.size, 3));
      return true;
    };
    const result = await w.syncPhone({ largeBlob });
    // The one of the same size is the same file. The other one differs, and at a first sync the remote is right.
    assert.deepEqual([result.tooLargeIgnored, result.uploaded, result.downloaded, result.replaced, taken], [[], [], ["other.pdf"], ["other.pdf"], ["other.pdf"]]);
    assert.equal(w.readPhone(".gitignore"), null);
    assert.deepEqual(w.pathsThere(), ["a.md", "big.pdf", "other.pdf"]);
    assert.deepEqual(w.log(), ["first"]);
    assert.equal(statSync(path.join(w.phoneDir, "other.pdf")).size, 40_000);
    const again = await w.syncPhone({ largeBlob });
    assert.deepEqual([again.uploaded, again.downloaded, again.tooLargeChanged, again.tooLargeIgnored], [[], [], [], []]);

    // Later, a file that both sides made under one name: neither is sent nor taken over the other
    w.pullPc();
    w.writePc("late.pdf", Buffer.alloc(30_000, 1));
    w.pushPc();
    w.writePhone("late.pdf", Buffer.alloc(31_000, 2));
    const late = await w.syncPhone({ largeBlob });
    assert.deepEqual([late.tooLargeChanged, late.tooLargeIgnored, late.uploaded, late.downloaded], [["late.pdf"], [], [], []]);
    assert.equal(statSync(path.join(w.phoneDir, "late.pdf")).size, 31_000);
    assert.equal(w.readPhone(".gitignore"), null);
  });

  it("tells what changed in the vault since the last sync, without asking the remote or writing anything", async () => {
    const w = setup({
      "a.md": "a\n",
      "dir/b.md": "b\n",
      "dir/c.md": "c\n",
      "old name.md": "the same under another name\n",
      "big.bin": Buffer.alloc(20_000, 1),
      ".gitignore": "*.tmp\n",
    });
    // Never synced: nothing to hold the vault against
    w.writePhone("mine.md", "mine\n");
    assert.deepEqual(await w.changesPhone(), { synced: false, changes: [] });
    const fs = new NodeFs(w.phoneDir);
    await w.syncPhone({
      largeBlob: async (file, to) => {
        await fs.write(to, Buffer.alloc(file.size, 1));
        return true;
      },
    });
    assert.deepEqual(await w.changesPhone(), { synced: true, changes: [] });

    w.writePhone("a.md", "a, changed\n");
    w.writePhone("dir/new.md", "new\n");
    w.removePhone("dir/c.md");
    renameSync(path.join(w.phoneDir, "old name.md"), path.join(w.phoneDir, "new name.md"));
    w.writePhone("scratch.tmp", "left out by .gitignore\n");
    w.writePhone("sub/.git/HEAD", "what git keeps\n");
    // Written again with what it held: another time, and no change
    w.writePhone("dir/b.md", "b\n");
    // Too large to read: its size tells
    w.writePhone("big.bin", Buffer.alloc(21_000, 2));
    const before = readFileSync(path.join(w.phoneDir, ".piecemeal/state.json"), "utf8");
    const written: string[] = [];
    const watched = new NodeFs(w.phoneDir);
    const write = watched.write.bind(watched);
    watched.write = (file, data) => {
      written.push(file);
      return write(file, data);
    };
    const { synced, changes } = await w.changesPhone({ fs: watched });
    assert.equal(synced, true);
    assert.deepEqual(
      changes.map((change) => [change.path, change.kind, change.beforeSize, change.size]),
      [
        ["a.md", "changed", 2, 11],
        ["big.bin", "changed", 20_000, 21_000],
        ["dir/c.md", "removed", 2, null],
        ["dir/new.md", "new", null, 4],
        ["new name.md", "new", null, 28],
        ["old name.md", "removed", 28, null],
      ],
    );
    assert.equal(changes[0].before?.oid, server.git(path.basename(w.url), "rev-parse", "main:a.md"));
    assert.deepEqual([written, readFileSync(path.join(w.phoneDir, ".piecemeal/state.json"), "utf8") === before], [[], true]);

    // After the sync that sends them there is nothing left to tell
    const result = await w.syncPhone();
    assert.deepEqual(result.tooLargeChanged, ["big.bin"]);
    assert.deepEqual(
      (await w.changesPhone()).changes.map((change) => change.path),
      ["big.bin"],
    );
  });

  it("takes changes of the vault back to what it held at the last sync", async () => {
    const w = setup({
      "a.md": "a\n",
      "dir/b.md": "b\n",
      "dir/c.md": "c\n",
      "keep.md": "keep\n",
      "dir/same as c.md": "c\n",
      "big.bin": Buffer.alloc(20_000, 1),
    });
    const fs = new NodeFs(w.phoneDir) as NodeFs & { discard?: (file: string) => Promise<void> };
    const largeBlob: SyncOptions["largeBlob"] = async (file, to) => {
      await fs.write(to, Buffer.alloc(file.size, 1));
      return true;
    };
    await w.syncPhone({ largeBlob });
    w.writePhone("a.md", "a, changed\n");
    w.writePhone("keep.md", "keep, changed and not taken back\n");
    w.writePhone("new dir/deep/new.md", "new\n");
    w.removePhone("dir/c.md");
    w.removePhone("dir/same as c.md");
    w.writePhone("big.bin", Buffer.alloc(21_000, 2));
    const { changes } = await w.changesPhone();
    assert.deepEqual(
      changes.map((change) => change.path),
      ["a.md", "big.bin", "dir/c.md", "dir/same as c.md", "keep.md", "new dir/deep/new.md"],
    );
    // What gives way goes where it can be had back
    const discarded: Record<string, string | null> = {};
    fs.discard = async (file) => {
      discarded[file] = w.readPhone(file);
      await fs.remove(file);
    };
    let asked = 0;
    const options = w.options({
      fs,
      http: (request) => {
        asked++;
        return nodeHttp(request);
      },
    });
    const { reverted, left } = await revert(
      options,
      changes.filter((change) => change.path !== "keep.md"),
    );
    assert.deepEqual([reverted, left], [["a.md", "dir/c.md", "dir/same as c.md", "new dir/deep/new.md"], ["big.bin"]]);
    assert.deepEqual([w.readPhone("a.md"), w.readPhone("dir/c.md"), w.readPhone("dir/same as c.md"), w.readPhone("new dir/deep/new.md")], ["a\n", "c\n", "c\n", null]);
    assert.deepEqual(discarded, { "a.md": "a, changed\n", "new dir/deep/new.md": "new\n" });
    // The folders that the new file was in are gone with it, and what the files held came in one request
    assert.equal(existsSync(path.join(w.phoneDir, "new dir")), false);
    assert.equal(asked, 1);
    assert.deepEqual(
      (await w.changesPhone()).changes.map((change) => change.path),
      ["big.bin", "keep.md"],
    );
    // The next sync sends what was not taken back, and nothing else
    const result = await w.syncPhone({ largeBlob });
    assert.deepEqual([result.uploaded, result.downloaded, result.deletedThere, result.tooLargeChanged], [["keep.md"], [], [], ["big.bin"]]);
    w.pullPc();
    assert.deepEqual([w.readPc("a.md"), w.readPc("dir/c.md"), w.readPc("keep.md")], ["a\n", "c\n", "keep, changed and not taken back\n"]);
    assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");

    // Without a network nothing is touched
    w.writePhone("a.md", "a, changed again\n");
    const again = (await w.changesPhone()).changes.filter((change) => change.path === "a.md");
    await assert.rejects(revert(w.options({ http: () => Promise.reject(new Error("no network")) }), again), /no network/);
    assert.equal(w.readPhone("a.md"), "a, changed again\n");
  });

  it("tells what it is about to write or remove in the vault before it touches any of it, and before it sends", async () => {
    const w = setup({ "a.md": "a\n", "b.md": "b\n", "c.md": "c\n", "d.md": "one\ntwo\nthree\nfour\nfive\n" });
    const told: { paths: string[]; vault: (string | null)[]; log: string[] }[] = [];
    const beforeWrite = (paths: string[]): Promise<void> => {
      told.push({ paths: [...paths].sort(), vault: ["a.md", "b.md", "c.md", "d.md"].map((file) => w.readPhone(file)), log: w.log() });
      return Promise.resolve();
    };
    await w.syncPhone({ beforeWrite });
    assert.deepEqual(told, [{ paths: ["a.md", "b.md", "c.md", "d.md"], vault: [null, null, null, null], log: ["first"] }]);

    // Nothing to write: nothing is told, also where something is sent
    told.length = 0;
    await w.syncPhone({ beforeWrite });
    w.writePhone("a.md", "a, changed on the phone\n");
    await w.syncPhone({ beforeWrite });
    assert.equal(told.length, 0);

    // What comes, what goes and what both changed, while the vault holds what it held and nothing is sent yet
    w.pullPc();
    w.writePc("b.md", "b, changed on the computer\n");
    unlinkSync(path.join(w.pcDir, "c.md"));
    w.writePc("d.md", "one, from the computer\ntwo\nthree\nfour\nfive\n");
    w.pushPc();
    w.writePhone("d.md", "one\ntwo\nthree\nfour\nfive, from the phone\n");
    const result = await w.syncPhone({ beforeWrite });
    assert.deepEqual(told, [
      {
        paths: ["b.md", "c.md", "d.md"],
        vault: ["a, changed on the phone\n", "b\n", "c\n", "one\ntwo\nthree\nfour\nfive, from the phone\n"],
        log: ["from the computer", "from the phone", "first"],
      },
    ]);
    assert.deepEqual([result.downloaded, result.deletedHere, result.merged], [["b.md"], ["c.md"], ["d.md"]]);
    assert.equal(w.readPhone("d.md"), "one, from the computer\ntwo\nthree\nfour\nfive, from the phone\n");

    // Reverting tells it of the files that it puts back, before it touches them
    told.length = 0;
    w.writePhone("b.md", "b, changed again\n");
    await revert(w.options({ beforeWrite }), (await w.changesPhone()).changes);
    assert.deepEqual(
      told.map((item) => [item.paths, item.vault[1]]),
      [[["b.md"], "b, changed again\n"]],
    );
    assert.equal(w.readPhone("b.md"), "b, changed on the computer\n");
  });

  it("leaves out what git keeps in a folder of the vault, as it does at the top", async () => {
    const w = setup({ "a.md": "a\n", "project/readme.md": "a project\n" });
    await w.syncPhone();
    // A folder that is a repository of its own, a file of that name, and the name in other letters
    w.writePhone("project/.git/HEAD", "ref: refs/heads/main\n");
    w.writePhone("project/.git/objects/ab/cdef", "an object\n");
    w.writePhone("project/deeper/.git", "gitdir: /somewhere/else\n");
    w.writePhone("other/.GIT/config", "[core]\n");
    w.writePhone(".git/HEAD", "ref: refs/heads/main\n");
    w.writePhone("project/new.md", "new\n");
    w.writePhone("project/.gitattributes", "* text=auto\n");
    w.writePhone("project/git/notes.md", "not what git keeps\n");
    const result = await w.syncPhone();
    assert.deepEqual(result.uploaded.sort(), ["project/.gitattributes", "project/git/notes.md", "project/new.md"]);
    assert.deepEqual(w.pathsThere(), ["a.md", "project/.gitattributes", "project/git/notes.md", "project/new.md", "project/readme.md"]);
    assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");
    // They stay in the vault
    assert.equal(w.readPhone("project/.git/HEAD"), "ref: refs/heads/main\n");
    const again = await w.syncPhone();
    assert.deepEqual([again.uploaded, again.downloaded, again.deletedThere], [[], [], []]);
  });

  it("joins the remote anew when what was agreed on cannot be read", async () => {
    const w = setup({ "a.md": "a\n", "b.md": "b\n" });
    await w.syncPhone();
    writeFileSync(path.join(w.phoneDir, ".piecemeal/state.json"), '{"version":1,"url":"');
    w.writePhone("a.md", "a of the phone\n");
    w.writePhone("c.md", "c\n");
    const result = await w.syncPhone();
    // What the phone changed since may be nowhere else: a person says which of the two the file holds
    assert.deepEqual([result.conflicts, result.deletedHere, result.deletedThere, result.downloaded, result.uploaded], [["a.md"], [], [], [], []]);
    assert.deepEqual([w.readPhone("a.md"), w.readPhone("b.md"), w.readPhone("c.md")], ["a of the phone\n", "b\n", "c\n"]);
    assert.deepEqual((await w.syncPhone()).conflicts, ["a.md"]);

    await resolveOne(w.options(), "a.md", "mine");
    const after = await w.syncPhone();
    assert.deepEqual([after.conflicts, after.deletedHere, after.deletedThere, after.downloaded, after.uploaded.sort()], [[], [], [], [], ["a.md", "c.md"]]);
    w.pullPc();
    assert.deepEqual([w.readPc("a.md"), w.readPc("b.md"), w.readPc("c.md")], ["a of the phone\n", "b\n", "c\n"]);
    const again = await w.syncPhone();
    assert.deepEqual([again.downloaded, again.uploaded], [[], []]);
  });

  it("keeps the version of the remote when a tracked file grows too large here", async () => {
    const w = setup({ "grows.md": "small\n" });
    await w.syncPhone();
    w.writePhone("grows.md", Buffer.alloc(20_000, 65));
    const result = await w.syncPhone();
    assert.deepEqual([result.tooLargeChanged, result.uploaded], [["grows.md"], []]);
    w.pullPc();
    assert.equal(w.readPc("grows.md"), "small\n");
    assert.deepEqual((await w.syncPhone()).tooLargeChanged, ["grows.md"]);
  });

  it("starts a branch on a repository that is empty", async () => {
    const w = setup();
    w.writePhone("first.md", "the first note\n");
    w.writePhone("폴더/둘째.md", "둘째\n");
    const result = await w.syncPhone({ branch: "main" });
    assert.deepEqual(result.uploaded.sort(), ["first.md", "폴더/둘째.md"]);
    assert.deepEqual(w.log(), ["from the phone"]);
    assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");
    w.pullPc();
    assert.equal(w.readPc("폴더/둘째.md"), "둘째\n");
  });

  it("joins a vault that has notes already with a repository that has others", async () => {
    const w = setup({ "there.md": "there\n", "same.md": "same\n", "differs.md": "the computer's\n" });
    w.writePhone("here.md", "here\n");
    w.writePhone("same.md", "same\n");
    w.writePhone("differs.md", "the phone's\n");
    const result = await w.syncPhone();
    // A file that differs is as the repository has it afterwards, and nothing of it is sent
    assert.deepEqual(result.downloaded.sort(), ["differs.md", "there.md"]);
    assert.deepEqual([result.uploaded, result.replaced, result.conflicts], [["here.md"], ["differs.md"], []]);
    assert.equal(w.readPhone("differs.md"), "the computer's\n");
    assert.deepEqual(readdirSync(w.phoneDir).sort(), [".piecemeal", "differs.md", "here.md", "same.md", "there.md"]);
    assert.deepEqual(w.pathsThere(), ["differs.md", "here.md", "same.md", "there.md"]);
    w.pullPc();
    assert.equal(w.readPc("differs.md"), "the computer's\n");
    const again = await w.syncPhone();
    assert.deepEqual([again.downloaded, again.uploaded, again.replaced], [[], [], []]);
  });

  it("puts what gives way at a first sync where a person can get it back", async () => {
    const w = setup({ "differs.md": "the computer's\n", "same.md": "same\n" });
    w.writePhone("differs.md", "the phone's\n");
    w.writePhone("same.md", "same\n");
    const fs = new NodeFs(w.phoneDir) as NodeFs & { discard?: (file: string) => Promise<void> };
    const discarded: Record<string, string | null> = {};
    fs.discard = async (file) => {
      discarded[file] = w.readPhone(file);
      await fs.remove(file);
    };
    const result = await w.syncPhone({ fs });
    assert.deepEqual([result.replaced, discarded], [["differs.md"], { "differs.md": "the phone's\n" }]);
    assert.equal(w.readPhone("differs.md"), "the computer's\n");
  });

  it("goes on as a first sync after a first sync that was cut off", async () => {
    const w = setup({ "there.md": "there\n", "differs.md": "the computer's\n" });
    w.writePhone("here.md", "here\n");
    w.writePhone("differs.md", "the phone's\n");
    await assert.rejects(
      w.syncPhone({
        http: (request) => (request.url.endsWith("/git-receive-pack") ? Promise.reject(new Error("no network")) : nodeHttp(request)),
      }),
      /no network/,
    );
    assert.equal(w.readPhone("differs.md"), "the phone's\n");
    const plans: Plan[] = [];
    const result = await w.syncPhone({
      confirm: (plan) => {
        plans.push(plan);
        return Promise.resolve(true);
      },
    });
    assert.deepEqual([plans[0].first, plans[0].replace], [true, ["differs.md"]]);
    assert.deepEqual([result.replaced, result.conflicts, result.uploaded], [["differs.md"], [], ["here.md"]]);
    assert.equal(w.readPhone("differs.md"), "the computer's\n");
    // Done with: a file that both sides change from here on is not replaced: the sync waits for a person
    w.pullPc();
    w.writePc("differs.md", "the computer's, again\n");
    w.pushPc();
    w.writePhone("differs.md", "the phone's, again\n");
    const later = await w.syncPhone({ mergeText: false });
    assert.deepEqual([later.replaced, later.conflicts.length], [[], 1]);
  });

  it("leaves out at a first sync what the .gitignore of the repository leaves out", async () => {
    const w = setup({ "a.md": "a\n", ".gitignore": "*.tmp\n/settings/device.json\n", "sub/.gitignore": "*.log\n" });
    w.writePhone("mine.md", "mine\n");
    w.writePhone("scratch.tmp", "not for the repository\n");
    w.writePhone("settings/device.json", "{}\n");
    w.writePhone("settings/shared.json", "{}\n");
    w.writePhone("sub/run.log", "a log\n");
    w.writePhone("run.log", "a log at the top\n");
    const result = await w.syncPhone();
    assert.deepEqual(result.uploaded.sort(), ["mine.md", "run.log", "settings/shared.json"]);
    assert.deepEqual(w.pathsThere(), [".gitignore", "a.md", "mine.md", "run.log", "settings/shared.json", "sub/.gitignore"]);
    assert.deepEqual([w.readPhone("scratch.tmp"), w.readPhone("sub/run.log")], ["not for the repository\n", "a log\n"]);
    assert.equal(w.readPhone(".gitignore"), "*.tmp\n/settings/device.json\n");

    // Later too: a rule that the computer adds counts for what the phone made in the meantime
    w.pullPc();
    w.writePc(".gitignore", "*.tmp\n/settings/device.json\n*.bak\n");
    w.pushPc();
    w.writePhone("old.bak", "a file of the phone\n");
    w.writePhone("new.md", "new\n");
    const later = await w.syncPhone();
    assert.deepEqual([later.uploaded, later.downloaded], [["new.md"], [".gitignore"]]);
    assert.ok(!w.pathsThere().includes("old.bak"));
    const again = await w.syncPhone();
    assert.deepEqual([again.downloaded, again.uploaded], [[], []]);
  });

  it("writes a file that is too large at a first sync into the .gitignore of the repository", async () => {
    const w = setup({ "a.md": "a\n", ".gitignore": "*.tmp\n" });
    w.writePhone("video.mp4", Buffer.alloc(20_000, 7));
    w.writePhone("scratch.tmp", "not for the repository\n");
    const result = await w.syncPhone();
    assert.deepEqual([result.tooLargeIgnored, result.uploaded, result.replaced], [["video.mp4"], [".gitignore"], []]);
    const rules = w.readPhone(".gitignore")!;
    assert.ok(rules.startsWith("*.tmp\n") && rules.includes(BLOCK_START) && rules.includes("video.mp4"));
    assert.deepEqual(w.pathsThere(), [".gitignore", "a.md"]);
    w.pullPc();
    assert.equal(w.readPc(".gitignore"), rules);
    const again = await w.syncPhone();
    assert.deepEqual([again.downloaded, again.uploaded, again.tooLargeIgnored], [[], [], []]);
  });

  it("sends many changes as several commits of a bounded size", async () => {
    const w = setup({ "a.md": "a\n" });
    await w.syncPhone();
    for (let i = 0; i < 9; i++) {
      w.writePhone(`big ${i}.md`, `${i}`.repeat(1_500));
    }
    const result = await w.syncPhone();
    assert.equal(result.uploaded.length, 9);
    // Nine files of 1.5 kB in batches of 4 kB: two files to a commit, the last one alone
    assert.equal(w.log().length, 1 + 5);
    w.pullPc();
    assert.equal(w.readPc("big 8.md"), "8".repeat(1_500));
    assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");
  });

  it("refuses to sync a vault with another repository than before", async () => {
    const w = setup({ "a.md": "a\n" });
    await w.syncPhone();
    await assert.rejects(w.syncPhone({ remote: { url: `${w.url}x` } }), /was synced with/);
  });

  it("reads the .gitignore of a folder too, as git does", async () => {
    const w = setup({ "a.md": "a\n", ".gitignore": "*.log\n" });
    await w.syncPhone();
    w.writePhone("sub/.gitignore", "*.tmp\n/only-here.md\n!keep.log\n");
    w.writePhone("sub/scratch.tmp", "ignored by the folder\n");
    w.writePhone("sub/only-here.md", "ignored by the folder\n");
    w.writePhone("sub/deeper/only-here.md", "a line with a slash is for the folder of its file only\n");
    w.writePhone("sub/deeper/x.tmp", "ignored further down too\n");
    w.writePhone("sub/keep.log", "brought back by the folder\n");
    w.writePhone("sub/other.log", "ignored by the vault\n");
    w.writePhone("top.tmp", "the file of the folder says nothing here\n");
    const result = await w.syncPhone();
    assert.deepEqual(result.uploaded.sort(), ["sub/.gitignore", "sub/deeper/only-here.md", "sub/keep.log", "top.tmp"]);
    // git sees the same: nothing in the folder of the computer is left to add
    w.pullPc();
    for (const file of ["sub/scratch.tmp", "sub/only-here.md", "sub/deeper/x.tmp", "sub/other.log"]) {
      w.writePc(file, "x");
    }
    assert.equal(server.git(path.basename(w.pcDir), "status", "--porcelain"), "");
  });

  it("removes a folder that lost its last file, and leaves one that still holds something", async () => {
    const w = setup({ "gone/deep/a.md": "a\n", "gone/b.md": "b\n", "stays/c.md": "c\n", "stays/d.md": "d\n", "mine/e.md": "e\n" });
    await w.syncPhone();
    w.writePhone("mine/not synced.tmp", "the vault alone has this\n");
    w.writePhone(".gitignore", "*.tmp\n");
    rmSync(path.join(w.pcDir, "gone"), { recursive: true });
    unlinkSync(path.join(w.pcDir, "stays/c.md"));
    unlinkSync(path.join(w.pcDir, "mine/e.md"));
    w.pushPc();
    const result = await w.syncPhone();
    assert.deepEqual(result.deletedHere.sort(), ["gone/b.md", "gone/deep/a.md", "mine/e.md", "stays/c.md"]);
    assert.equal(existsSync(path.join(w.phoneDir, "gone")), false);
    assert.equal(existsSync(path.join(w.phoneDir, "stays")), true);
    assert.equal(w.readPhone("mine/not synced.tmp"), "the vault alone has this\n");
  });

  it("takes a file that became a folder on the computer, and a folder that became a file", async () => {
    const w = setup({ "thing": "a file\n", "other/inner.md": "in a folder\n" });
    await w.syncPhone();
    unlinkSync(path.join(w.pcDir, "thing"));
    w.writePc("thing/now inside.md", "inside\n");
    rmSync(path.join(w.pcDir, "other"), { recursive: true });
    w.writePc("other", "now a file\n");
    w.pushPc();
    const result = await w.syncPhone();
    assert.deepEqual(result.busy, []);
    assert.equal(w.readPhone("thing/now inside.md"), "inside\n");
    assert.equal(w.readPhone("other"), "now a file\n");
    const again = await w.syncPhone();
    assert.deepEqual([again.downloaded, again.uploaded, again.deletedThere], [[], [], []]);
  });

  it("keeps both when a name is a file here and a folder there, or the other way round", async () => {
    const w = setup({ "a.md": "a\n" });
    await w.syncPhone();
    w.writePc("plan/steps.md", "the computer made a folder\n");
    w.writePc("notes", "the computer made a file\n");
    w.pushPc();
    w.writePhone("plan", "the phone made a file\n");
    w.writePhone("notes/idea.md", "the phone made a folder\n");
    const result = await w.syncPhone();

    const copies = { "plan/steps.md": "plan (conflict 2026-11-22 0915)/steps.md", notes: "notes (conflict 2026-11-22 0915)" };
    assert.deepEqual(result.conflicts, []);
    assert.deepEqual(
      result.clashes.sort((x, y) => x.path.localeCompare(y.path)),
      [
        { path: "notes", copy: copies.notes },
        { path: "plan/steps.md", copy: copies["plan/steps.md"] },
      ],
    );
    assert.equal(w.readPhone("plan"), "the phone made a file\n");
    assert.equal(w.readPhone(copies["plan/steps.md"]), "the computer made a folder\n");
    assert.equal(w.readPhone("notes/idea.md"), "the phone made a folder\n");
    assert.equal(w.readPhone(copies.notes), "the computer made a file\n");
    assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");

    w.pullPc();
    assert.equal(w.readPc("plan"), "the phone made a file\n");
    assert.equal(w.readPc(copies["plan/steps.md"]), "the computer made a folder\n");
    assert.equal(w.readPc("notes/idea.md"), "the phone made a folder\n");
    assert.equal(w.readPc(copies.notes), "the computer made a file\n");
    const again = await w.syncPhone();
    assert.deepEqual([again.downloaded, again.uploaded, again.conflicts, again.clashes], [[], [], [], []]);
  });

  it("puts a file where the vault has a folder of that name that holds no file", async () => {
    const w = setup({ "a.md": "a\n" });
    await w.syncPhone();
    mkdirSync(path.join(w.phoneDir, "report/empty/deeper"), { recursive: true });
    w.writePc("report", "a file on the computer\n");
    w.pushPc();
    const result = await w.syncPhone();
    assert.deepEqual([result.downloaded, result.busy], [["report"], []]);
    assert.equal(w.readPhone("report"), "a file on the computer\n");
  });

  it("sees a change that left the size and the time of a file as they were", async () => {
    const w = setup({ "a.md": "a\n" });
    await w.syncPhone();
    // A file that is written right before a sync, as a note that is being typed
    const file = path.join(w.phoneDir, "typed.md");
    writeFileSync(file, "first\n");
    await w.syncPhone();
    const { mtime } = statSync(file);
    writeFileSync(file, "other\n");
    utimesSync(file, mtime, mtime);
    const result = await w.syncPhone();
    assert.deepEqual(result.uploaded, ["typed.md"]);
    w.pullPc();
    assert.equal(w.readPc("typed.md"), "other\n");
  });

  it("leaves a path that is never synced alone on both sides", async () => {
    const w = setup({ "a.md": "a\n", "device/settings.json": "the computer's\n", ".piecemeal/state.json": "not ours\n" });
    const exclude = (file: string): boolean => file === "device/settings.json";
    w.writePhone("device/settings.json", "the phone's\n");
    const first = await w.syncPhone({ exclude });
    assert.deepEqual([first.downloaded, first.uploaded, first.conflicts], [["a.md"], [], []]);
    assert.equal(w.readPhone("device/settings.json"), "the phone's\n");
    // The next sync does not take the missing agreement for a removal either
    w.writePhone("a.md", "a changed\n");
    const second = await w.syncPhone({ exclude });
    assert.deepEqual([second.uploaded, second.deletedThere], [["a.md"], []]);
    w.pullPc();
    assert.equal(w.readPc("device/settings.json"), "the computer's\n");
    assert.equal(w.readPc(".piecemeal/state.json"), "not ours\n");
  });

  it("never touches its own folder or a .git folder", async () => {
    const w = setup({ "a.md": "a\n" });
    w.writePhone(".git/config", "not ours\n");
    const result = await w.syncPhone();
    assert.deepEqual(result.uploaded, []);
    w.pullPc();
    assert.equal(existsSync(path.join(w.pcDir, ".piecemeal")), false);
    rmSync(path.join(w.phoneDir, ".git"), { recursive: true });
  });

  describe("for a person who watches", () => {
    it("says what it is about to do, and changes nothing when it is told to stop", async () => {
      const w = setup({ "a.md": "a\n", "b.md": "b\n", "c.md": "c\n" });
      w.writePhone("mine.md", "mine\n");
      w.writePhone("a.md", "a of the phone\n");
      const plans: Plan[] = [];
      await assert.rejects(
        w.syncPhone({
          confirm: (plan) => {
            plans.push(plan);
            return Promise.resolve(false);
          },
        }),
        CancelledError,
      );
      assert.deepEqual([...plans], [{ first: true, tracked: 0, take: 3, send: 1, removeHere: [], removeThere: [], replace: ["a.md"], drop: [], bothChanged: [], links: [] }]);
      assert.deepEqual([w.readPhone("b.md"), existsSync(path.join(w.phoneDir, ".piecemeal/state.json")), w.pathsThere()], [null, false, ["a.md", "b.md", "c.md"]]);
      assert.equal(w.readPhone("a.md"), "a of the phone\n");

      await w.syncPhone({ confirm: () => Promise.resolve(true) });
      w.removePhone("b.md");
      w.commitThere({ "c.md": null });
      await w.syncPhone({
        confirm: (plan) => {
          plans.push(plan);
          return Promise.resolve(true);
        },
      });
      assert.deepEqual(plans[1], { first: false, tracked: 4, take: 0, send: 0, removeHere: ["c.md"], removeThere: ["b.md"], replace: [], drop: [], bothChanged: [], links: [] });
    });

    it("asks once, also when the sync starts over", async () => {
      const w = setup({ "a.md": "a\n" });
      await w.syncPhone();
      w.writePhone("b.md", "b\n");
      let asked = 0;
      let pushes = 0;
      await w.syncPhone({
        confirm: () => Promise.resolve(++asked > 0),
        http: (request) => {
          if (request.url.endsWith("/git-receive-pack") && ++pushes === 1) {
            w.writePc("c.md", "c\n");
            w.pushPc();
          }
          return nodeHttp(request);
        },
      });
      assert.deepEqual([asked, pushes], [1, 2]);
    });

    it("asks the device once for the size and time of a file that did not change", async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < 20; i++) {
        files[`dir ${i % 4}/note ${i}.md`] = `note ${i}\n`;
      }
      const w = setup(files);
      await w.syncPhone();
      const asked = new Map<string, number>();
      const fs = new NodeFs(w.phoneDir);
      const stat = fs.stat.bind(fs);
      const read = fs.read.bind(fs);
      let reads = 0;
      fs.stat = (file) => {
        asked.set(file, (asked.get(file) ?? 0) + 1);
        return stat(file);
      };
      fs.read = (file) => {
        reads += file.startsWith(".piecemeal/") ? 0 : 1;
        return read(file);
      };
      // The files are a second old by now, so none has to be read to see that it is as it was
      for (const file of Object.keys(files)) {
        utimesSync(path.join(w.phoneDir, file), 1_700_000_000, 1_700_000_000);
      }
      await w.syncPhone({ fs });
      asked.clear();
      reads = 0;
      const result = await w.syncPhone({ fs });
      assert.deepEqual([result.downloaded, result.uploaded], [[], []]);
      assert.deepEqual(
        Object.keys(files).map((file) => asked.get(file)),
        Object.keys(files).map(() => 1),
      );
      // Only .gitignore is looked for by reading, and there is none
      assert.equal(reads, 1);
    });

    it("writes nothing into the vault when there was nothing to do", async () => {
      const w = setup({ "a.md": "a\n", "dir/b.md": "b\n" });
      await w.syncPhone();
      utimesSync(path.join(w.phoneDir, "a.md"), 1_700_000_000, 1_700_000_000);
      utimesSync(path.join(w.phoneDir, "dir/b.md"), 1_700_000_000, 1_700_000_000);
      // The first sync after files were written looks at them once more, and notes that they are as they were
      await w.syncPhone();
      const fs = new NodeFs(w.phoneDir);
      const write = fs.write.bind(fs);
      const written: string[] = [];
      fs.write = (file, data) => {
        written.push(file);
        return write(file, data);
      };
      const result = await w.syncPhone({ fs });
      assert.deepEqual([result.downloaded, result.uploaded, written], [[], [], []]);
      // What changes is written as before
      w.writePhone("a.md", "a, changed\n");
      await w.syncPhone({ fs });
      // The commit and its folder are kept, the files of the commit are noted, and what was agreed on
      assert.deepEqual(written.filter((file) => !file.startsWith(".piecemeal/objects/")), [".piecemeal/flat.json", ".piecemeal/state.json"]);
    });

    it("asks the vault a few things at once, never many, and while the remote answers", async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < 60; i++) {
        files[`dir ${i % 12}/sub ${i % 3}/note ${i}.md`] = `note ${i}\n`;
      }
      const w = setup(files);
      await w.syncPhone();
      for (let i = 0; i < 30; i++) {
        w.writePhone(`dir ${i % 12}/new ${i}.md`, `new ${i}\n`);
      }
      const fs = new NodeFs(w.phoneDir);
      let atOnce = 0;
      let most = 0;
      let answered = false;
      let askedBeforeTheAnswer = 0;
      /** An answer that takes a moment, as on a phone */
      const slow = <A extends unknown[], R>(ask: (...args: A) => Promise<R>): ((...args: A) => Promise<R>) => {
        return async (...args) => {
          most = Math.max(most, ++atOnce);
          askedBeforeTheAnswer += answered ? 0 : 1;
          await new Promise((resolve) => setTimeout(resolve, 1));
          try {
            return await ask(...args);
          } finally {
            atOnce--;
          }
        };
      };
      fs.stat = slow(fs.stat.bind(fs));
      fs.list = slow(fs.list.bind(fs));
      fs.read = slow(fs.read.bind(fs));
      const result = await w.syncPhone({
        fs,
        http: async (request) => {
          const response = await nodeHttp(request);
          await new Promise((resolve) => setTimeout(resolve, 30));
          answered = true;
          return response;
        },
      });
      assert.equal(result.uploaded.length, 30);
      // Eight, and what the sync asks beside them of a file of its own
      assert.ok(most > 1 && most <= 10, `${most} at once`);
      // The folders were listed and the files looked at before the remote had said where its branch is
      assert.ok(askedBeforeTheAnswer > 60, `${askedBeforeTheAnswer} asked before the answer`);
      w.pullPc();
      assert.equal(w.readPc("dir 3/new 3.md"), "new 3\n");
      assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");
    });

    it("asks once for the size and time of a file that it wrote and looked at", async () => {
      const w = setup();
      const inner = new NodeFs(w.phoneDir);
      const stat = inner.stat.bind(inner);
      let asked = 0;
      inner.stat = (file) => {
        asked++;
        return stat(file);
      };
      const fs = new VerifiedFs(inner);
      await fs.write("a.md", new Uint8Array([1, 2, 3]));
      assert.equal(asked, 1);
      assert.equal((await fs.stat("a.md"))?.size, 3);
      assert.equal(asked, 1);
      // Told once: later the file may be another one
      writeFileSync(path.join(w.phoneDir, "a.md"), "longer than before");
      assert.equal((await fs.stat("a.md"))?.size, 18);
      assert.equal(asked, 2);
      // Not what was written before another file was, and not after the file is gone
      await fs.write("a.md", new Uint8Array([1]));
      await fs.write("b.md", new Uint8Array([1, 2]));
      assert.equal((await fs.stat("a.md"))?.size, 1);
      await fs.write("b.md", new Uint8Array([1, 2]));
      await fs.remove("b.md");
      assert.equal(await fs.stat("b.md"), null);
    });

    it("knows a remote that did not move by one file, and reads its folders again when that file is no good", async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < 12; i++) {
        files[`dir ${i % 6}/note ${i}.md`] = `note ${i}\n`;
      }
      const w = setup(files);
      await w.syncPhone();
      const fs = new NodeFs(w.phoneDir);
      const read = fs.read.bind(fs);
      let objects = 0;
      fs.read = (file) => {
        objects += file.startsWith(".piecemeal/objects/") ? 1 : 0;
        return read(file);
      };
      const quiet = await w.syncPhone({ fs });
      assert.deepEqual([quiet.downloaded, quiet.uploaded, objects], [[], [], 0]);

      // The remote moves: its folders are read, and the next sync is back to the one file
      w.writePc("dir 0/note 0.md", "changed\n");
      w.pushPc();
      const moved = await w.syncPhone({ fs });
      assert.deepEqual(moved.downloaded, ["dir 0/note 0.md"]);
      assert.ok(objects > 0);
      objects = 0;
      await w.syncPhone({ fs });
      assert.equal(objects, 0);

      // The file is cut off, or is of another commit: it counts for nothing
      const flat = path.join(w.phoneDir, ".piecemeal/flat.json");
      writeFileSync(flat, readFileSync(flat, "utf8").slice(0, 40));
      w.removePhone("dir 1/note 1.md");
      const again = await w.syncPhone({ fs });
      assert.deepEqual([again.deletedThere, again.deletedHere, again.downloaded], [["dir 1/note 1.md"], [], []]);
      assert.ok(objects > 0);
    });

    it("knows the remote by one file also after it moved the remote itself", async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < 12; i++) {
        files[`dir ${i % 6}/note ${i}.md`] = `note ${i}\n`;
      }
      const w = setup(files);
      await w.syncPhone();
      const fs = new NodeFs(w.phoneDir);
      const read = fs.read.bind(fs);
      let objects = 0;
      fs.read = (file) => {
        objects += file.startsWith(".piecemeal/objects/") ? 1 : 0;
        return read(file);
      };
      // What the phone sends: a change, a new file in a new folder, a removal, and a file with another name
      w.writePhone("dir 0/note 0.md", "changed on the phone\n");
      w.writePhone("new dir/deep/new.md", "new\n");
      w.removePhone("dir 1/note 1.md");
      renameSync(path.join(w.phoneDir, "dir 2/note 2.md"), path.join(w.phoneDir, "dir 2/renamed.md"));
      const sent = await w.syncPhone({ fs });
      assert.deepEqual(sent.uploaded.sort(), ["dir 0/note 0.md", "dir 2/renamed.md", "new dir/deep/new.md"]);
      objects = 0;
      const quiet = await w.syncPhone({ fs });
      assert.deepEqual([quiet.downloaded, quiet.uploaded, quiet.deletedHere, quiet.deletedThere, objects], [[], [], [], [], 0]);

      // What was noted is what the remote holds: the next changes of both sides go where they belong
      w.pullPc();
      assert.deepEqual([w.readPc("dir 0/note 0.md"), w.readPc("new dir/deep/new.md"), w.readPc("dir 1/note 1.md"), w.readPc("dir 2/renamed.md")], ["changed on the phone\n", "new\n", null, "note 2\n"]);
      w.writePc("dir 3/note 3.md", "changed on the computer\n");
      w.writePc("new dir/deep/other.md", "other\n");
      w.pushPc();
      w.writePhone("dir 4/note 4.md", "changed on the phone\n");
      const both = await w.syncPhone({ fs });
      assert.deepEqual([both.downloaded.sort(), both.uploaded], [["dir 3/note 3.md", "new dir/deep/other.md"], ["dir 4/note 4.md"]]);
      w.pullPc();
      assert.equal(w.readPc("dir 4/note 4.md"), "changed on the phone\n");
      assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");
      assert.deepEqual(
        w.pathsThere(),
        readdirSync(w.phoneDir, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile() && !entry.parentPath.includes(".piecemeal"))
          .map((entry) => path.relative(w.phoneDir, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, "/"))
          .sort(),
      );
    });

    it("takes the word of the app for a file that is as it was, and looks at the disk for any other", async () => {
      const w = setup({ "a.md": "a\n", "b.md": "b\n", "c.md": "c\n" });
      await w.syncPhone();
      for (const file of ["a.md", "b.md", "c.md"]) {
        utimesSync(path.join(w.phoneDir, file), 1_700_000_000, 1_700_000_000);
      }
      await w.syncPhone();
      const fs = new NodeFs(w.phoneDir) as NodeFs & { quickStat?: (file: string) => FileStat | null };
      const stat = fs.stat.bind(fs);
      const looked: string[] = [];
      fs.stat = (file) => {
        looked.push(file);
        return stat(file);
      };
      // What the app has in mind: a and b as they were, and nothing of c
      const inMind = new Map<string, FileStat>();
      for (const file of ["a.md", "b.md"]) {
        const now = statSync(path.join(w.phoneDir, file));
        inMind.set(file, { size: now.size, mtime: Math.floor(now.mtimeMs) });
      }
      fs.quickStat = (file) => inMind.get(file) ?? null;
      const quiet = await w.syncPhone({ fs });
      assert.deepEqual([quiet.uploaded, looked.filter((file) => !file.startsWith(".piecemeal/"))], [[], ["c.md"]]);

      // The app saw b change. It is looked at, read and sent.
      w.writePhone("b.md", "b changed\n");
      const changed = statSync(path.join(w.phoneDir, "b.md"));
      inMind.set("b.md", { size: changed.size, mtime: Math.floor(changed.mtimeMs) });
      looked.length = 0;
      const result = await w.syncPhone({ fs });
      assert.deepEqual(result.uploaded, ["b.md"]);
      assert.ok(looked.includes("b.md") && !looked.includes("a.md"));
      w.pullPc();
      assert.equal(w.readPc("b.md"), "b changed\n");
    });

    it("tells how far it is", async () => {
      const w = setup({ "a.md": "a\n", "b.md": "b\n" });
      await w.syncPhone();
      w.writePc("a.md", "a again\n");
      w.writePc("c.md", "c\n");
      w.pushPc();
      w.writePhone("d.md", "d\n");
      const told: string[] = [];
      await w.syncPhone({ onProgress: (p) => told.push(`${p.step} ${p.done}/${p.total}`) });
      assert.deepEqual(told, ["looking 0/0", "sending 0/1", "taking 0/2", "taking 1/2", "taking 2/2"]);
    });

    it("puts a file that the remote removed where a person can get it back, if there is such a place", async () => {
      const w = setup({ "a.md": "a\n", "b.md": "b\n" });
      await w.syncPhone();
      w.commitThere({ "b.md": null });
      const kept: string[] = [];
      const fs = new NodeFs(w.phoneDir) as NodeFs & { discard?: (file: string) => Promise<void> };
      fs.discard = async (file) => {
        kept.push(file);
        await fs.rename(file, `.trash-${file}`);
      };
      const result = await w.syncPhone({ fs: new VerifiedFs(fs) });
      assert.deepEqual([result.deletedHere, kept, w.readPhone("b.md"), w.readPhone(".trash-b.md")], [["b.md"], ["b.md"], null, "b\n"]);
    });

    it("takes the word of the remote for what a file is, when the vault holds the same content for the first time", async () => {
      const w = setup({ "a.md": "a\n" });
      w.commitThere({ "to a": { link: "a.md" } });
      // A phone that held the files before, from a copy: the link is a file there that holds where it points
      w.writePhone("a.md", "a\n");
      w.writePhone("to a", "a.md");
      const result = await w.syncPhone({ fs: new CaseBlindFs(new NodeFs(w.phoneDir)) });
      assert.deepEqual([result.conflicts, result.uploaded, result.downloaded], [[], [], []]);
      assert.equal(server.git(path.basename(w.url), "ls-tree", "main", "--", "to a").split(/\s/)[0], "120000");
    });
  });

  describe("with branches", () => {
    const repo = (w: { url: string }): string => path.basename(w.url);
    const branches = (w: { url: string }): string[] =>
      server
        .git(repo(w), "for-each-ref", "--format=%(refname:short)", "refs/heads")
        .split("\n")
        .sort();
    const files = (w: { phoneDir: string }): string[] => readdirSync(w.phoneDir).filter((name) => name !== ".piecemeal").sort();

    it("starts a branch that the remote does not have where the last sync left off", async () => {
      const w = setup({ "a.md": "a\n", "b.md": "b\n" });
      await w.syncPhone();
      w.writePhone("draft.md", "a draft\n");
      const result = await w.syncPhone({ branch: "draft" });
      assert.deepEqual([result.uploaded, result.deletedHere, result.downloaded], [["draft.md"], [], []]);
      assert.deepEqual(files(w), ["a.md", "b.md", "draft.md"]);
      assert.deepEqual(branches(w), ["draft", "main"]);
      // The new branch has the history of the one it came from, and that one is as it was
      assert.deepEqual(server.git(repo(w), "log", "--format=%s", "draft").split("\n"), ["from the phone", "first"]);
      assert.deepEqual(server.git(repo(w), "log", "--format=%s", "main").split("\n"), ["first"]);
      assert.equal(server.git(repo(w), "fsck", "--strict"), "");
      const again = await w.syncPhone({ branch: "draft" });
      assert.deepEqual([again.uploaded, again.downloaded, again.deletedHere], [[], [], []]);

      // With nothing to send the branch is made too
      const empty = await w.syncPhone({ branch: "second" });
      assert.deepEqual([empty.uploaded, empty.deletedHere], [[], []]);
      assert.equal(server.git(repo(w), "rev-parse", "second"), server.git(repo(w), "rev-parse", "draft"));
    });

    it("goes over to another branch of the remote, and takes along what was not sent yet", async () => {
      const w = setup({ "a.md": "a\n", "b.md": "b\n" });
      server.git(repo(w), "branch", "old", "main");
      w.commitThere({ "a.md": "a of main\n", "b.md": null, "c.md": "c\n" });
      await w.syncPhone();
      assert.deepEqual(files(w), ["a.md", "c.md"]);
      w.writePhone("mine.md", "mine\n");
      const result = await w.syncPhone({ branch: "old" });
      assert.deepEqual([result.downloaded.sort(), result.deletedHere, result.uploaded], [["a.md", "b.md"], ["c.md"], ["mine.md"]]);
      assert.deepEqual([files(w), w.readPhone("a.md")], [["a.md", "b.md", "mine.md"], "a\n"]);
      assert.deepEqual(server.git(repo(w), "ls-tree", "-r", "--name-only", "old").split("\n"), ["a.md", "b.md", "mine.md"]);
      assert.deepEqual(server.git(repo(w), "ls-tree", "-r", "--name-only", "main").split("\n"), ["a.md", "c.md"]);
      // Without a branch that is asked for, it stays with the one of last time
      const stays = await w.syncPhone();
      assert.deepEqual([stays.downloaded, stays.deletedHere, stays.uploaded], [[], [], []]);
    });

    it("follows a branch that got another name on the remote", async () => {
      const w = setup({ "a.md": "a\n" });
      await w.syncPhone();
      server.git(repo(w), "branch", "-m", "main", "trunk");
      server.git(repo(w), "symbolic-ref", "HEAD", "refs/heads/trunk");
      w.writePhone("b.md", "b\n");
      const result = await w.syncPhone();
      assert.deepEqual([result.uploaded, result.deletedHere, result.downloaded], [["b.md"], [], []]);
      assert.deepEqual(branches(w), ["trunk"]);
      assert.deepEqual(server.git(repo(w), "log", "--format=%s", "trunk").split("\n"), ["from the phone", "first"]);
    });

    it("keeps the vault and sends it anew when the branch is gone from the remote", async () => {
      const w = setup({ "a.md": "a\n", "dir/b.md": "b\n" });
      await w.syncPhone({ branch: "main" });
      // Someone removed the branch. Held against nothing, what was agreed on would say that all was removed there.
      server.git(repo(w), "update-ref", "-d", "refs/heads/main");
      w.writePhone("c.md", "c\n");
      const result = await w.syncPhone({ branch: "main" });
      assert.deepEqual([result.deletedHere, result.downloaded], [[], []]);
      assert.deepEqual(result.uploaded.sort(), ["a.md", "c.md", "dir/b.md"]);
      assert.deepEqual([w.readPhone("a.md"), w.readPhone("dir/b.md"), w.readPhone("c.md")], ["a\n", "b\n", "c\n"]);
      assert.deepEqual(server.git(repo(w), "ls-tree", "-r", "--name-only", "main").split("\n"), ["a.md", "c.md", "dir/b.md"]);
      assert.equal(server.git(repo(w), "fsck", "--strict", "--no-dangling"), "");
      const again = await w.syncPhone({ branch: "main" });
      assert.deepEqual([again.uploaded, again.downloaded, again.deletedHere], [[], [], []]);
    });
  });

  describe("in a vault whose files are not always written", () => {
    it("writes a file again that came out empty", async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < 12; i++) {
        files[`dir ${i % 3}/note ${i}.md`] = `note ${i}\n`;
      }
      const w = setup(files);
      // Every fifth write is lost, whatever it is: a note, a commit, a folder, what was agreed on
      const flaky = new FlakyFs(new NodeFs(w.phoneDir), (_path, nth) => nth % 5 === 2);
      const fs = new VerifiedFs(flaky);
      const result = await w.syncPhone({ fs });
      assert.equal(result.downloaded.length, 12);
      assert.ok(flaky.lost.length >= 4, `only ${flaky.lost.length} writes were lost`);
      assert.equal(fs.rewritten, flaky.lost.length);
      for (const [file, content] of Object.entries(files)) {
        assert.equal(w.readPhone(file), content);
      }
      w.writePhone("new.md", "new\n");
      w.writePc("dir 0/note 0.md", "changed\n");
      w.pushPc();
      const second = await w.syncPhone({ fs });
      assert.deepEqual([second.downloaded, second.uploaded], [["dir 0/note 0.md"], ["new.md"]]);
      assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");
    });

    it("gives up on a file that never gets written", async () => {
      const w = setup({ "a.md": "a\n", "b.md": "b\n" });
      const fs = new VerifiedFs(new FlakyFs(new NodeFs(w.phoneDir), (file) => file === "b.md"));
      const first = await w.syncPhone({ fs });
      // The file that came out empty is gone again, so that it is not taken for a note of the phone
      assert.deepEqual([first.downloaded, first.busy, w.readPhone("a.md"), w.readPhone("b.md")], [["a.md"], ["b.md"], "a\n", null]);
      const still = await w.syncPhone({ fs });
      assert.deepEqual([still.busy, still.deletedThere, still.uploaded], [["b.md"], [], []]);
      // It comes once it can be written, and the remote has kept it all the while
      const result = await w.syncPhone();
      assert.deepEqual([result.downloaded, result.deletedThere, w.readPhone("b.md")], [["b.md"], [], "b\n"]);
      assert.deepEqual(w.pathsThere(), ["a.md", "b.md"]);
    });

    it("asks again for a commit or a folder that it kept and cannot read any more", async () => {
      const w = setup({ "a.md": "a\n", "dir/b.md": "b\n" });
      await w.syncPhone();
      const objects = path.join(w.phoneDir, ".piecemeal/objects");
      const kept = readdirSync(objects).flatMap((dir) => readdirSync(path.join(objects, dir)).map((file) => path.join(objects, dir, file)));
      assert.equal(kept.length, 3);
      // One is empty, one is cut off, one holds another object
      const whole = readFileSync(kept[2]);
      writeFileSync(kept[0], "");
      writeFileSync(kept[1], readFileSync(kept[1]).subarray(0, 10));
      writeFileSync(kept[2], Buffer.from(whole).reverse());
      w.writePhone("c.md", "c\n");
      const result = await w.syncPhone();
      assert.deepEqual([result.downloaded, result.uploaded, result.deletedHere], [[], ["c.md"], []]);
      w.pullPc();
      assert.deepEqual([w.readPc("a.md"), w.readPc("dir/b.md"), w.readPc("c.md")], ["a\n", "b\n", "c\n"]);
      assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");
    });
  });

  describe("with links", () => {
    /** What kind of thing the branch has at a path, and what it holds. */
    const there = (w: { url: string }, file: string): [string, string] => [
      server.git(path.basename(w.url), "ls-tree", "main", "--", file).split(/\s/)[0],
      server.git(path.basename(w.url), "cat-file", "blob", `main:${file}`),
    ];

    it("makes a link where the remote has one, and sends a link as one", { skip: !canLink }, async () => {
      const w = setup({ "note.md": "note\n" });
      w.commitThere({ "to note": { link: "note.md" }, "dir/up": { link: "../note.md" } });
      const result = await w.syncPhone();
      assert.deepEqual(result.downloaded.sort(), ["dir/up", "note.md", "to note"]);
      assert.equal(readlinkSync(path.join(w.phoneDir, "to note")), "note.md");
      assert.equal(readlinkSync(path.join(w.phoneDir, "dir/up")), path.normalize("../note.md"));
      assert.equal(w.readPhone("dir/up"), "note\n");
      const again = await w.syncPhone();
      assert.deepEqual([again.downloaded, again.uploaded], [[], []]);

      // The phone points a link at a folder, makes a new one, and puts a file where one was
      unlinkSync(path.join(w.phoneDir, "to note"));
      symlinkSync("dir", path.join(w.phoneDir, "to note"));
      symlinkSync("note.md", path.join(w.phoneDir, "new link"));
      unlinkSync(path.join(w.phoneDir, "dir/up"));
      w.writePhone("dir/up", "a file now\n");
      const sent = await w.syncPhone();
      assert.deepEqual(sent.uploaded.sort(), ["dir/up", "new link", "to note"]);
      assert.deepEqual(there(w, "to note"), ["120000", "dir"]);
      assert.deepEqual(there(w, "new link"), ["120000", "note.md"]);
      assert.deepEqual(there(w, "dir/up"), ["100644", "a file now"]);
      // The folder that the link points at was not gone into
      assert.deepEqual(w.pathsThere(), ["dir/up", "new link", "note.md", "to note"]);
      assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");

      // The remote makes a file of a link, and a link of a file
      w.commitThere({ "new link": "a file\n", "note.md": { link: "dir/up" } });
      const taken = await w.syncPhone();
      assert.deepEqual(taken.downloaded.sort(), ["new link", "note.md"]);
      assert.equal(lstatSync(path.join(w.phoneDir, "new link")).isFile(), true);
      assert.equal(w.readPhone("new link"), "a file\n");
      assert.equal(readlinkSync(path.join(w.phoneDir, "note.md")), path.normalize("dir/up"));
      const last = await w.syncPhone();
      assert.deepEqual([last.downloaded, last.uploaded], [[], []]);
    });

    it("keeps a link as a file that holds where it points, where links cannot be made", async () => {
      const w = setup({ "note.md": "note\n" });
      w.commitThere({ "to note": { link: "note.md" } });
      // A phone: its files are files, and it has no word for a link
      const phone: Partial<SyncOptions> = { fs: new CaseBlindFs(new NodeFs(w.phoneDir)) };
      const result = await w.syncPhone(phone);
      assert.deepEqual(result.downloaded.sort(), ["note.md", "to note"]);
      assert.equal(lstatSync(path.join(w.phoneDir, "to note")).isFile(), true);
      assert.equal(w.readPhone("to note"), "note.md");
      const again = await w.syncPhone(phone);
      assert.deepEqual([again.downloaded, again.uploaded], [[], []]);

      // Written anew there, it is still a link on the remote
      w.writePhone("to note", "other.md");
      w.writePhone("plain.md", "plain\n");
      const sent = await w.syncPhone(phone);
      assert.deepEqual(sent.uploaded.sort(), ["plain.md", "to note"]);
      assert.deepEqual(there(w, "to note"), ["120000", "other.md"]);
      assert.deepEqual(there(w, "plain.md"), ["100644", "plain"]);
      assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");
    });

    it("takes a link that an earlier version left out of the vault", { skip: !canLink }, async () => {
      const w = setup({ "note.md": "note\n" });
      w.commitThere({ "to note": { link: "note.md" } });
      await w.syncPhone();
      // As an earlier version left it: tracked, and not in the vault
      unlinkSync(path.join(w.phoneDir, "to note"));
      const statePath = path.join(w.phoneDir, ".piecemeal/state.json");
      const state = JSON.parse(readFileSync(statePath, "utf8")) as { absent: Record<string, true>; stat: Record<string, unknown> };
      state.absent["to note"] = true;
      delete state.stat["to note"];
      writeFileSync(statePath, JSON.stringify(state));
      const result = await w.syncPhone();
      assert.deepEqual([result.downloaded, result.deletedThere], [["to note"], []]);
      assert.equal(readlinkSync(path.join(w.phoneDir, "to note")), "note.md");
    });
  });

  // A phone and most computers take "a.md" and "A.md" for one file. Git does not.
  describe("in a vault that does not tell capital letters from small ones", () => {
    const blind = (w: { phoneDir: string }): Partial<SyncOptions> => ({ fs: new CaseBlindFs(new NodeFs(w.phoneDir)) });
    const names = (dir: string): string[] => readdirSync(dir).filter((name) => name !== ".piecemeal").sort();

    it("leaves out a file of the remote that is named like another but for capital letters", async () => {
      const w = setup();
      w.commitThere({ "Note.md": "capital\n", "note.md": "small\n", "other.md": "other\n" }, "first");
      const first = await w.syncPhone(blind(w));
      assert.equal(first.sameName.length, 1);
      const [out] = first.sameName;
      const kept = out === "Note.md" ? "note.md" : "Note.md";
      assert.deepEqual(names(w.phoneDir), [kept, "other.md"].sort());
      assert.equal(w.readPhone(kept), kept === "Note.md" ? "capital\n" : "small\n");

      // Nothing of this goes back to the remote
      const second = await w.syncPhone(blind(w));
      assert.deepEqual([second.uploaded, second.deletedThere, second.downloaded, second.sameName], [[], [], [], []]);
      assert.deepEqual(w.log(), ["first"]);

      // A change of the file that was left out does not reach the one that is here
      w.commitThere({ [out]: "changed on the computer\n" }, "change");
      const third = await w.syncPhone(blind(w));
      assert.deepEqual([third.sameName, third.downloaded, third.uploaded, third.busy], [[out], [], [], []]);
      assert.equal(w.readPhone(kept), kept === "Note.md" ? "capital\n" : "small\n");

      // Nor does its removal
      w.commitThere({ [out]: null }, "removal");
      const fourth = await w.syncPhone(blind(w));
      assert.deepEqual([fourth.deletedHere, fourth.uploaded, fourth.deletedThere, fourth.busy], [[], [], [], []]);
      assert.deepEqual(names(w.phoneDir), [kept, "other.md"].sort());
      const fifth = await w.syncPhone(blind(w));
      assert.deepEqual([fifth.downloaded, fifth.uploaded, fifth.deletedThere], [[], [], []]);
      assert.deepEqual(w.log(), ["removal", "change", "first"]);
    });

    it("takes a file that was left out for its name once the other one is gone", async () => {
      const w = setup();
      w.commitThere({ "Note.md": "capital\n", "note.md": "small\n" }, "first");
      const first = await w.syncPhone(blind(w));
      const [out] = first.sameName;
      const kept = out === "Note.md" ? "note.md" : "Note.md";

      // As long as the other one is there, a sync looks, asks the remote nothing, and says nothing
      const before = server.responseSizes.length;
      const second = await w.syncPhone({
        ...blind(w),
        sizes: async () => {
          throw new Error("the sizes were asked for");
        },
      });
      assert.deepEqual([second.downloaded, second.sameName], [[], []]);
      assert.equal(server.responseSizes.length - before, 1);

      // The one that had the name is removed on the device: its removal is sent, and the other one comes
      w.removePhone(kept);
      const third = await w.syncPhone(blind(w));
      assert.deepEqual([third.deletedThere, third.downloaded, third.sameName], [[kept], [out], []]);
      assert.deepEqual(names(w.phoneDir), [out]);
      assert.equal(w.readPhone(out), out === "Note.md" ? "capital\n" : "small\n");
      const fourth = await w.syncPhone(blind(w));
      assert.deepEqual([fourth.downloaded, fourth.uploaded, fourth.deletedThere, fourth.sameName], [[], [], [], []]);
      assert.deepEqual(w.log(), ["from the phone", "first"]);
    });

    it("leaves out a file of a folder that is spelled otherwise in the vault", async () => {
      const w = setup({ "Notes/a.md": "a\n" });
      await w.syncPhone(blind(w));
      w.commitThere({ "notes/b.md": "b\n" }, "another spelling");
      const result = await w.syncPhone(blind(w));
      assert.deepEqual([result.sameName, result.downloaded], [["notes/b.md"], []]);
      assert.deepEqual(names(path.join(w.phoneDir, "Notes")), ["a.md"]);
      const again = await w.syncPhone(blind(w));
      assert.deepEqual([again.uploaded, again.deletedThere], [[], []]);
    });

    it("takes a name that the remote spells otherwise now", async () => {
      const w = setup({ "Note.md": "a note\n" });
      await w.syncPhone(blind(w));
      w.commitThere({ "Note.md": null, "note.md": "a note\n" }, "small letters");
      const result = await w.syncPhone(blind(w));
      assert.deepEqual([result.deletedHere, result.downloaded, result.sameName], [["Note.md"], ["note.md"], []]);
      assert.deepEqual(names(w.phoneDir), ["note.md"]);
      assert.equal(w.readPhone("note.md"), "a note\n");
      const again = await w.syncPhone(blind(w));
      assert.deepEqual([again.uploaded, again.deletedThere, again.downloaded], [[], [], []]);
    });

    it("sends a name that the vault spells otherwise now", async () => {
      const w = setup({ "Note.md": "a note\n", "Folder/in.md": "inside\n" });
      await w.syncPhone(blind(w));
      renameSync(path.join(w.phoneDir, "Note.md"), path.join(w.phoneDir, "note.md"));
      renameSync(path.join(w.phoneDir, "Folder"), path.join(w.phoneDir, "folder"));
      const result = await w.syncPhone(blind(w));
      assert.deepEqual([result.uploaded.sort(), result.deletedThere.sort()], [["folder/in.md", "note.md"], ["Folder/in.md", "Note.md"]]);
      w.pullPc();
      assert.deepEqual(names(w.pcDir), [".git", "folder", "note.md"]);
      assert.equal(w.readPc("folder/in.md"), "inside\n");
      const again = await w.syncPhone(blind(w));
      assert.deepEqual([again.uploaded, again.deletedThere, again.downloaded], [[], [], []]);
    });
  });

  // An iPhone, an iPad and the apps of a Mac keep "한" as its three parts and "é" as "e" and an accent,
  // whatever a name was written as. Git keeps a name as it is given, which for most is in one piece.
  describe("in a vault that takes the letters of a name apart", () => {
    const apple = (w: { phoneDir: string }): Partial<SyncOptions> => ({
      fs: new DecomposingFs(new NodeFs(w.phoneDir)),
      composeNames: true,
    });
    const apart = (name: string): string => name.normalize("NFD");
    const names = (dir: string): string[] => readdirSync(dir).filter((name) => name !== ".piecemeal").sort();

    it("takes names with such letters, and does not send them back under another spelling", async () => {
      const w = setup();
      w.commitThere({ "한글 노트.md": "한글\n", "폴더/깊은 곳.md": "깊다\n", "café.md": "coffee\n", "plain.md": "plain\n" }, "first");
      const first = await w.syncPhone(apple(w));
      assert.deepEqual([...first.downloaded].sort(), ["café.md", "plain.md", "폴더/깊은 곳.md", "한글 노트.md"].sort());
      // The device spells them its own way
      assert.deepEqual(names(w.phoneDir), ["café.md", "plain.md", "폴더", "한글 노트.md"].map(apart).sort());
      assert.equal(w.readPhone(apart("폴더/깊은 곳.md")), "깊다\n");

      const second = await w.syncPhone(apple(w));
      assert.deepEqual([second.downloaded, second.uploaded, second.deletedHere, second.deletedThere], [[], [], [], []]);
      assert.deepEqual(w.log(), ["first"]);

      // A change of either side reaches the same file
      w.writePhone(apart("한글 노트.md"), "한글, 폰에서 고침\n");
      w.commitThere({ "폴더/깊은 곳.md": "더 깊다\n" }, "change");
      const third = await w.syncPhone(apple(w));
      assert.deepEqual([third.uploaded, third.downloaded, third.deletedThere, third.conflicts], [["한글 노트.md"], ["폴더/깊은 곳.md"], [], []]);
      assert.equal(w.readPhone(apart("폴더/깊은 곳.md")), "더 깊다\n");
      assert.deepEqual(w.pathsThere(), ["café.md", "plain.md", "폴더/깊은 곳.md", "한글 노트.md"].sort());
      assert.deepEqual(names(path.join(w.phoneDir, apart("폴더"))), [apart("깊은 곳.md")]);
    });

    it("sends a new name with its letters in one piece", async () => {
      const w = setup({ "a.md": "a\n" });
      await w.syncPhone(apple(w));
      w.writePhone(apart("새 폴더/새 노트.md"), "새로 썼다\n");
      const result = await w.syncPhone(apple(w));
      assert.deepEqual(result.uploaded, ["새 폴더/새 노트.md"]);
      assert.deepEqual(w.pathsThere(), ["a.md", "새 폴더/새 노트.md"].sort());
      const again = await w.syncPhone(apple(w));
      assert.deepEqual([again.uploaded, again.downloaded, again.deletedThere], [[], [], []]);

      // The removal of the file on the device removes that one
      w.removePhone(apart("새 폴더/새 노트.md"));
      const removal = await w.syncPhone(apple(w));
      assert.deepEqual(removal.deletedThere, ["새 폴더/새 노트.md"]);
      assert.deepEqual(w.pathsThere(), ["a.md"]);
    });

    it("keeps a name that the repository spells in parts", async () => {
      const w = setup();
      const there = apart("분해된 이름.md");
      w.commitThere({ [there]: "one\n" }, "first");
      const first = await w.syncPhone(apple(w));
      assert.deepEqual(first.downloaded, [there]);
      w.writePhone(there, "two\n");
      const second = await w.syncPhone(apple(w));
      assert.deepEqual([second.uploaded, second.deletedThere], [[there], []]);
      assert.deepEqual(w.pathsThere(), [there]);
    });

    it("leaves out a file of the remote whose name differs from another in this only", async () => {
      const w = setup();
      const whole = "이름.md";
      w.commitThere({ [whole]: "whole\n", [apart(whole)]: "apart\n" }, "first");
      const first = await w.syncPhone(apple(w));
      assert.equal(first.downloaded.length, 1);
      assert.equal(first.sameName.length, 1);
      assert.deepEqual(names(w.phoneDir), [apart(whole)]);
      const second = await w.syncPhone(apple(w));
      assert.deepEqual([second.uploaded, second.deletedThere, second.downloaded, second.sameName], [[], [], [], []]);
      assert.deepEqual(w.pathsThere(), [whole, apart(whole)].sort());
    });
  });
  describe("on a device that drops its own changes", () => {
    const drop: Partial<SyncOptions> = { dropLocal: () => true };
    const dropBelow: Partial<SyncOptions> = { dropLocal: (file) => file.startsWith("read/") };
    const image = (byte: number): Buffer => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, byte, 10, 1, 10, 2, 10]);
    /** The files of the phone, with a place for what is discarded, as Obsidian has its trash */
    const withTrash = (w: ReturnType<typeof setup>) => {
      const fs = new NodeFs(w.phoneDir) as NodeFs & { discard?: (file: string) => Promise<void> };
      const trashed: Record<string, string | null> = {};
      fs.discard = async (file) => {
        trashed[file] = w.readPhone(file);
        await fs.remove(file);
      };
      return { fs, trashed };
    };

    it("puts the version of the repository back where the device changed, made or removed a file, and sends nothing", async () => {
      const w = setup({ "a.md": "a\n", "b.md": "b\n", "c.md": "c\n" });
      await w.syncPhone();
      w.commitThere({ "c.md": "c from the computer\n", "d.md": "d\n" }, "from the computer");
      w.writePhone("a.md", "a of the phone\n");
      w.removePhone("b.md");
      w.writePhone("new/e.md", "e\n");
      const { fs, trashed } = withTrash(w);
      const result = await w.syncPhone({ ...drop, fs });
      assert.deepEqual(
        [result.dropped.sort(), result.downloaded.sort(), result.uploaded, result.deletedHere, result.deletedThere, result.conflicts],
        [["a.md", "b.md", "new/e.md"], ["c.md", "d.md"], [], [], [], []],
      );
      assert.deepEqual(
        ["a.md", "b.md", "c.md", "d.md", "new/e.md"].map((file) => w.readPhone(file)),
        ["a\n", "b\n", "c from the computer\n", "d\n", null],
      );
      // The folder that the device made goes with its last file
      assert.equal(existsSync(path.join(w.phoneDir, "new")), false);
      assert.deepEqual(trashed, { "a.md": "a of the phone\n", "new/e.md": "e\n" });
      assert.deepEqual(w.log(), ["from the computer", "first"]);
      const again = await w.syncPhone({ ...drop, fs });
      assert.deepEqual([again.dropped, again.downloaded, again.uploaded], [[], [], []]);
    });

    it("takes the version of the repository of a file that both sides changed, without a stop, also of one that waited", async () => {
      const w = setup({ "note.md": "start\n", "pic.png": image(1) });
      await w.syncPhone();
      w.commitThere({ "note.md": "the computer's\n", "pic.png": image(2) }, "from the computer");
      w.writePhone("note.md", "the phone's\n");
      w.writePhone("pic.png", image(3));
      // Without the setting the sync stops at the two
      assert.deepEqual((await w.syncPhone()).conflicts, ["note.md", "pic.png"]);

      const result = await w.syncPhone(drop);
      assert.deepEqual([result.conflicts, result.dropped.sort(), result.uploaded, result.merged], [[], ["note.md", "pic.png"], [], []]);
      assert.equal(w.readPhone("note.md"), "the computer's\n");
      assert.deepEqual(readFileSync(path.join(w.phoneDir, "pic.png")), image(2));
      assert.deepEqual(await conflictsOf(w.options()), []);

      // A text that could be put together is not: the change of this device goes
      w.commitThere({ "note.md": "the computer's\nmore\n" }, "again from the computer");
      w.writePhone("note.md", "before\nthe computer's\n");
      const again = await w.syncPhone(drop);
      assert.deepEqual([again.merged, again.dropped, again.uploaded, again.conflicts], [[], ["note.md"], [], []]);
      assert.equal(w.readPhone("note.md"), "the computer's\nmore\n");
      assert.deepEqual(w.log(), ["again from the computer", "from the computer", "first"]);
    });

    it("drops at a first sync what the vault holds otherwise than the repository", async () => {
      const w = setup({ "a.md": "a\n" });
      w.writePhone("a.md", "a of the phone\n");
      w.writePhone("mine.md", "mine\n");
      const result = await w.syncPhone(drop);
      assert.deepEqual([result.uploaded, result.dropped.sort(), result.downloaded], [[], ["a.md", "mine.md"], []]);
      assert.deepEqual([w.readPhone("a.md"), w.readPhone("mine.md")], ["a\n", null]);
      assert.deepEqual(w.log(), ["first"]);
    });

    it("drops a file that is too large to send, and writes nothing into .gitignore", async () => {
      const w = setup({ "a.md": "a\n" });
      await w.syncPhone();
      w.writePhone("big.bin", Buffer.alloc(20_000, 1));
      w.writePhone("a.md", Buffer.alloc(20_000, 65));
      const result = await w.syncPhone(drop);
      assert.deepEqual([result.tooLargeIgnored, result.tooLargeChanged, result.dropped.sort(), result.uploaded], [[], [], ["a.md", "big.bin"], []]);
      assert.deepEqual([w.readPhone(".gitignore"), w.readPhone("a.md"), w.readPhone("big.bin")], [null, "a\n", null]);
      const again = await w.syncPhone(drop);
      assert.deepEqual([again.dropped, again.downloaded, again.uploaded], [[], [], []]);
    });

    it("drops below the paths that it is told only, and syncs the rest as always", async () => {
      const w = setup({ "read/a.md": "a\n", "read/b.md": "b\n", "c.md": "one\ntwo\nthree\n", "d.md": "d\n" });
      await w.syncPhone();
      w.commitThere({ "read/a.md": "a from the computer\n", "c.md": "ONE\ntwo\nthree\n" }, "from the computer");
      w.writePhone("read/a.md", "a of the phone\n");
      w.removePhone("read/b.md");
      w.writePhone("read/new.md", "new\n");
      w.writePhone("c.md", "one\ntwo\nTHREE\n");
      w.removePhone("d.md");
      w.writePhone("e.md", "e\n");
      const result = await w.syncPhone(dropBelow);
      assert.deepEqual(
        [result.dropped.sort(), result.merged, result.uploaded.sort(), result.deletedThere, result.conflicts],
        [["read/a.md", "read/b.md", "read/new.md"], ["c.md"], ["c.md", "e.md"], ["d.md"], []],
      );
      assert.deepEqual(
        ["read/a.md", "read/b.md", "read/new.md", "c.md"].map((file) => w.readPhone(file)),
        ["a from the computer\n", "b\n", null, "ONE\ntwo\nTHREE\n"],
      );
      assert.deepEqual(w.pathsThere(), ["c.md", "e.md", "read/a.md", "read/b.md"]);
      const again = await w.syncPhone(dropBelow);
      assert.deepEqual([again.dropped, again.downloaded, again.uploaded], [[], [], []]);
    });

    it("waits for a person with the files outside of those paths only", async () => {
      const w = setup({ "read/a.md": "start\n", "b.md": "start\n" });
      await w.syncPhone();
      w.commitThere({ "read/a.md": "the computer's\n", "b.md": "the computer's\n" }, "from the computer");
      w.writePhone("read/a.md", "the phone's\n");
      w.writePhone("b.md", "the phone's\n");
      assert.deepEqual((await w.syncPhone()).conflicts, ["b.md", "read/a.md"]);
      assert.deepEqual((await w.syncPhone(dropBelow)).conflicts, ["b.md"]);
      // Nothing is dropped either as long as one waits
      assert.equal(w.readPhone("read/a.md"), "the phone's\n");

      await resolveOne(w.options(dropBelow), "b.md", "mine");
      const result = await w.syncPhone(dropBelow);
      assert.deepEqual([result.conflicts, result.dropped, result.uploaded], [[], ["read/a.md"], ["b.md"]]);
      assert.equal(w.readPhone("read/a.md"), "the computer's\n");
    });

    it("removes a new file that is too large below those paths, and writes one from elsewhere into .gitignore, also where that is to be dropped", async () => {
      const w = setup({ "a.md": "a\n" });
      await w.syncPhone();
      w.writePhone("read/big.bin", Buffer.alloc(20_000, 1));
      w.writePhone("big.bin", Buffer.alloc(20_001, 1));
      const some: Partial<SyncOptions> = { dropLocal: (file) => file.startsWith("read/") || file === ".gitignore" };
      const result = await w.syncPhone(some);
      assert.deepEqual([result.dropped, result.tooLargeIgnored, result.uploaded], [["read/big.bin"], ["big.bin"], [".gitignore"]]);
      assert.deepEqual([existsSync(path.join(w.phoneDir, "read/big.bin")), existsSync(path.join(w.phoneDir, "big.bin"))], [false, true]);
      const again = await w.syncPhone(some);
      assert.deepEqual([again.dropped, again.tooLargeIgnored, again.uploaded], [[], [], []]);
    });

    it("goes by the .gitignore of the repository where the one of the device is dropped", async () => {
      for (const dropLocal of [() => true, (file: string) => file === ".gitignore"]) {
        const w = setup({ ".gitignore": "/private/\n", "a.md": "a\n" });
        await w.syncPhone();
        w.writePhone(".gitignore", "\n");
        w.writePhone("private/x.md", "x\n");
        const result = await w.syncPhone({ dropLocal });
        // Neither sent nor removed: the repository leaves it out
        assert.deepEqual([result.dropped, result.uploaded], [[".gitignore"], []]);
        assert.deepEqual([w.readPhone(".gitignore"), w.readPhone("private/x.md")], ["/private/\n", "x\n"]);
      }
    });

    it("does not take a large file that it drops for one that got another name elsewhere", async () => {
      const large = Buffer.alloc(20_000, 1);
      const w = setup({ "a.md": "a\n" });
      w.writePhone("V/a.bin", large);
      await w.syncPhone({ maxFileBytes: 30_000, batchBytes: 30_000 });
      w.removePhone("V/a.bin");
      w.writePhone("read/a.bin", large);
      w.writePhone("work/a.bin", large);
      const result = await w.syncPhone(dropBelow);
      assert.deepEqual([result.dropped, result.uploaded, result.tooLargeIgnored], [["read/a.bin"], ["work/a.bin"], []]);
      assert.deepEqual(w.pathsThere(), ["a.md", "work/a.bin"]);
    });

    it("stops where the repository has nothing to hold the vault against, and removes nothing", async () => {
      const empty = setup();
      empty.writePhone("a.md", "a\n");
      await assert.rejects(empty.syncPhone(drop), /has no branch/);
      const w = setup({ "a.md": "a\n" });
      w.writePhone("mine.md", "mine\n");
      await assert.rejects(w.syncPhone({ ...drop, branch: "mian" }), /has no branch mian/);
      assert.deepEqual([empty.readPhone("a.md"), w.readPhone("mine.md")], ["a\n", "mine\n"]);
    });

    it("keeps what the device needs to go on syncing where the repository does not have it, and does not send it", async () => {
      const w = setup({ "a.md": "a\n" });
      w.writePhone("own/main.js", "code\n");
      w.writePhone("other.md", "other\n");
      const result = await w.syncPhone({ ...drop, keepHere: (file) => file.startsWith("own/") });
      assert.deepEqual([result.dropped, result.uploaded, w.readPhone("own/main.js")], [["other.md"], [], "code\n"]);
    });

    it("leaves a file alone where the repository has a repository inside it", async () => {
      const w = setup({ "a.md": "a\n" });
      const pc = path.basename(w.pcDir);
      server.git(pc, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},lib`);
      server.git(pc, "commit", "-q", "-m", "a repository inside");
      server.git(pc, "push", "-q", "origin", "HEAD:main");
      await w.syncPhone(drop);
      w.writePhone("lib", "mine\n");
      const result = await w.syncPhone(drop);
      assert.deepEqual([result.dropped, result.uploaded, w.readPhone("lib")], [[], [], "mine\n"]);
      assert.deepEqual(w.log(), ["a repository inside", "first"]);
    });

    it("names what it drops before it does, and in no other list", async () => {
      const w = setup({ "a.md": "a\n", "b.md": "b\n" });
      w.writePhone("a.md", "a of the phone\n");
      w.writePhone("mine.md", "mine\n");
      const plans: Plan[] = [];
      const confirm = (plan: Plan): Promise<boolean> => {
        plans.push(plan);
        return Promise.resolve(false);
      };
      await assert.rejects(w.syncPhone({ ...drop, confirm }), CancelledError);
      assert.deepEqual(plans, [{ first: true, tracked: 0, take: 1, send: 0, removeHere: [], removeThere: [], replace: [], drop: ["a.md", "mine.md"], bothChanged: [], links: [] }]);
      assert.equal(w.readPhone("mine.md"), "mine\n");
    });
  });
  describe("with notes that are trimmed before they are sent", () => {
    const trim: Partial<SyncOptions> = { trimNotes: true };
    const names = (dir: string): string[] => readdirSync(dir).filter((name) => name !== ".piecemeal").sort();

    it("sends a note that the phone changed without the white space at the ends of its lines, and leaves the file of the phone as it is", async () => {
      const w = setup({ "note.md": "start\n", "data.txt": "start\n" });
      await w.syncPhone(trim);
      w.writePhone("note.md", "one  \ntwo\t\n \n\n");
      w.writePhone("data.txt", "one  \n");
      const result = await w.syncPhone(trim);

      assert.deepEqual(result.uploaded.sort(), ["data.txt", "note.md"]);
      w.pullPc();
      assert.equal(w.readPc("note.md"), "one\ntwo\n");
      // What is not a note is sent as it is
      assert.equal(w.readPc("data.txt"), "one  \n");
      assert.equal(w.readPhone("note.md"), "one  \ntwo\t\n \n\n");
      assert.equal(server.git(path.basename(w.url), "fsck", "--strict"), "");

      // Nothing more to send, also where the file is read again: it has a new time, and the same bytes
      w.writePhone("note.md", "one  \ntwo\t\n \n\n");
      assert.deepEqual((await w.changesPhone(trim)).changes, []);
      const again = await w.syncPhone(trim);
      assert.deepEqual([again.uploaded, again.downloaded, again.conflicts], [[], [], []]);
      assert.deepEqual(w.log(), ["from the phone", "first"]);
    });

    it("takes a note that differs from what was agreed on only by such white space for no change, so the version of the remote takes its place and nothing waits", async () => {
      /** A program on the phone took the line break at the end of the note away, after the computer changed it */
      const run = async (extra: Partial<SyncOptions>) => {
        const w = setup({ "note.md": "start\n" });
        await w.syncPhone();
        w.commitThere({ "note.md": "the computer's\n" }, "from the computer");
        w.writePhone("note.md", "start");
        const result = await w.syncPhone(extra);
        return { w, result };
      };
      const { w, result } = await run(trim);
      assert.deepEqual([result.conflicts, result.uploaded, result.downloaded], [[], [], ["note.md"]]);
      assert.equal(w.readPhone("note.md"), "the computer's\n");
      assert.deepEqual(names(w.phoneDir), ["note.md"]);
      w.pullPc();
      assert.equal(w.readPc("note.md"), "the computer's\n");

      // Untrimmed, both changed the one line of the note, so the sync waits for a person
      const untrimmed = await run({});
      assert.deepEqual([untrimmed.result.conflicts, untrimmed.result.downloaded, untrimmed.result.uploaded], [["note.md"], [], []]);
      assert.equal(untrimmed.w.readPhone("note.md"), "start");
    });

    it("leaves a note of the remote as it is, white space and all, where the phone did not change it", async () => {
      const w = setup({ "note.md": "start  \n\n", "same.md": "same  \n" });
      // The phone has one of them already, to the byte: a first sync takes it as it is, and does not replace it
      w.writePhone("same.md", "same  \n");
      const first = await w.syncPhone(trim);
      assert.deepEqual([first.downloaded, first.replaced, first.uploaded], [["note.md"], [], []]);
      assert.equal(w.readPhone("note.md"), "start  \n\n");

      w.writePhone("note.md", "start  \n\n");
      const again = await w.syncPhone(trim);
      assert.deepEqual([again.uploaded, again.downloaded], [[], []]);
      assert.deepEqual(w.log(), ["first"]);
    });

    it("puts a text together from the note as it is sent", async () => {
      const w = setup({ "note.md": "a\nb\nc\n" });
      await w.syncPhone(trim);
      w.commitThere({ "note.md": "a\nb\nC\n" }, "from the computer");
      w.writePhone("note.md", "A  \nb\nc\n");
      const result = await w.syncPhone(trim);

      assert.deepEqual([result.merged, result.conflicts], [["note.md"], []]);
      assert.equal(w.readPhone("note.md"), "A\nb\nC\n");
      w.pullPc();
      assert.equal(w.readPc("note.md"), "A\nb\nC\n");
    });

    it("sends the note that a person kept as it is sent", async () => {
      const w = setup({ "note.md": "start\n" });
      await w.syncPhone(trim);
      w.commitThere({ "note.md": "the computer's\n" }, "from the computer");
      w.writePhone("note.md", "the phone's  \n\n");
      const result = await w.syncPhone(trim);
      assert.deepEqual(result.conflicts, ["note.md"]);

      await resolveOne(w.options(trim), "note.md", "mine");
      const again = await w.syncPhone(trim);
      assert.deepEqual([again.uploaded, again.downloaded, again.conflicts], [["note.md"], [], []]);
      w.pullPc();
      assert.equal(w.readPc("note.md"), "the phone's\n");
      const last = await w.syncPhone(trim);
      assert.deepEqual([last.uploaded, last.downloaded, last.conflicts], [[], [], []]);
    });

    it("sends a note as it is when it is not told to trim", async () => {
      const w = setup({ "note.md": "start\n" });
      await w.syncPhone();
      w.writePhone("note.md", "one  \n\n");
      await w.syncPhone();
      w.pullPc();
      assert.equal(w.readPc("note.md"), "one  \n\n");
    });
  });
});
