// What git runs in the tests in place of git-crypt, which not every computer has:
//   node tests/crypt.ts clean|smudge               with the key in the variable SEAL_KEY
//   node tests/crypt.ts merge <base> <ours> <theirs>   puts two versions together, into <ours>
//   node tests/crypt.ts show <file>                 for git log
// It is the code of the plugin itself. That git-crypt makes the same of it is
// looked at in src/git/seal.test.ts, by what git-crypt made.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isSealed, readKey } from "../src/git/seal.ts";

/** Two keys made for the tests, as `git-crypt export-key` writes them. */
export const KEYS = JSON.parse(readFileSync(new URL("./keys.json", import.meta.url), "utf8")) as { key: string; other: string; named: string };

/** The settings of git that have it do this. */
export const filters = (key: string): string[][] => {
  const run = (what: string): string => `SEAL_KEY=${key} "${process.execPath}" "${fileURLToPath(import.meta.url)}" ${what}`;
  return [
    ["config", "filter.git-crypt.clean", run("clean")],
    ["config", "filter.git-crypt.smudge", run("smudge")],
    ["config", "filter.git-crypt.required", "true"],
    ["config", "merge.git-crypt.driver", run("merge %O %A %B")],
    ["config", "diff.git-crypt.textconv", run("show")],
  ];
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const key = await readKey(process.env["SEAL_KEY"] ?? "");
  const open = async (data: Uint8Array): Promise<Uint8Array> => (isSealed(data) ? await key.open(data) : data);
  const [, , what, ...files] = process.argv;
  if (what === "clean") {
    process.stdout.write(await key.close(readFileSync(0)));
  } else if (what === "merge") {
    const dir = mkdtempSync(path.join(tmpdir(), "crypt-"));
    const [base, ours, theirs] = await Promise.all(
      files.map(async (file, i) => {
        writeFileSync(path.join(dir, String(i)), await open(readFileSync(file)));
        return path.join(dir, String(i));
      }),
    );
    try {
      execFileSync("git", ["merge-file", ours, base, theirs], { stdio: "ignore" });
    } catch {
      process.exitCode = 1;
    }
    writeFileSync(files[1], await key.close(readFileSync(ours)));
    rmSync(dir, { recursive: true });
  } else {
    process.stdout.write(await open(readFileSync(files[0] ?? 0)));
  }
}
