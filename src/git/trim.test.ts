import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isNote, trimNote } from "./trim.ts";

const trimmed = (text: string): string | null => {
  const out = trimNote(new TextEncoder().encode(text));
  return out === null ? null : new TextDecoder("utf-8", { ignoreBOM: true }).decode(out);
};

describe("trimNote", () => {
  it("takes spaces and tabs from the ends of the lines, and empty lines from the end", () => {
    assert.equal(trimmed("one  \ntwo\t\n  three \t \n\n \n\t\n"), "one\ntwo\n  three\n");
  });

  it("ends a note with one line break", () => {
    assert.equal(trimmed("no break at the end"), "no break at the end\n");
    assert.equal(trimmed("ends in spaces   "), "ends in spaces\n");
    assert.equal(trimmed("ends in a lone carriage return\r"), "ends in a lone carriage return\n");
    assert.equal(trimmed("ends in spaces and a lone carriage return \t\r"), "ends in spaces and a lone carriage return\n");
  });

  it("keeps the line breaks that the note has", () => {
    assert.equal(trimmed("one  \r\ntwo\r\n\r\n"), "one\r\ntwo\r\n");
    assert.equal(trimmed("one \r\ntwo"), "one\r\ntwo\r\n");
  });

  it("leaves white space at the starts of lines and inside them, and a carriage return inside a line", () => {
    assert.equal(trimmed("  - indented\n\tcode  with   gaps\n"), null);
    assert.equal(trimmed("a \rb\n"), null);
  });

  it("says null for a note that is trimmed already, and keeps an empty note empty", () => {
    assert.equal(trimmed("trimmed\n"), null);
    assert.equal(trimmed("한글 노트\n"), null);
    assert.equal(trimmed(""), null);
    assert.equal(trimmed(" \n\n"), "");
  });

  it("leaves letters that are not ASCII as they are, and a mark of the byte order at the start", () => {
    assert.equal(trimmed("\uFEFF한글  \n😀\t\n"), "\uFEFF한글\n😀\n");
  });

  it("trims a note in an encoding that keeps the letters of ASCII, as EUC-KR does", () => {
    // "한글" in EUC-KR, then two spaces and a line break
    const note = new Uint8Array([0xc7, 0xd1, 0xb1, 0xdb, 0x20, 0x20, 0x0a]);
    assert.deepEqual(trimNote(note), new Uint8Array([0xc7, 0xd1, 0xb1, 0xdb, 0x0a]));
  });

  it("leaves what is not a text: what holds a zero byte, as UTF-16 does", () => {
    assert.equal(trimNote(new Uint8Array([0x61, 0x00, 0x20, 0x00, 0x0a, 0x00])), null);
  });

  it("goes through a long run of spaces inside a line at once", () => {
    const text = `a${" ".repeat(1_000_000)}b  \n`;
    const start = performance.now();
    assert.equal(trimmed(text), `a${" ".repeat(1_000_000)}b\n`);
    assert.ok(performance.now() - start < 1000, `${performance.now() - start} ms`);
  });
});

describe("isNote", () => {
  it("is true for a file that ends in .md, whatever its capital letters", () => {
    assert.deepEqual(["a.md", "dir/B.MD", "a.mdx", "a.txt", "md"].map(isNote), [true, true, false, false, false]);
  });
});
