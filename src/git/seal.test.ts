import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KEYS } from "../../tests/crypt.ts";
import { decode, encode } from "./bytes.ts";
import { filterRules, isSealed, readKey, SealError, Seals } from "./seal.ts";

const bytes = (base64: string): Uint8Array => new Uint8Array(Buffer.from(base64, "base64"));
const TEXT = encode("made up\n둘째 줄\n");
/** What git-crypt 0.8.0 made of the text, and of nothing */
const MADE = "AEdJVENSWVBUAF/hjPkI+ypvlxR/E1U2y/pmNrpOcaDqLIsnP+splVk=";
const MADE_OF_NOTHING = "AEdJVENSWVBUAANS8VdUn5yoKI/y9Q==";
const MADE_BY_NAMED = "AEdJVENSWVBUAOoyovA6GlLQccLttx/eGD4ALzPLiJ6qTgjvKusdtKI=";

describe("files that are encrypted as git-crypt does it", () => {
  it("makes what git-crypt makes, and reads it", async () => {
    const key = await readKey(KEYS.key);
    assert.deepEqual([await key.close(TEXT), await key.close(encode(""))], [bytes(MADE), bytes(MADE_OF_NOTHING)]);
    assert.deepEqual([await key.open(bytes(MADE)), await key.open(bytes(MADE_OF_NOTHING))], [TEXT, encode("")]);
    const named = await readKey(KEYS.named);
    assert.deepEqual([key.name, named.name], ["", "second"]);
    assert.deepEqual(await named.close(TEXT), bytes(MADE_BY_NAMED));
    assert.notEqual(key.id, named.id);
  });

  it("takes a key as a person may paste it, and nothing else", async () => {
    const key = await readKey(KEYS.key);
    assert.equal((await readKey(` ${KEYS.key.slice(0, 60)}\r\n${KEYS.key.slice(60)}\n`)).id, key.id);
    for (const wrong of ["", "a key", KEYS.key.slice(0, 100), KEYS.key.slice(4), Buffer.from("\0GITCRYPTKEY").toString("base64")]) {
      await assert.rejects(readKey(wrong), /not one that git-crypt wrote/);
    }
  });

  it("sees what is cut off, damaged, or made with another key", async () => {
    const [key, other] = [await readKey(KEYS.key), await readKey(KEYS.other)];
    const whole = bytes(MADE);
    for (let length = 0; length < whole.length; length++) {
      await assert.rejects(key.open(whole.slice(0, length)), SealError, `${length} bytes`);
    }
    for (let at = 0; at < whole.length; at++) {
      const damaged = whole.slice();
      damaged[at] ^= 1;
      await assert.rejects(key.open(damaged), SealError, `byte ${at}`);
    }
    await assert.rejects(other.open(whole), SealError);
  });

  it("reads which files are encrypted as git does", () => {
    const filterOf = filterRules(
      [
        "# secret.md filter=git-crypt",
        "[attr]hidden filter=git-crypt diff=git-crypt",
        "Secret-*.md filter=git-crypt -diff",
        "\t*.key\t-text   filter=git-crypt-second\r",
        "/keys/** hidden",
        "keys/open.md !filter",
        '"with blank \\354\\227\\264.md" filter=git-crypt',
        "folder/ filter=git-crypt",
        "!not.md filter=git-crypt",
        "*.txt text",
        "[ab]?.dat filter=git-crypt",
        "ab.dat -filter",
      ].join("\n"),
    );
    const said = (path: string): string | null | undefined => filterOf(path);
    assert.deepEqual(
      ["secret.md", "Secret-a.md", "deep/down/secret-A.md", "a.key", "keys/deep/a.md", "keys/open.md", "x/keys/a.md", "with blank 열.md", "folder", "not.md", "a.txt", "ax.dat", "ab.dat", "cx.dat"].map(said),
      [undefined, "git-crypt", "git-crypt", "git-crypt-second", "git-crypt", null, undefined, "git-crypt", undefined, undefined, undefined, "git-crypt", null, undefined],
    );
  });

  it("takes a file that is not encrypted yet as it is, and not one of which nearly nothing is left", async () => {
    const seals = new Seals(await readKey(KEYS.key));
    seals.add(".gitattributes", "s-*.md filter=git-crypt\n", false);
    seals.fits = true;
    assert.deepEqual([await seals.open("s-a.md", TEXT), await seals.open("s-a.md", bytes(MADE))], [TEXT, TEXT]);
    for (const length of [0, 1, 9, 10, 21, 30]) {
      await assert.rejects(seals.open("s-a.md", bytes(MADE).slice(0, length)), SealError, `${length} bytes`);
    }
    // What is no such file is nobody's concern
    assert.deepEqual(await seals.open("a.bin", bytes(MADE).slice(0, 15)), bytes(MADE).slice(0, 15));
    assert.deepEqual([await seals.open("a.md", encode("")), await seals.close("a.md", TEXT)], [encode(""), TEXT]);
    assert.equal(decode((await seals.close("s-a.md", TEXT)).slice(1, 9)), "GITCRYPT");
    assert.equal(isSealed(await seals.close("s-a.md", TEXT)), true);
  });

  it("encrypts nothing with a key that is not known to be the right one", async () => {
    const seals = new Seals(await readKey(KEYS.key));
    seals.add(".gitattributes", "s-*.md filter=git-crypt\nt.md filter=git-crypt-second\n", false);
    await assert.rejects(seals.close("s-a.md", TEXT), SealError);
    seals.fits = true;
    await assert.rejects(seals.close("t.md", TEXT), SealError);
    assert.deepEqual([seals.isLocked("s-a.md"), seals.isLocked("t.md"), seals.isLocked("a.md")], [false, true, false]);
  });
});
