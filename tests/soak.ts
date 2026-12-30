// Devices that change one repository at random, for as long as wanted, and nothing may get lost:
//   node tests/soak.ts [seconds] [seed] [sealed]     "sealed" needs git 2.41 or later
//
// Two computers whose vaults are git repositories, one whose vault is none, a phone, and a person
// who works with git alone. Links come and go, and what is outside of the vaults stays as it is.
// Syncs are killed at any moment, connections are cut, and git is used in a vault while
// it syncs. Every line that is written has a word of its own. In the end each of them is
// in the repository, unless somebody removed it: with its file, or by a choice between two versions.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, connect, type Socket } from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { filters, KEYS } from "./crypt.ts";
import { NO_SETTINGS, QUIET_GIT } from "./env.ts";
import { canLink, TestServer } from "./server.ts";

const seconds = Number(process.argv[2] ?? 60);
const seed = Number(process.argv[3] ?? Date.now() % 1_000_000);
/** With "sealed", the notes of one folder are encrypted in the repository. */
const isSealed = process.argv[4] === "sealed";
const HERE = path.dirname(fileURLToPath(import.meta.url));

let state = seed;
const random = (): number => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const below = (n: number): number => Math.floor(random() * n);
const pick = <T>(list: readonly T[]): T => list[below(list.length)];
const chance = (p: number): boolean => random() < p;
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const server = new TestServer();
await server.start();
const name = "soak";
const direct = server.createRepo(name);
/** What commits of the server changed. Encrypted files are shown as they are where `.gitattributes` says so, which git reads from a commit since 2.41. */
const history = (...which: string[]): string => server.git(`${name}.git`, ...(isSealed ? ["--attr-source=main"] : []), "log", "-p", ...which);

/** Between the devices and the server: cuts connections off now and then */
let cutting = 0;
let cuts = 0;
const proxy = createServer((socket: Socket) => {
  const there = connect(Number(new URL(direct).port), "127.0.0.1");
  const end = (): void => {
    socket.destroy();
    there.destroy();
  };
  socket.on("error", end);
  there.on("error", end);
  socket.on("close", end);
  there.on("close", end);
  if (random() < cutting) {
    cuts++;
    let left = below(4000);
    const count = (chunk: Buffer): void => {
      left -= chunk.length;
      if (left < 0) {
        end();
      }
    };
    socket.on("data", count);
    there.on("data", count);
  }
  socket.pipe(there);
  there.pipe(socket);
});
await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", () => done()));
const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}/${name}.git`;

const START = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${["", "일기/", "a/b/", "c d/"][i % 4]}note ${i}.md`, Array.from({ length: 30 }, (_, n) => `start ${i}.${n}\n`).join("")]));
server.commit(name, { ...START, ".gitignore": "*.tmp\n.piecemeal/\n.trash/\n", "pic.bin": Buffer.alloc(3000, 1), "always.txt": "word-always-0\n" }, "start");
if (isSealed) {
  // Not encrypted yet in the first commit. The first device that changes one of them encrypts it.
  server.commit(name, { ".gitattributes": "일기/*.md filter=git-crypt merge=git-crypt diff=git-crypt\n" }, "encrypted from here on");
  filters(KEYS.key).forEach((setting) => server.git(`${name}.git`, ...setting));
}
const sealedSince = server.git(`${name}.git`, "rev-parse", "main");

/** What some of the links lead to. Nobody but this computer is to have it. */
const OUT = path.join(server.root, "outside");
const SECRET = "not for anybody else\n";
mkdirSync(path.join(OUT, "b"), { recursive: true });
writeFileSync(path.join(OUT, "secret.md"), SECRET);
writeFileSync(path.join(OUT, "b/note 2.md"), SECRET);

/** Words of lines that somebody removed. They may be gone, and need not be. */
const released = new Set<string>();
const written = new Set<string>();
let words = 0;
const wordsOf = (text: string): string[] => text.match(/word-[a-z]+-\d+/g) ?? [];

class Device {
  readonly name: string;
  readonly dir: string;
  readonly way: "git" | "plugin" | "phone" | "person";
  constructor(name_: string, way: Device["way"]) {
    this.name = name_;
    this.way = way;
    this.dir = path.join(server.root, name_);
    if (way === "plugin" || way === "phone") {
      mkdirSync(this.dir);
    } else {
      server.cloneWithGit(name, name_);
      this.git("config", "user.name", name_);
      this.git("config", "user.email", `${name_}@example.com`);
      if (isSealed) {
        filters(KEYS.key).forEach((setting) => this.git(...setting));
        this.git("add", "--renormalize", ".");
      }
      if (way === "git") {
        this.git("remote", "set-url", "origin", url);
      }
    }
  }
  git(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: QUIET_GIT }).replace(/\n$/, "");
  }
  files(dir = ""): string[] {
    return readdirSync(path.join(this.dir, dir), { withFileTypes: true }).flatMap((entry) => {
      const at = dir === "" ? entry.name : `${dir}/${entry.name}`;
      return [".git", ".piecemeal", ".trash"].includes(entry.name) ? [] : entry.isDirectory() ? this.files(at) : [at];
    });
  }
  /** The notes. A link with such a name is none. */
  notes(): string[] {
    return this.files().filter((file) => file.endsWith(".md") && lstatSync(path.join(this.dir, file)).isFile());
  }
  /** False where a link or a file has the name of a folder of the path, or a link its own. */
  isFree(file: string): boolean {
    const names = file.split("/");
    return names.every((_, i) => {
      const stat = lstatSync(path.join(this.dir, ...names.slice(0, i + 1)), { throwIfNoEntry: false });
      return stat === undefined || (i < names.length - 1 ? stat.isDirectory() : stat.isFile());
    });
  }
  /** Makes a link, also in place of a note or of a folder, or takes one away. */
  link(): void {
    const at = pick(["link 1", "link 2", "a/link", "a", "a/b", "note 0.md", "일기/note 1.md"]);
    if (at.includes("/") && !this.isFree(`${path.dirname(at)}/x`)) {
      return;
    }
    rmSync(path.join(this.dir, at), { recursive: true, force: true });
    if (canLink && chance(0.7)) {
      mkdirSync(path.dirname(path.join(this.dir, at)), { recursive: true });
      symlinkSync(pick([OUT, path.join(OUT, "secret.md"), "nowhere", ".", "note 4.md"]), path.join(this.dir, at));
    }
  }
  read(file: string): string {
    return readFileSync(path.join(this.dir, file), "utf8");
  }
  write(file: string, data: string | Buffer): void {
    mkdirSync(path.dirname(path.join(this.dir, file)), { recursive: true });
    writeFileSync(path.join(this.dir, file), data);
  }
  word(): string {
    const word = `word-${this.name}-${words++}`;
    written.add(word);
    return word;
  }
  release(file: string): void {
    for (const word of wordsOf(this.read(file))) {
      released.add(word);
    }
  }
  /** Does something to a file, as a person would. */
  change(): void {
    const notes = this.notes();
    if (this.way !== "phone" && chance(0.08)) {
      this.link();
      return;
    }
    const what = random();
    if (what < 0.6 && notes.length > 0) {
      const file = pick(notes);
      const lines = this.read(file).split("\n");
      lines.splice(below(lines.length), 0, this.word());
      this.write(file, lines.join("\n"));
    } else if (what < 0.75) {
      const file = `${pick(["", "일기/", "a/b/", "새 폴더/", "c d/"])}${pick(["new", "한글 이름", "é", "x [1]", "same"])} ${below(40)}.md`;
      if (this.isFree(file)) {
        this.write(file, `${this.word()}\n${chance(0.3) ? "more\n" : ""}`);
      }
    } else if (what < 0.82 && notes.length > 4) {
      const file = pick(notes);
      this.release(file);
      rmSync(path.join(this.dir, file));
    } else if (what < 0.9 && notes.length > 0) {
      const file = pick(notes);
      const to = `${pick(["", "moved/", "a/"])}renamed ${below(40)}.md`;
      if (this.isFree(to) && !existsSync(path.join(this.dir, to))) {
        mkdirSync(path.dirname(path.join(this.dir, to)), { recursive: true });
        renameSync(path.join(this.dir, file), path.join(this.dir, to));
      }
    } else if (what < 0.95) {
      this.write("pic.bin", Buffer.alloc(2000 + below(200_000), below(250)));
    } else {
      this.write("scratch.tmp", String(random()));
    }
  }
  /** A file that is written anew may hold words of others: they are released, as the person wrote over them. */
  changeSafely(): void {
    const before = new Map(this.notes().map((file) => [file, this.read(file)]));
    this.change();
    const now = new Set(this.notes().flatMap((file) => wordsOf(this.read(file))));
    for (const word of [...before.values()].flatMap(wordsOf)) {
      if (!now.has(word)) {
        released.add(word);
      }
    }
  }
}

const devices = [new Device("alpha", "git"), new Device("beta", "git"), new Device("desk", "plugin"), new Device("phone", "phone"), new Device("person", "person")];
const [alpha, beta, desk, phoneDevice, person] = devices;
const counts: Record<string, number> = {};
const count = (what: string): void => void (counts[what] = (counts[what] ?? 0) + 1);

/** Syncs in a process of its own. `kill` is after how many milliseconds it is killed. */
async function sync(device: Device, { kill, meanwhile }: { kill?: number; meanwhile?: () => Promise<void> } = {}): Promise<{ ok: boolean; said: string }> {
  const settle = pick(["theirs", "mine"] as const);
  const mine = new Map(device.notes().map((file) => [file, device.read(file)]));
  const child = spawn(process.execPath, [path.join(HERE, "soak-sync.ts"), device.way, device.dir, url], { env: { ...NO_SETTINGS, SETTLE: settle, ...(isSealed ? { SEAL: KEYS.key } : {}) }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let said = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (said += chunk.toString()));
  const timer = kill === undefined ? undefined : setTimeout(() => child.kill("SIGKILL"), kill);
  const [code] = await Promise.all([new Promise<number | null>((done) => child.on("close", done)), meanwhile?.()]);
  clearTimeout(timer);
  const results = out.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { conflicts: string[] });
  // The version that did not get chosen is given up
  const settled = results.flatMap(({ conflicts }) => conflicts);
  if (settled.length > 0) {
    count(`settled: ${settle}`);
    if (settle === "theirs") {
      settled.forEach((file) => wordsOf(mine.get(file) ?? "").forEach((word) => released.add(word)));
    } else {
      // Which of them were in that file is not known here
      const now = new Set(device.notes().flatMap((file) => wordsOf(device.read(file))));
      // The version that gave way can have come while the sync ran
      const theirs = wordsOf(history("-m", "main", "--", ...settled.map((file) => `:(literal)${file}`)));
      theirs.filter((word) => !now.has(word)).forEach((word) => released.add(word));
    }
  }
  if (kill !== undefined && code === null) {
    count("killed");
    // What git was started for goes on to its end, as it does when an app is killed
    for (let i = 0; i < 100 && busy(device); i++) {
      await sleep(50);
    }
  } else if (code !== 0) {
    count(`failed: ${/(?:Error: )(.{0,90})/.exec(said.replaceAll(server.root, ""))?.[1] ?? said.slice(0, 90)}`);
  } else {
    count("synced");
  }
  return { ok: code === 0, said };
}

/** True while a git still runs in the vault. */
function busy(device: Device): boolean {
  try {
    return execFileSync("pgrep", ["-f", `git.*${path.basename(server.root)}/${device.name}`], { encoding: "utf8" }).trim() !== "";
  } catch {
    return false;
  }
}

/** What a person does with git at a terminal in a vault that syncs. */
async function atTheTerminal(device: Device): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await sleep(below(250));
    try {
      const what = below(7);
      if (what === 0) {
        device.git("add", "-A");
      } else if (what === 1) {
        device.git("commit", "-qam", "at the terminal");
      } else if (what === 2) {
        device.git("status");
      } else if (what === 3) {
        device.git("checkout", "-q", "-B", "side");
        await sleep(below(200));
        device.git("checkout", "-q", "main");
      } else if (what === 4) {
        device.git("commit", "-q", "--allow-empty", "-m", "nothing");
      } else if (what === 5) {
        // Not waited for in one go: the server that it asks is in this process
        await new Promise((done) => spawn("git", ["fetch", "-q"], { cwd: device.dir, env: QUIET_GIT, stdio: "ignore" }).on("close", done));
      } else {
        device.changeSafely();
      }
      count("git at the same time");
    } catch {
      count("git at the same time: refused");
    }
  }
  try {
    device.git("checkout", "-q", "main");
  } catch {
    // Said below, by the sync that finds another branch
  }
}

/** Sends what the person did, with git alone. */
function personSends(): void {
  person.git("add", "-A");
  try {
    person.git("commit", "-qm", "person");
  } catch {
    // Nothing to commit
  }
  for (let i = 0; i < 5; i++) {
    try {
      const mine = new Set(person.notes().flatMap((file) => wordsOf(person.read(file))));
      const their = new Set(wordsOf(person.git("fetch", "-q") + person.git("grep", "-hoE", "word-[a-z]+-[0-9]+", "origin/main", "--", ".")));
      person.git("pull", "-q", ...(chance(0.5) ? ["--rebase"] : ["--no-rebase", "--no-edit"]), "-X", "ours");
      // With -X one side wins where both changed the same lines
      const now = new Set(person.notes().flatMap((file) => wordsOf(person.read(file))));
      [...mine, ...their].filter((word) => !now.has(word)).forEach((word) => released.add(word));
      person.git("push", "-q");
      return;
    } catch (error) {
      for (const [args, folder] of [[["rebase", "--abort"], "rebase-merge"], [["merge", "--abort"], "MERGE_HEAD"]] as const) {
        if (existsSync(path.join(person.dir, ".git", folder))) {
          try {
            person.git(...args);
          } catch {
            // Git does not always find its way back where links are in play: what follows does
          }
          // A file against a folder, or a change against a removal: the person takes what is there
          const mine = person.notes().flatMap((file) => wordsOf(person.read(file)));
          person.git("reset", "-q", "--hard", "origin/main");
          const now = new Set(person.notes().flatMap((file) => wordsOf(person.read(file))));
          mine.filter((word) => !now.has(word)).forEach((word) => released.add(word));
          count("person gave up");
          return;
        }
      }
      if (i === 4) {
        throw error;
      }
    }
  }
}

/** Syncs a device until it has nothing left to say, and looks at what is there. */
async function quiet(device: Device): Promise<void> {
  cutting = 0;
  let last = "";
  for (let i = 0; i < 8; i++) {
    const { ok, said } = await sync(device);
    last = said;
    if (!ok) {
      continue;
    }
    if (device.way !== "git") {
      return;
    }
    if (device.git("status", "--porcelain") === "" && device.git("rev-parse", "HEAD") === server.git(`${name}.git`, "rev-parse", "main")) {
      return;
    }
  }
  throw new Error(`${device.name} does not come to rest (${device.way === "git" ? `${device.git("status", "--porcelain", "-b")} ${device.git("log", "--oneline", "-5", "--all")}` : ""}): ${last}`);
}

/** No commit since then holds a note of that folder as it is, unless it was so before. A link is no note: git encrypts none. */
function noneOpen(): void {
  const git = (...args: string[]): string[] => server.git(`${name}.git`, "-c", "core.quotepath=false", ...args).split("\n");
  const notes = (...from: string[]): string[] => git(...from).flatMap((line) => /^(?::\d+ 100\d+ \w+ )?(?:100\d+ blob )?([0-9a-f]{40})(?: \w)?\t일기\/[^/]*\.md$/.exec(line)?.[1] ?? []);
  const before = new Set(notes("ls-tree", "-r", sealedSince));
  const after = notes("log", "-m", "--raw", "--no-renames", "--no-abbrev", "--format=", "--diff-filter=AM", "--all", "--not", sealedSince);
  const open = [...new Set(after)].filter((oid) => !before.has(oid) && !server.git(`${name}.git`, "cat-file", "blob", oid).startsWith("\0GITCRYPT\0"));
  assert.deepEqual(open, [], "sent as they are");
  counts["encrypted versions"] = new Set(after).size;
}

/** Every device holds what a new clone holds, git finds nothing broken, and no word is gone that nobody removed. */
async function check(round: number): Promise<void> {
  personSends();
  // Twice around: what one sends the others take
  for (const device of [alpha, beta, desk, phoneDevice, alpha, beta, desk]) {
    await quiet(device);
  }
  person.git("pull", "-q", "--rebase");
  const fresh = path.join(server.root, "fresh");
  rmSync(fresh, { recursive: true, force: true });
  server.cloneWithGit(name, "fresh");
  if (isSealed) {
    filters(KEYS.key).forEach((setting) => server.git("fresh", ...setting));
    rmSync(path.join(fresh, "일기"), { recursive: true, force: true });
    server.git("fresh", "checkout", "-q", "--", ".");
    noneOpen();
  }
  const all = (dir: string): Map<string, string> => {
    const device = Object.assign(Object.create(Device.prototype) as Device, { dir });
    return new Map(device.files().filter((file) => !file.endsWith(".tmp")).map((file): [string, string] => {
      const at = path.join(dir, file);
      // A phone has a link as a file that holds where it points
      return [file.normalize("NFC"), lstatSync(at).isSymbolicLink() ? readlinkSync(at) : readFileSync(at).toString("latin1")];
    }).sort(([a], [b]) => (a < b ? -1 : 1)));
  };
  const want = all(fresh);
  // Where the repository has a link by the name of an encrypted note, a device without git leaves what it holds
  const left = isSealed ? [...want.keys()].filter((file) => /^일기\/[^/]*\.md$/.test(file) && lstatSync(path.join(fresh, file)).isSymbolicLink()) : [];
  const there = new Set([...want.values()].flatMap(wordsOf));
  for (const device of devices) {
    const holds = all(device.dir);
    const own = device.way === "plugin" || device.way === "phone";
    if (own) {
      for (const file of left) {
        wordsOf(holds.get(file) ?? "").forEach((word) => there.add(word));
        holds.delete(file);
        count("links left");
      }
    }
    assert.deepEqual(holds, new Map([...want].filter(([file]) => !own || !left.includes(file))), `${device.name} holds something else`);
    if (device.way === "git" || device.way === "person") {
      const said = device.git("fsck", "--no-dangling");
      assert.doesNotMatch(said, /error|missing|corrupt/);
      assert.equal(device.git("status", "--porcelain"), "");
    }
    if (device.way === "git") {
      assert.deepEqual(readdirSync(path.join(device.dir, ".git/piecemeal-git")).filter((entry) => !["index", "tree", "state.json"].includes(entry)), []);
      assert.equal(existsSync(path.join(device.dir, ".piecemeal")), false);
    }
  }
  assert.doesNotMatch(server.git(`${name}.git`, "fsck", "--no-dangling"), /error|missing|corrupt/);
  assert.deepEqual([readdirSync(OUT).sort(), readdirSync(path.join(OUT, "b"))], [["b", "secret.md"], ["note 2.md"]]);
  assert.deepEqual([readFileSync(path.join(OUT, "secret.md"), "utf8"), readFileSync(path.join(OUT, "b/note 2.md"), "utf8")], [SECRET, SECRET]);
  assert.doesNotMatch(server.git(`${name}.git`, "cat-file", "--batch-all-objects", "--batch"), /not for anybody else/);
  // The person at the terminal goes to another branch now and then. What is synced there is on that branch.
  wordsOf(history("--branches", "--not", "main")).forEach((word) => there.add(word));
  const lost = [...written].filter((word) => !there.has(word) && !released.has(word));
  assert.deepEqual(lost, [], `lost in round ${round}`);
  count("checked");
}

const started = Date.now();
let round = 0;
let failed: unknown = null;
try {
  while (Date.now() - started < seconds * 1000) {
    round++;
    for (const device of devices) {
      for (let i = below(4); i > 0; i--) {
        device.changeSafely();
      }
    }
    if (chance(0.5)) {
      personSends();
    }
    cutting = chance(0.3) ? 0.3 : 0;
    const what = random();
    if (what < 0.3) {
      // Several at the same time
      await Promise.all([sync(alpha), sync(beta), sync(desk), sync(phoneDevice)]);
    } else if (what < 0.6) {
      await sync(pick([alpha, beta]), { kill: 150 + below(1800) });
    } else if (what < 0.85) {
      const device = pick([alpha, beta]);
      await sync(device, { meanwhile: () => atTheTerminal(device) });
    } else {
      await sync(pick([alpha, beta, desk, phoneDevice]), chance(0.3) ? { kill: 150 + below(1500) } : {});
    }
    await check(round);
  }
} catch (error) {
  failed = error;
}
console.log(`${failed === null ? "ok" : "FAILED"} seed ${seed}: ${round} rounds, ${written.size} words (${released.size} removed), ${cuts} connections cut, ${JSON.stringify(counts)}`);
proxy.close();
if (failed !== null) {
  console.log(failed);
  console.log(`kept for a look: ${server.root}`);
  process.exit(1);
}
await server.stop();
process.exit(0);
