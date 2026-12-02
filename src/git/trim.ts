// What a note becomes before a sync sends it: the white space that nobody
// sees goes. Only what is sent is trimmed. The file in the vault stays as it
// is, so that a sync does not write into a note that is being typed in, and
// does not give it a new time.

/** True for a path that a sync trims before it sends it: a note. */
export function isNote(path: string): boolean {
  return /\.md$/i.test(path);
}

const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;

/**
 * A note without the white space at the ends of its lines: spaces and tabs at
 * the end of each line, and empty lines at the end of the note. It ends with
 * one line break, "\r\n" where the note has one, else "\n". A note that holds
 * nothing else stays empty.
 *
 * The bytes are gone through once. Spaces, tabs and line breaks are bytes of
 * their own in UTF-8, and in every encoding that keeps the letters of ASCII
 * as they are, so the text is not decoded.
 *
 * @returns the trimmed note, or null where nothing changes and for what is
 *   not a text: what holds a zero byte, as git has it
 */
export function trimNote(data: Uint8Array): Uint8Array | null {
  if (data.includes(0)) {
    return null;
  }
  // At most one line break more than the note has
  const out = new Uint8Array(data.length + 2);
  let length = 0;
  let crlf = false;
  /** Where the spaces and tabs that were passed and not written yet start, or -1 */
  let gap = -1;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i];
    if (byte === SPACE || byte === TAB) {
      if (gap < 0) {
        gap = i;
      }
      continue;
    }
    const lineBreak = byte === LF || (byte === CR && data[i + 1] === LF);
    if (lineBreak) {
      // The spaces and tabs at the end of a line go
      crlf ||= byte === CR;
    } else if (gap >= 0) {
      // Inside a line they stay
      out.set(data.subarray(gap, i), length);
      length += i - gap;
    }
    gap = -1;
    out[length++] = byte;
  }
  // Empty lines at the end go, and so does a lone "\r" at the end with the white space before it
  while (length > 0 && [LF, CR, SPACE, TAB].includes(out[length - 1])) {
    length--;
  }
  if (length > 0) {
    if (crlf) {
      out[length++] = CR;
    }
    out[length++] = LF;
  }
  if (length === data.length && out.subarray(0, length).every((byte, i) => byte === data[i])) {
    return null;
  }
  return out.slice(0, length);
}
