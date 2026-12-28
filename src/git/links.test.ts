import assert from "node:assert/strict";
import * as fsp from "node:fs/promises";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { NodeAdapter } from "../../tests/adapter.ts";
import { Computer } from "../../tests/computer.ts";
import { clone, isBlind, phone, send, server } from "../../tests/world.ts";
import { ObsidianFs } from "../platform/files.ts";
import { LinkSafeFs } from "../platform/links.ts";
import { type Choice, type Conflict, conflictsOf, type LocalChange, type LocalChanges, localChanges, type Plan, resolve, revert, sync, type SyncOptions, type SyncResult } from "./sync.ts";

/** What can be told to either way to sync */
type Asked = Partial<Pick<SyncOptions, "confirm" | "dropLocal" | "exclude">>;

interface Vault {
  /** The vault that is synced */
  a: Computer;
  /** Somebody else, who works with git */
  b: Computer;
  url: string;
  /** A folder outside of the vault */
  out: string;
  sync(asked?: Asked): Promise<SyncResult>;
  changes(): Promise<LocalChanges>;
  conflicts(): Promise<Conflict[]>;
  resolve(choices: Map<string, Choice>): Promise<void>;
  revert(changes: LocalChange[]): Promise<unknown>;
  /** Makes a link in the vault */
  link(target: string, at: string): void;
  /** What the repository has: a link as "→ target", and a file as what it holds */
  there(): Record<string, string>;
  here(): Promise<Record<string, string>>;
}

let count = 0;
/** Windows lets most people make no links, but junctions. A link there is spelled with its own separator. */
const canLink = await (async () => {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), "piecemeal-link-"));
  try {
    symlinkSync("a", path.join(dir, "b"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true });
  }
})();
const spelled = (target: string): string => target.replaceAll("\\", "/");
const readLink = (at: string): string => spelled(readlinkSync(at));
const SECRET = "not for anybody else\n";

/** Everything in a folder, links as links */
function all(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found[`${entry.name}/`] = "";
      for (const [name, held] of Object.entries(all(at))) {
        found[`${entry.name}/${name}`] = held;
      }
    } else {
      found[entry.name] = entry.isSymbolicLink() ? `→ ${readLink(at)}` : readFileSync(at, "utf8");
    }
  }
  return found;
}

for (const way of ["git", "plugin"] as const) {
  describe(`links, synced by ${way === "git" ? "git" : "the plugin itself"}`, { skip: !canLink }, () => {
    /** Whatever a test did: what is outside of the vault is as it was, and nobody else has it. */
    async function vault(files: Record<string, string>, work: (v: Vault) => Promise<void>): Promise<void> {
      const name = `l${++count}`;
      const url = server.createRepo(name);
      server.commit(name, files, "start");
      const b = clone(name, `${name}-b`);
      // Git for Windows makes files of links unless it is told otherwise
      b.git("config", "core.symlinks", "true");
      const out = spelled(path.join(server.root, `${name}-out`));
      mkdirSync(path.join(out, "deep"), { recursive: true });
      writeFileSync(path.join(out, "secret.md"), SECRET);
      writeFileSync(path.join(out, "deep/inner.md"), SECRET);
      const before = all(out);
      let a: Computer;
      if (way === "git") {
        a = clone(name, `${name}-a`);
        a.git("config", "core.symlinks", "true");
      } else {
        mkdirSync(path.join(server.root, `${name}-a`));
        a = new Computer(path.join(server.root, `${name}-a`));
      }
      const options = (asked: Asked = {}): SyncOptions => phone(a.dir, url, { fs: a.fs, leaveLarge: true, message: () => "Sync from a computer", exclude: (at) => at === ".trash" || at.startsWith(".trash/"), ...asked });
      const v: Vault = {
        a,
        b,
        url,
        out,
        sync: async (asked) => (way === "git" ? (await a.repository(asked)).sync() : sync(options(asked))),
        changes: async () => (way === "git" ? (await a.repository()).localChanges() : localChanges(options())),
        conflicts: async () => (way === "git" ? (await a.repository()).conflicts() : conflictsOf(options())),
        resolve: async (choices) => (way === "git" ? (await a.repository()).resolve(choices) : resolve(options(), choices)),
        revert: async (changes) => (way === "git" ? (await a.repository()).revert(changes) : revert(options(), changes)),
        link: (target, at) => {
          mkdirSync(path.dirname(path.join(a.dir, at)), { recursive: true });
          symlinkSync(target, path.join(a.dir, at));
        },
        there: () =>
          Object.fromEntries(
            server
              .git(`${name}.git`, "ls-tree", "-r", "-z", "main")
              .split("\0")
              .filter((line) => line !== "")
              .map((line) => {
                const [, mode, oid, at] = /^(\d+) \w+ (\w+)\t(.*)$/s.exec(line)!;
                const held = server.git(`${name}.git`, "cat-file", "blob", oid);
                return [at, mode === "120000" ? `→ ${held}` : held];
              }),
          ),
        here: async () => Object.fromEntries([...(await a.files())].filter(([at]) => !/^\.(piecemeal|trash)\//.test(at)).map(([at, held]) => [at, held.replace(/^link:/, "→ ").replace(/\n$/, "")])),
      };
      await v.sync();
      await work(v);
      assert.deepEqual(all(out), before, "what is outside of the vault was changed");
      assert.doesNotMatch(server.git(`${name}.git`, "cat-file", "--batch-all-objects", "--batch"), /not for anybody else/, "what is outside of the vault was sent");
      assert.equal(server.git(`${name}.git`, "fsck", "--strict"), "");
      if (way === "git") {
        assert.doesNotMatch(a.git("fsck", "--no-dangling"), /error|missing/);
      }
    }
    /** Another sync finds nothing to do, and both sides hold the same. */
    async function settled(v: Vault): Promise<void> {
      const again = await v.sync();
      assert.deepEqual([again.downloaded, again.uploaded, again.deletedHere, again.deletedThere, again.busy, again.conflicts], [[], [], [], [], [], []]);
      assert.deepEqual(await v.here(), v.there());
      assert.deepEqual((await v.changes()).changes, []);
    }

    it("sends every kind of link as a link, and follows none", async () => {
      await vault({ "a.md": "a\n", "dir/b.md": "b\n" }, async (v) => {
        const links: Record<string, string> = {
          file: `${v.out}/secret.md`,
          "note.md": `${v.out}/secret.md`,
          folder: v.out,
          "dir/out": spelled(path.relative(path.join(v.a.dir, "dir"), v.out)),
          broken: "nothing/there",
          itself: "itself",
          around: ".",
          "dir/up": "..",
          inside: "dir",
          "한글 링크.md": "a.md",
        };
        for (const [at, target] of Object.entries(links)) {
          v.link(target, at);
        }
        assert.deepEqual((await v.changes()).changes.map(({ path, kind }) => `${kind} ${path}`).sort(), Object.keys(links).map((at) => `new ${at}`).sort());
        const result = await v.sync();
        assert.deepEqual(result.uploaded.sort(), Object.keys(links).sort());
        for (const [at, target] of Object.entries(links)) {
          assert.equal((await v.here())[at], `→ ${target}`);
        }
        await settled(v);
        v.b.git("pull", "-q");
        assert.equal(readLink(path.join(v.b.dir, "folder")), v.out);
      });
    });

    it("sends a link that points elsewhere, has another name, or went", async () => {
      await vault({ "a.md": "a\n" }, async (v) => {
        v.link(v.out, "one");
        v.link(`${v.out}/secret.md`, "two.md");
        v.link("a.md", "three");
        await v.sync();
        renameSync(path.join(v.a.dir, "one"), path.join(v.a.dir, "other"));
        unlinkSync(path.join(v.a.dir, "two.md"));
        v.link(`${v.out}/deep/inner.md`, "two.md");
        unlinkSync(path.join(v.a.dir, "three"));
        const result = await v.sync();
        assert.deepEqual([result.uploaded.sort(), result.deletedThere.sort()], [["other", "two.md"], ["one", "three"]]);
        assert.deepEqual(v.there(), { "a.md": "a", other: `→ ${v.out}`, "two.md": `→ ${v.out}/deep/inner.md` });
        await settled(v);
      });
    });

    it("sends a link in place of a file or a folder, and the other way round", async () => {
      await vault({ "a.md": "a\n", "dir/b.md": "b\n", "dir/c.md": "c\n" }, async (v) => {
        rmSync(path.join(v.a.dir, "a.md"));
        rmSync(path.join(v.a.dir, "dir"), { recursive: true });
        v.link(`${v.out}/secret.md`, "a.md");
        v.link(v.out, "dir");
        assert.deepEqual((await v.changes()).changes.map(({ path, kind }) => `${kind} ${path}`), ["changed a.md", "new dir", "removed dir/b.md", "removed dir/c.md"]);
        const plans: Plan[] = [];
        await v.sync({ confirm: async (plan) => plans.push(plan) > 0 });
        assert.deepEqual(plans[0].links.sort(), ["a.md", "dir"]);
        assert.deepEqual(v.there(), { "a.md": `→ ${v.out}/secret.md`, dir: `→ ${v.out}` });
        await settled(v);

        unlinkSync(path.join(v.a.dir, "a.md"));
        unlinkSync(path.join(v.a.dir, "dir"));
        await v.a.write("a.md", "a again\n");
        await v.a.write("dir/b.md", "b again\n");
        await v.sync();
        assert.deepEqual(v.there(), { "a.md": "a again", "dir/b.md": "b again" });
        await settled(v);
      });
    });

    it("takes links, and what comes in the place of one, without a step through it", async () => {
      await vault({ "a.md": "a\n", "dir/b.md": "b\n", "keep.md": "k\n" }, async (v) => {
        const { b } = v;
        // A file and a folder become links there
        rmSync(path.join(b.dir, "a.md"));
        rmSync(path.join(b.dir, "dir"), { recursive: true });
        symlinkSync(`${v.out}/secret.md`, path.join(b.dir, "a.md"));
        symlinkSync(v.out, path.join(b.dir, "dir"));
        symlinkSync("nowhere", path.join(b.dir, "broken"));
        send(b);
        await v.sync();
        assert.deepEqual(await v.here(), v.there());
        assert.equal(readLink(path.join(v.a.dir, "dir")), v.out);
        await settled(v);

        // And point elsewhere, are written over, become a folder, and go
        unlinkSync(path.join(b.dir, "a.md"));
        unlinkSync(path.join(b.dir, "dir"));
        unlinkSync(path.join(b.dir, "broken"));
        await b.write("a.md", "a file again\n");
        await b.write("dir/secret.md", "of the repository\n");
        await b.write("dir/deep/inner.md", "of the repository\n");
        symlinkSync("elsewhere", path.join(b.dir, "broken"));
        send(b);
        await v.sync();
        assert.deepEqual(await v.here(), v.there());
        assert.equal(lstatSync(path.join(v.a.dir, "dir")).isDirectory(), true);
        await settled(v);

        rmSync(path.join(b.dir, "dir"), { recursive: true });
        symlinkSync(v.out, path.join(b.dir, "dir"));
        send(b);
        await v.sync();
        unlinkSync(path.join(b.dir, "dir"));
        unlinkSync(path.join(b.dir, "broken"));
        send(b);
        const last = await v.sync();
        assert.deepEqual(last.deletedHere.sort(), ["broken", "dir"]);
        await settled(v);
      });
    });

    it("removes files beside a link to nowhere, and the folder once it is empty", async () => {
      await vault({ "a.md": "a\n", "dir/b.md": "b\n", "dir/c.md": "c\n" }, async (v) => {
        v.link("nowhere", "dir/broken");
        await v.sync();
        v.b.git("pull", "-q");
        rmSync(path.join(v.b.dir, "dir/b.md"));
        rmSync(path.join(v.b.dir, "dir/c.md"));
        send(v.b);
        assert.deepEqual((await v.sync()).deletedHere.sort(), ["dir/b.md", "dir/c.md"]);
        assert.deepEqual(await v.here(), { "a.md": "a", "dir/broken": "→ nowhere" });
        await settled(v);
        rmSync(path.join(v.b.dir, "dir"), { recursive: true });
        send(v.b);
        await v.sync();
        assert.equal(existsSync(path.join(v.a.dir, "dir")), false);
        await settled(v);
      });
    });

    it("keeps a link here where the other side has a folder of the name, and writes nothing through it", async () => {
      await vault({ "a.md": "a\n" }, async (v) => {
        v.link(v.out, "dir");
        await v.b.write("dir/secret.md", "theirs\n");
        await v.b.write("dir/new/deep.md", "theirs\n");
        send(v.b);
        const result = await v.sync();
        assert.equal(readLink(path.join(v.a.dir, "dir")), v.out);
        assert.deepEqual(result.conflicts, []);
        // What the other side has is here all the same, under another name
        const held = Object.values(await v.here());
        assert.equal(held.filter((text) => text === "theirs").length, 2);
        await settled(v);
      });
    });

    it("leaves what is behind a link that is not synced, whatever the other side has of the name", async () => {
      await vault({ "a.md": "a\n", ".gitignore": "/dir\n" }, async (v) => {
        v.link(v.out, "dir");
        assert.deepEqual((await v.sync()).uploaded, []);
        await v.b.write("dir/secret.md", "theirs\n");
        v.b.git("add", "-f", "dir/secret.md");
        send(v.b);
        for (let i = 0; i < 2; i++) {
          const result = await v.sync();
          assert.deepEqual([result.downloaded, result.uploaded, result.deletedThere], [[], [], []]);
          assert.equal(v.there()["dir/secret.md"], "theirs");
        }
        // Once the link is out of the way, it comes
        unlinkSync(path.join(v.a.dir, "dir"));
        await v.sync();
        assert.equal(await v.a.read("dir/secret.md"), "theirs\n");
      });
    });

    it("stops where both sides changed a link, or one made a link of what the other changed", async () => {
      await vault({ "a.md": "1\n2\n3\n", "b.md": "b\n", "c.md": "c\n" }, async (v) => {
        const { a, b } = v;
        v.link("a.md", "l");
        await v.sync();
        b.git("pull", "-q");
        const relink = (who: Computer, target: string, at: string): void => {
          unlinkSync(path.join(who.dir, at));
          symlinkSync(target, path.join(who.dir, at));
        };
        relink(b, "b.md", "l");
        await b.write("a.md", "1\n2\n3 there\n");
        relink(b, "nowhere", "b.md");
        await b.write("c.md", "c there\n");
        send(b);
        relink(a, v.out, "l");
        relink(a, `${v.out}/secret.md`, "a.md");
        await a.write("b.md", "b here\n");
        relink(a, `${v.out}/deep/inner.md`, "c.md");
        const here = await v.here();
        const stopped = await v.sync();
        assert.deepEqual(stopped.conflicts, ["a.md", "b.md", "c.md", "l"]);
        assert.deepEqual(await v.here(), here);
        assert.deepEqual((await v.conflicts()).map(({ path, theirs }) => `${theirs.mode} ${path}`), ["100644 a.md", "120000 b.md", "100644 c.md", "120000 l"]);
        await v.resolve(new Map<string, Choice>([["a.md", "theirs"], ["b.md", "theirs"], ["l", "mine"], ["c.md", new TextEncoder().encode("chosen\n")]]));
        assert.deepEqual(await v.here(), { "a.md": "1\n2\n3 there", "b.md": "→ nowhere", "c.md": "chosen", l: `→ ${v.out}` });
        await v.sync();
        assert.deepEqual(v.there(), await v.here());
        await settled(v);
      });
    });

    it("takes the same link that both sides made as settled", async () => {
      await vault({ "a.md": "a\n", "dir/x.md": "x\n" }, async (v) => {
        for (const who of [v.a, v.b]) {
          rmSync(path.join(who.dir, "dir"), { recursive: true });
          symlinkSync(v.out, path.join(who.dir, "dir"));
        }
        send(v.b);
        const result = await v.sync();
        assert.deepEqual([result.conflicts, result.uploaded, result.downloaded], [[], [], []]);
        await settled(v);
      });
    });

    it("takes changes of links back", async () => {
      await vault({ "a.md": "a\n", "dir/b.md": "b\n" }, async (v) => {
        v.link(`${v.out}/secret.md`, "l");
        v.link(v.out, "f");
        await v.sync();
        const before = await v.here();
        unlinkSync(path.join(v.a.dir, "l"));
        await v.a.write("l", "a file\n");
        unlinkSync(path.join(v.a.dir, "f"));
        await v.a.write("f/secret.md", "mine\n");
        rmSync(path.join(v.a.dir, "a.md"));
        v.link(`${v.out}/secret.md`, "a.md");
        rmSync(path.join(v.a.dir, "dir"), { recursive: true });
        v.link(v.out, "dir");
        v.link(v.out, "new");
        const { changes } = await v.changes();
        await v.revert(changes);
        assert.deepEqual(await v.here(), before);
        assert.equal(lstatSync(path.join(v.a.dir, "dir")).isDirectory(), true);
        await settled(v);
      });
    });

    it("drops links of this device where it is to drop its changes", async () => {
      await vault({ "a.md": "a\n", "dir/b.md": "b\n" }, async (v) => {
        const before = await v.here();
        rmSync(path.join(v.a.dir, "a.md"));
        v.link(`${v.out}/secret.md`, "a.md");
        rmSync(path.join(v.a.dir, "dir"), { recursive: true });
        v.link(v.out, "dir");
        v.link(v.out, "new");
        await v.sync({ dropLocal: () => true });
        await v.sync({ dropLocal: () => true });
        assert.deepEqual(await v.here(), before);
        // Where they pointed can be had back
        assert.deepEqual(all(path.join(v.a.dir, ".trash")), { "a.md": `→ ${v.out}/secret.md`, dir: `→ ${v.out}`, new: `→ ${v.out}` });
      });
    });

    it("asks before links take the place of what an earlier version sent of what they lead to", async () => {
      await vault({ "a.md": "a\n", "l.md": "copy\n", "f/secret.md": "copy\n", "f/deep/inner.md": "copy\n" }, async (v) => {
        // As version 0.12.1 left it: the repository holds copies, and the vault has links
        rmSync(path.join(v.a.dir, "l.md"));
        rmSync(path.join(v.a.dir, "f"), { recursive: true });
        v.link(`${v.out}/secret.md`, "l.md");
        v.link(v.out, "f");
        const before = v.there();
        const plans: Plan[] = [];
        await assert.rejects(v.sync({ confirm: async (plan) => plans.push(plan) < 0 }), /stopped/);
        assert.deepEqual(plans[0].links.sort(), ["f", "l.md"]);
        assert.deepEqual(v.there(), before);

        // Another device changed one of the copies in the meantime: that is not lost
        await v.b.write("f/secret.md", "changed there\n");
        send(v.b);
        await v.sync();
        assert.equal(readLink(path.join(v.a.dir, "f")), v.out);
        assert.equal(v.there()["l.md"], `→ ${v.out}/secret.md`);
        assert.ok(Object.values(v.there()).includes("changed there"));
        assert.ok(Object.values(await v.here()).includes("changed there"));
        await settled(v);
      });
    });

    it("writes into nothing that a repository means it to: a link, and files behind one of its name", async () => {
      await vault({ "a.md": "a\n" }, async (v) => {
        // For a disk that takes the two for one, and for one that does not
        const name = path.basename(v.b.dir).slice(0, -2);
        server.commit(name, { Dir: { link: v.out }, "dir/secret.md": "theirs\n", "dir/deep/more.md": "theirs\n", dotgit: { link: ".git" }, config: { link: ".obsidian" } }, "trap");
        await v.sync().catch(() => undefined);
        await v.sync().catch(() => undefined);
        assert.equal(existsSync(path.join(v.out, "deep/more.md")), false);
        if (!isBlind) {
          assert.deepEqual(await v.here(), v.there());
        }
      });
    });

    it("follows no junction", { skip: process.platform !== "win32" }, async () => {
      await vault({ "a.md": "a\n", "dir/b.md": "b\n", "dir/secret.md": "theirs\n" }, async (v) => {
        rmSync(path.join(v.a.dir, "dir"), { recursive: true });
        symlinkSync(v.out, path.join(v.a.dir, "dir"), "junction");
        symlinkSync(v.out, path.join(v.a.dir, "new"), "junction");
        await v.a.write("a.md", "a here\n");
        const { changes } = await v.changes();
        const result = await v.sync();
        if (way === "git") {
          // Git has no word for one: what it stands for stays as it is there
          assert.deepEqual(changes.map(({ path }) => path), ["a.md"]);
          assert.deepEqual([result.junctions, result.uploaded, result.deletedThere], [["dir", "new"], ["a.md"], []]);
          assert.deepEqual(v.there(), { "a.md": "a here", "dir/b.md": "b", "dir/secret.md": "theirs" });
          await v.b.write("dir/secret.md", "theirs again\n");
          v.b.git("pull", "-q", "--rebase", "--autostash");
          send(v.b);
          assert.deepEqual((await v.sync()).downloaded, []);
        } else {
          assert.deepEqual(v.there(), { "a.md": "a here", dir: `→ ${v.out}`, new: `→ ${v.out}` });
          await settled(v);
        }
        const { changes: rest } = await v.changes();
        assert.deepEqual(rest.map(({ path }) => path), []);
      });
    });

    it("goes by a vault that a link leads to", async () => {
      await vault({ "a.md": "a\n" }, async (v) => {
        const by = `${v.a.dir}-by`;
        symlinkSync(v.a.dir, by);
        const vaultBy = new Computer(by);
        await vaultBy.write("b.md", "b\n");
        assert.equal(await vaultBy.read("a.md"), "a\n");
        if (way === "git") {
          await (await vaultBy.repository()).sync();
        } else {
          await sync(phone(by, v.url, { fs: vaultBy.fs }));
        }
        assert.equal(v.there()["b.md"], "b");
      });
    });

    it("has a link as a file that holds where it points, where links cannot be made", async () => {
      await vault({ "a.md": "a\n" }, async (v) => {
        symlinkSync("a.md", path.join(v.b.dir, "l"));
        symlinkSync(v.out, path.join(v.b.dir, "f"));
        send(v.b);
        const { dir } = v.a;
        const noLinks = { ...fsp, symlink: () => Promise.reject(Object.assign(new Error("not permitted"), { code: "EPERM" })) };
        const fs = new LinkSafeFs(new ObsidianFs(new NodeAdapter(dir)), noLinks, dir, false);
        if (way === "git") {
          v.a.git("config", "core.symlinks", "false");
        }
        const run = async (): Promise<SyncResult> => (way === "git" ? (await v.a.repository({ fs })).sync() : sync(phone(dir, v.url, { fs })));
        await run();
        assert.equal(lstatSync(path.join(dir, "l")).isFile(), true);
        assert.equal(await v.a.read("f"), v.out);
        await v.a.write("l", "b.md");
        await v.a.write("plain.md", "plain\n");
        await run();
        assert.deepEqual(v.there(), { "a.md": "a", f: `→ ${v.out}`, l: "→ b.md", "plain.md": "plain" });
        const again = await run();
        assert.deepEqual([again.downloaded, again.uploaded], [[], []]);
        assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith(".link")), []);
        // Who writes a note into such a file means a note, and no computer could make a link of it
        const note = "A long line of a note.".repeat(80);
        await v.a.write("l", note);
        await v.a.write("f", `${v.out}\nand a line\n`);
        await run();
        assert.deepEqual(v.there(), { "a.md": "a", f: `${v.out}\nand a line`, l: note, "plain.md": "plain" });
        const last = await run();
        assert.deepEqual([last.downloaded, last.uploaded], [[], []]);
        v.b.git("pull", "-q", "origin", "main");
        assert.equal(await v.b.read("l"), note);
      });
    });

    it("takes a link that no computer can make as a file", { skip: way === "git" }, async () => {
      await vault({ "a.md": "a\n" }, async (v) => {
        const long = "x".repeat(5000);
        await v.b.write("long", long);
        const oid = v.b.git("hash-object", "-w", "long");
        v.b.git("update-index", "--add", "--cacheinfo", `120000,${oid},l`);
        v.b.git("commit", "-qm", "a link that is none");
        v.b.git("push", "-q", "origin", "HEAD:main");
        await v.sync();
        assert.equal(await v.a.read("l"), long);
        await v.sync();
        assert.deepEqual((await v.sync()).uploaded, []);
      });
    });
  });
}

describe("a file that others look at while it is written", () => {
  /** Writes over a file, and says whether it was empty on the way */
  async function wasEmpty(isWatched: boolean, node: Partial<typeof fsp> = {}): Promise<boolean> {
    const dir = await fsp.mkdtemp(path.join(tmpdir(), "piecemeal-watched-"));
    const at = path.join(dir, "a.sh");
    writeFileSync(at, "old", { mode: 0o755 });
    let empty = false;
    // The app empties a file before it writes into it
    const inner = new ObsidianFs(new NodeAdapter(dir));
    const write = inner.write.bind(inner);
    inner.write = async (name, data) => {
      empty ||= name === "a.sh";
      await write(name, data);
    };
    const fs = new LinkSafeFs(inner, { ...fsp, ...node }, dir, false, () => Promise.resolve(isWatched));
    await fs.write("a.sh", Buffer.from("newer"));
    await fs.write("b.md", Buffer.from("made"));
    assert.equal(readFileSync(at, "utf8"), "newer");
    assert.equal(readFileSync(path.join(dir, "b.md"), "utf8"), "made");
    assert.deepEqual(readdirSync(dir).sort(), ["a.sh", "b.md"]);
    if (process.platform !== "win32") {
      assert.equal(lstatSync(at).mode & 0o777, 0o755);
    }
    rmSync(dir, { recursive: true });
    return empty;
  }

  it("is written in one step", async () => {
    assert.equal(await wasEmpty(true), false);
  });

  it("is written as ever if that cannot be done, or nobody looks", async () => {
    const held = { rename: () => Promise.reject(Object.assign(new Error("held"), { code: "EPERM" })) };
    assert.equal(await wasEmpty(true, held), true);
    assert.equal(await wasEmpty(false), true);
  });
});

describe("what a repository must not hold", () => {
  const tree = (name: string, mode: string, oid: string): Buffer => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, "hex")]);

  for (const bad of ["..", ".", ".git", ".GIT", ".git ", "git~1", ".g\u200cit", "a/b"]) {
    it(`takes nothing from one with the name ${JSON.stringify(bad)}`, async () => {
      const name = `n${++count}`;
      const url = server.createRepo(name);
      server.commit(name, { "a.md": "a\n" }, "start");
      const at = path.join(server.root, `${name}-a`);
      mkdirSync(at);
      const put = (type: string, data: Buffer): string => {
        const file = path.join(server.root, `${name}-object`);
        writeFileSync(file, data);
        return server.git(`${name}.git`, "hash-object", "-w", "--literally", "-t", type, file);
      };
      const inner = put("tree", tree("evil.md", "100644", put("blob", Buffer.from("evil\n"))));
      const top = put("tree", tree(bad, "40000", inner));
      server.git(`${name}.git`, "update-ref", "refs/heads/main", server.git(`${name}.git`, "commit-tree", "-m", "trap", top));
      await assert.rejects(sync(phone(at, url)), /which git does not allow/);
      assert.equal(existsSync(path.join(server.root, "evil.md")), false);
      assert.deepEqual(readdirSync(at).filter((one) => one !== ".piecemeal"), []);
    });
  }
});
