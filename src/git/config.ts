import { verdict } from "./ignore.ts";

/** What the settings of git say about a folder. What they do not say is undefined. */
export interface GitSettings {
  /** The address that git fetches from, as it stands in the settings: often one for SSH */
  address?: string;
  /** The branch of that repository that the one checked out here follows */
  branch?: string;
  authorName?: string;
  authorEmail?: string;
  /** What git runs in place of `ssh`, as a line for a shell */
  sshCommand?: string;
}

/** The files of a computer, by paths from its root. `/` separates folders on Windows too. */
export interface ComputerFiles {
  /** The text of a file, or null if there is no file of that name */
  read(path: string): Promise<string | null>;
  /** The folder of the person whose computer it is */
  home: string;
  /** Where programs keep their settings, if the computer names another place than `.config` in that folder */
  configHome?: string;
}

/** The values of the settings by their names, the one that counts last. The name of a remote or a branch keeps its capital letters. */
type Values = Map<string, string[]>;

/** As deep as git follows files that name further files */
const MAX_INCLUDES = 10;

const ESCAPED: Record<string, string> = { n: "\n", t: "\t", b: "\b" };

/** The settings of a file in their order. One without a value is left out: only what is on or off is written so. */
export function parseConfig(text: string): [name: string, value: string][] {
  const out: [string, string][] = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let section = "";
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const head = /^\s*\[([\w.-]+)(?:\s+"((?:\\.|[^"\\])*)")?\]/.exec(line);
    if (head !== null) {
      section = head[1].toLowerCase() + (head[2] === undefined ? "" : `.${head[2].replace(/\\(.)/g, "$1")}`);
      line = line.slice(head[0].length);
    }
    const key = /^\s*([A-Za-z][\w-]*)\s*=\s*/.exec(line);
    if (key === null) {
      continue;
    }
    let rest = line.slice(key[0].length);
    let value = "";
    /** How much of the value stays: blanks at its end do not, unless they are in quotes */
    let kept = 0;
    let quoted = false;
    for (let at = 0; at < rest.length; at++) {
      const c = rest[at];
      if (c === "\\" && at + 1 === rest.length) {
        // The value goes on in the next line
        rest = lines[++i] ?? "";
        at = -1;
      } else if (c === "\\") {
        const next = rest[++at];
        value += ESCAPED[next] ?? next;
        kept = value.length;
      } else if (c === '"') {
        quoted = !quoted;
        kept = value.length;
      } else if (!quoted && (c === "#" || c === ";")) {
        break;
      } else {
        value += c;
        if (quoted || !/\s/.test(c)) {
          kept = value.length;
        }
      }
    }
    out.push([`${section}.${key[1].toLowerCase()}`, value.slice(0, kept)]);
  }
  return out;
}

/** A path that a file names, which may start at the home folder or at the folder of that file. */
function resolve(path: string, folder: string, home: string): string {
  if (path.startsWith("~/")) {
    return home + path.slice(1);
  }
  return /^(?:[\\/]|[A-Za-z]:)/.test(path) ? path : `${folder}/${path}`;
}

/**
 * True if a file that is taken on a condition is taken for this repository.
 * Only the condition on the place of the repository is known, which is what
 * gives the folders of one job another name and email than the rest.
 */
function applies(condition: string, gitDir: string, folder: string, home: string): boolean {
  const parts = /^gitdir(\/i)?:(.+)$/.exec(condition);
  if (parts === null) {
    return false;
  }
  let pattern = parts[2];
  if (/^(?:~\/|\.\/|\/|[A-Za-z]:)/.test(pattern)) {
    pattern = `/${resolve(pattern.replace(/^\.\//, ""), folder, home).replace(/\\/g, "/").replace(/^\//, "")}`;
  } else {
    pattern = `**/${pattern}`;
  }
  if (pattern.endsWith("/")) {
    pattern += "**";
  }
  const path = gitDir.replace(/\\/g, "/").replace(/^\//, "");
  const sameCase = (text: string): string => (parts[1] === undefined ? text : text.toLowerCase());
  return verdict(sameCase(pattern))(sameCase(path), false) === true;
}

/** Adds what a file says, and the files that it names, each where it is named. */
async function addFile(values: Values, path: string, gitDir: string, files: ComputerFiles, depth = 0): Promise<void> {
  const text = await files.read(path);
  if (text === null) {
    return;
  }
  const folder = path.replace(/[\\/][^\\/]*$/, "");
  for (const [name, value] of parseConfig(text)) {
    const condition = /^includeif\.(.*)\.path$/s.exec(name);
    if (name === "include.path" || (condition !== null && applies(condition[1], gitDir, folder, files.home))) {
      if (depth < MAX_INCLUDES) {
        await addFile(values, resolve(value, folder, files.home), gitDir, files, depth + 1);
      }
      continue;
    }
    values.set(name, [...(values.get(name) ?? []), value]);
  }
}

/** The address that git makes of one: a setting may put another start in the place of the longest one that fits. */
function rewritten(address: string, values: Values): string {
  let from = "";
  let to = "";
  for (const [name, starts] of values) {
    const base = /^url\.(.*)\.insteadof$/s.exec(name);
    for (const start of base === null ? [] : starts) {
      if (address.startsWith(start) && start.length > from.length) {
        from = start;
        to = base?.[1] ?? "";
      }
    }
  }
  return to + address.slice(from.length);
}

/**
 * The remote that a branch follows, and the branch there. As git does for one
 * that follows none: the only remote, or else "origin", and the same name.
 * @param names the names of all settings
 * @param last the value of a setting that counts
 */
export function followed<Here extends string | undefined>(here: Here, names: Iterable<string>, last: (name: string) => string | undefined): { follows: boolean; remotes: string[]; remote: string; branch: string | Here } {
  const remotes = [...names].flatMap((name) => /^remote\.(.+)\.url$/s.exec(name)?.[1] ?? []);
  const named = here === undefined ? undefined : last(`branch.${here}.remote`);
  const follows = named !== undefined && remotes.includes(named);
  return {
    follows,
    remotes,
    remote: follows ? named : remotes.length === 1 ? remotes[0] : "origin",
    branch: (follows ? last(`branch.${here}.merge`)?.replace(/^refs\/heads\//, "") : undefined) ?? here,
  };
}

/**
 * Reads what the settings of git say about a folder: those of the repository
 * and those of the person, from their files, since there may be no git program
 * to ask. Those of the whole computer hold nothing of this, and are not read.
 *
 * @param dir the folder, which has to be the top of the repository
 * @returns null if the folder is not the top of one
 */
export async function gitSettings(dir: string, files: ComputerFiles): Promise<GitSettings | null> {
  // A worktree and a submodule have a file there, which says where the folder is
  const pointer = /^gitdir: (.+?)\s*$/.exec((await files.read(`${dir}/.git`)) ?? "");
  const gitDir = pointer === null ? `${dir}/.git` : resolve(pointer[1], dir, files.home);
  const head = await files.read(`${gitDir}/HEAD`);
  if (head === null) {
    return null;
  }
  // A worktree shares the settings of the repository that it is of
  const common = (await files.read(`${gitDir}/commondir`))?.trim();
  const shared = common === undefined ? gitDir : resolve(common, gitDir, files.home);

  const values: Values = new Map();
  for (const path of [`${files.configHome ?? `${files.home}/.config`}/git/config`, `${files.home}/.gitconfig`, `${shared}/config`]) {
    await addFile(values, path, gitDir, files);
  }
  const last = (name: string): string | undefined => values.get(name)?.at(-1);

  const here = /^ref: refs\/heads\/(.+?)\s*$/.exec(head)?.[1];
  const { remote, branch } = followed(here, values.keys(), last);
  const address = values.get(`remote.${remote}.url`)?.[0];
  return {
    address: address === undefined ? undefined : rewritten(address, values),
    branch,
    authorName: last("user.name"),
    authorEmail: last("user.email"),
    sshCommand: last("core.sshcommand"),
  };
}
