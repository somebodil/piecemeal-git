// One sync of a vault, as a process of its own that `soak.ts` can kill at any moment.
//   node tests/soak-sync.ts git <vault>
//   node tests/soak-sync.ts plugin <vault> <address>   without git, on a computer
//   node tests/soak-sync.ts phone <vault> <address>    without git, and without a word for links
// SEAL is the key for encrypted files, for the ways without git.
// The conflicts that the sync stops at are settled by the way that SETTLE names, and it syncs again.
import { type Choice, conflictsOf, resolve, sync, type SyncOptions, type SyncResult } from "../src/git/sync.ts";
import { remoteOf } from "../src/git/protocol.ts";
import { Computer, TrashFs } from "./computer.ts";
import { NodeAdapter } from "./adapter.ts";
import { nodeHttp } from "./node.ts";
import { ObsidianFs } from "../src/platform/files.ts";

const [way, dir, url] = process.argv.slice(2);
const settle = process.env["SETTLE"] as "theirs" | "mine" | undefined;
const say = (result: SyncResult): void => {
  process.stdout.write(`${JSON.stringify({ ...result, versions: undefined })}\n`);
};

let run: () => Promise<SyncResult>;
let settleAll: (choice: Choice) => Promise<void>;
if (way === "git") {
  const computer = new Computer(dir);
  const log = (line: string): void => void process.stderr.write(`${line}\n`);
  const repository = await computer.repository({ log, wait: (ms) => new Promise((done) => setTimeout(done, ms / 5)) });
  run = () => repository.sync();
  settleAll = async (choice) => repository.resolve(new Map((await repository.conflicts()).map(({ path }) => [path, choice])));
} else {
  const options: SyncOptions = {
    fs: way === "phone" ? new ObsidianFs(new NodeAdapter(dir)) : new TrashFs(dir),
    leaveLarge: way === "plugin",
    http: nodeHttp,
    remote: remoteOf(url),
    storeDir: ".piecemeal",
    author: { name: "phone", email: "phone@example.com" },
    message: () => "Sync from a phone",
    composeNames: process.platform === "darwin",
    maxFileBytes: 1024 * 1024,
    batchBytes: 1024 * 1024,
    sealKey: process.env["SEAL"],
  };
  run = () => sync(options);
  settleAll = async (choice) => resolve(options, new Map((await conflictsOf(options)).map(({ path }) => [path, choice])));
}

let result = await run();
say(result);
for (let i = 0; settle !== undefined && result.conflicts.length > 0 && i < 5; i++) {
  await settleAll(settle);
  result = await run();
  say(result);
}
