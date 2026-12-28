import type * as NodeFs from "node:fs/promises";
import { type Disk } from "../git/disk.ts";

const code = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";
const isGone = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(code(error));

/** How often a file that another program holds is tried again. Windows gives none of its name away while it is open. */
const HELD_ATTEMPTS = 10;
const HELD_WAIT_MS = 100;

/** @param fs the one of Node.js, which is not there on a phone */
export function diskOf(fs: typeof NodeFs): Disk {
  const patiently = async (job: () => Promise<void>): Promise<void> => {
    for (let attempt = 1; ; attempt++) {
      try {
        await job();
        return;
      } catch (error) {
        if (!["EPERM", "EACCES", "EBUSY"].includes(code(error)) || attempt === HELD_ATTEMPTS) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, HELD_WAIT_MS));
      }
    }
  };
  const disk: Disk = {
    see: async (path) => {
      try {
        const stat = await fs.lstat(path, { bigint: true });
        return {
          kind: stat.isFile() ? "file" : stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "folder" : "other",
          size: Number(stat.size),
          stamp: `${stat.ino} ${stat.size} ${stat.mtimeNs} ${stat.ctimeNs}`,
        };
      } catch (error) {
        if (isGone(error)) {
          return null;
        }
        throw error;
      }
    },
    names: async (dir) => {
      try {
        return await fs.readdir(dir);
      } catch (error) {
        if (isGone(error)) {
          return [];
        }
        throw error;
      }
    },
    read: async (path) => {
      try {
        return await fs.readFile(path);
      } catch (error) {
        if (isGone(error)) {
          return null;
        }
        throw error;
      }
    },
    write: async (path, data) => {
      const part = `${path}.new`;
      const file = await fs.open(part, "w");
      try {
        await file.writeFile(data);
        await file.sync();
      } finally {
        await file.close();
      }
      await patiently(() => fs.rename(part, path));
    },
    move: (from, to) => patiently(() => fs.rename(from, to)),
    moveNew: async (from, to) => {
      try {
        // A second name for the same file is refused where the name is taken. A plain move is not.
        await fs.link(from, to);
      } catch (error) {
        if (code(error) === "EEXIST" || (await disk.see(to)) !== null) {
          return false;
        }
        // Not every disk gives a file two names
        await patiently(() => fs.rename(from, to));
        return true;
      }
      await fs.unlink(from);
      return true;
    },
    copy: async (from, to) => {
      if ((await fs.lstat(from)).isSymbolicLink()) {
        await fs.symlink(await fs.readlink(from), to);
        return;
      }
      const { atime, mtime } = await fs.stat(from);
      await fs.copyFile(from, to);
      // By the time of its index git knows which files may have changed right after it. An earlier time, in whole seconds, makes it look at more of them.
      await fs.utimes(to, atime, Math.floor(mtime.getTime() / 1000));
    },
    makeFolder: async (path) => {
      await fs.mkdir(path, { recursive: true });
    },
    removeFolder: async (path) => {
      try {
        const folders = [path];
        for (const folder of folders) {
          for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
            if (!entry.isDirectory()) {
              return false;
            }
            folders.push(`${folder}/${entry.name}`);
          }
        }
        for (const folder of folders.reverse()) {
          await fs.rmdir(folder);
        }
        return true;
      } catch (error) {
        return isGone(error);
      }
    },
    remove: (path) => fs.rm(path, { recursive: true, force: true }),
  };
  return disk;
}
