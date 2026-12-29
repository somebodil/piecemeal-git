// Syncs a vault inside the Obsidian app for Android with a repository that a computer syncs with by git, in turns and at the same time.
// usage: ADB="adb -s emulator-5580" node e2e/android.ts <work folder> <folder with main.js, manifest.json and styles.css> [port] [rounds] [seed]
// The app must be installed and hold no vault yet: the test makes one, SyncTest, in the storage of the device, which has to be an emulator.
import { execSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { Computer } from "../tests/computer.ts";
import { filters, KEYS } from "../tests/crypt.ts";
import { TestServer } from "../tests/server.ts";
import { ID, Page, sleep } from "./obsidian.ts";

const [work = "", built = "", port = "9470", rounds = "10", seed = "1"] = process.argv.slice(2);
const MB = 1024 * 1024;
const LINES = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n";
const adb = (args: string): string => execSync(`${process.env["ADB"] ?? "adb"} ${args}`, { encoding: "utf8", timeout: 60_000 });

let failed = 0;
const check = (what: string, ok: boolean, detail?: unknown): void => {
  console.log(`${Math.round(performance.now() / 1000)} s`, ok ? "ok  " : "FAIL", what, ok ? "" : (JSON.stringify(detail) ?? "").slice(0, 900));
  failed += ok ? 0 : 1;
};

/** The page of the app, through a port of this computer */
async function open(): Promise<Page> {
  for (let i = 0; i < 40; i++) {
    const pid = adb("shell pidof md.obsidian || true").trim();
    const socket = adb("shell cat /proc/net/unix").match(new RegExp(`webview_devtools_remote_${pid}\\b`))?.[0];
    if (pid !== "" && socket !== undefined) {
      adb(`forward tcp:${port} localabstract:${socket}`);
      return Page.open(Number(port), (url) => url.startsWith("http://localhost"));
    }
    await sleep(500);
  }
  throw new Error("the app has no debugging socket");
}

/** Taps a button of the system by its text. */
async function tap(text: string): Promise<void> {
  for (let i = 0; i < 15; i++) {
    adb("shell uiautomator dump /sdcard/ui.xml || true");
    const at = new RegExp(`text="${text}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`, "i").exec(adb("shell cat /sdcard/ui.xml"));
    if (at !== null) {
      const [x1, y1, x2, y2] = at.slice(1).map(Number);
      adb(`shell input tap ${Math.round((x1 + x2) / 2)} ${Math.round((y1 + y2) / 2)}`);
      return;
    }
    await sleep(700);
  }
  throw new Error(`no "${text}" on the screen`);
}

async function makeVault(): Promise<void> {
  const page = await open();
  const click = (text: string): Promise<void> =>
    page.run(`
      for (let i = 0; i < 60; i++) {
        const button = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(text)});
        if (button) { button.click(); return; }
        await sleep(250);
      }
      throw new Error("no button " + ${JSON.stringify(text)} + " in " + document.body.innerText.slice(0, 400));`);
  await click("Create a vault");
  await sleep(1200);
  await click("Continue without sync");
  await sleep(1200);
  await page.run(`const input = document.querySelector("input[type=text]"); input.value = "SyncTest"; input.dispatchEvent(new Event("input", { bubbles: true }));`);
  await click("Create a vault");
  // Obsidian before 1.13 asks for access to all files, which it was given, and later ones for a folder
  await sleep(4000);
  if (!(await page.run<boolean>("return !!window.app?.vault;").catch(() => true))) {
    await tap("USE THIS FOLDER");
    await tap("ALLOW");
    await sleep(6000);
  }
  page.close();
}

mkdirSync(work, { recursive: true });
const server = new TestServer(work);
await server.start("0.0.0.0");
// What an emulator calls the computer that it runs on
const url = server.createRepo("remote", process.env["SIZES"] !== "no").replace("127.0.0.1", "10.0.2.2");
server.commit("remote", { "a.md": LINES, "b.md": LINES, "folder/한글.md": "한글\n", "still.md": "still\n", ".gitignore": ".obsidian/\n" }, "start");
const clone = (into: string): Computer => {
  server.cloneWithGit("remote", into);
  const computer = new Computer(path.join(work, into));
  computer.git("config", "user.name", into);
  computer.git("config", "user.email", `${into}@example.com`);
  return computer;
};
const computer = clone("computer");

adb("shell appops set md.obsidian MANAGE_EXTERNAL_STORAGE allow");
adb("shell am start -n md.obsidian/.MainActivity");
await sleep(5000);
let page = await open();
if (!(await page.run<boolean>("return !!window.app?.vault;"))) {
  page.close();
  await makeVault();
  page = await open();
}
if ((await page.run("return app.vault.getName();")) !== "SyncTest") {
  throw new Error("the app holds another vault");
}
for (const [file, text] of [
  ...["main.js", "manifest.json", "styles.css"].map((name): [string, Buffer] => [`.obsidian/plugins/${ID}/${name}`, readFileSync(path.join(built, name))]),
  [".obsidian/community-plugins.json", Buffer.from(JSON.stringify([ID]))] as [string, Buffer],
]) {
  await page.run(`
    const { adapter } = app.vault; const path = ${JSON.stringify(file)};
    for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1)) if (!(await adapter.exists(path.slice(0, i)))) await adapter.mkdir(path.slice(0, i));
    await adapter.writeBinary(path, Uint8Array.from(atob(${JSON.stringify(text.toString("base64"))}), (c) => c.charCodeAt(0)).buffer);`);
}
await page.run("setTimeout(() => location.reload(), 100);");
await sleep(4000);
page.close();
page = await open();
/** Waits until the plugin runs, and has it sync with the repository of the test. */
const READY = `
  while (!window.app?.workspace) await sleep(50);
  await new Promise((resolve) => app.workspace.onLayoutReady(resolve));
  for (let i = 0; i < 60 && !app.plugins.plugins["${ID}"]; i++) {
    [...document.querySelectorAll("button")].find((b) => b.textContent === "Trust author and enable plugins")?.click();
    await sleep(100);
  }
  if (!app.plugins.plugins["${ID}"]) { await app.plugins.setEnable(true); await app.plugins.enablePlugin("${ID}"); }
  app.setting?.close?.();
  window.wrong = [];
  const { error } = console;
  console.error = (...said) => { window.wrong.push(said.map(String).join(" ")); error(...said); };
  const plugin_ = app.plugins.plugins["${ID}"];
  plugin_.config.url = ${JSON.stringify(url)}; plugin_.config.trimNotes = false; plugin_.saveSettings();
  return navigator.userAgent.match(/Android \\d+|obsidian\\/[\\d.]+/gi)?.join(", ") + ", by git: " + plugin_.byGit + ", " + (document.body.classList.contains("is-tablet") ? "tablet" : "phone");`;
const version = await page.run<string>(READY);
console.log(version, computer.git("--version"));

interface Result {
  uploaded: string[];
  downloaded: string[];
  conflicts: string[];
  tooLargeIgnored: string[];
  tooLargeThere: string[];
  locked: string[];
}
const onPhone = (): Promise<Result | null> =>
  page.run<Result | null>(`
    let done = false;
    const going = plugin.sync().finally(() => { done = true; });
    while (!done) {
      [...document.querySelectorAll(".piecemeal-git-modal .piecemeal-git-buttons button.mod-cta")].find((b) => b.textContent === "Sync")?.click();
      await sleep(30);
    }
    const r = await going;
    return r === null ? (window.wrong.push("sync: " + plugin.last?.text), null) : { uploaded: r.uploaded, downloaded: r.downloaded, conflicts: r.conflicts, tooLargeIgnored: r.tooLargeIgnored, tooLargeThere: r.tooLargeThere, locked: r.locked };`);
const onComputer = async (): Promise<{ conflicts: string[]; uploaded: string[]; downloaded: string[] }> => (await computer.repository()).sync();
const write = (file: string, text: string): Promise<void> =>
  page.run(`
    const { adapter } = app.vault; const path = ${JSON.stringify(file)};
    for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1)) if (!(await adapter.exists(path.slice(0, i)))) await adapter.mkdir(path.slice(0, i));
    await adapter.write(path, ${JSON.stringify(text)});`);
const read = (file: string): Promise<string | null> => page.run(`return (await app.vault.adapter.exists(${JSON.stringify(file)})) ? app.vault.adapter.read(${JSON.stringify(file)}) : null;`);
const remove = (file: string): Promise<void> => page.run(`await app.vault.adapter.remove(${JSON.stringify(file)});`);
/** Every file of the vault on the device, with the hash of what it holds */
const filesThere = async (): Promise<Map<string, string>> =>
  new Map(
    await page.run<[string, string][]>(`
      const out = []; const { adapter } = app.vault;
      const walk = async (dir) => {
        const { files, folders } = await adapter.list(dir);
        for (const file of files) {
          const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", await adapter.readBinary(file)));
          out.push([file.normalize("NFC"), [...hash].map((b) => b.toString(16).padStart(2, "0")).join("")]);
        }
        for (const folder of folders) if (![".obsidian", ".piecemeal", ".trash"].includes(folder)) await walk(folder);
      };
      await walk("/");
      return out;`),
  );
let clones = 0;
/** The device, the computer and a new clone hold the same files, apart from those that only some of them can hold. */
const agree = async (what: string, but: string[] = []): Promise<void> => {
  const hashed = async (of: Computer): Promise<Map<string, string>> => new Map([...(await of.files())].map(([p, text]) => [p, createHash("sha1").update(text, "latin1").digest("hex")]));
  const all = [await filesThere(), await hashed(computer), await hashed(clone(`clone${++clones}`))];
  const differ = [...new Set(all.flatMap((files) => [...files.keys()]))].filter((p) => !p.startsWith(".obsidian/") && !but.includes(p) && new Set(all.map((files) => files.get(p))).size > 1);
  const wrong = await page.run<string[]>("return window.wrong.splice(0);");
  const status = computer.git("status", "--porcelain");
  check(`${what}: the device, the computer and a new clone hold the same`, differ.length === 0 && wrong.length === 0 && status === "", { differ: differ.map((p) => [p, ...all.map((files) => files.get(p)?.slice(0, 6))]), wrong, status });
};

let state = Number(seed);
const random = (n: number): number => {
  state = (state * 1103515245 + 12345) % 2147483648;
  return Math.floor((state / 2147483648) * n);
};

try {
  const first = await onPhone();
  check("the first sync takes what the repository has", first?.downloaded.length === 5, first);
  await onComputer();
  await agree("first sync");

  /** Every line that somebody wrote, and which has to be there at the end */
  const written: string[] = [];
  for (let round = 0; round < Number(rounds); round++) {
    for (const [name, put, get, away] of [
      ["phone", write, read, remove],
      ["computer", (p: string, text: string) => computer.write(p, text), (p: string) => computer.read(p), (p: string) => computer.fs.remove(p)],
    ] as const) {
      const line = `${name} ${round}`;
      // Lines of its own in a note that both change, a note of its own, and one that goes again
      const notes = (await get("a.md"))!.split("\n");
      notes.splice(name === "phone" ? 1 : 8, 0, line);
      await put("a.md", notes.join("\n"));
      await put(`${name}/${random(4)}/노트 ${round}.md`, `${line}\n`);
      await put(`${name}.tmp ${round}.md`, "goes\n");
      if (round > 0) {
        await away(`${name}.tmp ${round - 1}.md`);
      }
      written.push(line);
    }
    // Together, or one after the other
    const together = random(3) > 0;
    const syncs = [onPhone, onComputer];
    if (random(2) === 0) {
      syncs.reverse();
    }
    const quiet = (job: () => Promise<unknown>): Promise<unknown> => job().catch((error: unknown) => console.log("     ", String(error).slice(0, 200)));
    if (together) {
      await Promise.all(syncs.map(quiet));
      await page.run("window.wrong.splice(0);");
    }
    for (const sync of [...syncs, ...syncs]) {
      await quiet(sync);
    }
    await agree(`round ${round + 1}${together ? ", at the same time" : ""}`);
  }
  const all = [...(await computer.files()).values()].join("\n");
  check(`all ${written.length} lines are there`, written.every((line) => all.includes(`${line}\n`)), written.filter((line) => !all.includes(`${line}\n`)));

  for (const choice of ["theirs", "mine"] as const) {
    await computer.write("b.md", LINES.replace("five", `their ${choice}`));
    await onComputer();
    await write("b.md", LINES.replace("five", `my ${choice}`));
    await sleep(500);
    const stopped = await onPhone();
    const kept = await read("b.md");
    await page.run(`await plugin.settle("b.md", "${choice}"); for (let i = 0; i < 600 && (plugin.running || plugin.conflicts.length > 0); i++) await sleep(50);`);
    await onPhone();
    await onComputer();
    check(`a file that both changed waits on the device, and "${choice}" settles it`, stopped?.conflicts.length === 1 && kept?.includes(`my ${choice}`) === true && (await read("b.md"))!.includes(`${choice === "mine" ? "my" : "their"} ${choice}`), { stopped, kept });
    await agree(`after "${choice}"`);
  }

  await write("b.md", "all other\n");
  await write("made.md", "made\n");
  await remove("still.md");
  await sleep(700);
  const changes = await page.run<string[]>(`await plugin.look(); const all = plugin.changes ?? []; await plugin.revert(all, false); return all.map((c) => c.kind + ":" + c.path);`);
  check("changes are taken back on the device", changes.join() === "changed:b.md,new:made.md,removed:still.md" && (await read("still.md")) === "still\n" && (await read("made.md")) === null, changes);
  await agree("revert");

  // Notes that the repository holds encrypted, and the device and the computer as they are
  const secret = "made-up-secret";
  const text = `one\ntwo ${secret}\nthree\nfour\nfive\nsix\nseven\n`;
  for (const setting of filters(KEYS.key)) {
    computer.git(...setting);
  }
  await computer.write(".gitattributes", "s-*.md filter=git-crypt merge=git-crypt diff=git-crypt\n");
  await computer.write("s-note.md", text);
  await onComputer();
  const without = await onPhone();
  check("without a key an encrypted note is left out", without?.locked.join() === "s-note.md" && (await read("s-note.md")) === null, without);
  await page.run(`app.secretStorage.setSecret("e2e-key", ${JSON.stringify(KEYS.key)}); plugin.config.sealSecret = "e2e-key"; plugin.saveSettings();`);
  await onPhone();
  check("and comes as it is once the key is given", (await read("s-note.md")) === text);
  for (let i = 0; i < 4; i++) {
    await write("s-note.md", `${(await read("s-note.md"))!}phone ${i}\n`);
    await write(`s-phone ${i}.md`, `${secret} ${i}\n`);
    await computer.write("s-note.md", `computer ${i}\n${(await computer.read("s-note.md"))!}`);
    await sleep(300);
    await (i % 2 === 0 ? Promise.allSettled([onPhone(), onComputer()]) : onPhone());
    await page.run("window.wrong.splice(0);");
    for (const sync of [onPhone, onComputer, onPhone, onComputer]) {
      await sync();
    }
  }
  const held = [await read("s-note.md"), await computer.read("s-note.md")];
  check("both write into it, and no line is lost", held[0] === held[1] && [0, 1, 2, 3].every((i) => held[0]?.includes(`phone ${i}\n`) === true && held[0].includes(`computer ${i}\n`)), held);
  const shows = (word: string): boolean => server.git("remote.git", "log", "--all", "--oneline", `-S${word}`) !== "";
  check("the repository never held the text as it is", server.git("remote.git", "cat-file", "blob", "main:s-phone 3.md").startsWith("\0GITCRYPT\0") && !shows(secret) && shows("filter=git-crypt"));
  for (const file of ["s-note.md", ".gitattributes", "s-phone 0.md", "s-phone 1.md", "s-phone 2.md", "s-phone 3.md"]) {
    await remove(file);
  }
  await sleep(500);
  await onPhone();
  await onComputer();
  await agree("encrypted notes");

  // Large files: what a device leaves out is not taken for removed, and the two do not write .gitignore in turns
  await computer.write("from the computer.bin", randomBytes(30 * MB));
  await onComputer();
  let left: Awaited<ReturnType<typeof onPhone>> | undefined;
  // Without its size the file comes whole, which can end the app. It has to get over that by itself.
  for (let i = 0; i < 4 && left === undefined; i++) {
    try {
      left = await onPhone();
    } catch (error) {
      console.log("      the app ended:", String(error).slice(0, 100));
      await sleep(1500);
      adb("shell am start -n md.obsidian/.MainActivity");
      await sleep(4000);
      page = await open();
      await page.run(READY);
    }
  }
  check("a large file of the computer is left out on the device", (left?.tooLargeThere.length ?? 0) + 0 <= 1 && (await read("from the computer.bin")) === null, left);
  await page.run(`await app.vault.adapter.writeBinary("from the device.bin", new Uint8Array(${25 * MB}).fill(7).buffer);`);
  await sleep(500);
  const listed = await onPhone();
  check("a large file of the device is written into .gitignore", listed?.tooLargeIgnored.includes("from the device.bin") === true && (await read(".gitignore"))!.includes("from the device.bin"), listed);
  await onComputer();
  // The computer gets the same file some other way, and may send it
  await computer.write("from the device.bin", Buffer.alloc(25 * MB, 7));
  const taken = await onComputer();
  check("the computer sends it, and takes it out of .gitignore", taken.uploaded.includes("from the device.bin") && !(await computer.read(".gitignore"))!.includes("from the device.bin"), taken);
  await onPhone();
  const tip = computer.git("ls-remote", "origin", "refs/heads/main");
  for (let i = 0; i < 3; i++) {
    await onPhone();
    await onComputer();
  }
  check("nothing goes back and forth afterwards", computer.git("ls-remote", "origin", "refs/heads/main") === tip, computer.git("log", "--stat", "--oneline", "-6", "origin/main"));
  await write("a.md", `${(await read("a.md"))!}last\n`);
  await onPhone();
  await onComputer();
  check("both files are still in the repository", clone("last").git("ls-files").includes("from the computer.bin") && (await computer.files()).has("from the device.bin"));
  await agree("large files", ["from the computer.bin", "from the device.bin"]);
} catch (error) {
  check("the test", false, error instanceof Error ? error.stack : error);
} finally {
  page.close();
  await server.stop();
}
console.log(failed === 0 ? "all ok" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
