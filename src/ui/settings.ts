import { type App, Notice, Platform, PluginSettingTab, requireApiVersion, SecretComponent, Setting, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import { droppedPaths } from "../git/drop.ts";
import { lsRefs, remoteOf } from "../git/protocol.ts";
import type PiecemealGitPlugin from "../main.ts";
import { vaultGitSettings } from "../platform/computer.ts";
import { obsidianHttp } from "../platform/obsidian.ts";
import { type Settings } from "./stored.ts";
import { explain, fromGit, httpsAddress } from "./words.ts";

/** A row of the settings: what it is called, and which of the settings it holds. */
type Row = { name: string; desc?: string } & (
  | { type: "text"; key: "url" | "branch" | "authorName" | "authorEmail" | "device" | "dropPaths"; placeholder: string; validate?: (value: string) => string | undefined }
  | { type: "secret"; key: "tokenSecret" }
  | { type: "number"; key: "maxFileMB" | "everyMinutes"; min: number }
  | { type: "toggle"; key: "onStart" | "mergeText" | "trimNotes" | "dropLocal" }
  /** A row that holds none of the settings, and is drawn by the tab */
  | { type: "drawn"; key: "check" | "git" }
);

/** The rows in the order and under the headings in which they are shown. */
const GROUPS: { heading: string; rows: Row[] }[] = [
  {
    heading: "Repository",
    rows: [
      // A phone has no settings of git to read
      ...(Platform.isDesktopApp
        ? [
            {
              type: "drawn",
              key: "git",
              name: "Settings of git",
              desc: "For a vault that git on this computer works with already. Takes the address, the branch, and the name and email of the commits from the settings of git, in the place of what is given here. The token is not among them.",
            } as const,
          ]
        : []),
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
      { type: "drawn", key: "check", name: "Connection", desc: "Asks the server for its branches, with the address and the token above. Nothing is changed." },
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
    heading: "Commits of this device",
    rows: [
      { type: "text", key: "authorName", name: "Name", desc: "Who the commits of this device are by.", placeholder: "Your name" },
      { type: "text", key: "authorEmail", name: "Email", placeholder: "you@example.com" },
      { type: "text", key: "device", name: "Name of this device", desc: "The message of a commit says where it is from.", placeholder: "My phone" },
    ],
  },
];

const ROWS = GROUPS.flatMap((group) => group.rows);

export class SettingsTab extends PluginSettingTab {
  private readonly plugin: PiecemealGitPlugin;

  constructor(app: App, plugin: PiecemealGitPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  /** Draws a row that holds none of the settings. */
  private draw(row: Row & { type: "drawn" }, setting: Setting): void {
    setting.setName(row.name);
    setting.setDesc(row.desc ?? "");
    if (row.key === "check") {
      this.drawCheck(setting);
    } else {
      setting.addButton((button) =>
        button.setButtonText("Read").onClick(async () => {
          button.setDisabled(true);
          await this.readGit();
          button.setDisabled(false);
        }),
      );
    }
  }

  /** Takes what the settings of git say about the vault, and says in a notice what that was. */
  private async readGit(): Promise<void> {
    const { plugin } = this;
    try {
      const found = await vaultGitSettings(this.app);
      if (found === null) {
        new Notice("This vault is not the top folder of a git repository.");
        return;
      }
      const { settings, lines } = fromGit(found, plugin.config.tokenSecret !== "");
      Object.assign(plugin.config, settings);
      plugin.saveSettings();
      new Notice(lines.join("\n"), 10_000);
    } catch (error) {
      new Notice(`The settings of git could not be read: ${explain(error)}`);
      return;
    }
    // The rows show what they were drawn with
    if (requireApiVersion("1.13.0")) {
      this.update();
    } else {
      this.display();
    }
  }

  /** The button that checks the address and the token. */
  private drawCheck(setting: Setting): void {
    const { plugin } = this;
    setting.addButton((button) =>
      button.setButtonText("Check").onClick(async () => {
        const { url, tokenSecret } = plugin.config;
        if (url === "") {
          setting.setDesc("Give the address of the repository first.");
          return;
        }
        button.setDisabled(true);
        setting.setDesc("Asking the server…");
        try {
          const token = (tokenSecret === "" ? null : this.app.secretStorage.getSecret(tokenSecret)) ?? undefined;
          const refs = await lsRefs(obsidianHttp, remoteOf(url, token));
          const names = [...refs.heads.keys()].map((name) => name.slice("refs/heads/".length));
          const opens = refs.head?.slice("refs/heads/".length);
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
    const { name, desc } = row;
    switch (row.type) {
      case "text":
        return { name, desc, control: { type: "text", key: row.key, placeholder: row.placeholder, validate: row.validate } };
      case "secret":
        return { name, desc, control: { type: "secret", key: row.key } };
      case "number":
        return { name, desc, control: { type: "number", key: row.key, min: row.min } };
      case "toggle":
        return { name, desc, control: { type: "toggle", key: row.key } };
      case "drawn":
        return {
          name,
          desc,
          render: (setting) => {
            this.draw(row, setting);
          },
        };
    }
  }

  /**
   * What Obsidian 1.13 and later makes the rows from. Rows that are told this
   * way are found by the search of the settings.
   */
  override getSettingDefinitions(): SettingDefinitionItem[] {
    return GROUPS.map((group) => ({ type: "group", heading: group.heading, items: group.rows.map((row) => this.definition(row)) }));
  }

  override getControlValue(key: string): unknown {
    return this.plugin.config[key as keyof Settings];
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
    this.plugin.saveSettings();
    if (row.key === "everyMinutes") {
      this.plugin.schedule();
    }
  }

  /** The same rows for Obsidian before 1.13, which has to be given each of them. */
  override display(): void {
    const { containerEl } = this;
    const settings = this.plugin.config;
    containerEl.empty();
    for (const group of GROUPS) {
      new Setting(containerEl).setName(group.heading).setHeading();
      for (const row of group.rows) {
        const setting = new Setting(containerEl).setName(row.name).setDesc(row.desc ?? "");
        const change = (value: unknown): Promise<void> => this.setControlValue(row.key, value);
        switch (row.type) {
          case "text":
            setting.addText((input) => input.setPlaceholder(row.placeholder).setValue(settings[row.key]).onChange(change));
            break;
          case "secret":
            setting.addComponent((el) => new SecretComponent(this.app, el).setValue(settings[row.key]).onChange(change));
            break;
          case "number":
            setting.addText((input) => input.setValue(String(settings[row.key])).onChange((value) => change(Number(value))));
            break;
          case "toggle":
            setting.addToggle((toggle) => toggle.setValue(settings[row.key]).onChange(change));
            break;
          case "drawn":
            this.draw(row, setting);
            break;
        }
      }
    }
  }
}
