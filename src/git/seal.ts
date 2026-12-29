import { concat, decode, encode, toHex } from "./bytes.ts";
import { type Fs, folderOf, foldersOf, join } from "./fs.ts";
import { verdict } from "./ignore.ts";

// Files that the repository holds encrypted, in the form of git-crypt, and the
// vault as they are. Which files those are is what `.gitattributes` says, with
// `filter=git-crypt`. On a computer git and git-crypt do this between them.

/** What an encrypted file starts with */
const MARK = encode("\0GITCRYPT\0");
/** How many bytes of the HMAC of the text come after it. They are the nonce too, so the same text is the same file each time. */
const NONCE_BYTES = 12;
const HEAD_BYTES = MARK.length + NONCE_BYTES;

const KEY_MARK = "\0GITCRYPTKEY";
const KEY_FORMAT = 2;
/** The fields of the file of a key, by their numbers. The first is in its head, and the others are in what comes after that. */
const FIELD = { name: 1, aes: 3, hmac: 5 };

/** Thrown for content that is encrypted and cannot be read: cut off, damaged, or made with another key. */
export class SealError extends Error {}

type Bytes = Uint8Array<ArrayBuffer>;

/** A key of git-crypt. */
export interface SealKey {
  /** The name that the key was given, or "" */
  name: string;
  /** Tells this key from another one, and says nothing about it */
  id: string;
  close(text: Uint8Array): Promise<Uint8Array>;
  /** Throws a `SealError` where the key does not open it. */
  open(data: Uint8Array): Promise<Uint8Array>;
}

function startsWith(data: Uint8Array, start: Uint8Array): boolean {
  return data.length >= start.length && start.every((byte, i) => data[i] === byte);
}

/** True for content that is encrypted, as far as its start tells. */
export function isSealed(data: Uint8Array): boolean {
  return startsWith(data, MARK);
}

/** Reads a key: the file that `git-crypt export-key` writes, in base64. */
export async function readKey(text: string): Promise<SealKey> {
  const wrong = (): Error =>
    new Error("The key for encrypted files in the settings is not one that git-crypt wrote. It is the file of `git-crypt export-key`, in base64, as one line.");
  let file: Uint8Array;
  try {
    file = Uint8Array.from(atob(text.replace(/\s/g, "")), (letter) => letter.charCodeAt(0));
  } catch {
    throw wrong();
  }
  const view = new DataView(file.buffer);
  let at = KEY_MARK.length;
  const number = (): number => {
    if (at + 4 > file.length) {
      throw wrong();
    }
    at += 4;
    return view.getUint32(at - 4);
  };
  if (decode(file.subarray(0, at)) !== KEY_MARK || number() !== KEY_FORMAT) {
    throw wrong();
  }
  const fields = (): Map<number, Uint8Array> => {
    const held = new Map<number, Uint8Array>();
    for (let field = number(); field !== 0; field = number()) {
      const length = number();
      if (at + length > file.length) {
        throw wrong();
      }
      held.set(field, file.slice(at, at + length));
      at += length;
    }
    return held;
  };
  const head = fields();
  // The newest version of the key is the first
  const newest = fields();
  const [aes, hmac] = [newest.get(FIELD.aes), newest.get(FIELD.hmac)];
  if (aes?.length !== 32 || hmac?.length !== 64) {
    throw wrong();
  }
  const cipher = await crypto.subtle.importKey("raw", aes as Bytes, "AES-CTR", false, ["encrypt", "decrypt"]);
  const signer = await crypto.subtle.importKey("raw", hmac as Bytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const nonceOf = async (data: Uint8Array): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.sign("HMAC", signer, data as Bytes)).slice(0, NONCE_BYTES);
  const counter = (nonce: Uint8Array): AesCtrParams => {
    const block = new Uint8Array(16);
    block.set(nonce);
    return { name: "AES-CTR", counter: block, length: 32 };
  };
  return {
    name: decode(head.get(FIELD.name) ?? new Uint8Array(0)),
    id: toHex(await nonceOf(encode("piecemeal-git"))),
    async close(plain) {
      const nonce = await nonceOf(plain);
      return concat([MARK, nonce, new Uint8Array(await crypto.subtle.encrypt(counter(nonce), cipher, plain as Bytes))]);
    },
    async open(data) {
      if (!isSealed(data) || data.length < HEAD_BYTES) {
        throw new SealError("cut off");
      }
      const nonce = data.slice(MARK.length, HEAD_BYTES);
      const plain = new Uint8Array(await crypto.subtle.decrypt(counter(nonce), cipher, data.subarray(HEAD_BYTES) as Bytes));
      if (toHex(await nonceOf(plain)) !== toHex(nonce)) {
        throw new SealError("damaged, or encrypted with another key");
      }
      return plain;
    },
  };
}

/** What a pattern in quotes stands for, as git writes names in C. */
function unquote(text: string): string {
  const bytes: Uint8Array[] = [];
  const named: Record<string, string> = { n: "\n", t: "\t", r: "\r" };
  for (const [, octal, escaped, plain] of text.matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/gs)) {
    bytes.push(octal === undefined ? encode(plain ?? named[escaped] ?? escaped) : new Uint8Array([parseInt(octal, 8)]));
  }
  return decode(concat(bytes));
}

/** Names are held against each other without a look at capital letters, as git does on a Mac and on Windows: rather one file more encrypted than one less. */
const plainName = (name: string): string => name.normalize("NFC").toLowerCase();

/**
 * What one `.gitattributes` says of the filter of a path, which is relative to
 * the folder of that file: the name of the filter, null for none, and
 * undefined where no line says anything.
 */
export function filterRules(gitattributes: string, macros = new Map<string, string | null>()): (path: string) => string | null | undefined {
  const rules: { fits: (path: string) => boolean; filter: string | null }[] = [];
  for (const line of gitattributes.split("\n")) {
    const [, quoted, bare, rest] = /^[ \t]*(?:"((?:[^"\\]|\\.)*)"|([^ \t\r]+))(.*)$/s.exec(line) ?? [];
    if (rest === undefined || bare?.startsWith("#")) {
      continue;
    }
    let filter: string | null | undefined;
    for (const word of rest.split(/[ \t\r]+/)) {
      if (macros.has(word)) {
        filter = macros.get(word);
      } else if (/^[-!]?filter$/.test(word)) {
        filter = null;
      } else if (word.startsWith("filter=")) {
        filter = word.slice("filter=".length);
      }
    }
    if (filter === undefined) {
      continue;
    }
    if (bare?.startsWith("[attr]")) {
      macros.set(bare.slice("[attr]".length), filter);
      continue;
    }
    const pattern = quoted === undefined ? bare : unquote(quoted);
    // For git such a pattern fits nothing here
    if (pattern.startsWith("!") || pattern.endsWith("/")) {
      continue;
    }
    const decide = verdict(plainName(pattern).replace(/^#/, "\\#"));
    rules.push({ fits: (path) => decide(path, false) === true, filter });
  }
  // The last line that fits decides
  rules.reverse();
  return (path) => rules.find(({ fits }) => fits(plainName(path)))?.filter;
}

/** What is said where a copy beside a file would not be encrypted as the file is, or the other way round. */
export function strayCopy(path: string, copy: string): string {
  return `A name is a file on one side and a folder on the other, and only one of ${path} and ${copy}, the name that it would get beside it, is to be encrypted. Nothing was synced. Give the file or the folder another name, and sync again.`;
}

/** The name of the filter of git-crypt, which has the name of the key after it where that has one */
const FILTER = /^git-crypt(?:-(.+))?$/;

export const ATTRIBUTES = ".gitattributes";

/** The `.gitattributes` that have a say in these files. */
export function attributesOf(paths: Iterable<string>): string[] {
  return ["", ...foldersOf(paths)].map((dir) => join(dir, ATTRIBUTES));
}

/** Which files of a vault the repository holds encrypted, and the key for them. */
export class Seals {
  readonly key: SealKey | null;
  /**
   * False while it is not known that the key is the one of the repository.
   * Nothing is encrypted with it then: the other devices could not read it.
   */
  fits = false;
  /**
   * The files that the repository was seen to hold encrypted, with the names
   * of their keys. They are encrypted from then on, also where no
   * `.gitattributes` says so any more: one that was lost here must not send
   * what they hold as it is. A computer that sends one as it is ends that.
   */
  kept = new Map<string, string>();
  /** What each `.gitattributes` says, by its folder. More than one where it is not known yet what comes out of two versions. */
  private readonly rules = new Map<string, ((path: string) => string | null | undefined)[]>();

  /** What a word stands for that a `.gitattributes` gives a meaning of its own */
  private readonly macros = new Map<string, string | null>();

  constructor(key: SealKey | null) {
    this.key = key;
  }

  /** Reads what these `.gitattributes` of the vault say, as far as they are there. */
  async load(fs: Pick<Fs, "read" | "links">, paths: Iterable<string>): Promise<void> {
    // The one at the top first: only there can a word be given a meaning
    for (const path of [...paths].sort((a, b) => a.length - b.length)) {
      // Git does not follow one that is a link
      const data = (await fs.links?.read(path)) != null ? null : await fs.read(path);
      if (data !== null) {
        this.rules.set(folderOf(path), [filterRules(decode(data), this.macros)]);
      }
    }
  }

  /**
   * Adds what a `.gitattributes` of the remote says that comes with a sync.
   * @param beside true where the one of the vault counts too: what either of them wants encrypted is
   */
  add(path: string, text: string, beside: boolean): void {
    const dir = folderOf(path);
    this.rules.set(dir, [filterRules(text, this.macros), ...(beside ? (this.rules.get(dir) ?? []) : [])]);
  }

  /** The name of the key with which a file is encrypted, "" for the one without a name, and null for a file that is not. */
  keyNameOf(path: string): string | null {
    for (let dir = folderOf(path); ; dir = folderOf(dir)) {
      const said = (this.rules.get(dir) ?? []).map((rule) => rule(dir === "" ? path : path.slice(dir.length + 1))).filter((filter) => filter !== undefined);
      const names = said.map((filter) => FILTER.exec(filter ?? "")).filter((match) => match !== null);
      if (names.length > 0) {
        return names[0][1] ?? "";
      }
      if (said.length > 0 || dir === "") {
        return this.kept.get(path) ?? null;
      }
    }
  }

  /** True for a file that is encrypted and that this device has no key for. It is left as it is on both sides. */
  isLocked(path: string): boolean {
    const name = this.keyNameOf(path);
    return name !== null && !(this.fits && this.key?.name === name);
  }

  /** What the repository is to hold for a file of the vault. */
  async close(path: string, data: Uint8Array): Promise<Uint8Array> {
    if (this.keyNameOf(path) === null) {
      return data;
    }
    if (this.isLocked(path)) {
      throw new SealError(`${path} is to be encrypted, and this device has no key for it.`);
    }
    return this.key!.close(data);
  }

  /**
   * What the vault is to hold for a file of the repository. One that is to be
   * encrypted and is not, as from before it was, is taken as it is. One of
   * which so little is left that its start does not tell is not.
   */
  async open(path: string, data: Uint8Array): Promise<Uint8Array> {
    const wanted = this.keyNameOf(path) !== null;
    if (!isSealed(data)) {
      if (wanted && startsWith(MARK, data)) {
        throw new SealError(`${path} is cut off in the repository.`);
      }
      return data;
    }
    try {
      if (this.key === null) {
        throw new SealError("there is no key on this device");
      }
      return await this.key.open(data);
    } catch (error) {
      if (!wanted && error instanceof SealError) {
        // Not one of the files that are encrypted: it only looks like one
        return data;
      }
      throw error instanceof SealError ? new SealError(`${path} cannot be decrypted: ${error.message}.`) : error;
    }
  }
}
