import { encode } from "./bytes.ts";

interface HttpRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: Uint8Array;
}

export interface HttpResponse {
  status: number;
  body: Uint8Array;
}

/** One request, answered whole. Obsidian on a phone can do no more than that. */
export type Http = (request: HttpRequest) => Promise<HttpResponse>;

/** The header that signs in with a name and a password. Their letters go as UTF-8, as git and curl send them. */
export function basicLogin(name: string, password: string): string {
  return `Basic ${btoa(Array.from(encode(`${name}:${password}`), (byte) => String.fromCharCode(byte)).join(""))}`;
}
