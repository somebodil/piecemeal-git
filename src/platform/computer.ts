import { type App, FileSystemAdapter, Platform } from "obsidian";
import { gitSettings, type GitSettings } from "../git/config.ts";
import { type Run } from "../git/own.ts";
import { runner } from "./run.ts";

/** Node.js as the desktop app gives it to plugins. The mobile app has none. */
type NodeWindow = { require: <T>(module: string) => T };

/** What the plugin does on a computer beside what Obsidian has for it on every device. */
export interface Computer {
  /** What the settings of git say about the vault. Null if the vault is not the top of a git repository. */
  gitSettings(): Promise<GitSettings | null>;
  run: Run;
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
  const { env, platform } = require<typeof import("node:process")>("node:process");
  const { spawn } = require<typeof import("node:child_process")>("node:child_process");
  const dir = adapter.getBasePath();
  return {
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
    run: runner(spawn, dir, env, platform),
  };
}
