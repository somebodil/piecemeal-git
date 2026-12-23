import type { spawn as Spawn } from "node:child_process";
import { concat, decode } from "../git/bytes.ts";
import { type Run } from "../git/own.ts";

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
  return ({ program, args, shell, input, env: more, enough }) =>
    new Promise((resolve, reject) => {
      const options = { cwd, env: { ...env, ...PATH, ...more }, windowsHide: true };
      const child =
        shell !== true
          ? spawn(program, args, options)
          : platform === "win32"
            ? spawn([program, ...args.map((arg) => `"${arg}"`)].join(" "), { ...options, shell: true })
            : spawn("/bin/sh", ["-c", `${program} "$@"`, program, ...args], options);
      const out: Uint8Array[] = [];
      const said: Uint8Array[] = [];
      child.stdout.on("data", (chunk: Uint8Array) => {
        out.push(chunk);
        if (enough?.(chunk) === true) {
          child.stdin.end();
        }
      });
      child.stderr.on("data", (chunk: Uint8Array) => said.push(chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({ code, out: concat(out), said: decode(concat(said)).trim().replace(/\s*[\r\n]+\s*/g, " ") });
      });
      // One that ends before it has read all says why in what it leaves behind
      child.stdin.on("error", () => undefined);
      child.stdin.write(input);
      if (enough === undefined) {
        child.stdin.end();
      }
    });
}
