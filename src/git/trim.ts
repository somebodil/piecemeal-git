// What a note becomes before a sync sends it: the white space that nobody
// sees goes. Only what is sent is trimmed. The file in the vault stays as it
// is, so that a sync does not write into a note that is being typed in, and
// does not give it a new time.

/** True for a path that a sync trims before it sends it: a note. */
export function isNote(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

/**
 * A note without the white space at the ends of its lines: spaces and tabs at
 * the end of each line, and empty lines at the end of the note. It ends with
 * one line break, as a file that git and most editors write does, with the
 * line breaks that the note has. A note that holds nothing else stays empty.
 *
 * @returns the trimmed note, or null where nothing changes and for what is
 *   not a text in UTF-8
 */
export function trimNote(data: Uint8Array): Uint8Array | null {
  let text: string;
  try {
    text = decoder.decode(data);
  } catch {
    return null;
  }
  const lineBreak = text.includes("\r\n") ? "\r\n" : "\n";
  let trimmed = text.replace(/[ \t]+(?=\r?\n|$)/g, "").replace(/(?:\r?\n)+$/, "");
  if (trimmed !== "") {
    trimmed += lineBreak;
  }
  return trimmed === text ? null : encoder.encode(trimmed);
}
