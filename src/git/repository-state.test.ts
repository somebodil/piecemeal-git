import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Computer } from "../../tests/computer.ts";
import { isGit } from "../../tests/server.ts";
import { agree, commit, LINES, send, server, world, type World } from "../../tests/world.ts";
import { type Plan } from "./sync.ts";

test("what cannot be gone on from stops the sync and leaves all as it is", async () => {
  const w = await world();
  await w.a.write("a.md", "x\n");
  commit(w.a);
  await w.a.write("a.md", "y\n");
  commit(w.a);
  const stops = async (why: RegExp): Promise<void> => {
    const before = [await w.a.files(), w.a.git("status", "--porcelain=v2", "--branch"), w.a.git("ls-remote", "origin")];
    await assert.rejects(w.sync(), why);
    assert.deepEqual([await w.a.files(), w.a.git("status", "--porcelain=v2", "--branch"), w.a.git("ls-remote", "origin")], before);
  };
  w.a.git("switch", "-q", "--detach");
  await stops(/detached HEAD/);
  w.a.git("switch", "-q", "main");
  w.a.git("bisect", "start");
  await stops(/a bisect/);
  w.a.git("bisect", "reset");
  assert.throws(() => w.a.git("revert", "--no-edit", "HEAD~1"));
  await stops(/a revert/);
  w.a.git("revert", "--abort");
  assert.throws(() => w.a.git("-c", "sequence.editor=:", "rebase", "-q", "--onto", "HEAD~2", "HEAD~1"));
  await stops(/a rebase/);
  w.a.git("rebase", "--abort");
  writeFileSync(path.join(w.a.dir, ".git/index.lock"), "");
  await stops(/index\.lock/);
  assert.equal(existsSync(path.join(w.a.dir, ".git/index.lock")), true);
  rmSync(path.join(w.a.dir, ".git/index.lock"));
  w.a.git("sparse-checkout", "set", "d");
  await stops(/sparse/);
  w.a.git("sparse-checkout", "disable");
  await w.sync();
  await agree(w);
});

test("a lock of another git is waited for", async () => {
  const w = await world();
  await w.a.write("a.md", "x\n");
  const lock = path.join(w.a.dir, ".git/index.lock");
  writeFileSync(lock, "");
  setTimeout(() => rmSync(lock), 300);
  await w.sync();
  await agree(w);
});

test("the branch that is checked out is the one that is synced, and one that the settings name otherwise stops it", async () => {
  const w = await world();
  w.a.git("switch", "-qc", "draft");
  await w.a.write("draft.md", "d\n");
  await assert.rejects(w.sync({ branch: "main" }), /name the branch main/);
  await w.sync({ branch: "draft" });
  assert.equal(w.a.git("ls-remote", "origin", "refs/heads/draft").split("\t")[0], w.a.git("rev-parse", "HEAD"));
  assert.equal(w.a.git("status", "--porcelain"), "");
  assert.equal(w.a.git("show", "origin/main:a.md"), LINES.trimEnd());
  // One that follows a branch of another name
  w.a.git("switch", "-q", "main");
  w.a.git("switch", "-qc", "local", "--track", "origin/main");
  await w.a.write("a.md", "l\n");
  await w.sync({ branch: "main" });
  assert.equal(w.a.git("ls-remote", "origin", "refs/heads/main").split("\t")[0], w.a.git("rev-parse", "HEAD"));
  assert.equal(w.a.git("ls-remote", "origin", "refs/heads/local"), "");
});

test("a branch that is gone from the server is not made again", async () => {
  const w = await world();
  server.git(`${w.name}.git`, "update-ref", "-d", "refs/heads/main");
  await w.a.write("a.md", "x\n");
  await assert.rejects(w.sync(), /has no branch main any more/);
  assert.equal(await w.a.read("a.md"), "x\n");
});

test("a repository with nothing in it gets what the vault holds, with or without a commit there", async () => {
  for (const committed of [false, true]) {
    const name = `empty-${committed}`;
    server.createRepo(name);
    const a = new Computer(path.join(server.root, `${name}-a`));
    mkdirSync(a.dir);
    a.git("init", "-q");
    a.git("symbolic-ref", "HEAD", "refs/heads/main");
    a.git("remote", "add", "origin", path.join(server.root, `${name}.git`));
    const w: World = { name, url: "", a, b: a, sync: async (more) => (await a.repository(more)).sync() };
    assert.equal((await w.sync()).commit, null);
    await a.write("a.md", "a\n");
    if (committed) {
      a.git("add", "-A");
      a.git("-c", "user.name=x", "-c", "user.email=x@y", "commit", "-qm", "x");
      await a.write("b.md", "b\n");
    }
    assert.ok((await w.sync()).uploaded.includes("a.md"));
    assert.equal(a.git("log", "-1", "--format=%an"), "piecemeal-git");
    await agree(w);
  }
});

test("a vault without a commit meets a repository with files: the repository is right, and what gives way can be had back", async () => {
  const w = await world({ "a.md": "theirs\n", "b.md": "b\n", ".gitignore": "ignored.md\n", "ignored.md": "tracked all the same\n" });
  const a = new Computer(path.join(server.root, `${w.name}-new`));
  mkdirSync(a.dir);
  a.git("init", "-q");
  a.git("symbolic-ref", "HEAD", "refs/heads/main");
  a.git("remote", "add", "origin", path.join(server.root, `${w.name}.git`));
  await a.write("a.md", "mine\n");
  await a.write("only here.md", "here\n");
  await a.write("ignored.md", "mine too\n");
  let plan: Plan | null = null;
  const result = await (await a.repository({ confirm: (asked) => Promise.resolve(((plan = asked), true)) })).sync();
  assert.equal(plan!.first, true);
  assert.deepEqual(result.replaced.sort(), ["a.md", "ignored.md"]);
  assert.deepEqual(result.uploaded, ["only here.md"]);
  assert.deepEqual((await a.trashed()).sort(), ["mine\n", "mine too\n"]);
  await agree({ ...w, a });
});

test("two histories with nothing in common are left to the person", async () => {
  const w = await world();
  w.a.git("switch", "-q", "--orphan", "new");
  await w.a.write("x.md", "x\n");
  commit(w.a);
  w.a.git("branch", "-qM", "main");
  await assert.rejects(w.sync(), /no commit in common/);
  assert.equal(await w.a.read("x.md"), "x\n");
});

test("a hook that checks commits has its say, and the one that checks what is sent too", { skip: process.platform === "win32" }, async () => {
  const w = await world();
  const hook = (name: string, text: string): void => writeFileSync(path.join(w.a.dir, ".git/hooks", name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  hook("pre-commit", "if git diff --cached | grep -q SECRET; then echo no secrets >&2; exit 1; fi");
  await w.a.write("a.md", "SECRET\n");
  const before = [w.a.git("status", "--porcelain"), w.a.git("rev-parse", "HEAD")];
  await assert.rejects(w.sync(), /pre-commit hook.*no secrets/);
  assert.deepEqual([w.a.git("status", "--porcelain"), w.a.git("rev-parse", "HEAD")], before);
  hook("pre-commit", 'printf "fine\\n" > a.md; git add a.md');
  hook("pre-push", "cat > pushed");
  await w.sync();
  assert.equal(w.a.git("show", "HEAD:a.md"), "fine");
  assert.match((await w.a.read("pushed"))!, /refs\/heads\/main/);
  rmSync(path.join(w.a.dir, "pushed"));
  await agree(w);
  rmSync(path.join(w.a.dir, ".git/hooks/pre-commit"));
  hook("pre-push", "echo not today >&2; exit 1");
  await w.a.write("a.md", "again\n");
  await assert.rejects(w.sync(), /not today/);
});

test("commits are signed where git is told to, and a signature that fails stops the sync before it does anything", { skip: process.platform === "win32" || !isGit(34) }, async () => {
  const w = await world();
  const key = path.join(server.root, `${w.name}-key`);
  await new Promise((resolve) => spawn("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]).on("close", resolve));
  if (!existsSync(key)) {
    return;
  }
  w.a.git("config", "gpg.format", "ssh");
  w.a.git("config", "user.signingkey", key);
  w.a.git("config", "commit.gpgsign", "true");
  await w.a.write("a.md", "signed\n");
  await w.sync();
  assert.match(w.a.git("cat-file", "commit", "HEAD"), /BEGIN SSH SIGNATURE/);
  await agree(w);
  w.a.git("config", "user.signingkey", `${key}-none`);
  await w.a.write("a.md", "not signed\n");
  const there = w.a.git("ls-remote", "origin");
  await assert.rejects(w.sync());
  assert.equal(w.a.git("ls-remote", "origin"), there);
  assert.equal(await w.a.read("a.md"), "not signed\n");
});

test("a token goes in place of the login of git, and shows nowhere", async () => {
  const w = await world();
  server.credentials = "me:s3cret-token";
  try {
    w.a.git("remote", "set-url", "origin", w.url);
    await w.a.write("a.md", "by token\n");
    await assert.rejects(w.sync(), (error: Error) => !error.message.includes("s3cret"));
    const login = { url: w.url, username: "me", password: "s3cret-token" };
    const seen: string[][] = [];
    await w.sync({ login, confirm: () => Promise.resolve(true) });
    assert.equal(seen.length, 0);
    await assert.rejects(w.sync({ login: { ...login, password: "wrong-token" } }), (error: Error) => !error.message.includes("wrong-token"));
    assert.equal(w.a.git("rev-parse", "origin/main"), w.a.git("rev-parse", "HEAD"));
    assert.doesNotMatch(readFileSync(path.join(w.a.dir, ".git/config"), "utf8"), /s3cret/);
  } finally {
    server.credentials = null;
    w.a.git("remote", "set-url", "origin", path.join(server.root, `${w.name}.git`));
  }
  await agree(w);
});

test("another device that sends while the sync runs is taken in, and force is never used", async () => {
  const w = await world();
  await w.a.write("a.md", LINES.replace("one", "ONE"));
  let times = 0;
  const result = await w.sync({
    beforeWrite: () => Promise.resolve(),
    confirm: () => Promise.resolve(true),
    message: () => {
      // Told as the commit is made: after the server was asked, and before it is sent
      if (times++ < 2) {
        server.commit(w.name, { [`race ${times}.md`]: "r\n", "a.md": LINES.replace("nine", `NINE ${times}`) }, "race");
      }
      return "Sync from a computer";
    },
  });
  assert.deepEqual(result.downloaded.sort(), ["race 1.md", "race 2.md"]);
  assert.equal(await w.a.read("a.md"), LINES.replace("one", "ONE").replace("nine", "NINE 2"));
  await agree(w);
  await w.a.write("a.md", "x\n");
  await assert.rejects(
    w.sync({
      message: () => {
        server.commit(w.name, { "race.md": String(times++) }, "race");
        return "m";
      },
    }),
    /turned away/,
  );
  assert.equal(await w.a.read("a.md"), "x\n");
  await w.sync();
  await agree(w);
});

test("a server that turns a commit away by a rule of its own is not asked again, and is quoted", async () => {
  const w = await world();
  writeFileSync(path.join(server.root, `${w.name}.git/hooks/pre-receive`), "#!/bin/sh\necho nobody may write here >&2\nexit 1\n", { mode: 0o755 });
  await w.a.write("a.md", "x\n");
  await assert.rejects(w.sync(), /pre-receive hook declined.*nobody may write here/);
  assert.equal(w.a.git("status", "--porcelain"), " M a.md");
});

test("a file that is changed while the sync writes stays, and what came is not taken back by it", async () => {
  const w = await world({ "a.md": LINES, "b.md": LINES, "gone.md": "g\n", "z.md": "z\n" });
  await w.b.write("a.md", LINES.replace("nine", "NINE"));
  await w.b.write("b.md", LINES.replace("nine", "NINE"));
  await w.b.fs.remove("gone.md");
  await w.b.write("new.md", "theirs\n");
  send(w.b);
  const result = await w.sync({
    beforeWrite: async () => {
      await w.a.write("a.md", LINES.replace("one", "typed"));
      await w.a.write("b.md", LINES.replace("nine", "typed"));
      await w.a.write("gone.md", "typed\n");
      await w.a.write("new.md", "typed\n");
    },
  });
  assert.deepEqual(result.busy.sort(), ["a.md", "b.md", "gone.md", "new.md"]);
  assert.equal(await w.a.read("a.md"), LINES.replace("one", "typed"));
  const next = await w.sync();
  assert.deepEqual(next.conflicts, ["b.md", "new.md"]);
  await (await w.a.repository()).resolve(new Map([["b.md", "mine"], ["new.md", "theirs"]]));
  const last = await w.sync();
  assert.deepEqual(last.merged, ["a.md"]);
  assert.equal(await w.a.read("a.md"), LINES.replace("one", "typed").replace("nine", "NINE"));
  assert.equal(await w.a.read("gone.md"), "typed\n");
  await agree(w);
});

test("a commit that somebody makes while the sync writes stays", async () => {
  const w = await world({ "a.md": LINES, "b.md": "b\n" });
  await w.b.write("a.md", LINES.replace("nine", "NINE"));
  send(w.b);
  await assert.rejects(
    w.sync({
      beforeWrite: async () => {
        await w.a.write("b.md", "by hand\n");
        commit(w.a, "in between");
      },
    }),
    /Another program changed the repository/,
  );
  assert.equal(w.a.git("log", "-1", "--format=%s"), "in between");
  await w.sync();
  assert.equal(await w.a.read("a.md"), LINES.replace("nine", "NINE"));
  assert.equal(await w.a.read("b.md"), "by hand\n");
  assert.match(w.a.git("log", "--format=%s"), /in between/);
  await agree(w);
});

test("changes are listed and taken back", async () => {
  const w = await world();
  await w.a.write("a.md", "changed\n");
  await w.a.write("n/new.md", "new\n");
  w.a.git("add", "n/new.md");
  await w.a.fs.remove("d/b.md");
  await w.a.write(".obsidian/workspace.json", "x");
  const repository = await w.a.repository();
  const { synced, changes } = await repository.localChanges();
  assert.equal(synced, true);
  assert.deepEqual(changes.map(({ path: p, kind, beforeSize, size }) => [p, kind, beforeSize, size]), [
    ["a.md", "changed", LINES.length, 8],
    ["d/b.md", "removed", 2, null],
    ["n/new.md", "new", null, 4],
  ]);
  await repository.revert(changes);
  assert.equal(w.a.git("status", "--porcelain"), "?? .obsidian/workspace.json");
  assert.deepEqual((await w.a.trashed()).sort(), ["changed\n", "new\n"]);
  assert.equal(existsSync(path.join(w.a.dir, "n")), false);
});

test("a shallow clone and one without contents sync", async () => {
  const w = await world();
  for (let i = 0; i < 5; i++) {
    server.commit(w.name, { "h.md": `${i}\n` }, `h${i}`);
  }
  // Not over HTTP: that server is in this process, which waits for git here
  const url = `file://${server.root.replaceAll(path.sep, "/")}/${w.name}.git`;
  server.git(".", "clone", "-q", "--depth=1", url, `${w.name}-shallow`);
  server.git(".", "clone", "-q", "--filter=blob:none", url, `${w.name}-partial`);
  for (const kind of ["shallow", "partial"]) {
    const a = new Computer(path.join(server.root, `${w.name}-${kind}`));
    await a.write("a.md", LINES.replace("one", kind));
    server.commit(w.name, { [`${kind}.md`]: "k\n", "a.md": LINES.replace("nine", kind) }, "there");
    const result = await (await a.repository()).sync();
    assert.deepEqual(result.merged, ["a.md"]);
    assert.equal(a.git("status", "--porcelain"), "");
    server.commit(w.name, { "a.md": LINES }, "back");
    await (await a.repository()).sync();
  }
});

test("the branches of the server are told", async () => {
  const w = await world();
  server.git(`${w.name}.git`, "branch", "other", "main");
  assert.deepEqual(await (await w.a.repository()).branches(), { names: ["main", "other"], opensWith: "main" });
});

test("no sync tidies a repository up, neither the one of the vault nor one in a folder that it is sent to", async () => {
  const w = await world();
  server.git(`${w.name}.git`, "config", "receive.autogc", "true");
  for (const dir of [`${w.name}.git`, `${w.name}-a`]) {
    server.git(dir, "config", "gc.auto", "1");
  }
  const trace = path.join(server.root, `${w.name}.trace`);
  for (let i = 0; i < 3; i++) {
    await w.a.write(`new ${i}.md`, "n\n");
    server.commit(w.name, { [`there ${i}.md`]: "t\n" }, "there");
    await w.sync({}, { GIT_TRACE2_EVENT: trace.replaceAll(path.sep, "/") });
  }
  const run = readFileSync(trace, "utf8").split("\n").filter((line) => line.includes('"event":"start"'));
  assert.ok(run.some((line) => line.includes("receive-pack")));
  assert.deepEqual(run.filter((line) => /"(?:maintenance|gc|repack)"/.test(line)), []);
  await agree(w);
});
