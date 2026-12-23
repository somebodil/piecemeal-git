import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { NodeFs } from "../../tests/node.ts";
import { githubLargeBlob, parseGitHub } from "./github.ts";
import { type Http } from "./http.ts";
import { objectId } from "./objects.ts";

describe("githubLargeBlob", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "piecemeal-github-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  const content = new Uint8Array(50_000).map((_, i) => (i * 31) % 251);
  /** A host that answers ranges of bytes of `served`, as raw.githubusercontent.com does */
  const host =
    (served: Uint8Array, seen: string[] = []): Http =>
    async (request) => {
      seen.push(request.url);
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers["Range"] ?? "");
      assert.ok(range !== null);
      return { status: 206, body: served.subarray(Number(range[1]), Number(range[2]) + 1) };
    };
  const where = parseGitHub("https://github.com/someone/vault.git")!;

  it("puts the pieces together to the file that the id names", async () => {
    const oid = await objectId({ type: "blob", data: content });
    const seen: string[] = [];
    const get = githubLargeBlob(host(content, seen), new NodeFs(dir), where, undefined, 16_000);
    const ok = await get({ oid, size: content.length, commit: "c0ffee", path: "folder/a file.bin" }, "to/a file.bin");
    assert.equal(ok, true);
    assert.deepEqual(new Uint8Array(readFileSync(path.join(dir, "to/a file.bin"))), content);
    assert.equal(seen.length, 4);
    assert.equal(seen[0], "https://raw.githubusercontent.com/someone/vault/c0ffee/folder/a%20file.bin");
  });

  it("does not put a file into the vault whose pieces add up to another id", async () => {
    const oid = await objectId({ type: "blob", data: content });
    const other = content.slice();
    other[40_000] ^= 1;
    const get = githubLargeBlob(host(other), new NodeFs(dir), where, undefined, 16_000);
    const ok = await get({ oid, size: content.length, commit: "c0ffee", path: "b.bin" }, "to/b.bin");
    assert.equal(ok, false);
    assert.equal(await new NodeFs(dir).stat("to/b.bin"), null);
    assert.equal(await new NodeFs(dir).stat("to/b.bin.piecemeal-part"), null);
  });

  it("fails where the host cannot answer now, and says no where it has no such file", async () => {
    const file = { oid: "0".repeat(40), size: 10, commit: "c0ffee", path: "c.bin" };
    const get = (status: number): Promise<boolean> =>
      githubLargeBlob(() => Promise.resolve({ status, body: new Uint8Array(0) }), new NodeFs(dir), where, undefined, 16_000)(file, "to/c.bin");
    await assert.rejects(get(503), /could not be read \(503\)/);
    await assert.rejects(get(429), /could not be read \(429\)/);
    assert.equal(await get(404), false);
  });
});
