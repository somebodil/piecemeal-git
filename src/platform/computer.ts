import { type App, FileSystemAdapter, Platform } from "obsidian";
import { gitSettings, type GitSettings } from "../git/config.ts";

/** Node.js as the desktop app gives it to plugins. The mobile app has none. */
type NodeWindow = { require: <T>(module: string) => T };

/**
 * What the settings of git on this computer say about the vault. The adapter
 * of the vault reads no file outside of it, and some of them are, so they are
 * read through Node.js.
 *
 * @returns null if the vault is not the top of a git repository
 */
export async function vaultGitSettings(app: App): Promise<GitSettings | null> {
  const { adapter } = app.vault;
  if (!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter)) {
    return null;
  }
  const { require } = window as unknown as NodeWindow;
  const fs = require<typeof import("node:fs/promises")>("node:fs/promises");
  const os = require<typeof import("node:os")>("node:os");
  const { env } = require<typeof import("node:process")>("node:process");
  return gitSettings(adapter.getBasePath(), {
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
  });
}
