# agent-temp-skill

An Agent Skill that keeps every coding agent's temp files under one root, outside the home folder by default, prunes stale temp each time an agent needs more, backing up Git work that exists nowhere else before it deletes an old folder and stripping rebuildable output such as `node_modules` and PlatformIO `.pio/build` from folders idle for a day, and has each agent delete its own temp the moment it is done, through the skill's own script rather than a shell delete.

- `SKILL.md` holds the trigger, the root, the commands, and the rules.
- `references/restore.md` says how to get work back from a backup the prune wrote.
- `scripts/agent-temp.mjs` prunes the root, creates per-task folders, deletes the one temp file or folder it is given, Git work included, and reports what the root holds and any stray temp folders outside it. Node.js 18 or later, no dependencies.
- `package.json` makes the script runnable from the public repository.
- `AGENTS.md` is the maintenance contract.

## Install

```bash
git submodule add https://github.com/LeeorNahum/agent-temp-skill.git .agents/skills/agent-temp
```

When Claude Code's user settings have no `CLAUDE_CODE_TMPDIR`, the skill has the agent set it to the root there, so Claude Code's own temp goes under the root from the next session.
