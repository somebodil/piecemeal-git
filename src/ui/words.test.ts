import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type GitSettings } from "../git/config.ts";
import { RemoteError } from "../git/protocol.ts";
import { emptyResult, type Plan, type SyncResult } from "../git/sync.ts";
import { DEFAULTS, type Settings } from "./stored.ts";
import { ago, concerns, explain, files, gitAddress, headline, httpsAddress, list, notes, progressText, restart, sameAddress, wayText, withGit, worthAsking } from "./words.ts";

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
    assert.equal(httpsAddress("ssh://git@host.example:2222/you/vault.git"), "https://host.example/you/vault.git");
    assert.equal(httpsAddress("https://github.com/you/vault.git"), "https://github.com/you/vault.git");
    assert.equal(httpsAddress("http://name@10.0.0.2:8765/vault.git"), "http://name@10.0.0.2:8765/vault.git");
  });

  it("takes from git what a person did not give, as far as the plugin can use it", () => {
    const git = { address: "git@github.com:you/vault.git", branch: "main", authorName: "You", authorEmail: "you@example.com" };
    const took = (given: Partial<Settings>, from: GitSettings | null = git): string[] => {
      const { url, branch, authorName, authorEmail } = withGit({ ...DEFAULTS, ...given }, from);
      return [url, branch, authorName, authorEmail];
    };
    assert.deepEqual(took({}), ["https://github.com/you/vault.git", "main", "You", "you@example.com"]);
    assert.deepEqual(took({ branch: "notes", authorName: "Phone" }), ["https://github.com/you/vault.git", "notes", "Phone", "you@example.com"]);
    // The branch of git is none of another repository
    assert.deepEqual(took({ url: "https://host.example/other.git" }), ["https://host.example/other.git", "", "You", "you@example.com"]);
    assert.deepEqual(took({ url: "https://host.example/other.git" }, null), ["https://host.example/other.git", "", "", ""]);
    assert.deepEqual(took({}, null), ["", "", "", ""]);
    const address = (text: string): string => gitAddress({ address: text });
    assert.equal(address("https://you:secret@host.example/vault.git"), "https://you@host.example/vault.git");
    assert.equal(address("work:you/vault.git"), "work:you/vault.git");
    assert.deepEqual([address("/srv/vault.git"), address("file:///srv/vault.git"), address("C:/vault.git"), gitAddress({})], ["", "", "", ""]);
  });

  it("asks before a first sync of two sides that both hold files, and before many files go", () => {
    const plan = (over: Partial<Plan>): Plan => ({ first: false, tracked: 100, take: 0, send: 0, removeHere: [], removeThere: [], replace: [], drop: [], bothChanged: [], links: [], ...over });
    const paths = (n: number): string[] => Array.from({ length: n }, (_, i) => `note ${i}.md`);
    assert.equal(worthAsking(plan({ first: true, take: 300 })), false);
    assert.equal(worthAsking(plan({ first: true, send: 300 })), false);
    assert.equal(worthAsking(plan({ first: true, take: 300, send: 2 })), true);
    // Nothing to send, but files of the vault give way to those of the repository
    assert.equal(worthAsking(plan({ first: true, take: 300, replace: paths(3) })), true);
    assert.equal(worthAsking(plan({ first: true, take: 300, drop: paths(1) })), true);
    assert.equal(worthAsking(plan({ drop: paths(30) })), true);
    assert.equal(worthAsking(plan({ take: 50, send: 50, removeHere: paths(9), removeThere: paths(24) })), false);
    assert.equal(worthAsking(plan({ removeThere: paths(25) })), true);
    assert.equal(worthAsking(plan({ removeHere: paths(30) })), true);
    assert.equal(worthAsking(plan({ tracked: 12, removeHere: paths(9) })), false);
    assert.equal(worthAsking(plan({ tracked: 2000, removeThere: paths(400) })), false);
  });

  it("says that the sync waits for the files that both sides changed, and when Obsidian has to start again", () => {
    const result = (over: Partial<SyncResult>): SyncResult => ({ ...emptyResult(), ...over });
    const waiting = result({ conflicts: ["a.md", "dir/b.png"] });
    assert.equal(headline(waiting), "Stopped: 2 files changed on both sides.");
    assert.deepEqual(concerns(waiting), [
      "Changed on both sides, and not put together: a.md, dir/b.png. Nothing is synced until you choose in the panel what each of them is to hold.",
    ]);
    // An attempt sent something before another device did, and the next one stopped
    assert.equal(headline(result({ uploaded: ["c.md"], conflicts: ["a.md"] })), "Synced in part: 0 taken, 1 sent. Stopped: 1 file changed on both sides.");
    assert.equal(headline(result({ downloaded: ["c.md"], uploaded: ["d.md"] })), "Synced: 1 taken, 1 sent.");
    assert.equal(headline(result({})), "Nothing to sync.");
    // A device that drops its own changes
    const dropped = result({ downloaded: ["c.md"], dropped: ["a.md", ".obsidian/app.json"] });
    assert.equal(headline(dropped), "Synced: 1 taken, 0 sent, 2 dropped.");
    assert.match(notes(dropped)[0], /^Changes of this device, dropped as the settings say: a\.md, \.obsidian\/app\.json\. /);
    assert.equal(restart(dropped, ".obsidian").length, 1);
    assert.deepEqual(concerns(dropped), []);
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

  it("says which encrypted files it could not take", () => {
    const [locked, damaged, ...rest] = concerns({ ...emptyResult(), locked: ["a.md", "b.md"], damaged: ["c.md"] });
    assert.match(locked, /^Encrypted in the repository, .*: a\.md, b\.md\. .*Give the key in the settings\.$/);
    assert.match(damaged, /^Damaged in the repository, .*: c\.md\. This vault stays as it is there\./);
    assert.deepEqual(rest, []);
  });

  it("takes two spellings of an address for one repository", () => {
    assert.equal(sameAddress("https://github.com/you/vault.git", "https://name@GitHub.com/you/vault/"), true);
    assert.equal(sameAddress("https://github.com/you/vault", "https://github.com/you/other"), false);
    assert.equal(sameAddress("https://github.com/you/vault", "https://github.com/You/vault"), false);
    assert.equal(sameAddress("work:you/vault.git", "work:you/vault"), true);
    assert.equal(withGit({ ...DEFAULTS, url: "https://github.com/you/vault" }, { address: "git@github.com:you/vault.git", branch: "notes" }).branch, "notes");
  });

  it("says how the vault is synced on a computer, and why", () => {
    const git: GitSettings = { address: "git@github.com:you/vault.git", branch: "notes" };
    assert.match(wayText(true, git, [2, 54, 0]), /^With git 2\.54\.0 on this computer, .* on its branch notes\./);
    assert.match(wayText(false, null, undefined), /This vault is not a git repository\.$/);
    assert.match(wayText(false, { branch: "main" }, [2, 54, 0]), /follows no other one\. Its git does not learn/);
    assert.match(wayText(false, git, undefined), /there is no git on this computer, or one older than 2\.25\. Its git/);
    assert.match(wayText(false, git, [2, 54, 0]), /The address below is not the one of the git repository/);
  });

  it("asks where a part of the changes is staged, and tells how much has come", () => {
    const plan: Plan = { first: false, tracked: 9, take: 0, send: 1, removeHere: [], removeThere: [], replace: [], drop: [], bothChanged: [], links: [] };
    assert.equal(worthAsking(plan), false);
    assert.equal(worthAsking({ ...plan, staged: ["a.md"] }), true);
    assert.equal(progressText({ step: "getting", done: 42, total: 100 }), "Syncing… getting what is new, 42%");
  });

  it("says what to do where git cannot sign in", () => {
    for (const said of ["fatal: could not read Username for 'https://x': terminal prompts disabled", "git@github.com: Permission denied (publickey).", "Host key verification failed."]) {
      assert.match(explain(new Error(said)), /^Git could not sign in/);
    }
    assert.match(explain(new Error("fatal: unable to access 'https://x/': Could not resolve host: x")), /^The server could not be reached/);
  });
});
