import { decode, encode } from "./bytes.ts";
import { type GitSettings } from "./config.ts";
import { type Http, type HttpResponse } from "./http.ts";
import { FLUSH } from "./pktline.ts";
import { RemoteError } from "./protocol.ts";

// The way in which git on a computer reaches a repository: with a key over
// SSH, or with the login that it keeps for HTTPS. The sync knows nothing of
// it. It makes its requests over HTTP, and these are answered here.

/** A program to run, with all that it is to read. */
interface Program {
  program: string;
  args: string[];
  /** True if `program` is a line for a shell, which may hold arguments too */
  shell?: boolean;
  input: Uint8Array;
  /** What is added to the environment of the app, and with undefined, what is taken out of it */
  env: Record<string, string | undefined>;
  /**
   * Told every piece of the result as it comes. The program is told that
   * there is nothing more to read once this says true, and not before.
   * Without it, right after the input.
   */
  enough?: (piece: Uint8Array) => boolean;
  /**
   * The program is ended, with all that it started, once it said nothing for
   * so many milliseconds. Without it, it runs as long as it takes.
   */
  quiet?: number;
  /** Told what the program says beside its result, as it says it */
  onSaid?: (text: string) => void;
}

/** What a program that ended left behind. */
export interface Ended {
  code: number | null;
  out: Uint8Array;
  /** What it said beside its result */
  said: string;
  /** True if it was ended because it said nothing for too long */
  tooLong?: boolean;
}

/** Runs a program in the folder of the repository. Fails if it could not be started. */
export type Run = (program: Program) => Promise<Ended>;

export interface SshAddress {
  /** With the name before it, as in `git@github.com`. It may be a name that only the settings of ssh know. */
  host: string;
  port?: string;
  path: string;
}

/** Takes an address that git reaches over SSH apart. Null for any other. */
export function sshAddress(address: string): SshAddress | null {
  const long = /^(?:git\+)?ssh:\/\/([^/:]+)(?::(\d+))?(\/.+)$/.exec(address);
  // One letter before the colon is a drive of Windows, and a slash before it makes it a path
  const short = /^([^/:]{2,}):(?!\/\/)(.+)$/.exec(address);
  const parts = long !== null ? { host: long[1], port: long[2], path: long[3].replace(/^\/~/, "~") } : short !== null ? { host: short[1], path: short[2] } : null;
  // ssh would take such a host for one of its options
  return parts === null || parts.host.startsWith("-") ? null : parts;
}

/**
 * Follows what a server sends, piece by piece, to know where a part of it
 * ends: each does with an empty line. The first part is what the server says
 * before it reads anything, and the second the answer to what it was asked.
 */
class Parts {
  /** Where each part ends in all that came */
  readonly ends: number[] = [];
  /** False once something came that git does not send */
  valid = true;
  /** How many bytes came */
  private came = 0;
  /** Where the next line starts, and the four digits of its length as far as they came */
  private next = 0;
  private digits = "";

  add(piece: Uint8Array): void {
    const start = this.came;
    this.came += piece.length;
    while (this.valid && this.next < this.came) {
      const at = this.next + this.digits.length - start;
      if (at >= piece.length) {
        return;
      }
      this.digits += String.fromCharCode(piece[at]);
      if (this.digits.length < 4) {
        continue;
      }
      const length = /^[0-9a-f]{4}$/i.test(this.digits) ? parseInt(this.digits, 16) : 3;
      this.digits = "";
      if (length === 3) {
        this.valid = false;
      } else {
        this.next += Math.max(length, 4);
        if (length === 0) {
          this.ends.push(this.next);
        }
      }
    }
  }
}

/**
 * Answers a request for a repository over SSH. There the server first tells
 * what it can do, and then reads what the body of the request would be. The
 * body is sent without waiting for that, and each request is a connection of
 * its own. It is held open until the answer is there: some servers hang up
 * as soon as there is nothing more to read, whatever they still have to say.
 */
function overSsh({ host, port, path }: SshAddress, command: string | undefined, run: Run): Http {
  return async (request) => {
    const service = /git-(?:upload|receive)-pack$/.exec(request.url)![0];
    const parts = new Parts();
    const wanted = request.method === "GET" ? 1 : 2;
    const { code, out, said } = await run({
      program: command ?? "ssh",
      shell: command !== undefined,
      args: [
        // Nobody is there to answer a question
        ...["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "SendEnv=GIT_PROTOCOL"],
        ...(port === undefined ? [] : ["-p", port]),
        host,
        `${service} '${path.replaceAll("'", "'\\''")}'`,
      ],
      input: request.body ?? FLUSH,
      env: { GIT_PROTOCOL: request.headers["Git-Protocol"] ?? "" },
      enough: (piece) => {
        parts.add(piece);
        return !parts.valid || parts.ends.length >= wanted;
      },
    });
    if (out.length === 0) {
      const why = `The repository could not be reached over SSH, as git on this computer does: ${said === "" ? `ssh ended with ${code}` : said}`;
      // 255 is ssh itself: no network, no such host, no key that the server takes. Anything else is what the server answered.
      throw code === 255 ? new Error(why) : new RemoteError(why);
    }
    if (!parts.valid) {
      throw new RemoteError("ssh: the server does not answer as git does");
    }
    if (service === "git-upload-pack" && !decode(out.subarray(4, 13)).startsWith("version 2")) {
      throw new RemoteError("ssh: the server does not speak version 2 of the git protocol");
    }
    const body = request.method === "GET" ? out : out.subarray(parts.ends[0]);
    // An answer that was cut off could pass for a shorter one, as for a repository without branches. One that says what is wrong may end early.
    if (parts.ends.length < wanted && !decode(body.subarray(4, 8)).startsWith("ERR ")) {
      throw new Error(`The connection over SSH ended before the answer was there. ${said}`.trim());
    }
    return { status: 200, body };
  };
}

/** Answers requests over HTTPS with the login that git keeps for the address, which git is asked for once. */
function withLogin(address: string, http: Http, run: Run): Http {
  const ask = async (): Promise<string | null> => {
    let ended: Ended;
    try {
      ended = await run({
        program: "git",
        args: ["credential", "fill"],
        input: encode(`url=${address}\n\n`),
        // Without a login git would ask for one: in a terminal, or in a window
        env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GCM_INTERACTIVE: "never" },
      });
    } catch {
      // No git program. The server says whether it can do without a login.
      return null;
    }
    const told = new Map(
      decode(ended.out)
        .split(/\r?\n/)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    const password = told.get("password");
    return ended.code !== 0 || password === undefined ? null : `${told.get("username") ?? ""}:${password}`;
  };
  let login: Promise<string | null> | null = null;
  return async (request): Promise<HttpResponse> => {
    const pair = await (login ??= ask());
    if (pair === null) {
      return http(request);
    }
    const basic = btoa(Array.from(encode(pair), (byte) => String.fromCharCode(byte)).join(""));
    return http({ ...request, headers: { ...request.headers, Authorization: `Basic ${basic}` } });
  };
}

/**
 * Requests that reach the repository as git on this computer does.
 *
 * @param git what the settings of git say, with an address that is one for SSH or for HTTPS
 * @param http what makes the requests over HTTPS
 */
export function ownHttp(git: GitSettings & { address: string }, http: Http, run: Run): Http {
  const ssh = sshAddress(git.address);
  return ssh === null ? withLogin(git.address, http, run) : overSsh(ssh, git.sshCommand, run);
}
