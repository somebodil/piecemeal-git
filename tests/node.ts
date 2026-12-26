import { promises as fsp } from "node:fs";
import * as path from "node:path";
import { type FileStat, type Fs } from "../src/git/fs.ts";
import { type Http } from "../src/git/http.ts";

/** `none` where there is no such file or folder. One that is there and cannot be read must not pass for one that is gone. */
function ifGone<T>(error: unknown, none: T): T {
  if (["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
    return none;
  }
  throw error;
}

/** The files of a folder on disk. For the tests, and for trying the sync from a terminal. */
export class NodeFs implements Fs {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private abs(p: string): string {
    return path.join(this.root, p);
  }

  async read(p: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await fsp.readFile(this.abs(p)));
    } catch (error) {
      return ifGone(error, null);
    }
  }

  async write(p: string, data: Uint8Array): Promise<void> {
    await fsp.mkdir(path.dirname(this.abs(p)), { recursive: true });
    // Written through a link, the content would land where the link points
    if ((await this.readLink(p)) !== null) {
      await fsp.rm(this.abs(p));
    }
    await fsp.writeFile(this.abs(p), data);
  }

  async readLink(p: string): Promise<string | null> {
    try {
      // Windows says where a link points with its own separator, and git does not
      return (await fsp.readlink(this.abs(p))).replaceAll(path.sep, "/");
    } catch {
      return null;
    }
  }

  async writeLink(p: string, target: string): Promise<void> {
    await fsp.mkdir(path.dirname(this.abs(p)), { recursive: true });
    // A folder with the name stays, and makes this fail
    await fsp.rm(this.abs(p), { force: true });
    await fsp.symlink(target, this.abs(p));
  }

  async append(p: string, data: Uint8Array): Promise<void> {
    await fsp.mkdir(path.dirname(this.abs(p)), { recursive: true });
    await fsp.appendFile(this.abs(p), data);
  }

  async remove(p: string): Promise<void> {
    await fsp.rm(this.abs(p), { force: true });
  }

  async removeDir(p: string): Promise<void> {
    try {
      await fsp.rmdir(this.abs(p));
    } catch {
      // Not empty, not a folder, or not there
    }
  }

  async rename(from: string, to: string): Promise<void> {
    await fsp.rename(this.abs(from), this.abs(to));
  }

  async stat(p: string): Promise<FileStat | null> {
    try {
      // A link is a file of its own, whatever it points to
      const st = await fsp.lstat(this.abs(p));
      return st.isFile() || st.isSymbolicLink() ? { size: st.size, mtime: Math.floor(st.mtimeMs) } : null;
    } catch (error) {
      return ifGone(error, null);
    }
  }

  async isDir(p: string): Promise<boolean> {
    try {
      return (await fsp.lstat(this.abs(p))).isDirectory();
    } catch {
      return false;
    }
  }

  async list(dir: string): Promise<{ files: string[]; dirs: string[] }> {
    const out = { files: [] as string[], dirs: [] as string[] };
    let entries;
    try {
      entries = await fsp.readdir(this.abs(dir), { withFileTypes: true });
    } catch (error) {
      return ifGone(error, out);
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        out.dirs.push(entry.name);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        out.files.push(entry.name);
      }
    }
    return out;
  }
}

export const nodeHttp: Http = async (request) => {
  // Node.js has no `requestUrl`: that is a part of Obsidian, and this file never runs there
  const response = await globalThis.fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body as Uint8Array<ArrayBuffer> | undefined,
  });
  return {
    status: response.status,
    body: new Uint8Array(await response.arrayBuffer()),
  };
};
