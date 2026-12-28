// What a server does not take for its size. The plugin has no such limit on a
// computer, and no list of what which server allows: it sends, and the server
// says so. What it said is kept for a while, so that a file that it does not
// take is not sent to it again with every sync, and holds up nothing else.

/** What a server was found not to take. */
export interface Refused {
  /** The address of the repository that it is about */
  url: string;
  /** A file as large as this, or larger, was turned away. Not there if none was. */
  size?: number;
  /** So many bytes at once were turned away, or a little less. Not there if they never were. */
  atOnce?: number;
  /** What the server said */
  said: string;
  /** When, in milliseconds */
  at: number;
}

/** A content that was sent, with the name of its file. */
export interface Sent {
  path: string;
  oid: string;
  size: number;
}

/** How long it is taken for granted that the server still says so. A limit can be lifted. */
const HOLDS_MS = 30 * 24 * 60 * 60_000;

/** Words about a size, as hosts put them */
const ABOUT_SIZE = /too (?:large|big)|large files? detected|(?:file|object|blob|pack|size)\W+(?:\w+\W+){0,3}(?:limit|exceed)|exceed\w*\W+(?:\w+\W+){0,6}(?:size|limit|\d+(?:\.\d+)?\s*[KMG]i?B)|maximum (?:\w+ ){0,3}size|\b413\b/i;
/** Words about all that was sent, and not about a file in it */
const ABOUT_ALL = /\b413\b|entity too large|pack\W+(?:\w+\W+){0,2}exceed|maximum (?:allowed )?pack/i;

/** Thrown when the server turned away what was sent for its size. The sync starts over without it. */
export class TooLargeError extends Error {
  readonly refused: Refused;

  constructor(refused: Refused) {
    super(`The server turned away what was sent for its size. It said: ${refused.said}`);
    this.refused = refused;
  }
}

/** What is still taken for granted of what a server does not take. */
export function stillRefused(refused: Refused | undefined, url: string, now: number): Refused | undefined {
  return refused !== undefined && refused.url === url && now - refused.at < HOLDS_MS ? refused : undefined;
}

/** The files that a server names as ones that it does not take. One that it only gives advice on is one that it took. */
function namedIn(said: string, sent: Sent[]): Sent[] {
  const out = new Set(sent.filter(({ oid }) => said.includes(oid)));
  let text = said;
  // The longest name first: a shorter one can be a part of it
  for (const file of [...sent].sort((a, b) => b.path.length - a.path.length)) {
    const { path } = file;
    for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
      const after = text.slice(at + path.length);
      if (/[\w/.-]$/.test(text.slice(0, at)) || /^(?:[\w/-]|\.\w)/.test(after)) {
        continue;
      }
      // What is said of this file, up to the next one
      if (!/recommend/i.test(after.slice(0, 200).split(/\bfile\s/i)[0])) {
        out.add(file);
      }
      text = `${text.slice(0, at)}\0${after}`;
    }
  }
  return [...out];
}

/**
 * Finds out from what a server said whether it turned something away for its size, and what.
 *
 * @param sent every content that was sent in this step
 * @param before what it was known not to take until now
 * @returns null if it is not about a size, or if nothing smaller can be sent
 */
export function turnedAway(said: string, sent: Sent[], url: string, now: number, before?: Refused): Refused | null {
  if (!ABOUT_SIZE.test(said) || sent.length === 0) {
    return null;
  }
  const refused: Refused = { ...before, url, said, at: now };
  const least = (files: Sent[]): number => files.reduce((size, file) => Math.min(size, file.size), Infinity);
  const named = namedIn(said, sent);
  if (named.length > 0) {
    return { ...refused, size: Math.min(least(named), before?.size ?? Infinity) };
  }
  const largest = sent.reduce((size, file) => Math.max(size, file.size), 0);
  const all = sent.reduce((sum, file) => sum + file.size, 0);
  if (ABOUT_ALL.test(said) && largest < all) {
    // Half as much at once, until it fits
    const atOnce = Math.floor(Math.min(all, before?.atOnce ?? Infinity) / 2);
    return atOnce < 1 ? null : { ...refused, atOnce };
  }
  // It is not said which: the largest ones
  return { ...refused, size: Math.min(least(sent.filter((file) => file.size >= largest * 0.9)), before?.size ?? Infinity) };
}
