/** How long another window is waited for. One that has a dialog open does not end by itself. */
const PATIENCE_MS = 20_000;
/** How long other windows are waited for to save what is typed in them. One that is held up is not waited for longer. */
const SAVING_MS = 2000;

/** Thrown when another window did not end in time. Nothing was done. */
export class OtherWindowError extends Error {
  constructor() {
    super("Another window of Obsidian has this vault open and is at work on its files. Look there, and try again.");
  }
}

/** Asks the other windows to save a file, or all of them that are open. Each says so by the same number when it has. */
type Said = { save: number; path?: string } | { saved: number };

/**
 * The windows of the app that have one folder open. That can be more than
 * one, as where a link leads to the folder: Obsidian takes that for two
 * vaults. They go one after the other in what must not be done by two at
 * once, and what is typed in one of them is saved before another one writes
 * over it. All windows of the app have locks in common, and one that is
 * closed or loaded anew gives its own back.
 */
export class Windows {
  private readonly name: string;
  private readonly locks: LockManager;
  private readonly patience: number;
  private readonly channel: BroadcastChannel;
  private readonly waiting = new Map<number, () => void>();
  private leave = (): void => undefined;

  /**
   * @param name names the folder, alike in all of its windows
   * @param save saves what is typed in this window: in one file, or in all
   */
  constructor(name: string, locks: LockManager, save: (path?: string) => Promise<void>, patience = PATIENCE_MS) {
    this.name = name;
    this.locks = locks;
    this.patience = patience;
    this.channel = new BroadcastChannel(name);
    this.channel.onmessage = ({ data }: MessageEvent<Said>): void => {
      if ("saved" in data) {
        this.waiting.get(data.saved)?.();
        return;
      }
      const done = (): void => this.say({ saved: data.save });
      save(data.path).then(done, done);
    };
    // Held for as long as this window is there, so that the others can count it
    void locks.request(`${name} open`, { mode: "shared" }, () => new Promise<void>((resolve) => (this.leave = resolve)));
  }

  private say(said: Said): void {
    this.channel.postMessage(said);
  }

  /** Does something once no other window does such a thing. */
  async inTurn<T>(job: () => Promise<T>): Promise<T> {
    let begun = false;
    try {
      return await this.locks.request(this.name, { signal: AbortSignal.timeout(this.patience) }, () => {
        begun = true;
        return job();
      });
    } catch (error) {
      throw begun ? error : new OtherWindowError();
    }
  }

  /** How many other windows have the folder open. */
  async others(): Promise<number> {
    const { held = [] } = await this.locks.query();
    return held.filter(({ name }) => name === `${this.name} open`).length - 1;
  }

  /** Has the other windows save what is typed in them, where there are any. */
  async saveOthers(path?: string): Promise<void> {
    let others = await this.others();
    if (others < 1) {
      return;
    }
    const number = Math.random();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, SAVING_MS);
      this.waiting.set(number, () => {
        if (--others === 0) {
          clearTimeout(timer);
          resolve();
        }
      });
      this.say({ save: number, path });
    });
    this.waiting.delete(number);
  }

  /** This window has the folder open no more, or not with this plugin. */
  close(): void {
    this.leave();
    this.channel.close();
  }
}
