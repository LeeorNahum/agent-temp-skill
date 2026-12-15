---
name: "agent-temp"
description: "Use whenever an agent needs scratch space or a scratchpad, including downloads, extracted archives, generated test files, isolated builds, evals, temporary clones or worktrees, temporary logs and caches, files a program creates in system temp, or any file the agent will not keep. Also use before finishing a task that used temp or deleting any of it, including secrets and lock or slot folders. Use it to see what fills agent temp, find stray temp folders, or recover work from an old temp folder. Keeps scratch files together, guides agents through cleanup, and backs up unique Git work before pruning stale folders."
compatibility: "Requires Node.js 18 or later. The GitHub route also requires npm and network access when uncached."
metadata:
  author: "Leeor Nahum"
  version: "3.1.0"
---

# Agent Temp

For scratch space or a scratchpad, use one task folder under the root. Reuse it across retries. Run `clean` on your own temp as soon as it is no longer needed. Before finishing, even after failure, check what remains. If someone still needs files, hand over their paths and agree who will run `clean`. Otherwise run `clean` on your task folder, never the scratchpad itself.

| System | Root |
| --- | --- |
| Windows | `C:\AgentTemp` |
| macOS and Linux | `/tmp/agent-temp` |

## Before Creating Temp

Start each task that needs temp with the [script](scripts/agent-temp.mjs). Never make a folder directly under the root yourself. `new` prunes stale temp, creates your folder and prints its path. Save the path in your task notes for `clean`.

Either of these, whichever is available:

```bash
npx --yes github:LeeorNahum/agent-temp-skill new "<short task label>" --harness "<harness name>"
node scripts/agent-temp.mjs new "<short task label>" --harness "<harness name>"
```

The first command runs from the public repository when the skill came without local files. The second runs the installed copy from the directory holding this SKILL.md and works offline. `--harness` is optional and names the product running the agent, in lowercase.

When the placement table below calls for a scratchpad, run `prune` instead of `new` and create your own subfolder there. Save its path for `clean`.

```bash
npx --yes github:LeeorNahum/agent-temp-skill prune
node scripts/agent-temp.mjs prune
```

`prune --dry-run` shows what it would do, and `--list` lists everything it deletes rather than the biggest. `--root <dir>` and `--max-age-days <n>` change the root and the age limit, which is 14 days for a whole folder. `root` prints the root path. `--help` lists everything.

When the prune keeps an old folder, it says which and why, and `new` notes how many in one line on standard error. Run `prune --dry-run` to see which and why, tell the user once, and leave the folder. It stays until the user settles what holds it.

## Seeing What Is In Temp

`report` lists the root's entries, biggest first, with each one's size, age, and what the next prune will do to it, and names folders outside the root that look like agent temp. It sizes every file, so on a large root it takes a few minutes. Say so before running it:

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

Keep one copy of large inputs across retries. Task-only container images, toolchains, and caches go in your folder. Leave shared caches and installed tools in place.

For programs that write to system temp, point `TEMP`, `TMP`, and `TMPDIR` at an existing subfolder of your task folder for that command alone. Otherwise files can land loose under the root or outside it. Run agent-temp with the original environment. It refuses a root with the current temp folder nested inside it.

Claude Code puts its scratchpad under the root once `CLAUDE_CODE_TMPDIR` is set to the root before the session starts. When the `env` block of its user settings (`settings.json` in `~/.claude`, or in `CLAUDE_CONFIG_DIR` when that is set) has no `CLAUDE_CODE_TMPDIR`, add it there with the root as its value and leave the rest of the file as it was. It takes effect from the next session. The prune covers the `claude` (Windows) or `claude-<uid>` (macOS and Linux) folder Claude Code adds beneath it, one session at a time. The scratchpad lasts for the whole session, and its subagents share it, so an agent removes only its own files there, never the scratchpad as a whole. Claude Code asks the user to approve some shell deletes in every permission mode, bypass included, so a shell delete in temp can hold a task until the user answers.

## Removing Temp

Use only `clean`, even for one file, clone, worktree or downloaded model. Pruning is a backstop for unfinished cleanup.

Never use `rm`, `rmdir`, `Remove-Item`, `find -delete`, or other shell deletes. They can stall for approval and leave worktrees listed in Git. Never run `git worktree prune` to tidy up. A missing worktree may have moved or be live on another machine. Before deleting a clone or its parent folder, run `git worktree list` in the clone. Keep it if any worktree outside the deletion path still depends on it or you are unsure.

`clean` deletes exactly what it is given, uncommitted changes and unpushed commits included, and keeps no backup. Move anything worth keeping into the project it belongs to first. Pass it the path, and the same `--root` that `new` was given, if any. Run it from outside the folder it removes, since it cannot delete the folder it runs in:

```bash
npx --yes github:LeeorNahum/agent-temp-skill clean "<path>"
node scripts/agent-temp.mjs clean "<path>"
```

- A file or folder directly under the root, or inside a folder there, is deleted, except the `claude` or `claude-<uid>` folder, the `expiring-backups` folder, and what they hold.
- A file or folder inside a scratchpad is deleted.
- Passing a scratchpad itself would empty it for everyone.

`clean` refuses other paths with exit code 2. It removes each deleted worktree from its repository's list. Report any stale entry it names. On Windows, a file in the path that is open in another program, or a part it cannot read, makes it delete nothing and exit with 3. Retry after the file is free. Exit code 1 means a delete failed partway, and the message names what is left. `clean --dry-run` reports what it would delete without the open-file test, and changes nothing. Resolve any failure before finishing or tell the user what remains and where.

`clean` cannot tell which task a folder belongs to, so give it only this task's own files and folders. A lock or slot that another tool or script hands out goes back through that tool, and when it has no release command, leave it and tell the user.

## Getting Work Back From A Backup

Before the prune deletes an old folder holding Git work that exists nowhere else, it saves that work in one backup in the root's `expiring-backups` folder, named after the folder and the date, and deletes the backup once it is 60 days old. Only the Git work is saved, never ignored files or anything else in the folder.

To get work back, open the backup's `RESTORE.md` and follow it, into a new folder such as a task folder from `new`. It names the folder the work came from, each numbered part, which is one repository or working tree, and the ordinary Git commands and file copies that put each part back. A part can hold:

- `refs.bundle`, a Git bundle of the commits on no remote-tracking branch, stashes included
- `refs.txt`, every branch, tag, and other ref the repository had
- `remotes.config`, its remotes
- `staged.patch`, the staged changes
- `files`, the changed and untracked files as they were, in their own layout

Move what is worth keeping into its project before the backup expires.

## Rules

- Anything worth keeping past the task is moved into the project it belongs to before its temp is deleted, never left in temp. The prune removes whatever an agent leaves.
- Worktrees and clones an agent makes itself live in its task folder or scratchpad and go with `clean` once they are no longer needed. A harness's own worktrees stay where that harness puts them, since the harness tracks and cleans them.
- Beyond the root above, never create folders at the root of a drive, in the home folder, or directly in the OS temp folder.
- Pass every path in the form the receiving program expects. A POSIX-style drive path such as `/c/...` handed to a Windows program creates a stray folder on the current drive, so convert it first.
- Evals and isolated builds go in a per-task folder too. A folder under the home folder inherits the user's own agent skills and settings from its ancestors.
- Keep no secrets in temp once they are no longer needed. Remove credentials, tokens, and private data with `clean` at that moment. If cleanup fails, tell the user which secret remains and where, never its value.
- Pruning judges age by the newest file inside a folder, so a running task's folder is safe while it writes files. An old folder holding a Git checkout or repository, at any depth, with work that exists nowhere else, such as uncommitted changes, untracked files that are not ignored, stashes, or commits on no remote, is backed up first, and deleted only once the backup is written and read back. The prune keeps it instead, and says why, when the backup would be over 100 MB, when saving fails, or when a backup could not put the work back as it was. `--help` lists those cases.
- Whatever keeps the rest of a folder, once its newest file is a day old the prune deletes the rebuildable output in it: `node_modules`, framework build caches such as `.next`, build folders, and downloaded model caches. Never a source file or Git work. `prune --dry-run` reports it.
- Do not touch another task's folder. A handoff covers only the paths handed over.
