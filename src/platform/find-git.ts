import { type Run } from "../git/own.ts";

/**
 * Finds the git program by its whole path. A name alone would do on most
 * computers, but Windows looks into the folder of the vault first, and a
 * vault is no place to run programs from.
 */
export async function findGit(
  { env, platform }: Pick<NodeJS.Process, "env" | "platform">,
  isThere: (path: string) => Promise<boolean>,
  run: Run,
): Promise<string | null> {
  const windows = platform === "win32";
  const separator = windows ? "\\" : "/";
  const dirs = (env[Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH"] ?? "")
    .split(windows ? ";" : ":")
    .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
    .filter((dir) => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(dir));
  if (windows) {
    // The app may have started before git was installed, and not know of it
    for (const base of [env["ProgramFiles"], env["LOCALAPPDATA"] === undefined ? undefined : `${env["LOCALAPPDATA"]}\\Programs`]) {
      if (base !== undefined) {
        dirs.push(`${base}\\Git\\cmd`);
      }
    }
  } else if (platform === "darwin") {
    // An app is not told of the folders that a terminal looks for programs in
    dirs.push("/opt/homebrew/bin", "/usr/local/bin");
  }
  for (const dir of dirs) {
    const path = `${dir.replace(/[\\/]$/, "")}${separator}${windows ? "git.exe" : "git"}`;
    // The one that every Mac has only looks for the git of the developer tools, which takes longer than
    // most of what git is asked, and offers to install the tools where there are none
    if (!(platform === "darwin" && path === "/usr/bin/git") && (await isThere(path))) {
      return path;
    }
  }
  if (platform === "darwin") {
    const ask = async (program: string, args: string[]): Promise<string | null> => {
      const { code, out } = await run({ program, args, input: new Uint8Array(0), env: {} });
      return code === 0 ? new TextDecoder().decode(out).trim() : null;
    };
    if ((await ask("/usr/bin/xcode-select", ["-p"])) !== null) {
      return ask("/usr/bin/xcrun", ["--find", "git"]);
    }
  }
  return null;
}
