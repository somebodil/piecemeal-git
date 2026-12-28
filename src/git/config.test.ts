import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { type GitSettings, gitSettings, parseConfig } from "./config.ts";

describe("the settings of git", () => {
  let root = "";
  let home = "";
  let vault = "";

  /** Runs git as the person whose home folder this is, with none of the settings of the one who runs the tests. */
  const git = (dir: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { PATH: process.env["PATH"], HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
  const read = (dir = vault): Promise<GitSettings | null> =>
    gitSettings(dir, { home, read: async (file) => (existsSync(file) && statSync(file).isFile() ? readFile(file, "utf8") : null) });

  before(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "piecemeal-config-")));
  });
  after(() => {
    rmSync(root, { recursive: true });
  });
  beforeEach(() => {
    const base = mkdtempSync(path.join(root, "case-"));
    home = path.join(base, "home");
    vault = path.join(home, "work", "vault");
    mkdirSync(vault, { recursive: true });
    git(vault, "init", "-q");
    git(vault, "symbolic-ref", "HEAD", "refs/heads/main");
  });

  it("reads a file as git does", () => {
    const file = path.join(root, "strange");
    const text = [
      "[core] editor = vi ; a comment",
      "[Remote \"My \\\"Own\\\" One\"]",
      "\tURL = https://host.example/a.git   # a comment",
      "  Fetch = \"+refs/heads/*:refs/remotes/x/*\"",
      "[user]",
      "name = \"  A # B ; \" C  D  ",
      "email=a\\\\b\\tc\\\"d",
      "long = one \\",
      "  two\\",
      "",
      "empty =",
      "; name = not this",
      "[branch \"feature/a.b\"]\r",
      "\tmerge = refs/heads/x\r",
      "",
    ].join("\n");
    writeFileSync(file, text);
    const told = git(root, "config", "--file", file, "--list", "-z").split("\0").slice(0, -1);
    assert.deepEqual(
      parseConfig(text).map(([name, value]) => `${name}\n${value}`),
      told,
    );
  });

  it("finds the address, the branch and who the commits are by", async () => {
    assert.deepEqual(await read(), { address: undefined, branch: "main", authorName: undefined, authorEmail: undefined, sshCommand: undefined });
    git(vault, "config", "--global", "user.name", "Of the person");
    git(vault, "config", "--global", "user.email", "person@example.com");
    git(vault, "config", "user.name", "Of the vault");
    git(vault, "config", "core.sshCommand", "ssh -i ~/.ssh/vault");
    git(vault, "remote", "add", "origin", "git@github.com:you/vault.git");
    assert.deepEqual(await read(), {
      address: "git@github.com:you/vault.git",
      branch: "main",
      authorName: "Of the vault",
      authorEmail: "person@example.com",
      sshCommand: "ssh -i ~/.ssh/vault",
    });
  });

  it("follows the branch that is checked out to its remote, and falls back as git does", async () => {
    git(vault, "remote", "add", "mine", "https://host.example/mine.git");
    assert.equal((await read())?.address, "https://host.example/mine.git");
    git(vault, "remote", "add", "origin", "https://host.example/origin.git");
    assert.equal((await read())?.address, "https://host.example/origin.git");
    git(vault, "config", "branch.main.remote", "mine");
    git(vault, "config", "branch.main.merge", "refs/heads/notes/2026");
    assert.deepEqual([(await read())?.address, (await read())?.branch], ["https://host.example/mine.git", "notes/2026"]);
    git(vault, "-c", "user.name=x", "-c", "user.email=x@example.com", "commit", "-q", "--allow-empty", "-m", "one");
    git(vault, "checkout", "-q", "--detach");
    assert.deepEqual([(await read())?.address, (await read())?.branch], ["https://host.example/origin.git", undefined]);
  });

  it("takes the files that a file names, on the condition that it gives", async () => {
    const include = (key: string, name: string): void => {
      writeFileSync(path.join(home, `${name}.inc`), `[user]\nname = ${name}\n`);
      git(vault, "config", "--global", "--add", key, `${name}.inc`);
    };
    const same = async (name: string): Promise<void> => {
      assert.equal((await read())?.authorName, name);
      assert.equal(git(vault, "config", "user.name").trim(), name);
    };
    include("include.path", "all");
    await same("all");
    include("includeIf.gitdir:~/work/.path", "work");
    await same("work");
    include("includeIf.gitdir:~/WORK/.path", "capitals");
    include("includeIf.gitdir:~/private/.path", "private");
    await same("work");
    include("includeIf.gitdir/i:~/WORK/.path", "any case");
    await same("any case");
    include("includeIf.gitdir:vault/.git.path", "named");
    await same("named");
  });

  it("puts another start in the place of the longest that fits, as git does", async () => {
    git(vault, "remote", "add", "origin", "gh:you/vault.git");
    git(vault, "config", "--global", "url.https://wrong.example/.insteadOf", "g");
    git(vault, "config", "--global", "url.git@github.com:.insteadOf", "gh:");
    assert.equal((await read())?.address, "git@github.com:you/vault.git");
    assert.equal(git(vault, "remote", "get-url", "origin").trim(), "git@github.com:you/vault.git");
  });

  it("reads a worktree, and nothing for a folder that is not the top of a repository", async () => {
    git(vault, "remote", "add", "origin", "https://host.example/vault.git");
    git(vault, "-c", "user.name=x", "-c", "user.email=x@example.com", "commit", "-q", "--allow-empty", "-m", "one");
    const tree = path.join(home, "tree");
    git(vault, "worktree", "add", "-q", "-b", "other", tree);
    assert.deepEqual(await read(tree), { address: "https://host.example/vault.git", branch: "other", authorName: undefined, authorEmail: undefined, sshCommand: undefined });
    mkdirSync(path.join(vault, "Notes"));
    assert.equal(await read(path.join(vault, "Notes")), null);
  });
});
