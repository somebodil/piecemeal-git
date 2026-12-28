import { diffText, merge3, type TextDiff } from "../git/merge.ts";

// Runs apart from the app, so that the app goes on while a large text is gone through

/** What is to be done, with texts of any length */
export type Job = { kind: "diff"; texts: [before: Uint8Array, after: Uint8Array] } | { kind: "merge"; texts: [base: Uint8Array, ours: Uint8Array, theirs: Uint8Array] };

/** What came of it. The lines of a comparison go without their texts, which whoever asked has. */
export type Done =
  | { merged: Uint8Array | null }
  | { diffed: (Pick<TextDiff, "changes" | "coarse"> & { starts: [before: Int32Array, after: Int32Array] }) | null };

self.onmessage = ({ data }: MessageEvent<Job>): void => {
  const answer = (done: Done): void => (self as unknown as { postMessage: (done: Done) => void }).postMessage(done);
  if (data.kind === "merge") {
    answer({ merged: merge3(...data.texts, true) });
    return;
  }
  const diffed = diffText(...data.texts, true);
  answer({ diffed: diffed === null ? null : { changes: diffed.changes, coarse: diffed.coarse, starts: [diffed.before.starts, diffed.after.starts] } });
};
