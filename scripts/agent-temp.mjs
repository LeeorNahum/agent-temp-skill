#!/usr/bin/env node
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

const DEFAULT_ROOT = process.platform === "win32" ? "C:\\AgentTemp" : "/tmp/agent-temp";
const DEFAULT_MAX_AGE_DAYS = 14;
const GIT_TIMEOUT_MS = 30_000;
const DAY_MS = 86_400_000;
// An old folder holding Git work that exists nowhere else is saved here before
// the prune deletes it. Each backup is deleted by age alone, after its own limit.
const BACKUPS = "expiring-backups";
const BACKUP_MAX_AGE_DAYS = 60;
const BACKUP_MAX_BYTES = 100_000_000;
// How many entries report lists one by one before it sums up the rest.
const REPORT_LINES = 25;
const LARGE_BYTES = 1_000_000_000;
// A folder whose newest file is this old loses its rebuildable output, whatever
// else keeps the folder. Output is a folder a reinstall, rebuild, or download
// recreates: dependencies, framework caches, and downloaded model caches by
// name, and build folders only where Git ignores them, since a build folder can
// also hold source. Names match without case where Git's do.
const STRIP_AGE_DAYS = 1;
const REBUILDABLE = new Set([
  "node_modules", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "huggingface",
]);
const BUILD_FOLDERS = new Set(["build", "dist", "out", "target"]);
// A Hugging Face cache keeps each download in a folder named like models--org--name.
const MODEL_CACHE = /^(models|datasets|spaces)--./;

const HELP = `agent-temp: one root for agent temp files, pruned on use.

Usage:
  agent-temp new <label> [--harness <name>] [--no-prune] [options]
      Prune the root, create a fresh per-task folder in it, print its path.
  agent-temp prune [--dry-run] [--list] [--json] [options]
      Delete what has gone untouched for the age limit, backing up Git work
      that exists nowhere else first, and print a summary.
  agent-temp report [--list] [--json] [options]
      List entries by size, with age and whether the next prune keeps,
      backs up or deletes each entry. For what it strips inside kept folders,
      run prune --dry-run --list. Flag links, task folders over 1 GB and
      likely stray temp outside the root. Sizing every file on a large
      root takes minutes.
  agent-temp clean <path> [--dry-run] [options]
      Delete one temp file or folder, or empty one Claude Code scratchpad,
      Git work included.
  agent-temp root [options]
      Print the root path.

Options:
  --root <dir>            Root to use. Default: ${DEFAULT_ROOT}
  --max-age-days <n>      Age limit in days, greater than 0. Default: ${DEFAULT_MAX_AGE_DAYS}
  --dry-run               With prune or clean, report what would happen and
                          change nothing.
  --list                  With prune or report, list every entry rather than
                          the biggest.
  --json                  Print prune or report results as JSON.
  --harness <name>        Prefix for the per-task folder name. Default: agent
  --no-prune              With new, skip the prune.
  -h, --help              Show this help.

An entry directly under the root (or a session under a project in the root's
claude or claude-<uid> folder, or a version under that folder's bundled-skills)
is deleted only when its newest file is older than the age limit. A folder
with no files is judged by its own modified time. Links are never followed.
Entries under bundled-skills are judged by age alone. The root itself is never
deleted, and nothing in a root that is a Git checkout or Git folder is pruned.

When an old folder holds a Git checkout or repository with uncommitted changes,
untracked files that are not ignored, stashes, or commits and branches on no
remote, that work is first saved to one backup in the root's ${BACKUPS}
folder: a Git bundle of the commits on no remote, stashes included, a list of
every branch, tag, and other ref, the staged changes as a patch, and a copy of the changed and untracked files, with
a RESTORE.md that says how to put them back. Ignored files are not saved. The
folder is deleted only once the backup is written and read back, and only if
nothing in it changed meanwhile. It is kept instead, and the prune says why,
when the backup would be over ${BACKUP_MAX_BYTES / 1_000_000} MB, when saving fails, or when part of it
cannot be saved faithfully: a part that cannot be read, a Git filter in a
repository's own config, files marked assume-unchanged, files marked
skip-worktree that are present, unresolved merge conflicts, files marked
intent-to-add, a merge, rebase, cherry-pick, revert, or bisect in progress, a
submodule checked out at a commit its parent does not record, a locked
worktree, a registered worktree missing or outside the folder, or a Git folder whose working
tree was not inspected. Backups are
deleted once they are ${BACKUP_MAX_AGE_DAYS} days old.

Whatever else keeps a folder, once its newest file is ${STRIP_AGE_DAYS} day old the prune deletes
the rebuildable output in it: node_modules and other dependency, framework
cache, and downloaded model cache folders by name, PlatformIO .pio/build,
and build, dist, out, and target folders where Git ignores them. A folder
with a tracked file or a repository of its own inside stays.
prune --dry-run reports it.

clean acts on exactly the path it is given:
  - a scratchpad at <root>/claude[-<uid>]/<project>/<session>/scratchpad is
    emptied and left in place
  - a file or folder inside a scratchpad is deleted
  - a file or folder directly under the root, or inside a folder there, is
    deleted, except the claude or claude-<uid> folder and what it holds, and
    the ${BACKUPS} folder and what it holds
It refuses any other path, a link, and a missing path. Leave links for the
prune. It deletes the named path, Git checkouts and repositories included,
without checking their work or making a backup. It refuses a repository unless
every registered worktree can be confirmed inside the deletion. It removes
each worktree it deletes from its main repository's list, keeps the entry of
one already missing, and warns about that entry or one it cannot check or
clear. It cannot tell which task a folder belongs to. On Windows,
an open file stops it before anything changes, and --dry-run skips that test.
It exits 0 when done, 1 when a delete failed partway, 2 when it refuses the
path, and 3 when it deletes nothing because something in the path is open
elsewhere or cannot be read.
`;

function fail(message) {
  console.error(`agent-temp: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  const valued = new Set(["root", "max-age-days", "harness"]);
  const boolean = new Set(["dry-run", "json", "list", "no-prune", "help"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h") out.flags.help = true;
    else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (valued.has(key)) {
        const value = argv[++i];
        if (value === undefined || value.startsWith("--")) fail(`--${key} needs a value`);
        out.flags[key] = value;
      } else if (boolean.has(key)) out.flags[key] = true;
      else fail(`unknown option ${arg}`);
    } else out._.push(arg);
  }
  return out;
}

const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
const isSameOrInside = (child, parent) => {
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
};

function realOrSelf(path) {
  let existing = path;
  const tail = [];
  while (true) {
    try {
      return join(realpathSync.native(existing), ...tail.reverse());
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = dirname(existing);
      if (parent === existing) return path;
      tail.push(basename(existing));
      existing = parent;
    }
  }
}

// On Windows, a POSIX-style drive path would be read as a folder on the current
// drive, and a UNC or extended-length path can reach places a drive path cannot.
function checkPathForm(path) {
  if (process.platform !== "win32" || path === undefined) return;
  if (/^\/[a-zA-Z](\/|$)/.test(path)) {
    fail(`${path} is a POSIX-style drive path that this program would read as a folder on the current drive, pass a Windows path`);
  }
  if (/^[\\/]{2}/.test(path)) fail(`refusing a UNC or extended-length path, pass a plain drive path: ${path}`);
}

// The OS temp folder is named from fixed locations, not only tmpdir(), because
// a harness may point TMP or TMPDIR at the root, which is a legitimate setup.
const osTempFolders = () =>
  (process.platform === "win32"
    ? [join(process.env.LOCALAPPDATA ?? "", "Temp"), join(process.env.SystemRoot ?? "C:\\Windows", "Temp")]
    : ["/tmp", "/var/tmp"]
  ).map((p) => resolve(p));

// The same checks apply to the path as written and to where it really leads, so
// a link in the root or in any folder above it cannot hide a protected place.
function checkedRoot(rootArg) {
  checkPathForm(rootArg);
  const written = resolve(rootArg ?? DEFAULT_ROOT);
  const real = realOrSelf(written);
  const protectedPaths = [resolve(homedir()), ...osTempFolders()];
  protectedPaths.push(...protectedPaths.map(realOrSelf));
  const current = resolve(tmpdir());
  for (const root of new Set([written, real])) {
    if (parse(root).root === root) fail(`refusing to use a drive root as the temp root: ${root}`);
    for (const protectedPath of protectedPaths) {
      if (isSameOrInside(protectedPath, root)) fail(`refusing a root that is, or contains, ${protectedPath}: ${root}`);
    }
    if (norm(current) !== norm(root) && isSameOrInside(current, root)) {
      fail(`refusing a root that contains the current temp folder ${current}: ${root}`);
    }
  }
  try {
    if (!lstatSync(real).isDirectory()) fail(`the root is not a folder: ${real}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return real;
}

function parseAge(value) {
  if (value === undefined) return DEFAULT_MAX_AGE_DAYS;
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0) fail("--max-age-days must be a number greater than 0");
  return days;
}

// Returned for a tree with a part that cannot be read, which cannot be judged
// old, so it is kept.
const UNREAD = { unreadable: true };

// The newest modified time among the files under a path, and their total size,
// when none is recent, or null as soon as one is, since that file alone keeps
// the unit. Links are never followed, and a link counts as an entry of its own.
// A tree with no files is judged by the top folder's own modified time.
function measureIfOld(path, stat, isRecent) {
  const ownIfOld = isRecent(stat.mtimeMs) ? null : { newest: stat.mtimeMs, bytes: 0 };
  if (!stat.isDirectory() || stat.isSymbolicLink()) return ownIfOld && { newest: stat.mtimeMs, bytes: stat.size };
  let newest = -Infinity;
  let bytes = 0;
  const stack = [path];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return UNREAD;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let s;
      try {
        s = lstatSync(full);
      } catch {
        return UNREAD;
      }
      if (s.isDirectory() && !s.isSymbolicLink()) stack.push(full);
      else if (isRecent(s.mtimeMs)) return null;
      else {
        newest = Math.max(newest, s.mtimeMs);
        bytes += s.size;
      }
    }
  }
  return newest === -Infinity ? ownIfOld : { newest, bytes };
}

function remove(path, stat) {
  if (stat.isSymbolicLink()) {
    try {
      unlinkSync(path);
    } catch {
      rmdirSync(path);
    }
  } else rmSync(path, { recursive: true, force: true, maxRetries: 3 });
}

// The total size of the files under a folder, never following links, or null
// when a part cannot be read.
function folderBytes(path) {
  let bytes = 0;
  const stack = [path];
  while (stack.length) {
    const dir = stack.pop();
    try {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const s = lstatSync(full);
        if (s.isDirectory() && !s.isSymbolicLink()) stack.push(full);
        else bytes += s.size;
      }
    } catch {
      return null;
    }
  }
  return bytes;
}

// Git matches its own file names without regard to case where the file system
// does, and the folder names below are matched the same way.
const foldsCase = process.platform === "win32" || process.platform === "darwin";
const sameName = (entry, name) => (foldsCase ? entry.toLowerCase() === name.toLowerCase() : entry === name);
const hasName = (entries, name) => entries.some((entry) => sameName(entry, name));
// A checkout holds a .git entry. A Git folder holds objects and HEAD or refs,
// and needs only one of the two, so a damaged Git folder is still found. A logs
// folder holds HEAD and refs but no objects.
const isCheckout = (entries) => hasName(entries, ".git");
const isGitFolder = (entries) => hasName(entries, "objects") && (hasName(entries, "HEAD") || hasName(entries, "refs"));

const isHarnessHolder = (name) => (foldsCase ? /^claude(-\d+)?$/i : /^claude(-\d+)?$/).test(name);
// Claude Code keeps one folder per version here. Each is a unit judged by age.
const BUNDLED_SKILLS = "bundled-skills";

function listEntries(dir) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

// A root that is itself a checkout or Git folder owns what is in it, which a
// check of each entry alone would miss, so nothing in it is pruned.
const rootIsGit = (root) => {
  const entries = listEntries(root);
  return isCheckout(entries) || isGitFolder(entries);
};

// Every prune unit under the root, with how it is judged. An "entry" is a file
// or folder directly under the root, or a session in a project of the claude
// folder, and a folder among them gets the Git check. A "version" in
// bundled-skills and a "backup" in the backups folder are judged by age alone.
function* units(root) {
  function* visit(dir, level) {
    for (const name of listEntries(dir)) {
      const path = join(dir, name);
      let stat;
      try {
        stat = lstatSync(path);
      } catch {
        continue;
      }
      const isFolder = stat.isDirectory() && !stat.isSymbolicLink();
      if (isFolder && level === "root" && isHarnessHolder(name)) yield* visit(path, "holder");
      else if (isFolder && level === "root" && sameName(name, BACKUPS)) yield* visit(path, "backups");
      else if (isFolder && level === "holder" && sameName(name, BUNDLED_SKILLS)) yield* visit(path, "bundled");
      // Each session in a project folder is judged alone, so an old session's
      // scratchpad goes even while newer sessions keep the project in use.
      else if (isFolder && level === "holder") yield* visit(path, "project");
      else {
        const kind = level === "bundled" ? "version" : level === "backups" ? "backup" : "entry";
        yield { path, stat, isFolder, kind, loose: level === "root" && stat.isFile() };
      }
    }
  }
  yield* visit(root, "root");
}

const taskFolder = (unit) => unit.isFolder && unit.kind === "entry";

// Git runs with no inherited GIT_ variables, so nothing from the caller can point
// it at another repository, and discovery stops at the folder it is run in. No
// transport is allowed and lazy fetching is off, so a partial clone cannot reach
// a remote. Fsmonitor and signature display are off and optional index writes
// are skipped, so an inspection runs no repository-supplied command and changes
// nothing.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));

// What went wrong in the last Git call that failed, for the reason a unit is kept.
let gitTrouble = "";

function git(cwd, args, { encoding = "utf8", env = {} } = {}) {
  const run = spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "log.showSignature=false", ...args], {
    cwd,
    encoding,
    env: {
      ...gitEnv,
      GIT_ALLOW_PROTOCOL: "none",
      GIT_CEILING_DIRECTORIES: dirname(cwd),
      GIT_NO_LAZY_FETCH: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      ...env,
    },
    maxBuffer: 256 * 1024 * 1024,
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  if (run.error || run.status === null) {
    gitTrouble = run.error?.code === "ETIMEDOUT" ? "Git ran past its time limit" : `Git could not run (${run.error?.code ?? "killed"})`;
    return { status: null, out: "" };
  }
  if (run.status !== 0) gitTrouble = lines(String(run.stderr))[0] ?? `git exited with ${run.status}`;
  return { status: run.status, out: run.stdout };
}

const lines = (text, separator = /\r?\n/) => text.split(separator).filter(Boolean);
// The reason for a unit whose Git inspection failed, with Git's own message.
const failedInspection = () => `could not be inspected: ${gitTrouble}`;

// Every checkout and every Git folder (a .git folder, a bare repository, a
// submodule's store under .git/modules) at any depth, never following links.
// Returns null when part of the tree cannot be read.
function findGit(unit) {
  const checkouts = [];
  const stores = [];
  const stack = [unit];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return null;
    }
    if (isCheckout(entries)) checkouts.push(dir);
    if (isGitFolder(entries)) stores.push(dir);
    for (const name of entries) {
      const full = join(dir, name);
      let s;
      try {
        s = lstatSync(full);
      } catch {
        return null;
      }
      if (s.isDirectory() && !s.isSymbolicLink()) stack.push(full);
    }
  }
  return { checkouts, stores };
}

// Whether a path exists as an entry of its own, a dangling link included. Any
// doubt counts as present.
function present(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return error.code !== "ENOENT";
  }
}

// A checkout's own Git folder and its repository's, which differ for a linked
// worktree, or null when Git cannot say.
function gitDirs(checkout) {
  const dirs = git(checkout, ["rev-parse", "--absolute-git-dir", "--git-common-dir"]);
  if (dirs.status !== 0) return null;
  const [gitLine, commonLine] = lines(dirs.out);
  if (!gitLine || !commonLine) {
    gitTrouble = "Git returned incomplete directory paths";
    return null;
  }
  const gitDir = resolve(gitLine);
  const commonDir = resolve(checkout, commonLine);
  return { gitDir, commonDir, linked: norm(gitDir) !== norm(commonDir) };
}

// States of a working tree that a backup of its files, its staged changes as a
// patch, and its refs cannot put back as they were.
const OPERATIONS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "BISECT_LOG"];
const UNMERGED = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

// Inspects one checkout's working tree. Its uncommitted and untracked files, and
// for a linked worktree its commits on no remote-tracking branch, are recorded
// in found.trees for a backup. A linked worktree of a repository outside the unit
// is recorded in found.worktrees, so its entry can be cleared after the deletion.
// The refs of a repository whose Git folder is inside the unit are judged with
// that Git folder. Returns true when the inspection should stop.
function inspectCheckout(checkout, unit, used, found, note) {
  const dirs = gitDirs(checkout);
  if (!dirs) return note(checkout, failedInspection(), true);
  const { gitDir, commonDir, linked } = dirs;
  used.add(norm(gitDir));
  if (linked) found.registrations.set(norm(gitDir), checkout);
  used.add(norm(commonDir));
  if (!linked) found.mains.set(norm(commonDir), checkout);
  const tree = { checkout, gitDir, commonDir, linked, staged: false, files: [], links: [], deleted: [], ownRefs: [], bundleRevs: [] };

  const status = git(checkout, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none"]);
  if (status.status !== 0) return note(checkout, failedInspection(), true);
  const changes = lines(status.out, "\0");
  const tracked = changes.filter((entry) => !entry.startsWith("??"));
  if (tracked.length && note(checkout, "has uncommitted changes", false)) return true;
  if (changes.length > tracked.length && note(checkout, "has untracked files", false)) return true;
  if (tracked.some((entry) => UNMERGED.has(entry.slice(0, 2)))) return note(checkout, "has unresolved merge conflicts", true);
  if (tracked.some((entry) => entry.slice(0, 2) === " A")) return note(checkout, "has files marked intent-to-add", true);
  const operation = OPERATIONS.find((name) => present(join(gitDir, name)));
  if (operation) return note(checkout, "is in the middle of a merge, rebase, cherry-pick, revert, or bisect", true);
  tree.staged = tracked.some((entry) => entry[0] !== " ");
  let folders = false;
  for (const entry of changes) {
    const rel = entry.slice(3);
    // A nested repository, which the scan finds and saves on its own.
    if (rel.endsWith("/")) continue;
    const full = join(checkout, rel);
    let s;
    try {
      s = lstatSync(full);
    } catch (error) {
      if (error.code !== "ENOENT") return note(checkout, failedInspection(), true);
      tree.deleted.push(rel);
      continue;
    }
    if (s.isSymbolicLink()) {
      try {
        tree.links.push({ rel, target: readlinkSync(full) });
      } catch {
        return note(checkout, failedInspection(), true);
      }
    } else if (s.isFile()) tree.files.push({ rel, bytes: s.size });
    // A folder listed here is a submodule, a checkout of its own.
    else if (s.isDirectory()) folders = true;
  }
  // A submodule checked out at another commit than its parent records leaves a
  // change in the parent that neither the files nor the staged patch hold. The
  // plumbing command compares without refreshing, so it never writes the index.
  if (folders) {
    const moved = git(checkout, ["diff-files", "--raw", "-z", "--ignore-submodules=dirty"]);
    if (moved.status !== 0) return note(checkout, failedInspection(), true);
    // Each entry is its modes and names, then its path. A submodule's mode in the
    // index is 160000.
    if (lines(moved.out, "\0").some((field) => field.startsWith(":160000 "))) {
      return note(checkout, "has a submodule checked out at a commit its parent does not record", true);
    }
  }

  // Status trusts these index flags, so a file carrying one can hold changes it
  // never reports. A skip-worktree file is fine while it is absent, as in a
  // sparse checkout.
  const flags = git(checkout, ["ls-files", "-v", "-z"]);
  if (flags.status !== 0) return note(checkout, failedInspection(), true);
  for (const entry of lines(flags.out, "\0")) {
    const tag = entry[0];
    if (tag >= "a" && tag <= "z") return note(checkout, "has files marked assume-unchanged", true);
    if (tag === "S" && present(join(checkout, entry.slice(2)))) return note(checkout, "has files marked skip-worktree", true);
  }

  if (linked) {
    if (existsSync(join(gitDir, "locked"))) return note(checkout, "is a locked worktree", true);
    // These refs belong to the worktree alone and go with it.
    const own = git(checkout, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/worktree", "refs/bisect", "refs/rewritten"]);
    if (own.status !== 0) return note(checkout, failedInspection(), true);
    tree.ownRefs = lines(own.out).map((line) => line.split(" "));
    const revs = ["HEAD", ...tree.ownRefs.map(([, ref]) => ref), "--not", "--remotes"];
    const unpushed = git(checkout, ["rev-list", "-n", "1", ...revs]);
    if (unpushed.status !== 0) return note(checkout, failedInspection(), true);
    if (unpushed.out.trim() && note(checkout, "has commits not on any remote-tracking branch", false)) return true;
    // Any object no remote-tracking branch reaches goes in the bundle, an
    // annotated tag object among them.
    const unreached = git(checkout, ["rev-list", "-n", "1", "--objects", ...revs]);
    if (unreached.status !== 0) return note(checkout, failedInspection(), true);
    if (unreached.out.trim()) tree.bundleRevs = revs;
    if (!isSameOrInside(commonDir, unit)) found.worktrees.push({ repo: commonDir, entry: gitDir, path: checkout });
  }
  // Refs of the worktree alone at commits a remote holds lose only their names,
  // which the prune saves.
  if (tree.staged || tree.files.length || tree.links.length || tree.deleted.length || tree.bundleRevs.length || tree.ownRefs.length) found.trees.push(tree);
  return false;
}

// Inspects one Git folder inside the unit. Its refs that are not on a remote,
// stashes included, are recorded in found.repos for a backup. A ref is on a
// remote when its commits are on a remote-tracking branch, and a branch only
// when one of the same name points where it does. used holds the Git folders of
// the unit's own checkouts. Returns true when the inspection should stop.
function inspectStore(store, unit, used, found, note) {
  const at = (args) => git(store, ["--git-dir", store, ...args]);
  const bare = at(["rev-parse", "--is-bare-repository"]);
  if (bare.status !== 0) return note(store, failedInspection(), true);
  // A non-bare Git folder belongs to a working tree. Unless it is the Git folder
  // of a checkout found here, that working tree was not inspected. This holds a
  // deinitialized submodule's store too.
  if (bare.out.trim() !== "true" && !used.has(norm(store))) return note(store, "is the Git folder of a working tree that was not inspected", true);
  const repo = { store, stashes: [], revs: [], refs: [] };

  const refs = at(["for-each-ref", "--format=%(objectname) %(refname)"]);
  if (refs.status !== 0) return note(store, failedInspection(), true);
  const all = lines(refs.out).map((line) => line.split(" "));
  const stash = all.find(([, ref]) => ref === "refs/stash");
  if (stash) {
    if (note(store, "has stashes", false)) return true;
    // Stashes are read as a ref and its log, newest first.
    const log = at(["log", "-g", "--format=%H%x09%gs", "refs/stash", "--"]);
    if (log.status !== 0) return note(store, failedInspection(), true);
    repo.stashes = lines(log.out).map((line) => {
      const [sha, ...message] = line.split("\t");
      return { sha, message: message.join("\t") };
    });
    // A stash ref without its log still holds one stash.
    if (!repo.stashes.length) repo.stashes = [{ sha: stash[0], message: "stash" }];
  }

  const remotes = at(["remote"]);
  if (remotes.status !== 0) return note(store, failedInspection(), true);
  const hasRemote = Boolean(remotes.out.trim());
  if (!hasRemote && note(store, "has no remote", false)) return true;
  // With no remote, remote-tracking refs are leftovers that no longer say what
  // a remote holds, so everything is saved.
  const not = hasRemote ? ["--not", "--remotes"] : [];
  // A bundle names only the newest stash, so the older ones go in as commits
  // that RESTORE.md lists.
  const revs = ["--all", ...repo.stashes.slice(1).map((entry) => entry.sha), ...not];
  const unpushed = at(["rev-list", "-n", "1", ...revs]);
  if (unpushed.status !== 0) return note(store, failedInspection(), true);
  if (unpushed.out.trim() && hasRemote && note(store, "has commits not on any remote-tracking branch", false)) return true;
  // Any object no remote-tracking branch reaches goes in the bundle, an
  // annotated tag object among them. A tag fetched from a remote cannot be told
  // apart from one made here, so tags alone do not call for a backup.
  const unreached = at(["rev-list", "-n", "1", "--objects", ...revs]);
  if (unreached.status !== 0) return note(store, failedInspection(), true);
  if (unreached.out.trim()) repo.revs = revs;
  repo.refs = all.filter(([, ref]) => ref !== "refs/stash" && (!hasRemote || !ref.startsWith("refs/remotes/")));
  const mirrored = new Set(all.filter(([, ref]) => ref.startsWith("refs/remotes/")).map(([sha, ref]) => `${sha} ${ref.split("/").slice(3).join("/")}`));
  // A branch under a name no remote-tracking branch has at that commit, or a ref
  // outside branches and tags, at a commit a remote holds, loses only its name.
  // The prune saves it.
  const unmirrored = hasRemote && repo.refs.some(([sha, ref]) =>
    ref.startsWith("refs/heads/") ? !mirrored.has(`${sha} ${ref.slice("refs/heads/".length)}`) : !ref.startsWith("refs/tags/"));

  const trees = at(["worktree", "list", "--porcelain", "-z"]);
  if (trees.status !== 0) return note(store, failedInspection(), true);
  let path;
  for (const field of lines(trees.out, "\0")) {
    if (field.startsWith("worktree ")) {
      path = resolve(field.slice("worktree ".length));
      if (!isSameOrInside(path, unit) && existsSync(path)) return note(store, `has a linked worktree elsewhere, at ${path}`, true);
    }
    // A lock keeps a worktree's entry even while its folder is away, such as on
    // a drive that is not connected.
    if (field === "locked" || field.startsWith("locked ")) return note(store, `has a locked worktree, at ${path}`, true);
  }
  if (repo.revs.length || repo.stashes.length || unmirrored) found.repos.push(repo);
  return false;
}

// What deleting a unit would lose. keep is the first condition a backup cannot
// capture faithfully, which makes the prune keep the unit. trees and repos list
// what a backup must hold.
function inspectGit(unit) {
  // mains maps a repository's Git folder to its main working tree, which Git
  // does not record when the two are kept apart.
  const found = { keep: null, trees: [], repos: [], worktrees: [], mains: new Map(), registrations: new Map() };
  const note = (at, reason, unsaveable) => {
    if (unsaveable) found.keep ??= { at, reason };
    return unsaveable;
  };
  const scan = findGit(unit);
  if (scan === null) {
    note(unit, "has a part that could not be read", true);
    return found;
  }
  const { checkouts, stores } = scan;
  // A filter in a repository's own config is a command Git would run while
  // inspecting it, so a repository carrying one is kept rather than run.
  const places = [...checkouts.map((dir) => [dir, []]), ...stores.map((dir) => [dir, ["--git-dir", dir]])];
  for (const [dir, select] of places) {
    const filters = git(dir, [...select, "config", "--show-scope", "--get-regexp", "^filter\\..*\\.(clean|process)$"]);
    if (filters.status !== 0 && filters.status !== 1) return note(dir, failedInspection(), true), found;
    if (/^(local|worktree)\t/m.test(filters.out)) return note(dir, "sets a Git filter in its own config, so it was not inspected", true), found;
  }
  const used = new Set();
  for (const checkout of checkouts) if (inspectCheckout(checkout, unit, used, found, note)) return found;
  const issue = registrationIssue(stores, found.registrations);
  if (issue) return note(issue.store, issue.reason, true), found;
  for (const store of stores) if (inspectStore(store, unit, used, found, note)) return found;
  return found;
}

// Git may record this path relative to the registration. Never follow a
// link in place of the registration or its gitdir file.
function registeredCheckout(entry) {
  const file = join(entry, "gitdir");
  if (!lstatSync(entry).isDirectory() || !lstatSync(file).isFile()) return null;
  const named = resolve(entry, readFileSync(file, "utf8").trimEnd());
  return sameName(basename(named), ".git") ? dirname(named) : null;
}

// A missing checkout can still be alive elsewhere. Before removing its
// repository, match both ends, even for clean trees that need no backup.
function registrationIssue(stores, registrations) {
  for (const store of stores) {
    const dir = join(store, "worktrees");
    if (!present(dir)) continue;
    const unreadable = { store, reason: `has an incomplete or unreadable worktree registration in ${dir}`, unreadable: true };
    try {
      if (!lstatSync(dir).isDirectory()) return unreadable;
      // Git chooses a registration by path. Check the whole store before
      // suggesting a command, since a moved checkout can share that path.
      const paths = new Map();
      for (const name of readdirSync(dir)) {
        const entry = join(dir, name);
        const named = registeredCheckout(entry);
        if (!named) return unreadable;
        const resolved = realOrSelf(named);
        const key = foldsCase ? resolved.toLowerCase() : resolved;
        if (paths.has(key)) return { store, ambiguous: true, reason: `has multiple registrations for ${named}` };
        paths.set(key, { entry, named, resolved });
      }
      for (const { entry, named, resolved } of paths.values()) {
        const checkout = registrations.get(norm(entry));
        if (!checkout || norm(named) !== norm(checkout)) {
          if (!present(named)) return { store, named, resolved, locked: present(join(entry, "locked")), reason: `has a worktree missing here at ${named}. It may have moved or be live on another machine` };
          return { store, reason: `has a registered worktree at ${named} that could not be confirmed inside the folder` };
        }
      }
    } catch {
      return unreadable;
    }
  }
  return null;
}

// Only a checkout whose registration points back to it identifies an
// outside repository. A copied gitfile cannot do that.
function ownsRegistration(repo, entry, path) {
  const dir = join(repo, "worktrees");
  return norm(dirname(entry)) === norm(dir) && lstatSync(dir).isDirectory() &&
    norm(registeredCheckout(entry) ?? "") === norm(path);
}

// Already missing checkouts may have moved or be live elsewhere. Report
// their registrations, never add them to the deletion list.
function warnMissingWorktrees(worktrees, target) {
  const checked = new Set();
  const linked = new Map(worktrees.map(({ path, entry }) => [norm(path), norm(entry)]));
  for (const { repo, entry, path } of worktrees) {
    if (checked.has(norm(repo))) continue;
    const dir = join(repo, "worktrees");
    try {
      if (!ownsRegistration(repo, entry, path)) continue;
      checked.add(norm(repo));
      for (const name of readdirSync(dir)) {
        const sibling = join(dir, name);
        try {
          const named = registeredCheckout(sibling);
          if (named && isSameOrInside(named, target) && linked.get(norm(named)) !== norm(sibling)) {
            console.error(`agent-temp: leaving the worktree entry in ${repo} for missing worktree ${named}. It may have moved or be live on another machine. Tell the user.`);
          }
        } catch {
          console.error(`agent-temp: could not check worktree registration ${sibling}`);
        }
      }
    } catch {
      console.error(`agent-temp: could not check worktree registrations in ${dir}`);
    }
  }
}

// Clears the entry each deleted linked worktree leaves in its main repository,
// and returns the paths and repositories where one is still there. Only that
// entry goes, and only while it still names the deleted folder. Git worktree prune
// would also clear the entry of a worktree that was moved and can be repaired.
function clearWorktrees(worktrees) {
  const stale = [];
  for (const { repo, entry, path } of worktrees) {
    if (!existsSync(repo)) continue;
    try {
      if (ownsRegistration(repo, entry, path) && !present(path) && !present(join(entry, "locked"))) {
        rmSync(entry, { recursive: true, force: true, maxRetries: 3 });
      }
    } catch {}
    if (present(entry)) stale.push({ repo, path });
  }
  return stale;
}

// Git may be unavailable. A gitfile can still point the caller to the
// registration, but its contents alone never authorize deleting one.
function gitfileHint(checkout) {
  const file = join(checkout, ".git");
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size < 8192) {
      const target = /^gitdir: (.+?)[\r\n]*$/.exec(readFileSync(file, "utf8"));
      if (target) return ` (.git points to ${resolve(checkout, target[1])})`;
    }
  } catch {}
  return "";
}

// The linked worktrees under a path whose repository is outside it, each with
// the entry it keeps in that repository, so the entry can be cleared once the
// path is deleted. Return the reason if the path must stay.
function worktreesUnder(path) {
  const scan = findGit(path);
  if (scan === null) return { issue: { store: path, reason: "has a part that could not be read", unreadable: true } };
  const worktrees = [];
  const internal = new Map();
  for (const checkout of scan.checkouts) {
    const dirs = gitDirs(checkout);
    if (!dirs) {
      console.error(`agent-temp: could not check worktree registration for ${checkout}${gitfileHint(checkout)}: ${gitTrouble}. A stale entry may remain.`);
      continue;
    }
    if (!dirs.linked) continue;
    if (isSameOrInside(dirs.commonDir, path)) internal.set(norm(dirs.gitDir), checkout);
    else worktrees.push({ repo: dirs.commonDir, entry: dirs.gitDir, path: checkout });
  }
  return { worktrees, issue: registrationIssue(scan.stores, internal) };
}

// The folders of rebuildable output in a unit that the prune strips, each with
// its size, or null when a part of the unit cannot be read. Dependency, cache,
// and model folders match by name. A build folder matches only where Git
// ignores it, since one can also hold source. In a checkout, a folder with a
// tracked file is source and stays, and so does any folder holding a repository
// of its own. A folder is never entered once it matches, and a link is never
// followed.
function rebuildableOutput(unit) {
  const out = [];
  const stack = [{ dir: unit, repo: null }];
  const named = (set, name) => set.has(foldsCase ? name.toLowerCase() : name);
  while (stack.length) {
    const { dir, repo: above } = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return null;
    }
    if (isGitFolder(entries)) continue;
    const repo = isCheckout(entries) ? dir : above;
    for (const name of entries) {
      if (sameName(name, ".git")) continue;
      const full = join(dir, name);
      let s;
      try {
        s = lstatSync(full);
      } catch {
        return null;
      }
      if (!s.isDirectory() || s.isSymbolicLink()) continue;
      const pio = sameName(basename(dir), ".pio");
      if (pio && sameName(name, "libdeps")) continue;
      const byName = named(REBUILDABLE, name) || MODEL_CACHE.test(name) || (pio && sameName(name, "build"));
      const build = !byName && named(BUILD_FOLDERS, name);
      if (!byName && !build) {
        stack.push({ dir: full, repo });
        continue;
      }
      const rel = repo && relative(repo, full).split(sep).join("/");
      if (build && !(repo && git(repo, ["check-ignore", "-q", "--", rel]).status === 0)) {
        stack.push({ dir: full, repo });
        continue;
      }
      if (repo) {
        const tracked = git(repo, ["--literal-pathspecs", "ls-files", "-z", "--cached", "--", rel]);
        if (tracked.status !== 0 || tracked.out) continue;
      }
      const inside = findGit(full);
      if (inside === null || inside.checkouts.length || inside.stores.length) continue;
      const bytes = folderBytes(full);
      if (bytes !== null) out.push({ path: full, bytes, stat: s });
    }
  }
  return out;
}

// The Git bundles a backup holds: one per Git folder, and one per linked
// worktree with commits of its own, made where Git can reach their objects.
const bundlesOf = (found) => [
  ...found.repos.filter((repo) => repo.revs.length).map((repo) => ({ cwd: repo.store, select: ["--git-dir", repo.store], revs: repo.revs })),
  ...found.trees.filter((tree) => tree.bundleRevs.length).map((tree) => ({ cwd: tree.checkout, select: [], revs: tree.bundleRevs })),
];

// About how big a backup will be: the files it copies, plus what the bundled
// objects take in the repository, plus a little for each part's notes, patch,
// and refs. The finished backup is measured again.
function estimateBackup(found) {
  let bytes = 1000 * (1 + found.trees.length + found.repos.length);
  for (const tree of found.trees) for (const file of tree.files) bytes += file.bytes;
  for (const { cwd, select, revs } of bundlesOf(found)) {
    const usage = git(cwd, [...select, "rev-list", "--disk-usage", "--objects", ...revs]);
    if (usage.status === 0) bytes += Number(usage.out.trim()) || 0;
  }
  return bytes;
}

// What the prune does with an old folder: deletes it, backs it up and then
// deletes it, or keeps it, with the reason.
function judgeFolder(unit) {
  const found = inspectGit(unit);
  if (found.keep) return { action: "keep", ...found.keep };
  if (!found.trees.length && !found.repos.length) return { action: "delete", worktrees: found.worktrees };
  const estimate = estimateBackup(found);
  if (estimate > BACKUP_MAX_BYTES) {
    return { action: "keep", at: unit, reason: `needs a backup of about ${size(estimate)}, over the ${size(BACKUP_MAX_BYTES)} limit` };
  }
  return { action: "backup", found, estimate, worktrees: found.worktrees };
}

// Whether a bundle file holds the whole pack Git wrote: its header, then a pack
// whose trailing checksum matches what precedes it. git bundle verify checks the
// header and the prerequisites, not the pack.
function bundleIsWhole(file) {
  const data = readFileSync(file);
  const end = data.indexOf("\n\n");
  if (end < 0) return false;
  const header = data.subarray(0, end).toString("utf8");
  const pack = data.subarray(end + 2);
  const algorithm = /^@object-format=sha256$/m.test(header) ? "sha256" : "sha1";
  const length = algorithm === "sha256" ? 32 : 20;
  if (pack.length < 12 + length || pack.subarray(0, 4).toString("latin1") !== "PACK") return false;
  const sum = createHash(algorithm).update(pack.subarray(0, pack.length - length)).digest();
  return sum.equals(pack.subarray(pack.length - length));
}

// A name RESTORE.md can put in a command as it is, which no shell changes.
// Commands name a plain branch as refs/heads/<name> and a plain remote after
// --, so a leading - cannot read as an option.
const plain = (text) => /^[\w./@+-]+$/.test(text);

// HEAD, its branch, the object format, and each remote with its URL and fetch
// refspecs. A relative local URL is made absolute from where Git resolved it,
// the working tree, or the Git folder of a bare repository.
function describe(cwd, select, bases) {
  const head = git(cwd, [...select, "rev-parse", "-q", "--verify", "HEAD"]);
  // The full name, since --short gives heads/<name> when a tag shares the name.
  const branch = git(cwd, [...select, "symbolic-ref", "-q", "HEAD"]);
  const format = git(cwd, [...select, "rev-parse", "--show-object-format"]);
  const config = git(cwd, [...select, "config", "--get-regexp", "^remote\\..*\\.(url|fetch)$"]);
  const remotes = new Map();
  for (const line of lines(config.out)) {
    const [key, ...rest] = line.split(" ");
    const value = rest.join(" ");
    const name = key.slice("remote.".length, key.lastIndexOf("."));
    if (!remotes.has(name)) remotes.set(name, { name, urls: [], fetch: [] });
    const remote = remotes.get(name);
    if (key.endsWith(".url")) {
      // A URL with no scheme, no host:path form, and no root is a path Git
      // resolved from the repository. It is written out in full when it names a
      // folder from there.
      const local = !/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^[^\\/]{2,}:/.test(value) && !isAbsolute(value);
      const base = local && bases.find((folder) => existsSync(resolve(folder, value)));
      remote.urls.push(base ? realOrSelf(resolve(base, value)) : value);
    } else remote.fetch.push(value);
  }
  return {
    head: head.status === 0 ? head.out.trim() : null,
    branch: branch.status === 0 ? branch.out.trim().replace(/^refs\/heads\//, "") : null,
    format: format.status === 0 ? format.out.trim() : "sha1",
    // Git fetches from the first URL.
    remotes: [...remotes.values()].filter((remote) => remote.urls.length).map((remote) => ({ ...remote, url: remote.urls[0] })),
  };
}

const quote = (text) => `"${text}"`;
const localDate = (time) => {
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// Writes the backup of one unit into path and returns its size in bytes. Every
// file is read back after it is written, every bundle is checked whole and
// verified against the repository it came from, and every staged patch is
// checked to apply to the commit it was made against. Throws on any failure.
function writeBackup(path, unit, found, now) {
  let bytes = 0;
  const write = (file, data) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data, { flag: "wx" });
    if (!readFileSync(file).equals(data)) throw new Error(`${file} did not read back as written`);
    bytes += data.length;
  };
  // Returns the refs the bundle names, as "sha ref" pairs.
  const bundle = (cwd, select, revs, file) => {
    if (git(cwd, [...select, "bundle", "create", file, ...revs]).status !== 0) throw new Error(`git could not bundle ${cwd}: ${gitTrouble}`);
    if (!bundleIsWhole(file)) throw new Error(`${file} did not read back whole`);
    if (git(cwd, [...select, "bundle", "verify", file]).status !== 0) throw new Error(`git could not verify ${file}: ${gitTrouble}`);
    const heads = git(cwd, [...select, "bundle", "list-heads", file]);
    if (heads.status !== 0) throw new Error(`git could not list ${file}: ${gitTrouble}`);
    bytes += lstatSync(file).size;
    return lines(heads.out).map((line) => line.split(" "));
  };
  const rel = (at) => relative(unit, at).split(sep).join("/") || ".";
  const where = (at) => (rel(at) === "." ? "the folder itself" : `\`${rel(at)}\` in the folder`);
  const names = new Map();
  const partName = (at) => `${names.size + 1}-${slug(rel(at) === "." ? basename(unit) : rel(at), "part")}`;
  const remotesText = (remotes) => remotes.map((r) => `\`${r.name}\` at \`${r.url}\``).join(", ");
  // The remotes go back as Git wrote them, every URL and fetch refspec, in a
  // config file Git itself writes, so no shell ever reads a URL or a refspec.
  const writeRemotes = (dir, info) => {
    const file = join(dir, "remotes.config");
    for (const r of info.remotes) {
      for (const [key, values] of [["url", r.urls], ["fetch", r.fetch]]) {
        for (const value of values) {
          if (git(dir, ["config", "--file", file, "--add", `remote.${r.name}.${key}`, value]).status !== 0) throw new Error(`git could not write ${file}: ${gitTrouble}`);
        }
      }
    }
    const back = git(dir, ["config", "--file", file, "--get-all", `remote.${info.remotes[0].name}.url`]);
    if (back.status !== 0 || lines(back.out)[0] !== info.remotes[0].url) throw new Error(`${file} did not read back as written`);
    bytes += lstatSync(file).size;
    return file;
  };
  // A new repository with every remote brought back and fetched, so each
  // commit a remote-tracking branch held is there again. The remotes file is
  // copied into the new repository and included from its config, so the
  // repository keeps its remotes after the backup expires.
  const fromRemotes = (target, info, dir) => {
    const init = `git init${info.format === "sha1" ? "" : ` --object-format=${info.format}`} ${quote(target)}`;
    if (!info.remotes.length) return [init];
    const file = writeRemotes(dir, info);
    // Each remote is fetched by name, since fetch --all skips one set to.
    // A remote with a name a shell would change is reached through fetch --all.
    const fetches = info.remotes.filter((r) => plain(r.name)).map((r) => `git -C ${quote(target)} fetch -- ${r.name}`);
    if (fetches.length < info.remotes.length) fetches.push(`git -C ${quote(target)} fetch --all`);
    return [init, "```", "", `Copy \`${file}\` into \`${target}/.git\`, then:`, "", "```",
      `git -C ${quote(target)} config --add include.path remotes.config`, ...fetches];
  };
  const fromRemotesText = (info) => `Its repository needed no backup, since its remote-tracking branches held every commit, so it comes back from its remotes: ${remotesText(info.remotes)}. If a remote no longer holds those commits, the steps below fail.`;
  // The branch is set and checked out by its full name, so a tag of the same
  // name cannot be taken for it. A name a shell would change goes back as the
  // commit alone.
  const checkout = (at, info) => (info.branch && plain(info.branch)
    ? [`${at} update-ref refs/heads/${info.branch} ${info.head}`, `${at} symbolic-ref HEAD refs/heads/${info.branch}`, `${at} reset -q --hard`]
    : [`${at} checkout -q -f --detach ${info.head}`]);
  const branchNote = (info) => (info.branch && !plain(info.branch) ? ` Check out \`${info.branch}\` by hand afterwards, since a shell would change its name.` : "");
  const doc = [
    `# Backup of ${basename(unit)}`,
    "",
    `agent-temp saved the Git work in \`${unit}\` on ${localDate(now)}, so that agent-temp could delete that folder. agent-temp deletes this backup once it is ${BACKUP_MAX_AGE_DAYS} days old, on or after ${localDate(now + BACKUP_MAX_AGE_DAYS * DAY_MS)}. It saved only what Git held that exists nowhere else: commits, branches, and stashes on no remote, and the changed and untracked files Git does not ignore. Nothing else in the folder was saved. Move what is worth keeping into its project before the backup goes.`,
    "",
    "Each numbered folder is one part. In the commands, `<dir>` is a new folder to put the part back into.",
  ];

  for (const repo of found.repos) {
    const name = partName(repo.store);
    names.set(norm(repo.store), name);
    const dir = join(path, name);
    mkdirSync(dir);
    const select = ["--git-dir", repo.store];
    const file = join(dir, "refs.bundle");
    let advertised = [];
    let whole = !repo.revs.includes("--not");
    try {
      if (repo.revs.length) advertised = bundle(repo.store, select, repo.revs, file);
    } catch (error) {
      // Git makes no bundle when no ref names a commit in it, as when a remote
      // holds the newest stash but not the older ones. Leaving out nothing then
      // still saves them, within the same size cap.
      if (!/empty bundle/.test(error.message)) throw error;
      advertised = bundle(repo.store, select, repo.revs.filter((arg) => arg !== "--not" && arg !== "--remotes"), file);
      whole = true;
    }
    // Every ref goes back by name from refs.txt, those at commits a remote holds
    // too. The bundle only carries objects, which git bundle unbundle always
    // stores, where a fetch skips a pack whose named commits are already there.
    const refsFile = join(dir, "refs.txt");
    const rest = repo.refs;
    if (rest.length) write(refsFile, Buffer.from(rest.map(([sha, ref]) => `update ${ref} ${sha}\n`).join("")));
    const info = describe(repo.store, select, [found.mains.get(norm(repo.store)), basename(repo.store).toLowerCase() === ".git" ? dirname(repo.store) : repo.store].filter(Boolean));
    const saved = [];
    if (advertised.length) saved.push(`\`refs.bundle\` holds ${whole ? "all of its commits" : "the commits on no remote-tracking branch"}${repo.stashes.length ? ", and the stashes" : ""}.`);
    if (rest.length) saved.push("`refs.txt` names every branch, tag, and other ref the repository had, for `git update-ref --stdin`.");
    if (info.remotes.length) saved.push("`remotes.config` holds its remotes.");
    doc.push("", `## ${name}: the Git repository at ${where(repo.store)}`, "");
    doc.push(info.remotes.length ? `Its remotes: ${remotesText(info.remotes)}.${whole ? "" : " The bundle leaves out what the remote-tracking branches held, so fetch the remotes first. If a remote no longer holds those commits, the bundle cannot be read."}` : "It had no remote.");
    if (info.head) doc.push("", `Its HEAD was \`${info.head}\`${info.branch ? ` on \`${info.branch}\`` : ", detached"}.${branchNote(info)}`);
    doc.push("", ...saved.map((line) => `- ${line}`), "", "```");
    const at = `git -C ${quote("<dir>")}`;
    doc.push(...fromRemotes("<dir>", info, dir));
    if (advertised.length) doc.push(`${at} bundle unbundle ${quote(file)}`);
    if (rest.length) doc.push(`${at} update-ref --stdin < ${quote(refsFile)}`);
    if (info.head) doc.push(...checkout(at, info));
    // git stash store puts each on top, so the oldest goes first. Characters a
    // shell would act on are left out of each message.
    for (const entry of [...repo.stashes].reverse()) doc.push(`${at} stash store -m ${quote(entry.message.replace(/["$`!%\\]/g, ""))} ${entry.sha}`);
    doc.push("```");
    // PowerShell has no < redirection, and its pipe changes the line endings.
    if (rest.length) {
      const line = `${at} update-ref --stdin < ${quote(refsFile)}`.replace(/'/g, "''");
      doc.push("", "From PowerShell, run the `update-ref` line through `cmd /c` instead, doubling any single quote in `<dir>`:", "", "```powershell", `cmd /c '${line}'`, "```");
    }
  }

  for (const tree of found.trees) {
    const name = partName(tree.checkout);
    names.set(norm(tree.checkout), name);
    const dir = join(path, name);
    mkdirSync(dir);
    // A relative remote URL is read from the main working tree the scan found,
    // then the one Git lists, which is the Git folder when the two are apart,
    // then this working tree. The first that leads somewhere wins.
    const listed = lines(git(tree.checkout, ["worktree", "list", "--porcelain", "-z"]).out, "\0").find((field) => field.startsWith("worktree "));
    const info = describe(tree.checkout, [], [found.mains.get(norm(tree.commonDir)), listed && resolve(listed.slice("worktree ".length)), tree.checkout].filter(Boolean));
    const saved = [];
    const patchFile = join(dir, "staged.patch");
    if (tree.staged) {
      const patch = git(tree.checkout, ["diff", "--cached", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/", "--ignore-submodules=none"], { encoding: "buffer" });
      if (patch.status !== 0) throw new Error(`git could not list the staged changes in ${tree.checkout}: ${gitTrouble}`);
      if (patch.out.length) {
        write(patchFile, patch.out);
        // The patch must apply to the commit it was made against, checked in an
        // index of its own so the repository is not touched.
        const index = { env: { GIT_INDEX_FILE: join(dir, "check.index") } };
        const base = git(tree.checkout, ["read-tree", ...(info.head ? [info.head] : ["--empty"])], index);
        const applies = base.status === 0 && git(tree.checkout, ["apply", "--cached", "--check", patchFile], index).status === 0;
        rmSync(join(dir, "check.index"), { force: true });
        if (!applies) throw new Error(`the staged changes in ${tree.checkout} did not make a patch that applies: ${gitTrouble}`);
        saved.push("`staged.patch` holds the staged changes.");
      }
    }
    for (const file of tree.files) {
      const source = join(tree.checkout, file.rel);
      const target = join(dir, "files", file.rel);
      write(target, readFileSync(source));
      if (process.platform !== "win32") chmodSync(target, lstatSync(source).mode & 0o777);
    }
    if (tree.files.length) saved.push("`files` holds the changed and untracked files as they were, in their own layout.");
    let advertised = [];
    if (tree.bundleRevs.length) {
      advertised = bundle(tree.checkout, [], tree.bundleRevs, join(dir, "refs.bundle"));
      saved.push("`refs.bundle` holds the commits of this worktree's HEAD and its own refs that are on no remote-tracking branch.");
    }
    const repoPart = names.get(norm(tree.commonDir));
    const inside = isSameOrInside(tree.commonDir, unit);
    const at = `git -C ${quote("<dir>")}`;
    doc.push("", `## ${name}: the working tree at ${where(tree.checkout)}`, "");
    doc.push(info.head ? `Its HEAD was \`${info.head}\`${info.branch ? ` on \`${info.branch}\`` : ", detached"}.${tree.linked ? "" : branchNote(info)}` : "It had no commit yet.");
    doc.push("", ...saved.map((line) => `- ${line}`));
    if (tree.deleted.length) doc.push("", "These files had been deleted:", "", ...tree.deleted.map((file) => `- \`${file}\``));
    if (tree.links.length) doc.push("", "These links were not copied:", "", ...tree.links.map((link) => `- \`${link.rel}\` pointed to \`${link.target}\``));
    if (tree.linked) {
      // A linked worktree goes back as a new worktree of its repository.
      let repo = `git -C ${quote("<repo>")}`;
      if (repoPart) doc.push("", `Its repository is part \`${repoPart}\`. Put that part back first, using \`<repo>\` as its \`<dir>\`.`);
      else if (!inside) {
        repo = `git --git-dir ${quote(tree.commonDir)}`;
        doc.push("", `Its repository is \`${tree.commonDir}\`, outside the deleted folder. The steps below add a worktree to it, so it must still be there.`);
      } else doc.push("", `${fromRemotesText(info)} The repository goes into a new folder, \`<repo>\` below.`);
      doc.push("", "```");
      if (!repoPart && inside) doc.push(...fromRemotes("<repo>", info, dir));
      if (advertised.length) doc.push(`${repo} bundle unbundle ${quote(join(dir, "refs.bundle"))}`);
      doc.push(`${repo} worktree add --detach ${quote("<dir>")} ${info.head}`);
      for (const [sha, ref] of tree.ownRefs) doc.push(`${at} update-ref ${ref} ${sha}`);
    } else {
      if (repoPart) doc.push("", `Its repository is part \`${repoPart}\`. Put that part back into \`<dir>\` first.`);
      else if (!inside) doc.push("", `Its repository is \`${tree.commonDir}\`, outside the deleted folder. The steps below clone it, so it must still be there.`);
      else if (info.remotes.length) doc.push("", fromRemotesText(info));
      doc.push("", "```");
      if (!repoPart && !inside) doc.push(`git clone ${quote(tree.commonDir)} ${quote("<dir>")}`);
      else if (!repoPart) doc.push(...fromRemotes("<dir>", info, dir));
      if (info.head) doc.push(...checkout(at, info));
    }
    if (saved.some((line) => line.startsWith("`staged.patch`"))) doc.push(`${at} apply --index ${quote(patchFile)}`);
    doc.push("```");
    const steps = [];
    if (tree.deleted.length) steps.push("delete the files listed as deleted");
    if (tree.files.length) steps.push(`copy everything in \`${join(dir, "files")}\` into \`<dir>\`, replacing what is there`);
    if (steps.length) doc.push("", `Then ${steps.join(", then ")}.`);
  }

  write(join(path, "RESTORE.md"), Buffer.from(`${doc.join("\n")}\n`));
  return bytes;
}

// Saves the Git work of one unit into a new folder in the backups folder, and
// returns where and how big, or why it could not. A failed or oversized backup
// is removed.
function backUp(root, unit, found) {
  const folder = join(root, BACKUPS);
  try {
    mkdirSync(folder, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") return { error: `could not make ${folder} (${error.code})` };
  }
  const stat = lstatSync(folder, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return { error: `${folder} is not a folder` };
  const now = Date.now();
  // Only characters no shell acts on, since the commands in RESTORE.md name it.
  const name = relative(root, unit).split(sep).join("-").replace(/[^\w.@+-]+/g, "-").replace(/^-+/, "").slice(0, 100) || "folder";
  let path;
  for (let n = 1; !path && n < 100; n++) {
    const candidate = join(folder, `${name}-${localDate(now)}${n > 1 ? `-${n}` : ""}`);
    try {
      mkdirSync(candidate);
      path = candidate;
    } catch (error) {
      if (error.code !== "EEXIST") return { error: `could not make a backup folder (${error.code})` };
    }
  }
  if (!path) return { error: "could not pick an unused backup name" };
  const discard = () => rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  try {
    const bytes = writeBackup(path, unit, found, now);
    if (bytes > BACKUP_MAX_BYTES) {
      discard();
      return { over: bytes };
    }
    return { path, bytes };
  } catch (error) {
    try {
      discard();
    } catch {}
    return { error: error.message };
  }
}

// Deletes the rebuildable output in a folder unit the prune keeps, and records
// what went. The caller has settled that the unit's newest file is old enough.
function stripUnit(unit, dryRun, result) {
  const output = rebuildableOutput(unit.path);
  if (!output?.length) return;
  const record = { path: unit.path, folders: [], bytes: 0 };
  for (const item of output) {
    if (!dryRun) {
      try {
        remove(item.path, item.stat);
      } catch (error) {
        result.stripFailed.push({ path: item.path, error: error.code ?? error.message });
        continue;
      }
    }
    record.folders.push(item.path);
    record.bytes += item.bytes;
  }
  if (!record.folders.length) return;
  result.stripped.push(record);
  result.strippedBytes += record.bytes;
}

function prune(root, maxAgeDays, dryRun) {
  const now = Date.now();
  const result = {
    root, maxAgeDays, dryRun,
    deleted: [], kept: 0, keptForGit: [], unreadable: [], failed: [], staleWorktreeEntries: [],
    stripped: [], stripFailed: [],
    deletedBytes: 0, backupBytes: 0, strippedBytes: 0, freedBytes: 0,
  };
  if (rootIsGit(root)) {
    result.rootIsGit = true;
    return result;
  }
  for (const unit of units(root)) {
    const limit = unit.kind === "backup" ? BACKUP_MAX_AGE_DAYS : maxAgeDays;
    const old = measureIfOld(unit.path, unit.stat, (mtime) => (now - mtime) / DAY_MS <= limit);
    const strippable = taskFolder(unit);
    if (old === null || old === UNREAD) {
      result.kept++;
      if (old === UNREAD) result.unreadable.push({ path: unit.path });
      // Under the age limit but with nothing in it newer than the strip age.
      else if (strippable) {
        const idle = measureIfOld(unit.path, unit.stat, (mtime) => (now - mtime) / DAY_MS < STRIP_AGE_DAYS);
        if (idle && idle !== UNREAD) stripUnit(unit, dryRun, result);
      }
      continue;
    }
    const record = { path: unit.path, ageDays: Math.floor((now - old.newest) / DAY_MS), bytes: old.bytes };
    // A folder the prune keeps is old enough to be stripped, unless it changed
    // while a backup of it was being made.
    const keep = (at, reason, strip = true) => {
      result.kept++;
      result.keptForGit.push({ ...record, at, reason });
      if (strip && strippable) stripUnit(unit, dryRun, result);
    };
    let worktrees = [];
    if (strippable) {
      const judged = judgeFolder(unit.path);
      if (judged.action === "keep") {
        keep(judged.at, judged.reason);
        continue;
      }
      if (judged.action === "backup") {
        if (dryRun) record.backupBytes = judged.estimate;
        else {
          const saved = backUp(root, unit.path, judged.found);
          if (saved.error) {
            keep(unit.path, `could not be backed up, so nothing was deleted: ${saved.error}`);
            continue;
          }
          if (saved.over) {
            keep(unit.path, `needs a backup of ${size(saved.over)}, over the ${size(BACKUP_MAX_BYTES)} limit`);
            continue;
          }
          record.backup = saved.path;
          record.backupBytes = saved.bytes;
          result.backupBytes += record.backupBytes;
          // A file written while the backup was made would not be in it.
          const stat = lstatSync(unit.path, { throwIfNoEntry: false });
          const again = stat && measureIfOld(unit.path, stat, (mtime) => (now - mtime) / DAY_MS <= limit);
          if (again?.newest !== old.newest || again.bytes !== old.bytes) {
            keep(unit.path, `changed while it was being backed up, so it was kept, with the backup in ${under(root, saved.path)}`, false);
            continue;
          }
        }
        if (dryRun) result.backupBytes += record.backupBytes;
      }
      worktrees = judged.worktrees;
    }
    if (!dryRun) {
      try {
        remove(unit.path, unit.stat);
      } catch (error) {
        result.failed.push({ ...record, error: error.code ?? error.message });
        continue;
      }
    }
    result.deleted.push(record);
    result.deletedBytes += record.bytes;
    if (!dryRun) result.staleWorktreeEntries.push(...clearWorktrees(worktrees).map(({ repo }) => repo));
  }
  result.freedBytes = result.deletedBytes - result.backupBytes + result.strippedBytes;
  return result;
}

const count = (n, one, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const days = (n) => count(n, "day");

function size(bytes) {
  const names = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let i = 0;
  while (Math.abs(value) >= 1000 && i < names.length - 1) {
    value /= 1000;
    i++;
  }
  return `${i && Math.abs(value) < 100 ? value.toFixed(1) : Math.round(value)} ${names[i]}`;
}

const under = (root, path) => (isSameOrInside(path, root) ? relative(root, path) || "." : path);

function spaceChange(result) {
  const net = result.deletedBytes - result.backupBytes;
  const about = result.dryRun ? "about " : "";
  return net < 0 ? `using ${about}${size(-net)} more` : `freeing ${about}${size(net)}`;
}

// One line for the prune that new runs, or nothing when nothing was old.
function pruneLine(result) {
  const parts = [];
  const backedUp = result.deleted.filter((item) => item.backup).length;
  if (result.deleted.length) parts.push(`deleted ${count(result.deleted.length, "old entry", "old entries")}, ${spaceChange(result)}`);
  if (result.stripped.length) parts.push(`stripped rebuildable output from ${count(result.stripped.length, "folder")}, freeing ${size(result.strippedBytes)}`);
  if (result.stripFailed.length) parts.push(`could not strip ${count(result.stripFailed.length, "folder")}`);
  if (backedUp) parts.push(`backed up ${count(backedUp, "of them", "of them")} first`);
  const keptOld = result.keptForGit.length + result.unreadable.length;
  if (keptOld) parts.push(`kept ${count(keptOld, "old folder")} (prune --dry-run says which and why)`);
  if (result.failed.length) parts.push(`could not delete ${count(result.failed.length, "old entry", "old entries")}`);
  if (result.staleWorktreeEntries.length) parts.push(`could not clear ${count(result.staleWorktreeEntries.length, "stale worktree entry", "stale worktree entries")}`);
  if (result.rootIsGit) parts.push("pruned nothing, since the root is a Git checkout or Git folder");
  return parts.length ? `agent-temp: pruned ${result.root}: ${parts.join(", ")}` : null;
}

function printPrune(result, list) {
  if (result.dryRun) console.log("Dry run, nothing changed.");
  const { root, dryRun } = result;
  const item = (entry) => `${under(root, entry.path)} (${days(entry.ageDays)}, ${size(entry.bytes)})`;
  const backups = result.deleted.filter((entry) => entry.backupBytes !== undefined);
  const recent = result.kept - result.keptForGit.length - result.unreadable.length;
  if (result.rootIsGit) {
    console.log(`Pruned nothing: ${root} is a Git checkout or Git folder, which owns what is in it.`);
    return;
  }
  if (!result.deleted.length && !result.stripped.length && !result.stripFailed.length && !result.keptForGit.length && !result.unreadable.length && !result.failed.length) {
    console.log(`Nothing old in ${root}. Kept ${count(recent, "recent entry", "recent entries")}.`);
    return;
  }
  if (result.deleted.length) {
    const about = dryRun ? "about " : "";
    console.log(
      `${dryRun ? "Would delete" : "Deleted"} ${count(result.deleted.length, "old entry", "old entries")}, ${spaceChange(result)}` +
        (backups.length ? ` after ${about}${size(result.backupBytes)} of backups.` : "."),
    );
    // Each backed-up entry has a line of its own below.
    const plain = result.deleted.filter((entry) => entry.backupBytes === undefined);
    const shown = list ? plain : plain.sort((a, b) => b.bytes - a.bytes).slice(0, 5);
    if (!list && shown.length) console.log(backups.length ? "Biggest deleted without a backup:" : "Biggest:");
    for (const entry of shown) console.log(`  ${item(entry)}`);
  }
  if (backups.length) {
    console.log(dryRun ? "Would back up, then delete:" : "Backed up, then deleted:");
    for (const entry of backups) {
      console.log(`  ${item(entry)}: ${dryRun ? `about ${size(entry.backupBytes)}` : `${under(root, entry.backup)}, ${size(entry.backupBytes)}`}`);
    }
  }
  if (result.stripped.length) {
    const about = dryRun ? "about " : "";
    const folders = result.stripped.reduce((total, entry) => total + entry.folders.length, 0);
    console.log(
      `${dryRun ? "Would strip" : "Stripped"} ${count(folders, "rebuildable folder")} from ${count(result.stripped.length, "entry", "entries")} idle for a day, freeing ${about}${size(result.strippedBytes)}` +
        (list ? ":" : ", the biggest entries:"),
    );
    const shown = [...result.stripped].sort((a, b) => b.bytes - a.bytes).slice(0, list ? Infinity : 5);
    for (const entry of shown) {
      console.log(`  ${under(root, entry.path)} (${size(entry.bytes)}): ${entry.folders.map((folder) => under(entry.path, folder)).join(", ")}`);
    }
  }
  for (const entry of result.stripFailed) console.log(`Could not strip ${under(root, entry.path)}: ${entry.error}`);
  if (result.keptForGit.length || result.unreadable.length) {
    console.log(dryRun ? "Would keep:" : "Kept:");
    for (const entry of result.keptForGit) {
      console.log(`  ${item(entry)}: ${norm(entry.at) === norm(entry.path) ? "" : `${under(entry.path, entry.at)} `}${entry.reason}`);
    }
    for (const entry of result.unreadable) console.log(`  ${under(root, entry.path)} (age and size unknown): has a part that could not be read`);
  }
  if (result.failed.length) {
    console.log("Could not delete:");
    for (const entry of result.failed) console.log(`  ${item(entry)}: ${entry.error}${entry.backup ? `, backed up to ${under(root, entry.backup)}` : ""}`);
  }
  for (const repo of result.staleWorktreeEntries) console.log(`Could not clear the stale worktree entry in ${repo}.`);
  console.log(`Kept ${count(recent, "recent entry", "recent entries")} in ${root}.`);
}

// Sizes every unit, many folders at a time, recording each one's file count,
// total size, newest file, whether it holds anything Git, and whether any part
// could not be read, and calls done with each unit as soon as it is sized.
async function sizeUnits(list, done) {
  const queue = [];
  const finish = (unit) => {
    if (unit.newest === -Infinity) unit.newest = unit.stat.mtimeMs;
    done(unit);
  };
  for (const unit of list) {
    Object.assign(unit, { files: 0, bytes: 0, newest: -Infinity, git: false, unreadable: false, pending: 0 });
    if (unit.isFolder) {
      unit.pending++;
      queue.push([unit.path, unit]);
    } else {
      Object.assign(unit, { files: 1, bytes: unit.stat.size, newest: unit.stat.mtimeMs });
      finish(unit);
    }
  }
  const read = async (dir, unit) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      unit.unreadable = true;
      return;
    }
    const names = entries.map((entry) => entry.name);
    if (isCheckout(names) || isGitFolder(names)) unit.git = true;
    await Promise.all(
      entries.map(async (entry) => {
        const full = join(dir, entry.name);
        // A listing marks a link or junction as a link, never as a folder, so a
        // folder it names needs no stat of its own.
        if (entry.isDirectory()) {
          unit.pending++;
          queue.push([full, unit]);
          return;
        }
        try {
          const s = await lstat(full);
          if (s.isDirectory() && !s.isSymbolicLink()) {
            unit.pending++;
            queue.push([full, unit]);
          } else {
            unit.files++;
            unit.bytes += s.size;
            if (s.mtimeMs > unit.newest) unit.newest = s.mtimeMs;
          }
        } catch {
          unit.unreadable = true;
        }
      }),
    );
  };
  let active = 0;
  await new Promise((walked) => {
    const pump = () => {
      while (active < 64 && queue.length) {
        active++;
        const [dir, unit] = queue.pop();
        read(dir, unit).finally(() => {
          active--;
          if (--unit.pending === 0) finish(unit);
          pump();
        });
      }
      if (!active && !queue.length) walked();
    };
    pump();
  });
}

// A name with a part that is a temp word, optionally followed by digits, when
// split on -, _, ., and spaces.
const looksLikeTemp = (name) => name.split(/[-_. ]+/).some((part) => /^(tmp|temp|scratch|eval)\d*$/i.test(part));

// Folders outside the root that look like agent temp, one level below the top of
// each drive (or /) and the home folder: a name that looks like temp, and on
// Windows a one-letter folder at the top of a drive holding a folder named like
// the root, which a POSIX drive path such as /c/... handed to a Windows program
// makes. Only names and the entries they name are read.
async function findStrays(root) {
  const tops = process.platform === "win32" ? [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`) : ["/"];
  const skipped = [...osTempFolders()].map(norm);
  const rootName = basename(root);
  const isFolder = async (path) => {
    try {
      const s = await lstat(path);
      return s.isDirectory() && !s.isSymbolicLink();
    } catch {
      return false;
    }
  };
  // A drive that does not answer, such as a disconnected network drive, is skipped.
  const within = (promise) => Promise.race([promise, new Promise((_, reject) => setTimeout(reject, 5000).unref())]);
  const look = async (base, isTop) => {
    let names;
    try {
      names = await within(readdir(base));
    } catch {
      return [];
    }
    const found = [];
    for (const name of names) {
      const path = join(base, name);
      const driveLetter = process.platform === "win32" && isTop && /^[a-z]$/i.test(name);
      if ((!looksLikeTemp(name) && !driveLetter) || isSameOrInside(root, path) || skipped.includes(norm(path)) || !(await isFolder(path))) continue;
      if (looksLikeTemp(name)) found.push({ path, why: "named like temp" });
      else if (await isFolder(join(path, rootName))) {
        found.push({ path, why: `holds ${rootName}, as a POSIX-style path such as /${name}/${rootName} handed to a Windows program does` });
      }
    }
    return found;
  };
  const all = (await Promise.all([...tops.map((top) => look(top, true)), look(resolve(homedir()), false)])).flat();
  return all.filter((stray, i) => all.findIndex((other) => norm(other.path) === norm(stray.path)) === i);
}

// Judges old folders in worker threads, since each judgment waits on many Git
// processes, which would stall the walk of everything else. A worker that fails
// keeps its folder.
function judgePool(threads) {
  const idle = [];
  const waiting = [];
  const workers = [];
  const next = () => {
    while (waiting.length && (idle.length || workers.length < threads)) {
      if (!idle.length) {
        const worker = new Worker(new URL(import.meta.url));
        worker.on("message", (judged) => {
          worker.task.resolve(judged);
          worker.task = null;
          idle.push(worker);
          next();
        });
        // A worker that fails or stops keeps the folder it was judging.
        const lost = () => {
          if (!workers.includes(worker)) return;
          workers.splice(workers.indexOf(worker), 1);
          if (idle.includes(worker)) idle.splice(idle.indexOf(worker), 1);
          worker.task?.resolve({ action: "keep", at: worker.task.path, reason: "could not be inspected: its check stopped unexpectedly" });
          worker.task = null;
          next();
        };
        worker.on("error", lost);
        worker.on("exit", lost);
        workers.push(worker);
        idle.push(worker);
      }
      const worker = idle.pop();
      worker.task = waiting.shift();
      worker.postMessage(worker.task.path);
    }
  };
  return {
    judge: (path) => new Promise((resolve) => {
      waiting.push({ path, resolve });
      next();
    }),
    close: () => Promise.all(workers.splice(0).map((worker) => worker.terminate())),
  };
}

const largeTask = (unit) => taskFolder(unit) && !unit.unreadable && unit.bytes > LARGE_BYTES;

// Returns the report's text.
async function report(root, maxAgeDays, list, json) {
  console.error(`agent-temp: sizing every file under ${root}. On a large root this takes a few minutes.`);
  const out = [];
  const print = (line) => out.push(line);
  const now = Date.now();
  const gitRoot = rootIsGit(root);
  const entries = [...units(root)];
  const pool = judgePool(4);
  const judgments = [];
  const decide = (unit) => {
    unit.ageDays = Math.max(0, Math.floor((now - unit.newest) / DAY_MS));
    const limit = unit.kind === "backup" ? BACKUP_MAX_AGE_DAYS : maxAgeDays;
    if (gitRoot) Object.assign(unit, { action: "keep", reason: "is in a root that is a Git checkout or Git folder" });
    else if (unit.unreadable) Object.assign(unit, { action: "keep", reason: "has a part that could not be read, so its age is unknown" });
    else if ((now - unit.newest) / DAY_MS <= limit) unit.action = "keep";
    else if (!unit.isFolder || unit.kind !== "entry" || !unit.git) unit.action = "delete";
    else {
      judgments.push(pool.judge(unit.path).then((judged) => {
        unit.action = judged.action;
        if (judged.action === "keep") Object.assign(unit, { at: judged.at, reason: judged.reason });
        if (judged.action === "backup") unit.backupBytes = judged.estimate;
      }));
    }
  };
  const [, strays] = await Promise.all([sizeUnits(entries, decide), findStrays(root)]);
  await Promise.all(judgments);
  await pool.close();
  entries.sort((a, b) => b.bytes - a.bytes);
  const toDelete = entries.filter((unit) => unit.action !== "keep");
  const backups = entries.filter((unit) => unit.action === "backup");
  const keptOld = entries.filter((unit) => unit.reason);
  const sum = (items, field = "bytes") => items.reduce((total, unit) => total + unit[field], 0);
  const asJson = (unit) => ({
    path: unit.path, bytes: unit.bytes, files: unit.files, ageDays: unit.ageDays, action: unit.action,
    ...(unit.stat.isSymbolicLink() && { link: true }),
    ...(largeTask(unit) && { large: true }),
    ...(unit.reason && { at: unit.at ?? unit.path, reason: unit.reason }),
    ...(unit.backupBytes !== undefined && { backupBytes: unit.backupBytes }),
  });
  if (json) {
    print(JSON.stringify({
      root, maxAgeDays, backupMaxAgeDays: BACKUP_MAX_AGE_DAYS, bytes: sum(entries), files: sum(entries, "files"),
      actionScope: "whole entries", entries: entries.map(asJson), strays,
    }, null, 2));
    return `${out.join("\n")}\n`;
  }
  const what = (unit) => {
    if (unit.action === "delete") return "delete";
    if (unit.action === "backup") return `back up about ${size(unit.backupBytes)}, then delete`;
    if (!unit.reason) return "keep, recent";
    return `keep, ${unit.at && norm(unit.at) !== norm(unit.path) ? `${under(unit.path, unit.at)} ` : ""}${unit.reason}`;
  };
  const line = (bytes, age, text) => `${size(bytes).padStart(8)}  ${age.padEnd(9)} ${text}`;
  const tally = (items) => {
    const going = items.filter((unit) => unit.action !== "keep").length;
    return [going && `${going.toLocaleString("en-US")} to delete`, items.length - going && `${(items.length - going).toLocaleString("en-US")} to keep`].filter(Boolean).join(", ");
  };
  print(`${root}: ${size(sum(entries))} in ${count(sum(entries, "files"), "file")} and ${count(entries.length, "entry", "entries")}. Age limit ${days(maxAgeDays)}, backups ${days(BACKUP_MAX_AGE_DAYS)}.`);
  print("");
  // Links, large tasks and old entries the prune keeps or backs up always show. Loose files at the top,
  // which programs pointed at the root leave there, are one line, and so is the
  // rest past the biggest.
  const loose = list ? [] : entries.filter((unit) => unit.loose && unit.action !== "backup" && !unit.reason);
  const rest = entries.filter((unit) => !loose.includes(unit));
  const shown = list ? rest : rest.filter((unit, i) => i < REPORT_LINES || unit.stat.isSymbolicLink() || largeTask(unit) || unit.action === "backup" || unit.reason);
  const hidden = rest.filter((unit) => !shown.includes(unit));
  for (const unit of shown) {
    const label = unit.stat.isSymbolicLink() ? "link, " : largeTask(unit) ? "over 1 GB, " : "";
    const text = `${under(root, unit.path)}: ${label}${what(unit)}`;
    print(unit.unreadable ? `${"unknown".padStart(8)}  ${"unknown".padEnd(9)} ${text}` : line(unit.bytes, days(unit.ageDays), text));
  }
  if (loose.length) print(line(sum(loose), "", `${count(loose.length, "loose file")} at the top: ${tally(loose)}`));
  if (hidden.length) print(line(sum(hidden), "", `${count(hidden.length, "smaller entry", "smaller entries")}: ${tally(hidden)}`));
  print("");
  if (toDelete.length) {
    print(
      `The next prune deletes ${count(toDelete.length, "entry", "entries")}, ${size(sum(toDelete))}` +
        (backups.length ? `, backing up ${count(backups.length, "of them", "of them")} first, about ${size(sum(backups, "backupBytes"))}.` : "."),
    );
  } else print("The next prune deletes no whole entries.");
  if (!gitRoot && entries.some((unit) => taskFolder(unit) && unit.action === "keep")) print("For what it strips inside kept folders, run prune --dry-run --list.");
  if (keptOld.length) print(`It keeps ${count(keptOld.length, "old entry", "old entries")}, each listed above with why.`);
  if (strays.length) {
    print("");
    print("Folders outside the root that look like agent temp:");
    for (const stray of strays) print(`  ${stray.path}: ${stray.why}`);
  }
  return `${out.join("\n")}\n`;
}

// The one file or folder clean may act on, or a refusal saying why not. A
// Claude Code scratchpad, which the harness made, is emptied rather than
// deleted. Anything else is accepted only when it is an entry directly under the
// root, or inside one, other than the claude or claude-<uid> folder and the
// backups folder, or inside a scratchpad.
function cleanTarget(root, pathArg) {
  checkPathForm(pathArg);
  const written = resolve(pathArg);
  let stat;
  try {
    stat = lstatSync(written);
  } catch (error) {
    fail(error.code === "ENOENT" ? `refusing ${written}: it does not exist` : `refusing ${written}: it could not be read (${error.code})`);
  }
  if (stat.isSymbolicLink()) fail(`refusing ${written}: it is a link. Leave it for the prune.`);
  if (!stat.isDirectory() && !stat.isFile()) fail(`refusing ${written}: it is not a file or folder`);
  // Where the path really leads decides, so a link above it cannot carry clean
  // outside the root.
  const path = realpathSync.native(written);
  if (norm(path) === norm(root)) fail(`refusing the root itself: ${path}`);
  if (!isSameOrInside(path, root)) fail(`refusing ${path}: it is outside the root ${root}`);
  const parts = path.slice(root.length).split(sep).filter(Boolean);
  // A file directly under the root is a loose entry, even with a holder's or
  // the backups folder's name.
  if (sameName(parts[0], BACKUPS) && (parts.length > 1 || stat.isDirectory())) {
    fail(`refusing ${path}: backups in ${BACKUPS} are deleted only by the prune, once they are ${BACKUP_MAX_AGE_DAYS} days old`);
  }
  let scratchpad = false;
  if (isHarnessHolder(parts[0]) && (parts.length > 1 || stat.isDirectory())) {
    if (parts.length === 1) fail(`refusing ${path}: it holds every Claude Code session's temp, name one scratchpad instead`);
    const inScratchpad = parts.length >= 4 && !sameName(parts[1], BUNDLED_SKILLS) && sameName(parts[3], "scratchpad");
    if (!inScratchpad) fail(`refusing ${path}: under ${parts[0]}, clean takes only a scratchpad or something inside one`);
    scratchpad = parts.length === 4;
    if (scratchpad && !stat.isDirectory()) fail(`refusing ${path}: it is not a folder`);
  }
  // A process cannot delete the folder it runs in on every system, so a partly
  // deleted folder is avoided up front. A scratchpad stays, so running in it is fine.
  const cwd = realOrSelf(process.cwd());
  if (isSameOrInside(cwd, path) && !(scratchpad && norm(cwd) === norm(path))) {
    fail(`refusing ${path}: the current folder is inside it, run clean from another folder`);
  }
  return { path, empty: scratchpad, folder: stat.isDirectory() };
}

// Exit code of clean when another program holds something open or a part cannot
// be read, so it deletes nothing.
const KEPT = 3;

// Deletes the folder or file, or empties the scratchpad, whatever it holds,
// Git work included. Returns the process exit code.
function clean(root, pathArg, dryRun) {
  const { path, empty, folder } = cleanTarget(root, pathArg);
  const kept = (at, reason) => {
    console.error(`agent-temp: kept ${path} and deleted nothing: ${at} ${reason}`);
    return KEPT;
  };
  // A linked worktree leaves an entry in its main repository, which is cleared
  // after the delete so the repository stops listing it.
  const { worktrees, issue } = folder ? worktreesUnder(path) : { worktrees: [] };
  if (issue?.unreadable) return kept(issue.store, issue.reason);
  if (issue) {
    let advice = issue.ambiguous ? "Tell the user." : "Clean your finished worktrees first.";
    if (issue.named) {
      // Only offer a literal command for paths safe in double quotes.
      const safe = !/["$\x60!%\x00-\x1f\u201c-\u201e]/.test(issue.store + issue.named) &&
        (process.platform === "win32" || !(issue.store + issue.named).includes("\\"));
      const inside = isSameOrInside(issue.named, path) && isSameOrInside(issue.resolved, path);
      advice = issue.locked || !inside || !safe
        ? "Tell the user."
        : `If you made this worktree and it is gone because you shell-deleted it, run git --git-dir "${issue.store}" worktree remove "${issue.named}" to drop that entry alone, then retry clean. Otherwise tell the user.`;
    }
    fail(`refusing ${path}: ${issue.store} ${issue.reason}. ${advice}`);
  }
  warnMissingWorktrees(worktrees, path);
  if (dryRun) {
    console.log(`would ${empty ? "empty" : "delete"} ${path}`);
    return 0;
  }
  // Everything goes into one tombstone first. On Windows, where an open file
  // blocks a delete, it blocks this move too, so clean stops with nothing changed rather
  // than partway through, which could leave a checkout too broken to inspect.
  const tomb = join(empty ? path : dirname(path), `.agent-temp-deleting-${randomBytes(3).toString("hex")}`);
  if (empty) {
    mkdirSync(tomb);
    const moved = [];
    for (const name of listEntries(path)) {
      if (norm(join(path, name)) === norm(tomb)) continue;
      try {
        renameSync(join(path, name), join(tomb, name));
        moved.push(name);
      } catch (error) {
        try {
          for (const back of moved) renameSync(join(tomb, back), join(path, back));
          rmdirSync(tomb);
        } catch {
          console.error(`agent-temp: could not move entries back out of ${tomb}`);
          return 1;
        }
        return kept(join(path, name), `could not be moved (${error.code}), so something may be using it`);
      }
    }
  } else {
    try {
      renameSync(path, tomb);
    } catch (error) {
      return kept(path, `could not be moved (${error.code}), so something may be using it`);
    }
  }
  try {
    rmSync(tomb, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    console.error(`agent-temp: could not finish deleting ${path}, what is left is in ${tomb} (${error.code ?? error.message})`);
    return 1;
  }
  // Only after a full delete, since a worktree left in the tombstone still
  // needs its entry.
  for (const { repo, path: checkout } of clearWorktrees(worktrees)) console.error(`agent-temp: could not clear the stale worktree entry in ${repo} for ${checkout}`);
  console.log(`${empty ? "emptied" : "deleted"} ${path}`);
  return 0;
}

const slug = (text, fallback) =>
  text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || fallback;

function newTaskFolder(root, label, harness) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const prefix = `${slug(harness, "agent")}-${slug(label, "task")}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const path = join(root, `${prefix}-${randomBytes(3).toString("hex")}`);
    try {
      mkdirSync(path, { mode: 0o700 });
      return path;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  return fail("could not pick an unused folder name");
}

if (!isMainThread) {
  // A report's worker thread judges each old folder it is sent, and nothing else.
  parentPort.on("message", (path) => {
    const { action, at, reason, estimate } = judgeFolder(path);
    parentPort.postMessage({ action, at, reason, estimate });
  });
} else {
  const refuse = (command, names) => {
    for (const flag of names) if (flag in flags) fail(`--${flag} does not apply to ${command}`);
  };

  const { _: positional, flags } = parseArgs(process.argv.slice(2));
  const [command, ...rest] = positional;
  if (flags.help || !command) {
    console.log(HELP);
    process.exit(flags.help ? 0 : 2);
  }
  const root = checkedRoot(flags.root);
  const maxAgeDays = parseAge(flags["max-age-days"]);

  const warnMissingRoot = () => {
    if (flags.root && !present(root)) console.error(`agent-temp: root does not exist: ${root}`);
  };
  if (command === "root") {
    console.log(root);
  } else if (command === "prune") {
    if (rest.length) fail("prune takes no positional arguments");
    refuse("prune", ["harness", "no-prune"]);
    warnMissingRoot();
    const result = prune(root, maxAgeDays, Boolean(flags["dry-run"]));
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else printPrune(result, Boolean(flags.list));
    if (result.failed.length || result.stripFailed.length) process.exitCode = 1;
  } else if (command === "report") {
    if (rest.length) fail("report takes no positional arguments");
    refuse("report", ["dry-run", "harness", "no-prune"]);
    // Node fixes the size of its file system thread pool when it starts, four by
    // default, which caps how many folders the walk reads at once. So the report
    // runs in a child started with a larger pool.
    if (!process.env.UV_THREADPOOL_SIZE) {
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
        stdio: "inherit",
        env: { ...process.env, UV_THREADPOOL_SIZE: "64" },
      });
      process.exit(child.status ?? 1);
    }
    warnMissingRoot();
    const text = await report(root, maxAgeDays, Boolean(flags.list), Boolean(flags.json));
    // A drive that never answered the stray check would otherwise hold the process
    // open, so the process exits once the text is written out.
    process.stdout.write(text, () => process.exit(0));
  } else if (command === "clean") {
    if (rest.length !== 1 || !rest[0].trim()) fail("clean takes one path, the task folder, scratchpad, or temp file or folder to remove");
    refuse("clean", ["json", "list", "harness", "no-prune", "max-age-days"]);
    process.exitCode = clean(root, rest[0], Boolean(flags["dry-run"]));
  } else if (command === "new") {
    if (rest.length !== 1) fail("new takes one label, for example: agent-temp new \"fix login bug\" --harness codex");
    if (flags["dry-run"]) fail("--dry-run applies to prune and clean only");
    refuse("new", ["list"]);
    if (!flags["no-prune"]) {
      const line = pruneLine(prune(root, maxAgeDays, false));
      if (line) console.error(line);
    }
    console.log(newTaskFolder(root, rest[0], flags.harness ?? "agent"));
  } else {
    fail(`unknown command ${command}`);
  }
}
