/** What a file is called while it comes in pieces. One that a stopped sync left behind is no file of the vault. */
export const PART = ".piecemeal-part";

export interface FileStat {
  size: number;
  /** Milliseconds since 1970 */
  mtime: number;
}

/**
 * The files of a vault, as little of them as the sync needs. Paths are
 * relative to the vault, with forward slashes, and the vault itself is "".
 */
export interface Fs {
  /** The content of a file, or null if there is none. */
  read(path: string): Promise<Uint8Array | null>;
  /** Writes a file and makes the folders above it. */
  write(path: string, data: Uint8Array): Promise<void>;
  /** Adds to the end of a file, which is made if it is not there. */
  append(path: string, data: Uint8Array): Promise<void>;
  /** Removes a file. Nothing happens if there is none. */
  remove(path: string): Promise<void>;
  /**
   * Removes a file that a person may want back: one that the remote removed.
   * Where the app has a place for such files, it goes there. Without this
   * the file is removed as with `remove`.
   */
  discard?(path: string): Promise<void>;
  /** Removes a folder if it is empty. Nothing happens if it is not, or if there is none. */
  removeDir(path: string): Promise<void>;
  /** Gives a file another name. The folders above the new name exist. */
  rename(from: string, to: string): Promise<void>;
  /** Size and time of a file, or null if there is none or it is a folder. */
  stat(path: string): Promise<FileStat | null>;
  /**
   * Size and time of a file as the app has them in mind, without a look at
   * the disk, or null if it has none. It can be a moment behind, so it is
   * good for one thing only: to see that a file is still as it was.
   */
  quickStat?(path: string): Promise<FileStat | null> | FileStat | null;
  /** True if there is a folder with this path. */
  isDir(path: string): Promise<boolean>;
  /**
   * The names in a folder, spelled as the folder has them. Empty if there is
   * no such folder. Where there are `links`, a link is among the files,
   * whatever it points to.
   */
  list(dir: string): Promise<{ files: string[]; dirs: string[] }>;
  /**
   * The links of the vault, or null where there are none, or none that can be
   * told from files, as on a phone. Not optional: whoever has files says so.
   *
   * With them nothing here goes where a link points. A link is no file and no
   * folder: `read` has nothing for one, `write` takes its place, and what has
   * a link further up in its path is not there, and cannot be written.
   */
  readonly links: Links | null;
}

export interface Links {
  /** Where a link points, with forward slashes, or null if the path is no link. */
  read(path: string): Promise<string | null>;
  /** Makes a link, in place of a file or a link that has the name. */
  make(path: string, target: string): Promise<void>;
  /** False where links cannot be made, as on Windows for most people. A link of the repository is a file there that holds where it points. */
  canMake(): Promise<boolean>;
}

/** How often a file is written before the sync gives up on it */
const WRITE_ATTEMPTS = 3;

/**
 * The same files, with every write looked at afterwards. The app on Android
 * has been seen to say that a file was written and to leave it empty, about
 * once in a few hundred files. A file that does not have the size of what was
 * written is written again.
 */
export class VerifiedFs implements Fs {
  private readonly inner: Fs;
  /**
   * The size and time of the file that was written last, as the look at it
   * found them. Who asks for them right after the write is told, and the
   * device is not asked a second time.
   */
  private written: { path: string; stat: FileStat } | null = null;
  /** How many writes had to be done again */
  rewritten = 0;
  readonly links: Links | null;
  discard?: (path: string) => Promise<void>;
  quickStat?: (path: string) => Promise<FileStat | null> | FileStat | null;

  constructor(inner: Fs) {
    this.inner = inner;
    if (inner.quickStat !== undefined) {
      this.quickStat = (path) => inner.quickStat!(path);
    }
    if (inner.discard !== undefined) {
      this.discard = (path) => {
        this.written = null;
        return inner.discard!(path);
      };
    }
    const { links } = inner;
    this.links =
      links === null
        ? null
        : {
            read: (path) => links.read(path),
            canMake: () => links.canMake(),
            make: (path, target) => {
              this.written = null;
              return links.make(path, target);
            },
          };
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      this.written = null;
      await this.inner.write(path, data);
      const stat = await this.inner.stat(path);
      const size = stat?.size;
      if (stat !== null && size === data.length) {
        this.written = { path, stat };
        return;
      }
      if (attempt === WRITE_ATTEMPTS) {
        throw new Error(`${path} could not be written: it has ${size ?? "no"} bytes of ${data.length}`);
      }
      this.rewritten++;
    }
  }

  read(path: string): Promise<Uint8Array | null> {
    return this.inner.read(path);
  }

  append(path: string, data: Uint8Array): Promise<void> {
    this.written = null;
    return this.inner.append(path, data);
  }

  remove(path: string): Promise<void> {
    this.written = null;
    return this.inner.remove(path);
  }

  removeDir(path: string): Promise<void> {
    return this.inner.removeDir(path);
  }

  rename(from: string, to: string): Promise<void> {
    this.written = null;
    return this.inner.rename(from, to);
  }

  stat(path: string): Promise<FileStat | null> {
    const { written } = this;
    if (written !== null) {
      // Told once only: whoever asks later gets what the device says then
      this.written = null;
      if (written.path === path) {
        return Promise.resolve(written.stat);
      }
    }
    return this.inner.stat(path);
  }

  isDir(path: string): Promise<boolean> {
    return this.inner.isDir(path);
  }

  list(dir: string): Promise<{ files: string[]; dirs: string[] }> {
    return this.inner.list(dir);
  }
}

export function join(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

/** The folder of a path, which is "" for a path at the top. */
export function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** All folders that paths lie in, up to the top, which is not among them. */
export function foldersOf(paths: Iterable<string>): Set<string> {
  const dirs = new Set<string>();
  for (const path of paths) {
    for (let dir = folderOf(path); dir !== "" && !dirs.has(dir); dir = folderOf(dir)) {
      dirs.add(dir);
    }
  }
  return dirs;
}
