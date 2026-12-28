/** What the disk says of a path. */
export interface Seen {
  kind: "file" | "link" | "folder" | "other";
  size: number;
  /** Another one whenever the file was written, or another file took its place */
  stamp: string;
}

/**
 * The disk of a computer, by whole paths with forward slashes. What git keeps
 * of a repository can be outside of the vault, and a file of the vault takes
 * its place in one step, which the files of Obsidian (`Fs`) do not offer.
 */
export interface Disk {
  /** Null if there is nothing of that name. A link is told as a link, whatever it points to. */
  see(path: string): Promise<Seen | null>;
  /** The names in a folder, as it spells them. Empty if there is none. */
  names(dir: string): Promise<string[]>;
  /** Null if there is no such file. */
  read(path: string): Promise<Uint8Array | null>;
  /** Writes a file in one step: whoever reads it finds the old one or the new one, also after the power was cut. */
  write(path: string, data: Uint8Array): Promise<void>;
  /** Gives a file another name, in one step, in place of the one that has it. */
  move(from: string, to: string): Promise<void>;
  /** Gives a file a name that is free. False if it is taken, and then nothing is done. */
  moveNew(from: string, to: string): Promise<boolean>;
  /** Copies a file with its time, or a little earlier. A link is made anew, to the same place. */
  copy(from: string, to: string): Promise<void>;
  makeFolder(path: string): Promise<void>;
  /** Removes a folder that holds nothing but folders, however deep. False if it holds anything else, and then all of it stays. */
  removeFolder(path: string): Promise<boolean>;
  /** Removes a file, or a folder with all that is in it. Nothing happens if there is none. */
  remove(path: string): Promise<void>;
}
