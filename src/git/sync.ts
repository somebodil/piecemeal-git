import { decode, encode } from "./bytes.ts";
import { type FileStat, folderOf, foldersOf, type Fs, join } from "./fs.ts";
import { type Http } from "./http.ts";
import { addToBlock, mergeIgnore, takeOver, type Verdict, verdict } from "./ignore.ts";
import { isText, merge3 } from "./merge.ts";
import {
  canBeTarget,
  type GitObject,
  MODE_EXECUTABLE,
  MODE_FILE,
  MODE_LINK,
  MODE_TREE,
  modeOfLinkFile,
  objectId,
  parseCommit,
  parseTree,
  serializeCommit,
  serializeTree,
  signature,
  type TreeEntry,
} from "./objects.ts";
import { parsePack, writePack } from "./pack.ts";
import { capabilities, fetchPack, lsRefs, objectSizes, push, RejectedError, type Remote, RemoteError, ZERO_OID } from "./protocol.ts";
import { type Refused, type Sent, stillRefused, TooLargeError, turnedAway } from "./refused.ts";
import { ATTRIBUTES, attributesOf, isSealed, readKey, SealError, Seals, strayCopy } from "./seal.ts";
import { ObjectStore } from "./store.ts";
import { isNote, trimNote } from "./trim.ts";
import { type Apart } from "./zlib.ts";

/** A file of the remote that is too large to come in one response. */
export interface LargeFile {
  oid: string;
  size: number;
  /** A commit that holds the file, and the path of the file there */
  commit: string;
  path: string;
}

/** A file of a commit: what it holds, and what kind of thing it is. */
export interface Entry {
  oid: string;
  mode: string;
}

export interface SyncOptions {
  fs: Fs;
  http: Http;
  remote: Remote;
  /** The branch to sync with. Without it: the branch of the last sync, or the one the remote opens with. */
  branch?: string;
  /** The folder in the vault where the plugin keeps what it knows */
  storeDir: string;
  /** Paths that are never synced, whatever `.gitignore` says. A folder is asked about with `isDir`. */
  exclude?: (path: string, isDir: boolean) => boolean;
  author: { name: string; email: string };
  /** The message of a commit that this device makes */
  message: (when: Date) => string;
  /**
   * True on a device that keeps a name like "é.md" or "한글.md" with each
   * letter taken apart into its parts, whatever the name was written as, and
   * finds it under either form: an iPhone, an iPad, a Mac. The names of the
   * vault are then read as the repository spells them, and a new name is sent
   * with its letters in one piece, as git does on a Mac.
   */
  composeNames?: boolean;
  /**
   * False to never put together what both sides made of a text. Every file
   * that both sides changed is then a conflict, as one that is not a text is.
   */
  mergeText?: boolean;
  /** Puts together what both sides made of a text, in place of `merge3`: a computer has it done apart from the app, for a text of any length. */
  merge?: (base: Uint8Array, ours: Uint8Array, theirs: Uint8Array) => Promise<Uint8Array | null>;
  /** Compresses large contents apart from the app, and takes them out again. Without it the app does it, and does nothing else meanwhile. */
  apart?: Apart;
  /**
   * True to send a note (a file that ends in `.md`) that this device changed
   * without the white space at the ends of its lines, as `trimNote` makes it.
   * The file in the vault stays as it is. A note that holds, to the byte, a
   * version that is known of it (the one that was agreed on, the one of the
   * remote) is not this device's change and is taken as it is. So a note
   * that differs from the version that was agreed on only by such white
   * space, where that version has none, is no change of this device.
   */
  trimNotes?: boolean;
  /**
   * True for a file in which the changes of this device are dropped: what it
   * changed, made or removed there is not sent. A file that it changed or
   * removed holds the version of the remote again, a file that the remote
   * does not have goes, and a file that both sides changed is the remote's,
   * without a stop. What gives way goes where a person can get it back,
   * where there is such a place.
   */
  dropLocal?: (path: string) => boolean;
  /**
   * True for a file that is not removed by `dropLocal` where the remote has
   * none of that name. It stays in the vault, and is not sent. For what this
   * device needs to go on syncing.
   */
  keepHere?: (path: string) => boolean;
  /**
   * The key for the files that the repository holds encrypted, as
   * `git-crypt export-key` writes it, in base64. Without it those files are
   * left as they are on both sides.
   */
  sealKey?: string;
  /** A file larger than this is neither sent nor asked for in one piece */
  maxFileBytes: number;
  /**
   * True where that is as much as the app can hold, and no choice of a
   * person: on a computer. A new file above it is told, and not written into
   * `.gitignore`. What another device wrote there as too large for it goes
   * from here, and what the remote turns away for its size stays here.
   */
  leaveLarge?: boolean;
  /** A file larger than this is asked for by `largeBlob`, where there is one, and in one piece only if that fails. Without it, `maxFileBytes`. */
  wholeBytes?: number;
  /** Contents of files are asked for, and sent, in batches of about this size */
  batchBytes: number;
  /**
   * The sizes of the files under a tree, by their ids, if the host has a way
   * of its own to tell. Without it the server is asked as git would ask, which
   * works where the server offers it.
   */
  sizes?: (treeOid: string) => Promise<Map<string, number>>;
  /** Gets a file that is too large for one response and writes it to `path` in the vault. False if it cannot. */
  largeBlob?: (file: LargeFile, path: string) => Promise<boolean>;
  /** Told how far the sync is, for a person who waits */
  onProgress?: (progress: Progress) => void;
  /**
   * Asked before anything is changed on either side, with what the sync is
   * about to do. False stops the sync there, with a `CancelledError`.
   */
  confirm?: (plan: Plan) => Promise<boolean>;
  /**
   * Told, once and before any of them is touched, the paths of the files of
   * the vault that the sync may write anew or remove: what comes from the
   * remote, what goes, and what both sides changed. That is after `confirm`,
   * and before anything is sent. A program that holds what one of these
   * files says in mind can let go of it here, and read it again when the
   * sync is done: what it wrote from mind in between would undo what came.
   * Not told where there are none. A sync that starts over, because another
   * device sent something, tells it again. `revert` tells it too, of the
   * files that it puts back.
   */
  beforeWrite?: (paths: string[]) => Promise<void>;
  /**
   * Told right before a file of the vault is looked at for the last time, and
   * without a path before all of them are: a program that has unsaved changes
   * of it writes them now, for them to be seen.
   */
  flush?: (path?: string) => Promise<void>;
  now?: () => Date;
  log?: (message: string) => void;
  /**
   * Waits so many milliseconds. Called before the sync starts over after the
   * remote turned away what it sent. Without it the sync starts over at once.
   */
  wait?: (ms: number) => Promise<void>;
}

/** How far a sync is: what it is at, and how many files of how many are done with. While it is "getting", percents. */
export interface Progress {
  step: "looking" | "getting" | "sending" | "taking";
  done: number;
  total: number;
}

/** What a sync is about to do. */
export interface Plan {
  /** True if this vault and this remote have not been synced before */
  first: boolean;
  /** How many files had been agreed on */
  tracked: number;
  /** How many files come from the remote, and how many go there */
  take: number;
  send: number;
  /** Files that the sync removes from the vault, and from the remote */
  removeHere: string[];
  removeThere: string[];
  /** Files that differ on the two sides at a first sync. The version of the remote takes their place. */
  replace: string[];
  /** Files whose changes on this device are dropped (`dropLocal`). They are in none of the other lists. */
  drop: string[];
  /**
   * Texts that both sides changed in different places, and that are put
   * together. A file that both changed and that cannot be put together stops
   * the sync before it asks (`conflicts`).
   */
  bothChanged: string[];
  /**
   * Only where git does the work: files that a person has staged while other
   * changes are not. What is staged becomes a commit of its own.
   */
  staged?: string[];
  /**
   * Links of this vault that take the place of files of the repository: what
   * they lead to had been sent as if it were in the vault, as this plugin did
   * up to 0.12.1, or a person has put them there.
   */
  links: string[];
}

/** Thrown when the sync was stopped by what `confirm` said. Nothing was changed. */
export class CancelledError extends Error {
  constructor() {
    super("The sync was stopped before it changed anything.");
  }
}

export interface SyncResult {
  /** The commit that the remote and this device now agree on, if there is one */
  commit: string | null;
  downloaded: string[];
  uploaded: string[];
  deletedHere: string[];
  deletedThere: string[];
  /** Texts that both sides changed in different places. The vault and the remote now hold both changes. */
  merged: string[];
  /**
   * Files that both sides changed and that could not be put together, in the
   * order of the letters. Where there is one, the sync stopped: it took
   * nothing, sent nothing, and does so until a person said what each of them
   * is to hold (`resolve`).
   */
  conflicts: string[];
  /** Files that differed at the first sync with the remote. The version of the remote took their place. */
  replaced: string[];
  /**
   * Names that are a file on one side and a folder on the other. What the
   * vault holds keeps the name, and what the remote has is at `copy`.
   */
  clashes: { path: string; copy: string }[];
  /** New files that were too large to send. They were written into `.gitignore`. */
  tooLargeIgnored: string[];
  /** Files of the remote that were changed here and are now too large to send. The remote keeps its version. */
  tooLargeChanged: string[];
  /** Files of the remote that are too large to get on this device. They are left out of the vault. */
  tooLargeThere: string[];
  /**
   * Files that the remote turned away for their size. They stay as they are
   * on both sides, and hold up nothing else.
   */
  refused: string[];
  /** What the remote said as it did */
  refusedWhy?: string;
  /**
   * Files of the remote that the vault already holds under a name that differs
   * in capital letters only. This device cannot hold both. They are left out of the vault.
   */
  sameName: string[];
  /**
   * Junctions of a disk of Windows, where git does the work. Git takes one
   * for a folder, so it cannot be sent as a link, and what it leads to is not sent.
   */
  junctions: string[];
  /**
   * Files that are encrypted in the repository, or are to be, and that this
   * device has no key for that opens them. They stay as they are on both sides.
   */
  locked: string[];
  /** Files of the remote that cannot be decrypted with the key that opens the others. They stay as they are on both sides. */
  damaged: string[];
  /** Files that changed while the sync ran. The next sync takes care of them. */
  busy: string[];
  /**
   * Files whose changes on this device were dropped (`dropLocal`): they hold
   * the version of the remote again, or went where the remote has none.
   */
  dropped: string[];
  /**
   * What the sync changed in each file that it took, sent, put together or
   * removed, by its path: what the two sides had agreed on for it before the
   * sync, and what they agree on after it. Both are in the repository, so the
   * two can be had from there and compared, as `git diff` compares two commits.
   */
  versions: Map<string, Version>;
}

/** A file as the two sides had agreed on it before a sync, and as they agree on it after it. Null where there was no such file. */
export interface Version {
  before: Entry | null;
  /** How large the file was before the sync, where that was noted */
  beforeSize: number | null;
  after: Entry | null;
  /** How large the file is after the sync, where that is known */
  afterSize: number | null;
}

interface State {
  version: 1;
  url: string;
  branch: string;
  /** The commit of the remote that was seen last */
  commit: string | null;
  /** What this device and the remote last agreed on, path by path */
  tree: Record<string, Entry>;
  /** Size and time of each file when it was last known to be as `tree` says */
  stat: Record<string, FileStat>;
  /** Paths of `tree` that are not in the vault: too large, named like another file, or not a file */
  absent: Record<string, true>;
  /** The sizes of the files of `absent` that are not in the vault because they are too large */
  large?: Record<string, number>;
  /**
   * Files that were changed so shortly before `stat` was noted that another
   * change could leave their size and time as they are. They are read again.
   */
  racy?: Record<string, true>;
  /**
   * True while the first sync with the remote has not come to its end. One
   * that was cut off goes on as a first sync, and not as one after it.
   */
  joining?: true;
  /**
   * What a sync was about to write into the vault, noted before the first
   * of it was written, and there only while that sync has not come to its
   * end. A sync that is cut off leaves files with a new time that this
   * device never changed. The next sync knows them by this: a file that
   * holds what is noted here is as the remote had it, and no change of
   * this device.
   */
  taking?: Record<string, Entry>;
  /**
   * The texts that a sync was about to write put together, noted before the
   * first of them was written: the id of what the file held, and of what was
   * to come. One that holds neither may have been cut off as it was written.
   */
  merging?: Record<string, string[]>;
  /**
   * Files that both sides changed and that could not be put together, by
   * their path: the version of the remote that the one of the vault stands
   * against. While there is one, a sync takes nothing and sends nothing.
   */
  conflicts?: Record<string, Waiting>;
  /**
   * True where what was agreed on was lost, and the sync that was to join
   * the remote anew stopped at a conflict. The next one goes on joining it.
   */
  rejoin?: true;
  /** What the remote does not take for its size (`leaveLarge`) */
  refused?: Refused;
  /** The `id` of the key that was seen to be the one of the repository */
  sealKey?: string;
  /** The files of `tree` that the repository holds encrypted, with the names of their keys */
  sealed?: Record<string, string>;
}

/** The version of the remote that a file of the vault stands against, while the sync waits for a person. */
interface Waiting extends Entry {
  /** How large it is, where the remote told. Null where that is not known. */
  size: number | null;
  /** The commit of the remote that it was seen in */
  commit: string;
}

/**
 * How far apart two changes of a file are at least for its time to differ:
 * the coarsest clock of a file system that a vault is kept on, and a little more.
 */
const RACY_MS = 3000;

/** How often a sync starts over because another device moved the branch in the meantime */
const ATTEMPTS = 3;
/** How often a sync starts over because the remote does not take something for its size */
const SIZE_ATTEMPTS = 12;
/** How long a sync waits before it starts over the first time. The second time it waits twice as long. */
const RETRY_WAIT_MS = 1500;

/**
 * How many things the files of the vault are asked at once. On a phone each
 * answer takes its time whatever is asked, and the answers do not wait for
 * one another.
 */
const AT_ONCE = 8;

/** A file up to this size is read while others are read. A larger one is read alone, so that not much is held at a time. */
const SMALL_BYTES = 256 * 1024;

/** Lets a few jobs run at once, and the others wait for their turn. */
class Gate {
  private free: number;
  private readonly waiting: (() => void)[] = [];

  constructor(atOnce: number) {
    this.free = atOnce;
  }

  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.free > 0) {
      this.free--;
    } else {
      // Whoever is done hands its turn on, so the count stays as it is
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    try {
      return await job();
    } finally {
      const next = this.waiting.shift();
      if (next === undefined) {
        this.free++;
      } else {
        next();
      }
    }
  }
}

/** What a look at the vault finds. */
interface Looked {
  /** The text of the `.gitignore` at the top, or "" if there is none */
  gitignore: string;
  /** The paths of the files that the sync is about */
  found: string[];
  seen: Set<string>;
  /** The size and time of each of them that is there */
  scanned: Map<string, FileStat>;
}

/** What a file is called while it comes in pieces. One that a stopped sync left behind is no file of the vault. */
export const PART = ".piecemeal-part";

/** A path that has `.git` as one of its names, in whatever case, as git itself looks for it */
const DOT_GIT = /(?:^|\/)\.git(?:\/|$)/i;

/** Endings of names of files that are text, and with that mostly small */
const TEXT_KINDS = new Set(["md", "txt", "json", "canvas", "base", "css", "js", "ts", "yaml", "yml", "csv", "html", "xml", "svg", ""]);

class MissingObjectError extends Error {}

export function same(a: Entry | undefined, b: Entry | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.oid === b.oid && a.mode === b.mode);
}

/** True if two sets of files hold the same under the same names. */
export function sameFiles(a: Map<string, Entry>, b: Map<string, Entry>): boolean {
  return a.size === b.size && [...a].every(([path, entry]) => same(entry, b.get(path)));
}

/** Puts things in the order of the letters of their paths. */
export function byPath(a: { path: string }, b: { path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/** Sorts things into batches of about `most` each, in their order. What is more than that is a batch by itself. */
export function batches<T>(items: Iterable<T>, sizeOf: (item: T) => number, most: number): T[][] {
  const out: T[][] = [];
  let bytes = 0;
  for (const item of items) {
    const size = sizeOf(item);
    if (out.length === 0 || bytes + size > most) {
      out.push([]);
      bytes = 0;
    }
    out[out.length - 1].push(item);
    bytes += size;
  }
  return out;
}

export function isFile(entry: Entry): boolean {
  return entry.mode === MODE_FILE || entry.mode === MODE_EXECUTABLE;
}

/**
 * True for what a vault can hold: a file, or a link. A repository inside the
 * repository is not made in the vault, as git does not get one unless told to.
 */
export function inVault(entry: Entry): boolean {
  return isFile(entry) || entry.mode === MODE_LINK;
}

/** All files of a commit, by path, with the ids of its tree and of all trees inside it. */
interface Files {
  root: string;
  entries: Map<string, Entry>;
  trees: Set<string>;
}

/** The same as it is written down, with the commit. */
interface Flat {
  commit: string;
  root: string;
  entries: Record<string, Entry>;
  trees: string[];
}

/** All files under a tree, by path, and the ids of the tree and the trees inside it. */
async function flatten(store: ObjectStore, root: string): Promise<Files> {
  const entries = new Map<string, Entry>();
  const trees = new Set<string>();
  const todo: { oid: string; dir: string }[] = [{ oid: root, dir: "" }];
  while (todo.length > 0) {
    const { oid, dir } = todo.pop()!;
    const object = await store.read(oid);
    if (object === null) {
      throw new MissingObjectError(oid);
    }
    trees.add(oid);
    for (const entry of parseTree(object.data)) {
      const path = join(dir, entry.name);
      if (entry.mode === MODE_TREE) {
        todo.push({ oid: entry.oid, dir: path });
      } else {
        entries.set(path, { oid: entry.oid, mode: entry.mode });
      }
    }
  }
  return { root, entries, trees };
}

interface Node {
  files: Map<string, Entry>;
  dirs: Map<string, Node>;
}

/** Makes the trees for a set of files. Returns the id of the top one and every tree by its id. */
async function buildTrees(
  files: Map<string, Entry>,
): Promise<{ root: string; trees: Map<string, GitObject> }> {
  const top: Node = { files: new Map(), dirs: new Map() };
  for (const [path, entry] of files) {
    const names = path.split("/");
    let node = top;
    for (const name of names.slice(0, -1)) {
      let next = node.dirs.get(name);
      if (next === undefined) {
        next = { files: new Map(), dirs: new Map() };
        node.dirs.set(name, next);
      }
      node = next;
    }
    node.files.set(names[names.length - 1], entry);
  }
  const trees = new Map<string, GitObject>();
  const build = async (node: Node): Promise<string> => {
    const entries: TreeEntry[] = [];
    for (const [name, entry] of node.files) {
      entries.push({ name, mode: entry.mode, oid: entry.oid });
    }
    for (const [name, child] of node.dirs) {
      entries.push({ name, mode: MODE_TREE, oid: await build(child) });
    }
    const object: GitObject = { type: "tree", data: serializeTree(entries) };
    const oid = await objectId(object);
    trees.set(oid, object);
    return oid;
  };
  return { root: await build(top), trees };
}

/** The name of `path` up to its ending, and the ending. */
function stemOf(path: string): { stem: string; ext: string } {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash + 1 ? { stem: path.slice(0, dot), ext: path.slice(dot) } : { stem: path, ext: "" };
}

/** A name next to `path` for what the remote has under it, where the vault has a file and the remote a folder, or the other way round. */
export function conflictPath(path: string, when: Date, taken: (path: string) => boolean): string {
  const { stem, ext } = stemOf(path);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}${pad(when.getMinutes())}`;
  let candidate = `${stem} (conflict ${stamp})${ext}`;
  for (let n = 2; taken(candidate); n++) {
    candidate = `${stem} (conflict ${stamp} ${n})${ext}`;
  }
  return candidate;
}

/**
 * Brings the vault and a branch of the remote to the same files.
 *
 * The device keeps no commits of its own. Every sync compares three things
 * for each path: what both sides last agreed on, what the vault holds now,
 * and what the remote holds now. What changed on one side goes to the other.
 * Where both changed a file and the two cannot be put together, the sync
 * stops before it writes or sends anything, and does nothing until a person
 * said what the file is to hold (`resolve`). At the first sync with a
 * remote, a file that differs is replaced by the one of the remote. The
 * changes of the device then become commits on top of the remote, so the
 * history of the branch stays a line.
 */
export function sync(options: SyncOptions): Promise<SyncResult> {
  return inAttempts(options, attemptSync);
}

/** What a sync that may start over is told by whoever starts it. */
type Starting = Pick<SyncOptions, "confirm" | "log" | "wait">;

/**
 * Syncs, and starts over where another device moved the branch in the
 * meantime. The person is asked once.
 */
export async function inAttempts<T extends Starting>(options: T, attemptSync: (options: T, result: SyncResult) => Promise<void>): Promise<SyncResult> {
  /**
   * What the attempts did before the remote refused the rest. The next
   * attempt finds these things done, and has nothing to tell of them.
   */
  const done = emptyResult();
  // Asked once, and not again when the sync starts over
  let confirmed = false;
  const { confirm } = options;
  const asked: T =
    confirm === undefined
      ? options
      : {
          ...options,
          confirm: async (plan: Plan) => {
            confirmed = confirmed || (await confirm(plan));
            return confirmed;
          },
        };
  let sizes = 0;
  for (let attempt = 1; ; attempt++) {
    const result = emptyResult();
    try {
      await attemptSync(asked, result);
    } catch (error) {
      if (error instanceof TooLargeError && ++sizes < SIZE_ATTEMPTS) {
        // Noted by the attempt, and heeded by the next one
        carry(done, result);
        (options.log ?? (() => undefined))(error.message);
        attempt--;
        continue;
      }
      // Another device sent something while this one was at it. What the remote
      // holds now is looked at again, and the sync goes on from there.
      if (error instanceof RejectedError && attempt < ATTEMPTS) {
        carry(done, result);
        (options.log ?? (() => undefined))(`the branch moved while the sync ran, looking at it again (${error.message})`);
        // Not at once: a server that is still at work on what it was sent a moment ago turns away
        // what comes right after it, and so it does again if it is asked again right away
        await options.wait?.(RETRY_WAIT_MS * attempt);
        continue;
      }
      throw error;
    }
    carry(done, result);
    done.commit = result.commit;
    done.refusedWhy = result.refusedWhy;
    // What only the last attempt can tell: it took these, and found them so
    for (const key of ["downloaded", "deletedHere", "replaced", "conflicts", "tooLargeChanged", "tooLargeThere", "refused", "sameName", "junctions", "locked", "damaged", "busy", "dropped"] as const) {
      done[key] = result[key];
    }
    return done;
  }
}

/**
 * Adds what an attempt did to what the attempts before it did. Of a file
 * that two attempts tell something of, the later one is right.
 */
function carry(done: SyncResult, result: SyncResult): void {
  const paths = (into: string[], from: string[]): string[] => [...new Set([...into, ...from])];
  const byPath = <T extends { path: string }>(into: T[], from: T[]): T[] => {
    const again = new Set(from.map((item) => item.path));
    return [...into.filter((item) => !again.has(item.path)), ...from];
  };
  done.uploaded = paths(done.uploaded, result.uploaded);
  done.deletedThere = paths(done.deletedThere, result.deletedThere);
  done.merged = paths(done.merged, result.merged);
  done.tooLargeIgnored = paths(done.tooLargeIgnored, result.tooLargeIgnored);
  done.clashes = byPath(done.clashes, result.clashes);
  // Before the first attempt that changed a file, and after the last one
  for (const [path, version] of result.versions) {
    const was = done.versions.get(path);
    done.versions.set(path, was === undefined ? version : { ...version, before: was.before, beforeSize: was.beforeSize });
  }
}

/** A file of the vault that is not as it was when the vault was last synced. */
export interface LocalChange {
  path: string;
  /** A file that got another name is one that was removed and a new one, as it is to git */
  kind: "changed" | "new" | "removed";
  /** What was agreed on for the file, or null for a new one */
  before: Entry | null;
  /** How large the file was when it was agreed on, where that was noted. Null for a new one. */
  beforeSize: number | null;
  /** How large the file is now. Null for one that is gone. */
  size: number | null;
}

/** What changed in the vault since it was last synced. */
export interface LocalChanges {
  /** False if the vault was never synced. Then there is nothing to hold it against, and no changes are told. */
  synced: boolean;
  /** By their paths, in the order of the letters */
  changes: LocalChange[];
}

/**
 * Finds what changed in the vault since the last sync: the files that have
 * other contents now, the new ones and the ones that are gone. It asks the
 * vault only. The remote is not asked, and nothing is written.
 */
export async function localChanges(options: SyncOptions): Promise<LocalChanges> {
  const local: LocalChanges = { synced: false, changes: [] };
  await attemptSync(options, emptyResult(), local);
  return local;
}

/** The links of this side that have the name of a file, or of a folder with files, of what was agreed on. */
export function becameLinks(ours: Map<string, Entry>, base: Map<string, Entry>, counts: (path: string) => boolean): string[] {
  const links = [...ours].filter(([path, { mode }]) => mode === MODE_LINK && base.get(path)?.mode !== MODE_LINK && counts(path)).map(([path]) => path);
  if (links.length === 0) {
    return [];
  }
  const folders = foldersOf(base.keys());
  return links.filter((path) => base.has(path) || folders.has(path));
}

/** Removes the folders that lost their last file with these files, the innermost first. One that still holds something stays. */
export async function removeEmptied(fs: Pick<Fs, "removeDir">, paths: string[]): Promise<void> {
  for (const dir of [...foldersOf(paths)].sort((a, b) => b.length - a.length)) {
    await fs.removeDir(dir);
  }
}

/** True if a file has the size and time that were noted when it was agreed on, so that it need not be read. */
function asNoted(state: State, path: string, stat: FileStat, largest: number): boolean {
  const noted = state.stat[path];
  // One that is too large to read cannot be looked at again, so its size and time have to do
  return noted !== undefined && noted.size === stat.size && noted.mtime === stat.mtime && (state.racy?.[path] !== true || stat.size > largest);
}

/** Removes a folder that holds nothing but folders, however deep. One that holds anything else stays, with all that is in it. */
async function makeWay(fs: Fs, dir: string): Promise<void> {
  if (!(await fs.isDir(dir))) {
    return;
  }
  const folders = [dir];
  for (const folder of folders) {
    const { files, dirs } = await fs.list(folder);
    if (files.length > 0) {
      return;
    }
    folders.push(...dirs.map((name) => join(folder, name)));
  }
  for (const folder of folders.reverse()) {
    await fs.removeDir(folder);
  }
}

/** Moves a file of the vault out of the way, where a person can get it back where there is such a place. */
async function putAway(fs: Fs, path: string): Promise<void> {
  if ((await fs.stat(path)) !== null) {
    await (fs.discard === undefined ? fs.remove(path) : fs.discard(path));
  }
}

/**
 * Writes what the repository holds for a file: a link as a link where links
 * can be made, and elsewhere as a file that holds where it points, as git has
 * it there. What no link can point to is a file everywhere.
 */
async function writeAs(fs: Fs, path: string, mode: string, data: Uint8Array): Promise<void> {
  if (mode === MODE_LINK && canBeTarget(data) && fs.links !== null && (await fs.links.canMake())) {
    await fs.links.make(path, decode(data));
  } else {
    await fs.write(path, data);
  }
}

/** What the remote holds under some ids, by the ids. It may not give all of them. */
async function fetchContents({ http, remote, apart }: SyncOptions, oids: Iterable<string>): Promise<Map<string, Uint8Array>> {
  const pack = await fetchPack(http, remote, { wants: [...new Set(oids)] });
  return new Map((await parsePack(pack, undefined, apart)).map(({ oid, data }) => [oid, data]));
}

/** What is encrypted in the repository, as the vault says, and the key for it. Good for these files. */
async function sealsFor({ fs, sealKey }: SyncOptions, paths: Iterable<string>): Promise<Seals> {
  const seals = new Seals(sealKey === undefined ? null : await readKey(sealKey));
  await seals.load(fs, attributesOf(paths));
  return seals;
}

/** What the vault would hold for versions of files that the remote has, by their ids. It may not give all of them. */
export async function contentsOf(options: SyncOptions, files: { path: string; oid: string }[]): Promise<Map<string, Uint8Array>> {
  const seals = await sealsFor(options, files.map(({ path }) => path));
  const contents = await fetchContents(options, files.map(({ oid }) => oid));
  const out = new Map<string, Uint8Array>();
  for (const { path, oid } of files) {
    const data = contents.get(oid);
    if (data !== undefined) {
      out.set(oid, await seals.open(path, data));
    }
  }
  return out;
}

/**
 * Takes changes of the vault back: a file that was changed holds again what
 * it held at the last sync, a new file goes, and one that was removed is
 * there again. What a file held is asked of the remote, since the device
 * does not keep it. What gives way goes where a person can get it back,
 * where there is such a place.
 *
 * @returns the paths that were taken back, and the ones that were left as
 *   they are because what they held is too large to be had in one piece
 */
export async function revert(options: SyncOptions, changes: LocalChange[]): Promise<{ reverted: string[]; left: string[] }> {
  const { fs } = options;
  const left: string[] = [];
  // What the files held is asked for first, a few megabytes at a time, and nothing is touched before it is there
  const wanted = new Map<string, number>();
  for (const { path, before, beforeSize } of changes) {
    if (before === null) {
      continue;
    }
    if ((beforeSize ?? 0) <= options.maxFileBytes) {
      wanted.set(before.oid, beforeSize ?? 0);
    } else {
      left.push(path);
    }
  }
  const leftAlone = new Set(left);
  const seals = await sealsFor(options, changes.map((change) => change.path));
  const held = new Map<string, Uint8Array>();
  for (const batch of batches(wanted, ([, size]) => size, options.batchBytes)) {
    for (const [oid, data] of await fetchContents(options, batch.map(([oid]) => oid))) {
      held.set(oid, data);
    }
  }
  /** What the files are to hold, by their paths */
  const texts = new Map<string, Uint8Array>();
  for (const { path, before } of changes) {
    const data = before === null ? undefined : held.get(before.oid);
    if (data !== undefined) {
      texts.set(path, before!.mode === MODE_LINK ? data : await seals.open(path, data));
    }
  }

  const touching = changes.filter((change) => !leftAlone.has(change.path)).map((change) => change.path);
  if (touching.length > 0) {
    await options.beforeWrite?.(touching);
  }
  // New files first: a file can have been where a folder of them is
  const added = changes.filter((change) => change.before === null).map((change) => change.path);
  for (const path of added) {
    await putAway(fs, path);
  }
  await removeEmptied(fs, added);
  for (const change of changes) {
    if (change.before === null) {
      continue;
    }
    const data = texts.get(change.path);
    if (data === undefined) {
      if (!leftAlone.has(change.path)) {
        throw new Error(`The server did not send ${change.path} as it was.`);
      }
      continue;
    }
    // What the file holds now makes room first, so that it can be had back
    await putAway(fs, change.path);
    await makeWay(fs, change.path);
    await writeAs(fs, change.path, change.before.mode, data);
  }
  return { reverted: touching, left };
}

/** A file that both sides changed and that could not be put together. The sync waits until a person says what it is to hold. */
export interface Conflict {
  path: string;
  /** The version of the remote, which the one of the vault stands against */
  theirs: Entry;
  /** How large the version of the remote is, where the remote told. Null where that is not known. */
  theirsSize: number | null;
}

/**
 * What was agreed on, from the text of its file. Null where that cannot be
 * read: cut off, as after an app that was stopped while it wrote, or not such
 * a file at all.
 */
function parseState(text: string): State | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || typeof (parsed as State).tree !== "object") {
    return null;
  }
  const state = parsed as State;
  return { ...state, stat: state.stat ?? {}, absent: state.absent ?? {} };
}

/** What was agreed on last time, or null where there is nothing that can be read. */
async function readState(fs: Fs, statePath: string): Promise<State | null> {
  const saved = await fs.read(statePath);
  return saved === null ? null : parseState(decode(saved));
}

/** What was asked for without its size as the app ended, by its id: how often. */
async function readGetting(fs: Fs, path: string): Promise<Record<string, number>> {
  const data = await fs.read(path);
  try {
    return data === null ? {} : (JSON.parse(decode(data)) as Record<string, number>);
  } catch {
    // Cut off as it was written
    return {};
  }
}

/** The files that the sync waits for a person to settle, in the order of the letters. Only the vault is asked. */
export async function conflictsOf(options: SyncOptions): Promise<Conflict[]> {
  const state = await readState(options.fs, `${options.storeDir}/state.json`);
  return Object.entries(state?.conflicts ?? {})
    .map(([path, theirs]) => ({ path, theirs: { oid: theirs.oid, mode: theirs.mode }, theirsSize: theirs.size }))
    .sort(byPath);
}

/** What a file that the sync waits for is to hold: the version of the remote, the one of the vault, or what a person made of the two. */
export type Choice = "theirs" | "mine" | Uint8Array;

/**
 * Settles files that the sync waits for. Once none waits, the sync goes on.
 *
 * - "theirs": the file holds the version of the remote. It is asked of the
 *   remote, and what the file held goes where a person can get it back,
 *   where there is such a place. The versions of the remote are asked for
 *   together, in as few requests as their sizes allow.
 * - "mine": the file stays as it is.
 * - bytes: the file holds these, as a person made them of the two. What it
 *   held goes where a person can get it back.
 *
 * The version of the remote counts as agreed on afterwards. So the next sync
 * sends what the file holds where that is something else, on top of that
 * version, and stops at the file again where the remote changed it once more.
 * Nothing is touched unless every file waits, and every version of the remote
 * that is to come can come.
 */
export async function resolve(options: SyncOptions, choices: Map<string, Choice>): Promise<void> {
  const { fs } = options;
  const statePath = `${options.storeDir}/state.json`;
  const state = await readState(fs, statePath);
  const waiting = state?.conflicts ?? {};
  const tooLarge = (theirs: Waiting): boolean => theirs.size !== null && theirs.size > options.maxFileBytes;
  const seals = await sealsFor(options, choices.keys());
  for (const [path, choice] of choices) {
    if (!Object.hasOwn(waiting, path)) {
      throw new Error(`${path} does not wait to be settled.`);
    }
    if (choice === "theirs" && tooLarge(waiting[path]) && (options.largeBlob === undefined || seals.keyNameOf(path) !== null)) {
      throw new Error(`The repository's version of ${path} is too large to come to this device.`);
    }
  }
  if (state === null || choices.size === 0) {
    return;
  }
  const written = [...choices].filter(([, choice]) => choice !== "mine").map(([path]) => path);
  if (written.length > 0) {
    await options.beforeWrite?.(written);
  }
  /** Notes that a file holds what was chosen: the version of the remote is agreed on */
  const settled = async (path: string, choice: Choice): Promise<void> => {
    const { oid, mode } = waiting[path];
    state.tree[path] = { oid, mode };
    delete state.stat[path];
    delete state.racy?.[path];
    delete state.absent[path];
    delete state.large?.[path];
    delete state.taking?.[path];
    delete state.merging?.[path];
    if (choice === "theirs") {
      // As agreed on, so that it is not read again: a file that is too large to read could not be
      const stat = await fs.stat(path);
      if (stat !== null) {
        state.stat[path] = stat;
        if (stat.mtime > Date.now() - RACY_MS) {
          (state.racy ??= {})[path] = true;
        }
      }
    }
    delete waiting[path];
  };
  try {
    /** The files that are to hold the version of the remote, and that come in one piece */
    const whole: string[] = [];
    for (const [path, choice] of choices) {
      const theirs = waiting[path];
      if (choice === "mine") {
        await settled(path, choice);
      } else if (choice !== "theirs") {
        await putAway(fs, path);
        await fs.write(path, choice);
        await settled(path, choice);
      } else if (tooLarge(theirs)) {
        await putAway(fs, path);
        // The file is gone now, so if this fails the next sync takes the version of the remote, as it takes any
        // change of the remote over a removal
        if (!(await options.largeBlob!({ oid: theirs.oid, size: theirs.size!, commit: theirs.commit, path }, path))) {
          throw new Error(`The repository's version of ${path} could not be had.`);
        }
        await settled(path, choice);
      } else {
        whole.push(path);
      }
    }
    // A size that the remote did not tell fills a batch by itself
    for (const batch of batches(whole, (path) => waiting[path].size ?? options.batchBytes, options.batchBytes)) {
      const contents = await fetchContents(options, batch.map((path) => waiting[path].oid));
      for (const path of batch) {
        const theirs = waiting[path];
        const data = contents.get(theirs.oid);
        if (data === undefined) {
          throw new Error(`The server did not send the repository's version of ${path}.`);
        }
        const text = theirs.mode === MODE_LINK ? data : await seals.open(path, data);
        // What the file holds now makes room first, so that it can be had back
        await putAway(fs, path);
        await writeAs(fs, path, theirs.mode, text);
        await settled(path, "theirs");
      }
    }
  } finally {
    // What was settled before something failed stays settled
    if (Object.keys(waiting).length === 0) {
      delete state.conflicts;
    }
    await fs.write(statePath, encode(JSON.stringify(state)));
  }
}

export function emptyResult(): SyncResult {
  return {
    commit: null,
    downloaded: [],
    uploaded: [],
    deletedHere: [],
    deletedThere: [],
    merged: [],
    conflicts: [],
    replaced: [],
    clashes: [],
    tooLargeIgnored: [],
    tooLargeChanged: [],
    tooLargeThere: [],
    refused: [],
    sameName: [],
    junctions: [],
    locked: [],
    damaged: [],
    busy: [],
    dropped: [],
    versions: new Map(),
  };
}

/** @param local if given, the changes of the vault since the last sync are put into it, and that is all that is done */
async function attemptSync(options: SyncOptions, result: SyncResult, local?: LocalChanges): Promise<void> {
  const { fs, http, remote } = options;
  const log = options.log ?? (() => undefined);
  const now = (options.now ?? (() => new Date()))();
  if (local === undefined) {
    await options.flush?.();
  }
  const store = new ObjectStore(fs, options.storeDir);
  const statePath = `${options.storeDir}/state.json`;
  const excluded = (path: string, isDir: boolean): boolean =>
    path === options.storeDir ||
    path.startsWith(`${options.storeDir}/`) ||
    // At the top of the vault or in any folder of it: what git keeps there is not a part of what
    // it tracks, and no server takes a commit with such a name in it
    DOT_GIT.test(path) ||
    path.endsWith(PART) ||
    (options.exclude?.(path, isDir) ?? false);
  /** True if what this device changed in a file gives way. Not in a `.gitignore` that this sync itself wrote into. */
  const drops = (path: string): boolean =>
    options.dropLocal?.(path) === true && !(path === ".gitignore" && result.tooLargeIgnored.length > 0);

  // --- How the vault spells its names ----------------------------------------
  // Most phones and computers take "a.md" and "A.md" for the same file, and git
  // does not. So a file is in the vault only if the vault spells every name of
  // its path as the path does, and what the remote has under another spelling
  // of a name of the vault cannot be put beside it.
  //
  // Some devices also keep "é" as "e" and an accent, and "한" as its three
  // parts, whatever the name was written as. There a name of the vault is the
  // name that the repository has for it, and a new one has its letters in one
  // piece, so that a name does not change by going through such a device.
  /** How the repository spells a path or a folder, by the path with its letters in one piece */
  const spelling = new Map<string, string>();
  const noteSpelling = (paths: Iterable<string>): void => {
    if (options.composeNames !== true) {
      return;
    }
    for (const path of paths) {
      for (let at = path; at !== ""; at = folderOf(at)) {
        const composed = at.normalize("NFC");
        if (!spelling.has(composed)) {
          spelling.set(composed, at);
        }
      }
    }
  };
  /** The name of something in a folder of the vault, as the sync calls it */
  const named = (dir: string, name: string): string => {
    if (options.composeNames !== true) {
      return name;
    }
    const known = spelling.get(join(dir, name).normalize("NFC"));
    return known !== undefined && folderOf(known) === dir ? known.slice(dir === "" ? 0 : dir.length + 1) : name.normalize("NFC");
  };
  const gate = new Gate(AT_ONCE);
  /** Reads small files a few at once, and then each large one alone. */
  const readAll = async (paths: string[], stats: Map<string, FileStat>, read: (path: string) => Promise<void>): Promise<void> => {
    const isSmall = (path: string): boolean => stats.get(path)!.size <= SMALL_BYTES;
    await Promise.all(paths.filter(isSmall).map((path) => gate.run(() => read(path))));
    for (const path of paths.filter((path) => !isSmall(path))) {
      await read(path);
    }
  };
  const listings = new Map<string, { files: Set<string>; dirs: Set<string> }>();
  /** The folders that are asked about or were, so that each is asked once also when two ask at the same time */
  const listingJobs = new Map<string, Promise<{ files: Set<string>; dirs: Set<string> }>>();
  const listing = (dir: string): Promise<{ files: Set<string>; dirs: Set<string> }> => {
    let job = listingJobs.get(dir);
    if (job === undefined) {
      job = gate
        .run(() => fs.list(dir))
        .then(({ files, dirs }) => {
          const listed = { files: new Set(files.map((name) => named(dir, name))), dirs: new Set(dirs.map((name) => named(dir, name))) };
          listings.set(dir, listed);
          return listed;
        });
      listingJobs.set(dir, job);
    }
    return job;
  };
  /** Notes that the sync made a file, and with it the folders above it. */
  const noteWritten = (path: string): void => {
    const names = path.split("/");
    let dir = "";
    names.forEach((name, i) => {
      const listed = listings.get(dir);
      if (listed !== undefined) {
        (i === names.length - 1 ? listed.files : listed.dirs).add(name);
      }
      dir = join(dir, name);
    });
  };
  /** True if the vault holds a file or a folder of the path, but under another spelling. */
  const spelledOtherwise = async (path: string): Promise<boolean> => {
    const names = path.split("/");
    let dir = "";
    for (let i = 0; i < names.length; i++) {
      const isLast = i === names.length - 1;
      const listed = await listing(dir);
      const next = join(dir, names[i]);
      if (!(isLast ? listed.files : listed.dirs).has(names[i])) {
        // Not there under this spelling. If the file system finds it all the same, it is there under another.
        return isLast ? (await fs.stat(next)) !== null : await fs.isDir(next);
      }
      dir = next;
    }
    return false;
  };

  /** Where a link points, as the repository keeps it, or null for what is not a link or cannot be told from a file. */
  const linkAt = async (path: string): Promise<Uint8Array | null> => {
    const target = (await fs.links?.read(path)) ?? null;
    return target === null ? null : encode(target);
  };

  /**
   * What is encrypted in the repository. The rules are read once it is known
   * which files the sync is about, and no file of the vault is read before.
   */
  const seals = new Seals(options.sealKey === undefined ? null : await readKey(options.sealKey));
  /** The ids of contents that are encrypted, as far as this sync read or made them, with the names of their keys */
  const sealedIds = new Map<string, string>();
  const noteSealed = (path: string, oid: string): void => {
    const name = seals.keyNameOf(path);
    if (name !== null) {
      sealedIds.set(oid, name);
    }
  };
  /**
   * Files that the vault holds encrypted, as the repository does: up to 0.13
   * they came so. Nobody can have written anything into them, so the version
   * of the remote takes their place, as it is.
   */
  const asInRepository = new Set<string>();
  /** Notes that the key is the one of the repository, or that it is not known to be */
  const trust = (fits: boolean): void => {
    seals.fits = fits;
    state.sealKey = fits ? seals.key?.id : undefined;
  };
  /** What the last sync knew of it. Good for what is done without the remote. */
  const trustAsBefore = (): void => {
    seals.fits = state.sealKey !== undefined && state.sealKey === seals.key?.id;
    seals.kept = new Map(Object.entries(state.sealed ?? {}));
  };

  /**
   * What a file of the vault holds as the sync takes it, from what was read
   * of it: a note that holds none of the versions in `known` is a change of
   * this device, and is taken as it is sent, trimmed (`trimNotes`). `data` is
   * what the repository is to hold, `oid` the id of that, and `text` the same
   * before it is encrypted. Not for a link: what is read of it is where it points.
   */
  const asSent = async (path: string, raw: Uint8Array, known: (string | undefined)[]): Promise<{ text: Uint8Array; data: Uint8Array; oid: string }> => {
    const isRaw = isSealed(raw) && seals.keyNameOf(path) !== null;
    if (isRaw) {
      asInRepository.add(path);
    }
    const taken = async (text: Uint8Array): Promise<{ text: Uint8Array; data: Uint8Array; oid: string }> => {
      const data = isRaw ? text : await seals.close(path, text);
      const oid = await objectId({ type: "blob", data });
      noteSealed(path, oid);
      return { text, data, oid };
    };
    const whole = await taken(raw);
    if (options.trimNotes !== true || !isNote(path) || isRaw || known.includes(whole.oid)) {
      return whole;
    }
    const trimmed = trimNote(raw);
    return trimmed === null ? whole : taken(trimmed);
  };

  /**
   * Reads a file of the vault as the sync takes it: a link as where it
   * points, anything else as `asSent` takes it. `raw` is what was read, and
   * `data` with `oid` is what is sent. Null for a file that is gone.
   */
  const readHere = async (
    path: string,
    known: (string | undefined)[],
  ): Promise<{ raw: Uint8Array; data: Uint8Array; oid: string; link: boolean } | null> => {
    const link = await linkAt(path);
    if (link !== null) {
      return { raw: link, data: link, oid: await objectId({ type: "blob", data: link }), link: true };
    }
    const raw = await fs.read(path);
    return raw === null ? null : { raw, link: false, ...(await asSent(path, raw, known)) };
  };

  /** Reads what the `.gitattributes` say that a look at the vault found */
  const loadSeals = (): Promise<void> => seals.load(fs, [...listings].filter(([, { files }]) => files.has(ATTRIBUTES)).map(([dir]) => join(dir, ATTRIBUTES)));

  /** The `.gitignore` files that have a say in a folder, the one of the vault first */
  type Level = { dir: string; decide: Verdict };
  const ignored = (levels: Level[], path: string, isDir: boolean): boolean => {
    // As in git, the file of the innermost folder that says something decides
    for (let i = levels.length - 1; i >= 0; i--) {
      const { dir, decide } = levels[i];
      const said = decide(dir === "" ? path : path.slice(dir.length + 1), isDir);
      if (said !== undefined) {
        return said;
      }
    }
    return false;
  };
  /**
   * Finds the files of the vault that the sync is about, and the size and
   * time of each. The folders are asked a few at once. Of the remote this
   * needs nothing but the rules that come from it, so it can start before
   * the remote has answered.
   * @param rules the text of each `.gitignore` that counts in place of the one of the vault, by its path
   * @param base what was agreed on, and `known` what was noted of the files then
   */
  const look = async (rules: Map<string, string>, base: Map<string, Entry>, known: State): Promise<Looked> => {
    /** Git does not go where a `.gitignore` points that is a link. Without what it says, files would be sent that nobody meant to send. */
    const rulesOf = async (path: string): Promise<Uint8Array | null> => {
      if ((await gate.run(() => linkAt(path))) !== null) {
        throw new Error(`${path} is a link, which git does not follow, so it is not known what is to be left out. Nothing was synced. Put a file in its place.`);
      }
      return gate.run(() => fs.read(path));
    };
    const gitignore = rules.get(".gitignore") ?? decode((await rulesOf(".gitignore")) ?? new Uint8Array(0));
    // A folder that is ignored is not gone into, so nothing inside it is brought back
    const walk = async (dir: string, above: Level[]): Promise<string[]> => {
      const listed = await listing(dir);
      let levels = above;
      if (dir !== "") {
        const at = join(dir, ".gitignore");
        let own = rules.get(at);
        if (own === undefined && listed.files.has(".gitignore")) {
          const data = await rulesOf(at);
          own = data === null ? undefined : decode(data);
        }
        if (own !== undefined) {
          levels = [...above, { dir, decide: verdict(own) }];
        }
      }
      const files: string[] = [];
      for (const name of listed.files) {
        const path = join(dir, name);
        if (!excluded(path, false) && (base.has(path) || !ignored(levels, path, false))) {
          files.push(path);
        }
      }
      const inside: Promise<string[]>[] = [];
      for (const name of listed.dirs) {
        const path = join(dir, name);
        if (!excluded(path, true) && !ignored(levels, path, true)) {
          inside.push(walk(path, levels));
        }
      }
      // In the order of the folders, whichever of them answered first
      return files.concat(...(await Promise.all(inside)));
    };
    const found = await walk("", [{ dir: "", decide: verdict(gitignore) }]);
    const seen = new Set(found);
    // A file that is tracked stays tracked when its folder is ignored later.
    // One that got another spelling here is a file with another name now.
    const unseen = [...base.keys()].filter((path) => !seen.has(path) && !excluded(path, false));
    const still = await Promise.all(unseen.map((path) => gate.run(() => fs.stat(path))));
    /** What the disk said a moment ago, so that it is not asked again */
    const asked = new Map<string, FileStat>();
    for (let i = 0; i < unseen.length; i++) {
      const stat = still[i];
      if (stat !== null && !(await spelledOtherwise(unseen[i]))) {
        found.push(unseen[i]);
        seen.add(unseen[i]);
        asked.set(unseen[i], stat);
      }
    }
    const sizes = await Promise.all(
      found.map(async (path) => {
        const before = known.stat[path];
        // Where the app has the size and time of its files in mind, a file that is as it was costs no look at the disk
        if (fs.quickStat !== undefined && before !== undefined && base.has(path) && known.racy?.[path] !== true) {
          const inMind = await fs.quickStat(path);
          if (inMind !== null && inMind.size === before.size && inMind.mtime === before.mtime) {
            return before;
          }
        }
        return asked.get(path) ?? gate.run(() => fs.stat(path));
      }),
    );
    const scanned = new Map<string, FileStat>();
    found.forEach((path, i) => {
      const stat = sizes[i];
      if (stat !== null) {
        scanned.set(path, stat);
      }
    });
    return { gitignore, found, seen, scanned };
  };

  // --- What was agreed on last time -----------------------------------------
  const unsynced = (): State => ({ version: 1, url: remote.url, branch: "", commit: null, tree: {}, stat: {}, absent: {} });
  let state = unsynced();
  const saved = await fs.read(statePath);
  /** True if there was a sync before, and what it agreed on is lost */
  let lost = false;
  /** The file of last time as it is, to see afterwards whether there is anything new to write into it */
  let savedText = saved === null ? null : decode(saved);
  if (savedText !== null) {
    const parsed = parseState(savedText);
    if (parsed === null) {
      // The vault joins the remote anew: nothing is removed on either side. A file that differs
      // may hold what this device changed since, so it is a conflict, for a person to resolve.
      lost = true;
      log("what was agreed on last time cannot be read: the vault joins the remote anew");
    } else {
      if (parsed.url !== remote.url) {
        throw new Error(
          `This vault was synced with ${parsed.url}. To sync it with another repository, remove the folder ${options.storeDir} first.`,
        );
      }
      state = { ...state, ...parsed };
      // A sync that joined the remote anew stopped at a conflict: the next one goes on joining it
      lost = state.rejoin === true;
    }
  }

  if (local !== undefined) {
    if (saved === null || lost) {
      return;
    }
    local.synced = true;
    const agreed = new Map(Object.entries(state.tree));
    noteSpelling(agreed.keys());
    const looked = await look(new Map(), agreed, state);
    await loadSeals();
    trustAsBefore();
    // What is encrypted and cannot be read here is not looked into
    const found = looked.found.filter((path) => !seals.isLocked(path));
    const { seen, scanned } = looked;
    const changed = new Map<string, LocalChange>();
    /** Files that are not as they were by their size or time, and have to be read to know */
    const unread: string[] = [];
    for (const path of found) {
      const stat = scanned.get(path);
      if (stat === undefined) {
        continue;
      }
      const before = agreed.get(path);
      if (before === undefined) {
        changed.set(path, { path, kind: "new", before: null, beforeSize: null, size: stat.size });
      } else if (asNoted(state, path, stat, options.maxFileBytes)) {
        // As it was
      } else if (stat.size > options.maxFileBytes) {
        // Too large to read: another size or time is all that tells
        changed.set(path, { path, kind: "changed", before, beforeSize: state.stat[path]?.size ?? null, size: stat.size });
      } else {
        unread.push(path);
      }
    }
    const read = async (path: string): Promise<void> => {
      const before = agreed.get(path)!;
      const cutOff = state.taking?.[path]?.oid;
      const now = await readHere(path, [before.oid, cutOff]);
      // What a sync that was cut off put there is how the remote has the file, and no change of this device
      if (now !== null && now.oid !== before.oid && now.oid !== cutOff) {
        changed.set(path, { path, kind: "changed", before, beforeSize: state.stat[path]?.size ?? null, size: now.raw.length });
      }
    };
    await readAll(unread, scanned, read);
    for (const [path, before] of agreed) {
      // What is tracked but not in the vault on purpose is not gone
      if (!seen.has(path) && state.absent[path] !== true && inVault(before) && !excluded(path, false) && !seals.isLocked(path)) {
        changed.set(path, { path, kind: "removed", before, beforeSize: state.stat[path]?.size ?? null, size: null });
      }
    }
    local.changes = [...changed.values()].sort(byPath);
    return;
  }

  // --- Files that wait for a person ------------------------------------------
  // While a file that both sides changed waits for a person to say what it is
  // to hold, nothing is taken and nothing is sent, and the remote is not
  // asked. A file that was settled by hand waits no more: it holds the
  // version of the remote, it holds what was agreed on before, or it is gone.
  // The first is agreed on now. With the other two the version of the remote
  // comes with this sync: the vault holds no change of its own, or a removal,
  // which a change wins over.
  if (state.conflicts !== undefined) {
    const still: Record<string, Waiting> = {};
    await seals.load(fs, attributesOf(Object.keys(state.conflicts)));
    trustAsBefore();
    for (const [path, theirs] of Object.entries(state.conflicts)) {
      if (drops(path)) {
        // Waits for nobody: it is to hold the version of the remote
        continue;
      }
      const before = state.tree[path]?.oid;
      const size = (await fs.stat(path))?.size;
      // Too large to read and see what it holds: it waits until a person says so
      const now = size === undefined || size > options.maxFileBytes || seals.isLocked(path) ? null : await readHere(path, [theirs.oid, before]);
      if (size !== undefined && now === null) {
        still[path] = theirs;
        continue;
      }
      if (now === null || now.oid === before) {
        continue;
      }
      if (now.oid === theirs.oid) {
        state.tree[path] = { oid: theirs.oid, mode: theirs.mode };
        delete state.stat[path];
        delete state.absent[path];
        continue;
      }
      still[path] = theirs;
    }
    const left = Object.keys(still).sort();
    if (left.length > 0) {
      if (left.length < Object.keys(state.conflicts).length) {
        state.conflicts = still;
        await fs.write(statePath, encode(JSON.stringify(state)));
      }
      result.conflicts = left;
      result.commit = state.commit;
      log(`${left.length} file(s) changed on both sides wait for a person: nothing was synced`);
      return;
    }
    delete state.conflicts;
  }

  // --- What is too large ------------------------------------------------------
  const { leaveLarge = false, maxFileBytes } = options;
  let refused = leaveLarge ? stillRefused(state.refused, remote.url, now.getTime()) : undefined;
  /** A file larger than this is not sent */
  const sendBytes = Math.min(maxFileBytes, (refused?.size ?? Infinity) - 1);
  if (leaveLarge && state.commit !== null && state.joining !== true && !drops(".gitignore")) {
    const over = await takeOver(fs, async (path) => {
      const size = drops(path) || excluded(path, false) ? undefined : (await fs.stat(path))?.size;
      return size !== undefined && size <= sendBytes;
    });
    if (over > 0) {
      log(`${over} file(s) that were too large for another device go from here, and were taken out of .gitignore`);
    }
  }

  // --- What the remote holds now --------------------------------------------
  const progress = options.onProgress ?? (() => undefined);
  progress({ step: "looking", done: 0, total: 0 });
  // The look at the vault starts now and goes on while the remote answers: the two do not wait for
  // each other. Not where names are read as the remote spells them, which is not known yet.
  const stateAtFirst = state;
  const early = options.composeNames === true ? null : look(new Map(), new Map(Object.entries(state.tree)), state);
  // If the sync stops before it asks for what this found, a failure of it is nobody's to hear
  early?.catch(() => undefined);
  const refs = await lsRefs(http, remote);
  const opensWith = refs.head?.slice("refs/heads/".length);
  // Without a branch that is asked for: the one of last time while the remote has it, and
  // then the one that the remote opens with, which is where a branch goes that gets another name
  const branch =
    options.branch ??
    (state.branch !== "" && (refs.heads.has(`refs/heads/${state.branch}`) || opensWith === undefined) ? state.branch : (opensWith ?? "main"));
  const ref = `refs/heads/${branch}`;
  /** The commit that the branch is at on the remote, or null while the remote has no such branch */
  let refTip = refs.heads.get(ref) ?? null;
  /** The commit that the vault is held against, and that the commits of this device stand on */
  let tip = refTip;
  if (tip === null && state.commit !== null) {
    if (state.branch !== branch && refs.heads.has(`refs/heads/${state.branch}`)) {
      // A branch that the remote does not have yet starts where the last sync left off, as with git
      tip = state.commit;
      log(`the remote has no branch ${branch}: it starts at ${tip.slice(0, 7)} of ${state.branch}`);
    } else {
      // The branch that was synced is gone from the remote. What was agreed on with it says nothing
      // any more: held against a remote with nothing in it, it would say that every file was removed
      // there. So it is forgotten, and the vault is sent as a branch that starts anew.
      log(`the remote has no branch ${branch} any more: it starts anew from what the vault holds`);
      state = { ...unsynced(), refused };
    }
  }
  if (tip === null && options.dropLocal !== undefined) {
    // Held against nothing, all that the vault holds would be a change of this device, and go
    throw new Error(
      `The repository has no branch ${branch}. This device drops its own changes, so its files would all go. Nothing was synced. Look at the branch in the settings, or turn that off to send this vault.`,
    );
  }
  const base = new Map(Object.entries(state.tree));
  /**
   * True if this vault and this remote have not been synced to the end before.
   * What the vault holds then was not made from what the remote holds, so a
   * file that differs gives way to the one of the remote.
   */
  const first = !lost && (saved === null || state.commit === null || state.joining === true);

  const fetchCommit = async (oid: string, have: string | null): Promise<void> => {
    const pack = await fetchPack(http, remote, {
      wants: [oid],
      haves: have === null ? [] : [have],
      shallow: have === null ? [] : [have],
      depth: 1,
      filter: "blob:none",
    });
    for (const object of await parsePack(pack, (id) => store.read(id))) {
      if (object.type === "commit" || object.type === "tree") {
        await store.write(object, object.oid);
      }
    }
  };
  const readTree = async (commitOid: string): Promise<Files> => {
    const commit = await store.read(commitOid);
    if (commit === null) {
      throw new MissingObjectError(commitOid);
    }
    return flatten(store, parseCommit(commit.data).tree);
  };

  /**
   * The files of a commit of the remote, as they were read from its folders
   * or as this device sent them. A remote that is at that commit is then
   * known by this one file, and not by one for each of its folders.
   */
  const flatPath = `${options.storeDir}/flat.json`;
  let there = new Map<string, Entry>();
  /** The versions of a file that are known, so that a file of the vault that holds one of them is taken as it is (`asSent`) */
  const knownOf = (path: string): (string | undefined)[] => [base.get(path)?.oid, there.get(path)?.oid, state.taking?.[path]?.oid];
  let knownTrees = new Set<string>();
  let thereRoot: string | null = null;
  if (tip !== null) {
    let read: Files | null = null;
    try {
      const kept = await fs.read(flatPath);
      const flat = kept === null ? null : (JSON.parse(decode(kept)) as Flat);
      if (flat !== null && flat.commit === tip && typeof flat.root === "string") {
        read = { entries: new Map(Object.entries(flat.entries)), trees: new Set(flat.trees), root: flat.root };
      }
    } catch {
      // Cut off or not there: the folders are read again
    }
    if (read === null) {
      if ((await store.read(tip)) === null) {
        // The commit of last time may be the one that is missing, if its file was lost
        await fetchCommit(tip, state.commit === tip ? null : state.commit);
      }
      try {
        read = await readTree(tip);
      } catch (error) {
        if (!(error instanceof MissingObjectError)) {
          throw error;
        }
        // A tree that should be here is not. Ask for everything again.
        await fetchCommit(tip, null);
        read = await readTree(tip);
      }
      await fs.write(flatPath, encode(JSON.stringify({ commit: tip, root: read.root, entries: Object.fromEntries(read.entries), trees: [...read.trees] })));
    }
    there = read.entries;
    knownTrees = read.trees;
    thereRoot = read.root;
  }

  // --- What the vault holds now ---------------------------------------------
  noteSpelling(base.keys());
  noteSpelling(there.keys());
  // A `.gitignore` of the remote that this sync is about to put into the vault
  // counts in this sync already, as it would after a pull with git. Without
  // that, a vault that meets a repository for the first time would send what
  // the repository leaves out on purpose. One whose changes here are dropped
  // counts as the remote has it, too.
  // So does a `.gitattributes`, for what it wants encrypted: what one that is
  // about to come wants encrypted is not sent as it is.
  /** The text of such a file, by its path */
  const rulesToCome = new Map<string, string>();
  /** The `.gitattributes` among them that are changed here as well: both versions count */
  const besideOurs = new Set<string>();
  {
    const wants = new Map<string, string[]>();
    for (const [path, t] of there) {
      const name = path.slice(path.lastIndexOf("/") + 1);
      if ((name !== ".gitignore" && name !== ATTRIBUTES) || !isFile(t) || excluded(path, false)) {
        continue;
      }
      const b = base.get(path);
      const theirsCounts = first || drops(path);
      if (!theirsCounts && same(t, b)) {
        // The remote left it as it was: the one of the vault counts, changed or not
        continue;
      }
      const data = await fs.read(path);
      const oid = data === null ? null : await objectId({ type: "blob", data });
      // The same on both sides, or changed here as well: what comes out of the two is not known yet
      if (oid === t.oid) {
        continue;
      }
      if (!theirsCounts && oid !== null && oid !== b?.oid) {
        if (name !== ATTRIBUTES) {
          continue;
        }
        besideOurs.add(path);
      }
      wants.set(t.oid, [...(wants.get(t.oid) ?? []), path]);
    }
    if (wants.size > 0) {
      for (const [oid, data] of await fetchContents(options, wants.keys())) {
        for (const path of wants.get(oid) ?? []) {
          rulesToCome.set(path, decode(data));
        }
      }
    }
  }

  /** The sizes of contents that the remote holds, by their ids, as far as they were asked for and told */
  const knownSizes = new Map<string, number>();
  let hostAsked = false;
  /** Null until the server was asked whether it tells sizes */
  let serverTells: boolean | null = null;
  const askedFor = new Set<string>();
  /**
   * Asks for the sizes of contents of the remote, where they are not known
   * yet. The host is asked for all of them at once, in its own way. A server
   * is asked as git asks, which few servers answer.
   */
  const sizesFor = async (oids: string[]): Promise<Map<string, number>> => {
    if (options.sizes !== undefined) {
      if (!hostAsked) {
        hostAsked = true;
        if (thereRoot !== null) {
          for (const [oid, size] of await options.sizes(thereRoot)) {
            knownSizes.set(oid, size);
          }
        }
      }
      return knownSizes;
    }
    const missing = oids.filter((oid) => !askedFor.has(oid));
    if (missing.length > 0 && serverTells !== false) {
      try {
        serverTells ??= (await capabilities(http, remote)).has("object-info");
        if (serverTells) {
          for (const [oid, size] of await objectSizes(http, remote, missing)) {
            knownSizes.set(oid, size);
          }
        }
      } catch (error) {
        if (!(error instanceof RemoteError)) {
          throw error;
        }
        serverTells = false;
      }
      for (const oid of missing) {
        askedFor.add(oid);
      }
    }
    return knownSizes;
  };

  /**
   * Sees whether the key is the one of the repository, by a file that it is to
   * open there. Looked at again when the remote changed one of them: what this
   * device encrypts with another key, no other device can read. Where nothing
   * is encrypted yet there is nothing to hold it against, so the first file
   * is encrypted on a computer.
   */
  const checkKey = async (): Promise<void> => {
    const { key } = seals;
    if (key === null) {
      trust(false);
      return;
    }
    const sealed = [...there].filter(([path, entry]) => isFile(entry) && !excluded(path, false) && seals.keyNameOf(path) === key.name);
    const isNews = ([path, entry]: [string, Entry]): boolean => !same(entry, base.get(path));
    if (seals.fits && !sealed.some(isNews)) {
      return;
    }
    // What is new first
    const oids = [...new Set([...sealed.filter(isNews), ...sealed].map(([, { oid }]) => oid))];
    const sizes = await sizesFor(oids);
    const small = oids.filter((oid) => (sizes.get(oid) ?? 0) <= maxFileBytes);
    for (const batch of batches(small, (oid) => sizes.get(oid) ?? SMALL_BYTES, options.batchBytes)) {
      const held = [...(await fetchContents(options, batch)).values()].filter(isSealed);
      for (const data of held) {
        try {
          await key.open(data);
          trust(true);
          return;
        } catch (error) {
          if (!(error instanceof SealError)) {
            throw error;
          }
        }
      }
      if (held.length > 0) {
        log("the key for encrypted files opens none of those of the repository");
        trust(false);
        return;
      }
    }
    // A key that opened them before stays the one, though a computer encrypts them no more
    trust(seals.fits);
  };
  /** True for a file that is encrypted and cannot be read or written here. A link that has the name of one is none, and is left as it is too. */
  const isLocked = (path: string): boolean =>
    seals.isLocked(path) || (seals.keyNameOf(path) !== null && [base, there].some((files) => files.get(path)?.mode === MODE_LINK));

  /** Files that are not sent for their size, on a computer */
  const stay = (...paths: string[]): void => {
    result.refused.push(...paths);
    result.refusedWhy = refused?.said;
  };
  /** A file that the remote has, and whose version here is too large to be sent */
  const stayAsThere = (path: string): void => {
    if (leaveLarge) {
      stay(path);
    } else {
      result.tooLargeChanged.push(path);
    }
  };

  const here = new Map<string, Entry>();
  const stats = new Map<string, FileStat>();
  /**
   * The id of what a file held when its size and time were taken. They are
   * noted for the next sync only if that is what was agreed on: a change that
   * could not be sent must not look like no change the next time.
   */
  const seenAs = new Map<string, string>();
  /** The files that the vault holds, whatever is to become of them */
  const present = new Set<string>();
  /**
   * Files above the limit that are new by their name, and that are taken for
   * a tracked file that got another name: one that is gone and had the same
   * size to the byte. Such a file is too large to read and see what it holds.
   */
  const moved = new Map<string, Entry>();
  /**
   * Files above the limit that the remote has otherwise under the same name,
   * and that were never agreed on. `sizeKnown` is true if the size of the one
   * of the remote is known, so that it can be taken piece by piece. `stat` is
   * the size and time of the one of the vault, as the scan found them.
   */
  const largeOther = new Map<string, { sizeKnown: boolean; stat: FileStat }>();
  /** New files above the limit whose changes are dropped, so that they are removed, with their size and time */
  const dropLarge = new Map<string, FileStat>();
  /** True if the paths of files that are too large were added to the `.gitignore` of the remote, and not to one of the vault */
  let addedToTheirs = false;
  {
    // What was found while the remote answered holds, unless the remote has a say in what is found
    let looked: Looked;
    if (early !== null && rulesToCome.size === 0 && state === stateAtFirst) {
      looked = await early;
    } else {
      await early?.catch(() => undefined);
      looked = await look(rulesToCome, base, state);
    }
    await loadSeals();
    trustAsBefore();
    for (const [path, text] of rulesToCome) {
      if (path.endsWith(ATTRIBUTES)) {
        seals.add(path, text, besideOurs.has(path));
      }
    }
    await checkKey();
    let { gitignore } = looked;
    const { seen, scanned } = looked;
    // What is encrypted and cannot be read here is not looked into
    const found = looked.found.filter((path) => !isLocked(path));
    result.locked = looked.found.filter((path) => isLocked(path) && !base.has(path) && !there.has(path));
    for (const [path, { oid }] of base) {
      const before = state.stat[path];
      if (before !== undefined && state.racy?.[path] !== true && isLocked(path)) {
        // Stays noted: once there is a key, it is seen whether the file changed since
        stats.set(path, before);
        seenAs.set(path, oid);
      }
    }

    const tooLarge: string[] = [];
    /** Tracked files that the vault does not hold any more, by the size that they had */
    const gone = new Map<number, string[]>();
    for (const path of base.keys()) {
      const before = state.stat[path];
      if (!seen.has(path) && before !== undefined) {
        gone.set(before.size, [...(gone.get(before.size) ?? []), path]);
      }
    }
    /** Files above the limit that were never agreed on, and that the remote has a file for under the same name */
    const largeOnBoth: string[] = [];
    for (const path of found) {
      const stat = scanned.get(path);
      if (stat !== undefined && stat.size > sendBytes && !base.has(path)) {
        // A file that is to go is not taken for one that got another name: that would remove the one that is gone from the remote
        const was = drops(path) ? undefined : gone.get(stat.size)?.shift();
        if (was !== undefined) {
          moved.set(path, base.get(was)!);
        } else if (there.has(path) && isFile(there.get(path)!)) {
          largeOnBoth.push(path);
        } else if (drops(path)) {
          dropLarge.set(path, stat);
        } else {
          tooLarge.push(path);
        }
      }
    }
    if (largeOnBoth.length > 0) {
      // Too large to read and see what it holds, as a file that got another name is. If it has,
      // to the byte, the size of the file of the remote, it is taken for that file. It is no new
      // file in any case, and is not written into `.gitignore`: the repository tracks it.
      const sizes = await sizesFor(largeOnBoth.map((path) => there.get(path)!.oid));
      for (const path of largeOnBoth) {
        const theirs = there.get(path)!;
        if (sizes.get(theirs.oid) === scanned.get(path)!.size) {
          moved.set(path, theirs);
        } else {
          largeOther.set(path, { sizeKnown: sizes.has(theirs.oid), stat: scanned.get(path)! });
        }
      }
    }
    if (tooLarge.length > 0 && leaveLarge) {
      stay(...tooLarge);
    } else if (tooLarge.length > 0) {
      gitignore = addToBlock(gitignore, tooLarge);
      await fs.write(".gitignore", encode(gitignore));
      noteWritten(".gitignore");
      addedToTheirs = rulesToCome.has(".gitignore");
      result.tooLargeIgnored = tooLarge;
      if (!seen.has(".gitignore")) {
        found.push(".gitignore");
      }
      // What the scan found of it holds no more
      const written = await fs.stat(".gitignore");
      if (written === null) {
        scanned.delete(".gitignore");
      } else {
        scanned.set(".gitignore", written);
      }
      log(`${tooLarge.length} file(s) are too large to send and were written into .gitignore`);
    }
    const skip = new Set([...tooLarge, ...dropLarge.keys(), ...largeOther.keys()]);

    /** What each of them holds, or null for one that is gone by now */
    const held = new Map<string, Entry | null>();
    const read = async (path: string): Promise<void> => {
      const agreed = base.get(path);
      const now = await readHere(path, knownOf(path));
      if (now === null) {
        held.set(path, null);
        return;
      }
      let mode = MODE_FILE;
      if (now.link) {
        mode = MODE_LINK;
      } else if (agreed !== undefined && isFile(agreed)) {
        // Whether a file may be run is not known here, so it stays as the repository has it
        mode = agreed.mode;
      } else if (agreed?.mode === MODE_LINK && !(await fs.links?.canMake())) {
        // A link is a file here that holds where it points
        mode = agreed.oid === now.oid ? MODE_LINK : modeOfLinkFile(now.data);
      }
      held.set(path, { oid: now.oid, mode });
    };
    const asItWas = (path: string, stat: FileStat): boolean =>
      base.has(path) && asNoted(state, path, stat, sendBytes) && (seals.keyNameOf(path) === null || state.sealed?.[path] !== undefined || stat.size > sendBytes);
    // The files that have to be read to know what they hold: new ones, and ones that are not as they were
    const unread = found.filter((path) => {
      const stat = scanned.get(path);
      return stat !== undefined && !skip.has(path) && !moved.has(path) && stat.size <= sendBytes && !asItWas(path, stat);
    });
    await readAll(unread, scanned, read);

    for (const path of found) {
      if (skip.has(path)) {
        continue;
      }
      const stat = scanned.get(path);
      if (stat === undefined) {
        continue;
      }
      present.add(path);
      const known = moved.get(path);
      if (known !== undefined) {
        here.set(path, known);
        stats.set(path, stat);
        seenAs.set(path, known.oid);
        continue;
      }
      const agreed = base.get(path);
      if (agreed !== undefined && asItWas(path, stat)) {
        here.set(path, agreed);
      } else if (stat.size > sendBytes && drops(path)) {
        // Changed here, and too large to read: what it holds is not known, and gives way all the same
        here.set(path, { oid: "", mode: agreed!.mode });
      } else if (stat.size > sendBytes) {
        // Tracked, changed, and too large to read and send: the remote keeps its version
        // The size and time of what was agreed on stay noted, so that every sync says so again
        here.set(path, agreed!);
        const before = state.stat[path];
        if (before !== undefined) {
          stats.set(path, before);
          seenAs.set(path, agreed!.oid);
        }
        stayAsThere(path);
        continue;
      } else {
        const entry = held.get(path) ?? null;
        if (entry === null) {
          continue;
        }
        here.set(path, entry);
      }
      stats.set(path, stat);
      seenAs.set(path, here.get(path)!.oid);
    }
    // What is tracked but not in the vault on purpose counts as unchanged
    for (const [path, entry] of base) {
      if (!here.has(path) && (state.absent[path] === true || !inVault(entry))) {
        here.set(path, entry);
      }
    }
  }

  // --- What a sync that was cut off left behind ------------------------------
  // A sync notes what it is about to write into the vault before it writes
  // the first of it. If it is stopped before it notes what was agreed on, the
  // files that it wrote have a new time, and hold something else than was
  // agreed on: they look like changes of this device, and are none. The next
  // sync knows them by what was noted. A file that holds, to the byte, what
  // was to be written is as the remote had it then, and counts as agreed on.
  /** What a sync is about to write into the vault and has not written yet, by its path */
  const taking = new Map(Object.entries(state.taking ?? {}));
  /** Files that hold what a sync that was cut off put there */
  const takenBefore: string[] = [];
  for (const [path, entry] of taking) {
    const h = here.get(path);
    if (h === undefined || !present.has(path) || same(h, base.get(path))) {
      continue;
    }
    // Whether a file may be run is not known here, and a link can be a file that holds where it points: the remote is right
    if (h.oid === entry.oid && (h.mode === entry.mode || h.mode !== MODE_LINK)) {
      base.set(path, entry);
      here.set(path, entry);
      takenBefore.push(path);
    }
  }
  for (const path of takenBefore) {
    taking.delete(path);
  }
  if (takenBefore.length > 0) {
    log(`${takenBefore.length} file(s) hold what a sync that was cut off put there`);
  }

  // --- Compare, path by path ------------------------------------------------
  const agreed = new Map(base);
  const absent = new Set(Object.keys(state.absent));
  /** The sizes of the files that were left out of the vault for their size */
  const large = new Map(Object.entries(state.large ?? {}));
  for (const path of takenBefore) {
    // In the vault now, whatever kept it out before
    absent.delete(path);
    large.delete(path);
  }
  /**
   * Files that an earlier sync left out of the vault, and that this one looks
   * at again: the limit may have been raised since, or the file that had the
   * name may be gone. One that is left out again is not told about again.
   */
  const again = new Set<string>();
  /** The tree of the commit that this sync leaves on the remote */
  const target = new Map(there);
  /** `from` is where the remote has the content, when that is not `path` */
  const downloads: { path: string; entry: Entry; from?: string }[] = [];
  /** The commit that `there` was read from */
  const thereCommit = tip;
  const uploads: string[] = [];
  const removeHere: string[] = [];
  /** Files that are gone from the vault, and that the commit of this sync takes out of the remote */
  const removeThere: string[] = [];
  const paths = new Set([...base.keys(), ...here.keys(), ...there.keys()]);
  /** A file that both sides changed: what was agreed on, what the vault holds, and what the remote holds */
  type Both = { path: string; b: Entry; h: Entry; t: Entry };
  /** Files that both sides changed, and that may be texts that can be put together */
  const bothChanged: Both[] = [];
  /**
   * Files that both sides changed and that cannot be put together, with the
   * version of the remote. Where there is one, the sync stops before it
   * writes or sends anything.
   */
  const conflicts = new Map<string, Entry>();
  /** Files that differ at a first sync. The version of the remote takes their place. */
  const replaced = new Set<string>();
  /** Files whose changes on this device give way to the remote (`dropLocal`) */
  const dropped = new Set<string>();
  const mergingBefore = new Map(Object.entries(state.merging ?? {}));
  /** True for a file that a sync that was cut off was about to write, and that holds something else than what was to come */
  const mayBeCutOff = (path: string, h: Entry): boolean => taking.has(path) || mergingBefore.get(path)?.includes(h.oid) === false;
  /** True if a file is no longer what the scan saw. Such a file is left for the next sync. */
  const changedSinceScan = async (path: string): Promise<boolean> => {
    await options.flush?.(path);
    const seen = stats.get(path);
    const stat = await fs.stat(path);
    if (seen === undefined || stat === null) {
      return (seen === undefined) !== (stat === null);
    }
    return seen.size !== stat.size || seen.mtime !== stat.mtime;
  };
  for (const path of paths) {
    if (excluded(path, false)) {
      // Never synced: whatever the remote has under this name stays there, and is not taken
      continue;
    }
    if (isLocked(path)) {
      result.locked.push(path);
      continue;
    }
    if (path === ".gitignore" && addedToTheirs) {
      // What the vault holds of it is the one of the remote, with the files that are too large added
      uploads.push(path);
      continue;
    }
    const tooLargeHere = largeOther.get(path);
    if (tooLargeHere !== undefined) {
      const theirs = there.get(path);
      if ((first || drops(path)) && tooLargeHere.sizeKnown && theirs !== undefined) {
        // Never synced with this remote, or the changes of this device are dropped: the remote is right
        downloads.push({ path, entry: theirs });
        (first ? replaced : dropped).add(path);
        // So that it is seen afterwards if the file changed while the sync ran
        stats.set(path, tooLargeHere.stat);
      } else {
        // Too large to send, and not to be taken without knowing how large it is: both stay as they are
        stayAsThere(path);
      }
      continue;
    }
    const b = base.get(path);
    let h = here.get(path);
    const t = there.get(path);
    if (b === undefined && h !== undefined && t !== undefined && h.oid === t.oid && h.mode === MODE_FILE) {
      // A file that was never agreed on holds what the remote has, and the remote says more about it:
      // that it may be run, or that it is a link. The device does not know such things. The remote is right.
      h = t;
      here.set(path, t);
    }
    if (asInRepository.has(path) && t !== undefined && isFile(t)) {
      downloads.push({ path, entry: t });
      if (!same(h, t) && !same(h, b)) {
        replaced.add(path);
      }
      continue;
    }
    if (drops(path) && !same(h, b) && !same(h, t)) {
      // What this device changed, made or removed gives way: the vault holds what the remote holds
      if (t === undefined ? options.keepHere?.(path) === true : !inVault(t)) {
        // Neither sent nor removed. So is a file where the remote has a repository inside the repository.
        continue;
      }
      if (t === undefined) {
        removeHere.push(path);
      } else {
        downloads.push({ path, entry: t });
      }
      dropped.add(path);
      continue;
    }
    if (same(h, b)) {
      if (!same(t, b)) {
        if (t === undefined) {
          removeHere.push(path);
        } else {
          downloads.push({ path, entry: t });
        }
      } else if (t !== undefined && inVault(t) && absent.has(path) && !present.has(path)) {
        // Left out before. A file that was too large is asked for only if the limit lets it in now.
        const size = large.get(path);
        if (size === undefined || size <= options.maxFileBytes) {
          downloads.push({ path, entry: t });
          again.add(path);
        }
      }
    } else if (same(t, b)) {
      if (h === undefined) {
        target.delete(path);
        removeThere.push(path);
      } else if (t !== undefined && inVault(t) && absent.has(path)) {
        // A new file under the name of one that was left out of the vault, and that this device never held
        conflicts.set(path, t);
      } else {
        uploads.push(path);
      }
    } else if (same(h, t)) {
      // Both sides made the same change
      if (h === undefined) {
        agreed.delete(path);
      } else {
        agreed.set(path, h);
      }
    } else if (h === undefined) {
      // Removed here, changed there: the change wins
      downloads.push({ path, entry: t! });
    } else if (t === undefined) {
      // Changed here, removed there: the change wins
      uploads.push(path);
    } else if (!inVault(t)) {
      // A repository inside the repository, where the vault has a file: neither gives way
    } else if (b === undefined && first) {
      // Never synced with this remote: the remote is right
      downloads.push({ path, entry: t });
      replaced.add(path);
    } else if (options.mergeText !== false && b !== undefined && isFile(b) && isFile(h) && isFile(t) && !mayBeCutOff(path, h)) {
      // Of a file that was cut off as it was written, what is missing would look like lines taken away
      bothChanged.push({ path, b, h, t });
    } else {
      conflicts.set(path, t);
    }
  }
  for (const [path, stat] of dropLarge) {
    removeHere.push(path);
    dropped.add(path);
    stats.set(path, stat);
  }

  // --- A text that both sides changed ----------------------------------------
  // As git does it: what the two sides changed in different places of a text
  // is put together, line by line. The device keeps no contents of what was
  // agreed on, so the remote is asked for the texts as they were, and for its
  // own versions of them, a few texts with one request. Where that does not
  // work out, the file is a conflict. Every such text is put together before
  // anything is written, so that a conflict leaves all as it is.
  /** What both sides made of a text, put together, and what the file of the vault holds, to be put back where writing fails */
  type Made = { raw: Uint8Array; both: Uint8Array };
  /** What the remote holds of contents, by their ids. Null where it does not give one of them. */
  const fetchTexts = async (wants: string[]): Promise<Map<string, Uint8Array> | null> => {
    try {
      return await fetchContents(options, wants);
    } catch (error) {
      // A remote that no longer has the text as it was, after its history was rewritten
      if (!(error instanceof RemoteError) || error instanceof RejectedError) {
        throw error;
      }
      return null;
    }
  };
  /** What the vault is to hold for a file of the remote. Undefined where there is nothing, or nothing that can be decrypted. */
  const openHere = async (path: string, data: Uint8Array | undefined): Promise<Uint8Array | undefined> => {
    try {
      return data === undefined ? undefined : await seals.open(path, data);
    } catch (error) {
      if (!(error instanceof SealError)) {
        throw error;
      }
      log(error.message);
      return undefined;
    }
  };
  /**
   * Puts together what both sides made of texts, with one request for what
   * the remote holds of all of them. Null for one where that cannot be done:
   * too large for one request, no text, or changed in the same places on
   * both sides. "busy" for a file that is not as the scan saw it any more.
   */
  const putTogether = async (texts: Both[]): Promise<Map<string, Made | "busy" | null>> => {
    const out = new Map<string, Made | "busy" | null>();
    const ready: { text: Both; raw: Uint8Array; ours: Uint8Array }[] = [];
    for (const text of texts) {
      const stat = stats.get(text.path);
      const raw = stat === undefined || stat.size > (leaveLarge ? maxFileBytes : options.batchBytes) ? null : await fs.read(text.path);
      if (raw === null || !isText(raw, options.merge !== undefined)) {
        out.set(text.path, null);
        continue;
      }
      // What this device made of it, as it is sent
      const { text: ours, oid } = await asSent(text.path, raw, knownOf(text.path));
      if (oid === text.h.oid) {
        ready.push({ text, raw, ours });
      } else {
        out.set(text.path, "busy");
      }
    }
    const all = ready.length === 0 ? null : await fetchTexts(ready.flatMap(({ text }) => [text.b.oid, text.t.oid]));
    for (const { text, raw, ours } of ready) {
      // Where the remote does not give one of them, each is asked for by itself
      const held = all ?? (ready.length > 1 ? await fetchTexts([text.b.oid, text.t.oid]) : null);
      const there = held?.get(text.t.oid);
      if (there !== undefined && !isSealed(there)) {
        // It is not encrypted there any more, so only a `.gitattributes` that still says so counts
        seals.kept.delete(text.path);
      }
      const [was, theirs] = await Promise.all([text.b, text.t].map(({ oid }) => openHere(text.path, held?.get(oid))));
      const both = was === undefined || theirs === undefined ? null : ((await (options.merge ?? merge3)(was, ours, theirs)) ?? (text.path === ".gitignore" ? mergeIgnore(was, ours, theirs) : null));
      out.set(text.path, both === null ? null : { raw, both });
    }
    return out;
  };
  /**
   * The texts that are put together, by their path, with what came of them.
   * Null for one that is put together again when it is written: no more than
   * a batch is kept in mind until then.
   */
  const merging = new Map<string, Made | null>();
  /** For each of them, the id of what the file holds, and of what is to come */
  const mergedIds = new Map<string, string[]>();
  {
    let held = 0;
    // A few texts at a time, by their size here: what the remote holds of them is about as large again, twice
    for (const batch of batches(bothChanged, ({ path }) => 3 * (stats.get(path)?.size ?? 0), options.batchBytes)) {
      for (const [path, made] of await putTogether(batch)) {
        if (made === "busy") {
          result.busy.push(path);
        } else if (made === null) {
          conflicts.set(path, there.get(path)!);
        } else {
          mergedIds.set(path, [here.get(path)!.oid, (await asSent(path, made.both, knownOf(path))).oid]);
          const size = made.raw.length + made.both.length;
          const fits = held + size <= options.batchBytes;
          held += fits ? size : 0;
          merging.set(path, fits ? made : null);
        }
      }
    }
  }

  // --- Files that wait for a person ------------------------------------------
  // A file that both sides changed and that cannot be put together stops the
  // sync here, before anything is written or sent: what a person says it is
  // to hold decides, and the rest waits with it. It is noted with the version
  // of the remote, and every sync stops at it until it is settled (`resolve`).
  if (conflicts.size > 0) {
    // So that a person who takes the version of the remote is not sent more than this device takes
    let sizes = new Map<string, number>();
    try {
      sizes = await sizesFor([...conflicts.values()].map((t) => t.oid));
    } catch (error) {
      log(`the sizes of the versions of the remote are not known (${error instanceof Error ? error.message : String(error)})`);
    }
    const waiting: Record<string, Waiting> = {};
    for (const path of [...conflicts.keys()].sort()) {
      const t = conflicts.get(path)!;
      // There is a version of the remote, so the remote is at a commit
      waiting[path] = { oid: t.oid, mode: t.mode, size: sizes.get(t.oid) ?? null, commit: thereCommit! };
    }
    const next: State = { ...state, conflicts: waiting };
    if (lost) {
      next.rejoin = true;
    }
    await fs.write(statePath, encode(JSON.stringify(next)));
    result.conflicts = Object.keys(waiting);
    result.busy = [];
    result.commit = state.commit;
    log(`${conflicts.size} file(s) changed on both sides could not be put together: nothing was synced`);
    return;
  }

  if (options.confirm !== undefined) {
    const plan: Plan = {
      first: first || lost,
      tracked: base.size,
      take: downloads.filter((item) => !dropped.has(item.path)).length,
      send: uploads.length,
      removeHere: removeHere.filter((path) => !absent.has(path) && !dropped.has(path)),
      removeThere: [...removeThere],
      replace: [...replaced],
      drop: [...dropped],
      bothChanged: [...merging.keys()],
      links: becameLinks(here, base, (path) => present.has(path) && !dropped.has(path)),
    };
    if (!(await options.confirm(plan))) {
      throw new CancelledError();
    }
  }
  if (options.beforeWrite !== undefined) {
    const touching = new Set([...downloads.map((item) => item.path), ...removeHere.filter((path) => !absent.has(path)), ...merging.keys()]);
    if (touching.size > 0) {
      await options.beforeWrite([...touching]);
    }
  }

  // --- Write what was put together -------------------------------------------
  // Noted first, as what is taken is. If the sync is stopped as it writes one of them, the next one
  // does not take what is missing of it for a change of this device.
  if (merging.size > 0) {
    savedText = JSON.stringify({ ...state, merging: Object.fromEntries(mergedIds) } satisfies State);
    await fs.write(statePath, encode(savedText));
  }
  for (const { path, b, h, t } of bothChanged) {
    if (!merging.has(path)) {
      continue;
    }
    const made = merging.get(path) ?? (await putTogether([{ path, b, h, t }])).get(path);
    if (made === undefined || made === null || made === "busy") {
      // Changed since it was put together, or the remote does not give the text as it was any more
      result.busy.push(path);
      continue;
    }
    const { raw, both } = made;
    const entry: Entry = { oid: await objectId({ type: "blob", data: await seals.close(path, both) }), mode: h.mode !== b.mode ? h.mode : t.mode };
    if (await changedSinceScan(path)) {
      result.busy.push(path);
      continue;
    }
    if (entry.oid !== h.oid) {
      try {
        await fs.write(path, both);
      } catch (error) {
        // The text of this device is nowhere else. It is put back before the sync stops.
        await fs.write(path, raw);
        throw error;
      }
      const written = await fs.stat(path);
      if (written !== null) {
        stats.set(path, written);
      }
    }
    here.set(path, entry);
    seenAs.set(path, entry.oid);
    if (same(entry, t)) {
      // What this side changed, the remote changed too, and more
      agreed.set(path, entry);
    } else {
      uploads.push(path);
    }
    result.merged.push(path);
  }

  // --- A name that is a file on one side and a folder on the other ----------
  // Neither a vault nor a commit can hold both. What the vault holds keeps its
  // name, and what the remote has goes beside it under another name: a folder
  // of the vault with all that it holds is not moved out of the way.
  {
    const removing = new Set(removeHere);
    const isHere = (path: string): boolean => present.has(path) && !removing.has(path);
    const names = new Set([...target.keys(), ...uploads]);
    const folders = foldersOf(names);
    const taken = (path: string): boolean => paths.has(path) || names.has(path) || folders.has(path);
    /** Gives what the remote has at `from` the name `to`: in the commit, and where it is taken to */
    const move = (from: string, to: string): void => {
      const entry = target.get(from);
      if (entry === undefined) {
        return;
      }
      if (seals.keyNameOf(from) !== seals.keyNameOf(to)) {
        throw new Error(strayCopy(from, to));
      }
      target.delete(from);
      target.set(to, entry);
      names.add(to);
      const download = downloads.find((item) => item.path === from);
      if (download !== undefined) {
        download.from = download.from ?? from;
        download.path = to;
      } else {
        // Tracked but not in the vault. Only its name changes.
        agreed.delete(from);
        agreed.set(to, entry);
        if (absent.delete(from)) {
          absent.add(to);
          const size = large.get(from);
          if (size !== undefined) {
            large.set(to, size);
          }
        }
      }
      result.clashes.push({ path: from, copy: to });
    };
    for (const file of [...names].filter((name) => folders.has(name)).sort()) {
      if (isHere(file)) {
        // A file here and a folder there: the folder of the remote gets the other name
        const copy = conflictPath(file, now, taken);
        for (const inside of [...target.keys()]) {
          if (inside.startsWith(`${file}/`) && !isHere(inside)) {
            move(inside, copy + inside.slice(file.length));
          }
        }
      } else {
        // A folder here and a file there
        move(file, conflictPath(file, now, taken));
      }
    }
  }

  /** True once the sync has done all that it set out to do */
  let ended = false;
  /** The commit that this device sent last in this sync, with the files that it holds, or null if it sent none */
  let sentTree: Flat | null = null;
  const saveState = async (): Promise<void> => {
    const next: State = {
      version: 1,
      url: remote.url,
      branch,
      commit: tip,
      tree: Object.fromEntries(agreed),
      stat: {},
      absent: {},
      large: {},
      racy: {},
    };
    // A file that changed this shortly before now can change again without its time moving on
    const racyAfter = Date.now() - RACY_MS;
    for (const path of agreed.keys()) {
      const stat = stats.get(path);
      if (absent.has(path)) {
        next.absent[path] = true;
        const size = large.get(path);
        if (size !== undefined) {
          next.large![path] = size;
        }
      } else if (stat !== undefined && seenAs.get(path) === agreed.get(path)!.oid) {
        next.stat[path] = stat;
        if (stat.mtime > racyAfter) {
          next.racy![path] = true;
        }
      }
    }
    if (first && !ended) {
      next.joining = true;
    }
    if (refused !== undefined) {
      next.refused = refused;
    }
    if (state.sealKey !== undefined) {
      next.sealKey = state.sealKey;
    }
    for (const [path, entry] of agreed) {
      const name = sealedIds.get(entry.oid) ?? (same(entry, state.tree[path]) ? state.sealed?.[path] : undefined);
      if (name !== undefined) {
        (next.sealed ??= {})[path] = name;
      }
    }
    // A sync that came to its end has dealt with every file. Until then, what is still to be written stays noted.
    if (!ended && taking.size > 0) {
      next.taking = Object.fromEntries(taking);
    }
    // A sync that found nothing to do leaves what was agreed on as it is, and the file with it
    const text = JSON.stringify(next);
    if (savedText !== text) {
      await fs.write(statePath, encode(text));
      savedText = text;
    }
  };

  try {
    if (merging.size > 0) {
      // All of them are written. What a person changes in one of them from here on is a change like any other.
      await saveState();
    }

    // --- Give what this device changed --------------------------------------
    // Sending comes first. If the sync stops after it, the next one finds the
    // remote ahead and simply takes what is left to take.
    /** The ids of the contents that the remote is known to have */
    const remoteHas = new Set([...there.values()].map((entry) => entry.oid));
    const groups = batches(
      uploads,
      // What the remote has already is not sent, so it does not count
      (path) => (remoteHas.has(here.get(path)?.oid ?? "") ? 0 : (stats.get(path)?.size ?? 0)),
      Math.min(options.batchBytes, refused?.atOnce ?? Infinity),
    );
    // Removals and files that only change their name need a commit even if no content is sent
    if (groups.length === 0 && !sameFiles(target, there)) {
      groups.push([]);
    }

    const who = signature(options.author.name, options.author.email, now);
    let sentSoFar = 0;
    for (const group of groups) {
      progress({ step: "sending", done: sentSoFar, total: uploads.length });
      sentSoFar += group.length;
      const blobs: GitObject[] = [];
      const contents: Sent[] = [];
      const sent: { path: string; entry: Entry; stat: FileStat }[] = [];
      for (const path of group) {
        const stat = await fs.stat(path);
        const known = moved.get(path);
        if (known !== undefined && stat !== null && !(await changedSinceScan(path))) {
          // Too large to read. The remote has what it holds, under the name it had before.
          target.set(path, known);
          sent.push({ path, entry: known, stat });
          continue;
        }
        const now = stat === null ? null : await readHere(path, knownOf(path));
        if (stat === null || now === null || now.raw.length > sendBytes) {
          result.busy.push(path);
          continue;
        }
        const blob: GitObject = { type: "blob", data: now.data };
        const entry = { oid: now.oid, mode: here.get(path)!.mode };
        if (!same(entry, target.get(path))) {
          // What the remote has under another name, as after a file was given a new one, is not sent again
          if (!remoteHas.has(entry.oid)) {
            blobs.push(blob);
            contents.push({ path, oid: entry.oid, size: blob.data.length });
            remoteHas.add(entry.oid);
          }
          target.set(path, entry);
        }
        sent.push({ path, entry, stat });
      }
      const built = await buildTrees(target);
      if (built.root !== thereRoot) {
        const trees = [...built.trees].filter(([oid]) => !knownTrees.has(oid));
        const commit: GitObject = {
          type: "commit",
          data: serializeCommit({
            tree: built.root,
            parents: tip === null ? [] : [tip],
            author: who,
            committer: who,
            message: options.message(now),
          }),
        };
        const commitOid = await objectId(commit);
        const pack = await writePack([...blobs, ...trees.map(([, tree]) => tree), commit], options.apart);
        try {
          await push(http, remote, { ref, oldOid: refTip ?? ZERO_OID, newOid: commitOid, pack });
        } catch (error) {
          const larger = leaveLarge && error instanceof RemoteError ? turnedAway(error.message, contents, remote.url, now.getTime(), refused) : null;
          if (larger === null) {
            throw error;
          }
          // Kept with what was agreed on, and heeded by the next attempt
          refused = larger;
          throw new TooLargeError(larger);
        }

        for (const [oid, tree] of trees) {
          await store.write(tree, oid);
          knownTrees.add(oid);
        }
        await store.write(commit, commitOid);
        tip = commitOid;
        refTip = commitOid;
        thereRoot = built.root;
        sentTree = { commit: commitOid, root: built.root, entries: Object.fromEntries(target), trees: [...built.trees.keys()] };
        log(`sent ${blobs.length} file(s) as ${commitOid.slice(0, 7)}`);
      }
      for (const { path, entry, stat } of sent) {
        agreed.set(path, entry);
        stats.set(path, stat);
        seenAs.set(path, entry.oid);
        absent.delete(path);
        taking.delete(path);
        result.uploaded.push(path);
      }
      // Told once they are gone from the remote, which they are with the first commit that was taken
      for (const path of removeThere) {
        agreed.delete(path);
        absent.delete(path);
        taking.delete(path);
        result.deletedThere.push(path);
      }
      removeThere.length = 0;
    }

    if (sentTree !== null) {
      // The remote is at a commit that this device made. Its files are known, and are noted as if they
      // had been read from its folders, so that the next sync does not read every folder to know them.
      await fs.write(flatPath, encode(JSON.stringify(sentTree)));
    }

    if (refTip === null && tip !== null) {
      // A new branch with nothing to send: it is made all the same, at the commit it starts from
      await push(http, remote, { ref, oldOid: ZERO_OID, newOid: tip, pack: await writePack([]) });
      refTip = tip;
    }

    // --- Take what the remote changed ---------------------------------------
    const removed: string[] = [];
    for (const path of removeHere) {
      if (absent.has(path)) {
        // Never was in the vault. What the vault has under that name, if anything, is another file.
        agreed.delete(path);
        absent.delete(path);
        continue;
      }
      if (await changedSinceScan(path)) {
        result.busy.push(path);
        continue;
      }
      // Where a link pointed that both sides had is in the history. One that only this device had goes where a person can get it back.
      const isKnown = here.get(path)?.mode === MODE_LINK && !dropped.has(path);
      await (fs.discard === undefined || isKnown ? fs.remove(path) : fs.discard(path));
      stats.delete(path);
      agreed.delete(path);
      absent.delete(path);
      (dropped.has(path) ? result.dropped : result.deletedHere).push(path);
      removed.push(path);
    }
    await removeEmptied(fs, removed);

    // What is about to be written is noted first. If the sync is stopped from here on, the next one
    // knows the files that this one wrote, although they are not what was agreed on and have a new time.
    // Not at a first sync, where the remote is right about every file that differs anyway, and not for a
    // file that an earlier sync left out: that one may stay out again, and then nothing is written.
    if (!first) {
      let noted = false;
      for (const { path, entry } of downloads) {
        if (inVault(entry) && !again.has(path)) {
          taking.set(path, entry);
          noted = true;
        }
      }
      if (noted) {
        await saveState();
      }
    }

    if (downloads.length > 0) {
      // Asked for when the first file needs it. A sync that only looks again at files that stay out asks nothing.
      const toTake = [...new Set(downloads.filter(({ entry }) => isFile(entry)).map(({ entry }) => entry.oid))];
      // Asked once for all of them: asked for each file, it would go through all of them for each file
      let sizes: Promise<Map<string, number>> | null = null;
      const sizeOf = async (oid: string): Promise<number | undefined> => (await (sizes ??= sizesFor(toTake))).get(oid);
      /** The paths that wait for the content with an id */
      const wanted = new Map<string, { path: string; entry: Entry; from?: string }[]>();
      /** `tooLarge` is the size of a file that stays out of the vault because of it */
      const settle = (path: string, entry: Entry, isAbsent: boolean, tooLarge?: number): void => {
        agreed.set(path, entry);
        taking.delete(path);
        if (isAbsent) {
          absent.add(path);
          stats.delete(path);
        } else {
          absent.delete(path);
        }
        if (tooLarge === undefined) {
          large.delete(path);
        } else {
          large.set(path, tooLarge);
        }
      };
      /**
       * Does what puts a file into the vault. False if the vault has something in
       * its place that does not give way, such as a file where a folder is to be.
       * A folder with the name of the file that holds no file does give way.
       */
      const put = async (path: string, entry: Entry, write: () => Promise<boolean>): Promise<boolean> => {
        let written: boolean;
        try {
          written = await write();
        } catch {
          await makeWay(fs, path);
          try {
            written = await write();
          } catch {
            // A write that failed can leave a file that is neither the old one nor the new one,
            // and the next sync must not take that for a change of this device. So it goes, and
            // the file counts as left out of the vault: every sync asks for it again.
            try {
              if ((await fs.stat(path)) !== null) {
                await fs.remove(path);
              }
            } catch {
              // Nothing more to be done about it here
            }
            settle(path, entry, true);
            result.busy.push(path);
            return false;
          }
        }
        if (written) {
          noteWritten(path);
        }
        return written;
      };
      /**
       * True if the vault holds the path under another spelling, which may be a
       * file that this sync put there a moment ago. The file is then tracked
       * without being in the vault, and the remote keeps it.
       */
      const clashes = async (path: string, entry: Entry): Promise<boolean> => {
        if (!(await spelledOtherwise(path))) {
          return false;
        }
        // Told when it is news: not for a file that was left out for its name before
        if (!again.has(path) || large.has(path)) {
          result.sameName.push(path);
        }
        settle(path, entry, true);
        return true;
      };
      /**
       * What the vault holds under the name of a file of the remote makes room
       * for it, at a first sync and where changes are dropped. It goes where the app keeps what a person
       * deleted, where the app has such a place for it.
       */
      const makeRoom = async (path: string): Promise<void> => {
        if ((replaced.has(path) || dropped.has(path)) && fs.discard !== undefined && (await fs.stat(path)) !== null) {
          await fs.discard(path);
        }
      };
      /** Notes that a file of the remote is in the vault now. */
      const took = async (path: string, entry: Entry): Promise<void> => {
        const stat = await fs.stat(path);
        if (stat !== null) {
          stats.set(path, stat);
          seenAs.set(path, entry.oid);
        }
        settle(path, entry, false);
        if (dropped.has(path)) {
          result.dropped.push(path);
          return;
        }
        result.downloaded.push(path);
        if (replaced.has(path)) {
          result.replaced.push(path);
        }
      };
      let taken = 0;
      const tookOne = (): void => progress({ step: "taking", done: ++taken, total: downloads.length });
      progress({ step: "taking", done: 0, total: downloads.length });
      for (const { path, entry, from } of downloads) {
        if (!inVault(entry)) {
          tookOne();
          // A repository inside the repository: tracked, but not made in the vault
          settle(path, entry, true);
          continue;
        }
        if (await clashes(path, entry)) {
          continue;
        }
        if (await changedSinceScan(path)) {
          result.busy.push(path);
          continue;
        }
        const size = await sizeOf(entry.oid);
        // A large file comes in pieces, which cannot be decrypted one by one
        const largeBlob = seals.keyNameOf(from ?? path) === null ? options.largeBlob : undefined;
        const whole = size === undefined || size <= maxFileBytes;
        if (size !== undefined && (!whole || (largeBlob !== undefined && size > (options.wholeBytes ?? maxFileBytes)))) {
          const file = { oid: entry.oid, size, commit: thereCommit!, path: from ?? path };
          const busyBefore = result.busy.length;
          if (largeBlob !== undefined) {
            await makeRoom(path);
          }
          if (largeBlob !== undefined && (await put(path, entry, () => largeBlob(file, path)))) {
            await took(path, entry);
            tookOne();
            continue;
          }
          if (!whole || result.busy.length > busyBefore) {
            tookOne();
            if (result.busy.length === busyBefore) {
              if ((await fs.stat(path)) === null) {
                settle(path, entry, true, size);
              }
              // Else the vault holds a file under this name that the one of the remote could not take the
              // place of. It is not left out of the vault, so nothing new is agreed on for it: counted as
              // left out, it would be taken for a change of this device by the next sync, and sent over
              // the version of the remote. Both stay as they are, and every sync says so.
              result.tooLargeThere.push(path);
            }
            continue;
          }
          if ((await fs.stat(path)) === null) {
            // It made room already, and is not taken for one that was changed in the meantime
            stats.delete(path);
          }
        }
        const list = wanted.get(entry.oid);
        if (list === undefined) {
          wanted.set(entry.oid, [{ path, entry, from }]);
        } else {
          list.push({ path, entry, from });
        }
      }

      // A size that the host does not tell is guessed from the files of the same kind that
      // came before, so that a batch still ends somewhere near where it is meant to.
      // The first file of a kind that is rarely text is taken to fill a batch by itself.
      const seen = new Map<string, { bytes: number; count: number }>();
      const kindOf = (oid: string): string => {
        const { path } = wanted.get(oid)![0];
        const name = path.slice(path.lastIndexOf("/") + 1);
        const dot = name.lastIndexOf(".");
        return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
      };
      const guess = (oid: string): number => {
        const kind = kindOf(oid);
        const before = seen.get(kind);
        if (before !== undefined) {
          return Math.max(1, Math.ceil(before.bytes / before.count));
        }
        return TEXT_KINDS.has(kind) ? Math.min(64 * 1024, options.batchBytes) : options.batchBytes;
      };
      let batch: string[] = [];
      let bytes = 0;
      // A file whose size the host does not tell can be more than a phone holds, and ends the app as it
      // comes. So what is asked for without its size is noted until it is in the vault. What was asked
      // for as the app ended is asked for by itself the next time, and not again if that ends it too.
      const gettingPath = `${options.storeDir}/getting.json`;
      const getting = leaveLarge ? {} : await readGetting(fs, gettingPath);
      const noteGetting = async (): Promise<void> => {
        if (Object.keys(getting).length > 0) {
          await fs.write(gettingPath, encode(JSON.stringify(getting)));
        } else {
          await fs.remove(gettingPath);
        }
      };
      const untold = new Set<string>();
      const flush = async (): Promise<void> => {
        const noted = batch.filter((oid) => untold.has(oid));
        for (const oid of noted) {
          getting[oid] = (getting[oid] ?? 0) + 1;
        }
        if (noted.length > 0) {
          await noteGetting();
        }
        try {
          await getBatch();
        } finally {
          for (const oid of noted) {
            delete getting[oid];
          }
          if (noted.length > 0) {
            await noteGetting();
          }
        }
      };
      const getBatch = async (): Promise<void> => {
        if (batch.length === 0) {
          return;
        }
        const contents = await fetchContents(options, batch);
        for (const oid of batch) {
          const data = contents.get(oid);
          if (data === undefined) {
            throw new Error(`fetch: the server did not send ${oid}`);
          }
          const kind = kindOf(oid);
          const before = seen.get(kind) ?? { bytes: 0, count: 0 };
          seen.set(kind, { bytes: before.bytes + data.length, count: before.count + 1 });
          for (const { path, entry, from } of wanted.get(oid)!) {
            tookOne();
            const text = entry.mode === MODE_LINK ? data : await openHere(from ?? path, data);
            if (text === undefined) {
              // What the vault holds stays, and nothing new is agreed on: every sync asks for it again
              taking.delete(path);
              result.damaged.push(path);
              continue;
            }
            if (isSealed(data)) {
              noteSealed(from ?? path, oid);
            }
            // Another file of this sync may have taken the name under another spelling
            if (await clashes(path, entry)) {
              continue;
            }
            // The answer took its time. A file that is there and was changed while it came holds
            // something that nothing else holds: it is left as it is, for the next sync.
            if (stats.has(path) && (await changedSinceScan(path))) {
              result.busy.push(path);
              continue;
            }
            await makeRoom(path);
            const written = await put(path, entry, async () => {
              await writeAs(fs, path, entry.mode, text);
              return true;
            });
            if (!written) {
              continue;
            }
            await took(path, entry);
          }
        }
        batch = [];
        bytes = 0;
      };
      for (const oid of wanted.keys()) {
        const told = await sizeOf(oid);
        const times = getting[oid] ?? 0;
        if (told === undefined && times > 1) {
          for (const { path, entry } of wanted.get(oid)!) {
            tookOne();
            settle(path, entry, true, maxFileBytes + 1);
            result.tooLargeThere.push(path);
          }
          delete getting[oid];
          await noteGetting();
          continue;
        }
        if (told === undefined && !leaveLarge) {
          untold.add(oid);
        }
        const size = told ?? (times > 0 ? options.batchBytes : guess(oid));
        if (batch.length > 0 && bytes + size > options.batchBytes) {
          await flush();
        }
        batch.push(oid);
        bytes += size;
      }
      await flush();
    }
    ended = true;
  } finally {
    await saveState();
    // What the files that this attempt changed held before it and hold now, also where the remote turned
    // away the rest of what it sent: an attempt after it does not tell of what this one did
    const before = (path: string): Entry | null => (Object.hasOwn(state.tree, path) ? state.tree[path] : null);
    for (const path of [...result.downloaded, ...result.uploaded, ...result.merged, ...result.deletedHere, ...result.deletedThere, ...result.dropped]) {
      const was = before(path);
      const now = agreed.get(path) ?? null;
      if (!same(was ?? undefined, now ?? undefined)) {
        result.versions.set(path, {
          before: was,
          beforeSize: was !== null && Object.hasOwn(state.stat, path) ? state.stat[path].size : null,
          after: now,
          afterSize: now === null ? null : (stats.get(path)?.size ?? large.get(path) ?? null),
        });
      }
    }
  }
  result.commit = tip;
}
