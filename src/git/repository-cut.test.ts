import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { AT_ONCE, copy, Steps, syncStopped } from "../../tests/cut.ts";
import { agree, commit, LINES, send, world, type World } from "../../tests/world.ts";

async function changedOnBothSides(kind: "uncommitted" | "with commits"): Promise<World> {
  const w = await world({ "a.md": LINES, "b.md": LINES, "gone/here.md": "1\n", "gone/there.md": "2\n", "name.md": LINES, "deep/x/y.md": "y\n" });
  await w.b.write("a.md", LINES.replace("nine", "NINE"));
  await w.b.write("b.md", LINES.replace("two", "TWO"));
  await w.b.write("new/deep/there.md", "there\n");
  await w.b.fs.remove("gone/there.md");
  await w.b.fs.rename("name.md", "other name.md");
  send(w.b);
  await w.a.write("a.md", LINES.replace("one", "ONE"));
  if (kind === "with commits") {
    commit(w.a);
  }
  await w.a.write("한글.md", "mine\n");
  await w.a.fs.remove("gone/here.md");
  return w;
}

describe("a sync that is cut off at any step is gone on with, and nothing is lost", AT_ONCE, () => {
  for (const kind of ["uncommitted", "with commits"] as const) {
    for (const how of ["killed", "failed"] as const) {
      for (const part of [0, 1]) {
        test(`${how}, ${kind}, part ${part + 1}`, async () => {
          const start = await changedOnBothSides(kind);
          const whole = new Steps(Infinity, how);
          const plain = copy(start, "-plain");
          await syncStopped(plain.a, whole);
          const want = await plain.a.files();
          assert.equal(want.get("a.md"), LINES.replace("one", "ONE").replace("nine", "NINE"));
          assert.ok(whole.count > 30, `only ${whole.count} steps`);
          for (let at = 1 + part; at <= whole.count; at += 2) {
            const w = copy(start, `-${at}`);
            const steps = new Steps(at, how);
            await syncStopped(w.a, steps);
            try {
              // The person goes on in a file that the sync took and in one that it did not
              const text = await w.a.read("b.md");
              await w.a.write("b.md", text!.replace("eight", "EIGHT"));
              await w.a.write("later.md", "later\n");
              assert.equal(existsSync(path.join(w.a.dir, ".git/index.lock")), false);
              const result = await w.sync();
              assert.deepEqual([result.conflicts, result.busy], [[], []]);
              const now = await w.a.files();
              const wanted = new Map(want).set("b.md", LINES.replace("two", "TWO").replace("eight", "EIGHT")).set("later.md", "later\n");
              assert.deepEqual(now, new Map([...wanted].sort(([a], [b]) => (a < b ? -1 : 1))));
              await agree(w);
              assert.deepEqual(readdirSync(path.join(w.a.dir, ".git/piecemeal-git")).filter((name) => !["index", "tree", "state.json"].includes(name)), []);
            } catch (error) {
              throw new Error(`stopped at step ${at}, ${steps.last}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
            }
          }
        });
      }
    }
  }
});
