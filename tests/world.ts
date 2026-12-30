import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { after, before } from "node:test";
import { remoteOf } from "../src/git/protocol.ts";
import { type RepositoryOptions } from "../src/git/repository.ts";
import { type SyncOptions, type SyncResult } from "../src/git/sync.ts";
import { Computer } from "./computer.ts";
import { NodeFs, nodeHttp } from "./node.ts";
import { TestServer } from "./server.ts";

export const server = new TestServer();
before(() => server.start());
after(() => server.stop());

export const isBlind = process.platform === "darwin" || process.platform === "win32";
export const MB = 1024 * 1024;
export const LINES = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n";

let count = 0;
export interface World {
  name: string;
  url: string;
  a: Computer;
  b: Computer;
  sync: (more?: Partial<RepositoryOptions>, env?: Record<string, string>) => Promise<SyncResult>;
}

export function clone(name: string, into: string): Computer {
  server.cloneWithGit(name, into);
  const computer = new Computer(path.join(server.root, into));
  computer.git("config", "user.name", into);
  computer.git("config", "user.email", `${into}@example.com`);
  if (process.platform === "win32") {
    computer.git("config", "core.autocrlf", "false");
  }
  return computer;
}

/** A repository with a few files, and two clones of it: `a` is synced by the plugin, `b` by a person with git. */
export async function world(files: Record<string, string | Buffer> = { "a.md": LINES, "d/b.md": "b\n", ".obsidian/app.json": "{}" }): Promise<World> {
  const name = `r${++count}`;
  const url = server.createRepo(name);
  server.commit(name, files, "start");
  const a = clone(name, `${name}-a`);
  const b = clone(name, `${name}-b`);
  return { name, url, a, b, sync: async (more, env) => (await a.repository(more, env)).sync() };
}

/** A vault whose repository holds no commit yet, and has one of the server for its remote */
export function unborn(name: string, into: string): Computer {
  const computer = new Computer(path.join(server.root, into));
  mkdirSync(computer.dir);
  computer.git("init", "-q");
  computer.git("symbolic-ref", "HEAD", "refs/heads/main");
  computer.git("remote", "add", "origin", path.join(server.root, `${name}.git`));
  return computer;
}

/** The files of a vault, with another way to put one into the trash */
export function discarding({ fs }: Computer, discard: (path: string) => Promise<void>): RepositoryOptions["fs"] {
  return {
    links: fs.links,
    read: (p) => fs.read(p),
    write: (p, data) => fs.write(p, data),
    remove: (p) => fs.remove(p),
    removeDir: (p) => fs.removeDir(p),
    discard,
  };
}

/** The same as `world`, but `a` is a vault with a repository of its own that holds no commit yet. */
export async function started(files: Record<string, string>): Promise<World> {
  const w = await world(files);
  const a = unborn(w.name, `${w.name}-new`);
  return { ...w, a, sync: async (more, env) => (await a.repository(more, env)).sync() };
}

export function commit(who: Computer, message = "by hand"): void {
  who.git("add", "-A");
  who.git("commit", "-qm", message);
}

export function send(who: Computer, message = "by hand"): void {
  commit(who, message);
  who.git("push", "-q", "origin", "HEAD:main");
}

/** Git has nothing to say of the vault, nothing waits, and a new clone holds the same files. */
export async function agree(w: World, { dirty = "" }: { dirty?: string } = {}): Promise<void> {
  assert.equal(w.a.git("status", "--porcelain"), dirty);
  assert.equal(w.a.git("rev-parse", "HEAD"), w.a.git("ls-remote", "origin", "refs/heads/main").split("\t")[0]);
  assert.equal(w.a.git("rev-parse", "origin/main"), w.a.git("rev-parse", "HEAD"));
  assert.doesNotMatch(w.a.git("fsck", "--no-dangling"), /error|missing/);
  assert.equal(existsSync(path.join(w.a.dir, ".git/piecemeal-git/stage")), false);
  const state = path.join(w.a.dir, ".git/piecemeal-git/state.json");
  // What the server does not take is kept on purpose
  assert.deepEqual({ ...(existsSync(state) ? (JSON.parse(readFileSync(state, "utf8")) as object) : { version: 1 }), refused: undefined }, { version: 1, refused: undefined });
  if (dirty === "") {
    const c = clone(w.name, `${w.name}-c${++count}`);
    assert.deepEqual(await w.a.files(), await c.files());
  }
}

/** The plugin without git, as it is on a phone, in any folder */
export function phone(dir: string, url: string, more: Partial<SyncOptions> = {}): SyncOptions {
  return {
    fs: new NodeFs(dir),
    http: nodeHttp,
    remote: remoteOf(url),
    storeDir: ".piecemeal",
    author: { name: "Phone", email: "phone@example.com" },
    message: () => "Sync from a phone",
    composeNames: process.platform === "darwin",
    trimNotes: true,
    maxFileBytes: 1024 * 1024,
    batchBytes: 1024 * 1024,
    ...more,
  };
}

/** Asks the repository of the server. The words of `spec` have a blank between them. */
export const there = (w: World, spec: string): string => server.git(`${w.name}.git`, "-c", "core.quotepath=false", ...spec.split(" "));
