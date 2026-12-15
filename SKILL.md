---
name: "agent-temp"
description: "Use whenever an agent needs scratch space or a scratchpad, including downloads, extracted archives, generated test files, isolated builds, evals, temporary clones or worktrees, temporary logs and caches, or any file the agent will not keep. Also use before finishing a task that used temp or deleting any of it, including secrets and lock or slot folders. Use it to see what fills agent temp, find stray temp folders, or recover work from an old temp folder. Keeps scratch files together, guides agents through cleanup, and backs up unique Git work before pruning stale folders."
compatibility: "Requires Node.js 18 or later. The GitHub route also requires npm and network access when uncached."
metadata:
  author: "Leeor Nahum"
  version: "4.0.0"
---

# Agent Temp

For scratch space or a scratchpad, use one task folder under the root. Reuse it across retries. Run `clean` on your own temp as soon as it is no longer needed. Before finishing, even after failure, check what remains. If someone still needs files, hand over their paths. Name who will run `clean` and give that person the task folder path too. Otherwise run `clean` on your task folder, never the scratchpad itself.

| System | Root |
| --- | --- |
| Windows | `C:\AgentTemp` |
| macOS and Linux | `/tmp/agent-temp` |

## Before Creating Temp

Start each task that needs temp with the [script](scripts/agent-temp.mjs). Never make a folder directly under the root yourself. `new` prunes stale temp, creates your folder and prints its path. Use that path for everything temporary in the task, and keep it for `clean`.

Either of these, whichever is available:

```bash
npx --yes github:LeeorNahum/agent-temp-skill new "<short task label>" --harness "<harness name>"
node scripts/agent-temp.mjs new "<short task label>" --harness "<harness name>"
```

The first command runs from the public repository when the skill came without local files. The second runs the installed copy from the directory holding this SKILL.md and works offline. `--harness` is optional and names the product running the agent, in lowercase.

When the harness already gives the session a scratchpad under the root, as the table in Where Each Harness Puts Temp says, run `prune` instead of `new`, create your own subfolder in the scratchpad, and keep its path for `clean`.

```bash
npx --yes github:LeeorNahum/agent-temp-skill prune
node scripts/agent-temp.mjs prune
```

`prune --dry-run` shows what it would do, and `--list` lists everything it deletes rather than the biggest. `--root <dir>` and `--max-age-days <n>` change the root and the age limit, which is 14 days for a whole folder. `root` prints the root path. `--help` lists everything.

When the prune keeps an old folder, it says which and why, and `new` notes how many in one line on standard error. Run `prune --dry-run` to see which and why, tell the user once, and leave the folder. It stays until the user settles what holds it.

## Seeing What Is In Temp

`report` lists the root's entries, biggest first, with each one's size, age, and whether the next prune keeps, backs up or deletes it. It also names possible stray temp outside the root. For what it strips inside kept folders, run `prune --dry-run --list`. It sizes every file, so on a large root it takes a few minutes. Say so before running it:

```bash
npx --yes github:LeeorNahum/agent-temp-skill report
node scripts/agent-temp.mjs report
```

Tell the user about each folder it names outside the root, and leave it where it is, since a task may still be using it or hold work worth keeping.

## Where Each Harness Puts Temp

| Harness | Place |
| --- | --- |
| Claude Code | A private task subfolder in the session scratchpad when it is under the root. Otherwise a per-task folder from `new` |
| Claude Code subagent | A per-task folder from `new`, since it shares its session's scratchpad |
| Codex | A per-task folder from `new` with `--harness codex`. It has no scratchpad |
| T3 Code | Each agent it runs follows that agent's own row above. T3 Code's own folders, the working folder of each chat started without a project and its worktrees, stay where it puts them, since the app manages them |
| Any other | A per-task folder from `new` with the harness's name |

Each parallel session or subagent uses its own folder, never a sibling's.

Use installed tools, shared caches, and inputs handed over to you in place. Download what only this task needs, such as a container image or a toolchain, once into your folder, and reuse it across retries.

Claude Code puts its scratchpad under the root once `CLAUDE_CODE_TMPDIR` is set to the root before the session starts. When the `env` block of its user settings (`settings.json` in `~/.claude`, or in `CLAUDE_CONFIG_DIR` when that is set) has no `CLAUDE_CODE_TMPDIR`, add it there with the root as its value and leave the rest of the file as it was. It takes effect from the next session. The prune covers the `claude` (Windows) or `claude-<uid>` (macOS and Linux) folder Claude Code adds beneath it, one session at a time. Claude Code asks the user to approve some shell deletes in every permission mode, bypass included, so a shell delete in temp can hold a task until the user answers.

## Removing Temp

Use only `clean`, even for one file, clone, worktree or downloaded model. Pruning is a backstop for unfinished cleanup.

Never use `rm`, `rmdir`, `Remove-Item`, `find -delete`, or other shell deletes. They can stall for approval and leave worktrees listed in Git. Never run `git worktree prune` to tidy up. A missing worktree may have moved or be live on another machine. If a worktree you made is gone because you shell-deleted it, run the command `clean` prints for it. Otherwise, or if it prints no command, tell the user. Clean a clone together with its worktrees or after them. `clean` refuses a clone with a worktree it cannot find inside the path, and says why.

`clean` deletes exactly what it is given, uncommitted changes and unpushed commits included, and keeps no backup. Move anything worth keeping into the project it belongs to first. Pass it the path, and the same `--root` that `new` was given, if any. Run it from outside the folder it removes, since it cannot delete the folder it runs in:

```bash
npx --yes github:LeeorNahum/agent-temp-skill clean "<path>"
node scripts/agent-temp.mjs clean "<path>"
```

It acts on exactly the path it is given:

- A file or folder directly under the root, or inside a folder there, is deleted, except the `claude` or `claude-<uid>` folder, the `expiring-backups` folder, and what they hold.
- A file or folder inside a scratchpad is deleted.
- A scratchpad itself is emptied for every agent sharing it and left in place.

`clean` refuses other paths with exit code 2. It tries to remove each worktree it deletes from its repository's list. Report any stale or unchecked worktree entry it names. An unreadable path or, on Windows, an open file stops deletion with exit code 3. Retry once the open file is closed. Exit code 1 means a delete failed partway, and the message names what is left. `clean --dry-run` reports what it would delete without the open-file test, and changes nothing. Resolve any failure before finishing or tell the user what remains and where.

`clean` cannot tell which task a folder belongs to, so give it only your own paths or those explicitly handed over to you. A lock or slot that another tool or script hands out goes back through that tool, and when it has no release command, leave it and tell the user.

## Getting Work Back From A Backup

Before deleting an old folder, the prune backs up Git work that exists nowhere else. Backups stay in the root's `expiring-backups` folder for 60 days. To get work back from one, read [Getting work back from a backup](references/restore.md).

## Rules

- Anything worth keeping past the task is moved into the project it belongs to before its temp is deleted, never left in temp. The prune removes whatever an agent leaves.
- Worktrees and clones an agent makes itself live in its own task folder or private scratchpad subfolder and go with `clean` once they are no longer needed. A harness's own worktrees stay where that harness puts them, since the harness tracks and cleans them.
- Beyond the root above, never create folders at the root of a drive, in the home folder, or directly in the OS temp folder.
- Pass every path in the form the receiving program expects. A POSIX-style drive path such as `/c/...` handed to a Windows program creates a stray folder on the current drive, so convert it first.
- Evals and isolated builds go in a per-task folder too. A folder under the home folder inherits the user's own agent skills and settings from its ancestors.
- Keep no secrets in temp once they are no longer needed. Remove credentials, tokens, and private data with `clean` at that moment. If cleanup fails, tell the user which secret remains and where, never its value.
- Pruning judges age by the newest file inside a folder, so a running task's folder is safe while it writes files. An old folder holding a Git checkout or repository, at any depth, with work that exists nowhere else, such as uncommitted changes, untracked files that are not ignored, stashes, or commits on no remote, is backed up first, and deleted only once the backup is written and read back. The prune keeps it instead, and says why, when the backup would be over 100 MB, when saving fails, or when a backup could not put the work back as it was. `--help` lists those cases.
- Whatever keeps the rest of a folder, once its newest file is a day old the prune deletes the rebuildable output in it: `node_modules`, framework build caches such as `.next`, PlatformIO `.pio/build`, ignored build folders, and downloaded model caches. Folders holding tracked files or repositories stay. Move hand edits out of generated folders first. `prune --dry-run` reports it.
- Never change or delete another task's folder or its contents except for paths explicitly handed over to you.
