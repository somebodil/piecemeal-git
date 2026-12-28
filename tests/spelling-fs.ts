import { type FileStat, type Fs, join } from "../src/git/fs.ts";

/** Files on a disk that finds a name under other spellings too. The tests run on one that does not. */
abstract class SpellingFs implements Fs {
  /** Made for what a phone does: it has none */
  readonly links = null;
  private readonly inner: Fs;

  constructor(inner: Fs) {
    this.inner = inner;
  }

  /** What two names have in common that the disk takes for one */
  protected abstract key(name: string): string;

  /** How a name is kept that the folder does not have yet */
  protected kept(name: string): string {
    return name;
  }

  /** The path as the folder spells it, as far as the folder has it. */
  private async spelled(path: string): Promise<string> {
    let out = "";
    for (const name of path === "" ? [] : path.split("/")) {
      const { files, dirs } = await this.inner.list(out);
      const found = [...dirs, ...files].find((other) => this.key(other) === this.key(name));
      out = join(out, found ?? this.kept(name));
    }
    return out;
  }

  async read(path: string): Promise<Uint8Array | null> {
    return this.inner.read(await this.spelled(path));
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    await this.inner.write(await this.spelled(path), data);
  }

  async append(path: string, data: Uint8Array): Promise<void> {
    await this.inner.append(await this.spelled(path), data);
  }

  async remove(path: string): Promise<void> {
    await this.inner.remove(await this.spelled(path));
  }

  async removeDir(path: string): Promise<void> {
    await this.inner.removeDir(await this.spelled(path));
  }

  async rename(from: string, to: string): Promise<void> {
    await this.inner.rename(await this.spelled(from), await this.spelled(to));
  }

  async stat(path: string): Promise<FileStat | null> {
    return this.inner.stat(await this.spelled(path));
  }

  async isDir(path: string): Promise<boolean> {
    return this.inner.isDir(await this.spelled(path));
  }

  async list(dir: string): Promise<{ files: string[]; dirs: string[] }> {
    const { files, dirs } = await this.inner.list(await this.spelled(dir));
    return { files: files.map((name) => this.kept(name)), dirs: dirs.map((name) => this.kept(name)) };
  }
}

/**
 * Files as a phone and most computers keep them: a name is found whatever its
 * capital letters are, and keeps the spelling it was made with.
 */
export class CaseBlindFs extends SpellingFs {
  protected key(name: string): string {
    return name.toLowerCase();
  }
}

/**
 * Files as an iPhone, an iPad and the apps of a Mac keep them: a name with
 * letters like "é" or "한" is stored with each letter taken apart into its
 * parts, whatever it was written as, and is found under either form.
 */
export class DecomposingFs extends SpellingFs {
  protected key(name: string): string {
    return name.normalize("NFC");
  }

  protected override kept(name: string): string {
    return name.normalize("NFD");
  }
}
