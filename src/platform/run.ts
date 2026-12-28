import type { spawn as Spawn } from "node:child_process";
import { concat, decode } from "../git/bytes.ts";
import { type Run } from "../git/own.ts";

/** How long what a program left running may keep its result open after it ended itself */
const LINGER_MS = 2000;
/** How long a program that is told to end has to clean up after itself, as git does with its locks */
const GRACE_MS = 5000;

/**
 * Runs programs of a computer in a folder.
 *
 * @param spawn the one of Node.js, which is not there on a phone
 * @param env the environment of the app
 * @param platform the computer, as Node.js calls it
 */
export function runner(spawn: typeof Spawn, cwd: string, env: Record<string, string | undefined>, platform: string): Run {
  // An app of a Mac is not told of the folders that a terminal looks for programs in
  const PATH = platform === "darwin" ? { PATH: `${env["PATH"] ?? ""}:/opt/homebrew/bin:/usr/local/bin` } : {};
  return ({ program, args, shell, input, env: more, enough, quiet, onSaid }) =>
    new Promise((resolve, reject) => {
      // One that may have to be ended leads a group of its own, so that what it started ends with it
      const group = quiet !== undefined && platform !== "win32";
      const options = { cwd, env: { ...env, ...PATH, ...more }, windowsHide: true, detached: group };
      const child =
        shell !== true
          ? spawn(program, args, options)
          : platform === "win32"
            ? spawn([program, ...args.map((arg) => `"${arg}"`)].join(" "), { ...options, shell: true })
            : spawn("/bin/sh", ["-c", `${program} "$@"`, program, ...args], options);
      const out: Uint8Array[] = [];
      const said: Uint8Array[] = [];
      let tooLong = false;
      let silence: ReturnType<typeof setTimeout> | undefined;
      let linger: ReturnType<typeof setTimeout> | undefined;
      let ended: { code: number | null } | null = null;
      const end = (signal: "SIGTERM" | "SIGKILL"): void => {
        if (child.pid === undefined) {
          return;
        }
        if (platform === "win32") {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }).on("error", () => undefined);
          return;
        }
        try {
          process.kill(-child.pid, signal);
        } catch {
          // Gone by now
        }
      };
      const done = (): void => {
        clearTimeout(silence);
        clearTimeout(linger);
        resolve({
          code: ended?.code ?? null,
          out: concat(out),
          // Of a line that was written over, as one that tells how far something is, only what stood there last
          said: decode(concat(said))
            .split("\n")
            .map((line) => line.trim().split("\r").at(-1)!.trim())
            .filter((line) => line !== "")
            .join(" "),
          tooLong,
        });
      };
      const heard = (): void => {
        if (ended !== null) {
          // What it left running may hold its result open for good, as a helper that keeps passwords in mind does
          clearTimeout(linger);
          linger = setTimeout(done, LINGER_MS);
        } else if (quiet !== undefined) {
          clearTimeout(silence);
          silence = setTimeout(() => {
            tooLong = true;
            end("SIGTERM");
            setTimeout(() => {
              if (ended === null) {
                end("SIGKILL");
              }
            }, GRACE_MS);
          }, quiet);
        }
      };
      heard();
      child.stdout.on("data", (chunk: Uint8Array) => {
        out.push(chunk);
        heard();
        if (enough?.(chunk) === true) {
          child.stdin.end();
        }
      });
      child.stderr.on("data", (chunk: Uint8Array) => {
        said.push(chunk);
        heard();
        onSaid?.(decode(chunk));
      });
      child.on("error", (error) => {
        clearTimeout(silence);
        reject(error);
      });
      child.on("exit", (code) => {
        ended = { code };
        clearTimeout(silence);
        heard();
      });
      child.on("close", done);
      // One that ends before it has read all says why in what it leaves behind
      child.stdin.on("error", () => undefined);
      child.stdin.write(input);
      if (enough === undefined) {
        child.stdin.end();
      }
    });
}
