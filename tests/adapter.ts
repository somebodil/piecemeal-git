import { promises as fsp } from "node:fs";
import * as path from "node:path";
import { type Files } from "../src/platform/files.ts";

/**
 * The files of a vault as the desktop app of Obsidian gives them to a plugin,
 * which is what the plugin has to live with: a link is followed, a folder
 * that holds a link that points nowhere cannot be listed, and a name that is
 * taken is not given to another file.
 */
export class NodeAdapter implements Files {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private at(p: string): string {
    return path.join(this.root, p);
  }

  async exists(p: string): Promise<boolean> {
    return fsp.access(this.at(p)).then(
      () => true,
      () => false,
    );
  }

  async stat(p: string): ReturnType<Files["stat"]> {
    try {
      const stat = await fsp.stat(this.at(p));
      const { size, mtimeMs: mtime, ctimeMs: ctime } = stat;
      return stat.isFile() || stat.isDirectory() ? { type: stat.isFile() ? "file" : "folder", size, mtime: Math.round(mtime), ctime: Math.round(ctime) } : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      return null;
    }
  }

  async list(dir: string): Promise<{ files: string[]; folders: string[] }> {
    const out = { files: [] as string[], folders: [] as string[] };
    for (const name of await fsp.readdir(this.at(dir))) {
      const p = dir === "/" ? name : `${dir}/${name}`;
      const stat = await fsp.stat(this.at(p));
      if (stat.isFile()) {
        out.files.push(p);
      } else if (stat.isDirectory()) {
        out.folders.push(p);
      }
    }
    return out;
  }

  async mkdir(dir: string): Promise<void> {
    await fsp.mkdir(this.at(dir), { recursive: true });
  }

  async readBinary(p: string): Promise<ArrayBuffer> {
    return new Uint8Array(await fsp.readFile(this.at(p))).buffer;
  }

  async writeBinary(p: string, data: ArrayBuffer): Promise<void> {
    await fsp.writeFile(this.at(p), new Uint8Array(data));
  }

  async appendBinary(p: string, data: ArrayBuffer): Promise<void> {
    await fsp.appendFile(this.at(p), new Uint8Array(data));
  }

  async remove(p: string): Promise<void> {
    await fsp.unlink(this.at(p));
  }

  async rmdir(dir: string, recursive: boolean): Promise<void> {
    await fsp.rm(this.at(dir), { recursive });
  }

  async rename(from: string, to: string): Promise<void> {
    if ((await this.exists(to)) && from.toLowerCase() !== to.toLowerCase()) {
      throw new Error("Destination file already exists!");
    }
    await fsp.rename(this.at(from), this.at(to));
  }
}
