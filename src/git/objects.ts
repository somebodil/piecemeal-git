import { compareBytes, concat, decode, encode, fromHex, toHex } from "./bytes.ts";
import { sha1 } from "./sha1.ts";

export type ObjectType = "commit" | "tree" | "blob" | "tag";

export interface GitObject {
  type: ObjectType;
  data: Uint8Array;
}

/** An object as git hashes and stores it: its type and size, a zero byte, its content. */
export function wrap(object: GitObject): Uint8Array {
  return concat([encode(`${object.type} ${object.data.length}\0`), object.data]);
}

export function unwrap(wrapped: Uint8Array): GitObject {
  const zero = wrapped.indexOf(0);
  if (zero < 0) {
    throw new Error("object: no header");
  }
  const [type, size] = decode(wrapped.subarray(0, zero)).split(" ");
  const data = wrapped.subarray(zero + 1);
  if (
    (type !== "commit" && type !== "tree" && type !== "blob" && type !== "tag") ||
    Number(size) !== data.length
  ) {
    throw new Error("object: bad header");
  }
  return { type, data };
}

export async function objectId(object: GitObject): Promise<string> {
  return sha1(wrap(object));
}

export const MODE_FILE = "100644";
export const MODE_EXECUTABLE = "100755";
export const MODE_TREE = "40000";
export const MODE_LINK = "120000";

/** The most bytes that a Mac takes for where a link points. Others take more. */
const MOST_OF_A_TARGET = 1023;

/** True if a link can point to this: where it cannot, no computer could make the link. */
export function canBeTarget(data: Uint8Array): boolean {
  return data.length > 0 && data.length <= MOST_OF_A_TARGET && !data.includes(0);
}

/**
 * The mode of a file that stands for a link, where links cannot be made. It
 * holds where the link points. Somebody who writes a note into it means a
 * note, so with another text than one line it is a file from then on.
 */
export function modeOfLinkFile(data: Uint8Array): string {
  return canBeTarget(data) && !data.includes(10) ? MODE_LINK : MODE_FILE;
}

export interface TreeEntry {
  mode: string;
  name: string;
  oid: string;
}

/** Fails for bytes that are no UTF-8, and keeps a mark of the byte order */
const nameDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * The name of a file or a folder. One that is not UTF-8 cannot be kept as it
 * is: it would go back under another name, and two such names could be one.
 */
function nameOf(bytes: Uint8Array): string {
  let name: string;
  try {
    name = nameDecoder.decode(bytes);
  } catch {
    throw new Error(`The repository holds a name that is not UTF-8, "${decode(bytes)}". Give it another name there, on a computer.`);
  }
  if (leadsAway(name)) {
    throw new Error(`The repository holds a file or a folder with the name "${name}", which git does not allow either: it could be written outside of the vault, or into its git repository. Nothing was synced.`);
  }
  return name;
}

/**
 * True for a name that no folder of a repository may hold: one that leads out
 * of its folder, and one that a disk takes for the folder of git. A server
 * mostly turns such names away, but does not have to.
 */
function leadsAway(name: string): boolean {
  // Windows ignores dots and blanks at the end of a name, and what comes after a colon. A Mac ignores some letters that are not seen.
  const plain = name
    .replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "")
    .replace(/:.*$/s, "")
    .replace(/[. ]+$/, "")
    .toLowerCase();
  return name === "" || name === "." || name === ".." || name.includes("/") || plain === ".git" || plain === "git~1";
}

export function parseTree(data: Uint8Array): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    const zero = data.indexOf(0, space);
    if (space < 0 || zero < 0 || zero + 21 > data.length) {
      throw new Error("tree: cut off");
    }
    entries.push({
      mode: decode(data.subarray(pos, space)),
      name: nameOf(data.subarray(space + 1, zero)),
      oid: toHex(data.subarray(zero + 1, zero + 21)),
    });
    pos = zero + 21;
  }
  return entries;
}

/** Writes a tree with its entries in the order of git: by name, a folder as if its name ended in a slash. */
export function serializeTree(entries: TreeEntry[]): Uint8Array {
  const keyed = entries.map((entry) => ({
    entry,
    key: encode(entry.mode === MODE_TREE ? `${entry.name}/` : entry.name),
  }));
  keyed.sort((a, b) => compareBytes(a.key, b.key));
  const parts: Uint8Array[] = [];
  for (const { entry } of keyed) {
    parts.push(encode(`${entry.mode} ${entry.name}\0`), fromHex(entry.oid));
  }
  return concat(parts);
}

export interface Commit {
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  message: string;
}

export function parseCommit(data: Uint8Array): Commit {
  const text = decode(data);
  const split = text.indexOf("\n\n");
  const head = split < 0 ? text : text.slice(0, split);
  const commit: Commit = {
    tree: "",
    parents: [],
    author: "",
    committer: "",
    message: split < 0 ? "" : text.slice(split + 2),
  };
  for (const line of head.split("\n")) {
    const space = line.indexOf(" ");
    const key = line.slice(0, space);
    const value = line.slice(space + 1);
    if (key === "tree") {
      commit.tree = value;
    } else if (key === "parent") {
      commit.parents.push(value);
    } else if (key === "author") {
      commit.author = value;
    } else if (key === "committer") {
      commit.committer = value;
    }
  }
  if (commit.tree === "") {
    throw new Error("commit: no tree");
  }
  return commit;
}

export function serializeCommit(commit: Commit): Uint8Array {
  const lines = [`tree ${commit.tree}`];
  for (const parent of commit.parents) {
    lines.push(`parent ${parent}`);
  }
  lines.push(`author ${commit.author}`, `committer ${commit.committer}`, "", commit.message);
  return encode(lines.join("\n"));
}

/** A name, an address and a moment as a commit writes them. */
export function signature(name: string, email: string, when: Date): string {
  const seconds = Math.floor(when.getTime() / 1000);
  const minutes = -when.getTimezoneOffset();
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const zone = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}${String(abs % 60).padStart(2, "0")}`;
  // As git does: with one of these in it, no server would take the commit
  const [who, where] = [name, email].map((text) => text.replace(/[<>\n\0]/g, "").trim());
  return `${who} <${where}> ${seconds} ${zone}`;
}
