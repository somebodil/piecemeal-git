import { spawn } from "node:child_process";
import { cpSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { type Disk } from "../src/git/disk.ts";
import { Git, gitVersion } from "../src/git/git.ts";
import { type RepositoryOptions } from "../src/git/repository.ts";
import { diskOf } from "../src/platform/disk.ts";
import { runner } from "../src/platform/run.ts";
import { Computer } from "./computer.ts";
import { NO_SETTINGS } from "./env.ts";
import { server, type World } from "./world.ts";

/**
 * Counts all that a sync does with git and with the disk, and stops it at one
 * of these steps: "killed" is an app that ends there, so that nothing after
 * it is done, and "failed" a step that cannot be done, as with a full disk.
 */
export class Steps {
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

export async function syncStopped(who: Computer, steps: Steps, more: Partial<RepositoryOptions> = {}): Promise<void> {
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
export function copy(w: World, tag: string): World {
  const name = `${w.name}${tag}`;
  cpSync(path.join(server.root, `${w.name}.git`), path.join(server.root, `${name}.git`), { recursive: true });
  cpSync(w.a.dir, path.join(server.root, `${name}-a`), { recursive: true, preserveTimestamps: true });
  const a = new Computer(path.join(server.root, `${name}-a`));
  a.git("remote", "set-url", "origin", path.join(server.root, `${name}.git`));
  return { ...w, name, a, sync: async (more) => (await a.repository(more)).sync() };
}

/** A try at each step of a sync takes minutes, most of them spent waiting for git. So the tests of it run a few at a time, and the long ones in parts: each part tries every so-manieth step. */
export const AT_ONCE = { concurrency: 4 };
