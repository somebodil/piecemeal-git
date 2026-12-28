import { decode, encode } from "./bytes.ts";
import { type Fs } from "./fs.ts";
import { merge3 } from "./merge.ts";

export const BLOCK_START = "# >>> Piecemeal Git: too large to send from this device";
export const BLOCK_END = "# <<< Piecemeal Git";

/**
 * What one `.gitignore` says about a path, which is relative to the folder of
 * that file: true to leave it out, false to keep it after all, and undefined
 * when no line of the file matches. The folders above the path are not looked at.
 */
export type Verdict = (path: string, isDir: boolean) => boolean | undefined;

interface Rule {
  negated: boolean;
  dirOnly: boolean;
  regex: RegExp;
  /** For a pattern that ends in `/**`: git takes the folder itself to match too */
  folder?: RegExp;
}

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\/]/g;

/** The kinds of letters that can be named in brackets, as in `[[:digit:]]`. For git only those of ASCII are of a kind. */
const KINDS: Record<string, string> = {
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  blank: " \\t",
  cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@\\[-`{-~",
  space: "\\s",
  upper: "A-Z",
  xdigit: "0-9A-Fa-f",
};

/**
 * What stands in brackets from `start` on, as git reads it: letters, runs of
 * letters like `a-z`, and kinds of letters. Null if they are never closed.
 * @returns a regular expression for one such letter, and where the closing bracket is
 */
function letters(line: string, start: number): { regex: string; end: number } | null {
  let at = start;
  const not = line[at] === "!" || line[at] === "^";
  if (not) {
    at++;
  }
  const one = (c: string): string => c.replace(/[\\\]^-]/g, "\\$&");
  /** The letter that stands at `at`, which a backslash may come before */
  const letter = (): string | undefined => line[line[at] === "\\" ? ++at : at];
  let body = "";
  // A closing bracket that comes first is one of the letters
  for (let first = true; first || line[at] !== "]"; first = false, at++) {
    const kind = /^\[:([a-z]+):\]/.exec(line.slice(at));
    if (kind !== null) {
      if (!Object.hasOwn(KINDS, kind[1])) {
        return null;
      }
      body += KINDS[kind[1]];
      at += kind[0].length - 1;
      continue;
    }
    const from = letter();
    if (from === undefined) {
      return null;
    }
    if (line[at + 1] !== "-" || line[at + 2] === undefined || line[at + 2] === "]") {
      body += one(from);
      continue;
    }
    at += 2;
    const to = letter();
    if (to === undefined) {
      return null;
    }
    // From one to an earlier one, as in `[z-a]`, fits nothing
    body += from <= to ? `${one(from)}-${one(to)}` : "";
  }
  // Whatever it says, it does not stand for the slash between two names
  return { regex: `(?!\\/)[${not ? "^" : ""}${body}]`, end: at };
}

/** One line of `.gitignore` as a rule, or null for a comment, an empty line, and one that can match nothing. */
function compile(raw: string): Rule | null {
  let line = raw.replace(/\r$/, "");
  // Spaces at the end do not count, unless a backslash keeps the last one
  let end = line.length;
  while (end > 0 && line[end - 1] === " " && line[end - 2] !== "\\") {
    end--;
  }
  line = line.slice(0, end);
  if (line === "" || line.startsWith("#")) {
    return null;
  }
  const negated = line.startsWith("!");
  if (negated) {
    line = line.slice(1);
  }
  const dirOnly = line.endsWith("/");
  if (dirOnly) {
    line = line.slice(0, -1);
  }
  // A slash anywhere but at the end ties the pattern to the folder of the file
  const anchored = line.includes("/");
  if (line.startsWith("/")) {
    line = line.slice(1);
  }
  let out = "";
  let folder: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\") {
      if (i + 1 === line.length) {
        // A backslash with nothing after it fits nothing for git
        return null;
      }
      out += line[++i].replace(REGEX_SPECIAL, "\\$&");
    } else if (c === "*") {
      if (line[i + 1] === "*") {
        const before = i === 0 || line[i - 1] === "/";
        const after = i + 2 === line.length || line[i + 2] === "/";
        if (before && after) {
          if (i + 2 === line.length) {
            if (out.endsWith("\\/")) {
              folder = out.slice(0, -2);
            }
            out += ".*";
            i += 1;
          } else {
            out += "(?:.*/)?";
            i += 2;
          }
          continue;
        }
        i += 1;
      }
      out += "[^/]*";
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "[") {
      const found = letters(line, i + 1);
      if (found === null) {
        // Never closed: fits nothing for git either
        return null;
      }
      out += found.regex;
      i = found.end;
    } else {
      out += c.replace(REGEX_SPECIAL, "\\$&");
    }
  }
  const whole = (body: string): RegExp => new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`);
  return { negated, dirOnly, regex: whole(out), folder: folder === undefined ? undefined : whole(folder) };
}

/** The lines of one `.gitignore`. The last line that matches a path decides. */
export function verdict(gitignore: string): Verdict {
  const rules = gitignore
    .split("\n")
    .map(compile)
    .filter((rule) => rule !== null);
  return (path, isDir) => {
    let ignored: boolean | undefined;
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) {
        continue;
      }
      if (rule.regex.test(path) || (isDir && rule.folder?.test(path) === true)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  };
}

/** A line of `.gitignore` that matches this one path and nothing else. */
export function escapePattern(path: string): string {
  const escaped = path.replace(/[\\*?[]/g, "\\$&").replace(/ $/, "\\ ");
  return `/${escaped}`;
}

/** The path that a line of `escapePattern` stands for, or null for any other line. */
function pathOf(line: string): string | null {
  const path = line.slice(1).replace(/\\(.)/g, "$1");
  return escapePattern(path) === line ? path : null;
}

/** Where the lines of the part of `.gitignore` are that the plugin keeps, without the two that mark it. Null if there is no such part. */
function blockOf(lines: string[]): { start: number; end: number } | null {
  const start = lines.indexOf(BLOCK_START);
  const end = start < 0 ? -1 : lines.indexOf(BLOCK_END, start);
  return end < 0 ? null : { start: start + 1, end };
}

/**
 * Adds paths to the part of `.gitignore` that the plugin keeps. The rest of
 * the file is left as it is, and so is what the part holds already.
 */
export function addToBlock(gitignore: string, paths: string[]): string {
  const lines = gitignore === "" ? [] : gitignore.replace(/\n$/, "").split("\n");
  let block = blockOf(lines);
  if (block === null) {
    if (lines.length > 0 && lines[lines.length - 1] !== "") {
      lines.push("");
    }
    lines.push(BLOCK_START, BLOCK_END);
    block = { start: lines.length - 1, end: lines.length - 1 };
  }
  const have = new Set(lines.slice(block.start, block.end));
  const added = paths.map(escapePattern).filter((line) => !have.has(line));
  lines.splice(block.end, 0, ...added);
  return `${lines.join("\n")}\n`;
}

/** The paths in the part of `.gitignore` that the plugin keeps. */
export function blockPaths(gitignore: string): string[] {
  const lines = gitignore.split("\n");
  const block = blockOf(lines);
  return block === null ? [] : lines.slice(block.start, block.end).flatMap((line) => pathOf(line) ?? []);
}

/** Takes paths out of the part of `.gitignore` that the plugin keeps, and the part itself once it holds nothing. */
export function takeFromBlock(gitignore: string, paths: string[]): string {
  const lines = gitignore.split("\n");
  const block = blockOf(lines);
  if (block === null) {
    return gitignore;
  }
  const out = new Set(paths.map(escapePattern));
  const left = lines.slice(block.start, block.end).filter((line) => !out.has(line));
  if (left.length > 0) {
    lines.splice(block.start, block.end - block.start, ...left);
  } else {
    // With the blank line that was put before it
    const from = block.start - 1;
    const blank = from > 0 && lines[from - 1] === "" ? 1 : 0;
    lines.splice(from - blank, block.end + 1 - from + blank);
  }
  return lines.join("\n");
}

/**
 * Puts together what two sides made of a `.gitignore` where they meet in the
 * part that the plugin keeps, as they do when one device adds a file to it
 * and another takes one out. Null if the rest of it cannot be put together.
 */
export function mergeIgnore(base: Uint8Array, ours: Uint8Array, theirs: Uint8Array): Uint8Array | null {
  const kept: Set<string>[] = [];
  // The part is the same on all three, for the lines around it to be put together
  const [b, o, t] = [base, ours, theirs].map((data) => {
    const lines = decode(data).split("\n");
    const block = blockOf(lines);
    kept.push(new Set(block === null ? [] : lines.splice(block.start, block.end - block.start)));
    return encode(lines.join("\n"));
  });
  const merged = merge3(b, o, t);
  if (merged === null) {
    return null;
  }
  const [was, mine, yours] = kept;
  const body = [...new Set([...mine, ...yours])].filter((line) => !was.has(line) || (mine.has(line) && yours.has(line)));
  const text = decode(merged);
  if (body.length === 0) {
    return encode(takeFromBlock(text, []));
  }
  // One side may have taken out the last of it, and the whole part with it
  const lines = addToBlock(text, []).split("\n");
  lines.splice(blockOf(lines)!.start, 0, ...body);
  return encode(lines.join("\n"));
}

/**
 * Takes files out of the part of the `.gitignore` of the vault that the
 * plugin keeps, once they can go from this device: another one wrote them
 * there, as too large for it.
 * @param goes true for a file that is here and is not too large
 * @returns how many files that were
 */
export async function takeOver(fs: Pick<Fs, "read" | "write">, goes: (path: string) => Promise<boolean>): Promise<number> {
  const data = await fs.read(".gitignore");
  const text = data === null ? "" : decode(data);
  const over: string[] = [];
  for (const path of blockPaths(text)) {
    if (await goes(path)) {
      over.push(path);
    }
  }
  if (over.length > 0) {
    await fs.write(".gitignore", encode(takeFromBlock(text, over)));
  }
  return over.length;
}
