import { type App, ButtonComponent, Modal } from "obsidian";
import { type Plan } from "../git/sync.ts";
import { files } from "./words.ts";

/** Says what a sync is about to do, and asks if it may. */
export class ConfirmModal extends Modal {
  private readonly plan: Plan;
  private answer: (go: boolean) => void = () => undefined;
  private answered = false;

  constructor(app: App, plan: Plan) {
    super(app);
    this.plan = plan;
  }

  /** Opens the dialog. True if the person said to go on. */
  ask(): Promise<boolean> {
    return new Promise((resolve) => {
      this.answer = resolve;
      this.open();
    });
  }

  override onOpen(): void {
    const { contentEl, plan } = this;
    this.modalEl.addClass("piecemeal-git-modal");
    const staged = plan.staged ?? [];
    this.setTitle(plan.first ? "First sync with this repository" : staged.length > 0 ? "Some of your changes are staged" : plan.links.length > 0 ? "Links take the place of files" : "This sync removes or replaces many files");
    if (staged.length > 0) {
      contentEl.createEl("p", {
        text: "You staged a part of your changes with git. This sync sends all of them: what is staged as a commit of its own, and the rest as another one. To send only what is staged, commit it with git, and put the rest away (git stash) before you sync.",
      });
    }
    if (plan.first) {
      const rest = "each gets what only the other has. A file that both have is as the repository has it afterwards.";
      contentEl.createEl("p", {
        text: `This vault and the repository have not been synced before. ${plan.drop.length > 0 ? `But for the changes of this device that are dropped, ${rest}` : `Nothing is removed on either side: ${rest}`}`,
      });
    }
    if (plan.links.length > 0) {
      contentEl.createEl("p", {
        text: "The repository holds files where this vault has links. Up to version 0.12.1 this plugin sent what a link leads to as if it were in the vault. Now it sends the link itself, as git does. The files that were sent go from the repository and from your other devices, but stay in its history. What the links lead to is not touched. Update the plugin on your other computers before you sync: an old one there would write and remove files through its links.",
      });
    }
    const rows = contentEl.createEl("ul", { cls: "piecemeal-git-plan" });
    const row = (text: string, paths: string[] = []): void => {
      const item = rows.createEl("li", { text });
      if (paths.length > 0) {
        const names = item.createEl("details");
        names.createEl("summary", { text: "Which" });
        const inner = names.createEl("ul");
        for (const path of paths.slice(0, 200)) {
          inner.createEl("li", { text: path });
        }
        if (paths.length > 200) {
          inner.createEl("li", { text: `and ${paths.length - 200} more` });
        }
      }
    };
    /** "1 file comes", "3 files come". */
    const say = (n: number, one: string, many: string): string => `${files(n)} ${n === 1 ? one : many}`;
    if (staged.length > 0) {
      row(`${say(staged.length, "is", "are")} staged.`, staged);
    }
    if (plan.links.length > 0) {
      row(`${say(plan.links.length, "is a link", "are links")} here, and will be ${plan.links.length === 1 ? "a link" : "links"} in the repository.`, plan.links);
    }
    if (plan.take > 0) {
      row(`${say(plan.take, "comes", "come")} from the repository into this vault.`);
    }
    if (plan.send > 0) {
      row(`${say(plan.send, "goes", "go")} from this vault to the repository.`);
    }
    if (plan.replace.length > 0) {
      // Without a sync before, there is no text as it was to put two versions together from
      row(
        `${say(plan.replace.length, "differs", "differ")} on the two sides. The version of the repository takes ${plan.replace.length === 1 ? "its" : "their"} place. A note of yours that gives way goes where Obsidian puts the files that you delete.`,
        plan.replace,
      );
    }
    if (plan.bothChanged.length > 0) {
      row(
        `${say(plan.bothChanged.length, "was", "were")} changed on both sides, in different places. Both changes are put together.`,
        plan.bothChanged,
      );
    }
    if (plan.drop.length > 0) {
      row(
        `${say(plan.drop.length, "was", "were")} changed, made or removed on this device, and the settings say to drop that: this vault holds what the repository holds afterwards. What gives way goes where Obsidian puts the files that you delete.`,
        plan.drop,
      );
    }
    if (plan.removeHere.length > 0) {
      row(`${say(plan.removeHere.length, "was", "were")} removed from the repository, and will be removed from this vault.`, plan.removeHere);
    }
    if (plan.removeThere.length > 0) {
      row(`${say(plan.removeThere.length, "is", "are")} gone from this vault, and will be removed from the repository.`, plan.removeThere);
    }
    const buttons = contentEl.createDiv({ cls: "piecemeal-git-buttons" });
    new ButtonComponent(buttons).setButtonText("Not now").onClick(() => {
      this.close();
    });
    new ButtonComponent(buttons)
      .setButtonText("Sync")
      .setCta()
      .onClick(() => {
        this.answered = true;
        this.answer(true);
        this.close();
      });
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.answered) {
      this.answer(false);
    }
  }
}
