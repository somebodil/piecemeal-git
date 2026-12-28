import code from "worker:./merge-worker.ts";
import { diffText, Lines, merge3, type TextDiff } from "../git/merge.ts";
import { type Done, type Job } from "./merge-worker.ts";

/** Texts that are smaller than this together are gone through at once: that takes less time than to start a worker */
const AT_ONCE_BYTES = 1024 * 1024;

/** Has a job done by a worker. */
function byWorker(job: Job): Promise<Done> {
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  const worker = new Worker(url);
  return new Promise<Done>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<Done>): void => resolve(data);
    worker.onerror = (event): void => reject(new Error(event.message));
    worker.postMessage(job);
  }).finally(() => {
    worker.terminate();
    URL.revokeObjectURL(url);
  });
}

const bytesOf = (texts: Uint8Array[]): number => texts.reduce((sum, text) => sum + text.length, 0);

/** `diffText` for texts of any length, while the app goes on. */
export async function diffLarge(before: Uint8Array, after: Uint8Array): Promise<TextDiff | null> {
  if (bytesOf([before, after]) < AT_ONCE_BYTES) {
    return diffText(before, after, true);
  }
  const done = await byWorker({ kind: "diff", texts: [before, after] });
  if (!("diffed" in done) || done.diffed === null) {
    return null;
  }
  const { changes, coarse, starts } = done.diffed;
  return { before: new Lines(before, starts[0]), after: new Lines(after, starts[1]), changes, coarse };
}

/** `merge3` for texts of any length, while the app goes on. */
export async function mergeLarge(base: Uint8Array, ours: Uint8Array, theirs: Uint8Array): Promise<Uint8Array | null> {
  if (bytesOf([base, ours, theirs]) < AT_ONCE_BYTES) {
    return merge3(base, ours, theirs, true);
  }
  const done = await byWorker({ kind: "merge", texts: [base, ours, theirs] });
  return "merged" in done ? done.merged : null;
}
