import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { type Computer } from "../../tests/computer.ts";
import { AT_ONCE, copy, Steps, syncStopped } from "../../tests/cut.ts";
import { agree, commit, isBlind, LINES, send, server, started, world, type World } from "../../tests/world.ts";
import { type RepositoryOptions } from "./repository.ts";

interface Kind {
  name: string;
  /** Makes the vault that is synced, and tells what the person wrote that is in no commit: it is to be found again, wherever */
  make: () => Promise<{ w: World; own: string[] }>;
  /** Of the sync that is stopped, and of the one after it */
  options?: [stopped: Partial<RepositoryOptions>, next: Partial<RepositoryOptions>];
  /** Whether the next sync may ask about a file */
  asks?: true;
  /** Whether all of it is to be in the vault then, and not only in the trash or in the history */
  stays?: true;
  skip?: boolean;
  /** How many tests share its steps. Without it, one. */
  parts?: number;
}

const drop: Partial<RepositoryOptions> = { dropLocal: () => true };

async function changedInAllWays(): Promise<{ w: World; own: string[] }> {
  const w = await world({ "a.md": LINES, "b.md": LINES, "gone.md": "gone\n", "d/x.md": "x\n" });
  await w.b.write("a.md", LINES.replace("nine", "NINE"));
  await w.b.fs.remove("gone.md");
  await w.b.write("came.md", "came\n");
  send(w.b);
  await w.a.write("a.md", "my a\n");
  await w.a.write("b.md", "my b\n");
  await w.a.write("new.md", "my new\n");
  await w.a.write("gone.md", "my gone\n");
  await w.a.fs.remove("d/x.md");
  return { w, own: ["my a\n", "my b\n", "my new\n", "my gone\n"] };
}

const kinds: Kind[] = [
  {
    name: "the first sync of a vault without a commit",
    make: async () => {
      const w = await started({ "a.md": LINES, "b.md": LINES, "c.md": "c\n" });
      await w.a.write("a.md", "my a\n");
      await w.a.write("b.md", "my b\n");
      await w.a.write("new.md", "my new\n");
      return { w, own: ["my a\n", "my b\n", "my new\n"] };
    },
  },
  { name: "a device that only reads", make: changedInAllWays, options: [drop, drop] },
  { name: "a device that only read, and sends from then on", make: changedInAllWays, options: [drop, {}], asks: true },
  {
    name: "a name that changes its capital letters",
    stays: true,
    skip: !isBlind,
    make: async () => {
      const w = await world({ "a.md": LINES, "b.md": LINES, "Case.md": LINES });
      server.commit(w.name, { "a.md": LINES.replace("nine", "NINE"), "Case.md": null, "case.md": LINES.replace("nine", "case") }, "another name");
      await w.a.write("a.md", LINES.replace("one", "ONE"));
      await w.a.write("b.md", "my b\n");
      return { w, own: ["my b\n", LINES.replace("one", "ONE").replace("nine", "NINE")] };
    },
  },
  {
    name: "what goes in several pushes",
    parts: 4,
    stays: true,
    make: async () => {
      const w = await world({ "a.md": LINES });
      server.git(`${w.name}.git`, "config", "receive.maxInputSize", "50000");
      const own = [0, 1, 2, 3].map(() => `${randomBytes(15_000).toString("hex")}\n`);
      for (const [i, text] of own.entries()) {
        await w.a.write(`${i}.md`, text);
        if (i < 2) {
          commit(w.a, `own ${i}`);
        }
      }
      await w.b.write("a.md", LINES.replace("nine", "NINE"));
      send(w.b);
      await w.a.write("a.md", LINES.replace("one", "ONE"));
      return { w, own: [...own, LINES.replace("one", "ONE").replace("nine", "NINE")] };
    },
  },
];

/** What every file held at any time that the history knows of */
function inHistory(who: Computer): string[] {
  const oids = who.git("rev-list", "--objects", "HEAD").split("\n").map((line) => line.split(" ")[0]);
  return oids.filter((oid) => who.git("cat-file", "-t", oid) === "blob").map((oid) => `${who.git("cat-file", "blob", oid)}\n`);
}

describe("a sync that ends at any step loses nothing", AT_ONCE, () => {
  for (const { name, make, options: [stopped, next] = [{}, {}], asks = false, stays = false, skip = false, parts = 1 } of kinds) {
    for (let part = 1; part <= parts; part++) {
      test(parts === 1 ? name : `${name}, part ${part}`, { skip }, async () => {
        const { w: start, own } = await make();
        const whole = new Steps(Infinity, "killed");
        await syncStopped(copy(start, "-plain").a, whole, stopped);
        assert.ok(whole.count > 30, `only ${whole.count} steps`);
        for (let at = part; at <= whole.count; at += parts) {
          const w = copy(start, `-${at}`);
          const steps = new Steps(at, "killed");
          await syncStopped(w.a, steps, stopped);
          try {
            const result = await w.sync(next);
            assert.deepEqual(result.busy, []);
            const have = new Set([...(await w.a.files()).values(), ...(stays ? [] : [...(await w.a.trashed()), ...inHistory(w.a)])]);
            assert.deepEqual(own.filter((text) => !have.has(text)), []);
            if (!asks || result.conflicts.length === 0) {
              assert.deepEqual(result.conflicts, []);
              await agree(w);
            }
          } catch (error) {
            throw new Error(`stopped at step ${at}, ${steps.last}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
          }
        }
      });
    }
  }
});
