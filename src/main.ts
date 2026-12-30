import { debounce, Notice, Platform, Plugin, setIcon, type TAbstractFile, TextFileView, TFile, type WorkspaceLeaf } from "obsidian";
import { type GitSettings } from "./git/config.ts";
import { droppedPaths } from "./git/drop.ts";
import { VerifiedFs } from "./git/fs.ts";
import { githubLargeBlob, githubSizes, parseGitHub } from "./git/github.ts";
import { type Http } from "./git/http.ts";
import { MODE_LINK, objectId } from "./git/objects.ts";
import { ownHttp } from "./git/own.ts";
import { lsRefs, type Remote, remoteOf } from "./git/protocol.ts";
import { Repository, type RepositoryOptions } from "./git/repository.ts";
import {
  CancelledError,
  type Choice,
  type Conflict,
  conflictsOf,
  contentsOf,
  type LocalChange,
  type LocalChanges,
  localChanges,
  type Progress,
  resolve,
  revert,
  sync,
  type SyncOptions,
  type SyncResult,
  type Version,
} from "./git/sync.ts";
import { type Computer, computerOf, type GitProgram } from "./platform/computer.ts";
import { ObsidianFs } from "./platform/files.ts";
import { mergeLarge } from "./platform/large.ts";
import { obsidianHttp } from "./platform/obsidian.ts";
import { PluginPause } from "./platform/plugins.ts";
import { OtherWindowError, type Windows } from "./platform/windows.ts";
import { AskModal } from "./ui/ask.ts";
import { ConfirmModal } from "./ui/confirm.ts";
import { DiffModal } from "./ui/diff.ts";
import { conflictCopies, isCopy, type Report, SyncView, VIEW_TYPE } from "./ui/report.ts";
import { SettingsTab } from "./ui/settings.ts";
import { DEFAULTS, type DeviceState, type Last, readStored, type Settings, SETTINGS_KEY, STATE_KEY } from "./ui/stored.ts";
import { ago, concerns, explain, files, gitAddress, headline, list, notes, progressText, restart, sameAddress, withGit, worthAsking } from "./ui/words.ts";

const MB = 1024 * 1024;
/** Where the plugin keeps the commits, the folders and what it last agreed on */
const STORE_DIR = ".piecemeal";
/** About how much content one request asks for or sends */
const BATCH_BYTES = 4 * MB;
/** The same for a computer, which has more to hold it with */
const COMPUTER_BATCH_BYTES = 32 * MB;
/** How many contents of the repository are kept in mind for comparisons that are opened again, and how large one is at most */
const KEPT_CONTENTS = 8;
const KEPT_BYTES = 5 * MB;

/** What a comparison shows for a file that is not there */
const NOTHING = new Uint8Array(0);

/** Said of a comparison where a link is one of the two */
const OF_A_LINK = " It is a link, and what stands here is where it points.";

/** What a sync is told beside what the plugin tells it always */
type Asked = Pick<SyncOptions, "dropLocal" | "keepHere" | "beforeWrite" | "onProgress" | "confirm">;

/** How the vault is synced: by the plugin itself, or by the git of this computer in the repository that the vault is. */
interface Way {
  fs: VerifiedFs;
  sync(asked: Asked): Promise<SyncResult>;
  localChanges(): Promise<LocalChanges>;
  conflicts(): Promise<Conflict[]>;
  resolve(choices: Map<string, Choice>, beforeWrite: SyncOptions["beforeWrite"]): Promise<void>;
  revert(changes: LocalChange[], beforeWrite: SyncOptions["beforeWrite"]): Promise<{ reverted: string[]; left: string[] }>;
  /** What the repository holds of files, by the ids of the contents */
  contents(files: { path: string; oid: string }[]): Promise<Map<string, Uint8Array>>;
  /** The branches of the repository, and the one that it opens with */
  branches(): Promise<{ names: string[]; opensWith?: string }>;
}

export default class PiecemealGitPlugin extends Plugin {
  /** What a person gave in the settings of this device */
  config: Settings = { ...DEFAULTS };
  /** What git on this computer says about the vault. Null where there is no such thing, as on a phone. */
  git: GitSettings | null = null;
  computer: Computer | null = null;
  /** The windows that have the folder of this vault open, this one among them. Null on a phone, which has one. */
  private windows: Promise<Windows> | null = null;
  /** The git program of this computer. Null where there is none, and where the vault is no git repository. */
  program: GitProgram | null = null;
  /** False until git on this computer was asked for the first time. It is not known before that which of the two ways to sync is taken. */
  gitAsked = false;
  /** How the last sync went, or null if there has been none */
  last: Last | null = null;
  /** What the last sync did, file by file. Known until Obsidian closes. */
  lastResult: SyncResult | null = null;
  running = false;
  /**
   * True while files are put back or settled. No sync starts then: a file
   * that makes room for what comes in its place is away for a moment, and
   * would pass for one that was removed.
   */
  private writing = false;
  /** How far the sync is that runs */
  private progress: Progress | null = null;
  /** The timer of the syncs that start by themselves */
  private timer: number | null = null;
  /** True after a sync that nobody asked for failed, so that it is said once and not every few minutes */
  private failedUnasked = false;
  /**
   * How many files had to be written a second time since the plugin was
   * loaded, because the first write left them cut off. Shown nowhere: it is
   * read in the console of a device, to see whether its app loses writes.
   */
  rewritten = 0;
  private ribbonEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;
  /** What the icon of the ribbon and the status bar say, so that they are drawn anew only when that changes */
  private statusShown = "";
  /**
   * The paths of the copies beside a file: what versions up to 0.7.1 kept of
   * a file that both sides changed, and what the repository has where this
   * vault has a folder of that name. Looked for once among all files of the
   * vault, and kept up from then on by what Obsidian tells about files that
   * come and go.
   */
  readonly copies = new Set<string>();
  /** The files that both sides changed and that the sync waits for, as they were last read */
  conflicts: Conflict[] = [];
  /** The files that the sync waits for, as a sync that started by itself last told of them, so that it does not say so again every few minutes */
  private toldWaiting = "";
  /** True once the panel was put into a sidebar */
  private panelPlaced = false;
  /** What changed in the vault since the last sync, as of the last look. Null if it was not looked at, or never synced. */
  changes: LocalChange[] | null = null;
  private looking = false;
  /** The notice that says that files could not be reverted, while it is on the screen */
  private revertFailed: Notice | null = null;
  /** Contents of the repository by their ids: the last few that were asked for */
  private readonly contents = new Map<string, Uint8Array>();

  override onload(): void {
    const stored = readStored(this.app.loadLocalStorage(SETTINGS_KEY), this.app.loadLocalStorage(STATE_KEY));
    this.config = stored.config;
    this.last = stored.state.last;
    this.panelPlaced = stored.state.panelPlaced;
    this.computer = computerOf(this.app);
    this.windows = this.computer?.windows((path) => this.saveOwnEditors(path)) ?? null;
    // Who waits for it is told if it fails
    this.windows?.catch(() => undefined);
    this.register(() => {
      this.windows?.then((windows) => windows.close()).catch(() => undefined);
    });
    this.addSettingTab(new SettingsTab(this.app, this));
    this.schedule();
    this.registerView(VIEW_TYPE, (leaf) => new SyncView(leaf, this));
    this.app.workspace.onLayoutReady(() => {
      for (const path of conflictCopies(this.app)) {
        this.copies.add(path);
      }
      // Only from here on: while Obsidian opens a vault it tells of every file as one that was made
      /** Shows that a copy came or went. While a sync runs, all is drawn anew when it ends. */
      const changed = (): void => {
        this.refresh();
        if (!this.running) {
          this.redraw();
        }
      };
      const gone = (file: TAbstractFile): void => {
        if (this.copies.delete(file.path)) {
          changed();
        }
      };
      const came = (file: TAbstractFile): void => {
        if (file instanceof TFile && isCopy(file.path)) {
          this.copies.add(file.path);
          changed();
        }
      };
      this.registerEvent(this.app.vault.on("create", came));
      this.registerEvent(this.app.vault.on("delete", gone));
      // What changed since the last sync is shown where a report is on the screen, and follows the vault
      for (const what of ["create", "modify", "delete", "rename"] as const) {
        this.registerEvent(this.app.vault.on(what as "modify", () => this.changedSince()));
      }
      this.registerEvent(
        this.app.vault.on("rename", (file, before) => {
          if (this.copies.delete(before)) {
            changed();
          }
          came(file);
        }),
      );
      this.refresh();
      void this.begin();
      void this.placePanel();
      // A tab that Obsidian kept for the panel may show after this. Then there is one too many.
      this.registerEvent(
        this.app.workspace.on("layout-change", () => {
          this.onePanel();
        }),
      );
    });
    this.addCommand({
      id: "sync",
      name: "Sync with the repository",
      callback: () => {
        void this.sync();
      },
    });
    this.addCommand({
      id: "panel",
      name: "Open the panel in the sidebar",
      callback: () => {
        void this.openPanel();
      },
    });
    this.ribbonEl = this.addRibbonIcon("refresh-cw", "Sync with the repository", () => {
      void this.sync();
    });
    // The desktop app has a bar at the bottom. The mobile app shows none.
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("piecemeal-git-status", "mod-clickable");
    this.statusEl.setAttribute("aria-label", "Open the panel");
    this.statusEl.addEventListener("click", () => {
      void this.openPanel();
    });
    this.registerInterval(window.setInterval(() => this.refresh(), 30_000));
    this.refresh();
  }

  /** What waits for the settings of git: without them it may not be known which repository the vault is synced with. */
  private async begin(): Promise<void> {
    await this.readGit();
    await this.loadConflicts();
    // A panel that was on the screen from the start waits for this
    this.lookSoon();
    if (this.config.onStart) {
      await this.sync(true);
    }
  }

  /** Reads anew what git on this computer says about the vault. */
  async readGit(): Promise<void> {
    try {
      this.git = (await this.computer?.gitSettings()) ?? null;
      this.program = this.git === null ? null : ((await this.computer?.gitProgram()) ?? null);
    } catch (error) {
      // What was read before holds on
      console.error("piecemeal-git: the settings of git could not be read", error);
    }
    this.gitAsked = true;
  }

  /** The settings that count: what a person gave, and what git says where nothing was given. */
  get used(): Settings {
    return withGit(this.config, this.git);
  }

  /**
   * True where git does the work: this vault is a git repository on a
   * computer with git, and the repository that it is synced with is the one
   * that git knows. What the plugin did by itself there would look to git
   * like changes of the person.
   */
  get byGit(): boolean {
    const { git, program, config } = this;
    return program !== null && git?.address !== undefined && (config.url === "" || sameAddress(config.url, gitAddress(git)));
  }

  /** True if it is known what to sync with. Git can know an address that is none for the plugin, such as a folder. */
  get hasRepository(): boolean {
    return this.used.url !== "" || this.byGit;
  }

  /** How git on this computer reaches the repository that its settings name. Null where there is no such repository. */
  gitWay(): { remote: Remote; http: Http } | null {
    const { git, computer } = this;
    const url = gitAddress(git);
    if (git?.address === undefined || computer === null || url === "") {
      return null;
    }
    return { remote: remoteOf(url), http: ownHttp({ ...git, address: git.address }, obsidianHttp, computer.run) };
  }

  /** What the settings name of the secret storage of Obsidian, if the device has it. */
  private secret(key: "tokenSecret" | "sealSecret"): string | undefined {
    const name = this.used[key];
    return (name === "" ? null : this.app.secretStorage.getSecret(name)) || undefined;
  }

  /**
   * How the repository is reached: with the token, or without one as git on
   * this computer reaches it, where the repository is the one of git.
   */
  connection(): { remote: Remote; http: Http; token?: string; asGit: boolean } {
    const { url } = this.used;
    const token = this.secret("tokenSecret");
    // A token is for HTTPS, and is of no use for an address that only ssh knows
    const way = !sameAddress(url, gitAddress(this.git)) || (token !== undefined && /^https?:/.test(url)) ? null : this.gitWay();
    return way === null ? { remote: remoteOf(url, token), http: obsidianHttp, token, asGit: false } : { ...way, asGit: true };
  }

  /** Keeps the settings, after one of them changed. */
  saveSettings(): void {
    this.app.saveLocalStorage(SETTINGS_KEY, this.config);
    this.refresh();
    // What the reports say depends on the settings too: without an address there is nothing to sync with
    this.redraw();
  }

  /** Keeps how the last sync went and that the panel has its place, and shows it. */
  private saveState(): void {
    this.app.saveLocalStorage(STATE_KEY, { last: this.last, panelPlaced: this.panelPlaced } satisfies DeviceState);
    this.refresh();
    this.redraw();
  }

  /**
   * Puts the panel into the right sidebar the first time the plugin runs in
   * a vault, without opening the sidebar. Its icon is then among the tabs
   * there, also where the ribbon is hidden or folded into a menu.
   */
  private async placePanel(): Promise<void> {
    this.onePanel();
    if (this.panelPlaced) {
      return;
    }
    if (this.panels().length === 0) {
      await this.app.workspace.getRightLeaf(false)?.setViewState({ type: VIEW_TYPE, active: false });
    }
    this.panelPlaced = true;
    this.saveState();
  }

  /**
   * The tabs of the sidebars that are the panel, by what each of them is to
   * show. That finds one that Obsidian has not made yet too, and one that it
   * kept while the plugin was taken out and put in again, as for an update.
   */
  private panels(): WorkspaceLeaf[] {
    const found: WorkspaceLeaf[] = [];
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.getViewState().type === VIEW_TYPE) {
        found.push(leaf);
      }
    });
    return found;
  }

  /**
   * Closes every panel but one. A second one came to be where the plugin was
   * updated while Obsidian ran and no longer knew that the panel had its
   * place: the tab that Obsidian kept for it showed only after the plugin had
   * put in another. Two panels say the same, so one of them goes.
   */
  private onePanel(): void {
    for (const extra of this.panels().slice(1)) {
      extra.detach();
    }
  }

  /** Shows the panel, and puts it into the right sidebar first if it is in neither. */
  async openPanel(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = this.panels()[0] ?? null;
    if (leaf === null) {
      leaf = workspace.getRightLeaf(false);
      await leaf?.setViewState({ type: VIEW_TYPE, active: true });
    }
    if (leaf !== null) {
      await workspace.revealLeaf(leaf);
    }
  }

  /** The reports of the panels that are made. A panel that was not looked at yet is not made yet. */
  private reports(): Report[] {
    const shown: Report[] = [];
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof SyncView) {
        shown.push(leaf.view.report);
      }
    }
    return shown;
  }

  /** Draws every report anew: after a sync started or ended, and after a copy was done with. */
  redraw(): void {
    for (const report of this.reports()) {
      report.render();
    }
    if (this.running) {
      this.refresh();
    }
  }

  /** Starts the timer over. Called when the plugin loads and when the minutes change. */
  schedule(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    const minutes = this.config.everyMinutes;
    if (minutes > 0) {
      this.timer = window.setInterval(() => void this.sync(true), minutes * 60_000);
      this.registerInterval(this.timer);
    }
  }

  /** Opens the settings of Obsidian at the tab of this plugin. */
  openSettings(): void {
    // Not a part of what Obsidian promises to plugins, so it is asked for with care
    const setting = (this.app as unknown as { setting?: { open?: () => void; openTabById?: (id: string) => void } }).setting;
    setting?.open?.();
    setting?.openTabById?.(this.manifest.id);
  }

  /** Brings the icon of the ribbon and the status bar up to what is known. */
  private refresh(): void {
    const { last } = this;
    let icon = "refresh-cw";
    let words = "Not synced yet";
    if (this.running) {
      words = this.progress === null ? "Syncing…" : progressText(this.progress);
    } else if (!this.hasRepository) {
      words = "No repository yet";
    } else if (this.conflicts.length > 0) {
      icon = "alert-circle";
      words = `Stopped: ${files(this.conflicts.length)} changed on both sides`;
    } else if (last !== null) {
      if (!last.ok) {
        icon = "alert-triangle";
        words = `Sync failed ${ago(last.at)}`;
      } else if (last.attention || this.copies.size > 0) {
        icon = "alert-circle";
        words = `Synced ${ago(last.at)}, with something to look at`;
      } else {
        icon = "check";
        words = `Synced ${ago(last.at)}`;
      }
    }
    // Asked every half a minute, and a few times a second while a sync runs: mostly it says what it said
    const shown = `${this.running}\n${icon}\n${words}`;
    if (shown !== this.statusShown) {
      this.statusShown = shown;
      this.drawStatus(icon, words);
    }
    for (const report of this.reports()) {
      if (this.running) {
        report.progress(words);
      } else {
        // How long ago the last sync was changes by itself as time goes by
        report.tick();
      }
    }
  }

  /** Draws the icon of the ribbon and the status bar. */
  private drawStatus(icon: string, words: string): void {
    if (this.ribbonEl !== null) {
      this.ribbonEl.toggleClass("piecemeal-git-syncing", this.running);
      this.ribbonEl.toggleClass("piecemeal-git-failed", !this.running && icon === "alert-triangle");
      this.ribbonEl.toggleClass("piecemeal-git-attention", !this.running && icon === "alert-circle");
      // The mobile app shows this as the name of the action in a list, so there it stays as it is
      if (!Platform.isMobile) {
        this.ribbonEl.setAttribute("aria-label", this.running ? words : `Sync with the repository\n${words}`);
      }
    }
    if (this.statusEl !== null) {
      this.statusEl.empty();
      setIcon(this.statusEl.createSpan(), this.running ? "refresh-cw" : icon);
      this.statusEl.toggleClass("piecemeal-git-syncing", this.running);
      this.statusEl.createSpan({ text: words.replace(/^Syncing… /, "") });
    }
  }

  /**
   * Tells what a sync did. One that left something to look at stays until it is closed, and opens the list.
   * @param again what asks to open Obsidian again, if anything
   */
  private tell(result: SyncResult, unasked: boolean, again: string[]): void {
    const calm = [headline(result), ...notes(result), ...again];
    const toLookAt = concerns(result);
    const taken = result.downloaded.length + result.deletedHere.length + result.merged.length + result.dropped.length;
    if (toLookAt.length === 0) {
      if (!unasked || taken > 0) {
        // What asks a person to do something stays until it is closed
        new Notice(calm.join("\n"), again.length > 0 ? 0 : 5000);
      }
      return;
    }
    const notice = new Notice("", 0);
    notice.setMessage(
      createFragment((fragment) => {
        for (const line of [...calm, ...toLookAt]) {
          fragment.createDiv({ text: line });
        }
        const button = fragment.createEl("button", { text: "Show the files", cls: "piecemeal-git-notice-button" });
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          notice.hide();
          void this.openPanel();
        });
      }),
    );
  }

  /** The files of the vault, as every way to sync has them. */
  private vaultFiles(): VerifiedFs {
    const files = new ObsidianFs(
      this.app.vault.adapter,
      // A file that the remote removed goes where Obsidian puts the files that a person deletes
      async (path) => {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) {
          return false;
        }
        await this.app.fileManager.trashFile(file);
        return true;
      },
      // Obsidian keeps the size and time of every note in mind, which saves a look at the disk for each
      (path) => {
        const file = this.app.vault.getAbstractFileByPath(path);
        return file instanceof TFile ? { size: file.stat.size, mtime: file.stat.mtime } : null;
      },
    );
    return new VerifiedFs(this.computer === null ? files : this.computer.linkSafe(files, async () => ((await (await this.windows)?.others()) ?? 0) > 0));
  }

  /** What both ways to sync are told alike: what is left out, and what the commits say. */
  private common(): Pick<SyncOptions, "exclude" | "message" | "composeNames" | "mergeText" | "flush" | "wait"> {
    const { device, mergeText } = this.used;
    const { configDir } = this.app.vault;
    // What stays on the device: the settings of this plugin, the trash of Obsidian, and the files in
    // which Obsidian keeps what is open on this device, which change whenever a note is opened
    const own = new Set([`${configDir}/plugins/${this.manifest.id}/data.json`, `${configDir}/workspace.json`, `${configDir}/workspace-mobile.json`]);
    const from = device !== "" ? device : Platform.isTablet ? "a tablet" : Platform.isMobile ? "a phone" : "a computer";
    return {
      exclude: (path) => own.has(path) || [".trash", STORE_DIR].some((dir) => path === dir || path.startsWith(`${dir}/`)),
      message: () => `Sync from ${from}`,
      // An iPhone, an iPad and a Mac keep the letters of a name like "한글.md" in parts
      composeNames: Platform.isIosApp || Platform.isMacOS,
      mergeText,
      flush: (path) => this.saveEditors(path),
      wait: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
    };
  }

  /** How the vault is synced now. */
  private way(): Way {
    const { computer, program } = this;
    return this.byGit && computer !== null && program !== null ? this.wayOfGit(computer, program) : this.wayOfPlugin();
  }

  /** The plugin does the work, with what it keeps in a folder of the vault. */
  private wayOfPlugin(): Way {
    const { branch, authorName, authorEmail, maxFileMB, trimNotes } = this.used;
    const { remote, http, token, asGit } = this.connection();
    const fs = this.vaultFiles();
    // What GitHub offers beside git wants a token
    const github = asGit ? null : parseGitHub(remote.url);
    const options: SyncOptions = {
      ...this.common(),
      fs,
      http,
      remote,
      branch: branch === "" ? undefined : branch,
      storeDir: STORE_DIR,
      author: {
        name: authorName !== "" ? authorName : "piecemeal-git",
        email: authorEmail !== "" ? authorEmail : "piecemeal-git@users.noreply.github.com",
      },
      trimNotes,
      sealKey: this.secret("sealSecret"),
      // The size of a file is a choice of a person on a phone, which has little to hold one with
      ...(this.computer === null
        ? { maxFileBytes: maxFileMB * MB, batchBytes: BATCH_BYTES }
        : { maxFileBytes: this.computer.largestFile, batchBytes: COMPUTER_BATCH_BYTES, wholeBytes: BATCH_BYTES, leaveLarge: true, merge: mergeLarge, apart: this.computer.apart }),
      sizes: github === null ? undefined : githubSizes(obsidianHttp, github, token),
      largeBlob: github === null ? undefined : githubLargeBlob(obsidianHttp, fs, github, token, BATCH_BYTES),
    };
    return {
      fs,
      sync: (asked) => sync({ ...options, ...asked }),
      localChanges: () => localChanges(options),
      conflicts: () => conflictsOf(options),
      resolve: (choices, beforeWrite) => resolve({ ...options, beforeWrite }, choices),
      revert: (changes, beforeWrite) => revert({ ...options, beforeWrite }, changes),
      contents: (files) => contentsOf(options, files),
      branches: async () => {
        const { heads, head } = await lsRefs(http, remote);
        const nameOf = (ref: string): string => ref.slice("refs/heads/".length);
        return { names: [...heads.keys()].map(nameOf), opensWith: head === undefined ? undefined : nameOf(head) };
      },
    };
  }

  /** Git does the work, in the repository that the vault is. */
  private wayOfGit({ disk, dir, ssh }: Computer, { git, version }: GitProgram): Way {
    const { url } = this.used;
    const fs = this.vaultFiles();
    const token = this.secret("tokenSecret");
    const remote = remoteOf(url, token);
    const repository = (more: Partial<RepositoryOptions> = {}): Repository =>
      new Repository({
        ...this.common(),
        git,
        version,
        disk,
        dir,
        fs,
        ssh,
        // What git says itself needs no telling
        branch: this.config.branch === "" ? undefined : this.config.branch,
        author: { name: this.config.authorName, email: this.config.authorEmail },
        login:
          token && /^https?:/.test(url)
            ? { url: remote.url, username: remote.username ?? "x-access-token", password: token }
            : undefined,
        before: { dir: STORE_DIR, url: remote.url },
        ...more,
      });
    return {
      fs,
      sync: (asked) => repository(asked).sync(),
      localChanges: () => repository().localChanges(),
      conflicts: () => repository().conflicts(),
      resolve: (choices, beforeWrite) => repository({ beforeWrite }).resolve(choices),
      revert: (changes, beforeWrite) => repository({ beforeWrite }).revert(changes),
      contents: async (files) => {
        const found = new Map<string, Uint8Array>();
        for (const { path, oid } of files) {
          found.set(oid, await repository().content(path, oid));
        }
        return found;
      },
      branches: () => repository().branches(),
    };
  }

  /**
   * Has the editors write what they did not write yet, which they do a
   * moment after the last key. Else a file would be taken for one that holds
   * less than the person sees, and what came for it would be written over.
   * The other windows that have the folder open do so too.
   * @param path the one file that it is about, or without it every open one
   */
  private async saveEditors(path?: string): Promise<void> {
    await Promise.all([this.saveOwnEditors(path), this.windows?.then((windows) => windows.saveOthers(path))]);
  }

  /** The same for the editors of this window only. */
  private async saveOwnEditors(path?: string): Promise<void> {
    const saving: Promise<void>[] = [];
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (view instanceof TextFileView && view.file !== null && (path === undefined || view.file.path === path)) {
        saving.push(view.save());
      }
    });
    await Promise.all(saving);
  }

  /** The branches of the repository, for a person who wants to know whether it can be reached. */
  branches(): Promise<{ names: string[]; opensWith?: string }> {
    return this.way().branches();
  }

  /**
   * Looks at what changed in the vault since the last sync, and shows it.
   * Only the vault is asked. Not while a sync runs: that changes what is
   * looked at, and looks again by itself when it ends.
   */
  async look(): Promise<void> {
    if (this.running || this.looking || !this.gitAsked || !this.hasRepository) {
      return;
    }
    this.looking = true;
    this.stale = false;
    try {
      const local = await this.way().localChanges();
      this.changes = local.synced ? local.changes : null;
    } catch (error) {
      console.error("piecemeal-git: the vault could not be looked at", error);
      this.changes = null;
    } finally {
      this.looking = false;
    }
    this.looked = true;
    this.redraw();
  }

  /**
   * Looks at the vault if a report is on the screen to show what is found.
   * Called for every change of a file, so it waits for a quiet moment. With
   * no report on the screen nothing is looked at: `stale` is kept, and the
   * report looks when it comes onto the screen.
   */
  private readonly lookSoon = debounce(
    () => {
      if (this.stale && this.reports().some((report) => report.isShown())) {
        void this.look();
      }
    },
    2000,
    true,
  );

  /** True if the vault may have changed since it was looked at */
  private stale = true;

  /** Called when a file of the vault changed, or a sync ended that left something unsent. */
  private changedSince(): void {
    this.stale = true;
    this.lookSoon();
  }

  /** Called when a report comes onto the screen: it shows what is true now, and not what was true when it was last seen. */
  shown(): void {
    if (this.stale || !this.looked) {
      void this.look();
    }
  }

  /** True once the vault was looked at, whatever was found */
  looked = false;

  /**
   * Contents of the repository by their ids, for files that hold or held
   * them. Where the device keeps no contents of its own the server is asked,
   * for all that are not kept in mind in one request. The last few are kept,
   * for a comparison that is opened again.
   */
  private async fromRepository(files: { path: string; oid: string }[]): Promise<Map<string, Uint8Array>> {
    const found = new Map<string, Uint8Array>();
    const missing: { path: string; oid: string }[] = [];
    for (const file of files) {
      const kept = this.contents.get(file.oid);
      if (kept === undefined) {
        missing.push(file);
      } else {
        found.set(file.oid, kept);
      }
    }
    if (missing.length > 0) {
      const got = await this.way().contents(missing);
      for (const { oid } of missing) {
        const data = got.get(oid);
        if (data === undefined) {
          throw new Error("The server did not send the file as it was.");
        }
        found.set(oid, data);
        if (data.length <= KEPT_BYTES) {
          this.contents.set(oid, data);
        }
      }
      for (const oid of this.contents.keys()) {
        if (this.contents.size <= KEPT_CONTENTS) {
          break;
        }
        this.contents.delete(oid);
      }
    }
    return found;
  }

  /** What a file of the vault holds now, or null if it is not there. A link holds where it points, as it does in the repository. */
  private async contentNow(path: string): Promise<Uint8Array | null> {
    const target = await this.linkNow(path);
    return target === null ? this.vaultFiles().read(path) : new TextEncoder().encode(target);
  }

  /** Where a link of the vault points, or null for what is none. */
  private async linkNow(path: string): Promise<string | null> {
    return (await this.vaultFiles().links?.read(path)) ?? null;
  }

  /** Shows what changed in a file since the last sync, with what takes the change back: all of it, or some of it. */
  async openDiff(change: LocalChange): Promise<void> {
    const isLink = change.before?.mode === MODE_LINK || (await this.linkNow(change.path)) !== null;
    new DiffModal(this.app, {
      title: change.path,
      what: change.kind === "new" ? "A new file." : change.kind === "removed" ? "Removed from this vault." : `Changed since the last sync.${isLink ? OF_A_LINK : ""}`,
      legend:
        change.kind === "changed" && !isLink
          ? "− is a line as it was at the last sync, + one as it is now. For each change, what is green is kept. Saving puts that into the file."
          : undefined,
      waiting: change.kind === "new" ? "Reading the file…" : "Asking the repository for the file as it was…",
      beforeSize: change.beforeSize,
      afterSize: change.size,
      before: async () => (change.before === null ? NOTHING : (await this.fromRepository([{ path: change.path, oid: change.before.oid }])).get(change.before.oid)!),
      after: async () => (change.kind === "removed" ? NOTHING : ((await this.contentNow(change.path)) ?? NOTHING)),
      actions: [
        {
          text: change.kind === "new" ? "Revert: remove the file" : change.kind === "removed" ? "Revert: bring the file back" : "Revert the whole file",
          run: async () => {
            await this.revert([change], false);
          },
        },
      ],
      choose:
        change.kind === "changed" && !isLink
          ? {
              before: "As it was",
              after: "Mine",
              start: 1,
              save: async (text) => {
                if (!(await this.put(change.path, text))) {
                  return false;
                }
                new Notice(`${change.path} holds what you chose. What it held went where Obsidian puts files that you delete.`);
                return true;
              },
            }
          : undefined,
    }).open();
  }

  /**
   * Shows what a sync changed in a file: what the two sides had agreed on
   * for it before the sync, and after it, as `git diff` shows it for two
   * commits. The two are asked of the repository in one request, unless
   * the vault still holds the file as the sync left it.
   *
   * @param what what the sync did with the file, in a sentence
   * @param leave called before the file is opened, so that what covers it can make way
   */
  openSyncDiff(path: string, version: Version, what: string, leave: () => void): void {
    const { before, after } = version;
    const read = async (): Promise<{ before: Uint8Array; after: Uint8Array }> => {
      let now: Uint8Array | null = null;
      if (after !== null) {
        const data = await this.contentNow(path);
        if (data !== null && (await objectId({ type: "blob", data })) === after.oid) {
          now = data;
        }
      }
      const wanted: { path: string; oid: string }[] = [];
      if (before !== null) {
        wanted.push({ path, oid: before.oid });
      }
      if (after !== null && now === null) {
        wanted.push({ path, oid: after.oid });
      }
      const got = wanted.length === 0 ? new Map<string, Uint8Array>() : await this.fromRepository(wanted);
      return {
        before: before === null ? NOTHING : got.get(before.oid)!,
        after: after === null ? NOTHING : (now ?? got.get(after.oid)!),
      };
    };
    /** The two, read once for both of the questions of the dialog */
    let both: Promise<{ before: Uint8Array; after: Uint8Array }> | null = null;
    const file = this.app.vault.getAbstractFileByPath(path);
    new DiffModal(this.app, {
      title: path,
      what: before === null ? `${what} A new file.` : after === null ? `${what} Removed.` : what,
      legend: before !== null && after !== null ? "− is a line as it was before this sync, + one as the sync left it." : undefined,
      waiting: "Asking the repository for the file as it was…",
      beforeSize: version.beforeSize,
      afterSize: version.afterSize,
      before: async () => (await (both ??= read())).before,
      after: async () => (await (both ??= read())).after,
      actions:
        file instanceof TFile
          ? [
              {
                text: "Open the file",
                run: async () => {
                  leave();
                  await this.app.workspace.getLeaf(false).openFile(file);
                },
              },
            ]
          : [],
    }).open();
  }

  /** Turns off, while files of the vault are written, the plugins whose files they are. */
  private pause(): PluginPause {
    return new PluginPause(this.app, this.manifest.id, this.app.vault.configDir);
  }

  /** Does what writes files of the vault once no other window does that has the same folder open. */
  private async inTurn<T>(job: () => Promise<T>): Promise<T> {
    return this.windows === null ? job() : (await this.windows).inTurn(job);
  }

  /** Does what writes files of the vault while no sync runs, and lets none start before it is done. Says so and returns false where that cannot be now. */
  private async alone(write: () => Promise<boolean>): Promise<boolean> {
    if (this.running || this.writing) {
      new Notice(`${this.running ? "A sync is running." : "Files are still being written."} Try again when it is done.`);
      return false;
    }
    this.writing = true;
    try {
      return await this.inTurn(write);
    } catch (error) {
      if (!(error instanceof OtherWindowError)) {
        throw error;
      }
      new Notice(error.message);
      return false;
    } finally {
      this.writing = false;
    }
  }

  /** What is done before files that a person chose about give way: what they hold, up to the last key, goes where it can be had back. */
  private beforeWrite(pause: PluginPause): (paths: string[]) => Promise<void> {
    return async (paths) => {
      await this.saveEditors();
      await pause.pause(paths);
    };
  }

  /** Writes a file of the vault in place of what it holds. What it held goes where Obsidian puts files that are deleted, where it has a place for it. */
  private put(path: string, data: Uint8Array): Promise<boolean> {
    return this.alone(async () => {
      const fs = this.vaultFiles();
      const pause = this.pause();
      await this.saveEditors(path);
      await pause.pause([path]);
      try {
        if ((await fs.stat(path)) !== null) {
          await fs.discard?.(path);
        }
        await fs.write(path, data);
        return true;
      } catch (error) {
        console.error("piecemeal-git: a file could not be written", error);
        new Notice(`${path} could not be written. What it held may be where Obsidian puts files that you delete. ${explain(error)}`, 0);
        return false;
      } finally {
        await pause.resume();
        this.changedSince();
      }
    });
  }

  /**
   * Takes changes back to what the vault held at the last sync, after
   * asking: a changed file holds again what it held, a new file goes, and a
   * removed one is there again.
   *
   * @param ask false where the person has pressed a button that says what is done
   * @returns true if it was done
   */
  async revert(changes: LocalChange[], ask = true): Promise<boolean> {
    if (changes.length === 0 || this.running) {
      return false;
    }
    if (
      ask &&
      !(await new AskModal(this.app, {
        title: changes.length === 1 ? "Revert this file?" : `Revert these ${changes.length} files?`,
        text: "They are put back to what they were at the last sync: a changed file holds what it held then, a new file is removed, and a removed file is there again. What a note holds now goes where Obsidian puts files that you delete.",
        paths: changes.map((change) => `${change.kind}: ${change.path}`),
        yes: "Revert",
      }).ask())
    ) {
      return false;
    }
    return this.alone(() => this.putBack(changes));
  }

  /** Puts files back to what they held at the last sync, and says how it went. */
  private async putBack(changes: LocalChange[]): Promise<boolean> {
    // What was said of a try that failed holds no more once another one is made
    this.revertFailed?.hide();
    this.revertFailed = null;
    const pause = this.pause();
    try {
      const { reverted, left } = await this.way().revert(changes, this.beforeWrite(pause));
      const said = [`Reverted ${reverted.length === 1 ? reverted[0] : `${reverted.length} files`}.`];
      if (left.length > 0) {
        said.push(`Left as it is, too large to be had back in one piece: ${list(left)}.`);
      }
      new Notice(said.join(" "));
    } catch (error) {
      console.error("piecemeal-git: the files could not be reverted", error);
      this.revertFailed = new Notice(`The files could not be reverted. ${explain(error)}`, 0);
      return false;
    } finally {
      await pause.resume();
      this.changedSince();
      void this.look();
    }
    return true;
  }

  /**
   * Shows how the two versions of a file that two devices changed differ:
   * the one of the repository, which has the name, and the copy beside it.
   * Both are in the vault, so nothing is asked of the repository. What can
   * be done about the two is under the comparison.
   */
  openCopyDiff(copy: TFile, original: string): void {
    const theirs = this.app.vault.getAbstractFileByPath(original);
    new DiffModal(this.app, {
      title: original,
      what: "The version of the repository, and the copy beside it.",
      legend: "− is a line of the repository, + one of the copy. For each change, what is green is kept. Saving puts that into the file, and the copy goes.",
      waiting: "Reading the two…",
      beforeSize: theirs instanceof TFile ? theirs.stat.size : null,
      afterSize: copy.stat.size,
      before: async () => (theirs instanceof TFile ? new Uint8Array(await this.app.vault.readBinary(theirs)) : NOTHING),
      after: async () => new Uint8Array(await this.app.vault.readBinary(copy)),
      // The dialog closes when one of these is done, so each says what it did
      actions: [
        {
          text: "Keep the repository's",
          run: async () => {
            await this.dropCopy(copy);
            new Notice(`${original} is as the repository has it. The copy is gone.`);
          },
        },
        {
          text: "Take the copy",
          run: async () => {
            if (await this.takeCopy(copy, original)) {
              new Notice(`${original} holds what the copy held. The next sync sends it.`);
            }
          },
        },
      ],
      choose: {
        before: "Repository's",
        after: "The copy's",
        start: 0,
        save: async (text) => {
          const taken = await this.takeCopy(copy, original, new Uint8Array(text).buffer);
          if (taken) {
            new Notice(`${original} holds what you chose, and the copy is gone. The next sync sends it.`);
          }
          return taken;
        },
      },
    }).open();
  }

  /** Is done with a copy by keeping the version of the repository: the copy goes where Obsidian puts files that are deleted. */
  async dropCopy(copy: TFile): Promise<void> {
    await this.app.fileManager.trashFile(copy);
    this.redraw();
  }

  /**
   * Is done with a copy by putting it in the place of the file that it is beside. False if that cannot be done.
   * @param put what to put there in place of what the copy holds: the text that was made of the two
   */
  async takeCopy(copy: TFile, original: string, put?: ArrayBuffer): Promise<boolean> {
    for (const path of [copy.path, original]) {
      if ((await this.linkNow(path)) !== null) {
        new Notice(`${path} is a link. Put the two together by hand: what it points to is not written into.`);
        return false;
      }
    }
    const data = put ?? (await this.app.vault.readBinary(copy));
    const now = this.app.vault.getAbstractFileByPath(original);
    if (now instanceof TFile) {
      await this.app.vault.modifyBinary(now, data);
    } else if (now === null) {
      await this.app.vault.createBinary(original, data);
    } else {
      new Notice(`${original} is a folder now. The copy stays.`);
      return false;
    }
    await this.app.fileManager.trashFile(copy);
    this.redraw();
    return true;
  }

  /** Reads which files the sync waits for, and shows it. Only the vault is asked. */
  async loadConflicts(): Promise<void> {
    if (!this.hasRepository) {
      this.conflicts = [];
    } else {
      try {
        this.conflicts = await this.way().conflicts();
      } catch (error) {
        console.error("piecemeal-git: what the sync waits for could not be read", error);
      }
    }
    this.refresh();
    this.redraw();
  }

  /**
   * Shows how the two versions of a file that the sync waits for differ: the
   * one of the repository, which is asked for, and the one of this vault.
   * What settles the file is under the comparison.
   */
  async openConflict(conflict: Conflict): Promise<void> {
    const { path, theirs } = conflict;
    const isLink = theirs.mode === MODE_LINK || (await this.linkNow(path)) !== null;
    const file = this.app.vault.getAbstractFileByPath(path);
    new DiffModal(this.app, {
      title: path,
      what: `Changed on both sides: the version of the repository, and yours.${isLink ? OF_A_LINK : ""}`,
      legend: isLink
        ? undefined
        : "− is a line of the repository's version, + one of yours. For each change, what is green is kept. Saving puts that into the file, and the sync goes on with it.",
      waiting: "Asking the repository for its version…",
      beforeSize: conflict.theirsSize,
      afterSize: file instanceof TFile ? file.stat.size : null,
      before: async () => (await this.fromRepository([{ path, oid: theirs.oid }])).get(theirs.oid)!,
      after: async () => (await this.contentNow(path)) ?? NOTHING,
      actions: [
        {
          text: "Keep the repository's",
          run: async () => {
            await this.settle(path, "theirs");
          },
        },
        {
          text: "Keep mine",
          run: async () => {
            await this.settle(path, "mine");
          },
        },
      ],
      choose: isLink
        ? undefined
        : {
            before: "Repository's",
            after: "Mine",
            start: 0,
            save: (text) => this.settle(path, text),
          },
    }).open();
  }

  /**
   * Says what a file that the sync waits for is to hold: the version of the
   * repository, the one of this vault, or what a person made of the two. The
   * sync goes on by itself once none waits.
   * @returns true if it was done
   */
  async settle(path: string, choice: Choice): Promise<boolean> {
    if (!(await this.settleFiles(new Map([[path, choice]])))) {
      return false;
    }
    new Notice(
      choice === "theirs"
        ? `${path} holds the repository's version. What it held went where Obsidian puts files that you delete.`
        : choice === "mine"
          ? `${path} stays as it is, and is sent.`
          : `${path} holds what you chose, and is sent. What it held went where Obsidian puts files that you delete.`,
    );
    this.goOn();
    return true;
  }

  /** Settles every file that the sync waits for in one way, after asking. */
  async settleAll(choice: "theirs" | "mine"): Promise<void> {
    const paths = this.conflicts.map((conflict) => conflict.path);
    if (paths.length === 0 || this.running) {
      return;
    }
    const asked = await new AskModal(this.app, {
      title: choice === "theirs" ? `Keep the repository's version of these ${paths.length} files?` : `Keep your version of these ${paths.length} files?`,
      text:
        choice === "theirs"
          ? "Each of them is to hold what the repository holds. What they hold now goes where Obsidian puts files that you delete."
          : "Each of them stays as it is here, and goes to the repository in place of its version, which stays in the history of the repository.",
      paths,
      yes: choice === "theirs" ? "Keep the repository's" : "Keep mine",
    }).ask();
    if (asked && (await this.settleFiles(new Map(paths.map((path) => [path, choice]))))) {
      new Notice(`${files(paths.length)} settled.`);
      this.goOn();
    }
  }

  /**
   * Settles files all at once, and shows what the sync waits for afterwards.
   * Says why where it fails: what was settled before that stays settled.
   */
  private settleFiles(choices: Map<string, Choice>): Promise<boolean> {
    return this.alone(async () => {
      const pause = this.pause();
      try {
        await this.way().resolve(choices, this.beforeWrite(pause));
        return true;
      } catch (error) {
        console.error("piecemeal-git: files could not be settled", error);
        const what = choices.size === 1 ? [...choices.keys()][0] : `Of the ${choices.size} files, some`;
        new Notice(`${what} could not be settled. ${explain(error)}`, 0);
        return false;
      } finally {
        await pause.resume();
        this.changedSince();
        await this.loadConflicts();
      }
    });
  }

  /** Syncs once no file waits any more, which is what the files were settled for. */
  private goOn(): void {
    if (this.conflicts.length === 0) {
      void this.sync();
    }
  }

  /**
   * The list of the plugins that are on is a file of the vault like any other,
   * and a sync takes the one of the repository. One that came from a device
   * without this plugin would turn it off when Obsidian starts again, and with
   * it the sync. So this plugin is put back on the list, and the next sync
   * sends the list with it.
   */
  private async stayOn(result: SyncResult): Promise<void> {
    const path = `${this.app.vault.configDir}/community-plugins.json`;
    if (!result.downloaded.includes(path) && !result.merged.includes(path) && !result.dropped.includes(path)) {
      return;
    }
    try {
      const { adapter } = this.app.vault;
      const on: unknown = JSON.parse(await adapter.read(path));
      if (Array.isArray(on) && !on.includes(this.manifest.id)) {
        // Written as Obsidian writes it, so that the file does not change when Obsidian writes it again
        await adapter.write(path, JSON.stringify([...(on as unknown[]), this.manifest.id], null, 2));
      }
    } catch (error) {
      console.error("piecemeal-git: the list of plugins could not be read", error);
    }
  }

  /**
   * @param unasked true for a sync that started by itself. It says nothing
   *   while it runs, and afterwards only what is worth an interruption: that
   *   something was taken, that something asks for attention, or that it failed.
   * @returns what the sync did, or null if it did not run or failed
   */
  async sync(unasked = false): Promise<SyncResult | null> {
    if (this.running || this.writing) {
      if (!unasked) {
        new Notice(this.running ? "A sync is running already." : "Files are still being written. Try again when it is done.");
      }
      return null;
    }
    if (!this.hasRepository) {
      if (!unasked) {
        new Notice("Give the address of the repository first.");
        this.openSettings();
      }
      return null;
    }
    this.running = true;
    this.progress = null;
    this.refresh();
    this.redraw();
    let waiting = unasked ? null : new Notice("Syncing…", 0);
    /** True if a sync that nobody asked for stopped because a person should see first what it is about to do */
    let held = false;
    /** When the notice and the icon last said how far the sync is */
    let shownAt = 0;
    const pause = this.pause();
    try {
      await this.readGit();
      const { dropLocal, dropPaths } = this.config;
      const { configDir } = this.app.vault;
      const { result, rewritten } = await this.inTurn(async () => {
        const way = this.way();
        try {
          const result = await way.sync({
            dropLocal: dropLocal ? droppedPaths(dropPaths) : undefined,
            // Without this plugin, and the list that turns it on, there would be no next sync
            keepHere: (path) => path === `${configDir}/community-plugins.json` || path.startsWith(`${configDir}/plugins/${this.manifest.id}/`),
            beforeWrite: pause.pause,
            onProgress: (progress) => {
              this.progress = progress;
              // Told for every file. What is shown follows a few times a second, which is all that an eye takes in.
              const now = Date.now();
              if (now - shownAt >= 150 || progress.done === 0 || progress.done === progress.total) {
                shownAt = now;
                waiting?.setMessage(progressText(progress));
                this.refresh();
              }
            },
            confirm: async (plan) => {
              if (!worthAsking(plan)) {
                return true;
              }
              if (unasked) {
                held = true;
                return false;
              }
              waiting?.hide();
              const go = await new ConfirmModal(this.app, plan).ask();
              if (go) {
                waiting = new Notice("Syncing…", 0);
              }
              return go;
            },
          });
          return { result, rewritten: way.fs.rewritten };
        } finally {
          await pause.resume();
        }
      });
      this.rewritten += rewritten;
      this.lastResult = result;
      // What waits is read where something waits or did: a sync that found nothing of the kind wrote nothing of it
      if (result.conflicts.length > 0 || this.conflicts.length > 0) {
        await this.loadConflicts();
      }
      // A file that stays as it is because the version of the repository is too large to come can be one that was changed here
      if (result.conflicts.length === 0 && result.busy.length === 0 && result.refused.length === 0 && result.tooLargeChanged.length === 0 && result.tooLargeThere.length === 0 && result.locked.length === 0) {
        // All that was changed here is sent, so there is nothing left that differs: known without a look at the vault
        this.changes = [];
        this.looked = true;
        this.stale = false;
      } else {
        this.changedSince();
      }
      await this.stayOn(result);
      const again = restart(result, this.app.vault.configDir, (path) => pause.unread(path));
      const toLookAt = concerns(result);
      this.last = {
        at: Date.now(),
        ok: true,
        text: [headline(result), ...notes(result), ...again, ...toLookAt].join(" "),
        attention: toLookAt.length > 0,
      };
      this.failedUnasked = false;
      waiting?.hide();
      // A sync that started by itself and found the same files waiting as the one before it says nothing more of them
      const waitingFor = [...result.conflicts, ...result.refused].join("\n");
      const toldBefore = unasked && waitingFor !== "" && waitingFor === this.toldWaiting && result.downloaded.length + result.uploaded.length === 0;
      this.toldWaiting = waitingFor;
      if (!toldBefore) {
        this.tell(result, unasked, again);
      }
      return result;
    } catch (error) {
      waiting?.hide();
      if (error instanceof CancelledError) {
        if (held && !this.failedUnasked) {
          new Notice(
            "A sync was held back: it is about to remove many files, a part of your changes is staged with git, or it is the first one with this repository. Start the sync yourself to see what it is about to do.",
            0,
          );
        }
        this.failedUnasked = held;
        return null;
      }
      if (unasked && error instanceof OtherWindowError) {
        // The other one syncs the same files, and says what there is to say
        return null;
      }
      console.error("piecemeal-git: the sync failed", error);
      const why = explain(error);
      this.last = { at: Date.now(), ok: false, text: why, attention: true };
      if (!unasked || !this.failedUnasked) {
        new Notice(`The sync failed. ${why}`, 0);
      }
      this.failedUnasked = unasked;
      return null;
    } finally {
      this.running = false;
      this.progress = null;
      // Draws every report anew as well
      this.saveState();
    }
  }
}
