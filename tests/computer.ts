import { execFileSync, spawn } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Git, gitVersion } from "../src/git/git.ts";
import { Repository, type RepositoryOptions } from "../src/git/repository.ts";
import { diskOf } from "../src/platform/disk.ts";
import { runner } from "../src/platform/run.ts";
import { NO_SETTINGS, QUIET_GIT } from "./env.ts";
import { NodeFs } from "./node.ts";

/** The files of a vault, and beside it a folder that stands for the trash of Obsidian */
export class TrashFs extends NodeFs {
  readonly trash: string;

  constructor(root: string) {
    const trash = `${root}.trash`;
    let count = 0;
    super(root, async (p) => {
      await fsp.mkdir(trash, { recursive: true });
      await fsp.rename(path.join(root, p), path.join(trash, `${Date.now()}-${count++}-${p.replaceAll("/", "_")}`));
    });
    this.trash = trash;
  }
}

/** A vault on this computer that is a git repository, as the plugin and as a person at a terminal see it. */
export class Computer {
  readonly dir: string;
  readonly fs: TrashFs;
  readonly said: string[] = [];

  constructor(dir: string) {
    this.dir = dir;
    this.fs = new TrashFs(dir);
  }

  git(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: QUIET_GIT }).replace(/\n$/, "");
  }

  async repository(more: Partial<RepositoryOptions> = {}, env: Record<string, string> = {}): Promise<Repository> {
    const run = runner(spawn, this.dir, { ...NO_SETTINGS, ...env }, process.platform);
    const composeNames = process.platform === "darwin";
    return new Repository({
      git: new Git(run, { composeNames, windows: process.platform === "win32" }),
      version: (await gitVersion(run))!,
      disk: diskOf(fsp),
      dir: this.dir.replaceAll(path.sep, "/"),
      fs: this.fs,
      author: { name: "", email: "" },
      message: () => "Sync from a computer",
      exclude: (p) => p === ".obsidian/workspace.json" || p === ".trash" || p.startsWith(".trash/") || p === ".piecemeal" || p.startsWith(".piecemeal/"),
      composeNames,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 50))),
      log: (message) => this.said.push(message),
      ...more,
    });
  }

  async write(p: string, text: string | Buffer): Promise<void> {
    await fsp.mkdir(path.dirname(path.join(this.dir, p)), { recursive: true });
    await fsp.writeFile(path.join(this.dir, p), text);
  }

  async read(p: string): Promise<string | null> {
    const data = await this.fs.read(p);
    return data === null ? null : new TextDecoder().decode(data);
  }

  /** Every file of the vault but what git and the plugin keep, with what it holds */
  async files(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const walk = async (dir: string): Promise<void> => {
      const listed = await this.fs.list(dir);
      for (const name of listed.files) {
        const p = dir === "" ? name : `${dir}/${name}`;
        const link = await this.fs.links.read(p);
        out.set(p.normalize("NFC"), link !== null ? `link:${link}` : Buffer.from((await this.fs.read(p))!).toString("latin1"));
      }
      for (const name of listed.dirs) {
        if (name !== ".git") {
          await walk(dir === "" ? name : `${dir}/${name}`);
        }
      }
    };
    await walk("");
    return new Map([...out].sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  async trashed(): Promise<string[]> {
    try {
      return await Promise.all((await fsp.readdir(this.fs.trash)).map((name) => fsp.readFile(path.join(this.fs.trash, name), "utf8")));
    } catch {
      return [];
    }
  }
}
