import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { type Computer } from "../../tests/computer.ts";
import { filters, KEYS } from "../../tests/crypt.ts";
import { clone, phone, send, server, there, type World, world } from "../../tests/world.ts";
import { filterRules, readKey } from "./seal.ts";
import { conflictsOf, contentsOf, localChanges, resolve, revert, sync, type SyncOptions, type SyncResult } from "./sync.ts";

const RULES = "s-*.md filter=git-crypt -diff\n";
/** In every text that is not to be seen in the repository */
const SECRET = "made-up-secret";
const TEXT = `site\n - id: someone\n   pw: ${SECRET}\nfour\nfive\nsix\nseven\n`;

interface Phone {
  dir: string;
  options: (more?: Partial<SyncOptions>) => SyncOptions;
  sync: (more?: Partial<SyncOptions>) => Promise<SyncResult>;
  write: (file: string, text: string | Buffer) => void;
  read: (file: string) => string | null;
}

let count = 0;
let clock = Date.parse("2026-01-01T00:00:00Z");
function newPhone(w: World, sealKey: string | undefined = KEYS.key): Phone {
  const dir = path.join(server.root, `${w.name}-phone${++count}`);
  mkdirSync(dir);
  const options = (more: Partial<SyncOptions> = {}): SyncOptions => phone(dir, w.url, { sealKey, ...more });
  return {
    dir,
    options,
    sync: (more) => sync(options(more)),
    write(file, text) {
      writeFileSync(path.join(dir, file), text);
      clock += 60_000;
      utimesSync(path.join(dir, file), clock / 1000, clock / 1000);
    },
    read: (file) => (existsSync(path.join(dir, file)) ? readFileSync(path.join(dir, file), "utf8") : null),
  };
}

function unlock(computer: Computer, key = KEYS.key): void {
  for (const setting of filters(key)) {
    computer.git(...setting);
  }
}

/** A repository with an encrypted note in it, made on a computer that has the key: `b`. `a` has none. */
async function sealedWorld(): Promise<World> {
  const w = await world({ "a.md": "a\n" });
  unlock(w.b);
  await w.b.write(".gitattributes", RULES);
  await w.b.write("s-x.md", TEXT);
  send(w.b, "sealed");
  return w;
}

const pull = (who: Computer): void => void who.git("pull", "-q", "--rebase", "origin", "main");
const blobThere = (w: World, file: string): Buffer => execFileSync("git", ["cat-file", "blob", `main:${file}`], { cwd: path.join(server.root, `${w.name}.git`) });

/** Nothing that the repository was ever sent holds the text as it is, and the computer with the key reads what is there. */
async function tight(w: World, file = "s-x.md"): Promise<void> {
  const all = execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], { cwd: path.join(server.root, `${w.name}.git`), maxBuffer: 1e9 });
  assert.equal(all.includes(SECRET), false, "the repository holds the text as it is");
  if (file !== "") {
    assert.equal(blobThere(w, file).subarray(0, 10).toString("latin1"), "\0GITCRYPT\0");
  }
  pull(w.b);
  assert.equal(w.b.git("status", "--porcelain"), "");
  assert.doesNotMatch(there(w, "fsck --no-dangling"), /error|missing/);
}

describe("a repository that holds some of its files encrypted", () => {
  it("has them as they are on the phone, and encrypted in the repository", async () => {
    const w = await sealedWorld();
    const p = newPhone(w);
    const first = await p.sync();
    assert.deepEqual([p.read("s-x.md"), first.locked, first.damaged], [TEXT, [], []]);
    const quiet = await p.sync();
    assert.deepEqual([quiet.uploaded, quiet.downloaded, quiet.commit], [[], [], first.commit]);

    p.write("s-x.md", `${TEXT}from the phone\n`);
    p.write("s-new.md", `${SECRET} too\n`);
    p.write("open.md", "for everybody\n");
    assert.deepEqual((await localChanges(p.options())).changes.map(({ path: at, kind }) => [at, kind]), [["open.md", "new"], ["s-new.md", "new"], ["s-x.md", "changed"]]);
    assert.deepEqual((await p.sync()).uploaded.sort(), ["open.md", "s-new.md", "s-x.md"]);
    await tight(w);
    assert.deepEqual([await w.b.read("s-x.md"), await w.b.read("s-new.md"), blobThere(w, "open.md").toString()], [`${TEXT}from the phone\n`, `${SECRET} too\n`, "for everybody\n"]);

    await w.b.write("s-x.md", `from the computer\n${TEXT}`);
    send(w.b);
    assert.deepEqual((await p.sync()).downloaded, ["s-x.md"]);
    assert.equal(p.read("s-x.md"), `from the computer\n${TEXT}`);
    assert.deepEqual((await localChanges(p.options())).changes, []);
  });

  it("takes a file that did not change for what it is, whatever its time says", async () => {
    const w = await sealedWorld();
    const p = newPhone(w);
    await p.sync();
    p.write("s-x.md", TEXT);
    assert.deepEqual((await localChanges(p.options())).changes, []);
    const again = await p.sync();
    assert.deepEqual([again.uploaded, again.downloaded], [[], []]);
  });

  it("puts together what both sides changed, and stops where that cannot be", async () => {
    const w = await sealedWorld();
    const p = newPhone(w);
    await p.sync();
    await w.b.write("s-x.md", TEXT.replace("site", "SITE"));
    send(w.b);
    p.write("s-x.md", TEXT.replace("seven", "SEVEN"));
    assert.deepEqual((await p.sync()).merged, ["s-x.md"]);
    const both = TEXT.replace("site", "SITE").replace("seven", "SEVEN");
    await tight(w);
    assert.deepEqual([p.read("s-x.md"), await w.b.read("s-x.md")], [both, both]);
    assert.deepEqual([(await p.sync()).uploaded, (await localChanges(p.options())).changes], [[], []]);

    for (const choice of ["theirs", "mine", "bytes"] as const) {
      const [theirs, mine] = [`theirs ${choice} ${SECRET}\n`, `mine ${choice} ${SECRET}\n`];
      await w.b.write("s-x.md", theirs);
      send(w.b);
      p.write("s-x.md", mine);
      assert.deepEqual((await p.sync()).conflicts, ["s-x.md"]);
      assert.equal(p.read("s-x.md"), mine);
      const [waiting] = await conflictsOf(p.options());
      const shown = await contentsOf(p.options(), [{ path: "s-x.md", oid: waiting.theirs.oid }]);
      assert.equal(Buffer.from(shown.get(waiting.theirs.oid)!).toString(), theirs);
      await resolve(p.options(), new Map([["s-x.md", choice === "bytes" ? Buffer.from(`made of both ${SECRET}\n`) : choice]]));
      assert.deepEqual((await p.sync()).conflicts, []);
      await tight(w);
      const now = { theirs, mine, bytes: `made of both ${SECRET}\n` }[choice];
      assert.deepEqual([p.read("s-x.md"), await w.b.read("s-x.md")], [now, now]);
    }
  });

  it("takes a change back", async () => {
    const w = await sealedWorld();
    const p = newPhone(w);
    await p.sync();
    p.write("s-x.md", "nothing of it\n");
    const { changes } = await localChanges(p.options());
    assert.deepEqual((await revert(p.options(), changes)).reverted, ["s-x.md"]);
    assert.equal(p.read("s-x.md"), TEXT);
    assert.deepEqual((await p.sync()).uploaded, []);
  });

  it("trims a note before it is encrypted", async () => {
    const w = await sealedWorld();
    const p = newPhone(w);
    await p.sync();
    p.write("s-x.md", `${TEXT}more   \n\n\n`);
    await p.sync();
    await tight(w);
    assert.equal(await w.b.read("s-x.md"), `${TEXT}more\n`);
    assert.deepEqual([(await p.sync()).uploaded, (await localChanges(p.options())).changes], [[], []]);
  });

  it("leaves them alone without a key, or with another one, and takes them once it has the key", async () => {
    for (const key of [undefined, KEYS.other, KEYS.named]) {
      const w = await sealedWorld();
      const p = newPhone(w, undefined);
      const more = { sealKey: key };
      p.write("s-mine.md", `${SECRET} of the phone\n`);
      const first = await p.sync(more);
      assert.deepEqual([first.locked.sort(), p.read("s-x.md"), p.read("a.md")], [["s-mine.md", "s-x.md"], null, "a\n"]);
      p.write("a.md", "a of the phone\n");
      p.write("s-x.md", "a file of that name\n");
      assert.deepEqual((await p.sync(more)).uploaded, ["a.md"]);
      assert.equal(p.read("s-x.md"), "a file of that name\n");
      await tight(w);
      unlinkSync(path.join(p.dir, "s-x.md"));

      const then = await p.sync({ sealKey: KEYS.key });
      assert.deepEqual([then.locked, then.downloaded, then.uploaded, p.read("s-x.md")], [[], ["s-x.md"], ["s-mine.md"], TEXT]);
      await tight(w);

      // And when the key is gone again, what was changed since waits for it
      p.write("s-x.md", `${TEXT}later\n`);
      const without = await p.sync(more);
      assert.deepEqual([without.uploaded, without.locked.sort()], [[], ["s-mine.md", "s-x.md"]]);
      assert.deepEqual((await p.sync({ sealKey: KEYS.key })).uploaded, ["s-x.md"]);
      await tight(w);
    }
  });

  it("puts right what an earlier version left encrypted in the vault", async () => {
    for (const touched of [false, true]) {
      const w = await sealedWorld();
      const p = newPhone(w);
      await p.sync();
      // As up to 0.13: the file as it is in the repository, and no word of it in what was noted
      const raw = blobThere(w, "s-x.md");
      p.write("s-x.md", raw);
      const at = path.join(p.dir, ".piecemeal/state.json");
      const state = JSON.parse(readFileSync(at, "utf8")) as { sealed?: unknown; sealKey?: unknown; stat: Record<string, unknown> };
      delete state.sealed;
      delete state.sealKey;
      state.stat["s-x.md"] = { size: raw.length, mtime: clock };
      writeFileSync(at, JSON.stringify(state));
      if (touched) {
        // Opened and saved as if it were text
        p.write("s-x.md", raw.toString("utf8"));
      }
      const result = await p.sync();
      assert.deepEqual([result.uploaded, result.conflicts, result.downloaded, p.read("s-x.md")], [[], [], ["s-x.md"], TEXT]);
      await tight(w);
      assert.deepEqual([(await p.sync()).downloaded, (await localChanges(p.options())).changes], [[], []]);
    }
  });

  it("encrypts nothing before a computer did", async () => {
    const w = await world({ "a.md": "a\n", ".gitattributes": RULES, "s-x.md": "not encrypted yet\n" });
    const p = newPhone(w);
    p.write("s-new.md", `${SECRET}\n`);
    assert.deepEqual((await p.sync()).locked.sort(), ["s-new.md", "s-x.md"]);
    await tight(w, "");
    unlock(w.b);
    w.b.git("add", "--renormalize", ".");
    send(w.b);
    const then = await p.sync();
    assert.deepEqual([then.locked, then.uploaded, p.read("s-x.md")], [[], ["s-new.md"], "not encrypted yet\n"]);
    await tight(w);
  });

  for (const how of ["pushed over the old one", "in a repository made anew under the same address"]) {
    it(`goes on, and loses nothing, when the history begins again with encrypted notes, ${how}`, async () => {
      const w = await world({ "a.md": "a\n", "b.md": "one\ntwo\nthree\n", "s-x.md": TEXT, "s-y.md": TEXT });
      const p = newPhone(w);
      const late = newPhone(w);
      await p.sync({ sealKey: undefined });
      await late.sync({ sealKey: undefined });
      // What was not sent yet
      for (const { write } of [p, late]) {
        write("a.md", "a from the phone\n");
        write("new.md", "new on the phone\n");
        write("s-x.md", `${TEXT}from the phone\n`);
      }

      const { b } = w;
      b.git("pull", "-q", "origin", "main");
      unlock(b);
      await b.write(".gitattributes", RULES);
      b.git("add", "--renormalize", ".");
      b.git("add", "-A");
      b.git("checkout", "-q", "--orphan", "fresh");
      b.git("commit", "-q", "-m", "begin");
      if (how.startsWith("in a")) {
        const bare = path.join(server.root, `${w.name}.git`);
        const config = readFileSync(path.join(bare, "config"));
        rmSync(bare, { recursive: true });
        execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
        writeFileSync(path.join(bare, "config"), config);
      }
      b.git("push", "-q", "--force", "origin", "fresh:main");
      b.git("checkout", "-q", "-B", "main");

      const without = await late.sync({ sealKey: undefined });
      assert.deepEqual([without.locked, late.read("s-x.md"), late.read("s-y.md")], [["s-x.md", "s-y.md"], `${TEXT}from the phone\n`, TEXT]);
      assert.deepEqual(without.uploaded.sort(), ["a.md", "new.md"]);
      const { conflicts } = await p.sync();
      if (how.startsWith("in a")) {
        // The text that both sides had agreed on is nowhere any more, so the person is asked
        assert.deepEqual([conflicts, p.read("s-x.md")], [["s-x.md"], `${TEXT}from the phone\n`]);
        await resolve(p.options(), new Map([["s-x.md", "mine"]]));
        assert.deepEqual((await p.sync()).conflicts, []);
        await tight(w);
      } else {
        // What was pushed over is still in the repository, as it was
        assert.deepEqual(conflicts, []);
        await assert.rejects(tight(w), /holds the text as it is/);
        pull(b);
      }
      // The other one gets its key only now, and has made the same change
      const last = await late.sync();
      assert.deepEqual([last.locked, last.conflicts, late.read("s-x.md"), late.read("s-y.md")], [[], [], `${TEXT}from the phone\n`, TEXT]);
      assert.deepEqual([await b.read("a.md"), await b.read("new.md"), await b.read("s-x.md"), await b.read("s-y.md")], ["a from the phone\n", "new on the phone\n", `${TEXT}from the phone\n`, TEXT]);
      assert.equal(there(w, "rev-list --max-parents=0 main").trim().split("\n").length, 1);
    });
  }

  it("stops for a key that is none", async () => {
    const w = await sealedWorld();
    await assert.rejects(newPhone(w, "not a key").sync(), /not one that git-crypt wrote/);
    // Also where nothing is encrypted yet, and nothing is to be synced
    const plain = await world({ "a.md": "a\n" });
    const p = newPhone(plain);
    await p.sync();
    for (const key of ["not a key", KEYS.key.slice(0, -8), KEYS.key.slice(8)]) {
      await assert.rejects(p.sync({ sealKey: key }), /not one that git-crypt wrote/);
    }
    assert.deepEqual((await p.sync({ sealKey: `${KEYS.key.slice(0, 60)}\n${KEYS.key.slice(60)}\n` })).locked, []);
  });

  it("goes on when the repository begins to encrypt a note that the phone has", async () => {
    for (const changed of ["neither", "phone", "computer", "both"]) {
      const w = await world({ "a.md": "a\n", "s-x.md": TEXT.replace(SECRET, "before") });
      const p = newPhone(w);
      await p.sync();
      const [mine, theirs] = [["phone", "both"].includes(changed), ["computer", "both"].includes(changed)];
      const text = TEXT.replace(SECRET, "before");
      if (mine) {
        p.write("s-x.md", text.replace("seven", SECRET));
      }
      unlock(w.b);
      await w.b.write(".gitattributes", RULES);
      await w.b.write("s-x.md", theirs ? text.replace("site", `site ${SECRET}`) : text);
      w.b.git("add", "--renormalize", ".");
      send(w.b, "sealed from here on");
      const result = await p.sync();
      assert.deepEqual([result.conflicts, result.locked, result.damaged], [[], [], []], changed);
      await tight(w);
      const now = text.replace("seven", mine ? SECRET : "seven").replace("site", theirs ? `site ${SECRET}` : "site");
      assert.deepEqual([p.read("s-x.md"), await w.b.read("s-x.md")], [now, now], changed);
      assert.deepEqual([(await p.sync()).uploaded, (await localChanges(p.options())).changes], [[], []]);
    }
  });

  it("waits with a note that it has had since before it was encrypted, until it is given the key", async () => {
    for (const changed of ["neither", "phone", "computer", "both"]) {
      const text = TEXT.replace(SECRET, "before");
      const w = await world({ "a.md": "a\n", "s-x.md": text });
      const p = newPhone(w);
      const without = { sealKey: undefined };
      await p.sync(without);
      const [mine, theirs] = [["phone", "both"].includes(changed), ["computer", "both"].includes(changed)];
      if (mine) {
        p.write("s-x.md", text.replace("seven", SECRET));
      }
      p.write("s-new.md", `${SECRET} of the phone\n`);
      p.write("a.md", "a of the phone\n");
      unlock(w.b);
      await w.b.write(".gitattributes", RULES);
      await w.b.write("s-x.md", theirs ? text.replace("site", `site ${SECRET}`) : text);
      await w.b.write("b.md", "b\n");
      w.b.git("add", "--renormalize", ".");
      send(w.b, "sealed from here on");

      const held = p.read("s-x.md");
      for (let i = 0; i < 2; i++) {
        const { locked, conflicts, damaged, uploaded } = await p.sync(without);
        assert.deepEqual([locked.sort(), conflicts, damaged, uploaded], [["s-new.md", "s-x.md"], [], [], i === 0 ? ["a.md"] : []], changed);
        assert.deepEqual([p.read("s-x.md"), p.read("b.md")], [held, "b\n"], changed);
        await tight(w);
      }

      const then = await p.sync();
      assert.deepEqual([then.locked, then.conflicts, then.damaged], [[], [], []], changed);
      await tight(w);
      const now = text.replace("seven", mine ? SECRET : "seven").replace("site", theirs ? `site ${SECRET}` : "site");
      assert.deepEqual([p.read("s-x.md"), await w.b.read("s-x.md"), await w.b.read("s-new.md")], [now, now, `${SECRET} of the phone\n`], changed);
    }
  });

  it("does not send a note as it is after the rules were lost on the phone", async () => {
    const w = await sealedWorld();
    const p = newPhone(w);
    await p.sync();
    unlinkSync(path.join(p.dir, ".gitattributes"));
    await p.sync();
    p.write("s-x.md", `${TEXT}after that\n`);
    await p.sync();
    const all = execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], { cwd: path.join(server.root, `${w.name}.git`) });
    assert.equal(all.includes(SECRET), false);
  });

  it("stops encrypting a note once a computer does", async () => {
    const w = await sealedWorld();
    const p = newPhone(w);
    await p.sync();
    await w.b.write(".gitattributes", "");
    await w.b.write("s-x.md", "no secret any more\n");
    send(w.b);
    assert.deepEqual((await p.sync()).downloaded.sort(), [".gitattributes", "s-x.md"]);
    p.write("s-x.md", "of the phone\n");
    await p.sync();
    assert.equal(blobThere(w, "s-x.md").toString(), "of the phone\n");
  });

  it("does not put a damaged file into the vault, and goes on with the rest", async () => {
    const w = await sealedWorld();
    const p = newPhone(w);
    await p.sync();
    const whole = blobThere(w, "s-x.md");
    for (const bad of [whole.subarray(0, 0), whole.subarray(0, 9), whole.subarray(0, 15), whole.subarray(0, 40), Buffer.concat([whole.subarray(0, 40), Buffer.from("x"), whole.subarray(41)])]) {
      server.commit(w.name, { "s-x.md": bad, "a.md": `a ${bad.length} ${Math.random()}\n` }, "damaged");
      const result = await p.sync();
      assert.deepEqual([result.damaged.concat(result.locked), result.downloaded, p.read("s-x.md")], [["s-x.md"], ["a.md"], TEXT], `${bad.length} bytes`);
    }
    // The phone can put it right: with what it has, once a person says so
    server.commit(w.name, { "s-y.md": Buffer.from(await (await readKey(KEYS.key)).close(Buffer.from("fine\n"))) }, "another one");
    p.write("s-x.md", `${TEXT}right again\n`);
    assert.deepEqual((await p.sync()).conflicts, ["s-x.md"]);
    await assert.rejects(resolve(p.options(), new Map([["s-x.md", "theirs"]])), /cannot be decrypted/);
    assert.equal(p.read("s-x.md"), `${TEXT}right again\n`);
    await resolve(p.options(), new Map([["s-x.md", "mine"]]));
    await p.sync();
    await tight(w);
    assert.equal(await w.b.read("s-x.md"), `${TEXT}right again\n`);
  });

  it("does not encrypt with the old key once the repository has another one", async () => {
    const w = await sealedWorld();
    const p = newPhone(w);
    await p.sync();
    // Not changed a moment ago, so that its time tells that it is as it was
    p.write("s-x.md", TEXT);
    await p.sync();
    unlock(w.b, KEYS.other);
    await w.b.write("s-x.md", `${TEXT}with another key\n`);
    send(w.b);
    p.write("s-new.md", `${SECRET}\n`);
    const result = await p.sync();
    assert.deepEqual([result.uploaded, result.locked.sort(), p.read("s-x.md")], [[], ["s-new.md", "s-x.md"], TEXT]);
    const then = await p.sync({ sealKey: KEYS.other });
    assert.deepEqual([then.uploaded, then.downloaded, p.read("s-x.md")], [["s-new.md"], ["s-x.md"], `${TEXT}with another key\n`]);
    await tight(w);
  });

  it("leaves a large one out, and does not take it in pieces", async () => {
    const w = await sealedWorld();
    await w.b.write("s-big.md", `${SECRET}\n${"0123456789\n".repeat(3000)}`);
    send(w.b);
    const p = newPhone(w);
    const size = blobThere(w, "s-big.md").length;
    const oid = there(w, "rev-parse main:s-big.md");
    const result = await p.sync({ maxFileBytes: 10_000, batchBytes: 5_000, sizes: async () => new Map([[oid, size]]), largeBlob: () => Promise.reject(new Error("asked for in pieces")) });
    assert.deepEqual([result.tooLargeThere, p.read("s-big.md"), p.read("s-x.md")], [["s-big.md"], null, TEXT]);
  });

  it("knows which files are encrypted as git does", async () => {
    const w = await world({ "a.md": "a\n" });
    w.b.git("config", "core.ignorecase", "true");
    const patterns = ["s-*.md", "*.KEY", "/top.md", "deep/*.md", "deep/**", "**/x.md", "a?.md", "[a-c]*.txt", "x.md", "\\#h.md", '"a b.md"', "deep/er/", "*", "한글*"];
    const paths = ["s-1.md", "S-2.MD", "deep/s-3.md", "a.key", "top.md", "deep/top.md", "deep/er/x.md", "x.md", "ab.md", "b1.txt", "deep/d.txt", "#h.md", "a b.md", "한글 1.md"];
    let seed = 7;
    const random = (n: number): number => (seed = (seed * 16807) % 2147483647) % n;
    for (let round = 0; round < 60; round++) {
      const text = Array.from({ length: 1 + random(4) }, () => `${patterns[random(patterns.length)]} ${["filter=git-crypt", "-filter", "!filter", "filter=lfs", "text"][random(5)]}`).join("\n");
      await w.b.write(".gitattributes", text);
      const rule = filterRules(text);
      const said = execFileSync("git", ["check-attr", "-z", "filter", "--", ...paths], { cwd: w.b.dir, encoding: "utf8" }).split("\0");
      const git = paths.map((_, i) => said[i * 3 + 2]).map((filter) => (filter === "unset" || filter === "unspecified" ? null : filter));
      assert.deepEqual(paths.map((at) => rule(at) ?? null), git, text);
    }
  });
});

describe("the same on a computer, where git does the work", () => {
  it("syncs with the filter that git was given", async () => {
    const w = await sealedWorld();
    // A clone has them encrypted until it is unlocked
    unlock(w.a);
    pull(w.a);
    assert.equal(await w.a.read("s-x.md"), TEXT);
    await w.a.write("s-x.md", `${TEXT}from a\n`);
    assert.deepEqual((await w.sync()).uploaded, ["s-x.md"]);
    await tight(w);
    await w.b.write("s-x.md", `from b\n${TEXT}from a\n`);
    send(w.b);
    assert.deepEqual((await w.sync()).downloaded, ["s-x.md"]);
    assert.equal(await w.a.read("s-x.md"), `from b\n${TEXT}from a\n`);
  });

  for (const begins of [false, true]) {
    it(`takes a change back, and the version of the repository, with the filter that git was given${begins ? ", also where it begins to encrypt" : ""}`, async () => {
      const w = begins ? await world({ "a.md": "a\n", "s-x.md": TEXT }) : await sealedWorld();
      unlock(w.a);
      pull(w.a);
      const repository = await w.a.repository();
      await w.a.write("s-x.md", "of no use\n");
      const { changes } = await repository.localChanges();
      assert.deepEqual((await repository.revert(changes)).reverted, ["s-x.md"]);
      assert.deepEqual([await w.a.read("s-x.md"), w.a.git("status", "--porcelain")], [TEXT, ""]);

      unlock(w.b);
      await w.b.write(".gitattributes", RULES);
      await w.b.write("s-x.md", TEXT.replace("four", "theirs"));
      send(w.b, "theirs");
      await w.a.write("s-x.md", TEXT.replace("four", "mine"));
      assert.deepEqual((await w.sync()).conflicts, ["s-x.md"]);
      await repository.resolve(new Map([["s-x.md", "theirs"]]));
      assert.equal(await w.a.read("s-x.md"), TEXT.replace("four", "theirs"));
      assert.deepEqual((await w.sync()).conflicts, []);
      assert.deepEqual([await w.a.read("s-x.md"), w.a.git("status", "--porcelain")], [TEXT.replace("four", "theirs"), ""]);
      assert.equal(blobThere(w, "s-x.md").subarray(0, 10).toString("latin1"), "\0GITCRYPT\0");
    });
  }

  it("encrypts what the rules that come with a sync say, though git does not know of them yet", async () => {
    const w = await world({ "a.md": "a\n", ".gitattributes": "*.txt -diff\n" });
    pull(w.a);
    unlock(w.a);
    unlock(w.b);
    await w.b.write(".gitattributes", `*.txt -diff\n${RULES}`);
    send(w.b, "rules");
    const names = ["s-new.md", process.platform === "win32" ? "folder/s-[새] 'note'.md" : "folder/s-[새] 'n\"o*te\".md"];
    for (const name of [...names, "open.md"]) {
      await w.a.write(name, name === "open.md" ? "for everybody\n" : `${SECRET}\n`);
    }
    assert.deepEqual((await w.sync()).uploaded.sort(), [...names, "open.md"].sort());
    assert.equal(w.a.git("status", "--porcelain"), "");
    await tight(w, "s-new.md");
    assert.deepEqual(await Promise.all([...names, "open.md"].map((name) => w.b.read(name))), [`${SECRET}\n`, `${SECRET}\n`, "for everybody\n"]);
  });

  for (const [from, to] of [["s-x.md", "x.md"], ["x.md", "s-x.md"]]) {
    it(`does not put what was changed in ${from} under ${to}, the name that the other side gave it`, async () => {
      const w = await world({ "a.md": "a\n" });
      unlock(w.a);
      unlock(w.b);
      await w.b.write(".gitattributes", RULES);
      await w.b.write(from, TEXT);
      send(w.b, "start");
      pull(w.a);
      w.b.git("mv", from, to);
      w.b.git("add", "--renormalize", ".");
      send(w.b, "another name");
      await w.a.write(from, `${TEXT}from here\n`);
      assert.deepEqual((await w.sync()).conflicts, []);
      pull(w.b);
      // The change wins over the removal, and the new name is there too
      for (const computer of [w.a, w.b]) {
        assert.deepEqual([await computer.read(from), await computer.read(to), computer.git("status", "--porcelain")], [`${TEXT}from here\n`, TEXT, ""]);
      }
      const isEncrypted = (file: string): boolean => blobThere(w, file).subarray(0, 10).toString("latin1") === "\0GITCRYPT\0";
      assert.deepEqual([isEncrypted("s-x.md"), isEncrypted("x.md")], [true, false]);
    });
  }

  it("stops at a copy that would not be encrypted as its file is, as does a phone", async () => {
    const w = await world({ "a.md": "a\n" });
    unlock(w.a);
    unlock(w.b);
    const p = newPhone(w);
    await w.b.write(".gitattributes", "/secret/** filter=git-crypt -diff\n");
    await w.b.write("other.md", "o\n");
    send(w.b, "rules");
    pull(w.a);
    await p.sync();
    await w.b.write("secret/x.md", TEXT);
    send(w.b, "a folder");
    await w.a.write("secret", "a file\n");
    p.write("secret", "a file\n");
    await assert.rejects(w.sync(), /only one of secret\/x\.md and secret \(conflict [^)]*\)\/x\.md/);
    await assert.rejects(p.sync(), /only one of secret\/x\.md and secret \(conflict [^)]*\)\/x\.md/);
    unlinkSync(path.join(w.a.dir, "secret"));
    unlinkSync(path.join(p.dir, "secret"));
    await w.sync();
    await p.sync();
    assert.deepEqual([await w.a.read("secret/x.md"), p.read("secret/x.md")], [TEXT, TEXT]);
    await tight(w, "secret/x.md");
  });

  it("sends nothing as it is where git was not told how to encrypt", async () => {
    const w = await sealedWorld();
    pull(w.a);
    assert.match((await w.a.read("s-x.md"))!, /GITCRYPT/);
    await w.a.write("s-new.md", `${SECRET}\n`);
    await assert.rejects(w.sync(), /has no key for that.*s-new\.md/);
    await tight(w);
    unlinkSync(path.join(w.a.dir, "s-new.md"));
    await w.a.write("a.md", "a from here\n");
    assert.deepEqual((await w.sync()).uploaded, ["a.md"]);
  });

  it("opens again in a new clone, with nothing but the key", async () => {
    const w = await sealedWorld();
    const fresh = clone(w.name, `${w.name}-fresh`);
    unlock(fresh);
    unlinkSync(path.join(fresh.dir, "s-x.md"));
    fresh.git("checkout", "--", "s-x.md");
    assert.deepEqual([await fresh.read("s-x.md"), fresh.git("status", "--porcelain")], [TEXT, ""]);
  });
});
