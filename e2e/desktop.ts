// Syncs vaults inside the desktop app of Obsidian, with git and without, and asks git what it thinks of the result.
// usage: node e2e/desktop.ts <work folder> <folder with main.js, manifest.json and styles.css> <Obsidian program> <git|plugin> [port] [part…]
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { Computer } from "../tests/computer.ts";
import { filters, KEYS } from "../tests/crypt.ts";
import { canLink, TestServer } from "../tests/server.ts";
import { ID, install, openObsidian, openWindow, type Page, sleep } from "./obsidian.ts";

const [work = "", built = "", program = "", way = "git", port = "9461", ...parts] = process.argv.slice(2);
const MB = 1024 * 1024;
const LINES = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n";
const byGit = way === "git";

let failed = 0;
const check = (what: string, ok: boolean, detail?: unknown): void => {
  console.log(ok ? "ok  " : "FAIL", what, ok ? "" : (JSON.stringify(detail) ?? "").slice(0, 900));
  failed += ok ? 0 : 1;
};

mkdirSync(work, { recursive: true });
const server = new TestServer(work);
await server.start();
const url = server.createRepo("remote");
server.commit("remote", { "a.md": LINES, "b.md": LINES, "folder/한글.md": "한글\n", "still.md": "still\n", ".gitignore": ".obsidian/\n.trash/\n" }, "start");
const clone = (into: string): Computer => {
  // Git for Windows makes files of links unless it is told otherwise
  server.cloneWithGit("remote", into, "-c", "core.symlinks=true");
  const computer = new Computer(path.join(work, into));
  computer.git("config", "user.name", into);
  computer.git("config", "user.email", `${into}@example.com`);
  computer.git("config", "core.autocrlf", "false");
  return computer;
};
const other = clone("other");
let vault: Computer;
if (byGit) {
  vault = clone("vault");
} else {
  mkdirSync(path.join(work, "vault"));
  vault = new Computer(path.join(work, "vault"));
}
install(vault.dir, built);
const { page, version, stop } = await openObsidian(program, vault.dir, path.join(work, "profile"), Number(port));
console.log(`Obsidian ${version}, ${process.platform}, ${byGit ? `with git ${other.git("--version")}` : "without git"}`);

const sent = (message = "by hand"): void => {
  other.git("add", "-A");
  other.git("commit", "-qm", message);
  other.git("pull", "-q", "--rebase", "origin", "main");
  other.git("push", "-q", "origin", "HEAD:main");
};
interface Result {
  uploaded: string[];
  downloaded: string[];
  merged: string[];
  conflicts: string[];
  refused: string[];
  busy: string[];
  locked: string[];
}
/** Syncs, and says yes where the plugin asks. */
const sync = (): Promise<Result | null> =>
  page.run<Result | null>(`
    let done = false;
    const going = plugin.sync().finally(() => { done = true; });
    while (!done) {
      [...document.querySelectorAll(".piecemeal-git-modal .piecemeal-git-buttons button.mod-cta")].find((b) => b.textContent === "Sync")?.click();
      await sleep(30);
    }
    const r = await going;
    return r === null ? (window.wrong.push("sync: " + plugin.last?.text), null) : { uploaded: r.uploaded, downloaded: r.downloaded, merged: r.merged, conflicts: r.conflicts, refused: r.refused, busy: r.busy, locked: r.locked };`);
/** The vault, the repository and a new clone hold the same, and git has nothing to say. */
let clones = 0;
const agree = async (what: string): Promise<void> => {
  const fresh = clone(`clone${++clones}`);
  const mine = (files: Map<string, string>): [string, string][] => [...files].filter(([p]) => !p.startsWith(".obsidian/") && !p.startsWith(".piecemeal/") && !p.startsWith(".trash/"));
  const [here, there] = [mine(await vault.files()), mine(await fresh.files())];
  const differ = [...new Set([...here, ...there].map(([p]) => p))].filter((p) => new Map(here).get(p) !== new Map(there).get(p));
  const status = byGit ? vault.git("status", "--porcelain") : "";
  const fsck = byGit ? vault.git("fsck", "--no-dangling", "--connectivity-only") : "";
  const wrong = await page.run<string[]>("return window.wrong.splice(0);");
  check(`${what}: the vault and a new clone are the same`, differ.length === 0 && status === "" && !/error|missing/.test(fsck) && wrong.length === 0, { differ, status, fsck, wrong });
};
const openNote = (file: string): Promise<void> =>
  page.run(`
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(app.vault.getAbstractFileByPath(${JSON.stringify(file)}), { state: { mode: "source" } });
    app.workspace.setActiveLeaf(leaf, { focus: true });
    leaf.view.editor.focus();`);
const cursorAtEnd = (): Promise<void> => page.run(`const { editor } = app.workspace.getMostRecentLeaf().view; editor.setCursor(editor.lastLine(), editor.getLine(editor.lastLine()).length);`);
const shown = (): Promise<string> => page.run(`return app.workspace.getMostRecentLeaf().view.editor.getValue();`);
const onDisk = (file: string): string => readFileSync(path.join(vault.dir, file), "utf8");
/** Runs something and tells how long it took, and how long the app was held up at most, in milliseconds. */
const timed = async <T>(job: () => Promise<T>): Promise<{ result: T; ms: number; busy: number }> => {
  await page.run("window.busy = 0;");
  const start = performance.now();
  const result = await job();
  return { result, ms: Math.round(performance.now() - start), busy: Math.round(await page.run<number>("return window.busy;")) };
};

const PARTS: Record<string, () => Promise<void>> = {
  async way() {
    const start = byGit ? "With git " : "By the plugin itself";
    // The rows are drawn anew once git was asked, which can take a while on a computer that is at work
    const said = await page.run<string>(`
      app.setting.open(); let said;
      for (let i = 0; i < 20 && !said?.startsWith("${start}"); i++) {
        if (said === undefined) app.setting.openTabById("${ID}");
        await sleep(700);
        said = [...document.querySelectorAll(".setting-item")].find((el) => el.querySelector(".setting-item-name")?.textContent === "How this vault is synced")?.querySelector(".setting-item-description")?.textContent;
      }
      return said + "|" + [...document.querySelectorAll(".setting-item-name")].map((el) => el.textContent).join("|");`);
    check("the settings say how the vault is synced", said.startsWith(start) && !said.includes("Largest file"), said);
    await page.screenshot(path.join(work, "settings.png")).catch(() => undefined);
    await page.run(`app.setting.close();`);
  },
  /** The start on a computer where git takes long to answer, with the panel on the screen */
  async slow() {
    if (!byGit) {
      return;
    }
    await vault.write("here.md", "not sent yet\n");
    await sleep(700);
    const { early, late, panel } = await page.run<{ early: string; late: string; panel: string }>(`
      const way = () => [...document.querySelectorAll(".setting-item")].find((el) => el.querySelector(".setting-item-name")?.textContent === "How this vault is synced")?.querySelector(".setting-item-description")?.textContent ?? "";
      await plugin.openPanel(); await sleep(500);
      const { gitProgram } = plugin.computer;
      let answer; const answered = new Promise((resolve) => { answer = resolve; });
      plugin.computer.gitProgram = async () => { await answered; return gitProgram(); };
      Object.assign(plugin, { git: null, program: null, gitAsked: false, looked: false, stale: true, changes: null });
      plugin.config.onStart = false;
      const begun = plugin.begin(); await sleep(300);
      plugin.shown();
      app.setting.open(); app.setting.openTabById("${ID}"); await sleep(1500);
      const early = way();
      answer(); await begun; await sleep(4000);
      const late = way();
      app.setting.close();
      plugin.computer.gitProgram = gitProgram;
      return { early, late, panel: document.querySelector(".piecemeal-git-view").innerText };`);
    check("while git is asked the settings say so", early.startsWith("Looking for git "), early);
    check("and then how the vault is synced", late.startsWith("With git "), late);
    check("the panel shows what changed, also where it was open before git answered", panel.includes("here.md"), panel);
    await sync();
    await agree("slow");
  },
  async both() {
    await vault.write("new.md", "from the vault\n");
    await vault.write("folder/새 노트.md", "여기\n");
    await other.write("other.md", "from the other\n");
    sent();
    await sleep(500);
    const result = await sync();
    check("both sides get what the other has", result?.uploaded.includes("new.md") === true && result.downloaded.includes("other.md") && onDisk("other.md") === "from the other\n", result);
    check(byGit ? "nothing of the plugin is in the vault" : "the plugin keeps its own", existsSync(path.join(vault.dir, ".piecemeal")) !== byGit);
    other.git("pull", "-q", "origin", "main");
    await agree("both ways");
  },
  async typed() {
    await openNote("a.md");
    await cursorAtEnd();
    await page.type("typed before");
    await other.write("a.md", (await other.read("a.md"))!.replace("two", "TWO"));
    sent();
    const result = await sync();
    await sleep(300);
    const text = await shown();
    check("what was just typed is put together with what comes", text.includes("TWO") && text.includes("typed before") && (!byGit || text === onDisk("a.md")), { result, text, disk: onDisk("a.md") });
    await page.type(" and after");
    await sleep(3500);
    check("what is typed afterwards is saved, on top of what came", onDisk("a.md").includes("TWO") && onDisk("a.md").includes("typed before and after"), onDisk("a.md"));
    await sync();
    await agree("typed");
    other.git("pull", "-q", "origin", "main");
  },
  async untouched() {
    await openNote("still.md");
    await sleep(2500);
    const before = statSync(path.join(vault.dir, "still.md")).mtimeMs;
    await other.write("other.md", "again\n");
    sent();
    await sync();
    check("a note that is open and did not change is not written", statSync(path.join(vault.dir, "still.md")).mtimeMs === before);
  },
  async typing() {
    // Somebody types on while syncs take what another one does to the same note
    await vault.write("busy.md", LINES + "words:");
    await sleep(500);
    await sync();
    other.git("pull", "-q", "origin", "main");
    await openNote("busy.md");
    await cursorAtEnd();
    let typing = true;
    const words: string[] = [];
    const typed = (async (): Promise<void> => {
      for (let i = 0; typing; i++) {
        words.push(`w${i}`);
        await page.type(` w${i}`);
        await sleep(70 + (i % 7) * 40);
      }
    })();
    let last = "";
    for (let i = 0; i < 12; i++) {
      const text = (await other.read("busy.md"))!.split("\n");
      last = `other ${i}`;
      text[i % 5] = last;
      await other.write("busy.md", text.join("\n"));
      sent();
      const result = await sync();
      if (result === null || result.conflicts.length > 0) {
        check("a sync while somebody types", false, { result, wrong: await page.run("return window.wrong.splice(0);") });
      }
      other.git("pull", "-q", "origin", "main");
    }
    typing = false;
    await typed;
    await sleep(3000);
    await sync();
    const text = onDisk("busy.md");
    check(`no word is lost of ${words.length} that were typed during 12 syncs`, text.includes(`words: ${words.join(" ")}`) && text.includes(last) && text === (await shown()), { text });
    await agree("typing");
    other.git("pull", "-q", "origin", "main");
  },
  async conflict() {
    for (const [choice, button] of [["theirs", "Keep the repository's"], ["mine", "Keep mine"], ["some", "Save"]] as const) {
      const base = "top\none\nmiddle\nmiddle two\nmiddle three\ntwo\nend\n";
      await vault.write("fight.md", base);
      await sleep(500);
      await sync();
      other.git("pull", "-q", "origin", "main");
      await other.write("fight.md", base.replace("one", "their one").replace("two\nend", "their two\nend"));
      sent();
      const mine = base.replace("one", "my one").replace("two\nend", "my two\nend");
      await vault.write("fight.md", mine);
      await sleep(500);
      const result = await sync();
      const git = byGit ? ["MERGE_HEAD", "index.lock"].filter((name) => existsSync(path.join(vault.dir, ".git", name))) : [];
      check("the sync stops at a file that both changed, and leaves it as it is", result?.conflicts.length === 1 && onDisk("fight.md") === mine && git.length === 0, { result, git });
      const pressed = await page.run<string>(`
        plugin.openConflict(plugin.conflicts[0]);
        const buttons = () => [...document.querySelectorAll(".modal-container button")];
        for (let i = 0; i < 100 && document.querySelectorAll(".piecemeal-git-diff-pick").length < 2; i++) await sleep(50);
        ${choice === "some" ? `document.querySelectorAll(".piecemeal-git-diff-pick")[1].querySelectorAll("button")[1].click(); await sleep(100);` : ""}
        const names = buttons().map((b) => b.textContent);
        const button = buttons().find((b) => b.textContent.startsWith(${JSON.stringify(button)}));
        button?.click();
        for (let i = 0; i < 200 && (plugin.conflicts.length > 0 || plugin.running || document.querySelector(".piecemeal-git-diff")); i++) await sleep(50);
        await sleep(300);
        return names.join("|");`);
      const want = choice === "mine" ? mine : base.replace("one", "their one").replace("two\nend", choice === "some" ? "my two\nend" : "their two\nend");
      check(`"${button}" settles it`, onDisk("fight.md") === want, { pressed, text: onDisk("fight.md"), conflicts: await page.run("return plugin.conflicts;") });
      await agree(`after "${button}"`);
      other.git("pull", "-q", "origin", "main");
    }
  },
  /** Notes that the repository holds encrypted, and the vault as they are */
  async sealed() {
    const secret = "made-up-secret";
    const text = `one\ntwo ${secret}\nthree\nfour\nfive\nsix\nseven\n`;
    const tight = (what: string): void => {
      const started = server.git("remote.git", "cat-file", "blob", "main:s-note.md").startsWith("\0GITCRYPT\0");
      const shows = (word: string): boolean => server.git("remote.git", "log", "--all", "--oneline", `-S${word}`) !== "";
      check(`${what}: the repository never held the text as it is`, started && !shows(secret) && shows("filter=git-crypt"), { started });
    };
    for (const setting of filters(KEYS.key)) {
      other.git(...setting);
      if (byGit) {
        vault.git(...setting);
      }
    }
    await other.write(".gitattributes", "s-*.md filter=git-crypt merge=git-crypt diff=git-crypt\n");
    await other.write("s-note.md", text);
    sent();
    if (!byGit) {
      const without = await sync();
      check("without a key an encrypted note is left out, and the rest comes", without?.locked.join() === "s-note.md" && !existsSync(path.join(vault.dir, "s-note.md")) && without.downloaded.includes(".gitattributes"), without);
      await page.run(`app.secretStorage.setSecret("e2e-key", ${JSON.stringify(KEYS.key)}); plugin.config.sealSecret = "e2e-key"; plugin.saveSettings();`);
    }
    const came = await sync();
    check("an encrypted note comes as it is", came?.locked.length === 0 && onDisk("s-note.md") === text, { came, wrong: await page.run("return window.wrong.splice(0);") });

    await openNote("s-note.md");
    await cursorAtEnd();
    await page.type("typed here");
    await vault.write("s-new.md", `${secret} of the vault\n`);
    await other.write("s-note.md", text.replace("one", "ONE"));
    sent();
    await sleep(500);
    const merged = await sync();
    other.git("pull", "-q", "origin", "main");
    const both = `${text.replace("one", "ONE")}typed here`;
    check("what both sides changed in it is put together", merged?.conflicts.length === 0 && onDisk("s-note.md") === both && (await other.read("s-note.md")) === both && (await other.read("s-new.md")) === `${secret} of the vault\n`, { merged, here: onDisk("s-note.md") });
    tight("both ways");

    await vault.write("s-note.md", text.replace("two", "my two"));
    await sleep(700);
    const shownDiff = await page.run<string>(`
      await plugin.look();
      const change = plugin.changes.find((c) => c.path === "s-note.md");
      await plugin.openDiff(change);
      for (let i = 0; i < 100 && !document.querySelector(".piecemeal-git-diff")?.textContent.includes("my two"); i++) await sleep(50);
      const said = document.querySelector(".piecemeal-git-diff")?.textContent ?? "";
      window.closeDialogs();
      return said;`);
    check("it is compared by its text", shownDiff.includes(`two ${secret}`) && shownDiff.includes("my two") && !shownDiff.includes("GITCRYPT"), shownDiff.slice(0, 300));
    await page.run(`await plugin.revert(plugin.changes.filter((c) => c.path === "s-note.md"), false);`);
    check("and taken back", onDisk("s-note.md") === both, onDisk("s-note.md"));

    await other.write("s-note.md", both.replace("two", "their two"));
    sent();
    await vault.write("s-note.md", both.replace("two", "my two"));
    await sleep(700);
    const stopped = await sync();
    await page.run(`await plugin.settle("s-note.md", "theirs"); for (let i = 0; i < 200 && (plugin.conflicts.length > 0 || plugin.running); i++) await sleep(50);`);
    await sync();
    check("the sync stops where both changed the same line, and takes what is chosen", stopped?.conflicts.join() === "s-note.md" && onDisk("s-note.md") === both.replace("two", "their two"), { stopped, here: onDisk("s-note.md") });
    tight("settled");

    // The clones that the other parts make have no key
    for (const file of ["s-note.md", "s-new.md", ".gitattributes"]) {
      await vault.fs.remove(file);
    }
    await sleep(700);
    await sync();
    other.git("pull", "-q", "origin", "main");
    await agree("sealed");
  },
  async revert() {
    await vault.write("b.md", "all other\n");
    await vault.write("made.md", "made\n");
    await vault.fs.remove("still.md");
    await sleep(700);
    const changes = await page.run<string[]>(`await plugin.look(); const all = plugin.changes ?? []; await plugin.revert(all, false); return all.map((c) => c.kind + ":" + c.path);`);
    check("changes are taken back", changes.join() === "changed:b.md,new:made.md,removed:still.md" && onDisk("b.md") === LINES && !existsSync(path.join(vault.dir, "made.md")) && onDisk("still.md") === "still\n", changes);
    await sync();
    await agree("revert");
  },
  async staged() {
    if (!byGit) {
      return;
    }
    await vault.write("s1.md", "staged\n");
    await vault.write("s2.md", "not staged\n");
    vault.git("add", "s1.md");
    const result = await sync();
    check("what is staged goes as a commit of its own, after a question", result?.uploaded.length === 2 && vault.git("show", "--name-only", "--format=", "HEAD~1") === "s1.md", { result, log: vault.git("log", "--oneline", "-4") });
    await agree("staged");
  },
  async diff() {
    const line = (i: number): string => `line ${i} ${"x".repeat(i % 60)}\n`;
    const text = Array.from({ length: 400_000 }, (_, i) => line(i)).join("");
    await vault.write("long.md", text);
    await sleep(1000);
    await sync();
    await vault.write("long.md", text.replace(line(1000), "changed early\n").replace(line(390_000), "changed late\n"));
    await sleep(1000);
    const { result, ms, busy } = await timed(() =>
      page.run<string>(`
        await plugin.look();
        plugin.openDiff(plugin.changes.find((c) => c.path === "long.md"));
        // The rows are drawn as they come into sight
        for (let i = 0; i < 600 && !document.querySelector(".piecemeal-git-diff")?.textContent.includes("changed late"); i++) await sleep(50);
        // Not innerText: that leaves out what is drawn a moment later
        const said = document.querySelector(".piecemeal-git-diff")?.textContent ?? "";
        window.closeDialogs();
        return said;`),
    );
    check(`a text of ${Math.round(text.length / MB)} MB is compared in ${ms} ms, with the app held up for ${busy} ms at most`, result.includes("changed early") && result.includes("changed late") && busy < 1000, { result: result.slice(0, 300), busy });
    await sync();
    await agree("long text");
    other.git("pull", "-q", "origin", "main");
  },
  async large() {
    const sizes = [21, 60, 99, 130];
    for (const size of sizes) {
      writeFileSync(path.join(vault.dir, `large ${size}.bin`), randomBytes(size * MB));
    }
    await sleep(1500);
    const up = await timed(sync);
    check(`files of ${sizes.join(", ")} MB are sent in ${up.ms} ms, with the app held up for ${up.busy} ms at most`, up.result?.uploaded.length === sizes.length && up.busy < 1500, { ...up });
    other.git("pull", "-q", "origin", "main");
    writeFileSync(path.join(other.dir, "large 60.bin"), randomBytes(61 * MB));
    writeFileSync(path.join(other.dir, "large in.bin"), randomBytes(130 * MB));
    await other.fs.remove("large 21.bin");
    sent();
    const down = await timed(sync);
    check(`and 191 MB are taken in ${down.ms} ms, with the app held up for ${down.busy} ms at most`, down.result?.downloaded.length === 2 && !existsSync(path.join(vault.dir, "large 21.bin")) && down.busy < 1500, { ...down });
    await agree("large");
  },
  /** Links to what is outside of the vault, which the app itself follows */
  async links() {
    if (!canLink) {
      console.log("skip links: this computer lets nobody without the right to it make one");
      return;
    }
    const out = path.join(work, "outside");
    const secret = "not for anybody else\n";
    mkdirSync(path.join(out, "deep"), { recursive: true });
    writeFileSync(path.join(out, "secret.md"), secret);
    writeFileSync(path.join(out, "deep/inner.md"), secret);
    const at = (who: Computer, file: string): string => path.join(who.dir, file);
    /** Nothing outside of the vault was written, taken away or sent. */
    const untouched = (what: string): void => {
      const names = readdirSync(out, { recursive: true }).map(String).sort();
      const held = ["secret.md", "deep/inner.md"].map((file) => (existsSync(path.join(out, file)) ? readFileSync(path.join(out, file), "utf8") : null));
      let isSent = true;
      try {
        server.git("remote.git", "cat-file", "-e", other.git("hash-object", path.join(out, "secret.md")));
      } catch {
        isSent = false;
      }
      check(`${what}: what is outside of the vault is as it was, and was not sent`, names.length === 3 && held.every((text) => text === secret) && !isSent, { names, held });
    };
    const there = (file: string): string => server.git("remote.git", "ls-tree", "main", "--", file).split(/\s/)[0];
    const points = (file: string): string | null => (lstatSync(at(vault, file), { throwIfNoEntry: false })?.isSymbolicLink() === true ? readlinkSync(at(vault, file)) : null);

    // As it was left by a version that sent what a link leads to
    await vault.write("old.md", "a copy\n");
    await vault.write("old/secret.md", "a copy\n");
    await vault.write("plain/note.md", LINES);
    await sleep(700);
    await sync();
    other.git("pull", "-q", "origin", "main");
    rmSync(at(vault, "old.md"));
    rmSync(at(vault, "old"), { recursive: true });
    symlinkSync(path.join(out, "secret.md"), at(vault, "old.md"));
    symlinkSync(out, at(vault, "old"));
    symlinkSync(path.join(out, "secret.md"), at(vault, "file link.md"));
    symlinkSync(out, at(vault, "folder link"));
    symlinkSync("nowhere", at(vault, "plain/broken"));
    symlinkSync("itself", at(vault, "itself"));
    symlinkSync("..", at(vault, "plain/around"));
    await sleep(2000);
    const asked = await page.run<string>(`
      let done = false;
      const going = plugin.sync().finally(() => { done = true; });
      let title = "";
      while (!done) {
        const modal = document.querySelector(".piecemeal-git-modal");
        const button = [...(modal?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Not now");
        if (button) { title = modal.innerText; button.click(); }
        await sleep(30);
      }
      await going;
      return title;`);
    check("links in the place of files are asked about first", asked.includes("Links take the place of files") && there("old.md") === "100644", asked);
    await sync();
    const links = ["old.md", "old", "file link.md", "folder link", "plain/broken", "itself", "plain/around"];
    check("every link is sent as a link", links.every((file) => there(file) === "120000"), links.map(there));
    await agree("links");
    untouched("links");

    // The other side changes them: into files, a folder with files, and gone
    other.git("pull", "-q", "origin", "main");
    for (const file of ["file link.md", "folder link", "itself"]) {
      rmSync(at(other, file));
    }
    await other.write("file link.md", "a file\n");
    await other.write("folder link/secret.md", "theirs\n");
    rmSync(at(other, "plain/note.md"));
    symlinkSync(path.join(out, "secret.md"), at(other, "plain/note.md"));
    sent();
    await sync();
    check("files and folders come in the place of links, and links in theirs", points("file link.md") === null && points("folder link") === null && points("plain/note.md") !== null && points("itself") === null);
    await agree("links changed there");
    untouched("links changed there");

    // Taken back, and compared
    renameSync(at(vault, "old"), at(vault, "other name"));
    rmSync(at(vault, "plain/note.md"));
    symlinkSync("elsewhere", at(vault, "plain/note.md"));
    rmSync(at(vault, "file link.md"));
    symlinkSync(path.join(out, "secret.md"), at(vault, "file link.md"));
    await sleep(1500);
    const shownDiff = await page.run<string>(`
      await plugin.look();
      await plugin.openDiff(plugin.changes.find((c) => c.path === "plain/note.md"));
      for (let i = 0; i < 100 && !document.querySelector(".piecemeal-git-diff")?.textContent.includes("elsewhere"); i++) await sleep(50);
      const modal = document.querySelector(".piecemeal-git-diff-modal");
      const said = modal.textContent + "|" + [...modal.querySelectorAll("button")].map((b) => b.textContent).join("|");
      return said;`);
    await page.screenshot(path.join(work, "link.png"));
    await page.run(`window.closeDialogs();`);
    check("a link is compared by where it points", shownDiff.includes("elsewhere") && shownDiff.includes("where it points") && !shownDiff.includes("not for anybody") && !shownDiff.includes("Save"), shownDiff);
    await page.run(`await plugin.revert(plugin.changes, false);`);
    check("changes of links are taken back", points("old") === out && points("other name") === null && points("plain/note.md") !== "elsewhere" && onDisk("file link.md") === "a file\n");
    untouched("links taken back");

    // Changed on both sides
    other.git("pull", "-q", "origin", "main");
    rmSync(at(other, "old.md"));
    symlinkSync("theirs", at(other, "old.md"));
    await other.write("file link.md", "changed there\n");
    sent();
    rmSync(at(vault, "old.md"));
    symlinkSync("mine", at(vault, "old.md"));
    rmSync(at(vault, "file link.md"));
    symlinkSync(path.join(out, "secret.md"), at(vault, "file link.md"));
    await sleep(1500);
    const stopped = await sync();
    check("the sync stops at links that both changed", stopped?.conflicts.join() === "file link.md,old.md" && points("old.md") === "mine", stopped);
    await page.run(`
      await plugin.settle("old.md", "theirs");
      await plugin.settle("file link.md", "theirs");
      for (let i = 0; i < 200 && (plugin.conflicts.length > 0 || plugin.running); i++) await sleep(50);`);
    await sync();
    check("and takes the version that was chosen", points("old.md") === "theirs" && points("file link.md") === null && onDisk("file link.md") === "changed there\n");
    await agree("links settled");
    untouched("links settled");
    other.git("pull", "-q", "origin", "main");
  },
  /** The same folder in two windows, by two paths: the app takes it for two vaults */
  async windows() {
    const link = path.join(work, "the same vault");
    symlinkSync(vault.dir, link, "junction");
    await sync();
    const second = await openWindow(page, link, Number(port));
    if (!byGit) {
      await second.run(`plugin.config = ${JSON.stringify(await page.run("return plugin.config;"))}; plugin.saveSettings();`);
    }
    const both: [string, Page][] = [["one", page], ["two", second]];
    const at = await Promise.all(both.map(([, window]) => window.run<string>("return app.vault.adapter.getBasePath() + app.appId;")));
    check("the folder is open in two windows, as two vaults", at[0] !== at[1], at);
    /** Both sync at the same moment. What went wrong in either is said. */
    const together = async (): Promise<string[]> => {
      const said = await Promise.all(both.map(([, window]) => window.run<string | null>(`return (await plugin.sync()) === null ? plugin.last?.text ?? "nothing" : null;`)));
      return said.filter((text) => text !== null);
    };
    const wrong: string[] = [];
    const lines: string[] = [];
    await vault.write("shared.md", "top\n1\n2\n3\nend\n");
    await sleep(500);
    wrong.push(...(await together()));
    for (let i = 0; i < 12; i++) {
      other.git("pull", "-q", "origin", "main");
      await other.write(`from other ${i}.md`, `there ${i}\n`);
      await other.write("shared.md", (await other.read("shared.md"))!.replace("top\n", `top\nthere ${i}\n`));
      if (i > 2) {
        await other.fs.remove(`from vault ${i - 3}.md`);
      }
      sent();
      await vault.write(`from vault ${i}.md`, `here ${i}\n`);
      writeFileSync(path.join(vault.dir, "shared.md"), onDisk("shared.md").replace("end\n", `here ${i}\nend\n`));
      lines.push(`there ${i}`, `here ${i}`);
      await sleep(i % 3 === 0 ? 400 : 0);
      wrong.push(...(await together()));
    }
    wrong.push(...(await together()));
    const text = onDisk("shared.md");
    check("two windows that sync at the same moment do not get into the way of each other", wrong.length === 0, wrong);
    check("and lose nothing", lines.every((line) => text.includes(`${line}\n`)) && existsSync(path.join(vault.dir, "from other 11.md")) && existsSync(path.join(vault.dir, "from vault 11.md")) && !existsSync(path.join(vault.dir, "from vault 3.md")), text);
    await agree("two windows");

    // Somebody types in one of them while the other one takes what is new of that note
    other.git("pull", "-q", "origin", "main");
    await openNote("shared.md");
    await cursorAtEnd();
    const words: string[] = [];
    for (let i = 0; i < 10; i++) {
      await other.write("shared.md", (await other.read("shared.md"))!.replace("top\n", `top\nagain ${i}\n`));
      sent();
      words.push(`t${i}`);
      const [said] = await Promise.all([second.run<string | null>(`return (await plugin.sync()) === null ? plugin.last?.text ?? "nothing" : null;`), sleep(i * 60).then(() => page.type(`t${i} `))]);
      if (said !== null) {
        wrong.push(said);
      }
      other.git("pull", "-q", "origin", "main");
    }
    await sleep(3500);
    await together();
    const typed = onDisk("shared.md");
    check("nor what is typed in one of them while the other one syncs", wrong.length === 0 && words.every((word) => typed.includes(word)) && typed.includes("again 9"), { wrong, typed });
    await agree("typed in one of two windows");

    // A window that waits for a person is at work, and one that is closed is not
    const held = page.run(`await (await plugin.windows).inTurn(() => new Promise(() => undefined));`).catch(() => undefined);
    const waited = await second.run<string>(`await plugin.sync(); return plugin.last.text;`);
    check("a window that is at work for long is told of", waited.includes("Another window"), waited);
    await page.run(`require("electron").remote.getCurrentWindow().reload();`).catch(() => undefined);
    await held;
    const after = await second.run<string | null>(`await sleep(1000); return (await plugin.sync()) === null ? plugin.last.text : null;`);
    check("and is not waited for once it is gone", after === null, after);
  },
  /** How large a file can be, one after the other: only where it is asked for */
  async huge() {
    for (const size of (process.env["HUGE"] ?? "300,500,1000").split(",").map(Number)) {
      const name = `huge ${size}.bin`;
      const data = Buffer.alloc(size * MB, randomBytes(MB));
      data.write(`${size}`);
      writeFileSync(path.join(vault.dir, name), data);
      await sleep(1000);
      const up = await timed(sync);
      const memory = await page.run<number>(`return Math.round((await process.getProcessMemoryInfo()).private / 1024);`);
      check(`${size} MB sent in ${up.ms} ms, held up for ${up.busy} ms, ${memory} MB of memory afterwards`, up.result?.uploaded.length === 1, { ...up, wrong: await page.run("return window.wrong.splice(0);") });
      other.git("pull", "-q", "origin", "main");
      data.write(`changed ${size}`);
      writeFileSync(path.join(other.dir, name), data);
      sent();
      const down = await timed(sync);
      check(`${size} MB taken in ${down.ms} ms, held up for ${down.busy} ms`, down.result?.downloaded.length === 1 && readFileSync(path.join(vault.dir, name)).equals(data), { ...down, wrong: await page.run("return window.wrong.splice(0);") });
    }
  },
};

try {
  if (!byGit) {
    await page.run(`plugin.config.url = ${JSON.stringify(url)}; plugin.config.trimNotes = false; plugin.saveSettings();`);
  }
  for (const [name, part] of Object.entries(PARTS)) {
    if (parts.length > 0 ? parts.includes(name) : name !== "huge") {
      const start = performance.now();
      try {
        await part();
      } catch (error) {
        check(name, false, error instanceof Error ? error.stack : error);
      }
      console.log(`     ${name}: ${Math.round(performance.now() - start)} ms`);
    }
  }
} finally {
  stop();
  await server.stop();
}
console.log(failed === 0 ? "all ok" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
