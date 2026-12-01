import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RemoteError } from "../git/protocol.ts";
import { type Plan, type SyncResult } from "../git/sync.ts";
import { ago, concerns, explain, files, httpsAddress, list, notes, progressText, restart, worthAsking } from "./words.ts";

describe("the words of the plugin", () => {
  it("says how long ago a sync was", () => {
    const now = Date.parse("2026-11-23T12:00:00Z");
    const minutes = (n: number): number => now - n * 60_000;
    assert.deepEqual(
      [minutes(0.5), minutes(1), minutes(59), minutes(60), minutes(23 * 60), minutes(24 * 60), minutes(72 * 60)].map((then) => ago(then, now)),
      ["just now", "1 minute ago", "59 minutes ago", "1 hour ago", "23 hours ago", "yesterday", "3 days ago"],
    );
  });

  it("counts files, and names a few of many", () => {
    assert.deepEqual([files(1), files(12)], ["1 file", "12 files"]);
    assert.equal(list(["a", "b", "c"], 2), "a, b and 1 more");
    assert.equal(progressText({ step: "taking", done: 3, total: 40 }), "Syncing… taking 40 files, 3 done");
    assert.equal(progressText({ step: "looking", done: 0, total: 0 }), "Syncing… looking at the vault and the repository");
  });

  it("says what to do about a sync that failed, where that is known", () => {
    assert.match(explain(new RemoteError("fetch: the server wants a token (401)", 401)), /Give one in the settings/);
    assert.match(explain(new RemoteError("fetch: the server refuses the token (403)", 403)), /Give a new one in the settings/);
    assert.match(explain(new RemoteError("fetch: no such repository", 404)), /Look at the address and the token/);
    assert.match(explain(new Error("Request Failed. ConnectException Failed to connect to /10.0.2.2:8417")), /^The server could not be reached/);
    assert.match(explain(new Error("net::ERR_NAME_NOT_RESOLVED")), /^The server could not be reached/);
    assert.equal(explain(new Error("pack: the checksum does not match")), "pack: the checksum does not match");
  });

  it("takes the address that a host shows for SSH for the one over HTTPS", () => {
    assert.equal(httpsAddress(" git@github.com:you/vault.git "), "https://github.com/you/vault.git");
    assert.equal(httpsAddress("ssh://git@host.example/you/vault.git"), "https://host.example/you/vault.git");
    assert.equal(httpsAddress("https://github.com/you/vault.git"), "https://github.com/you/vault.git");
    assert.equal(httpsAddress("http://name@10.0.0.2:8765/vault.git"), "http://name@10.0.0.2:8765/vault.git");
  });

  it("asks before a first sync of two sides that both hold files, and before many files go", () => {
    const plan = (over: Partial<Plan>): Plan => ({ first: false, tracked: 100, take: 0, send: 0, removeHere: [], removeThere: [], replace: [], bothChanged: [], ...over });
    const paths = (n: number): string[] => Array.from({ length: n }, (_, i) => `note ${i}.md`);
    assert.equal(worthAsking(plan({ first: true, take: 300 })), false);
    assert.equal(worthAsking(plan({ first: true, send: 300 })), false);
    assert.equal(worthAsking(plan({ first: true, take: 300, send: 2 })), true);
    // Nothing to send, but files of the vault give way to those of the repository
    assert.equal(worthAsking(plan({ first: true, take: 300, replace: paths(3) })), true);
    assert.equal(worthAsking(plan({ take: 50, send: 50, removeHere: paths(9), removeThere: paths(24) })), false);
    assert.equal(worthAsking(plan({ removeThere: paths(25) })), true);
    assert.equal(worthAsking(plan({ removeHere: paths(30) })), true);
    assert.equal(worthAsking(plan({ tracked: 12, removeHere: paths(9) })), false);
    assert.equal(worthAsking(plan({ tracked: 2000, removeThere: paths(400) })), false);
  });

  it("says which version has the name of a file that both sides changed, and when Obsidian has to start again", () => {
    const result = (over: Partial<SyncResult>): SyncResult => ({
      commit: null,
      downloaded: [],
      uploaded: [],
      deletedHere: [],
      deletedThere: [],
      merged: [],
      conflicts: [],
      later: [],
      earlier: [],
      replaced: [],
      clashes: [],
      tooLargeIgnored: [],
      tooLargeChanged: [],
      tooLargeThere: [],
      sameName: [],
      busy: [],
      versions: new Map(),
      ...over,
    });
    const copy = (name: string): string => `${name} (conflict 2026-11-22 0915).md`;
    assert.deepEqual(concerns(result({ downloaded: ["a.md"], conflicts: [{ path: "a.md", copy: copy("a") }] })), [
      "Changed on both sides: a.md. The version of the repository has the name now, and yours is kept beside it as a copy.",
    ]);
    // Where the times told which version is the later one, it says which one that was, and where yours is
    const later = concerns(
      result({
        downloaded: ["dir/b.md", "c.md", "d.md"],
        conflicts: [
          { path: "dir/b.md", copy: copy("dir/b") },
          { path: "c.md", copy: copy("c") },
          { path: "d.md", copy: copy("d") },
        ],
        later: [
          { path: "a.md", kept: "here" },
          { path: "dir/b.md", kept: "there", copy: copy("dir/b") },
          { path: "c.md", kept: "there", copy: copy("c") },
        ],
      }),
    );
    assert.deepEqual(later, [
      "Changed on both sides, and yours is the later one: a.md. Yours keeps the name and was sent. No copy was made: the version of the repository is in its history.",
      "Changed on both sides, and the repository's is the later one: dir/b.md (yours is now b (conflict 2026-11-22 0915).md), c.md (yours is now c (conflict 2026-11-22 0915).md). The version of the repository has the name now, and yours is kept beside it as a copy.",
      // A file of which both are kept without a word of the times is not said twice
      "Changed on both sides: d.md. The version of the repository has the name now, and yours is kept beside it as a copy.",
    ]);
    // A version of the repository that did not get into the vault is not said to have the name
    assert.deepEqual(concerns(result({ conflicts: [{ path: "big.png", copy: "big (conflict 2026-11-22 0915).png" }], later: [{ path: "big.png", kept: "there", copy: "big (conflict 2026-11-22 0915).png" }], tooLargeThere: ["big.png"] })), [
      "Changed on both sides: big.png. Yours is kept as a copy beside it. The version of the repository did not get the name: it could not be put into the vault this time.",
      "Too large to get on this device: big.png. The repository keeps its version, and this vault is left without it.",
    ]);
    assert.deepEqual(concerns(result({ downloaded: ["e.md"], earlier: ["e.md"] })), [
      "Changed on both sides, and yours held what the repository held before: e.md. The version of the repository has the name now. No copy was made: what yours held is in the history of the repository.",
    ]);
    // Nothing of it says that a file went where deleted files go
    assert.ok(!later.join(" ").includes("delete"));
    assert.match(concerns(result({ clashes: [{ path: "notes", copy: "notes (conflict 2026-11-22 0915)" }] }))[0], /What is here keeps the name/);
    assert.deepEqual(concerns(result({ replaced: ["a.md"] })), []);
    assert.match(notes(result({ replaced: ["a.md", "b.md"] }))[0], /replaced by its version: a\.md, b\.md\.$/);
    assert.deepEqual(restart(result({ downloaded: ["note.md", "settings.md"] }), ".obsidian"), []);
    assert.equal(restart(result({ downloaded: [".obsidian/app.json"] }), ".obsidian").length, 1);
    assert.equal(restart(result({ deletedHere: ["config/plugins/x/main.js"] }), "config").length, 1);
    assert.deepEqual(restart(result({ uploaded: [".obsidian/app.json"] }), ".obsidian"), []);
    // What has been read again since the sync took it asks for nothing
    const unread = (path: string): boolean => !path.startsWith(".obsidian/plugins/x/");
    assert.deepEqual(restart(result({ downloaded: [".obsidian/plugins/x/data.json"], deletedHere: [".obsidian/plugins/x/old.js"] }), ".obsidian", unread), []);
    assert.equal(restart(result({ downloaded: [".obsidian/plugins/x/data.json"], merged: [".obsidian/plugins/y/data.json"] }), ".obsidian", unread).length, 1);
  });
});
