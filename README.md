# piecemeal-git

An [Obsidian](https://obsidian.md) plugin that syncs a vault with a git repository, on a computer and on a phone.

- **On a computer whose vault is a git repository**, it lets git do the work, in that repository: it fetches, puts both sides together, commits and pushes. What you do with git and what the plugin does are one history, and git has nothing left to say after a sync.
- **On a phone, and on a computer without git**, it speaks the git protocol itself and needs no git program. On a phone it never holds more than a few megabytes at a time: it asks for the commits and the folders first, and then for the contents of the files in small batches. It keeps no second copy of the files. The vault is the copy.

The first row of the settings says which of the two ways is taken on a computer, and why.

## Installing

In Obsidian, open the settings, go to "Community plugins", look for "piecemeal-git", install it and turn it on. Then give it the address of a repository and a token, as told under "Trying it" below. On a computer where git works with the vault already, there is nothing to give: see there too.

Try it on a copy of a vault first.

**Coming from 0.12.1 or before:** those versions followed symbolic links on a computer. See "Links" below for what may have gone to your repository, and look through it. Bring all your devices to the new version.

## What it sends, and where

- It needs a repository on a git host that it can reach over HTTPS, such as GitHub. With most hosts that means an account there, and a token of it. The plugin itself wants no account and no payment.
- It talks to the server of the repository that you name, and to nothing else, with one exception.
- For a repository on github.com it also asks `api.github.com` for the sizes of the files, and `raw.githubusercontent.com` for the parts of files that are too large for one answer. It sends the token to both, since a private repository answers to nothing else.
- The token is kept in the secret storage of Obsidian. It is not written into the vault and not into the settings of the plugin.
- The settings, and how the last sync went, are kept on the device, in the storage that Obsidian gives a vault there. None of it is in a file of the vault. So nothing that syncs the vault takes the settings of one device to another, and no write that goes wrong loses them. They are gone when the data of the app is cleared or Obsidian is installed anew, as the token is: then the address and the token are given again. The app writes this storage a moment after a change, so a setting that was changed in the second before the app is stopped by force is as it was before.
- Up to 0.1.4 they were in the file `data.json` of the plugin, which a sync wrote every time. From 0.1.5 to 0.5.0 a device took its settings from that file once. Since 0.6.0 the file is not read: a device that goes from 0.1.4 or before to 0.6.0 or later at once is given the address and the token again.
- It counts nothing and reports nothing to anyone.
- On a computer it reads files outside of the vault: the settings of git in your home folder, the files that they name, and, where the vault is a worktree or a submodule, those of the repository that it is of. It does so when Obsidian opens the vault, when you open the settings of the plugin, and at each sync. It only reads them.
- On a computer it runs programs: `git`, where it is there, and what git runs (`ssh`, the hooks of the repository, a program that signs commits). Where it syncs by itself and no token is given, it runs `ssh`, or what `core.sshCommand` names, for an address for SSH, and `git credential fill` for one over HTTPS, which tells the login that git keeps. The login goes to the server of the repository and is written nowhere. A token that you give goes to git through its environment, and never stands on a command line or in a file.

## State

What the automated tests do: they sync folders with `git http-backend` in every way that is told below, and ask git about the result (`git fsck`, a clone, `git status`). Syncs are stopped by force after each step and at random moments, connections are cut, and other programs change the vault and the repository while a sync runs. (A disk that is full was tried by hand: nothing was lost, and the sync went on once there was room.) `tests/soak.ts` lets two computers with git, one without, a phone and a person at a terminal change one repository at random, for as long as one likes: no line that anybody wrote may be missing afterwards, and no file outside of the vaults may be read into it or changed.

Where it has run:

| | |
| --- | --- |
| macOS | Obsidian 1.12.4 and 1.16.2, with git and without |
| Windows 11 | Obsidian 1.12.4 and 1.16.2, with Git for Windows and without |
| Linux (Debian 12, on x86-64 and on ARM) | Obsidian 1.12.4 and 1.16.2, with git and without, and 1.12.7 without |
| Android | the app 1.12.4, 1.15.1 and 1.16.2 on an emulated tablet. A tablet that one holds in a hand ran an earlier version, for a first sync of a real vault |
| iPhone, iPad | not at all. How they keep the letters of a name was tried on a Mac |
| git | 2.25, 2.29, 2.37, 2.40 and 2.98 on a Mac, 2.39 and 2.54 on Linux, 2.56 on Windows |
| GitHub | a private repository, over SSH and over HTTPS with a token, with files on both sides of its limit of 100 MB. Four devices, among them a phone that was played from a terminal, synced one after the other and at the same time |

`e2e` holds what drives Obsidian itself, on a computer and on an Android emulator.

## On a computer whose vault is a git repository

This way is taken where the vault is the top folder of a git repository (also a worktree or a submodule), git 2.25 or later is there, and the address in the settings is empty or the one of that repository. Then:

- A sync fetches, puts together what both sides changed, commits what you changed, pushes, and brings the files, the index and the branch up to that commit. It is with the branch that is checked out and the one that it follows. A branch that follows none goes to the only remote, or to "origin".
- What you did not commit goes as a commit on top of what the repository has. Commits that you made yourself go as they are, with a merge commit where the repository went on as well. Nothing is made anew, and nothing is ever pushed by force.
- A text that both sides changed in different lines gets both changes, also where one side gave the file another name (with git 2.38 or later). When both changed the same lines, the sync stops, and you choose in the panel. Until then your files are as they were: git is not left in the middle of a merge, and no file has marks of a conflict in it.
- Files wait in a folder beside the vault until the commit is on the server, and then take their places in one step each. A file that you change in the meantime stays as you have it, and the next sync deals with it. A sync that was stopped at any point is gone on with by the next one.
- If part of your changes is staged and part is not, the plugin asks first. What is staged becomes a commit of its own, and the rest one after it. A sync that started by itself waits for you there.
- While another git is at work (`index.lock`), the sync waits for some seconds and then says so. It never removes a lock. In the middle of a merge, a rebase, a cherry-pick, a revert or a bisect, with a detached HEAD, with a branch named in the settings that is not the one checked out, in a sparse checkout, where a shallow clone does not reach back far enough, and where the repository holds a name that is not UTF-8, it changes nothing and says what to do.
- Hooks run (`pre-commit`, `pre-push`), and commits are signed where git is told to sign them. What a `pre-commit` hook turns away is not synced, and you are told what it said. `.gitattributes`, line ends, modes and Git LFS are as git has them. "Trim notes before sending" is not used in this way.
- A submodule, and a repository inside the vault, are left alone. So is a file that git was told not to look at (`skip-worktree`, `assume-unchanged`).
- The plugin does not change the settings of git, does not touch a stash or another branch, and does not tidy a repository up, neither this one nor one in a folder of the computer that it is sent to. It keeps a folder of its own beside what git keeps, `piecemeal-git` in the folder of git, and nothing in the vault.
- A vault that this plugin synced in its own way before goes over by itself: what it knew of the last sync counts, so nothing is taken for a change of yours that is none, and its folder `.piecemeal` goes to the trash after the first sync that went well.

Obsidian Git, another plugin, works with the same repository. Let only one of the two sync by itself.

## How it syncs without git

This is the way of a phone, and of a computer where the vault is no git repository or git is not there. What it says of files that both sides changed, of the panel and of dropped changes holds for the way with git too.

The device keeps no commits of its own. A sync compares three things for each path: what both sides last agreed on, what the vault holds, and what the remote holds.

- What changed on one side goes to the other.
- A text that both sides changed in different places gets both changes, line by line, as `git merge-file` does. The device does not keep the text as it was, so it asks the remote for it, for a few texts with one request.
- Any other file that both sides changed stops the sync: it takes nothing, sends nothing and writes nothing, and every sync after it does the same until you say in the panel what each such file is to hold. This is so for a file that is not a text, for a text in which both changed the same lines or lines next to each other, and for every file if you turn the putting together off in the settings. Nothing goes by the times of the two versions.
    - The panel lists such files first, under "Changed on both sides". "Keep the repository's" puts the version of the repository in the place of yours, and yours goes where Obsidian puts the files that you delete. "Keep mine" leaves your file as it is, and the next sync sends it as a change on top of the version of the repository. "Compare" shows the two line by line, and each change has three buttons: the lines of the repository, yours, or both. "Save what is chosen" writes what comes of it, and the next sync sends that. With more than one such file, "All: the repository's" and "All: mine" settle all of them at once. Once the last one is settled, the sync starts.
    - The version of the repository is asked for when you keep it or compare it, and not before. Kept for several files at once, the versions come with as few requests as their sizes allow. While a file waits, a sync does not ask the repository anything.
    - A file can also be settled by hand. Once it holds, to the byte, the version of the repository or what both sides last agreed on, or is gone, it waits no more. With the second and the third the next sync takes the version of the repository, as it takes a change over a removal.
    - If the repository changes the file again after you kept yours, and before that went to the repository, the next sync stops at it again, with the newer version of the repository.
    - This came in 0.8.0. Up to 0.7.1 the version that was changed later kept the name, or the version of the repository did, and the other one was kept beside it as a copy. Such copies stay where they are, and the panel lists them as before.
- A sync that is stopped while it takes files leaves files with a new time that this device never changed. So before a sync writes the first file that it takes, it notes on the device what it is about to write. The next sync knows a file that holds exactly that: it is the version that the repository had then, and no change of this device. Such a file is not sent back, and does not stand against a newer version of the repository. A file that holds something else may have been cut off as it was written: if the repository changed it as well, the sync stops at it, also where it is a text, as what is missing of it would look like lines that were taken away. Nothing is noted at a first sync, where the repository is right about every file that differs. A text that a sync puts together is noted before it is written too: one that was cut off then is not put together again, and the sync stops at it.
- At the first sync of a vault with a repository, nothing has been agreed on yet. Each side gets what only the other has, and a file that both have is as the repository has it afterwards, with no copy. A note of yours that gives way goes where Obsidian puts the files that you delete. So the settings that Obsidian makes for a new vault do not stand in the way of the settings that the repository holds. A first sync that was cut off goes on as a first sync.
- A note that you changed, a file whose name ends in `.md`, is sent without the white space that nobody sees: spaces and tabs at the ends of its lines, and empty lines at its end. It ends with one line break, with the line breaks that it has. Two spaces that end a line in Markdown go too. "Trim notes before sending" in the settings turns this off, and is on at first. The setting is kept on each device for itself.
    - Only what is sent is trimmed. The note on the device stays as it is, so that a sync does not write into a note that you type in, and does not give it a new time.
    - A note that holds, to the byte, the version that was agreed on or the one of the repository is no change of yours, and is not trimmed: a note of the repository keeps its white space until a device changes it.
    - A note that differs from the version that was agreed on only by such white space, as after an editor or a plugin trimmed it, is no change of yours where that version has none. So the version of the repository takes its place when it comes, and the sync does not stop at it.
    - A text that both sides changed is put together from your note as it is sent, and a note that you keep, or put together in the comparison, is sent so too.
- A change wins over a removal.
- A device that only reads can drop all of its own changes: "Drop changes of this device" in the settings, which is off at first and kept on each device for itself. Then nothing that the device changes, makes or removes is sent. Each sync puts the version of the repository back: a file that the device changed or removed holds it again, and a file that the repository does not have goes, a new file above the limit too, with nothing written into `.gitignore`. A file that another device changed as well takes the version of the repository, also a text that could be put together, and the sync does not stop at it. Files that waited for a person when the setting was turned on take it too. What gives way goes where Obsidian puts the files that you delete, and the notice and the panel name the files. At a first sync, what the vault holds and the repository does not goes as well.
    - "Drop changes of this device: path" says where. It is empty at first, which is the whole vault. With paths in it, the changes are dropped there and below only, and everything else is synced as always.
    - The paths are regular expressions with commas between them, such as `Daily, Work/Reports, .*\.png`. Each has to fit the whole path of a file, or of a folder that holds it, from the top of the vault, and tells capital letters from small ones: `Daily` is that folder with all in it, and neither `Daily2` nor `Work/Daily`. A comma that belongs to a path is written as `\x2C`.
    - With something in it that is no regular expression, a sync stops before it does anything and says so. From Obsidian 1.13 on the setting says so itself, and does not take it.
    - Before the first sync of a vault, a dialog names what is dropped.
    - What this plugin needs to go on is not removed where the repository does not have it: its own files, and the list of the plugins that are on. They are not sent either.
    - A file that is moved from elsewhere into such a path is a removal there and a new file here. The removal is sent, and the new file is dropped.
    - While a file outside of the paths waits for a person, nothing is synced, and nothing is dropped either.
- A name that is a file on one side and a folder on the other is kept on both: what is here keeps the name, and what the remote has goes beside it, as `name (conflict 2026-11-22 0915)`.
- What the device changed becomes commits on top of the remote, each with about 4 MB of content on a phone and 32 MB on a computer. The history of the branch stays a line.
- If another device sends something while a sync runs, the remote refuses what this one sends. The sync then looks at the remote again and goes on from there, up to three times.
- A file or a folder that gets another name is a removal and a new file to the sync, as it is to git. What it holds is not sent again: the remote has it already.
- A folder that loses its last file to a sync is removed. One that still holds something, such as a file that is not synced, stays.
- A file that was changed in the three seconds before a sync is read again by the next one. Its size and time alone would not tell a second change in the same moment.
- What you typed in an open note and Obsidian did not save yet is saved as the sync starts, and once more right before that note is written over.
- A file that is changed while its version of the repository is on its way is left as it is: the file is looked at once more right before it is written over. The next sync deals with it. A file that comes in pieces is looked at before the first piece only.
- The `.gitignore` of the vault and the `.gitignore` files of its folders say what is left out, read as git reads them. A file that the repository tracks stays tracked.
- A `.gitignore` that a sync is about to take from the repository counts in that sync already. So a vault that meets a repository for the first time does not send what the repository leaves out, and a rule that another device added holds for what this one made in the meantime.
- A phone and most computers take `Note.md` and `note.md` for the same file, and git does not. A file of the repository whose path differs only in capital letters from one that the vault holds is left out of the vault, and you are told. It stays in the repository as it is. A name that changes only its capital letters, on either side, is a change of name like any other.
- An iPhone, an iPad and a Mac keep a name like `한글.md` or `é.md` with each letter taken apart into its parts, whatever the name was written as, and git keeps a name as it is given. On those devices a file of the vault has the name that the repository has for it, and a new file is sent with the letters of its name in one piece, as git does on a Mac. So a name does not change in the repository by going through such a device.
- A sync that finds nothing to do is short. For a note that Obsidian knows to be as it was, the disk is not asked. While the remote has not moved, its files are known from one file, also after this device moved it by what it sent. On an emulated phone such a sync of a hundred notes took a tenth of a second.
- What the vault has to be asked, it is asked a few things at once: which files a folder holds, how large a file is that Obsidian keeps no list of, what a file holds that is not as it was. A phone takes its time for each answer, whatever is asked, and the answers do not wait for one another. The asking starts while the remote is still asked where its branch is. Files are written one after the other, as before.
- A file and a folder are asked for once, and a second time only when that fails, to tell one that is not there from one that cannot be read. A file that was written and looked at is not asked for its size again. A sync that changed nothing writes nothing: what was agreed on stays in its file as it is.
- A note that is changed behind the back of Obsidian, by another app while Obsidian does not look, is sent once Obsidian has seen the change, which it does when it comes to the front again.
- Every file that a sync writes is looked at afterwards, and written again if it does not have the size it should have. A file that cannot be written at all is taken out again and asked for by the next sync, so that a file that is cut off is never taken for a change of yours. A commit or a folder that the plugin kept and cannot read any more is asked for again.
- A file that was left out of the vault is looked at again by every sync, and comes when what kept it out is gone: the other file of its name was removed or renamed, or the limit was raised above its size. As long as it stays out, a sync asks the repository nothing about it and tells you nothing more.

### Branches

- The sync is with one branch: the one that the settings name, or else the one of the last sync, or else the one that the repository opens with.
- When you name another branch that the remote has, the vault goes over to it: it takes what that branch has otherwise, and what you had not sent yet goes onto that branch.
- When you name a branch that the remote does not have, the branch is made where the last sync left off, with the history up to there, as `git switch -c` and a push would.
- When the branch of the last sync got another name on the remote and the settings name none, the sync goes on with the branch that the repository opens with now.
- When the branch is gone from the remote, the vault stays as it is and is sent anew, as a branch without a history. Nothing is removed from the vault because of it. On a device that drops its own changes the sync stops instead and says so, and it does so with a repository that has nothing in it yet.

### What it keeps

The plugin keeps what it knows in the folder `.piecemeal` of the vault: commits, folders, one file that says what was agreed on and, while a sync takes files, what it is about to write, and one that lists the files of the commit that the remote was at. Without that folder, the vault meets the repository as at a first sync. With a file in it that cannot be read, the vault joins the remote anew: nothing is removed on either side, each side gets what only the other has, and the sync stops at a file that differs until you say which version it is to hold. Neither that folder, nor what git keeps under the name `.git`, at the top of the vault or in any folder of it, nor the file in which the plugin kept its settings before, nor the trash of Obsidian, nor the two files in which Obsidian keeps what is open on a device are ever synced. What the repository has under those names stays there and is not taken.

## Links

A symbolic link is a link of the repository (as `git add` has it), and never what it points to. No sync follows one: a file outside of the vault is not read, sent, written or removed, also where a folder on the way to a file is a link.

- **On a computer**, in both ways, links are sent as links and made as links. Obsidian itself does follow them, so you can go on to read a linked folder in it.
- On Windows a link can only be made with the right to do so (developer mode, or an administrator), and Git for Windows makes none unless `core.symlinks` is on. Without that a link is a file that holds where it points, as git has it there. A junction is left alone with all that is behind it, and the panel names it: git would take it for a folder and send what is behind it.
- **On a phone** a link of the repository is a file that holds where it points. A phone has no way to make one, and the app has no way to tell one. Another place written into that file goes back as a link. More than one line, or a text that is too long for a place, makes it a file, for everybody.
- A link that gives way to what the repository has goes to `.trash` in the vault if it is in no commit.

Up to 0.12.1 a computer followed links: what a link pointed to went to the repository as files, also from outside of the vault, and what came for such a file was written to where the link pointed. If a vault of yours has links:

- Look through the repository for files that you did not mean to send. They stay in its history after they are removed from it. For something secret, change the secret first, and then have the history rewritten (`git filter-repo`) and the old commits removed by the host.
- The first sync of this version asks before links take the place of those files in the repository. What the links point to stays as it is.
- Bring every computer to this version. An older one would follow the links again.

## Large files

**On a computer there is no limit of the plugin.** Only the server has a say.

- What the server turns away for its size stays in the vault, everything else goes, and the panel names the files with what the server said. They are not written into `.gitignore`. They are tried again when they get smaller, and after 30 days. GitHub takes no file above 100 MB and no more than 2 GB at once: more than 500 MB goes as more than one commit.
- With git there is nothing else to say. Without it, a file is held in memory three times over while it is sent. So a file above an eighth of the memory of the computer, or above 1.9 GB, is left out, and you are told. Use git for such files.
- A file that a phone wrote into `.gitignore` as too large, in the part that the plugin keeps, is sent by the first computer that has it, and its line goes.
- To keep large files out of the history, use Git LFS. The plugin does not turn it on by itself. With git, a vault that uses it works as it is.

**On a phone** a file is held in memory whole, and an app that takes too much is ended by the phone.

- A new file above the limit (20 MB unless you change it) is not sent. Its path is written into a part of `.gitignore` that the plugin keeps, between two marker lines, and you are told. The file stays in the vault.
- A file of the repository above the limit is asked for in ranges of bytes and written piece by piece. The pieces are added up to the id that git gives the file, and a file with another id is not put into the vault. This works on GitHub, which has a way of its own to tell sizes and to give a part of a file, and with a token.
- Another server is asked for the sizes as git asks for them (`object-info`). Where it answers, a file above the limit is left out of the vault, and you are told. The server that comes with git answers once `transfer.advertiseObjectInfo` is set.
- A server that does not answer, as those of GitLab and Codeberg, does not tell how large a file is before it sends it, so there a file comes in one piece, however large it is. The size is guessed from the files of the same kind that came before it. If the app is ended by such a file twice, the file is left out from then on, you are told, and the rest goes on.
- A tracked file that grows above the limit on the device is not sent. The repository keeps its version, and every sync says so.
- A tracked file above the limit that gets another name on the device keeps what the repository has for it, under the new name. It is too large to be read, so it is known by its size: a new file above the limit that has, to the byte, the size of a tracked file that is gone is taken for that file.
- A file above the limit that the vault holds before it was ever synced, and that the repository has under the same name, is no new file. If it has the size of the one of the repository to the byte, it is taken for that file. If it has another size, the one of the repository takes its place at a first sync, where its size is known. Otherwise both stay as they are, and every sync says so.
- A file of the repository above the limit that cannot come, under a name that the vault holds a file of: both stay as they are, and every sync says so. If the vault changed its file too, the sync stops at it. "Keep the repository's" takes the version of the repository in pieces where it can come so, and says that it is too large where it cannot.

## Encrypted files

A repository can hold some of its files encrypted, while every device has them as they are. It is done in the way of [git-crypt](https://github.com/AGWA/git-crypt), which is what a computer needs for it. A phone, and a computer without git, need nothing but the key: there the plugin does it itself, and what it writes is the same to the byte.

Which files those are is said in `.gitattributes`, by any pattern that git knows there:

```
Diary/*.md filter=git-crypt diff=git-crypt
```

**Turning it on.** First bring all your devices to a version that knows of this (0.14.0). An older one takes an encrypted file for a file like any other: it writes it into the vault as it is in the repository, and **sends a new file of such a pattern as it is, for everybody to read who can read the repository**. The first sync of a new version with the key puts right what the vault holds. What was sent stays in the history.

1. On a computer, in the repository: `git-crypt init`. Write the lines into `.gitattributes`, then `git add --renormalize .`, and commit both. `git-crypt status` says which files are encrypted. An empty file is not.
2. `git-crypt export-key - | base64` writes the key as text. **Keep it where you find it again without this repository**, such as in a password manager, and not only in a file that it encrypts.
3. On a phone, put that text into "Key" in the settings of the plugin. It is kept in the secret storage of Obsidian, as the token is, and is not synced.
4. On another computer: `git-crypt unlock <file of the key>`. Where git does the sync, the key in the settings is not used.

The first files have to be encrypted by a computer. As long as the repository holds none, a device without git leaves the files of such a pattern as they are on both sides, since it has nothing to tell by whether its key is the right one.

**What a device without git does then:**

- Without a key, or with another one than that of the repository, it leaves these files as they are on both sides, and says so after each sync. Everything else is synced. Nothing is sent as it is because a key is missing.
- A file that was encrypted once stays so, also where its line in `.gitattributes` gets lost on the device. It ends when a computer sends the file as it is.
- What cannot be decrypted, as it is cut off or damaged, does not get into the vault. You are told, and the rest goes on.
- What both sides changed is put together as in any other note, and you are asked where that cannot be. Git by itself does not do so on a computer: to it, two encrypted files are two files that differ, unless it is given a merge driver that decrypts them first.
- An encrypted file above the limit for large files is left out, as it cannot come in pieces.
- It has one key. Files of a second key, one with a name (`filter=git-crypt-<name>`), are left as they are.
- A link by the name of such a file is left as it is on both sides: git does not encrypt links.

On a computer with git, a sync stops where these files would go as they are because the repository was not unlocked, and it goes by the `.gitattributes` that come with it as well as by those that are there. Git itself does neither: it commits them as they are, without a word. What you stage or commit yourself is as git has it, and goes so.

Where a file and a folder have the same name, the file gets another one (`name (conflict …)`). If the pattern does not fit the new name, the sync stops and says so, on every device, since the file would go as it is. Rename one of the two, and sync again.

**If the key is lost** on all devices, nobody can read what the repository holds of these files, and nothing brings it back. What is in the vaults is not encrypted, so any vault that still has the files is what to begin anew with.

**What it does not protect:**

- What the repository held before. The old commits have the files as they were. To be rid of that, change what was secret, or have the history rewritten and the old commits removed by the host.
- Names, sizes, and when a file changed. Anyone can also see that a file is again what it was before, since the same text is always encrypted to the same bytes.
- The devices. In the vault the files are as they are, for Obsidian, its other plugins and every program that can read the vault. The key lies in the folder of git on a computer.
- Against a key that got out. There is no way to take a key back: it opens all that was ever encrypted with it.

## Trying it

From a terminal, into any folder:

```bash
TOKEN=... node tests/try.ts https://github.com/you/vault.git /some/folder --read-only
```

`--read-only` stops the sync before it would send anything. Without it, what the folder holds and the repository does not is sent.

For a phone to sync with a repository on your computer, with no host and no token in between, `node tests/serve.ts <folder> [port]` serves the repositories of a folder to the devices of your network. The top of that file says how to make a repository there.

In Obsidian: build, then copy `main.js`, `manifest.json` and `styles.css` to `.obsidian/plugins/piecemeal-git/` of a vault, turn the plugin on, and give it the address of the repository and a token. The token needs to read and write the contents of that one repository. "Check" in the settings asks the server for its branches and changes nothing, so you see that the address and the token are right. Then run the command "Sync with the repository", or press the icon of the ribbon.

On a computer whose git works with the vault already, all of this is there without you: the address, the branch, and the name and email of the commits are what git says, and follow it when it says something else. What you give in the settings goes before it, and what you empty there is as git says again.

- The remote and the branch are those that the branch checked out here follows.
- No token is needed where git can do without one. The plugin reaches the repository as git does: with your key for SSH, or with the login that git keeps for HTTPS. When you open the settings, the server is asked whether that lets you write. If it does, the button for the token is turned off. A token that is given is used in place of it.
- Nobody is asked for a password while a sync runs. A key with a password has to be in the agent of ssh, and the server has to be one that ssh knows.
- For what the settings of the plugin show, files that the settings of git name with `include` are read, and with `includeIf` where the condition is on the place of the repository (`gitdir`). Other conditions, the settings of the whole computer, and those of a single worktree (`config.worktree`) are not looked at. Nor is a `pushurl`: the address to fetch from is used for both.
- Where the plugin syncs by itself without a token, GitHub is not asked for the sizes of the files, nor for a large file in pieces.

A computer that syncs without git though the vault has a `.git` (there is no git program, or the address in the settings is another one) leaves that `.git` as it is. To git, what comes then looks like changes of yours.

The token goes to the server as git sends it, as a password. GitHub and GitLab take it under any name. A host that wants the name of your account with it gets the name from the address: `https://name@host/you/vault.git`.

A sync can also start by itself: every so many minutes, and when Obsidian has opened the vault. Both are in the settings and are off at first. Such a sync says nothing while it runs. Afterwards it tells you only that it took something, that something asks for your attention, or that it failed, and a failure is said once and not every few minutes.

The files that Obsidian keeps for one device, `workspace.json` and `workspace-mobile.json` in its settings folder, change whenever you open a note. The plugin never syncs them.

Try it on a copy of a vault first.

## What you see

- While a sync runs, a notice says how far it is, and the icon of the ribbon turns. The desktop app also says it in the bar at the bottom, and there it says afterwards how long ago the last sync was. Pressed, it opens the panel.
- The plugin has a panel in the right sidebar, with its icon among the tabs there. It is there also where the ribbon is hidden or folded into a menu, as on a phone and a tablet. The panel says how the last sync went and how far one is that runs, has a button that starts a sync, and lists the files that wait for you, what changed in the vault since, and what the last sync did. It is the one place for all of it: the notice of a sync, the bar at the bottom and the command "Open the panel in the sidebar" open it. It is put there once, the first time the plugin runs in a vault. You can drag it into the left sidebar or close it, and "Open the panel in the sidebar" brings it back. There is one panel only: a second one is closed.
- A sync that went well says in a line what it took and sent, and the line goes away by itself. One that left something to look at stays until you close it, and has a button that opens the panel. The icon then has a dot.
- After a sync that stopped at files changed on both sides, the notice names them and says that nothing is synced until you choose in the panel what each of them is to hold. The icon of the ribbon has a dot, and the bar at the bottom says that the sync stopped. A sync that started by itself and finds the same files still waiting says nothing more.
- The panel lists the files that are not as they were at the last sync: the ones that hold something else now, the new ones and the ones that are gone. The device has no commits of its own and nothing that is set aside for one, so "since the last sync" is all that there is to compare with. The list is made from the vault alone. It follows what you change while it is on the screen, and is made anew when it comes onto the screen after something changed. While it is out of sight the vault is not looked at for it, and after a sync that sent all there was, it is known to be empty without a look.
- A file of that list that you press shows what changed in it, line by line, as `git diff` does: the lines that were taken away and added, with three lines around each change. The lines that are the same on both sides are folded, and a fold opens when you press it. The rows are drawn as they come into sight, so a long comparison is there at once.
- What changed can be taken back, as `git restore` does. Tick files of the list and press "Revert": a changed file holds again what it held at the last sync, a new file is removed, and a removed one is there again. The plugin asks first, and names the files. What a note holds now goes where Obsidian puts the files that you delete, so it can be had back. No sync starts while files are reverted, settled or saved from a comparison, and none of these starts while a sync runs.
- A part of what changed in a file can be taken back too. In the comparison of a changed file each change has three buttons: the lines as they were, yours, or both. Every change starts with yours, and "Save what is chosen" writes what comes of it. "Revert the whole file" is under the comparison.
- To revert, the repository is asked for what the files held, for all of them in as few requests as their size allows. Nothing is touched before the answer is there, so without a network nothing happens. A file that was above the limit of the settings at the last sync is left as it is.
- The device does not keep what a file held at the last sync, so the repository is asked for it when a comparison opens. Without a network the list is there and a comparison is not, except for a new file.
- A file that is not a text, and on a phone one that is larger than 5 MB as it was or as it is, says "Diff not supported".
- Two texts that differ in many lines are compared piece by piece, between the lines that both have exactly once, as `git diff --patience` does. So a text of 5 MB and a hundred thousand lines with thousands of changes is compared in about a tenth of a second on a computer, and what the comparison holds besides the two texts stays small. A piece that is too far apart by itself is shown as one change, and the comparison says so.
- The panel lists the files of the last sync by what was done with them: taken, sent, put together, removed. A file that you press shows what the sync changed in it, line by line: the file as the two sides had agreed on it before the sync, and as the sync left it, as `git diff` shows two commits. Both are in the repository, so it is asked for them, both in one request. Where the vault still holds the file as the sync left it, that is read from the vault, and only the version before is asked for. "Open the file" is under the comparison. A copy that is still beside its file shows how the two differ, as "Compare" does. A file that the sync left as it was, as one too large to send, opens when you press it.
- The same list shows every file of the vault that has a copy beside it, with three buttons: one that a name that is a file on one side and a folder on the other left, or one that a version up to 0.7.1 made for a file that both sides changed. "Compare" shows how the two differ, line by line: a line that only the repository has, and one that only the copy has. Both are in the vault, so that needs no network. "Keep the repository's" removes the copy, and "Take the copy" puts the copy in the place of the file. The two are under the comparison as well.
- In that comparison each change has three buttons of its own: the lines of the repository, those of the copy, or both. Every change starts with the lines of the repository. The lines that a choice keeps are green, and the ones that it leaves out are struck through. "Save what is chosen" writes the text that comes of it into the file, and the copy goes. A choice restyles its own change only, however long the comparison is. The next sync sends what you chose. The copy goes to the other devices as well, so the list is the same on each of them, and any of them can choose.
- Before the first sync of a vault that holds files with a repository that holds files, and before a sync that removes ten files or more that are a quarter of all, a dialog says what is about to happen and waits for you. Before a first sync it names the files that give way to those of the repository. A sync that started by itself does not do such a thing: it stops, and tells you to start one yourself.
- A plugin reads its settings when it is turned on, and keeps them in mind. Many write what they have in mind into their file whenever something changes, as a folder that goes or gets another name, and would write over what a sync brought them. So a plugin whose files a sync is about to write or remove is turned off before the sync touches the vault, and on again when it is done: then it reads what came, its code too if that came. This plugin stays on, as it is the one that syncs, and a plugin that is off stays off. Taking back what changed and saving what is chosen in a comparison do the same. Obsidian turns plugins off and on in this way for its own command that loads a plugin anew. It is no part of what Obsidian promises to plugins: where Obsidian has no such way, nothing is turned off, and the notice below asks to open Obsidian again.
- Obsidian reads its own settings, and the code of this plugin, when it starts. After a sync that took some of them, or the files of a plugin that could not be turned off or on again, the notice stays and tells you to close Obsidian and open it again. Until then Obsidian goes on with what it read, and writes that back when you change a setting.
- The list of the plugins that are on is a file of the settings too, and a sync takes the one of the repository. If that list does not name this plugin, the plugin adds itself to it again, and the next sync sends the list. Otherwise the plugin would be off the next time Obsidian starts.
- A file that another device removed goes where Obsidian puts the files that you delete, as its settings say: its trash, the one of the system, or nowhere.
- A folder can be open in two windows, as where a symbolic link leads to it: Obsidian takes that for two vaults, each with settings of its own. The two windows then sync, revert and settle one after the other, and what is typed in one of them is saved before the other writes over that note. One waits for up to 20 seconds, and then says that the other is at work, as it is while a dialog of it waits for you. A sync that started by itself says nothing of that and leaves it to the other one.
- A sync that failed says what to do where that is known: give a token, look at the address, connect the device. If the server turned away what was sent, it says what the server said about it.
- What the server turns away is sent again after a moment, up to three times: a server that is still at work on what it got turns away what comes right after.

## Not done yet

- It has not run on an iPhone or an iPad, and this version not on an Android device that one holds in a hand.
- All that the plugin says is in English.
- What changed in the repository and was not taken yet is not shown before a sync, and neither is what a file held at an earlier sync than the last one.
- What gives way at a first sync, what another device removed, and what you revert goes where Obsidian puts deleted files. With Obsidian set to delete for good, and for a file that Obsidian puts into no trash, that is nowhere. The trash of Obsidian inside the vault is a hidden folder that is not synced.
- Two windows of one Obsidian take turns with a folder that both have open. Two Obsidians with a profile each, or on two computers that share the folder, do not know of each other: let only one of them sync, or changes can get lost.
- A device that keeps the letters of a name apart cannot hold two files whose names differ in this only. The second one is left out of the vault, like one that differs in capital letters only.

Without git, as on a phone:

- A sync that is stopped by force in the moment in which it writes a file can leave that file cut off. If the repository changed it too, the next sync stops at it then, and you choose. At a first sync that goes on, the version of the repository takes its place.
- With changes dropped, a plugin list from the repository that does not name this plugin is dropped back to that list by each sync, and this plugin adds itself to it again each time.
- A name of a file or a folder in the repository that is not UTF-8, as an old Windows may have given it, stops the sync, which says so. It has to get another name on a computer first.
- A line of `.gitignore` counts for a name with the same capital letters only, as with git on Linux. Git on a Mac and on Windows does not tell them apart.
- Files that a repository keeps with Git LFS come as the small files that stand for them.
- The server has to speak version 2 of the git protocol, which git has done since 2018, and name its objects with SHA-1.
- A repository inside the repository stays in the repository and is not made in the vault.
- A file above the limit that is changed twice in the same moment, to the same size, is not seen as changed.

## Development

You need [Node.js](https://nodejs.org) 24 or later, and git.

```bash
npm install
npm run check   # type check, lint, and tests
npm run build   # type check, then the main.js of a release
```

A release is made by a tag with the version of `manifest.json` as its name. GitHub then checks and builds the plugin, attests that `main.js`, `manifest.json` and `styles.css` were built there from this source, and puts them into the release. The directory of Obsidian finds a new release by itself in time, and at once when "Check for new releases" is pressed on the page of the plugin at community.obsidian.md. It then reviews the release.

- `src/git` holds both ways to sync: `sync.ts` with the git protocol and the objects, and `repository.ts` with the git program. It knows nothing about Obsidian and starts no program itself, so its tests run with plain Node.js against a git server on the same machine.
- `src/platform` holds how the plugin reads and writes files, links among them, talks to a server, finds and runs programs on a computer, does heavy work beside the app, turns other plugins off and on inside Obsidian, and has windows take turns.
- `src/main.ts` is the plugin: the commands, the icon, and what it tells you while a sync runs and after it.
- `src/ui` holds the settings and how they are kept, the dialogs, the panel of the sidebar, the comparison of a file, and the words that the plugin says. `styles.css` is how they look.
- `tests` holds what runs on Node.js only and is no part of the plugin: the git server of the tests, files that behave as those of a phone or of Obsidian do, a script that syncs from a terminal, and what measures.
    - `node tests/soak.ts [seconds] [seed]` lets devices change one repository at random.
    - `node tests/bench.ts [notes]` times the kinds of sync on a vault of that many notes. `node --expose-gc tests/diffbench.ts` times the comparison of two texts of 5 MB, and says how much it holds.
- `e2e` runs the built plugin inside Obsidian: `desktop.ts` on a computer, `android.ts` on an emulator. The top of each file says how.

## License

[MIT](LICENSE)

The `main.js` of a release includes [pako](https://github.com/nodeca/pako), which reads and writes what git keeps compressed. It is under the MIT license and the Zlib license.
