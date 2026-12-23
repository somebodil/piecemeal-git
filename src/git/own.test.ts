import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { NodeFs, nodeHttp } from "../../tests/node.ts";
import { TestServer } from "../../tests/server.ts";
import { runner } from "../platform/run.ts";
import { type Http } from "./http.ts";
import { ownHttp, type Run, sshAddress } from "./own.ts";
import { lsRefs, mayWrite, RemoteError } from "./protocol.ts";
import { sync, type SyncResult } from "./sync.ts";

describe("the way of git on a computer", () => {
  const server = new TestServer();
  /** Plays ssh: runs on this machine what the server would run, which is the last of its arguments */
  let ssh = "";
  let run: Run;
  const never: Http = () => Promise.reject(new Error("nothing goes over HTTP"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

  before(async () => {
    await server.start();
    const file = path.join(server.root, "ssh.sh");
    writeFileSync(file, 'for last; do :; done\nPATH="$(git --exec-path):$PATH" exec sh -c "$last"\n');
    ssh = `sh '${file}'`;
    run = runner(spawn, server.root, env, process.platform);
  });
  after(async () => {
    await server.stop();
  });

  const syncWith = (http: Http, url: string, vault: string): Promise<SyncResult> =>
    sync({
      fs: new NodeFs(path.join(server.root, vault)),
      http,
      remote: { url },
      storeDir: ".piecemeal",
      author: { name: "Computer", email: "computer@example.com" },
      message: () => "from a computer",
      maxFileBytes: 1024 * 1024,
      batchBytes: 1024 * 1024,
    });

  it("tells an address for SSH from any other", () => {
    assert.deepEqual(sshAddress("git@github.com:you/vault.git"), { host: "git@github.com", path: "you/vault.git" });
    assert.deepEqual(sshAddress("work:vault.git"), { host: "work", path: "vault.git" });
    assert.deepEqual(sshAddress("ssh://git@host.example:2222/you/vault.git"), { host: "git@host.example", port: "2222", path: "/you/vault.git" });
    assert.deepEqual(sshAddress("ssh://host.example/~you/vault.git"), { host: "host.example", port: undefined, path: "~you/vault.git" });
    for (const other of ["https://host.example/vault.git", "file:///srv/vault.git", "/srv/a:b.git", "C:/vault.git", "C:\\vault.git", "-oProxyCommand=x:vault.git", "ssh://-oProxyCommand=x/vault.git"]) {
      assert.equal(sshAddress(other), null, other);
    }
  });

  it("syncs both ways over SSH", async () => {
    server.createRepo("over ssh's");
    server.commit("over ssh's", { "a.md": "from there\n", "한글/b.md": "b\n" }, "first");
    const address = `git@host.example:${path.join(server.root, "over ssh's.git")}`;
    const http = ownHttp({ address, sshCommand: ssh }, never, run);
    mkdirSync(path.join(server.root, "vault"));
    writeFileSync(path.join(server.root, "vault", "c.md"), "from here\n");
    // More than a pipe holds at once
    writeFileSync(path.join(server.root, "vault", "large.txt"), Array.from({ length: 60_000 }, () => Math.random().toString(36).slice(2, 14)).join("\n"));
    const first = await syncWith(http, address, "vault");
    assert.deepEqual([first.downloaded.sort(), first.uploaded.sort()], [["a.md", "한글/b.md"], ["c.md", "large.txt"]]);
    server.commit("over ssh's", { "a.md": "changed there\n" }, "second");
    assert.deepEqual((await syncWith(http, address, "vault")).downloaded, ["a.md"]);
    assert.equal(server.git("over ssh's.git", "fsck", "--strict"), "");
    assert.equal(server.git("over ssh's.git", "show", "main:c.md"), "from here");
    await mayWrite(http, { url: address });
  });

  it("waits for the answer of a server that hangs up when there is nothing more to read", async () => {
    server.createRepo("hasty");
    server.commit("hasty", { "a.md": "a\n" }, "first");
    const file = path.join(server.root, "hasty.mjs");
    // Passes on what goes both ways, and says nothing more once its input ends
    writeFileSync(
      file,
      `import { spawn } from "node:child_process";
      const child = spawn("sh", ["-c", process.argv.at(-1)], { stdio: ["pipe", "pipe", "inherit"] });
      process.stdin.on("end", () => process.exit(0)).pipe(child.stdin);
      child.stdout.on("data", (piece) => { for (const byte of piece) process.stdout.write(Buffer.of(byte)); });
      child.on("close", () => process.exit(0));`,
    );
    const address = `git@host.example:${path.join(server.root, "hasty.git")}`;
    const http = ownHttp({ address, sshCommand: `'${process.execPath}' '${file}'` }, never, run);
    assert.equal((await lsRefs(http, { url: address })).heads.size, 1);
    mkdirSync(path.join(server.root, "hasty vault"));
    writeFileSync(path.join(server.root, "hasty vault", "b.md"), "b\n");
    const result = await syncWith(http, address, "hasty vault");
    assert.deepEqual([result.downloaded, result.uploaded], [["a.md"], ["b.md"]]);
    assert.equal(server.git("hasty.git", "show", "main:b.md"), "b");
  });

  it("says why the repository could not be reached over SSH", async () => {
    const failing = (command: string): Http => ownHttp({ address: "git@host.example:vault.git", sshCommand: command }, never, run);
    const refused = failing("sh -c 'echo \"git@host.example: Permission denied (publickey).\" >&2; exit 255'");
    // No answer of the server: a sync must not take it for one
    await assert.rejects(lsRefs(refused, { url: "x" }), (error: Error) => !(error instanceof RemoteError) && /over SSH.*Permission denied \(publickey\)/.test(error.message));
    const unknown = failing("sh -c 'echo \"ERROR: Repository not found.\" >&2; exit 1'");
    await assert.rejects(mayWrite(unknown, { url: "x" }), (error: Error) => error instanceof RemoteError && error.message.includes("Repository not found"));
    await assert.rejects(lsRefs(failing("sh -c 'echo Welcome'"), { url: "x" }), /does not answer as git does/);
    // Cut off after what the server says first: not a repository without branches
    await assert.rejects(lsRefs(failing("sh -c 'printf \"000eversion 2\\n0000\"'"), { url: "x" }), /ended before the answer was there/);
    server.createRepo("old");
    await assert.rejects(lsRefs(ownHttp({ address: `host:${path.join(server.root, "old.git")}`, sshCommand: `env -u GIT_PROTOCOL ${ssh}` }, never, run), { url: "x" }), /does not speak version 2/);
  });

  it("uses the login that git keeps for HTTPS, and asks for it once", async () => {
    const url = server.createRepo("login");
    server.commit("login", { "a.md": "a\n" }, "first");
    server.credentials = "you:sécret";
    try {
      server.git(".", "init", "-q", "kept");
      const cwd = path.join(server.root, "kept");
      let asked = 0;
      const inKept = runner(spawn, cwd, env, process.platform);
      const counted: Run = (program) => {
        asked++;
        return inKept(program);
      };
      // Nothing kept yet, and nobody is asked for it
      await assert.rejects(mayWrite(ownHttp({ address: url }, nodeHttp, counted), { url }), /the server wants a token/);
      server.git("kept", "config", "credential.helper", "!f() { echo username=you; echo password=sécret; }; f");
      asked = 0;
      const now = ownHttp({ address: url }, nodeHttp, counted);
      await mayWrite(now, { url });
      mkdirSync(path.join(server.root, "kept vault"));
      assert.deepEqual((await syncWith(now, url, "kept vault")).downloaded, ["a.md"]);
      assert.equal(asked, 1);
      // Without a git program the server is asked all the same
      await assert.rejects(mayWrite(ownHttp({ address: url }, nodeHttp, () => Promise.reject(new Error("ENOENT"))), { url }), /the server wants a token/);
    } finally {
      server.credentials = null;
    }
  });
});
