import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { App } from "obsidian";
import { PluginPause } from "./plugins.ts";

/**
 * The plugins of a vault as Obsidian keeps them, as far as they are asked
 * for: `installed` are the folders on the disk, by the ids of the plugins,
 * and `running` the plugins that run. What is done to them is in `said`.
 */
function obsidian(installed: Record<string, string>, running: string[], failsToLoad: string[] = []) {
  const said: string[] = [];
  const manifestOf = (id: string): { id: string; dir: string } => ({ id, dir: installed[id] });
  const found = (): Record<string, unknown> => Object.fromEntries(Object.keys(installed).map((id) => [id, manifestOf(id)]));
  const plugins = {
    plugins: Object.fromEntries(running.map((id) => [id, { manifest: manifestOf(id) }])) as Record<string, { manifest: { id: string; dir: string } } | undefined>,
    manifests: found(),
    disablePlugin(id: string): Promise<void> {
      said.push(`off ${id}`);
      delete plugins.plugins[id];
      return Promise.resolve();
    },
    enablePlugin(id: string): Promise<boolean> {
      said.push(`on ${id}`);
      if (plugins.manifests[id] === undefined || failsToLoad.includes(id)) {
        return Promise.resolve(false);
      }
      plugins.plugins[id] = { manifest: manifestOf(id) };
      return Promise.resolve(true);
    },
    loadManifests(): Promise<void> {
      said.push("manifests");
      plugins.manifests = found();
      return Promise.resolve();
    },
  };
  return { app: { plugins } as unknown as App, said, plugins };
}

describe("turning plugins off while their files are written", () => {
  it("turns off the plugins that run and have a file among them, but itself, and on again afterwards", async () => {
    const o = obsidian(
      { icons: ".obsidian/plugins/icons", other: ".obsidian/plugins/other", resting: ".obsidian/plugins/resting", "piecemeal-git": ".obsidian/plugins/piecemeal-git" },
      ["icons", "other", "piecemeal-git"],
    );
    const pause = new PluginPause(o.app, "piecemeal-git", ".obsidian");
    await pause.pause([
      "notes/a.md",
      ".obsidian/plugins/icons/data.json",
      ".obsidian/plugins/icons-2/data.json",
      ".obsidian/plugins/piecemeal-git/main.js",
      ".obsidian/plugins/resting/data.json",
      ".obsidian/app.json",
    ]);
    assert.deepEqual(o.said, ["off icons"]);
    // A sync that starts over tells it again. What is off stays off, and another one goes off.
    await pause.pause([".obsidian/plugins/icons/data.json", ".obsidian/plugins/other/main.js"]);
    assert.deepEqual(o.said, ["off icons", "off other"]);
    await pause.resume();
    assert.deepEqual(o.said, ["off icons", "off other", "manifests", "on icons", "on other"]);
    assert.deepEqual(Object.keys(o.plugins.plugins).sort(), ["icons", "other", "piecemeal-git"]);
    // Read anew, or read when the plugin is turned on: nothing to open Obsidian again for
    assert.equal(pause.unread(".obsidian/plugins/icons/data.json"), false);
    assert.equal(pause.unread(".obsidian/plugins/resting/data.json"), false);
    // What runs on with what it read
    assert.equal(pause.unread(".obsidian/plugins/piecemeal-git/main.js"), true);
    assert.equal(pause.unread(".obsidian/app.json"), true);
    await pause.resume();
    assert.equal(o.said.length, 5);
  });

  it("does not turn on what the sync removed, and tells of a plugin that did not come on again", async () => {
    const installed: Record<string, string> = { gone: ".obsidian/plugins/gone", broken: ".obsidian/plugins/broken" };
    const o = obsidian(installed, ["gone", "broken"], ["broken"]);
    const pause = new PluginPause(o.app, "piecemeal-git", ".obsidian");
    await pause.pause([".obsidian/plugins/gone/main.js", ".obsidian/plugins/broken/main.js"]);
    delete installed.gone;
    await pause.resume();
    assert.deepEqual(o.said, ["off gone", "off broken", "manifests", "on broken"]);
    assert.equal(pause.unread(".obsidian/plugins/gone/main.js"), false);
    assert.equal(pause.unread(".obsidian/plugins/broken/main.js"), true);
  });

  it("does nothing where Obsidian has none of it, and then counts every setting as not read", async () => {
    const pause = new PluginPause({} as App, "piecemeal-git", ".obsidian");
    await pause.pause([".obsidian/plugins/x/data.json"]);
    await pause.resume();
    assert.equal(pause.unread(".obsidian/plugins/x/data.json"), true);
  });
});
