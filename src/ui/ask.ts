import { type App, ButtonComponent, Modal } from "obsidian";

/** A dialog that says what is about to be done, and asks if it may. */
export abstract class QuestionModal extends Modal {
  private answer: (go: boolean) => void = () => undefined;

  /** Opens the dialog. True if the person said to go on. */
  ask(): Promise<boolean> {
    return new Promise((resolve) => {
      this.answer = resolve;
      this.open();
    });
  }

  /** Fills the dialog, but for its buttons. */
  protected abstract show(): void;
  /** Makes the button that goes on. */
  protected abstract showYes(button: ButtonComponent): void;

  override onOpen(): void {
    this.modalEl.addClass("piecemeal-git-modal");
    this.show();
    const buttons = this.contentEl.createDiv({ cls: "piecemeal-git-buttons" });
    new ButtonComponent(buttons).setButtonText("Not now").onClick(() => {
      this.close();
    });
    this.showYes(
      new ButtonComponent(buttons).onClick(() => {
        this.answer(true);
        this.close();
      }),
    );
  }

  override onClose(): void {
    this.contentEl.empty();
    // Says nothing to who has the answer already
    this.answer(false);
  }
}

/** Adds the first of some paths to a list, and how many more there are. */
export function listPaths(list: HTMLElement, paths: string[], most: number, cls?: string): void {
  for (const path of paths.slice(0, most)) {
    list.createEl("li", { text: path, cls });
  }
  if (paths.length > most) {
    list.createEl("li", { text: `and ${paths.length - most} more` });
  }
}

/** Asks before something is done to files, and names them. */
export class AskModal extends QuestionModal {
  private readonly what: { title: string; text: string; paths: string[]; yes: string };

  constructor(app: App, what: { title: string; text: string; paths: string[]; yes: string }) {
    super(app);
    this.what = what;
  }

  protected override show(): void {
    const { contentEl, what } = this;
    this.setTitle(what.title);
    contentEl.createEl("p", { text: what.text });
    listPaths(contentEl.createEl("ul", { cls: "piecemeal-git-plan" }), what.paths, 100, "piecemeal-git-path");
  }

  protected override showYes(button: ButtonComponent): void {
    // The class that marks a button as one that takes something away, in every version of Obsidian that the plugin runs in
    button.setButtonText(this.what.yes).buttonEl.addClass("mod-warning");
  }
}
