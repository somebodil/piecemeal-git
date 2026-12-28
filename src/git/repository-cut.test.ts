import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, readdirSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { Computer } from "../../tests/computer.ts";
import { NO_SETTINGS } from "../../tests/env.ts";
import { agree, commit, isBlind, LINES, send, server, started, world, type World } from "../../tests/world.ts";
import { diskOf } from "../platform/disk.ts";
import { runner } from "../platform/run.ts";
import { type Disk } from "./disk.ts";
import { Git, gitVersion } from "./git.ts";
import { type RepositoryOptions } from "./repository.ts";

/**
 * Counts all that a sync does with git and with the disk, and stops it at one
 * of these steps: "killed" is an app that ends there, so that nothing after
 * it is done, and "failed" a step that cannot be done, as with a full disk.
 */
class Steps {
  count = 0;
  private readonly at: number;
  private readonly how: "killed" | "failed";
  /** What was done last, for the message of a test that fails */
  last = "";

  constructor(at: number, how: "killed" | "failed") {
    this.at = at;
    this.how = how;
  }

  async do<T>(what: string, job: () => Promise<T>): Promise<T> {
    this.count++;
    if (this.count === this.at || (this.count > this.at && this.how === "killed")) {
      if (this.count === this.at) {
        this.last = what;
      }
      throw Object.assign(new Error(`stopped at ${what}`), { code: "ENOSPC" });
    }
    return job();
  }
}

async function syncStopped(who: Computer, steps: Steps, more: Partial<RepositoryOptions> = {}): Promise<void> {
  const run = runner(spawn, who.dir, NO_SETTINGS, process.platform);
  const version = (await gitVersion(run))!;
  const git = new Git((program) => steps.do(`git ${program.args.filter((arg, i, all) => arg !== "-c" && all[i - 1] !== "-c").slice(0, 3).join(" ")}`, () => run(program)), {
    composeNames: process.platform === "darwin",
    windows: process.platform === "win32",
  });
  const real = diskOf(fsp);
  const writes = new Set<keyof Disk>(["write", "move", "moveNew", "copy", "makeFolder", "removeFolder", "remove"]);
  const disk = Object.fromEntries(
    (Object.keys(real) as (keyof Disk)[]).map((name) => {
      const job = (...args: unknown[]): Promise<unknown> => (real[name] as (...args: unknown[]) => Promise<unknown>)(...args);
      return [name, writes.has(name) ? (...args: unknown[]) => steps.do(`${name} ${args.map((arg) => (typeof arg === "string" ? path.relative(who.dir, arg) : "…")).join(" ")}`, () => job(...args)) : job];
    }),
  ) as unknown as Disk;
  const { fs } = who;
  const repository = await who.repository({
    ...more,
    git,
    version,
    disk,
    fs: {
      links: fs.links,
      read: (p) => fs.read(p),
      write: (p, data) => steps.do(`write ${p}`, () => fs.write(p, data)),
      discard: (p) => steps.do(`discard ${p}`, () => fs.discard!(p)),
      remove: (p) => steps.do(`remove ${p}`, () => fs.remove(p)),
      removeDir: (p) => steps.do(`removeDir ${p}`, () => fs.removeDir(p)),
    },
  });
  await repository.sync().catch(() => undefined);
}

/** Copies a world as it is, for one try. */
function copy(w: World, tag: string): World {
  const name = `${w.name}${tag}`;
  cpSync(path.join(server.root, `${w.name}.git`), path.join(server.root, `${name}.git`), { recursive: true });
  cpSync(w.a.dir, path.join(server.root, `${name}-a`), { recursive: true, preserveTimestamps: true });
  const a = new Computer(path.join(server.root, `${name}-a`));
  a.git("remote", "set-url", "origin", path.join(server.root, `${name}.git`));
  return { ...w, name, a, sync: async (more) => (await a.repository(more)).sync() };
}

async function changedOnBothSides(kind: "uncommitted" | "with commits"): Promise<World> {
  const w = await world({ "a.md": LINES, "b.md": LINES, "gone/here.md": "1\n", "gone/there.md": "2\n", "name.md": LINES, "deep/x/y.md": "y\n" });
  await w.b.write("a.md", LINES.replace("nine", "NINE"));
  await w.b.write("b.md", LINES.replace("two", "TWO"));
  await w.b.write("new/deep/there.md", "there\n");
  await w.b.fs.remove("gone/there.md");
  await w.b.fs.rename("name.md", "other name.md");
  send(w.b);
  await w.a.write("a.md", LINES.replace("one", "ONE"));
  if (kind === "with commits") {
    commit(w.a);
  }
  await w.a.write("한글.md", "mine\n");
  await w.a.fs.remove("gone/here.md");
  return w;
}

for (const kind of ["uncommitted", "with commits"] as const) {
  for (const how of ["killed", "failed"] as const) {
    for (const part of [0, 1]) {
      test(`a sync that is ${how} at any step is gone on with, and nothing is lost: ${kind}, part ${part + 1}`, async () => {
        const start = await changedOnBothSides(kind);
        const whole = new Steps(Infinity, how);
        const plain = copy(start, "-plain");
        await syncStopped(plain.a, whole);
        const want = await plain.a.files();
        assert.equal(want.get("a.md"), LINES.replace("one", "ONE").replace("nine", "NINE"));
        assert.ok(whole.count > 30, `only ${whole.count} steps`);
        for (let at = 1 + part; at <= whole.count; at += 2) {
          const w = copy(start, `-${at}`);
          const steps = new Steps(at, how);
          await syncStopped(w.a, steps);
          try {
            // The person goes on in a file that the sync took and in one that it did not
            const text = await w.a.read("b.md");
            await w.a.write("b.md", text!.replace("eight", "EIGHT"));
            await w.a.write("later.md", "later\n");
            assert.equal(existsSync(path.join(w.a.dir, ".git/index.lock")), false);
            const result = await w.sync();
            assert.deepEqual([result.conflicts, result.busy], [[], []]);
            const now = await w.a.files();
            const wanted = new Map(want).set("b.md", LINES.replace("two", "TWO").replace("eight", "EIGHT")).set("later.md", "later\n");
            assert.deepEqual(now, new Map([...wanted].sort(([a], [b]) => (a < b ? -1 : 1))));
            await agree(w);
            assert.deepEqual(readdirSync(path.join(w.a.dir, ".git/piecemeal-git")).filter((name) => !["index", "tree", "state.json"].includes(name)), []);
          } catch (error) {
            throw new Error(`stopped at step ${at}, ${steps.last}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
          }
        }
      });
    }
  }
}

interface Kind {
  name: string;
  /** Makes the vault that is synced, and tells what the person wrote that is in no commit: it is to be found again, wherever */
  make: () => Promise<{ w: World; own: string[] }>;
  /** Of the sync that is stopped, and of the one after it */
  options?: [stopped: Partial<RepositoryOptions>, next: Partial<RepositoryOptions>];
  /** Whether the next sync may ask about a file */
  asks?: true;
  /** Whether all of it is to be in the vault then, and not only in the trash or in the history */
  stays?: true;
  skip?: boolean;
}

const drop: Partial<RepositoryOptions> = { dropLocal: () => true };

async function changedInAllWays(): Promise<{ w: World; own: string[] }> {
  const w = await world({ "a.md": LINES, "b.md": LINES, "gone.md": "gone\n", "d/x.md": "x\n" });
  await w.b.write("a.md", LINES.replace("nine", "NINE"));
  await w.b.fs.remove("gone.md");
  await w.b.write("came.md", "came\n");
  send(w.b);
  await w.a.write("a.md", "my a\n");
  await w.a.write("b.md", "my b\n");
  await w.a.write("new.md", "my new\n");
  await w.a.write("gone.md", "my gone\n");
  await w.a.fs.remove("d/x.md");
  return { w, own: ["my a\n", "my b\n", "my new\n", "my gone\n"] };
}

const kinds: Kind[] = [
  {
    name: "the first sync of a vault without a commit",
    make: async () => {
      const w = await started({ "a.md": LINES, "b.md": LINES, "c.md": "c\n" });
      await w.a.write("a.md", "my a\n");
      await w.a.write("b.md", "my b\n");
      await w.a.write("new.md", "my new\n");
      return { w, own: ["my a\n", "my b\n", "my new\n"] };
    },
  },
  { name: "a device that only reads", make: changedInAllWays, options: [drop, drop] },
  { name: "a device that only read, and sends from then on", make: changedInAllWays, options: [drop, {}], asks: true },
  {
    name: "a name that changes its capital letters",
    stays: true,
    skip: !isBlind,
    make: async () => {
      const w = await world({ "a.md": LINES, "b.md": LINES, "Case.md": LINES });
      server.commit(w.name, { "a.md": LINES.replace("nine", "NINE"), "Case.md": null, "case.md": LINES.replace("nine", "case") }, "another name");
      await w.a.write("a.md", LINES.replace("one", "ONE"));
      await w.a.write("b.md", "my b\n");
      return { w, own: ["my b\n", LINES.replace("one", "ONE").replace("nine", "NINE")] };
    },
  },
  {
    name: "what goes in parts",
    stays: true,
    make: async () => {
      const w = await world({ "a.md": LINES });
      server.git(`${w.name}.git`, "config", "receive.maxInputSize", "50000");
      const own = [0, 1, 2, 3].map(() => `${randomBytes(15_000).toString("hex")}\n`);
      for (const [i, text] of own.entries()) {
        await w.a.write(`${i}.md`, text);
        if (i < 2) {
          commit(w.a, `own ${i}`);
        }
      }
      await w.b.write("a.md", LINES.replace("nine", "NINE"));
      send(w.b);
      await w.a.write("a.md", LINES.replace("one", "ONE"));
      return { w, own: [...own, LINES.replace("one", "ONE").replace("nine", "NINE")] };
    },
  },
];

/** What every file held at any time that the history knows of */
function inHistory(who: Computer): string[] {
  const oids = who.git("rev-list", "--objects", "HEAD").split("\n").map((line) => line.split(" ")[0]);
  return oids.filter((oid) => who.git("cat-file", "-t", oid) === "blob").map((oid) => `${who.git("cat-file", "blob", oid)}\n`);
}

for (const { name, make, options: [stopped, next] = [{}, {}], asks = false, stays = false, skip = false } of kinds) {
  test(`a sync that ends at any step loses nothing: ${name}`, { skip }, async () => {
    const { w: start, own } = await make();
    const whole = new Steps(Infinity, "killed");
    await syncStopped(copy(start, "-plain").a, whole, stopped);
    assert.ok(whole.count > 30, `only ${whole.count} steps`);
    for (let at = 1; at <= whole.count; at++) {
      const w = copy(start, `-${at}`);
      const steps = new Steps(at, "killed");
      await syncStopped(w.a, steps, stopped);
      try {
        const result = await w.sync(next);
        assert.deepEqual(result.busy, []);
        const have = new Set([...(await w.a.files()).values(), ...(stays ? [] : [...(await w.a.trashed()), ...inHistory(w.a)])]);
        assert.deepEqual(own.filter((text) => !have.has(text)), []);
        if (!asks || result.conflicts.length === 0) {
          assert.deepEqual(result.conflicts, []);
          await agree(w);
        }
      } catch (error) {
        throw new Error(`stopped at step ${at}, ${steps.last}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
  });
}
