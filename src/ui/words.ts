import { type GitSettings } from "../git/config.ts";
import { sshAddress } from "../git/own.ts";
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
  if (progress.step === "getting") {
    return `Syncing… getting what is new, ${progress.done}%`;
  }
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
  if (result.junctions.length > 0) {
    lines.push(`Not synced, since ${result.junctions.length === 1 ? "it leads" : "they lead"} out of this vault: ${list(result.junctions)}. Git takes a junction for a folder. A symbolic link is synced as a link.`);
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
  if (result.refused.length > 0) {
    const what = `Not sent for ${result.refused.length === 1 ? "its" : "their"} size: ${list(result.refused)}. ${result.refused.length === 1 ? "It stays" : "They stay"} in this vault as before, and everything else is synced.`;
    lines.push(
      result.refusedWhy === undefined
        ? `${what} It is more than Obsidian can hold at once. In a vault that is a git repository, on a computer with git, a file of any size goes.`
        : `${what} ${result.refusedWhy}`,
    );
  }
  if (result.sameName.length > 0) {
    lines.push(
      `Named like another file but for capital letters, which this device cannot tell apart, and left out of the vault: ${list(result.sameName)}.`,
    );
  }
  if (result.locked.length > 0) {
    lines.push(`Encrypted in the repository, and without a key on this device that opens them: ${list(result.locked)}. They stay as they are on both sides. Give the key in the settings.`);
  }
  if (result.damaged.length > 0) {
    lines.push(`Damaged in the repository, so that they cannot be decrypted: ${list(result.damaged)}. This vault stays as it is there. A version from before is in the history of the repository.`);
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
  if (/Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|Permission denied \(|Host key verification failed|returned error: 40[13]/i.test(message)) {
    return `Git could not sign in to the server. Sign in once in a terminal, in the folder of this vault (git fetch, git push), or give a token in the settings. (${message})`;
  }
  if (/ENOSPC|No space left on device/i.test(message)) {
    return `The disk is full. Nothing is lost: make room on it, and sync again. (${message})`;
  }
  if (/detected dubious ownership/i.test(message)) {
    return `The folder of this vault belongs to another user of this computer, so git does not work in it until you say that it may. (${message})`;
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return "This device is not connected to a network.";
  }
  // What the apps say when no answer came: each of them in words of its own
  if (
    /ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_INTERNET|ERR_NETWORK|ERR_ADDRESS|ERR_TIMED_OUT|Failed to fetch|Load failed|timed out|Request Failed|ConnectException|UnknownHostException|SocketTimeoutException|Unable to resolve host|NSURLErrorDomain|could not connect|Could not resolve host|Couldn't connect|Connection (?:refused|reset|closed)|Network is unreachable|said nothing for minutes/i.test(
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
 * The address of the repository that the settings of git name, as the plugin
 * takes it: over HTTPS where that can be told, and without a password, which
 * is not for the settings. "" where there is none that the plugin can reach.
 */
export function gitAddress(git: GitSettings | null): string {
  const address = httpsAddress(git?.address ?? "");
  if (/^https?:\/\//.test(address)) {
    return address.replace(/^(https?:\/\/[^/@:]*):[^/@]*@/, "$1@");
  }
  return sshAddress(address) === null ? "" : address;
}

/** True for two addresses of one repository, as a host takes them: with a name before the host or without, and with ".git" at the end or without. */
export function sameAddress(a: string, b: string): boolean {
  const plain = (address: string): string => {
    const [, host = "", path = address] = /^https?:\/\/(?:[^/@]*@)?([^/]*)(.*)$/.exec(address) ?? [];
    return host.toLowerCase() + path.replace(/\/+$/, "").replace(/\.git$/, "");
  };
  return plain(a) === plain(b);
}

/** The settings that count: what a person gave, and what git says where nothing was given. */
export function withGit(given: Settings, git: GitSettings | null): Settings {
  const own = gitAddress(git);
  const url = given.url || own;
  return {
    ...given,
    url,
    // The branch is one of the repository that git works with, and says nothing about another
    branch: given.branch || (sameAddress(url, own) ? (git?.branch ?? "") : ""),
    authorName: given.authorName || (git?.authorName ?? ""),
    authorEmail: given.authorEmail || (git?.authorEmail ?? ""),
  };
}

/**
 * Says which of the two ways to sync is taken on a computer, and why.
 * @param version the one of the git program, if there is one
 */
export function wayText(byGit: boolean, git: GitSettings | null, version: readonly number[] | undefined): string {
  if (byGit) {
    return `With git ${version?.join(".") ?? ""} on this computer, in the git repository that this vault is, on its branch${git?.branch === undefined ? "" : ` ${git.branch}`}. What you do with git and what the plugin does are one history, and git has nothing left to say after a sync.`;
  }
  const why =
    git === null
      ? "This vault is not a git repository"
      : git.address === undefined
        ? "The git repository that this vault is follows no other one"
        : version === undefined
          ? "This vault is a git repository, but there is no git on this computer, or one older than 2.25"
          : "The address below is not the one of the git repository that this vault is";
  return `By the plugin itself, as on a phone. ${why}.${git === null ? "" : " Its git does not learn of what is synced: to git, what comes looks like changes of yours."}`;
}

/** True for a sync that a person should see before it does anything. */
export function worthAsking(plan: Plan): boolean {
  // Someone picked with git what the next commit is to hold, and the sync would send the rest too
  if ((plan.staged ?? []).length > 0) {
    return true;
  }
  // What a link leads to is not sent any more: a person is to know before the other devices lose it
  if (plan.links.length > 0) {
    return true;
  }
  // A vault with notes meets a repository with files for the first time, or holds files that give way to it
  if (plan.first && ((plan.take > 0 && plan.send > 0) || plan.replace.length + plan.drop.length > 0)) {
    return true;
  }
  // A good part of what was synced is about to go
  const many = (n: number): boolean => n >= 10 && n * 4 >= plan.tracked;
  return many(plan.removeHere.length + plan.drop.length) || many(plan.removeThere.length);
}
