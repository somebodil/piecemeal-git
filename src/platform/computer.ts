import { type App, FileSystemAdapter, Platform } from "obsidian";
import { gitSettings, type GitSettings } from "../git/config.ts";
import { type Disk } from "../git/disk.ts";
import { Git, gitVersion, isAtLeast, OLDEST_GIT } from "../git/git.ts";
import { type Fs } from "../git/fs.ts";
import { type Run } from "../git/own.ts";
import { type Apart } from "../git/zlib.ts";
import { apartBy } from "./apart.ts";
import { diskOf } from "./disk.ts";
import { findGit } from "./find-git.ts";
import { LinkSafeFs } from "./links.ts";
import { runner } from "./run.ts";
import { Windows } from "./windows.ts";

/** Node.js as the desktop app gives it to plugins. The mobile app has none. */
type NodeWindow = { require: <T>(module: string) => T };

/** The git program of a computer, in the folder of the vault. */
export interface GitProgram {
  git: Git;
  version: number[];
}

/** What the plugin does on a computer beside what Obsidian has for it on every device. */
export interface Computer {
  /** What the settings of git say about the vault. Null if the vault is not the top of a git repository. */
  gitSettings(): Promise<GitSettings | null>;
  /** The git program. Null where there is none, or one that is too old. */
  gitProgram(): Promise<GitProgram | null>;
  run: Run;
  /** Tells the other windows that have the same folder open that this one has. `save` saves what is typed in this one: in one file, or in all. */
  windows: (save: (path?: string) => Promise<void>) => Promise<Windows>;
  /** Compresses large contents while the app goes on */
  apart: Apart;
  /** The largest file that can be sent and taken without git, in bytes */
  largestFile: number;
  disk: Disk;
  /** The files of the vault as Obsidian has them, made to take a link for a link. `isWatched` tells whether another window has them open. */
  linkSafe: (files: Fs, isWatched: () => Promise<boolean>) => Fs;
  /** The vault, as a whole path with forward slashes */
  dir: string;
  /** What ssh is started with, where the environment says so */
  ssh: { command?: string; program?: string };
}

/**
 * The computer that Obsidian runs on, or null on a phone or a tablet. The
 * adapter of the vault reads no file outside of it, and some of the settings
 * of git are, so they are read through Node.js.
 */
export function computerOf(app: App): Computer | null {
  const { adapter } = app.vault;
  if (!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter)) {
    return null;
  }
  const { require } = window as unknown as NodeWindow;
  const fs = require<typeof import("node:fs/promises")>("node:fs/promises");
  const os = require<typeof import("node:os")>("node:os");
  const process = require<typeof import("node:process")>("node:process");
  const { env, platform } = process;
  const { spawn } = require<typeof import("node:child_process")>("node:child_process");
  const dir = adapter.getBasePath();
  const run = runner(spawn, dir, env, platform);
  const isThere = (path: string): Promise<boolean> =>
    fs.access(path, fs.constants.X_OK).then(
      () => true,
      () => false,
    );
  /** The one that was found, looked for again only once it is gone */
  let known: { path: string; program: GitProgram } | null = null;
  return {
    gitProgram: async () => {
      if (known !== null && (await isThere(known.path))) {
        return known.program;
      }
      known = null;
      const path = await findGit(process, isThere, run);
      const version = path === null ? null : await gitVersion(run, path);
      if (path === null || version === null || !isAtLeast(version, OLDEST_GIT)) {
        return null;
      }
      const program = { git: new Git(run, { program: path, composeNames: platform === "darwin", windows: platform === "win32" }), version };
      known = { path, program };
      return program;
    },
    disk: diskOf(fs),
    linkSafe: (files, isWatched) => new LinkSafeFs(files, fs, dir, platform === "win32", isWatched),
    dir: dir.replaceAll("\\", "/").replace(/\/$/, ""),
    ssh: { command: env["GIT_SSH_COMMAND"], program: env["GIT_SSH"] },
    gitSettings: () =>
      gitSettings(dir, {
        home: os.homedir(),
        configHome: env["XDG_CONFIG_HOME"],
        read: async (path) => {
          try {
            return await fs.readFile(path, "utf8");
          } catch (error) {
            // Not there, or a folder: `.git` is a file or a folder
            if (["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
              return null;
            }
            throw error;
          }
        },
      }),
    run,
    windows: async (save) => {
      // The folder itself, whatever path a window has it by
      const { dev, ino } = await fs.stat(dir, { bigint: true });
      return new Windows(`piecemeal-git ${dev} ${ino}`, navigator.locks, save);
    },
    apart: apartBy(require("node:zlib")),
    // Node.js reads no file of 2 GB and more in one piece, and the app takes about three times
    // the size of a file to send it: more than it can have would end it, at every sync anew
    largestFile: Math.min(1900 * 1024 * 1024, os.totalmem() / 8),
  };
}
