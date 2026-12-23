import { folderOf } from "./fs.ts";

/**
 * Which files lose what this device changes in them, from the list that a
 * person wrote: regular expressions with commas between them. Each of them
 * has to fit the whole path of a file, or of a folder that holds it, from the
 * top of the vault. So a plain path means itself and all below it. A folder
 * may be written with a slash at its end. An empty list means the whole vault.
 *
 * @throws Error if one of them is no regular expression
 */
export function droppedPaths(list: string): (path: string) => boolean {
  const patterns = list
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      // A slash at the start is the top of the vault, and alone it is all of it
      const source = entry.replace(/^\\?\//, "").normalize("NFC") || ".*";
      try {
        // Strict ("u"), so that what a comma cut in two, as in `a{1,3}`, is an error and not read as something else
        void new RegExp(source, "u");
        return new RegExp(`^(?:${source})$`, "u");
      } catch {
        throw new Error(`"${entry}" is not a regular expression. A comma separates two paths; write \\x2C for one that belongs to a path.`);
      }
    });
  return (path) => {
    if (patterns.length === 0) {
      return true;
    }
    const names = [path.normalize("NFC")];
    for (let dir = folderOf(names[0]); dir !== ""; dir = folderOf(dir)) {
      names.push(dir, `${dir}/`);
    }
    return patterns.some((pattern) => names.some((name) => pattern.test(name)));
  };
}
