// The desktop app of Obsidian for a test: a profile and a vault of its own, and a debugging port to ask it things.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";

export const ID = "piecemeal-git";
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isVault = (url: string): boolean => url.startsWith("app://obsidian.md/index.html");

/** The page of the app, behind the debugging port. */
export class Page {
  private readonly socket: WebSocket;
  private count = 0;
  private readonly waiting = new Map<number, (answer: { error?: unknown; result?: unknown }) => void>();

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.onmessage = (event: MessageEvent<string>): void => {
      const answer = JSON.parse(event.data) as { id?: number; error?: unknown; result?: unknown };
      if (answer.id !== undefined) {
        this.waiting.get(answer.id)?.(answer);
        this.waiting.delete(answer.id);
      }
    };
    socket.onclose = (): void => {
      // The app has ended, and will not answer
      this.waiting.forEach((answer) => answer({ error: "the app is gone" }));
      this.waiting.clear();
    };
  }

  /** @param isPage tells the page of the app from others by its address and its id */
  static async open(port: number, isPage: (url: string, id: string) => boolean = isVault): Promise<Page> {
    for (let i = 0; i < 240; i++) {
      try {
        const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; url: string; id: string; webSocketDebuggerUrl?: string }[];
        const target = list.find(({ type, url, id }) => type === "page" && isPage(url, id))?.webSocketDebuggerUrl;
        if (target !== undefined) {
          const socket = new WebSocket(target);
          await new Promise((resolve, reject) => {
            socket.onopen = resolve;
            socket.onerror = (): void => reject(new Error("no connection"));
          });
          return new Page(socket);
        }
      } catch {
        // Not yet
      }
      await sleep(250);
    }
    throw new Error("Obsidian did not open the vault");
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = ++this.count;
    const answer = await new Promise<{ error?: unknown; result?: unknown }>((resolve) => {
      this.waiting.set(id, resolve);
      this.socket.send(JSON.stringify({ id, method, params }));
    });
    if (answer.error !== undefined) {
      throw new Error(JSON.stringify(answer.error));
    }
    return answer.result;
  }

  /** Runs a body of an async function in the app, where `plugin` is this plugin, and gives what it returns. */
  async run<T>(body: string): Promise<T> {
    const { result, exceptionDetails } = (await this.send("Runtime.evaluate", {
      expression: `(async () => { const plugin = window.app?.plugins?.plugins?.["${ID}"]; const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); ${body} })()`,
      awaitPromise: true,
      returnByValue: true,
    })) as { result: { value: T }; exceptionDetails?: { exception?: { description?: string } } };
    if (exceptionDetails !== undefined) {
      throw new Error(exceptionDetails.exception?.description ?? JSON.stringify(exceptionDetails));
    }
    return result.value;
  }

  /** Types into what has the focus. */
  async type(text: string): Promise<void> {
    await this.send("Input.insertText", { text });
  }

  /** Takes a picture of the app, where that can be had. */
  async screenshot(file: string): Promise<void> {
    // On Windows a window that is out of the way draws nothing, and is waited for in vain
    const taken = await Promise.race([this.send("Page.captureScreenshot", { format: "png" }), sleep(4000)]);
    if (taken !== undefined) {
      writeFileSync(file, Buffer.from((taken as { data: string }).data, "base64"));
    }
  }

  close(): void {
    this.socket.close();
  }
}

/** Puts the plugin into a vault and turns it on there. */
export function install(vault: string, built: string): void {
  const dir = path.join(vault, ".obsidian/plugins", ID);
  mkdirSync(dir, { recursive: true });
  for (const file of ["main.js", "manifest.json", "styles.css"]) {
    copyFileSync(path.join(built, file), path.join(dir, file));
  }
  writeFileSync(path.join(vault, ".obsidian/community-plugins.json"), JSON.stringify([ID], null, 2));
  // The settings in the window of the vault, where the test sees them
  writeFileSync(path.join(vault, ".obsidian/app.json"), JSON.stringify({ settingsPopoutWindow: false }, null, 2));
}

/** Waits until the vault is open, says yes to trusting it, and gives the version of the app. */
async function ready(page: Page): Promise<string> {
  return page.run(`
    while (!window.app?.workspace) await sleep(50);
    await new Promise((resolve) => app.workspace.onLayoutReady(resolve));
    for (let i = 0; i < 100 && !app.plugins.plugins["${ID}"]; i++) {
      [...document.querySelectorAll(".modal-container button")].find((b) => b.textContent === "Trust author and enable plugins")?.click();
      await sleep(100);
    }
    if (!app.plugins.plugins["${ID}"]) { await app.plugins.setEnable(true); await app.plugins.enablePlugin("${ID}"); }
    // The button that closes a dialog, as versions of the app before and after 1.16 have it
    window.closeDialogs = () => document.querySelectorAll(".modal-container :is(.modal-close-button, .modal-header-button)").forEach((b) => b.click());
    window.closeDialogs();
    window.wrong = [];
    window.addEventListener("error", (e) => window.wrong.push(String(e.message)));
    window.addEventListener("unhandledrejection", (e) => window.wrong.push(String(e.reason)));
    const { error } = console;
    console.error = (...said) => { window.wrong.push(said.map(String).join(" ")); error(...said); };
    // How long the app was busy at most, so that nothing else happened in it
    window.busy = 0;
    let at = performance.now();
    setInterval(() => { const now = performance.now(); window.busy = Math.max(window.busy, now - at - 20); at = now; }, 20);
    return (await require("electron").ipcRenderer.sendSync("version")) + "";`);
}

/** Opens a vault in an Obsidian of its own, with the window out of the way. */
export async function openObsidian(program: string, vault: string, profile: string, port: number): Promise<{ page: Page; version: string; stop: () => void }> {
  mkdirSync(profile, { recursive: true });
  writeFileSync(path.join(profile, "obsidian.json"), JSON.stringify({ vaults: { e2e0000000000001: { path: vault, ts: Date.now(), open: true } }, updateDisabled: true }));
  const child: ChildProcess = spawn(
    program,
    [
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "--remote-allow-origins=*",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--use-mock-keychain",
      "--password-store=basic",
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    ],
    { stdio: "ignore", detached: true },
  );
  const stop = (): void => {
    try {
      if (process.platform === "win32") {
        execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        process.kill(-child.pid!, "SIGKILL");
      }
    } catch {
      // It has ended
    }
  };
  process.on("exit", stop);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.once(signal, () => process.exit(1));
  }
  let page = await Page.open(port);
  // It may load once more at the start
  await sleep(1500);
  page.close();
  page = await Page.open(port);
  await page.run(`while (!require("electron").remote) await sleep(20); require("electron").remote.getCurrentWindow().minimize();`);
  return { page, version: await ready(page), stop };
}

/** Opens a folder as one more vault, in a window of its own of the app that runs. The plugin has to be in it. */
export async function openWindow(page: Page, folder: string, port: number): Promise<Page> {
  const open = new Set(((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { id: string }[]).map(({ id }) => id));
  const said = await page.run(`return require("electron").ipcRenderer.sendSync("vault-open", ${JSON.stringify(folder)}, false);`);
  if (said !== true) {
    throw new Error(`Obsidian does not open ${folder}: ${String(said)}`);
  }
  const isNew = (url: string, id: string): boolean => isVault(url) && !open.has(id);
  (await Page.open(port, isNew)).close();
  await sleep(1500);
  const other = await Page.open(port, isNew);
  await other.run(`while (!require("electron").remote) await sleep(20); require("electron").remote.getCurrentWindow().minimize();`);
  await ready(other);
  return other;
}
