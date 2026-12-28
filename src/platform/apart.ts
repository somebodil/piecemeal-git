import { type Apart } from "../git/zlib.ts";

/**
 * Compresses large contents through Node.js, which has threads for that. The
 * streams that a browser has for it hold up the app as long as its own code
 * would.
 */
export function apartBy(zlib: Pick<typeof import("node:zlib"), "deflate" | "inflate">): Apart {
  const by = (job: typeof zlib.deflate) => (data: Uint8Array) =>
    new Promise<Uint8Array>((resolve, reject) => {
      job(data, (error, done) => (error === null ? resolve(done) : reject(error)));
    });
  return { deflate: by(zlib.deflate), inflate: by(zlib.inflate) };
}
