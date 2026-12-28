import { decode, encode } from "./bytes.ts";
import { type Ended, type Run } from "./own.ts";

/** The oldest git that does what is asked of it here */
export const OLDEST_GIT = [2, 25] as const;

/** How long git may say nothing at a job that asks no server, and at one that does. Both tell how far they are. */
const QUIET_MS = 10 * 60_000;
const QUIET_NETWORK_MS = 3 * 60_000;

/** What another program may have left in the environment, and what would send git to another repository than the one of the vault */
const FOREIGN = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_CEILING_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_LITERAL_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_EXTERNAL_DIFF",
  "GIT_TRACE",
] as const;

/** How far git was with each of its steps, which says nothing of why it failed */
const PROGRESS = /(?:remote: )?(?:[A-Z][a-z]+ (?:objects|deltas):\s+\d+%?(?: \([^)]*\))?(?:, [\d.]+ \S+ \| [\d.]+ \S+)?(?:, done\.)?|Delta compression using up to \d+ threads?|Total \d+ \(delta \d+\), reused \d+ \(delta \d+\)(?:, pack-reused \d+(?: \(from \d+\))?)?)\s*/g;

/** Thrown when git could not do what it was asked. */
export class GitError extends Error {
  /** What git said, without a password that an address may hold */
  readonly said: string;
  /** What git printed as its result until then */
  readonly printed: string;
  readonly code: number | null;

  constructor(what: string, ended: Ended) {
    const said = ended.said.replace(PROGRESS, "").replace(/(\/\/)[^/@\s]*@/g, "$1");
    super(ended.tooLong === true ? `git ${what} said nothing for minutes, and was ended.` : `git ${what} failed: ${said === "" ? `it ended with ${ended.code}` : said}`);
    this.said = said;
    this.printed = decode(ended.out);
    this.code = ended.code;
  }
}

/** The version of the git program as numbers, or null where there is none that can be run. */
export async function gitVersion(run: Run, program = "git"): Promise<number[] | null> {
  try {
    const { code, out } = await run({ program, args: ["--version"], input: new Uint8Array(0), env: {} });
    const found = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(decode(out));
    return code !== 0 || found === null ? null : found.slice(1).map((part) => Number(part ?? 0));
  } catch {
    return null;
  }
}

export function isAtLeast(version: readonly number[], [major, minor]: readonly [number, number]): boolean {
  return version[0] > major || (version[0] === major && version[1] >= minor);
}

export interface Asked {
  input?: string | Uint8Array;
  /** The file that stands for the index of the repository */
  index?: string;
  env?: Record<string, string>;
  /** Settings of git for this one job */
  set?: string[];
  /** The codes that are no failure. Without it, 0. */
  ok?: number[];
  onSaid?: (text: string) => void;
}

/** The git program, in the folder of a vault, so that it asks nobody anything and leaves alone what it was not asked about. */
export class Git {
  readonly windows: boolean;
  private readonly run: Run;
  private readonly program: string;
  private readonly always: string[];
  private readonly env: Record<string, string | undefined>;
  /** What git runs in place of `ssh`, as its settings and the environment say. Undefined for `ssh` itself. */
  sshCommand: string | undefined;

  /**
   * @param program where the git program is, or its name
   * @param composeNames true on a Mac: names are taken with their letters in one piece
   * @param windows true on Windows
   */
  constructor(run: Run, { program = "git", composeNames, windows }: { program?: string; composeNames: boolean; windows: boolean }) {
    this.windows = windows;
    this.run = run;
    this.program = program;
    const set = [
      // The repository is the person's: when it is tidied up is not for a sync to say
      "gc.auto=0",
      "maintenance.auto=false",
      // A helper that is started here would hold on to what it was started with
      "core.fsmonitor=false",
      // An index that is only used here stays in one file
      "core.splitIndex=false",
      ...(composeNames ? ["core.precomposeunicode=true"] : []),
      ...(windows ? ["core.longpaths=true"] : []),
    ];
    this.always = set.flatMap((one) => ["-c", one]);
    this.env = {
      ...Object.fromEntries(FOREIGN.map((name) => [name, undefined])),
      // What git says is read here, so it is to say it in the language that it is written in
      LANGUAGE: "en",
      // Nobody is there to answer
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
      SSH_ASKPASS_REQUIRE: "never",
      GCM_INTERACTIVE: "never",
      GIT_EDITOR: ":",
      // A look does not write
      GIT_OPTIONAL_LOCKS: "0",
    };
  }

  /** Runs git, whatever becomes of it. */
  private start(args: string[], asked: Asked, env: Record<string, string>, quiet: number): Promise<Ended> {
    const { input, index } = asked;
    return this.run({
      program: this.program,
      args: [...this.always, ...(asked.set ?? []).flatMap((one) => ["-c", one]), ...args],
      input: typeof input === "string" ? encode(input) : (input ?? new Uint8Array(0)),
      // An index of our own may be written whenever git finds something out
      env: { ...this.env, ...(index === undefined ? {} : { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: "1" }), ...env, ...asked.env },
      quiet,
      onSaid: asked.onSaid,
    });
  }

  private static check(args: string[], asked: Asked, ended: Ended): Ended {
    if (ended.tooLong === true || ended.code === null || !(asked.ok ?? [0]).includes(ended.code)) {
      throw new GitError(args.find((arg) => /^[a-z][a-z-]+$/.test(arg)) ?? "", ended);
    }
    return ended;
  }

  async do(args: string[], asked: Asked = {}): Promise<Ended> {
    return Git.check(args, asked, await this.start(args, asked, {}, QUIET_MS));
  }

  /** What git prints, without the line break at its end. */
  async say(args: string[], asked: Asked = {}): Promise<string> {
    return decode((await this.do(args, asked)).out).replace(/\r?\n$/, "");
  }

  /** What git prints as a list, with a zero byte after each of its parts. */
  async list(args: string[], asked: Asked = {}): Promise<string[]> {
    const parts = decode((await this.do(args, asked)).out).split("\0");
    parts.pop();
    return parts;
  }

  /** Does what asks a server. */
  async ask(args: string[], asked: Asked = {}): Promise<Ended> {
    const env: Record<string, string> = {
      // A connection over which nothing comes for a minute is given up
      GIT_HTTP_LOW_SPEED_LIMIT: "1",
      GIT_HTTP_LOW_SPEED_TIME: "60",
    };
    const ssh = this.sshCommand ?? "ssh";
    // Programs that are not the one of OpenSSH do not know its options
    if (!/plink|putty|tortoise/i.test(ssh)) {
      env["GIT_SSH_COMMAND"] = `${ssh} -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15`;
    }
    return Git.check(args, asked, await this.start(args, asked, env, QUIET_NETWORK_MS));
  }
}

/** A line of `git status`. */
export interface Status {
  path: string;
  /** How the index differs from the last commit, and the file from the index: "." where it does not */
  index: string;
  file: string;
  /** The version of the last commit, or null where it has none */
  before: { oid: string; mode: string } | null;
  /** True for a repository inside the repository */
  repository: boolean;
  /** True for a file that a merge left in several versions */
  unmerged: boolean;
}

const NONE = /^0+$/;

/** Reads what `git status --porcelain=v2 -z` prints. A file that is not tracked has "?" for both letters. */
export function parseStatus(parts: string[]): Status[] {
  const out: Status[] = [];
  for (const part of parts) {
    const kind = part[0];
    if (kind === "?") {
      out.push({ path: part.slice(2), index: "?", file: "?", before: null, repository: part.endsWith("/"), unmerged: false });
    } else if (kind === "1" || kind === "u") {
      // Fields with a blank between two of them, and then the path, which may hold blanks
      const count = kind === "1" ? 8 : 10;
      let at = 0;
      const fields: string[] = [];
      for (let i = 0; i < count; i++) {
        const next = part.indexOf(" ", at);
        fields.push(part.slice(at, next));
        at = next + 1;
      }
      const [, letters, , headMode, indexMode, fileMode, headOid] = fields;
      out.push({
        path: part.slice(at),
        index: letters[0],
        file: letters[1],
        before: kind === "u" || NONE.test(headOid) ? null : { oid: headOid, mode: headMode },
        repository: [headMode, indexMode, fileMode].includes("160000"),
        unmerged: kind === "u",
      });
    }
  }
  return out;
}

/** Reads lines like `100644 blob <id>\t<path>`, as `git ls-tree` prints them, and `100644 <id> 0\t<path>`, as `git ls-files -s` does. */
export function parseEntries(parts: string[]): Map<string, { oid: string; mode: string }> {
  const out = new Map<string, { oid: string; mode: string }>();
  for (const part of parts) {
    const tab = part.indexOf("\t");
    const fields = part.slice(0, tab).split(" ");
    out.set(part.slice(tab + 1), { mode: fields[0], oid: /^\d$/.test(fields[2]) ? fields[1] : fields[2] });
  }
  return out;
}
