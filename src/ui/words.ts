import { type GitSettings } from "../git/config.ts";
import { RemoteError } from "../git/protocol.ts";
import { type Plan, type Progress, type SyncResult } from "../git/sync.ts";
import { type Settings } from "./stored.ts";

/** The first few of some paths, and how many more there are. */
export function list(paths: string[], most = 5): string {
  const shown = paths.slice(0, most).join(", ");
  return paths.length > most ? `${shown} and ${paths.length - most} more` : shown;
}

/** "1 file", "3 files". */
export function files(n: number): string {
  return n === 1 ? "1 file" : `${n} files`;
}

/** How long ago a moment was, as a person would say it. */
export function ago(then: number, now = Date.now()): string {
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  }
  const days = Math.floor(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

export function progressText(progress: Progress): string {
  if (progress.step === "sending" && progress.total > 0) {
    return `Syncing… sending ${files(progress.total)}, ${progress.done} done`;
  }
  if (progress.step === "taking" && progress.total > 0) {
    return `Syncing… taking ${files(progress.total)}, ${progress.done} done`;
  }
  return "Syncing… looking at the vault and the repository";
}

/** What a sync did, in one line. */
export function headline(result: SyncResult): string {
  const taken = result.downloaded.length + result.deletedHere.length;
  const sent = result.uploaded.length + result.deletedThere.length;
  const dropped = result.dropped.length;
  const none = taken + sent + result.merged.length + dropped === 0;
  const waiting = result.conflicts.length;
  if (waiting > 0) {
    // What an attempt did before another device sent something, and the next attempt stopped
    const before = none ? "" : `Synced in part: ${taken} taken, ${sent} sent. `;
    return `${before}Stopped: ${files(waiting)} changed on both sides.`;
  }
  return none ? "Nothing to sync." : `Synced: ${taken} taken, ${sent} sent${dropped > 0 ? `, ${dropped} dropped` : ""}.`;
}

/** What to say of the files that the sync waits for a person to settle. */
function waitingFor(paths: string[]): string {
  return `Changed on both sides, and not put together: ${list(paths)}. Nothing is synced until you choose in the panel what each of them is to hold.`;
}

/** What a sync did that is good to know, and nothing has to be done about. */
export function notes(result: SyncResult): string[] {
  const lines: string[] = [];
  if (result.merged.length > 0) {
    lines.push(`Changed on both sides, and put together: ${list(result.merged)}.`);
  }
  if (result.replaced.length > 0) {
    lines.push(`Not as the repository has ${result.replaced.length === 1 ? "it" : "them"}, and replaced by its version: ${list(result.replaced)}.`);
  }
  if (result.dropped.length > 0) {
    lines.push(`Changes of this device, dropped as the settings say: ${list(result.dropped)}. What they held went where Obsidian puts files that you delete.`);
  }
  return lines;
}

/**
 * What to say after a sync that took settings of Obsidian or of a plugin, or
 * the code of a plugin, that what runs read when Obsidian started and not
 * since: it goes on with what it read.
 * @param configDir the folder in which Obsidian keeps its settings
 * @param unread true for a file of that folder that what runs has not read
 *   since the sync took it. Without it, every file there.
 */
export function restart(result: SyncResult, configDir: string, unread: (path: string) => boolean = () => true): string[] {
  const settings = [...result.downloaded, ...result.merged, ...result.deletedHere, ...result.dropped].some((path) => path.startsWith(`${configDir}/`) && unread(path));
  return settings ? ["Settings of Obsidian came with it. Close Obsidian and open it again, so that it reads them."] : [];
}

/** What a sync left for a person to look at. */
export function concerns(result: SyncResult): string[] {
  const lines: string[] = [];
  if (result.conflicts.length > 0) {
    lines.push(waitingFor(result.conflicts));
  }
  if (result.clashes.length > 0) {
    lines.push(
      `A file on one side and a folder on the other: ${list(result.clashes.map((c) => c.path))}. What is here keeps the name, and what the repository has is beside it.`,
    );
  }
  if (result.tooLargeIgnored.length > 0) {
    lines.push(`Too large to send, and written into .gitignore: ${list(result.tooLargeIgnored)}.`);
  }
  if (result.tooLargeChanged.length > 0) {
    lines.push(`Changed here but now too large to send: ${list(result.tooLargeChanged)}. The repository keeps its version.`);
  }
  if (result.tooLargeThere.length > 0) {
    lines.push(`Too large to get on this device: ${list(result.tooLargeThere)}. The repository keeps its version, and this vault is left without it.`);
  }
  if (result.sameName.length > 0) {
    lines.push(
      `Named like another file but for capital letters, which this device cannot tell apart, and left out of the vault: ${list(result.sameName)}.`,
    );
  }
  // A file that changed while the sync ran is not told here: the next sync takes care of it by itself
  return lines;
}

/** Why a sync failed, and what to do about it where that is known. */
export function explain(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof RemoteError) {
    if (error.status === 401 || error.status === 403) {
      return message.includes("wants a token")
        ? "The server wants a token. Give one in the settings."
        : "The server refuses the token. It may have run out, or it may not be allowed to read and write this repository. Give a new one in the settings.";
    }
    if (error.status === 404) {
      return "There is no repository at this address, or the token may not see it. Look at the address and the token in the settings.";
    }
    return message;
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return "This device is not connected to a network.";
  }
  // What the apps say when no answer came: each of them in words of its own
  if (
    /ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_INTERNET|ERR_NETWORK|ERR_ADDRESS|ERR_TIMED_OUT|Failed to fetch|Load failed|timed out|Request Failed|ConnectException|UnknownHostException|SocketTimeoutException|Unable to resolve host|NSURLErrorDomain|could not connect/i.test(
      message,
    )
  ) {
    return `The server could not be reached. Is this device connected, and is the address right? (${message})`;
  }
  return message;
}

/** An address as a person may paste it, turned into the one that git clones over HTTPS. */
export function httpsAddress(given: string): string {
  const text = given.trim();
  // git@github.com:you/vault.git and ssh://git@github.com:22/you/vault.git, whose port is not the one of HTTPS
  const short = /^(?:ssh:\/\/git@([^:/]+)(?::\d+)?\/|git@([^:/]+)[:/])(.+)$/.exec(text);
  return short === null ? text : `https://${short[1] ?? short[2]}/${short[3]}`;
}

/**
 * Turns what the settings of git say into settings of the plugin. What git
 * does not say, or says in a way that is of no use here, is not among them.
 * @returns the settings to change, and what to tell the person who asked for it
 */
export function fromGit(found: GitSettings, hasToken: boolean): { settings: Partial<Settings>; lines: string[] } {
  const settings: Partial<Settings> = {};
  const lines: string[] = [];
  const address = httpsAddress(found.address ?? "");
  if (/^https?:\/\//.test(address)) {
    // A password in it is not for the settings, which are not kept as a secret
    settings.url = address.replace(/^(https?:\/\/[^/@:]*):[^/@]*@/, "$1@");
    // The branch is one of the repository at that address
    settings.branch = found.branch ?? "";
  } else if (address === "") {
    lines.push("Git knows no address for this vault. Give it yourself.");
  } else {
    lines.push(`Git reaches the repository at ${address}, which is no address over HTTPS. Give that one yourself.`);
  }
  if (found.authorName !== undefined) {
    settings.authorName = found.authorName;
  }
  if (found.authorEmail !== undefined) {
    settings.authorEmail = found.authorEmail;
  }
  const names = { url: "address", branch: "branch", authorName: "name", authorEmail: "email" };
  const taken = Object.entries(names).flatMap(([key, name]) => {
    const value = settings[key as keyof typeof names];
    return value === undefined || value === "" ? [] : [`${name} ${value}`];
  });
  lines.unshift(taken.length > 0 ? `Taken from git: ${taken.join(", ")}.` : "Nothing was taken from git.");
  if (settings.url !== undefined && !hasToken) {
    lines.push("The token is still to be given.");
  }
  return { settings, lines };
}

/** True for a sync that a person should see before it does anything. */
export function worthAsking(plan: Plan): boolean {
  // A vault with notes meets a repository with files for the first time, or holds files that give way to it
  if (plan.first && ((plan.take > 0 && plan.send > 0) || plan.replace.length + plan.drop.length > 0)) {
    return true;
  }
  // A good part of what was synced is about to go
  const many = (n: number): boolean => n >= 10 && n * 4 >= plan.tracked;
  return many(plan.removeHere.length + plan.drop.length) || many(plan.removeThere.length);
}
