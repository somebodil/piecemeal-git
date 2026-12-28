import type * as NodeFs from "node:fs/promises";
import { type FileStat, folderOf, type Fs, type Links } from "../git/fs.ts";
import { PART } from "../git/sync.ts";

type Node = Pick<typeof NodeFs, "lstat" | "mkdir" | "readdir" | "readlink" | "rename" | "rmdir" | "symlink" | "unlink" | "writeFile">;

/** What a path is. "beyond" is one that has a link, or no folder, further up. */
type Kind = "file" | "folder" | "link" | "other" | "none" | "beyond";

/** Made for a moment, to see whether links can be made. A sync leaves such a name out, should it stay behind. */
const TRIED = `.link${PART}`;

/** Where Obsidian puts files that are deleted, if it is set to keep them in the vault. It is never synced. */
const TRASH = ".trash";

const NOT_ON_WINDOWS = /[\\:]/;

const isGone = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/**
 * The files of a vault on a computer, where some can be links. What Obsidian
 * has for files follows a link and does not say so: a file outside of the
 * vault would be sent as one of the vault, and written over by what comes. So
 * the disk is asked what a path is before anything is done with it, and
 * Obsidian is only given what is a file of the vault itself.
 *
 * A junction of Windows is a link too.
 */
export class LinkSafeFs implements Fs {
  readonly links: Links;
  readonly discard?: (path: string) => Promise<void>;
  private readonly inner: Fs;
  private readonly node: Node;
  private readonly root: string;
  private readonly windows: boolean;
  private readonly isWatched: () => Promise<boolean>;
  private canMake: Promise<boolean> | null = null;

  /**
   * @param inner the files as Obsidian has them. What it has in mind of a file (`quickStat`) is not used: it is said of what a link points to.
   * @param root the vault, as a whole path. It can itself be a link.
   * @param isWatched true while others look at the files, who must not see one that is half written
   */
  constructor(inner: Fs, node: Node, root: string, windows: boolean, isWatched = (): Promise<boolean> => Promise.resolve(false)) {
    this.inner = inner;
    this.node = node;
    this.root = root.replaceAll("\\", "/").replace(/\/$/, "");
    if (!windows) {
      this.root = root.replace(/\/$/, "");
    }
    this.windows = windows;
    this.isWatched = isWatched;
    if (inner.discard !== undefined) {
      this.discard = async (path) => {
        const { kind } = await this.see(path);
        // A link is not given to the app, which could take what it points to for the file
        await (kind === "link" ? this.discardLink(path) : kind === "file" ? inner.discard!(path) : undefined);
      };
    }
    this.links = {
      read: async (path) => ((await this.see(path)).kind === "link" ? this.target(path) : null),
      make: async (path, target) => {
        await this.free(path);
        // Made beside its place first: what has the name goes in the same step in which the link comes
        const made = this.at(path) + PART;
        await this.node.unlink(made).catch(() => undefined);
        await this.node.symlink(windows ? target.replaceAll("/", "\\") : target, made);
        await this.node.rename(made, this.at(path));
      },
      canMake: () => (this.canMake ??= this.tryLink()),
    };
  }

  private at(path: string): string {
    return path === "" ? this.root : `${this.root}/${path}`;
  }

  private async lookAt(path: string): Promise<{ kind: Kind; stat: FileStat | null }> {
    try {
      const stat = await this.node.lstat(this.at(path));
      return {
        kind: stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "folder" : stat.isFile() ? "file" : "other",
        stat: { size: stat.size, mtime: Math.floor(stat.mtimeMs) },
      };
    } catch (error) {
      if (isGone(error)) {
        return { kind: "none", stat: null };
      }
      throw error;
    }
  }

  /** What a path is, with a look at every folder above it: the disk itself would go through a link there. */
  private async see(path: string): Promise<{ kind: Kind; stat: FileStat | null }> {
    if (path === "") {
      return { kind: "folder", stat: null };
    }
    if (this.windows && NOT_ON_WINDOWS.test(path)) {
      // The disk would take it for the path of another file
      return { kind: "none", stat: null };
    }
    for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
      if ((await this.lookAt(path.slice(0, slash))).kind !== "folder") {
        return { kind: "beyond", stat: null };
      }
    }
    return this.lookAt(path);
  }

  /** Sees to it that what is written under a name becomes a file of the vault: its folder is made, and a link that has the name goes. */
  private async free(path: string): Promise<void> {
    if (this.windows && NOT_ON_WINDOWS.test(path)) {
      throw new Error(`${path} has a name that a file cannot have on Windows.`);
    }
    let dir = "";
    for (const name of path.split("/").slice(0, -1)) {
      dir = dir === "" ? name : `${dir}/${name}`;
      const { kind } = await this.lookAt(dir);
      if (kind === "none") {
        await this.node.mkdir(this.at(folderOf(path)), { recursive: true });
        return;
      }
      if (kind !== "folder") {
        throw new Error(`${path} cannot be written: ${dir} is ${kind === "link" ? "a link" : "not a folder"} here.`);
      }
    }
    if ((await this.lookAt(path)).kind === "link") {
      await this.node.unlink(this.at(path));
    }
  }

  /** Puts a link where a person can get it back: nothing else says where it pointed. */
  private async discardLink(path: string): Promise<void> {
    if (!["folder", "none"].includes((await this.lookAt(TRASH)).kind)) {
      return this.node.unlink(this.at(path));
    }
    await this.node.mkdir(this.at(TRASH), { recursive: true });
    const name = path.slice(path.lastIndexOf("/") + 1);
    let to = `${TRASH}/${name}`;
    for (let i = 2; (await this.lookAt(to)).kind !== "none"; i++) {
      to = `${TRASH}/${i} ${name}`;
    }
    await this.node.rename(this.at(path), this.at(to));
  }

  private async target(path: string): Promise<string> {
    const target = await this.node.readlink(this.at(path));
    // Windows says where a link points with its own separator, and git does not
    return this.windows ? target.replaceAll("\\", "/") : target;
  }

  private async tryLink(): Promise<boolean> {
    const at = this.at(TRIED);
    await this.node.unlink(at).catch(() => undefined);
    try {
      await this.node.symlink("a", at);
      const { kind } = await this.lookAt(TRIED);
      await this.node.unlink(at);
      return kind === "link";
    } catch {
      return false;
    }
  }

  async read(path: string): Promise<Uint8Array | null> {
    return (await this.see(path)).kind === "file" ? this.inner.read(path) : null;
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    await this.free(path);
    if (!(await this.isWatched()) || !(await this.writeAtOnce(path, data))) {
      await this.inner.write(path, data);
    }
  }

  /**
   * Writes over a file in one step. An editor in another window that reads
   * it half written takes what is missing for removed, with what was typed.
   * The file is a new one then, with a new time of its making, so this is
   * done only where it is needed. False if there is no such file, or it is held.
   */
  private async writeAtOnce(path: string, data: Uint8Array): Promise<boolean> {
    if ((await this.lookAt(path)).kind !== "file") {
      return false;
    }
    const made = this.at(path) + PART;
    try {
      const { mode } = await this.node.lstat(this.at(path));
      await this.node.writeFile(made, data, { mode });
      await this.node.rename(made, this.at(path));
      return true;
    } catch {
      await this.node.unlink(made).catch(() => undefined);
      return false;
    }
  }

  async append(path: string, data: Uint8Array): Promise<void> {
    await this.free(path);
    await this.inner.append(path, data);
  }

  async remove(path: string): Promise<void> {
    const { kind } = await this.see(path);
    await (kind === "link" ? this.node.unlink(this.at(path)) : kind === "file" ? this.inner.remove(path) : undefined);
  }

  async removeDir(path: string): Promise<void> {
    if (path === "" || (await this.see(path)).kind !== "folder") {
      return;
    }
    // Not by the app: it cannot look into a folder that holds a link to nowhere
    try {
      await this.node.rmdir(this.at(path));
    } catch (error) {
      if (!isGone(error) && !["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        throw error;
      }
    }
  }

  async rename(from: string, to: string): Promise<void> {
    if (!["file", "folder"].includes((await this.see(from)).kind)) {
      throw new Error(`${from} cannot be given another name: it is no file of the vault.`);
    }
    await this.free(to);
    await this.inner.rename(from, to);
  }

  async stat(path: string): Promise<FileStat | null> {
    const { kind, stat } = await this.see(path);
    return kind === "file" || kind === "link" ? stat : null;
  }

  async isDir(path: string): Promise<boolean> {
    return (await this.see(path)).kind === "folder";
  }

  async list(dir: string): Promise<{ files: string[]; dirs: string[] }> {
    const out = { files: [] as string[], dirs: [] as string[] };
    if ((await this.see(dir)).kind !== "folder") {
      return out;
    }
    for (const entry of await this.node.readdir(this.at(dir), { withFileTypes: true })) {
      if (entry.isDirectory()) {
        out.dirs.push(entry.name);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        out.files.push(entry.name);
      }
    }
    return out;
  }
}
