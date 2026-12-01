import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULTS, readStored } from "./stored.ts";

describe("what the plugin keeps on the device", () => {
  const last = { at: 1_795_000_000_000, ok: true, text: "Synced: 2 taken, 0 sent.", attention: false };

  it("starts as the plugin comes where nothing is kept", () => {
    assert.deepEqual(readStored(null, null), { config: DEFAULTS, state: { last: null, panelPlaced: false } });
    assert.deepEqual(readStored(undefined, undefined), { config: DEFAULTS, state: { last: null, panelPlaced: false } });
    for (const kept of ["", "{", 3, [], true]) {
      assert.deepEqual(readStored(kept, kept), { config: DEFAULTS, state: { last: null, panelPlaced: false } });
    }
  });

  it("reads the settings and how the last sync went, each from its place", () => {
    const stored = readStored({ url: "https://host.example/vault.git", everyMinutes: 10, onStart: true }, { last, panelPlaced: true });
    assert.deepEqual(stored.config, { ...DEFAULTS, url: "https://host.example/vault.git", everyMinutes: 10, onStart: true });
    assert.deepEqual(stored.state, { last, panelPlaced: true });
  });

  it("lets the version of this device keep the name where it is the later one, unless it is told to always keep both", () => {
    assert.equal(DEFAULTS.onConflict, "later");
    assert.equal(readStored({ onConflict: "both" }, null).config.onConflict, "both");
    assert.equal(readStored({ onConflict: "later" }, null).config.onConflict, "later");
    // Settings that were kept before there was such a setting, and a word that is none of the two
    assert.equal(readStored({ mergeText: false }, null).config.onConflict, "later");
    assert.equal(readStored({ onConflict: "newest" }, null).config.onConflict, "later");
    assert.equal(readStored({ onConflict: true }, null).config.onConflict, "later");
  });

  it("takes only what is a setting, and only of the kind that the setting is", () => {
    const stored = readStored(
      { url: 7, branch: "main", maxFileMB: "20", mergeText: "yes", everyMinutes: Number.NaN, onStart: true, last, more: "than a setting" },
      { last: { at: "then", ok: true, text: "" }, panelPlaced: "yes" },
    );
    assert.deepEqual(stored.config, { ...DEFAULTS, branch: "main", onStart: true });
    assert.deepEqual(stored.state, { last: null, panelPlaced: false });
  });
});
