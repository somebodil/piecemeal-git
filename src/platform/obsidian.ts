import { requestUrl } from "obsidian";
import pako from "pako";
import { type Http } from "../git/http.ts";
import { toBuffer } from "./files.ts";

/**
 * Requests through Obsidian, which may talk to any host from a phone where
 * the browser inside the app may not. The price is that a response comes
 * whole, which is why the sync keeps every response small.
 */
export const obsidianHttp: Http = async (request) => {
  const response = await requestUrl({
    url: request.url,
    method: request.method,
    headers: request.headers,
    body: request.body === undefined ? undefined : toBuffer(request.body),
    throw: false,
  });
  let body = new Uint8Array(response.arrayBuffer);
  // Some platforms hand over a compressed body as it came. A pack must be exact.
  if (body.length > 2 && body[0] === 0x1f && body[1] === 0x8b) {
    body = pako.ungzip(body);
  }
  return { status: response.status, body };
};
