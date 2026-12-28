import { promises as fsp } from "node:fs";
import { type Http } from "../src/git/http.ts";
import { ObsidianFs } from "../src/platform/files.ts";
import { LinkSafeFs } from "../src/platform/links.ts";
import { NodeAdapter } from "./adapter.ts";

/**
 * The files of a folder on disk, as the plugin has them on a computer: the
 * same code as inside Obsidian, on what stands for its adapter. For the
 * tests, and for trying the sync from a terminal.
 */
export class NodeFs extends LinkSafeFs {
  /** @param trash puts a file where a person can get it back */
  constructor(root: string, trash?: (path: string) => Promise<void>) {
    const files = new ObsidianFs(new NodeAdapter(root), trash === undefined ? undefined : (path) => trash(path).then(() => true));
    super(files, fsp, root, process.platform === "win32");
  }
}

export const nodeHttp: Http = async (request) => {
  // Node.js has no `requestUrl`: that is a part of Obsidian, and this file never runs there
  const response = await globalThis.fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body as Uint8Array<ArrayBuffer> | undefined,
  });
  return {
    status: response.status,
    body: new Uint8Array(await response.arrayBuffer()),
  };
};
