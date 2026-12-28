import assert from "node:assert/strict";
import { test } from "node:test";
import { OtherWindowError, Windows } from "./windows.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Windows that have the same folder open, and what each of them was asked to save */
async function open(name: string, count: number, patience?: number, saving = 0): Promise<{ windows: Windows[]; saved: string[]; close: () => void }> {
  const saved: string[] = [];
  const windows = Array.from({ length: count }, (_, i) =>
    new Windows(
      name,
      navigator.locks,
      async (path) => {
        await sleep(saving);
        saved.push(`${i} ${path ?? "all"}`);
      },
      patience,
    ),
  );
  await sleep(20);
  return { windows, saved, close: () => windows.forEach((window) => window.close()) };
}

test("one window goes after the other", async () => {
  const { windows, close } = await open("a folder", 2);
  const said: string[] = [];
  const work = (who: string) => async (): Promise<string> => {
    said.push(`${who} begins`);
    await sleep(20);
    said.push(`${who} ends`);
    return who;
  };
  assert.deepEqual(await Promise.all([windows[0].inTurn(work("one")), windows[1].inTurn(work("two"))]), ["one", "two"]);
  assert.deepEqual(said, ["one begins", "one ends", "two begins", "two ends"]);
  close();
});

test("windows with different folders have nothing to do with each other", async () => {
  const [here, there] = [await open("this folder", 1), await open("that folder", 1)];
  assert.equal(await here.windows[0].inTurn(() => there.windows[0].inTurn(() => Promise.resolve("both"))), "both");
  await here.windows[0].saveOthers();
  assert.deepEqual(there.saved, []);
  here.close();
  there.close();
});

test("a window that does not end is not waited for without an end, and nothing is done", async () => {
  const { windows, close } = await open("a busy folder", 2, 50);
  let end = (): void => undefined;
  const going = windows[0].inTurn(() => new Promise<void>((resolve) => (end = resolve)));
  let done = false;
  await assert.rejects(
    windows[1].inTurn(async () => {
      done = true;
    }),
    OtherWindowError,
  );
  end();
  await going;
  assert.equal(done, false);
  assert.equal(await windows[1].inTurn(() => Promise.resolve("now")), "now");
  close();
});

test("work that fails says why, takes as long as it takes, and lets the next one go", async () => {
  const { windows, close } = await open("a third folder", 2, 50);
  const failing = windows[0].inTurn(async () => {
    await sleep(100);
    throw new Error("the disk is full");
  });
  await assert.rejects(failing, /the disk is full/);
  assert.equal(await windows[1].inTurn(() => Promise.resolve("next")), "next");
  close();
});

test("all other windows save before one goes on, and none is waited for that is gone", async () => {
  const { windows, saved, close } = await open("a folder with notes", 3, undefined, 30);
  assert.equal(await windows[0].others(), 2);
  await windows[0].saveOthers("a.md");
  assert.deepEqual(saved.sort(), ["1 a.md", "2 a.md"]);
  windows[1].close();
  await sleep(20);
  await windows[2].saveOthers();
  assert.deepEqual(saved, ["1 a.md", "2 a.md", "0 all"]);
  windows[0].close();
  await sleep(20);
  const start = performance.now();
  await windows[2].saveOthers();
  assert.ok(performance.now() - start < 500);
  close();
});
