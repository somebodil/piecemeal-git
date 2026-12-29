import { decode, encode } from "./bytes.ts";
import { followed } from "./config.ts";
import { type Disk, type Seen } from "./disk.ts";
import { folderOf, foldersOf, type Fs, join } from "./fs.ts";
import { type Git, GitError, isAtLeast, parseEntries, parseStatus, type Status } from "./git.ts";
import { escapePattern, mergeIgnore, takeOver } from "./ignore.ts";
import { merge3 } from "./merge.ts";
import { MODE_FILE, MODE_LINK, modeOfLinkFile, objectId } from "./objects.ts";
import { RejectedError } from "./protocol.ts";
import { type Refused, type Sent, stillRefused, TooLargeError, turnedAway } from "./refused.ts";
import { ATTRIBUTES, isSealed, strayCopy } from "./seal.ts";
import {
  batches,
  becameLinks,
  byPath,
  CancelledError,
  type Choice,
  type Conflict,
  conflictPath,
  type Entry,
  inAttempts,
  inVault,
  isFile,
  type LocalChange,
  type LocalChanges,
  PART,
  type Plan,
  removeEmptied,
  same,
  sameFiles,
  type SyncOptions,
  type SyncResult,
} from "./sync.ts";
import { isNote, trimNote } from "./trim.ts";

// The sync on a computer whose vault is a git repository: git does the work,
// in the repository that is there. What the plugin does by itself elsewhere
// would leave that repository behind: its branch would stay where it was, and
// all that came would look to git like changes of the person.
//
// Nothing that git keeps is written by hand. The one thing of our own is a
// folder beside it (`piecemeal-git` in the folder of git), for what a sync has
// to know that was stopped, and for the files that wait to take their place.

export interface RepositoryOptions
  extends Pick<
    SyncOptions,
    "exclude" | "message" | "mergeText" | "dropLocal" | "keepHere" | "onProgress" | "confirm" | "flush" | "beforeWrite" | "now" | "log" | "wait" | "composeNames"
  > {
  git: Git;
  /** The version of the git program */
  version: number[];
  disk: Disk;
  /** The vault, as a whole path with forward slashes */
  dir: string;
  /** The files of the vault as the app has them, for what it is to know of: what goes where a person can get it back, and what a person chose */
  fs: Pick<Fs, "read" | "write" | "discard" | "remove" | "removeDir" | "links">;
  /** The branch that the settings of the plugin name, if they name one */
  branch?: string;
  /** Who the commits are by, where the settings of the plugin say so */
  author: { name: string; email: string };
  /** A token that a person gave, with the address that it is for. Git is given it in place of its own login. */
  login?: { url: string; username: string; password: string };
  /** What ssh is started with, where the environment of the app says so: a line for a shell, which counts before the settings of git, and a program, which counts after them */
  ssh?: { command?: string; program?: string };
  /**
   * What the plugin kept while it synced this vault without git: the folder,
   * and the address of the repository that it was synced with.
   */
  before?: { dir: string; url: string };
}

type Entries = Map<string, Entry>;

/** A file whose version of the last commit is not what the file of the vault was made from. */
interface Base {
  /** What it was made from. Null where there was no such file. */
  base: Entry | null;
  /** What the last commit held of it when this was noted. It holds as long as that is so. */
  at: Entry | null;
  /** The last commit is behind it: a file that is as in that commit was put back by the person */
  ahead?: true;
}

/** What a sync is about to do in the vault after it sent its commit, noted before it sends it. */
interface Moving {
  from: string | null;
  to: string;
  /** What each file that is written, removed or sent is made from while it does not hold what comes */
  was: Record<string, Entry | null>;
  /** What is sent on the way to the last commit, one after the other */
  steps: string[];
  /** What git was told of files that it is not to look at. It forgets that of a file whose version changes. */
  flags: Record<string, Flag>;
}

/** What git was told of a file that it is not to look at */
type Flag = "assume-unchanged" | "skip-worktree";

/** What is kept from one sync to the next. */
interface Kept {
  version: 1;
  bases?: Record<string, Base>;
  moving?: Moving;
  /** The files that wait for a person, with the version of the repository, the commit that it is of, and the last commit of this side then */
  conflicts?: { commit: string; head: string | null; files: Record<string, Entry & { size: number | null }> };
  /** What the server does not take for its size */
  refused?: Refused;
}

/** The filters of git-crypt: the one without a name, and those of keys with one */
const SEALED = /^git-crypt(?:-|$)/;

/** The `.gitattributes` among these files. */
function attributesIn(files: Entries): Entries {
  return new Map([...files].filter(([path]) => path === ATTRIBUTES || path.endsWith(`/${ATTRIBUTES}`)));
}

/** Where the repository stands. */
interface Opened {
  /** The folder that git keeps for this vault, and our own in it */
  gitDir: string;
  place: string;
  /** The branch that is checked out, as `refs/heads/main` */
  ref: string;
  /** Its commit, or null where it has none yet */
  head: string | null;
  shallow: boolean;
  /** True if the disk takes "a.md" and "A.md" for the same file */
  ignoreCase: boolean;
  /** The settings of git, by their names */
  config: Map<string, string>;
}

/** The branch of the server that the vault is synced with. */
interface Upstream {
  /** The name of the remote */
  remote: string;
  branch: string;
  /** Where git notes how far that branch is */
  tracking: string;
}

/** What the vault holds, held against the index. */
interface Scan {
  /** What the index of the person holds */
  index: Entries;
  /** What the vault holds, as git would commit it. A file that stays out of it is as in the index. */
  vault: Entries;
  /** Files that are left as they are, whatever the repository holds of them */
  aside: Set<string>;
  /** Files whose changes give way */
  dropped: Set<string>;
  /** Files that git was told not to look at, with what it was told */
  flags: Map<string, Flag>;
  /** Those of them that the index does not know of any more */
  unflagged: Set<string>;
  /** Files that the index only notes to be added */
  noted: Set<string>;
  /** What is staged, where something else is not */
  staged: string[];
}

/** How often, and how long apart, a job is tried again that another git is in the way of */
const LOCK_WAIT_MS = 500;
const LOCK_ATTEMPTS = 40;
/** How often it is looked whether another program moved the repository while files take their place */
const STEADY_MS = 200;
/**
 * How much is sent at once. A server takes only so much in one go (GitHub 2 GB),
 * and what is cut off is sent again from its start. What is more goes as more commits.
 */
const AT_ONCE_BYTES = 500 * 1024 * 1024;

/** What git leaves in its folder while something waits for a person, and what that is called */
const UNFINISHED: [name: string, what: string][] = [
  ["rebase-merge", "a rebase"],
  ["rebase-apply", "a rebase"],
  ["MERGE_HEAD", "a merge"],
  ["CHERRY_PICK_HEAD", "a cherry-pick"],
  ["REVERT_HEAD", "a revert"],
  ["sequencer", "a cherry-pick or a revert"],
  ["BISECT_LOG", "a bisect"],
];

const MOVED = "Another program changed the repository of this vault while the sync was at work. Nothing is lost: the next sync goes on with it.";

/** Thrown when the repository is not in a state that a sync can go on from. It says what to do, and nothing was changed. */
class NotNowError extends Error {}

/** Thrown when what was sent did not get to the server, with what is said about it. */
class TurnedAwayError extends Error {}

const isLocked = (error: unknown): boolean => error instanceof GitError && /\.lock'?: File exists/i.test(error.said);
/** For git: the commits up to `of`, without the ones that `beside` holds */
const rangeOf = (of: string, beside: string | null): string[] => [of, ...(beside === null ? [] : [`^${beside}`])];
const isInside = (path: string, dirs: string[]): boolean => dirs.some((dir) => path.startsWith(`${dir}/`));

/** Paths as git reads them from its input */
const toLines = (paths: string[]): string => paths.map((path) => `${path}\0`).join("");

/** What `git update-index --index-info` reads to give a file of the index another content, or without one, to take it out. An id has as many digits as `like`. */
const indexLine = (path: string, entry: Entry | null | undefined, like: string): string => (entry ? `${entry.mode} ${entry.oid}` : `0 ${"0".repeat(like.length)}`) + `\t${path}\0`;

/** True for a setting of git that is on, as git reads it */
const isOn = (config: Map<string, string>, name: string): boolean => ["true", "yes", "on", "1"].includes((config.get(name) ?? "").toLowerCase());

/** Listens to what git says of how far a step of it is, in percents. */
function percentOf(step: RegExp, tell: (percent: number) => void): (text: string) => void {
  const line = new RegExp(`${step.source}:\\s+(\\d+)%`, "g");
  return (text) => {
    const last = [...text.matchAll(line)].at(-1);
    if (last !== undefined) {
      tell(Number(last[1]));
    }
  };
}

/** Works through a list, a few at once. */
async function each<T>(items: Iterable<T>, job: (item: T) => Promise<void>): Promise<void> {
  const left = [...items].reverse();
  await Promise.all(
    Array.from({ length: Math.min(16, left.length) }, async () => {
      for (let item = left.pop(); item !== undefined; item = left.pop()) {
        await job(item);
      }
    }),
  );
}

/** Does something to a file of the vault. False where the disk does not let it: it is locked, or another program holds it. */
async function ifAllowed(job: () => Promise<boolean>): Promise<boolean> {
  try {
    return await job();
  } catch (error) {
    if (["EPERM", "EACCES", "EBUSY"].includes((error as { code?: string }).code ?? "")) {
      return false;
    }
    throw error;
  }
}

export class Repository {
  private readonly options: RepositoryOptions;
  private readonly git: Git;
  private readonly disk: Disk;
  private readonly log: (message: string) => void;

  constructor(options: RepositoryOptions) {
    this.options = options;
    this.git = options.git;
    this.disk = options.disk;
    this.log = options.log ?? (() => undefined);
  }

  // --- Where the repository stands --------------------------------------------

  private async wait(ms: number): Promise<void> {
    await (this.options.wait ?? ((time) => new Promise((resolve) => setTimeout(resolve, time))))(ms);
  }

  private at(path: string): string {
    return `${this.options.dir}/${path}`;
  }

  /** Does what another git may be in the way of for a moment. Its lock is waited for, and never removed. */
  private async patiently<T>(job: () => Promise<T>, isInTheWay = isLocked): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await job();
      } catch (error) {
        if (!isInTheWay(error) || attempt === LOCK_ATTEMPTS) {
          throw error;
        }
        await this.wait(LOCK_WAIT_MS);
      }
    }
  }

  /**
   * Finds out where the repository stands.
   * @param toSync true to wait for another git that is at work, and to stop where a sync cannot go on
   */
  private async open(toSync: boolean): Promise<Opened> {
    const { git, disk } = this;
    const [prefix, gitDir, shallow, bare] = (await git.say(["rev-parse", "--show-prefix", "--absolute-git-dir", "--is-shallow-repository", "--is-bare-repository"])).split(/\r?\n/);
    if (prefix !== "" || bare === "true") {
      throw new NotNowError("The vault is not the top of its git repository.");
    }
    if (toSync) {
      const lock = `${gitDir}/index.lock`;
      for (let attempt = 1; (await disk.see(lock)) !== null; attempt++) {
        if (attempt === LOCK_ATTEMPTS) {
          throw new NotNowError(`Another program is at work with git in this vault. If none is, a git that was stopped left the file ${lock}: remove it, and sync again.`);
        }
        await this.wait(LOCK_WAIT_MS);
      }
      const what = await this.unfinished(gitDir);
      if (what !== null) {
        throw new NotNowError(`The repository of this vault is in the middle of ${what}. Finish it with git, or abort it, and sync again.`);
      }
    }
    const ref = await this.branch();
    if (toSync && !ref.startsWith("refs/heads/")) {
      throw new NotNowError("No branch is checked out in the repository of this vault (a detached HEAD). Switch to a branch with git, and sync again.");
    }
    const head = await this.oidOf("HEAD");
    const config = new Map<string, string>();
    for (const part of await git.list(["config", "-z", "--list"])) {
      const end = part.indexOf("\n");
      config.set(end < 0 ? part : part.slice(0, end), end < 0 ? "true" : part.slice(end + 1));
    }
    if (toSync && isOn(config, "core.sparsecheckout")) {
      throw new NotNowError("Only a part of the repository is checked out in this vault (a sparse checkout), which this plugin does not sync.");
    }
    const { command, program } = this.options.ssh ?? {};
    git.sshCommand = command ?? config.get("core.sshcommand") ?? (program === undefined ? undefined : `"${program}"`);
    const place = `${gitDir}/piecemeal-git`;
    if (toSync) {
      await disk.makeFolder(place);
    }
    return {
      gitDir,
      place,
      ref,
      head,
      shallow: shallow === "true",
      ignoreCase: isOn(config, "core.ignorecase"),
      config,
    };
  }

  /** The full name of the branch that is checked out, or "" if none is. */
  private async branch(): Promise<string> {
    return decode((await this.git.do(["symbolic-ref", "-q", "HEAD"], { ok: [0, 1] })).out).trim();
  }

  /** What waits in the repository for a person to finish it, or null. */
  private async unfinished(gitDir: string): Promise<string | null> {
    for (const [name, what] of UNFINISHED) {
      if ((await this.disk.see(`${gitDir}/${name}`)) !== null) {
        return what;
      }
    }
    return null;
  }

  /** The branch of the server that the one checked out follows. */
  private async upstream({ ref, config }: Opened): Promise<Upstream> {
    const local = ref.slice("refs/heads/".length);
    const { follows, remotes, remote, branch } = followed(local, config.keys(), (name) => config.get(name));
    if (!remotes.includes(remote)) {
      throw new NotNowError(`The branch ${local} follows no repository. Say with git which one it is to follow: git push -u <remote> ${local}`);
    }
    const { branch: named } = this.options;
    if (named !== undefined && named !== branch) {
      throw new NotNowError(
        `The settings name the branch ${named}, and the branch that is checked out in this vault goes to ${branch}. Switch to the other branch with git, or empty the branch in the settings to sync the one that is checked out.`,
      );
    }
    const tracking = follows ? await this.git.do(["rev-parse", "-q", "--verify", "--symbolic-full-name", "@{upstream}"], { ok: [0, 1, 128] }) : null;
    const told = tracking?.code === 0 ? decode(tracking.out).trim() : "";
    return { remote, branch, tracking: told.startsWith("refs/remotes/") ? told : `refs/remotes/${remote}/${branch}` };
  }

  /** What git is given to reach the server with the token of a person. The token goes through the environment: a command line can be read by every program. */
  private loginFor(): { set?: string[]; env?: Record<string, string> } {
    const { login } = this.options;
    if (login === undefined) {
      return {};
    }
    return {
      // An empty one first: the helpers that git has would be asked before it
      set: ["credential.helper=", 'credential.helper=!f() { cat >/dev/null; if [ "$1" = get ]; then printf "username=%s\\npassword=%s\\n" "$PIECEMEAL_GIT_USER" "$PIECEMEAL_GIT_TOKEN"; fi; }; f'],
      env: { PIECEMEAL_GIT_USER: login.username, PIECEMEAL_GIT_TOKEN: login.password },
    };
  }

  /** What the server is called when git is asked to reach it. */
  private server(up: Upstream): string {
    return this.options.login?.url ?? up.remote;
  }

  /** Brings what the server has, and tells the commit that its branch is at. Null where the server has no such branch. */
  private async fetch(up: Upstream): Promise<string | null> {
    const { git } = this;
    const login = this.loginFor();
    try {
      await this.patiently(() =>
        git.ask(
          [
            "fetch",
            "--progress",
            "--no-tags",
            "--no-recurse-submodules",
            // Who runs `git pull` at the same time reads there what to merge
            ...(isAtLeast(this.options.version, [2, 29]) ? ["--no-write-fetch-head"] : []),
            this.server(up),
            `+refs/heads/${up.branch}:${up.tracking}`,
          ],
          { ...login, onSaid: percentOf(/Receiving objects/, (done) => this.options.onProgress?.({ step: "getting", done, total: 100 })) },
        ),
        // Another git that fetched at the same time, and was first
        (error) => isLocked(error) || (error instanceof GitError && /cannot lock ref/.test(error.said)),
      );
    } catch (error) {
      if (!(error instanceof GitError)) {
        throw error;
      }
      // Is it the branch that is missing? Asked, and not taken from the words of the failure
      let there: number | null = 0;
      try {
        there = (await git.ask(["ls-remote", "--exit-code", this.server(up), `refs/heads/${up.branch}`], { ...login, ok: [0, 2] })).code;
      } catch {
        // What was said first tells more
      }
      if (there !== 2) {
        throw error;
      }
      if (await this.oidOf(up.tracking)) {
        throw new NotNowError(
          `The repository has no branch ${up.branch} any more. Nothing was synced. If it is to have it again, send it with git: git push ${up.remote} HEAD:${up.branch}`,
        );
      }
      return null;
    }
    return this.oidOf(up.tracking);
  }

  private async oidOf(name: string): Promise<string | null> {
    const { code, out } = await this.git.do(["rev-parse", "-q", "--verify", `${name}^{commit}`], { ok: [0, 1] });
    return code === 0 ? decode(out).trim() : null;
  }

  private async isAncestor(old: string, young: string): Promise<boolean> {
    return (await this.git.do(["merge-base", "--is-ancestor", old, young], { ok: [0, 1, 128] })).code === 0;
  }

  /** The files of a commit or a tree. */
  private async files(of: string | null): Promise<Entries> {
    if (of === null) {
      return new Map();
    }
    const files = parseEntries(await this.git.list(["ls-tree", "-r", "-z", "--full-tree", of]));
    const odd = [...files.keys()].find((path) => path.includes("\ufffd"));
    if (odd !== undefined) {
      throw new NotNowError(`The repository holds a name that is not UTF-8, "${odd}". Give it another name with git, and sync again.`);
    }
    return files;
  }

  // --- What is kept -----------------------------------------------------------

  private async kept({ place }: Opened): Promise<Kept> {
    const data = await this.disk.read(`${place}/state.json`);
    try {
      const kept = data === null ? null : (JSON.parse(decode(data)) as Kept);
      return kept?.version === 1 ? kept : { version: 1 };
    } catch {
      this.log("what was kept from the last sync cannot be read");
      return { version: 1 };
    }
  }

  private async keep({ place }: Opened, kept: Kept): Promise<void> {
    const text = JSON.stringify({
      version: 1,
      bases: kept.bases === undefined || Object.keys(kept.bases).length === 0 ? undefined : kept.bases,
      moving: kept.moving,
      conflicts: kept.conflicts,
      refused: kept.refused,
    } satisfies Kept);
    const path = `${place}/state.json`;
    const now = await this.disk.read(path);
    if (now === null ? text !== '{"version":1}' : decode(now) !== text) {
      await this.disk.makeFolder(place);
      await this.disk.write(path, encode(text));
    }
  }

  // --- What the vault holds ---------------------------------------------------

  /**
   * What the vault has under a name. Null also for what only a link further up
   * in the path leads to: that is no file of the vault, though the disk finds it.
   */
  private async seen(path: string): Promise<Seen | null> {
    for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
      if ((await this.disk.see(this.at(path.slice(0, slash))))?.kind !== "folder") {
        return null;
      }
    }
    return this.disk.see(this.at(path));
  }

  private excluded(path: string, isDir = false): boolean {
    return path.endsWith(PART) || (this.options.exclude?.(path, isDir) ?? false);
  }

  /** How two names are held against each other on this disk: names with the same result are the same file. */
  private fold({ ignoreCase }: Opened): (path: string) => string {
    const compose = this.options.composeNames === true;
    return (path) => {
      const composed = compose ? path.normalize("NFC") : path;
      return ignoreCase ? composed.toLowerCase() : composed;
    };
  }

  /** Tells whether the disk spells every name of a path as the path does. Each folder is asked once. */
  private spelling(): (path: string) => Promise<boolean> {
    const compose = (name: string): string => (this.options.composeNames === true ? name.normalize("NFC") : name);
    const listed = new Map<string, Promise<Set<string>>>();
    const names = (dir: string): Promise<Set<string>> => {
      let asked = listed.get(dir);
      if (asked === undefined) {
        asked = (async () => {
          // Not what a link leads to
          const isFolder = dir === "" || (await this.seen(dir))?.kind === "folder";
          return new Set(isFolder ? (await this.disk.names(dir === "" ? this.options.dir : this.at(dir))).map(compose) : []);
        })();
        listed.set(dir, asked);
      }
      return asked;
    };
    const spelled = async (path: string): Promise<boolean> => {
      const dir = folderOf(path);
      return (await names(dir)).has(compose(path.slice(dir === "" ? 0 : dir.length + 1))) && (dir === "" || (await spelled(dir)));
    };
    return spelled;
  }

  /**
   * Asks git what is not as in the last commit, and puts right what git
   * cannot see on a disk that does not tell capital letters from small ones.
   *
   * @param index an index of our own, which git may write. Without it, the one of the person is read.
   * @param paths the files that the index holds, where they are known
   * @returns the files, the ones that got another name but for capital letters
   *   (from, to), and the ones that are not on the disk because another one has their name
   */
  private async look(at: Opened, index?: string, paths?: Iterable<string>): Promise<{ found: Status[]; renamed: Map<string, string>; doubles: Set<string>; junctions: string[] }> {
    const { git } = this;
    const args = ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=all"];
    const parse = (parts: string[]): Status[] =>
      // A name that is no text cannot be told to git again
      parseStatus(parts).filter(({ path, repository }) => !repository && !path.includes("\uFFFD"));
    // Asked a second time as if the disk told capital letters apart: then git tells of a file that is spelled otherwise now
    const [found, exact] = await Promise.all([
      git.list(args, { index }).then(parse),
      at.ignoreCase ? git.list(args, { index, set: ["core.ignorecase=false"] }).then(parse) : [],
    ]);
    const renamed = new Map<string, string>();
    const doubles = new Set<string>();
    if (at.ignoreCase || this.options.composeNames === true) {
      const fold = this.fold(at);
      const spelled = this.spelling();
      const tracked = new Map<string, string[]>();
      for (const path of paths ?? (await git.list(["ls-files", "-z"], { index }))) {
        const key = fold(path);
        tracked.set(key, [...(tracked.get(key) ?? []), path]);
      }
      for (const paths of tracked.values()) {
        if (paths.length > 1) {
          // One file of the disk stands for all of them. It is the one that it is named like.
          let has = false;
          for (const path of paths) {
            if (!has && (await spelled(path))) {
              has = true;
            } else {
              doubles.add(path);
            }
          }
          if (!has) {
            doubles.delete(paths[0]);
          }
        }
      }
      const known = new Set(found.map(({ path }) => path));
      for (const { path, file } of exact) {
        const twins = file === "?" && !known.has(path) ? tracked.get(fold(path)) : undefined;
        // A name whose letters are only put together otherwise is the same name
        if (twins?.length === 1 && twins[0].normalize("NFC") !== path.normalize("NFC") && !(await spelled(twins[0]))) {
          renamed.set(twins[0], path);
        }
      }
      // Where the repository has the letters of a name in parts, git takes the file for a new one beside it
      for (const { path, file } of found) {
        if (file === "?" && (tracked.get(fold(path)) ?? []).some((other) => other !== path && other.normalize("NFC") === path.normalize("NFC"))) {
          doubles.add(path);
        }
      }
    }
    const junctions = await this.junctions(found, paths);
    return { found: found.filter(({ path }) => !doubles.has(path) && !isInside(path, junctions)), renamed, doubles, junctions };
  }

  /**
   * The junctions of a disk of Windows. Git takes one for a folder of the
   * vault, and what it leads to, which is outside of the vault, for files of it.
   */
  private async junctions(found: Status[], paths: Iterable<string> = []): Promise<string[]> {
    if (!this.git.windows) {
      return [];
    }
    const dirs = foldersOf([...paths, ...found.map((one) => one.path)]);
    const asLinks = new Set(found.map(({ path }) => path));
    const junctions: string[] = [];
    await each(dirs, async (dir) => {
      // One that git tells as a link is none of them
      if ((await this.seen(dir))?.kind === "link" && !asLinks.has(dir)) {
        junctions.push(dir);
      }
    });
    return junctions.sort();
  }

  /** Reads what the vault holds, by an index of our own that starts as the one of the person. */
  private async scan(at: Opened, head: Entries, theirs: Entries, { moving, refused }: Kept, first: boolean, result: SyncResult): Promise<Scan> {
    const { git, disk, options } = this;
    const index = `${at.place}/index`;
    // Only a sync writes here: a lock is of a git that was stopped with one
    for (const name of ["index.lock", "tree.lock", "index"]) {
      await disk.remove(`${at.place}/${name}`);
    }
    if ((await disk.see(`${at.gitDir}/index`)) !== null) {
      await disk.copy(`${at.gitDir}/index`, index);
    }
    const listed = await git.list(["ls-files", "-s", "-v", "-z"], { index });
    const flags: Scan["flags"] = new Map();
    const unflagged = new Set<string>();
    const before = parseEntries(
      listed.map((part) => {
        const tag = part[0];
        const path = part.slice(part.indexOf("\t") + 1);
        if (tag.toLowerCase() === "s") {
          flags.set(path, "skip-worktree");
        } else if (tag !== tag.toUpperCase()) {
          flags.set(path, "assume-unchanged");
        }
        return part.slice(2);
      }),
    );
    for (const [path, flag] of Object.entries(moving?.flags ?? {})) {
      if (before.has(path) && !flags.has(path)) {
        // The sync that was stopped had no time to tell git of it again
        flags.set(path, flag);
        unflagged.add(path);
      }
    }
    const { found, renamed, doubles, junctions } = await this.look(at, index, before.keys());
    result.junctions = junctions;
    const unmerged = found.filter((one) => one.unmerged).map((one) => one.path);
    if (unmerged.length > 0) {
      throw new NotNowError(`A merge left files in the repository of this vault that are not resolved: ${unmerged.slice(0, 5).join(", ")}. Resolve them with git, and sync again.`);
    }
    const aside = new Set<string>([...flags.keys(), ...[...before.keys()].filter((path) => doubles.has(path) || isInside(path, junctions))]);
    const dropped = new Set<string>();
    const change = new Set<string>();
    const drops = (path: string): boolean => options.dropLocal?.(path) === true;
    /** What the index holds of a sync that was stopped after it wrote it is not staged by a person */
    const stagedBy = new Map(moving === undefined ? [] : [...(await this.files(moving.to))]);
    const staged: string[] = [];
    let unstaged = false;
    for (const { path, index: inIndex, file } of found) {
      if (inIndex !== "." && inIndex !== "?" && !(moving !== undefined && same(before.get(path), stagedBy.get(path)))) {
        staged.push(path);
      }
      if (file !== ".") {
        if (this.excluded(path) || flags.has(path)) {
          aside.add(path);
        } else {
          change.add(path);
          unstaged = true;
        }
      }
    }
    // A file that the repository has now and that is here too, though git says nothing of it: `.gitignore` leaves it out
    const spelled = this.spelling();
    const fold = this.fold(at);
    /** One that is tracked under another spelling is that file, and no other one */
    const known = new Set([...before.keys()].map(fold));
    await each(theirs.keys(), async (path) => {
      if (known.has(fold(path)) || head.has(path) || change.has(path) || aside.has(path)) {
        return;
      }
      const seen = await this.seen(path);
      if (seen !== null && (seen.kind === "file" || seen.kind === "link") && (await spelled(path)) && ![...renamed.values()].includes(path)) {
        (this.excluded(path) ? aside : change).add(path);
      }
    });

    // What the server turned away for its size stays here, and holds up nothing else
    const limit = refused?.size;
    if (limit !== undefined && !first) {
      const large: string[] = [];
      await each(change, async (path) => {
        const seen = await this.seen(path);
        if (seen?.kind === "file" && seen.size >= limit && !drops(path)) {
          large.push(path);
        }
      });
      if (large.length > 0) {
        await this.setAside(large.sort(), before, theirs, found, change, aside, result);
        result.refusedWhy = refused?.said;
      }
    }

    for (const [from, to] of renamed) {
      change.delete(from);
      change.add(to);
      unstaged = true;
    }
    for (const path of [...change, ...renamed.keys()]) {
      if (drops(path)) {
        dropped.add(path);
      }
    }
    // Both names are told apart here, whatever the disk does
    const exact = ["core.ignorecase=false"];
    const isThere = new Set<string>();
    await each(change, async (path) => {
      if ((await this.seen(path)) !== null) {
        isThere.add(path);
      }
    });
    // Git does not look for itself whether a file is gone where a link took the place of its folder
    const gone = [...renamed.keys(), ...[...change].filter((path) => !isThere.has(path))];
    if (gone.length > 0) {
      await git.do(["update-index", "--force-remove", "-z", "--stdin"], { index, set: exact, input: toLines(gone) });
    }
    if (isThere.size > 0) {
      const add = async (paths: string[], set: string[] = []): Promise<unknown> =>
        paths.length > 0 && git.do(["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], { index, set: [...exact, ...set], input: toLines(paths) });
      const coming = await this.sealed(at, [...isThere], head, theirs);
      await add([...change].filter((path) => isThere.has(path) && !coming.has(path)));
      if (coming.size > 0) {
        const rules = `${at.place}/attributes`;
        await disk.write(rules, encode([...coming].map(([path, filter]) => `${JSON.stringify(escapePattern(path))} filter=${filter}\n`).join("")));
        await add([...coming.keys()], [`core.attributesFile=${rules}`]);
        await disk.remove(rules);
      }
    }
    const vault = change.size + renamed.size === 0 ? new Map(before) : parseEntries(await git.list(["ls-files", "-s", "-z"], { index }));
    // Where git is not to make links it takes what is written into the file of one for where the link points
    const notes: string[] = [];
    await each(isThere, async (path) => {
      const entry = vault.get(path);
      if (entry?.mode === MODE_LINK && entry.oid !== before.get(path)?.oid && (await this.seen(path))?.kind === "file") {
        const data = await options.fs.read(path);
        if (data !== null && modeOfLinkFile(data) !== MODE_LINK) {
          const asFile = { ...entry, mode: MODE_FILE };
          vault.set(path, asFile);
          notes.push(indexLine(path, asFile, entry.oid));
        }
      }
    });
    if (notes.length > 0) {
      await git.do(["update-index", "-z", "--index-info"], { index, set: exact, input: notes.join("") });
    }
    const noted = new Set(found.filter(({ index: inIndex, file }) => inIndex === "." && file === "A").map(({ path }) => path));
    for (const path of noted) {
      if (aside.has(path)) {
        // The index has it as an empty file, which it is not
        vault.delete(path);
      }
    }
    return {
      index: before,
      vault,
      aside,
      dropped,
      flags,
      unflagged,
      noted,
      staged: unstaged ? staged : [],
    };
  }

  /** Decides on files that are larger than the server takes. What it has of them stays as it is there, and so does the file here. */
  private async setAside(paths: string[], index: Entries, theirs: Entries, found: Status[], change: Set<string>, aside: Set<string>, result: SyncResult): Promise<void> {
    const { git } = this;
    // Large files that git keeps elsewhere (LFS) go as a few bytes
    const filtered = await this.filters(paths);
    const gone = new Set(found.filter(({ file }) => file === "D").map(({ path }) => index.get(path)?.oid));
    const left: string[] = [];
    for (const path of paths) {
      if (filtered.has(path)) {
        continue;
      }
      const there = theirs.get(path);
      // What the repository has already is not sent: a file that got another name, or the same file on both sides
      const oid = there === undefined && gone.size === 0 ? "" : await git.say(["hash-object", "--", path]);
      if (oid !== "" && (oid === there?.oid || gone.has(oid))) {
        continue;
      }
      change.delete(path);
      if (index.has(path) || there !== undefined) {
        aside.add(path);
      }
      left.push(path);
    }
    result.refused = left;
  }

  /**
   * The filters that `.gitattributes` names for files, by their paths.
   * @param index one whose `.gitattributes` count, and not those of the vault
   */
  private async filters(paths: string[], index?: string): Promise<Map<string, string>> {
    const said = await this.git.list(["check-attr", ...(index === undefined ? [] : ["--cached"]), "-z", "--stdin", "filter"], { index, input: toLines(paths) });
    const named = new Map<string, string>();
    for (let i = 0; i + 2 < said.length; i += 3) {
      if (!["unspecified", "unset", "set"].includes(said[i + 2])) {
        named.set(said[i], said[i + 2]);
      }
    }
    return named;
  }

  /**
   * Looks for files among these that are to be encrypted with git-crypt, before they are read into an index.
   * Returns those of which only the `.gitattributes` say so that come with this sync, with their filters: git does
   * not know of them yet, and would send them as they are. Throws where git is not told how to encrypt. It says
   * nothing of that itself, and commits them as they are.
   */
  private async sealed(at: Opened, paths: string[], head: Entries, theirs: Entries): Promise<Map<string, string>> {
    const here = await this.filters(paths);
    const areNew = [...attributesIn(theirs)].some(([path, entry]) => !same(entry, head.get(path)));
    const coming = new Map([...(areNew ? await this.sealedIn(at, theirs, paths) : [])].filter(([path, filter]) => here.get(path) !== filter));
    const open = [...here, ...coming].filter(([, filter]) => SEALED.test(filter) && !at.config.has(`filter.${filter}.clean`)).map(([path]) => path);
    if (open.length > 0) {
      throw new NotNowError(`These files are to be encrypted, and git on this computer has no key for that, so it would send them as they are: ${open.slice(0, 5).join(", ")}. Nothing was synced. Unlock the repository with git-crypt first.`);
    }
    return coming;
  }

  /** Those of the paths that are encrypted by the `.gitattributes` among these files, with their filters. */
  private async sealedIn(at: Opened, files: Entries, paths: string[]): Promise<Map<string, string>> {
    const rules = attributesIn(files);
    if (rules.size === 0 || paths.length === 0) {
      return new Map();
    }
    await this.tree(at, rules, null);
    return new Map([...(await this.filters(paths, `${at.place}/tree`))].filter(([, filter]) => SEALED.test(filter)));
  }

  /**
   * True where git put what one side made of a file under the name that the other side gave it, and only one of the
   * two names is encrypted: it takes over what the repository holds as it is.
   */
  private async strays(at: Opened, files: Entries, sides: Entries[]): Promise<boolean> {
    if (attributesIn(files).size === 0) {
      return false;
    }
    const made = [...files].filter(([path, entry]) => isFile(entry) && !sides.some((side) => same(side.get(path), entry)));
    const sealed = await this.sealedIn(at, files, made.map(([path]) => path));
    for (const [path, { oid }] of made) {
      if (isSealed((await this.git.do(["cat-file", "blob", oid])).out) !== sealed.has(path)) {
        return true;
      }
    }
    return false;
  }

  // --- Trees and commits ------------------------------------------------------

  /** Makes the tree that holds these files, from the one that is nearest to it. */
  private async tree(at: Opened, files: Entries, near: { oid: string; files: Entries } | null): Promise<string> {
    const { git } = this;
    const index = `${at.place}/tree`;
    await this.disk.remove(index);
    const lines: string[] = [];
    if (near !== null) {
      await git.do(["read-tree", near.oid], { index });
      for (const [path, entry] of near.files) {
        if (!files.has(path)) {
          lines.push(indexLine(path, null, entry.oid));
        }
      }
    }
    for (const [path, entry] of files) {
      if (!same(entry, near?.files.get(path))) {
        lines.push(indexLine(path, entry, entry.oid));
      }
    }
    if (lines.length > 0 || near === null) {
      await git.do(["update-index", "--add", "--replace", "-z", "--index-info"], { index, set: ["core.ignorecase=false"], input: lines.join("") });
    }
    return git.say(["write-tree"], { index });
  }

  /** Makes a commit of a tree. It is by whom git or the settings of the plugin say, and signed where git is told to sign commits. */
  private async commit(at: Opened, tree: string, parents: string[], when: Date): Promise<string> {
    const { author, message } = this.options;
    const { config } = at;
    const name = author.name || (config.has("user.name") ? "" : "piecemeal-git");
    const email = author.email || (config.has("user.email") ? "" : "piecemeal-git@users.noreply.github.com");
    const env: Record<string, string> = {};
    if (name !== "") {
      env["GIT_AUTHOR_NAME"] = env["GIT_COMMITTER_NAME"] = name;
    }
    if (email !== "") {
      env["GIT_AUTHOR_EMAIL"] = env["GIT_COMMITTER_EMAIL"] = email;
    }
    const signs = isOn(config, "commit.gpgsign");
    return this.git.say(["commit-tree", ...(signs ? ["-S"] : []), tree, ...parents.flatMap((parent) => ["-p", parent])], { input: `${message(when)}\n`, env });
  }

  /** Makes a commit that only this sync uses, to hold trees against each other. No branch ever has it. */
  private async scratch(tree: string, parent?: string): Promise<string> {
    const env: Record<string, string> = {};
    for (const who of ["AUTHOR", "COMMITTER"]) {
      Object.assign(env, { [`GIT_${who}_NAME`]: "piecemeal-git", [`GIT_${who}_EMAIL`]: "piecemeal-git", [`GIT_${who}_DATE`]: "1000000000 +0000" });
    }
    return this.git.say(["commit-tree", tree, ...(parent === undefined ? [] : ["-p", parent])], { input: "scratch\n", env });
  }

  /** Lets the check that a person set up for what is committed (`pre-commit`) look at what is about to be. True if there is one. */
  private async checkCommit({ place, config }: Opened): Promise<boolean> {
    const { git, disk } = this;
    const index = `${place}/index`;
    const path = await git.say(["rev-parse", "--git-path", "hooks/pre-commit"]);
    const whole = /^(?:\/|[A-Za-z]:)/.test(path) ? path : this.at(path);
    if ((await disk.see(whole)) === null && ![...config.keys()].some((name) => name.startsWith("hook."))) {
      return false;
    }
    try {
      if (isAtLeast(this.options.version, [2, 36])) {
        await git.do(["hook", "run", "--ignore-missing", "pre-commit"], { index });
      } else {
        // Through the shell that comes with git, which Windows has nowhere else
        await git.do(["piecemeal-hook"], { index, set: ['alias.piecemeal-hook=!f() { h=$(git rev-parse --git-path hooks/pre-commit); if [ -x "$h" ]; then "$h"; fi; }; f'] });
      }
    } catch (error) {
      if (error instanceof GitError) {
        throw new NotNowError(`The pre-commit hook of this repository turned the changes away, and nothing was synced. It said: ${error.said === "" ? "nothing" : error.said}`);
      }
      throw error;
    }
    return true;
  }

  // --- Put together -----------------------------------------------------------

  /** What git makes of two sides that both changed something, all of it at once. */
  private async mergeTrees(trees: { base: string; ours: string; theirs: string }, renames: boolean): Promise<{ files: Entries; conflicts: Set<string> }> {
    const base = await this.scratch(trees.base);
    const [ours, theirs] = [await this.scratch(trees.ours, base), await this.scratch(trees.theirs, base)];
    const parts = await this.git.list(["merge-tree", "--write-tree", "-z", "--no-messages", ours, theirs], {
      // A folder that got another name takes no files with it that somebody else made in it: that would be a guess
      set: ["merge.directoryRenames=false", `merge.renames=${renames}`],
      ok: [0, 1],
    });
    return { files: await this.files(parts[0]), conflicts: new Set(parts.slice(1).map((part) => part.slice(part.indexOf("\t") + 1))) };
  }

  /** What both sides made of a text, for a git that cannot put two trees together without the files of the vault. Null where they changed the same lines. */
  private async mergeText(base: Entry | undefined, ours: Entry, theirs: Entry, how = merge3): Promise<Entry | null> {
    if (base === undefined || ![base, ours, theirs].every(isFile)) {
      return null;
    }
    const texts = await Promise.all(
      [base, ours, theirs].map(async ({ oid }) => {
        const { code, out } = await this.git.do(["cat-file", "blob", oid], { ok: [0, 128] });
        return code === 0 ? out : null;
      }),
    );
    const both = texts.some((text) => text === null) ? null : how(texts[0]!, texts[1]!, texts[2]!);
    return both === null ? null : { oid: await this.git.say(["hash-object", "-w", "--stdin"], { input: both }), mode: ours.mode !== base.mode ? ours.mode : theirs.mode };
  }

  /**
   * Works out what both sides hold after the sync, path by path, by the same
   * rules as the sync without git (`sync.ts`): what changed on one side goes to
   * the other, a change wins over a removal, and what both changed is put
   * together or is a conflict.
   */
  private async join(
    at: Opened,
    { base, ours, theirs, first, doubt }: { base: Entries; ours: Entries; theirs: Entries; first: boolean; doubt: Set<string> },
    theirTree: string,
    result: SyncResult,
    now: Date,
  ): Promise<{ joined: Entries; conflicts: Set<string>; replaced: Set<string> }> {
    const { options } = this;
    let joined: Entries = new Map();
    const conflicts = new Set<string>();
    const replaced = new Set<string>();
    /** Files that both sides hold otherwise than before */
    const both: string[] = [];
    let contested = false;
    for (const path of new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])) {
      const [b, o, t] = [base.get(path), ours.get(path), theirs.get(path)];
      let entry: Entry | undefined;
      if (same(o, t) || same(t, b)) {
        entry = o;
      } else if (same(o, b)) {
        entry = t;
      } else {
        contested = true;
        if (o === undefined || t === undefined) {
          // Changed on one side and removed on the other: the change wins
          entry = o ?? t;
        } else if (first && b === undefined) {
          entry = t;
          replaced.add(path);
        } else {
          both.push(path);
          entry = o;
        }
      }
      if (entry !== undefined) {
        joined.set(path, entry);
      }
    }
    if (contested && !first && options.mergeText !== false) {
      const near = { oid: theirTree, files: theirs };
      let whole: { base: string; ours: string; theirs: string } | null = null;
      if (isAtLeast(options.version, [2, 38])) {
        try {
          whole = { base: await this.tree(at, base, near), ours: await this.tree(at, ours, near), theirs: theirTree };
        } catch (error) {
          // What the files were made from is not in this repository, as after its history was made anew
          this.log(`the two sides cannot be put together as a whole (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      const merged = whole === null ? null : await this.mergeTrees(whole, true);
      if (merged !== null && merged.conflicts.size === 0 && ![...doubt].some((path) => both.includes(path)) && !(await this.strays(at, merged.files, [ours, theirs]))) {
        // Git found its way through all of it, also where a file got another name on one side and other lines on the other
        joined = merged.files;
        both.length = 0;
      } else if (both.length > 0) {
        const apart = whole === null ? null : await this.mergeTrees(whole, false);
        for (const path of both) {
          let entry = doubt.has(path)
            ? null
            : apart === null
              ? await this.mergeText(base.get(path), ours.get(path)!, theirs.get(path)!)
              : apart.conflicts.has(path)
                ? null
                : (apart.files.get(path) ?? null);
          if (entry === null && path === ".gitignore" && !doubt.has(path)) {
            entry = await this.mergeText(base.get(path), ours.get(path)!, theirs.get(path)!, mergeIgnore);
          }
          if (entry === null) {
            conflicts.add(path);
          } else {
            joined.set(path, entry);
          }
        }
      }
    } else {
      for (const path of both) {
        conflicts.add(path);
      }
    }

    // A name that is a file on one side and a folder on the other: what is here keeps it, and what the repository has goes beside it
    const folders = foldersOf(joined.keys());
    const taken = (path: string): boolean => joined.has(path) || folders.has(path);
    const moved: SyncResult["clashes"] = [];
    for (const path of [...joined.keys()].filter((name) => folders.has(name)).sort()) {
      const beside = conflictPath(path, now, taken);
      for (const from of ours.has(path) ? [...joined.keys()].filter((name) => name.startsWith(`${path}/`)) : [path]) {
        const to = beside + from.slice(path.length);
        joined.set(to, joined.get(from)!);
        joined.delete(from);
        moved.push({ path: from, copy: to });
      }
    }
    const sealed = await this.sealedIn(at, joined, moved.flatMap(({ path, copy }) => [path, copy]));
    const stray = moved.find(({ path, copy }) => sealed.get(path) !== sealed.get(copy));
    if (stray !== undefined) {
      throw new NotNowError(strayCopy(stray.path, stray.copy));
    }
    result.clashes.push(...moved);
    return { joined, conflicts, replaced };
  }

  // --- The sync ---------------------------------------------------------------

  sync(): Promise<SyncResult> {
    return inAttempts(this.options, (options, result) => new Repository({ ...this.options, ...options }).attempt(result));
  }

  /** What was agreed on while the plugin synced this vault without git, if it did. */
  private async agreedBefore(remoteTip: string | null): Promise<{ files: Entries; doubt: Set<string>; first: boolean } | null> {
    const { before } = this.options;
    const data = before === undefined || remoteTip === null ? null : await this.disk.read(this.at(`${before.dir}/state.json`));
    if (data === null) {
      return null;
    }
    interface State {
      url: string;
      commit: string | null;
      tree: Record<string, Entry>;
      absent?: Record<string, true>;
      taking?: Record<string, Entry>;
      merging?: Record<string, string[]>;
      joining?: true;
    }
    let state: State;
    try {
      state = JSON.parse(decode(data)) as State;
    } catch {
      return null;
    }
    if (state.url !== before!.url || state.commit === null || typeof state.tree !== "object") {
      return null;
    }
    const files: Entries = new Map();
    for (const [path, { oid, mode }] of Object.entries(state.tree)) {
      // What was left out of the vault was never here, and is no file that went
      if (state.absent?.[path] !== true) {
        files.set(path, { oid, mode });
      }
    }
    const { fs } = this.options;
    const hold = async (path: string): Promise<string | null> => {
      const target = (await fs.links?.read(path)) ?? null;
      const held = target === null ? await fs.read(path) : encode(target);
      return held === null ? null : objectId({ type: "blob", data: held });
    };
    for (const [path, entry] of Object.entries(state.taking ?? {})) {
      // Written by a sync that was cut off: as the repository had it, and no change of this device
      if ((await hold(path)) === entry.oid) {
        files.set(path, { oid: entry.oid, mode: entry.mode });
      }
    }
    const doubt = new Set<string>();
    for (const [path, ids] of Object.entries(state.merging ?? {})) {
      const held = await hold(path);
      if (held !== null && !ids.includes(held)) {
        doubt.add(path);
      }
    }
    return { files, doubt, first: state.joining === true };
  }

  /** What a sync that was stopped, or that left files for the next one, says of what the files of the vault were made from. */
  private async bases(at: Opened, kept: Kept, tip: string | null): Promise<Record<string, Base>> {
    const { disk } = this;
    const bases: Record<string, Base> = { ...kept.bases };
    const { moving } = kept;
    if (moving === undefined) {
      return bases;
    }
    // How far it got. A part of what it sent is there where it was stopped between two commits.
    let sent: string | undefined;
    for (const step of tip === null ? [] : [moving.to, ...[...moving.steps].reverse()]) {
      if (await this.isAncestor(step, tip!)) {
        sent = step;
        break;
      }
    }
    if (sent === undefined) {
      // Nothing got to the server, and nothing was done in the vault
      return bases;
    }
    const to = await this.files(sent);
    const noted = at.head === sent ? to : await this.files(moving.from);
    // Where only a part of it is there, the last commit tells what was to follow. Without it nothing is said of any file, for nothing was done in the vault yet.
    const all = sent === moving.to ? to : (await this.oidOf(moving.to)) === null ? null : await this.files(moving.to);
    await each(Object.entries(moving.was), async ([path, was]) => {
      if ((await this.seen(path + PART)) !== null) {
        await disk.remove(this.at(path) + PART);
      }
      const came = to.get(path) ?? null;
      if (all === null || !same(came ?? undefined, all.get(path))) {
        // It was to go with a later commit
        return;
      }
      // A file that still waits in the stage did not take its place
      const waits = came === null || (await disk.see(`${at.place}/stage/${path}`)) !== null;
      bases[path] = { base: waits ? was : came, at: noted.get(path) ?? null, ...(at.head === sent ? {} : { ahead: true as const }) };
    });
    this.log(`a sync was stopped as it wrote ${Object.keys(moving.was).length} file(s): it is gone on with`);
    return bases;
  }

  private async attempt(result: SyncResult): Promise<void> {
    const { git, disk, options } = this;
    const now = (options.now ?? (() => new Date()))();
    const progress = options.onProgress ?? (() => undefined);
    progress({ step: "looking", done: 0, total: 0 });
    const at = await this.open(true);
    const up = await this.upstream(at);
    const tip = await this.fetch(up);
    if (tip === null && options.dropLocal !== undefined) {
      throw new NotNowError(
        `The repository has no branch ${up.branch}. This device drops its own changes, so its files would all go. Nothing was synced. Look at the branch, or turn that off in the settings to send this vault.`,
      );
    }
    const kept = await this.kept(at);
    const url = (options.login?.url ?? at.config.get(`remote.${up.remote}.url`) ?? "").replace(/(\/\/)[^/@]*@/, "$1");
    kept.refused = stillRefused(kept.refused, url, now.getTime());
    const headFiles = await this.files(at.head);
    const theirs = tip === at.head ? headFiles : await this.files(tip);
    const before = await this.agreedBefore(tip);
    /** True where neither side knows of the other: the repository is right about what differs */
    const first = before === null ? at.head === null && theirs.size > 0 : before.first;

    // --- What the vault holds
    await options.flush?.();
    if (!first && options.dropLocal?.(".gitignore") !== true) {
      const over = await takeOver(options.fs, async (path) => {
        const seen = options.dropLocal?.(path) === true || this.excluded(path) ? null : await this.seen(path);
        return seen?.kind === "file" && seen.size < (kept.refused?.size ?? Infinity);
      });
      if (over > 0) {
        this.log(`${over} file(s) that were too large for another device go from here, and were taken out of .gitignore`);
      }
    }
    let scan = await this.scan(at, headFiles, theirs, kept, first, result);
    if (!sameFiles(scan.vault, headFiles) && (await this.checkCommit(at))) {
      // It may have put something right in the files, and in the index that it was given
      scan = await this.scan(at, headFiles, theirs, kept, first, result);
    }
    const { vault, aside, dropped } = scan;

    // --- What it was made from
    /** The last commit of this side: what a person staged is one of its own */
    let head = at.head;
    let mine = headFiles;
    if (scan.staged.length > 0) {
      const pristine = new Map([...scan.index].filter(([path]) => !scan.noted.has(path)));
      const tree = await this.tree(at, pristine, null);
      head = await this.commit(at, tree, at.head === null ? [] : [at.head], now);
      mine = pristine;
    }
    let baseCommit: string | null = null;
    if (head !== null && tip !== null) {
      const found = await git.do(["merge-base", head, tip], { ok: [0, 1] });
      baseCommit = found.code === 0 ? decode(found.out).trim().split(/\s/)[0] : null;
      if (baseCommit === null) {
        throw new NotNowError(
          at.shallow
            ? "Git has only the last part of the history here (a shallow clone), and what both sides have in common is not in it. Get the rest with git, and sync again: git fetch --unshallow"
            : "The branch of this vault and the one of the repository have no commit in common, so git cannot tell what changed on which side. Put them together with git first: git pull --allow-unrelated-histories",
        );
      }
    }
    const base: Entries = new Map(before?.files ?? (baseCommit === null ? [] : baseCommit === at.head ? headFiles : baseCommit === tip ? theirs : await this.files(baseCommit)));
    const bases = await this.bases(at, kept, tip);
    for (const [path, { base: was, at: noted, ahead }] of Object.entries(bases)) {
      if (!same(noted ?? undefined, headFiles.get(path)) || (ahead !== true && same(vault.get(path), headFiles.get(path)) && !aside.has(path))) {
        // A commit of the person has settled it, or the file is as in the last commit
        delete bases[path];
      } else if (was === null) {
        base.delete(path);
      } else {
        base.set(path, was);
      }
    }

    // --- What this side has to give
    const ours: Entries = new Map(vault);
    const give = (path: string, entry: Entry | undefined): void => {
      if (entry === undefined) {
        ours.delete(path);
      } else {
        ours.set(path, entry);
      }
    };
    for (const path of dropped) {
      give(path, mine.get(path));
    }
    if (before !== null) {
      for (const [path, entry] of vault) {
        const agreed = before.files.get(path);
        if (agreed === undefined || agreed.oid === entry.oid || !isNote(path)) {
          continue;
        }
        // Sent without the white space at the ends of its lines, and kept here with it: no change of this device
        const data = await options.fs.read(path);
        const trimmed = data === null ? null : trimNote(data);
        if (trimmed !== null && (await objectId({ type: "blob", data: trimmed })) === agreed.oid) {
          ours.set(path, agreed);
        }
      }
    }

    // --- What comes of the two
    const theirTree = tip === null ? null : `${tip}^{tree}`;
    let joined = ours;
    let replaced = new Set<string>();
    if (theirTree !== null) {
      const made = await this.join(at, { base, ours, theirs, first, doubt: before?.doubt ?? new Set() }, theirTree, result, now);
      const drops = options.dropLocal;
      if (drops !== undefined) {
        // What the person committed there gives way as well
        for (const path of new Set([...made.joined.keys(), ...theirs.keys()])) {
          const t = theirs.get(path);
          if (drops(path) && !same(made.joined.get(path), t)) {
            made.conflicts.delete(path);
            dropped.add(path);
            if (t === undefined) {
              made.joined.delete(path);
            } else {
              made.joined.set(path, t);
            }
          }
          if (t === undefined && drops(path) && options.keepHere?.(path) === true) {
            aside.add(path);
          }
        }
      }
      for (const path of dropped) {
        if (!theirs.has(path) && options.keepHere?.(path) === true) {
          aside.add(path);
        }
      }
      if (made.conflicts.size > 0) {
        const files: NonNullable<Kept["conflicts"]>["files"] = {};
        const sizes = await this.sizes([...made.conflicts].map((path) => theirs.get(path)!.oid));
        for (const path of [...made.conflicts].sort()) {
          const entry = theirs.get(path)!;
          files[path] = { ...entry, size: sizes.get(entry.oid) ?? null };
        }
        await this.keep(at, { ...kept, conflicts: { commit: tip!, head: at.head, files } });
        result.conflicts = Object.keys(files);
        result.commit = at.head;
        this.log(`${result.conflicts.length} file(s) changed on both sides could not be put together: nothing was synced`);
        return;
      }
      ({ joined, replaced } = made);
    }
    if (at.ignoreCase || options.composeNames === true) {
      result.sameName = this.leaveDoubles(at, joined, vault, aside).filter((path) => !headFiles.has(path));
    }

    // --- What that means for each file
    const taken = [...new Set([...vault.keys(), ...joined.keys()])].filter((path) => !aside.has(path) && !same(vault.get(path), joined.get(path)));
    const writes = taken.filter((path) => joined.has(path));
    const removes = taken.filter((path) => !joined.has(path));
    const isMerged = (path: string): boolean =>
      !dropped.has(path) && joined.has(path) && !same(joined.get(path), theirs.get(path)) && !same(joined.get(path), vault.get(path)) && !aside.has(path);
    const uploads = [...joined].filter(([path, entry]) => !same(entry, theirs.get(path)) && !isMerged(path)).map(([path]) => path);
    const removeThere = [...theirs.keys()].filter((path) => !joined.has(path));

    if (options.confirm !== undefined) {
      const plan: Plan = {
        first,
        tracked: base.size,
        take: writes.filter((path) => !dropped.has(path)).length,
        send: uploads.length,
        removeHere: removes.filter((path) => !dropped.has(path)),
        removeThere,
        replace: [...replaced],
        drop: taken.filter((path) => dropped.has(path)),
        bothChanged: writes.filter(isMerged),
        staged: scan.staged,
        links: becameLinks(ours, base, (path) => !dropped.has(path) && !same(vault.get(path), headFiles.get(path))),
      };
      if (!(await options.confirm(plan))) {
        throw new CancelledError();
      }
    }

    // --- The commit
    // What was not committed goes on top of what the repository holds, so the history stays a line.
    // Commits of the person that the repository does not have are never made anew: they are merged.
    const nearest = theirTree !== null ? { oid: theirTree, files: theirs } : at.head !== null ? { oid: `${at.head}^{tree}`, files: headFiles } : null;
    if (tip === null && joined.size === 0 && head === null) {
      // Nothing on either side
      return;
    }
    if (head !== null && head !== tip && kept.refused?.size !== undefined) {
      const { size, said } = kept.refused;
      const large = (await this.contents(head, tip)).filter((one) => one.size >= size).map((one) => one.path);
      if (large.length > 0) {
        throw new NotNowError(
          `The repository does not take ${large.slice(0, 5).join(", ")} for its size, and a commit that was made here with git holds it. Take it out of that commit with git, and sync again. The server said: ${said}`,
        );
      }
    }
    const atOnce = kept.refused?.atOnce ?? AT_ONCE_BYTES;
    // Commits of the person that are to be merged can only go all at once. Where that is too much,
    // the files go before them, and what is left of the commits is little.
    const filesFirst = head !== null && tip !== null && baseCommit !== head && baseCommit !== tip && (await this.weight(head, tip)) > atOnce;
    const known = filesFirst ? theirs : new Map([...theirs, ...mine]);
    // What is too much for one commit goes as more of them. Each takes away from what the ones before it leave out.
    const later = await this.portions(
      uploads.filter((path) => !same(joined.get(path), known.get(path))).map((path) => ({ path, entry: joined.get(path)! })),
      new Set([...theirs.values(), ...(filesFirst ? [] : mine.values())].map((entry) => entry.oid)),
      atOnce,
    );
    const without = (files: Entries, from: number): Entries => {
      const out: Entries = new Map(files);
      for (const path of later.slice(from).flat()) {
        const was = known.get(path);
        if (was === undefined) {
          out.delete(path);
        } else {
          out.set(path, was);
        }
      }
      return out;
    };
    const make = async (files: Entries, parents: string[]): Promise<string> => this.commit(at, await this.tree(at, files, nearest), parents, now);
    /** What is sent, one after the other. Each holds the one before it. */
    const steps = head !== null && head !== tip && (tip === null || baseCommit === tip) ? await this.stops(head, tip, atOnce) : [];
    let to: string;
    if (filesFirst && head !== null && tip !== null) {
      to = tip;
      for (let i = 0; i <= later.length; i++) {
        to = await make(without(joined, i), [to]);
        steps.push(to);
      }
      to = await make(joined, [sameFiles(ours, mine) ? head : await make(ours, [head]), to]);
      steps.push(to);
    } else {
      const part = without(joined, 0);
      if (tip === null) {
        to = head !== null && sameFiles(part, mine) ? head : await make(part, head === null ? [] : [head]);
      } else if (head === null || baseCommit === head) {
        to = sameFiles(part, theirs) ? tip : await make(part, [tip]);
      } else if (baseCommit === tip) {
        to = sameFiles(part, mine) ? head : await make(part, [head]);
      } else {
        const own = without(ours, 0);
        to = await make(part, [sameFiles(own, mine) ? head : await make(own, [head]), tip]);
      }
      if (to !== tip && to !== steps.at(-1)) {
        steps.push(to);
      }
      for (let i = 1; i <= later.length; i++) {
        to = await make(without(joined, i), [to]);
        steps.push(to);
      }
    }
    /** The step with the first part of the files */
    const firstPart = filesFirst ? 0 : steps.length - later.length - 1;

    /** What a file is made from that keeps what it holds. What was to give way for good is in no commit, and must not count as such. */
    const madeFrom = (path: string): Entry | null => (dropped.has(path) || replaced.has(path) ? base.get(path) : vault.get(path)) ?? null;

    // --- The files that come wait in a folder beside the vault until each can take its place in one step
    if (taken.length > 0) {
      await options.beforeWrite?.(taken);
    }
    if (kept.moving !== undefined) {
      // What it says is told by the files that still wait, which are about to go
      await this.keep(at, { ...kept, bases, moving: undefined });
    }
    const stage = `${at.place}/stage`;
    await this.stage(at, stage, to, writes.filter((path) => inVault(joined.get(path)!)));
    if (taken.length > 0 || to !== at.head) {
      await this.keep(at, { version: 1, refused: kept.refused, bases, moving: { from: at.head, to, steps, was: Object.fromEntries([...taken, ...uploads, ...removeThere].map((path) => [path, madeFrom(path)])), flags: Object.fromEntries(scan.flags) } });
    }

    // --- Send
    result.commit = tip;
    try {
      for (const [i, step] of steps.entries()) {
        const total = uploads.length;
        progress({ step: "sending", done: Math.floor((i / steps.length) * total), total });
        try {
          await this.push(up, step, (part) => progress({ step: "sending", done: Math.floor(((i + part) / steps.length) * total), total }));
        } catch (error) {
          const refused = error instanceof TurnedAwayError ? turnedAway(error.message, await this.contents(step, result.commit), url, now.getTime(), kept.refused) : null;
          if (refused === null) {
            throw error;
          }
          // Nothing was done in the vault. What did not go stays out of the next attempt, or less goes at once.
          await this.keep(at, { ...kept, bases, moving: undefined, refused });
          throw new TooLargeError(refused);
        }
        this.log(`sent ${step.slice(0, 7)}`);
        result.commit = step;
        if (i >= firstPart) {
          const wait = new Set(later.slice(i - firstPart).flat());
          result.uploaded = uploads.filter((path) => !wait.has(path));
          result.deletedThere = removeThere;
        }
      }
      result.commit = to;

      // --- Take
      const left = await this.place(at, { vault, joined, writes, removes, dropped, replaced, merged: new Set(writes.filter(isMerged)) }, result);
      await this.settle(at, scan, joined, to);
      // A file that was not written holds what the person made of the version that was here, and not of the one that came
      const after: Record<string, Base> = {};
      for (const path of left) {
        after[path] = { base: madeFrom(path), at: joined.get(path) ?? null };
      }
      for (const path of aside) {
        const known = bases[path];
        if (known !== undefined || !same(joined.get(path), headFiles.get(path))) {
          after[path] = { base: known === undefined ? (headFiles.get(path) ?? null) : known.base, at: joined.get(path) ?? null };
        }
      }
      await this.keep(at, { version: 1, refused: kept.refused, bases: after });
      await disk.remove(stage);
      if (before !== null || (options.before !== undefined && (await disk.see(this.at(options.before.dir))) !== null)) {
        await this.putBeforeAway(at);
      }
    } finally {
      const all = [...result.uploaded, ...result.deletedThere, ...result.downloaded, ...result.merged, ...result.deletedHere, ...result.dropped];
      const sizes = await this.sizes(all.flatMap((path) => [base.get(path), joined.get(path)].flatMap((entry) => (entry === undefined ? [] : [entry.oid])))).catch(() => new Map<string, number>());
      for (const path of all) {
        const [was, is] = [base.get(path), joined.get(path)];
        if (!same(was, is)) {
          result.versions.set(path, {
            before: was ?? null,
            beforeSize: was === undefined ? null : (sizes.get(was.oid) ?? null),
            after: is ?? null,
            afterSize: is === undefined ? null : (sizes.get(is.oid) ?? null),
          });
        }
      }
    }
  }

  /** The contents that a commit brings beside those of another one. */
  private async contents(of: string, beside: string | null): Promise<Sent[]> {
    const names = new Map<string, string>();
    for (const line of (await this.git.say(["rev-list", "--objects", ...rangeOf(of, beside)])).split("\n")) {
      const end = line.indexOf(" ");
      if (end > 0) {
        names.set(line.slice(0, end), line.slice(end + 1));
      }
    }
    return [...(await this.sizes([...names.keys()], true))].map(([oid, size]) => ({ path: names.get(oid)!, oid, size }));
  }

  /** Sorts out files whose contents are too much to send at once: the ones that go with the commits after the first, each of about `atOnce` bytes. */
  private async portions(files: { path: string; entry: Entry }[], has: Set<string>, atOnce: number): Promise<string[][]> {
    const fresh = files.filter(({ entry }) => inVault(entry) && !has.has(entry.oid));
    const sizes = await this.sizes(fresh.map(({ entry }) => entry.oid));
    const sizeOf = ({ entry }: { entry: Entry }): number => sizes.get(entry.oid) ?? 0;
    // The small ones first: they go with the first commit, whatever becomes of the large ones
    return batches(fresh.sort((a, b) => sizeOf(a) - sizeOf(b)), sizeOf, atOnce)
      .slice(1)
      .map((files) => files.map(({ path }) => path));
  }

  /** How many bytes the commits up to `head` take, without what `tip` holds. */
  private async weight(head: string, tip: string | null): Promise<number> {
    const range = rangeOf(head, tip);
    if (isAtLeast(this.options.version, [2, 31])) {
      return Number(await this.git.say(["rev-list", "--objects", "--disk-usage", ...range]));
    }
    const oids = (await this.git.say(["rev-list", "--objects", ...range])).split("\n").map((line) => `${line.split(" ")[0]}\n`);
    const sizes = await this.git.say(["cat-file", "--batch-check=%(objectsize:disk)"], { input: oids.join("") });
    return sizes.split("\n").reduce((sum, size) => sum + Number(size), 0);
  }

  /** The commits of the person at which to stop on the way to the last of them, where all of them are too much to send at once. */
  private async stops(head: string, tip: string | null, atOnce: number): Promise<string[]> {
    const bytes = await this.weight(head, tip);
    if (bytes <= atOnce) {
      return [];
    }
    const range = rangeOf(head, tip);
    const commits = (await this.git.say(["rev-list", "--first-parent", "--reverse", ...range])).split("\n");
    const each = Math.max(1, Math.floor((commits.length * atOnce) / bytes));
    return commits.filter((_, i) => i === commits.length - 1 || (i + 1) % each === 0);
  }

  /** Of files that the disk takes for one, the one that it has keeps its place. The others, which are returned, stay in the repository only. */
  private leaveDoubles(at: Opened, joined: Entries, vault: Entries, aside: Set<string>): string[] {
    const out: string[] = [];
    const fold = this.fold(at);
    const names = new Map<string, string>();
    const doubles = new Map<string, string[]>();
    for (const path of joined.keys()) {
      const key = fold(path);
      const other = names.get(key);
      if (other === undefined) {
        names.set(key, path);
      } else {
        doubles.set(key, [...(doubles.get(key) ?? [other]), path]);
      }
    }
    for (const paths of doubles.values()) {
      const stays = paths.find((path) => vault.has(path) && !aside.has(path)) ?? paths.find((path) => !aside.has(path)) ?? paths[0];
      for (const path of paths) {
        if (path !== stays) {
          out.push(path);
          aside.add(path);
        }
      }
    }
    return out;
  }

  /** How large contents are, by their ids. @param only true to leave out what is no content of a file */
  private async sizes(oids: string[], only = false): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    if (oids.length > 0) {
      const said = await this.git.say(["cat-file", "--batch-check=%(objectname) %(objectsize) %(objecttype)"], { input: [...new Set(oids)].map((oid) => `${oid}\n`).join("") });
      for (const line of said.split("\n")) {
        const [oid, size, type] = line.split(" ");
        if (/^\d+$/.test(size) && (!only || type === "blob")) {
          sizes.set(oid, Number(size));
        }
      }
    }
    return sizes;
  }

  /** Writes files of a commit into the folder where they wait, as git would check them out: with its filters, its line breaks and its links. */
  private async stage(at: Opened, stage: string, from: string | Entries, paths: string[]): Promise<void> {
    await this.disk.remove(stage);
    if (paths.length === 0) {
      return;
    }
    await this.disk.makeFolder(stage);
    const index = `${at.place}/tree`;
    if (typeof from === "string") {
      await this.disk.remove(index);
      await this.git.do(["read-tree", from], { index });
    } else {
      await this.tree(at, from, null);
    }
    // With that folder for the files of the repository, the `.gitattributes` that count are those of the commit
    await this.git.do([`--git-dir=${at.gitDir}`, `--work-tree=${stage}`, "-C", stage, "checkout-index", "-f", "-z", "--stdin"], {
      index,
      set: ["core.ignorecase=false"],
      input: toLines(paths),
    });
  }

  /**
   * What a repository in a folder of this computer is told as it takes what
   * is sent: not to tidy itself up, as it is not told by the settings that
   * git is given here. Git would do that in the background each time, and
   * with large files a few of these at once take all the memory there is.
   */
  private async quietly(up: Upstream): Promise<string[]> {
    if (this.options.login !== undefined) {
      return [];
    }
    const url = await this.git.say(["remote", "get-url", "--push", up.remote]);
    const isFolder = /^file:/i.test(url) || (this.git.windows && /^[a-z]:/i.test(url)) || !/^[^/]*:/.test(url);
    const own = await this.git.do(["config", `remote.${up.remote}.receivepack`], { ok: [0, 1] });
    return isFolder && own.code === 1 ? ["--receive-pack=git -c receive.autogc=false receive-pack"] : [];
  }

  private async push(up: Upstream, commit: string, onPart: (part: number) => void): Promise<void> {
    const login = this.loginFor();
    const quietly = await this.quietly(up);
    try {
      // Never with force: a branch that moved in the meantime turns this away
      await this.git.ask(["push", "--porcelain", "--progress", "--no-follow-tags", "--recurse-submodules=no", ...quietly, this.server(up), `${commit}:refs/heads/${up.branch}`], {
        ...login,
        onSaid: percentOf(/Writing objects/, (done) => onPart(done / 100)),
      });
    } catch (error) {
      if (!(error instanceof GitError)) {
        throw error;
      }
      // What became of the branch is told in what git prints: "!", the names and why
      const why = /^!\t\S*\t(.+)$/m.exec(error.printed)?.[1];
      if (why !== undefined && /\[rejected\]|cannot lock ref|failed to update ref|incorrect old value|reference already exists/i.test(why)) {
        throw new RejectedError(`The repository turned away what was sent: ${why}`);
      }
      throw new TurnedAwayError(why === undefined ? error.message : `The repository turned away what was sent: ${why}. It said: ${error.said}`);
    }
    if (this.options.login !== undefined) {
      // Told the address and not the remote, git does not note where the branch is now
      await this.patiently(() => this.git.do(["update-ref", up.tracking, commit]));
    }
  }

  // --- The files of the vault ---------------------------------------------------

  /** Throws where another program is at work with the repository, or has moved it. */
  private async steady({ gitDir, ref, head }: Opened): Promise<void> {
    if ((await this.branch()) !== ref || (await this.unfinished(gitDir)) !== null || (await this.disk.see(`${gitDir}/index.lock`)) !== null || (await this.oidOf("HEAD")) !== head) {
      throw new NotNowError(MOVED);
    }
  }

  /** Makes the folder of a file, spelled as the file has it. False if something else has the name. */
  private async folder(dir: string, joined: Entries, ignoreCase: boolean): Promise<boolean> {
    if (dir === "") {
      return true;
    }
    if (!(await this.folder(folderOf(dir), joined, ignoreCase))) {
      return false;
    }
    // The folders above it are none that a link leads to: they were looked at before it
    const seen = await this.disk.see(this.at(dir));
    if (seen === null) {
      await this.disk.makeFolder(this.at(dir));
      return true;
    }
    if (seen.kind !== "folder") {
      return false;
    }
    if (ignoreCase) {
      const above = folderOf(dir);
      const name = dir.slice(above === "" ? 0 : above.length + 1);
      const compose = (text: string): string => (this.options.composeNames === true ? text.normalize("NFC") : text);
      const names = await this.disk.names(above === "" ? this.options.dir : this.at(above));
      if (!names.some((other) => compose(other) === compose(name))) {
        const other = names.find((one) => compose(one).toLowerCase() === compose(name).toLowerCase());
        // Where the repository spells the folder in both ways, it stays as it is
        if (other !== undefined && ![...joined.keys()].some((path) => compose(path).startsWith(`${compose(join(above, other))}/`))) {
          await this.disk.move(this.at(join(above, other)), this.at(dir));
        }
      }
    }
    return true;
  }

  /** Puts the files that wait into the vault, and takes out what goes. Returns the files that changed in the meantime, which are left as they are. */
  private async place(
    at: Opened,
    what: { vault: Entries; joined: Entries; writes: string[]; removes: string[]; dropped: Set<string>; replaced: Set<string>; merged: Set<string> },
    result: SyncResult,
  ): Promise<Set<string>> {
    const { disk, options, git } = this;
    const { vault, joined, writes, removes } = what;
    const left = new Set<string>();
    if (writes.length + removes.length === 0) {
      return left;
    }
    const progress = options.onProgress ?? (() => undefined);
    const total = writes.length + removes.length;
    let done = 0;
    progress({ step: "taking", done, total });

    // A file is only written over while it is as it was read: seen first, then asked about, and seen again right before
    const seen = new Map<string, Seen | null>();
    await each([...writes, ...removes], async (path) => {
      seen.set(path, await this.seen(path));
    });
    const index = `${at.place}/index`;
    const touched = new Set(await git.list(["diff-files", "-z", "--name-only", "--ignore-submodules"], { index }));
    let steadyAt = 0;
    const isAsRead = async (path: string): Promise<boolean> => {
      if (Date.now() - steadyAt > STEADY_MS) {
        await this.steady(at);
        steadyAt = Date.now();
      }
      await options.flush?.(path);
      const now = await this.seen(path);
      if (now === null) {
        return !vault.has(path);
      }
      return vault.has(path) && !touched.has(path) && now.stamp === seen.get(path)?.stamp;
    };
    const busy = (path: string): void => {
      left.add(path);
      result.busy.push(path);
    };

    /** A file that only changes capital letters of its name is written under the new one, and does not go */
    const fold = this.fold(at);
    const removed = new Map(removes.map((path) => [fold(path), path]));
    const twins = new Map(writes.flatMap((path) => (removed.has(fold(path)) ? [[path, removed.get(fold(path))!] as const] : [])));
    const paired = new Set(twins.values());

    const gone: string[] = [];
    for (const path of removes) {
      if (paired.has(path) || !inVault(vault.get(path)!)) {
        continue;
      }
      // Where a link pointed is in the history, unless only this device had it
      const goes = (): Promise<void> => (vault.get(path)?.mode === MODE_LINK && !what.dropped.has(path) ? options.fs.remove(path) : this.putAway(path));
      if (!(await isAsRead(path)) || !(await ifAllowed(() => goes().then(() => true)))) {
        busy(path);
      } else {
        gone.push(path);
        (what.dropped.has(path) ? result.dropped : result.deletedHere).push(path);
      }
      progress({ step: "taking", done: ++done, total });
    }
    await removeEmptied(options.fs, gone);

    for (const path of writes) {
      progress({ step: "taking", done: ++done, total });
      const entry = joined.get(path)!;
      if (!inVault(entry)) {
        // A repository inside the repository: git makes its folder, and leaves it empty
        if (!(await this.folder(path, joined, at.ignoreCase))) {
          busy(path);
        }
        continue;
      }
      const twin = twins.get(path);
      if (twin !== undefined) {
        const loose = what.dropped.has(twin) || what.replaced.has(path);
        const turn = async (): Promise<boolean> => {
          await (loose ? this.putAway(twin) : disk.move(this.at(twin), this.at(path)));
          return this.put(`${at.place}/stage/${path}`, path, !loose, entry);
        };
        if (!(await this.folder(folderOf(path), joined, at.ignoreCase)) || !(await isAsRead(twin)) || !(await ifAllowed(turn))) {
          busy(path);
          left.add(twin);
          continue;
        }
        await removeEmptied(options.fs, [twin]);
      } else {
        if (!(await this.folder(folderOf(path), joined, at.ignoreCase)) || ((await disk.see(this.at(path)))?.kind === "folder" && !(await disk.removeFolder(this.at(path)))) || !(await isAsRead(path))) {
          busy(path);
          continue;
        }
        const loose = vault.has(path) && (what.dropped.has(path) || what.replaced.has(path));
        const turn = async (): Promise<boolean> => {
          if (loose) {
            // In no commit, so it goes where a person can get it back. One that is written again after that stays.
            await this.putAway(path);
          }
          return this.put(`${at.place}/stage/${path}`, path, vault.has(path) && !loose, entry);
        };
        if (!(await ifAllowed(turn))) {
          busy(path);
          continue;
        }
      }
      (what.dropped.has(path) ? result.dropped : what.merged.has(path) ? result.merged : result.downloaded).push(path);
      if (what.replaced.has(path)) {
        result.replaced.push(path);
      }
    }
    return left;
  }

  /** Puts a file that waits into the vault, in one step. False if a file came to be there that was not there before. */
  private async put(from: string, path: string, over: boolean, entry: Entry): Promise<boolean> {
    const { disk } = this;
    const to = this.at(path);
    try {
      if (!over && entry.mode === MODE_LINK && (await disk.see(to)) !== null) {
        return false;
      }
      // A link cannot be given a second name on every disk
      if (over || entry.mode === MODE_LINK) {
        await disk.move(from, to);
        return true;
      }
      return await disk.moveNew(from, to);
    } catch (error) {
      if ((error as { code?: string }).code !== "EXDEV") {
        throw error;
      }
    }
    // The folder of git is on another disk: the file goes beside its place first
    const source = to + PART;
    await disk.remove(source);
    await disk.copy(from, source);
    if (over || entry.mode === MODE_LINK) {
      await disk.move(source, to);
    } else if (!(await disk.moveNew(source, to))) {
      await disk.remove(source);
      return false;
    }
    await disk.remove(from);
    return true;
  }

  private async putAway(path: string): Promise<void> {
    const { fs } = this.options;
    await (fs.discard === undefined ? fs.remove(path) : fs.discard(path));
  }

  /** Brings the index and the branch of the person up to the commit that the vault holds now. */
  private async settle(at: Opened, scan: Scan, joined: Entries, to: string): Promise<void> {
    const { git } = this;
    await this.steady(at);
    const differs = [...new Set([...scan.index.keys(), ...joined.keys()])].filter((path) => !same(scan.index.get(path), joined.get(path)) || scan.noted.has(path));
    if (differs.length > 0) {
      await this.patiently(async () => {
        // What somebody staged while the sync ran stays staged
        const now = parseEntries(await git.list(["ls-files", "-s", "-z"]));
        const paths = differs.filter((path) => same(now.get(path), scan.index.get(path)));
        const lines = paths.map((path) => indexLine(path, joined.get(path), to));
        await git.do(["update-index", "--add", "--replace", "-z", "--index-info"], { set: ["core.ignorecase=false"], input: lines.sort().join("") });
      });
    }
    for (const flag of ["assume-unchanged", "skip-worktree"] as const) {
      const paths = [...new Set([...differs, ...scan.unflagged])].filter((path) => scan.flags.get(path) === flag && joined.has(path));
      if (paths.length > 0) {
        await this.patiently(() => git.do(["update-index", `--${flag}`, "-z", "--stdin"], { input: toLines(paths) }));
      }
    }
    if (to !== at.head) {
      // Only from where it was: a commit that somebody made in the meantime stays
      try {
        await this.patiently(() => git.do(["update-ref", "-m", "piecemeal-git: sync", at.ref, to, at.head ?? "0".repeat(to.length)]));
      } catch (error) {
        throw (await this.oidOf(at.ref)) === at.head ? error : new NotNowError(MOVED);
      }
    }
    if (differs.length > 0) {
      // So that the next look at the files does not read them again. Nothing depends on it.
      await git.do(["update-index", "-q", "--refresh"], { ok: [0, 1, 128] }).catch(() => undefined);
    }
  }

  /** What the plugin kept while it synced without git goes out of the vault: it would mislead a sync without git later. */
  private async putBeforeAway({ place }: Opened): Promise<void> {
    const { disk } = this;
    const { dir } = this.options.before!;
    const to = `${place}/before-git`;
    try {
      await disk.remove(to);
      try {
        await disk.move(this.at(dir), to);
      } catch {
        await disk.remove(this.at(dir));
      }
      this.log(`${dir} is not needed any more, and went to ${to}`);
    } catch (error) {
      this.log(`${dir} could not be put away: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // --- What a person looks at, and decides ------------------------------------

  /** What is not as in the last commit. */
  async localChanges(): Promise<LocalChanges> {
    const at = await this.open(false);
    if (at.head === null) {
      return { synced: false, changes: [] };
    }
    const { found, renamed } = await this.look(at);
    const paths = new Map<string, Entry | null>();
    for (const { path, before, unmerged } of found) {
      if (!this.excluded(path) && !unmerged) {
        paths.set(path, before ?? paths.get(path) ?? null);
      }
    }
    if (renamed.size > 0) {
      const head = await this.files(at.head);
      for (const [from, to] of renamed) {
        paths.set(from, head.get(from) ?? null);
        paths.set(to, null);
      }
    }
    const sizes = await this.sizes([...paths.values()].flatMap((entry) => (entry === null ? [] : [entry.oid])));
    const changes: LocalChange[] = [];
    await each(paths, async ([path, before]) => {
      const seen = renamed.has(path) ? null : await this.seen(path);
      const size = seen?.kind === "file" || seen?.kind === "link" ? seen.size : null;
      if (before !== null || size !== null) {
        changes.push({
          path,
          kind: before === null ? "new" : size === null ? "removed" : "changed",
          before,
          beforeSize: before === null ? null : (sizes.get(before.oid) ?? null),
          size,
        });
      }
    });
    return { synced: true, changes: changes.sort(byPath) };
  }

  /** What the repository holds of a file, as it would be in the vault. */
  async content(path: string, oid: string): Promise<Uint8Array> {
    return (await this.git.do(["cat-file", "--filters", `--path=${path}`, oid])).out;
  }

  /**
   * Writes versions of the repository into the vault. What the files held goes where a person can get it back.
   * @param of the commit whose `.gitattributes` say how: without them git would write what it holds of a file with a filter
   */
  private async putBack(at: Opened, files: Entries, of: string | null): Promise<void> {
    // Not where the files of a sync wait: what a sync that was stopped left there tells the next one how far it came
    const back = `${at.place}/back`;
    await this.stage(at, back, new Map([...attributesIn(await this.files(of)), ...files]), [...files.keys()]);
    for (const [path, entry] of files) {
      if ((await this.seen(path)) !== null) {
        await this.putAway(path);
      }
      const inTheWay = (await this.seen(path))?.kind === "folder" && !(await this.disk.removeFolder(this.at(path)));
      if (inTheWay || !(await this.folder(folderOf(path), files, false)) || !(await this.put(`${back}/${path}`, path, false, entry))) {
        throw new Error(`${path} could not be written: something else has its name.`);
      }
    }
    await this.disk.remove(back);
  }

  async revert(changes: LocalChange[]): Promise<{ reverted: string[]; left: string[] }> {
    const at = await this.open(true);
    const files: Entries = new Map(changes.flatMap(({ path, before }) => (before === null ? [] : [[path, before] as const])));
    await this.options.beforeWrite?.(changes.map((change) => change.path));
    const added = changes.filter((change) => change.before === null).map((change) => change.path);
    for (const path of added) {
      if ((await this.seen(path)) !== null) {
        await this.putAway(path);
      }
    }
    // Before the others: a file can have been where a folder of new ones is
    await removeEmptied(this.options.fs, added);
    await this.putBack(at, files, at.head);
    // What was staged of them goes with the change
    const staged = parseEntries(await this.git.list(["ls-files", "-s", "-z"]));
    const lines = changes.flatMap(({ path, before }) =>
      same(staged.get(path), before ?? undefined) ? [] : [indexLine(path, before, at.head!)],
    );
    if (lines.length > 0) {
      await this.patiently(() => this.git.do(["update-index", "--add", "--replace", "-z", "--index-info"], { set: ["core.ignorecase=false"], input: lines.sort().join("") }));
    }
    return { reverted: changes.map((change) => change.path), left: [] };
  }

  async conflicts(): Promise<Conflict[]> {
    const at = await this.open(false);
    const { conflicts } = await this.kept(at);
    if (conflicts === undefined || (at.head !== null && at.head !== conflicts.head && (await this.isAncestor(conflicts.commit, at.head)))) {
      // None, or a merge that the person made with git settled them. With no new commit they wait, also
      // where the last one has what came: the file was changed while the sync wrote.
      return [];
    }
    return Object.entries(conflicts.files).map(([path, { oid, mode, size }]) => ({ path, theirs: { oid, mode }, theirsSize: size }));
  }

  /** Settles files that the sync waits for, as `resolve` in `sync.ts` does. */
  async resolve(choices: Map<string, Choice>): Promise<void> {
    const at = await this.open(true);
    const kept = await this.kept(at);
    const waiting = kept.conflicts?.files ?? {};
    for (const path of choices.keys()) {
      if (!Object.hasOwn(waiting, path)) {
        throw new Error(`${path} does not wait to be settled.`);
      }
    }
    const written = [...choices].filter(([, choice]) => choice !== "mine").map(([path]) => path);
    if (written.length > 0) {
      await this.options.beforeWrite?.(written);
    }
    const head = await this.files(at.head);
    const entryOf = ({ oid, mode }: Entry): Entry => ({ oid, mode });
    // The version of the repository is what the file is made from now, whatever it holds
    const note = async (paths: string[]): Promise<void> => {
      for (const path of paths) {
        (kept.bases ??= {})[path] = { base: entryOf(waiting[path]), at: head.get(path) ?? null };
        delete waiting[path];
        delete kept.moving?.was[path];
      }
      if (Object.keys(waiting).length === 0) {
        delete kept.conflicts;
      }
      await this.keep(at, kept);
    };
    const theirs = [...choices].filter(([, choice]) => choice === "theirs").map(([path]) => path);
    await this.putBack(at, new Map(theirs.map((path) => [path, entryOf(waiting[path])])), kept.conflicts?.commit ?? at.head);
    await note(theirs);
    for (const [path, choice] of choices) {
      if (choice === "theirs") {
        continue;
      }
      if (choice !== "mine") {
        await this.putAway(path);
        await this.options.fs.write(path, choice);
      }
      await note([path]);
    }
  }

  /** The branches of the server, and the one that it opens with. */
  async branches(): Promise<{ names: string[]; opensWith?: string }> {
    const at = await this.open(false);
    const up = await this.upstream(at);
    const said = await this.git.ask(["ls-remote", "--symref", this.server(up), "HEAD", "refs/heads/*"], this.loginFor());
    const lines = decode(said.out).split(/\r?\n/);
    return {
      names: lines.flatMap((line) => /\trefs\/heads\/(.+)$/.exec(line)?.[1] ?? []),
      opensWith: lines.flatMap((line) => /^ref: refs\/heads\/(.+)\tHEAD$/.exec(line)?.[1] ?? [])[0],
    };
  }
}
