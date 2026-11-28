import type { App } from "obsidian";

/**
 * What Obsidian keeps of the plugins of a vault, as far as it is used here.
 * None of it is a part of what Obsidian promises to plugins, so every part
 * is asked for with care, and where one is missing nothing is done. It is
 * what the command of Obsidian that loads a plugin anew does: off, the
 * manifests read again, on. Neither turns a plugin off or on in the list of
 * the plugins that are on, which is a file of the vault that a sync sends.
 */
interface Plugins {
  /** The plugins that run, by their ids */
  plugins: Record<string, { manifest?: { dir?: string } } | undefined>;
  /** The plugins that are in the vault, by their ids */
  manifests?: Record<string, unknown>;
  disablePlugin(id: string): Promise<void>;
  enablePlugin(id: string): Promise<boolean>;
  loadManifests?(): Promise<void>;
}

function pluginsOf(app: App): Plugins | null {
  const plugins = (app as unknown as { plugins?: Partial<Plugins> }).plugins;
  if (typeof plugins?.disablePlugin !== "function" || typeof plugins.enablePlugin !== "function" || typeof plugins.plugins !== "object" || plugins.plugins === null) {
    return null;
  }
  return plugins as Plugins;
}

/** True if a path is in the folder `dir`, at any depth. */
function inside(path: string, dir: string): boolean {
  return path.startsWith(`${dir}/`);
}

/**
 * Turns plugins off while their files are written, and on again afterwards.
 *
 * A plugin reads its settings when it is turned on, and keeps them in mind.
 * Whenever something changes, as a folder that goes or gets another name, it
 * writes what it has in mind into its file. One that ran on while a sync
 * brought its settings would write what it read before over them, and the
 * next sync would send that. Turned on again, it reads what came, and its
 * code too if that came. This plugin goes on running: it is the one that
 * writes.
 */
export class PluginPause {
  private readonly app: App;
  /** The id of this plugin */
  private readonly self: string;
  /** The folder in which Obsidian keeps its settings */
  private readonly configDir: string;
  /** The plugins that are off for now, by their ids: the folders of their files */
  private readonly off = new Map<string, string>();
  /** The folders of the plugins that read their files anew when they were turned on again, or were gone by then */
  private readonly read = new Set<string>();
  /** The folders of the plugins that did not come on again */
  private readonly failed = new Set<string>();

  constructor(app: App, self: string, configDir: string) {
    this.app = app;
    this.self = self;
    this.configDir = configDir;
  }

  /** Turns off each plugin that runs and has a file among `paths`, but this one. */
  readonly pause = async (paths: string[]): Promise<void> => {
    const plugins = pluginsOf(this.app);
    if (plugins === null) {
      return;
    }
    const mine = `${this.configDir}/plugins/`;
    const theirs = paths.filter((path) => path.startsWith(mine));
    if (theirs.length === 0) {
      return;
    }
    for (const [id, plugin] of Object.entries(plugins.plugins)) {
      const dir = plugin?.manifest?.dir;
      if (id === this.self || dir === undefined || !theirs.some((path) => inside(path, dir))) {
        continue;
      }
      try {
        await plugins.disablePlugin(id);
      } catch (error) {
        console.error(`piecemeal-git: the plugin ${id} could not be turned off`, error);
      }
      // One that Obsidian could not turn off is still there, and runs on
      if (plugins.plugins[id] === undefined) {
        this.off.set(id, dir);
      }
    }
  };

  /** Turns on again what is off. */
  async resume(): Promise<void> {
    const plugins = pluginsOf(this.app);
    if (plugins === null || this.off.size === 0) {
      return;
    }
    try {
      // A manifest that came is read, and a plugin that went is no longer found
      await plugins.loadManifests?.();
    } catch (error) {
      console.error("piecemeal-git: the plugins could not be looked at", error);
    }
    const off = [...this.off];
    this.off.clear();
    for (const [id, dir] of off) {
      if (plugins.manifests !== undefined && plugins.manifests[id] === undefined) {
        this.read.add(dir);
        continue;
      }
      let on = false;
      try {
        on = (await plugins.enablePlugin(id)) && plugins.plugins[id] !== undefined;
      } catch (error) {
        console.error(`piecemeal-git: the plugin ${id} could not be turned on again`, error);
      }
      (on ? this.read : this.failed).add(dir);
    }
  }

  /**
   * True if a file of the settings folder may hold what runs now has not
   * read: the settings of Obsidian itself, which it reads when it starts,
   * and the files of a plugin that runs and did not read them anew, as this
   * one. The files of a plugin that does not run are read when it is turned
   * on.
   */
  unread(path: string): boolean {
    const plugins = pluginsOf(this.app);
    if (plugins === null || !path.startsWith(`${this.configDir}/plugins/`)) {
      return true;
    }
    if ([...this.read].some((dir) => inside(path, dir))) {
      return false;
    }
    if ([...this.failed].some((dir) => inside(path, dir))) {
      return true;
    }
    return Object.values(plugins.plugins).some((plugin) => plugin?.manifest?.dir !== undefined && inside(path, plugin.manifest.dir));
  }
}
