import { type App, Platform, PluginSettingTab, requireApiVersion, SecretComponent, Setting, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import { droppedPaths } from "../git/drop.ts";
import { sshAddress } from "../git/own.ts";
import { mayWrite } from "../git/protocol.ts";
import type PiecemealGitPlugin from "../main.ts";
import { type Settings } from "./stored.ts";
import { explain, gitAddress, httpsAddress, sameAddress, withGit } from "./words.ts";

/** A row of the settings: what it is called, which of the settings it holds, and where it is shown if not everywhere. */
type Row = { name: string; desc?: string; only?: "phone" | "computer" } & (
  | { type: "text"; key: "url" | "branch" | "authorName" | "authorEmail" | "device" | "dropPaths"; placeholder: string; validate?: (value: string) => string | undefined }
  | { type: "secret"; key: "tokenSecret" | "sealSecret" }
  | { type: "number"; key: "maxFileMB" | "everyMinutes"; min: number }
  | { type: "toggle"; key: "onStart" | "mergeText" | "trimNotes" | "dropLocal" }
  /** A row that holds none of the settings, and is drawn by the tab */
  | { type: "drawn"; key: "way" | "check" }
);

/** The rows in the order and under the headings in which they are shown. */
const GROUPS: { heading: string; rows: Row[] }[] = [
  {
    heading: "Repository",
    rows: [
      { type: "drawn", key: "way", name: "How this vault is synced", only: "computer" },
      {
        type: "text",
        key: "url",
        name: "Address",
        desc: "The address that git clones over HTTPS. If the host wants the name of your account with the token, put it before the host: https://name@host/you/vault.git",
        placeholder: "https://github.com/you/vault.git",
      },
      {
        type: "secret",
        key: "tokenSecret",
        name: "Token",
        desc: "A token that may read and write the contents of this one repository. It is kept in the secret storage of Obsidian, not in the vault.",
      },
      { type: "text", key: "branch", name: "Branch", desc: "Leave empty for the branch that the repository opens with. A branch that the repository does not have is made.", placeholder: "main" },
      { type: "drawn", key: "check", name: "Connection", desc: "Asks the server for its branches, with the address above, and the token or what git on this computer has in its place. Nothing is changed." },
    ],
  },
  {
    heading: "When to sync",
    rows: [
      {
        type: "number",
        key: "everyMinutes",
        name: "Sync every",
        desc: "In minutes. 0 to sync only when you ask for it. A sync that starts by itself tells you only when it took something, when something asks for your attention, or when it failed.",
        min: 0,
      },
      { type: "toggle", key: "onStart", name: "Sync when Obsidian starts" },
    ],
  },
  {
    heading: "What is synced",
    rows: [
      {
        type: "toggle",
        key: "mergeText",
        name: "Put texts together",
        desc: "When this device and another one changed different lines of the same text, both changes are kept in it, as git does. Turned off, or when both changed the same lines, the sync stops at the file and waits until you say in the panel which version it is to hold. Until then nothing is synced.",
      },
      {
        type: "toggle",
        key: "trimNotes",
        name: "Trim notes before sending",
        desc: "A note that this device changed is sent without spaces and tabs at the ends of its lines and without empty lines at its end, and ends with one line break. Two spaces that end a line in Markdown go too. The note on this device stays as it is. A note that differs from the version of the repository only by such white space is no change of this device.",
      },
      {
        type: "number",
        key: "maxFileMB",
        name: "Largest file to send",
        desc: "In megabytes. A new file above this is not sent. It is written into .gitignore, and you are told. A file of the repository that was left out for its size comes once this lets it in.",
        min: 1,
        only: "phone",
      },
      {
        type: "toggle",
        key: "dropLocal",
        name: "Drop changes of this device",
        desc: "For a device that only reads, all of the vault or the paths below. Nothing that this device changes, makes or removes there is sent. Each sync puts the version of the repository back: a changed or removed file holds it again, and a file that the repository does not have goes. A file that another device changed as well takes the version of the repository, and the sync does not stop at it. What gives way goes where Obsidian puts files that you delete. Kept on this device only.",
      },
      {
        type: "text",
        key: "dropPaths",
        name: "Drop changes of this device: path",
        desc: "Where the changes are dropped, when that is turned on: these paths and all below them, from the top of the vault. Regular expressions, with commas between them, such as: Daily, Work/Reports, .*\\.png. Leave empty for the whole vault. The changes of this device anywhere else are synced as always.",
        placeholder: ".*",
        validate: (value) => {
          try {
            droppedPaths(value);
            return undefined;
          } catch (error) {
            return (error as Error).message;
          }
        },
      },
    ],
  },
  {
    heading: "Encrypted files",
    rows: [
      {
        type: "secret",
        key: "sealSecret",
        name: "Key",
        desc: "For a repository that holds some of its files encrypted with git-crypt: the key that git-crypt export-key writes, in base64, as one line. The vault holds these files as they are, and the repository gets them encrypted. Without the key they are not synced. It is kept in the secret storage of Obsidian, not in the vault.",
      },
    ],
  },
  {
    heading: "Commits of this device",
    rows: [
      { type: "text", key: "authorName", name: "Name", desc: "Who the commits of this device are by.", placeholder: "Your name" },
      { type: "text", key: "authorEmail", name: "Email", placeholder: "you@example.com" },
      { type: "text", key: "device", name: "Name of this device", desc: "The message of a commit says where it is from.", placeholder: "My phone" },
    ],
  },
];

const ROWS = GROUPS.flatMap((group) => group.rows);

/** The groups as this device shows them. */
function shownGroups(): typeof GROUPS {
  const here = Platform.isDesktopApp ? "computer" : "phone";
  return GROUPS.map(({ heading, rows }) => ({ heading, rows: rows.filter(({ only }) => only === undefined || only === here) }));
}

export class SettingsTab extends PluginSettingTab {
  private readonly plugin: PiecemealGitPlugin;
  /** True if git was asked since the settings were opened */
  private asked = false;
  /** True if git on this computer may write to its repository, as it said when it was asked last */
  private gitMayWrite = false;
  /** What was known of git when the rows were made */
  private drawnWith = "";

  constructor(app: App, plugin: PiecemealGitPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  /**
   * Finds out, once each time the settings are opened, what git on this
   * computer says and whether it may write to the repository. The rows are
   * drawn anew where that changes what they say.
   */
  private async askGit(): Promise<void> {
    if (this.asked) {
      return;
    }
    this.asked = true;
    const { plugin } = this;
    await plugin.readGit();
    // Asked with a token and another address given too, which a person may take away again
    const way = plugin.gitWay();
    try {
      if (way !== null) {
        await mayWrite(way.http, way.remote);
      }
      this.gitMayWrite = way !== null;
    } catch (error) {
      this.gitMayWrite = false;
      console.debug("piecemeal-git: git on this computer may not write to the repository", error);
    }
    // Closed in the meantime: they are drawn anew when they are opened
    if (this.asked && this.drawnWith !== this.known()) {
      this.redraw();
    }
  }

  /** What the rows are made from, apart from the settings */
  private known(): string {
    return JSON.stringify([this.plugin.git, this.plugin.program?.version, this.gitMayWrite]);
  }

  override hide(): void {
    super.hide();
    this.asked = false;
  }

  /** Draws all rows anew: they show what they were drawn with. */
  private redraw(): void {
    if (requireApiVersion("1.13.0")) {
      this.update();
    } else {
      this.display();
    }
  }

  /** True while no token is needed: git on this computer may write to the repository, and it is the one that is synced with. */
  private withoutToken(): boolean {
    const { config, used, git } = this.plugin;
    return this.gitMayWrite && config.tokenSecret === "" && sameAddress(used.url, gitAddress(git));
  }

  /** Says which of the two ways to sync is taken on this computer, and why. */
  private wayText(): string {
    const { plugin } = this;
    const { git, program } = plugin;
    if (plugin.byGit) {
      return `With git ${program?.version.join(".") ?? ""} on this computer, in the git repository that this vault is, on its branch${git?.branch === undefined ? "" : ` ${git.branch}`}. What you do with git and what the plugin does are one history, and git has nothing left to say after a sync.`;
    }
    const why =
      git === null
        ? "This vault is not a git repository"
        : git.address === undefined
          ? "The git repository that this vault is follows no other one"
          : program === null
            ? "This vault is a git repository, but there is no git on this computer, or one older than 2.25"
            : "The address below is not the one of the git repository that this vault is";
    return `By the plugin itself, as on a phone. ${why}.${git === null ? "" : " Its git does not learn of what is synced: to git, what comes looks like changes of yours."}`;
  }

  /** True while a row for something secret is of no use here. */
  private withoutSecret(key: "tokenSecret" | "sealSecret"): boolean {
    return key === "tokenSecret" ? this.withoutToken() : this.plugin.byGit;
  }

  /** What is said under a row, with where its value comes from if that is git. */
  private descOf(row: Row): string | undefined {
    const { config, used, git } = this.plugin;
    if (row.key === "way") {
      return this.wayText();
    }
    if (row.key === "trimNotes" && this.plugin.byGit) {
      return `${row.desc ?? ""} Not used on this computer: git does the sync here, and sends every file as it is.`;
    }
    if (row.key === "sealSecret" && this.plugin.byGit) {
      return "Not used on this computer: git does the sync here, and git-crypt encrypts for it.";
    }
    if (row.key === "tokenSecret" && this.gitMayWrite) {
      const way = sshAddress(git?.address ?? "") !== null ? "with its key for SSH" : "with the login that it keeps";
      return `Not needed. Git on this computer reaches its repository ${way}, and so does this plugin. A token is for another address.`;
    }
    if (row.type === "text" && config[row.key] === "" && used[row.key] !== "") {
      return `${row.desc ?? ""} This is what git on this computer says.`.trim();
    }
    return row.desc;
  }

  /** Draws the row that says how the vault is synced, or the one that checks the address and what opens it. */
  private drawCheck(row: Row, setting: Setting): void {
    const { plugin } = this;
    setting.setName(row.name);
    setting.setDesc(this.descOf(row) ?? "");
    if (row.key === "way") {
      return;
    }
    setting.addButton((button) =>
      button.setButtonText("Check").onClick(async () => {
        if (!plugin.hasRepository) {
          setting.setDesc("Give the address of the repository first.");
          return;
        }
        button.setDisabled(true);
        setting.setDesc("Asking the server…");
        try {
          const { names, opensWith: opens } = await plugin.branches();
          setting.setDesc(
            names.length === 0
              ? "It works. The repository is empty: the first sync sends this vault to it."
              : `It works. ${names.length === 1 ? "Branch" : "Branches"}: ${names.slice(0, 12).join(", ")}${names.length > 12 ? " and more" : ""}.${opens !== undefined && names.length > 1 ? ` It opens with ${opens}.` : ""}`,
          );
        } catch (error) {
          setting.setDesc(explain(error));
        }
        button.setDisabled(false);
      }),
    );
  }

  private definition(row: Row): SettingDefinition {
    const { name } = row;
    const desc = this.descOf(row);
    switch (row.type) {
      case "text":
        return { name, desc, control: { type: "text", key: row.key, placeholder: row.placeholder, validate: row.validate } };
      case "secret":
        return { name, desc, control: { type: "secret", key: row.key, disabled: () => this.withoutSecret(row.key) } };
      case "number":
        return { name, desc, control: { type: "number", key: row.key, min: row.min } };
      case "toggle":
        return { name, desc, control: { type: "toggle", key: row.key } };
      case "drawn":
        return {
          name,
          desc,
          render: (setting) => {
            this.drawCheck(row, setting);
            // Drawn when the settings are looked at, and not for their search
            void this.askGit();
          },
        };
    }
  }

  /**
   * What Obsidian 1.13 and later makes the rows from. Rows that are told this
   * way are found by the search of the settings.
   */
  override getSettingDefinitions(): SettingDefinitionItem[] {
    this.drawnWith = this.known();
    return shownGroups().map((group) => ({ type: "group", heading: group.heading, items: group.rows.map((row) => this.definition(row)) }));
  }

  override getControlValue(key: string): unknown {
    return this.plugin.used[key as keyof Settings];
  }

  override async setControlValue(key: string, value: unknown): Promise<void> {
    const row = ROWS.find((other) => other.key === key);
    if (row === undefined || row.type === "drawn") {
      return;
    }
    const settings = this.plugin.config;
    if (row.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value) || value < row.min) {
        return;
      }
      settings[row.key] = value;
    } else if (row.type === "toggle") {
      settings[row.key] = value === true;
    } else if (row.key === "url") {
      // The address that a host shows for SSH is taken for the one over HTTPS
      settings.url = typeof value === "string" ? httpsAddress(value) : "";
    } else {
      settings[row.key] = typeof value === "string" ? value.trim() : "";
    }
    if (row.type === "text" && settings[row.key] === withGit({ ...settings, [row.key]: "" }, this.plugin.git)[row.key]) {
      // What git says anyway is not kept, so that it follows when git says something else
      settings[row.key] = "";
    }
    this.plugin.saveSettings();
    if (requireApiVersion("1.13.0")) {
      // Whether a token is needed depends on the address and the token
      this.refreshDomState();
    }
    if (row.key === "everyMinutes") {
      this.plugin.schedule();
    }
  }

  /** The same rows for Obsidian before 1.13, which has to be given each of them. */
  override display(): void {
    const { containerEl } = this;
    const settings = this.plugin.used;
    containerEl.empty();
    this.drawnWith = this.known();
    for (const group of shownGroups()) {
      new Setting(containerEl).setName(group.heading).setHeading();
      for (const row of group.rows) {
        const setting = new Setting(containerEl).setName(row.name).setDesc(this.descOf(row) ?? "");
        const change = (value: unknown): Promise<void> => this.setControlValue(row.key, value);
        switch (row.type) {
          case "text":
            setting.addText((input) => input.setPlaceholder(row.placeholder).setValue(settings[row.key]).onChange(change));
            break;
          case "secret":
            setting.addComponent((el) => new SecretComponent(this.app, el).setValue(settings[row.key]).setDisabled(this.withoutSecret(row.key)).onChange(change));
            break;
          case "number":
            setting.addText((input) => input.setValue(String(settings[row.key])).onChange((value) => change(Number(value))));
            break;
          case "toggle":
            setting.addToggle((toggle) => toggle.setValue(settings[row.key]).onChange(change));
            break;
          case "drawn":
            this.drawCheck(row, setting);
            break;
        }
      }
    }
    void this.askGit();
  }
}
