import { decode, encode } from "./bytes.ts";
import { type FileStat, folderOf, join, PART } from "./fs.ts";
import { type Verdict, verdict } from "./ignore.ts";
import { objectId } from "./objects.ts";
import { ATTRIBUTES, isSealed, type Seals } from "./seal.ts";
import { type Entry, type State, type SyncOptions } from "./sync.ts";
import { isNote, trimNote } from "./trim.ts";

// The vault as a sync sees it: which files it is about, how their names are
// spelled, and what each of them holds as it is sent. Nothing here writes, and
// nothing asks the remote.
//
// Most phones and computers take "a.md" and "A.md" for the same file, and git
// does not. So a file is in the vault only if the vault spells every name of
// its path as the path does, and what the remote has under another spelling
// of a name of the vault cannot be put beside it.
//
// Some devices also keep "é" as "e" and an accent, and "한" as its three
// parts, whatever the name was written as. There a name of the vault is the
// name that the repository has for it, and a new one has its letters in one
// piece, so that a name does not change by going through such a device.

/**
 * How many things the files of the vault are asked at once. On a phone each
 * answer takes its time whatever is asked, and the answers do not wait for
 * one another.
 */
const AT_ONCE = 8;

/** A file up to this size is read while others are read. A larger one is read alone, so that not much is held at a time. */
export const SMALL_BYTES = 256 * 1024;

/** A path that has `.git` as one of its names, in whatever case, as git itself looks for it */
const DOT_GIT = /(?:^|\/)\.git(?:\/|$)/i;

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
export interface Looked {
  /** The text of the `.gitignore` at the top, or "" if there is none */
  gitignore: string;
  /** The paths of the files that the sync is about */
  found: string[];
  seen: Set<string>;
  /** The size and time of each of them that is there */
  scanned: Map<string, FileStat>;
}

/** What a folder of the vault holds, by the names that the sync calls it */
interface Listed {
  files: Set<string>;
  dirs: Set<string>;
}

/** What a file of the vault holds: `data` is what the repository is to hold, `oid` the id of that, and `text` the same before it is encrypted. */
interface Sent {
  text: Uint8Array;
  data: Uint8Array;
  oid: string;
}

/** What a `.gitignore` says, and the folder that it is in */
interface Level {
  dir: string;
  decide: Verdict;
}

/** @param levels the `.gitignore` files that have a say in the folder of the path, the one of the vault first */
function ignored(levels: Level[], path: string, isDir: boolean): boolean {
  // As in git, the file of the innermost folder that says something decides
  for (let i = levels.length - 1; i >= 0; i--) {
    const { dir, decide } = levels[i];
    const said = decide(dir === "" ? path : path.slice(dir.length + 1), isDir);
    if (said !== undefined) {
      return said;
    }
  }
  return false;
}

/** The vault during one sync. What was asked of it once is not asked again. */
export class VaultView {
  private readonly options: SyncOptions;
  /** What is encrypted in the repository. No file of the vault is read for it before `loadSeals`. */
  readonly seals: Seals;
  /** The ids of contents that are encrypted, as far as this sync read or made them, with the names of their keys */
  readonly sealedIds = new Map<string, string>();
  /**
   * Files that the vault holds encrypted, as the repository does: up to 0.13
   * they came so. Nobody can have written anything into them, so the version
   * of the remote takes their place, as it is.
   */
  readonly asInRepository = new Set<string>();
  /** How the repository spells a path or a folder, by the path with its letters in one piece */
  private readonly spelling = new Map<string, string>();
  private readonly gate = new Gate(AT_ONCE);
  private readonly listings = new Map<string, Listed>();
  /** The folders that are asked about or were, so that each is asked once also when two ask at the same time */
  private readonly listingJobs = new Map<string, Promise<Listed>>();

  constructor(options: SyncOptions, seals: Seals) {
    this.options = options;
    this.seals = seals;
  }

  /** True for what is never synced, whatever `.gitignore` says. */
  excluded(path: string, isDir: boolean): boolean {
    const { storeDir, exclude } = this.options;
    return (
      path === storeDir ||
      path.startsWith(`${storeDir}/`) ||
      // At the top of the vault or in any folder of it: what git keeps there is not a part of what
      // it tracks, and no server takes a commit with such a name in it
      DOT_GIT.test(path) ||
      path.endsWith(PART) ||
      (exclude?.(path, isDir) ?? false)
    );
  }

  /** Notes how the repository spells these paths and the folders above them. */
  noteSpelling(paths: Iterable<string>): void {
    if (this.options.composeNames !== true) {
      return;
    }
    for (const path of paths) {
      for (let at = path; at !== ""; at = folderOf(at)) {
        const composed = at.normalize("NFC");
        if (!this.spelling.has(composed)) {
          this.spelling.set(composed, at);
        }
      }
    }
  }

  /** The name of something in a folder of the vault, as the sync calls it */
  private named(dir: string, name: string): string {
    if (this.options.composeNames !== true) {
      return name;
    }
    const known = this.spelling.get(join(dir, name).normalize("NFC"));
    return known !== undefined && folderOf(known) === dir ? known.slice(dir === "" ? 0 : dir.length + 1) : name.normalize("NFC");
  }

  /** Reads small files a few at once, and then each large one alone. */
  async readAll(paths: string[], stats: Map<string, FileStat>, read: (path: string) => Promise<void>): Promise<void> {
    const isSmall = (path: string): boolean => stats.get(path)!.size <= SMALL_BYTES;
    await Promise.all(paths.filter(isSmall).map((path) => this.gate.run(() => read(path))));
    for (const path of paths.filter((path) => !isSmall(path))) {
      await read(path);
    }
  }

  private listing(dir: string): Promise<Listed> {
    let job = this.listingJobs.get(dir);
    if (job === undefined) {
      job = this.gate
        .run(() => this.options.fs.list(dir))
        .then(({ files, dirs }) => {
          const listed = { files: new Set(files.map((name) => this.named(dir, name))), dirs: new Set(dirs.map((name) => this.named(dir, name))) };
          this.listings.set(dir, listed);
          return listed;
        });
      this.listingJobs.set(dir, job);
    }
    return job;
  }

  /** Notes that the sync made a file, and with it the folders above it. */
  noteWritten(path: string): void {
    const names = path.split("/");
    let dir = "";
    names.forEach((name, i) => {
      const listed = this.listings.get(dir);
      if (listed !== undefined) {
        (i === names.length - 1 ? listed.files : listed.dirs).add(name);
      }
      dir = join(dir, name);
    });
  }

  /** True if the vault holds a file or a folder of the path, but under another spelling. */
  async spelledOtherwise(path: string): Promise<boolean> {
    const names = path.split("/");
    let dir = "";
    for (let i = 0; i < names.length; i++) {
      const isLast = i === names.length - 1;
      const listed = await this.listing(dir);
      const next = join(dir, names[i]);
      if (!(isLast ? listed.files : listed.dirs).has(names[i])) {
        // Not there under this spelling. If the file system finds it all the same, it is there under another.
        return isLast ? (await this.options.fs.stat(next)) !== null : await this.options.fs.isDir(next);
      }
      dir = next;
    }
    return false;
  }

  /** Where a link points, as the repository keeps it, or null for what is not a link or cannot be told from a file. */
  private async linkAt(path: string): Promise<Uint8Array | null> {
    const target = (await this.options.fs.links?.read(path)) ?? null;
    return target === null ? null : encode(target);
  }

  /** Notes that the repository holds this content of a file encrypted, where it does. */
  noteSealed(path: string, oid: string): void {
    const name = this.seals.keyNameOf(path);
    if (name !== null) {
      this.sealedIds.set(oid, name);
    }
  }

  /**
   * What a file of the vault holds as the sync takes it, from what was read
   * of it: a note that holds none of the versions in `known` is a change of
   * this device, and is taken as it is sent, trimmed (`trimNotes`). `data` is
   * what the repository is to hold, `oid` the id of that, and `text` the same
   * before it is encrypted. Not for a link: what is read of it is where it points.
   */
  async asSent(path: string, raw: Uint8Array, known: (string | undefined)[]): Promise<Sent> {
    const isRaw = isSealed(raw) && this.seals.keyNameOf(path) !== null;
    if (isRaw) {
      this.asInRepository.add(path);
    }
    const taken = async (text: Uint8Array): Promise<Sent> => {
      const data = isRaw ? text : await this.seals.close(path, text);
      const oid = await objectId({ type: "blob", data });
      this.noteSealed(path, oid);
      return { text, data, oid };
    };
    const whole = await taken(raw);
    if (this.options.trimNotes !== true || !isNote(path) || isRaw || known.includes(whole.oid)) {
      return whole;
    }
    const trimmed = trimNote(raw);
    return trimmed === null ? whole : taken(trimmed);
  }

  /**
   * Reads a file of the vault as the sync takes it: a link as where it
   * points, anything else as `asSent` takes it. `raw` is what was read, and
   * `data` with `oid` is what is sent. Null for a file that is gone.
   */
  async readHere(
    path: string,
    known: (string | undefined)[],
  ): Promise<{ raw: Uint8Array; data: Uint8Array; oid: string; link: boolean } | null> {
    const link = await this.linkAt(path);
    if (link !== null) {
      return { raw: link, data: link, oid: await objectId({ type: "blob", data: link }), link: true };
    }
    const raw = await this.options.fs.read(path);
    return raw === null ? null : { raw, link: false, ...(await this.asSent(path, raw, known)) };
  }

  /** Reads what the `.gitattributes` say that a look at the vault found */
  loadSeals(): Promise<void> {
    return this.seals.load(this.options.fs, [...this.listings].filter(([, { files }]) => files.has(ATTRIBUTES)).map(([dir]) => join(dir, ATTRIBUTES)));
  }

  /**
   * Finds the files of the vault that the sync is about, and the size and
   * time of each. The folders are asked a few at once. Of the remote this
   * needs nothing but the rules that come from it, so it can start before
   * the remote has answered.
   * @param rules the text of each `.gitignore` that counts in place of the one of the vault, by its path
   * @param base what was agreed on, and `known` what was noted of the files then
   */
  async look(rules: Map<string, string>, base: Map<string, Entry>, known: Pick<State, "stat" | "racy">): Promise<Looked> {
    /** Git does not go where a `.gitignore` points that is a link. Without what it says, files would be sent that nobody meant to send. */
    const rulesOf = async (path: string): Promise<Uint8Array | null> => {
      if ((await this.gate.run(() => this.linkAt(path))) !== null) {
        throw new Error(`${path} is a link, which git does not follow, so it is not known what is to be left out. Nothing was synced. Put a file in its place.`);
      }
      return this.gate.run(() => this.options.fs.read(path));
    };
    const gitignore = rules.get(".gitignore") ?? decode((await rulesOf(".gitignore")) ?? new Uint8Array(0));
    // A folder that is ignored is not gone into, so nothing inside it is brought back
    const walk = async (dir: string, above: Level[]): Promise<string[]> => {
      const listed = await this.listing(dir);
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
        if (!this.excluded(path, false) && (base.has(path) || !ignored(levels, path, false))) {
          files.push(path);
        }
      }
      const inside: Promise<string[]>[] = [];
      for (const name of listed.dirs) {
        const path = join(dir, name);
        if (!this.excluded(path, true) && !ignored(levels, path, true)) {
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
    const unseen = [...base.keys()].filter((path) => !seen.has(path) && !this.excluded(path, false));
    const still = await Promise.all(unseen.map((path) => this.gate.run(() => this.options.fs.stat(path))));
    /** What the disk said a moment ago, so that it is not asked again */
    const asked = new Map<string, FileStat>();
    for (let i = 0; i < unseen.length; i++) {
      const stat = still[i];
      if (stat !== null && !(await this.spelledOtherwise(unseen[i]))) {
        found.push(unseen[i]);
        seen.add(unseen[i]);
        asked.set(unseen[i], stat);
      }
    }
    const sizes = await Promise.all(
      found.map(async (path) => {
        const before = known.stat[path];
        // Where the app has the size and time of its files in mind, a file that is as it was costs no look at the disk
        if (this.options.fs.quickStat !== undefined && before !== undefined && base.has(path) && known.racy?.[path] !== true) {
          const inMind = await this.options.fs.quickStat(path);
          if (inMind !== null && inMind.size === before.size && inMind.mtime === before.mtime) {
            return before;
          }
        }
        return asked.get(path) ?? this.gate.run(() => this.options.fs.stat(path));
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
  }
}
