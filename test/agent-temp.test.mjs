import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/agent-temp.mjs", import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));

const override = process.env.AGENT_TEMP_TEST_DIR;
const here = override ? realpathSync.native(override) :
  execFileSync(process.execPath, [cli, "new", "agent-temp-tests", "--harness", "node"], { encoding: "utf8", env }).trim();
if (!override) {
  test.after(() => {
    execFileSync(process.execPath, [cli, "clean", here], { env });
    assert.ok(!existsSync(here), "Suite task folder still exists after clean");
  });
}
const skill = realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));
const rel = relative(skill, here);
assert.ok(isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep), "Keep test fixtures outside the skill");

function run(root, ...args) {
  const result = spawnSync(process.execPath, [cli, "--root", root, ...args], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function sandbox(t) {
  const dir = mkdtempSync(join(here, "fixture-"));
  const undo = [];
  t.after(() => {
    const failures = [];
    for (const restore of undo) {
      try {
        restore();
      } catch (error) {
        failures.push(error);
      }
    }
    run(here, "clean", dir);
    if (failures.length) throw new AggregateError(failures, "Failed to restore test fixtures");
  });
  const root = join(dir, "root");
  mkdirSync(root);
  return { dir, root, undo };
}

function repo(path) {
  mkdirSync(path);
  const git = (...args) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8", env });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial", "--allow-empty", "--no-gpg-sign");
  return git;
}

for (const command of ["clean", "prune"]) {
  test(command + " clears only the deleted checkout and preserves moved worktrees", (t) => {
    const { dir, root, undo } = sandbox(t);
    const git = repo(join(dir, "main"));
    const other = repo(join(dir, "other"));
    const task = join(root, "task");
    let repaired = false;
    const missing = (owner, name, parent = task, locked = false) => {
      const path = join(parent, name);
      owner("worktree", "add", "-q", "--detach", path);
      if (locked) owner("worktree", "lock", path);
      const away = join(dir, name + "-away");
      renameSync(path, away);
      undo.push(() => {
        if (name === "stale" && repaired) return;
        if (existsSync(path)) run(root, "clean", path);
        mkdirSync(parent, { recursive: true });
        renameSync(away, path);
      });
    };
    missing(git, "stale");
    // A recreated directory still lacks the registered worktree.
    if (command === "clean") mkdirSync(join(task, "stale"));
    missing(git, "locked", task, true);
    missing(git, "offline", root);
    missing(other, "unrelated");
    git("worktree", "add", "-q", "--detach", join(dir, "live"));
    const checkout = join(task, "target");
    git("worktree", "add", "-q", "--detach", checkout);
    if (command === "clean") git("worktree", "add", "-q", "--detach", join(task, "another"));
    const old = new Date(Date.now() - 16 * 86400000);
    utimesSync(join(checkout, ".git"), old, old);
    if (command === "prune") {
      const dry = run(root, "prune", "--dry-run", "--list").stdout;
      assert.match(dry, /Would back up, then delete/);
      assert.doesNotMatch(dry, /freeing about -/);
      assert.equal(dry.match(/task \(/g)?.length, 1);
    }
    const args = command === "clean" ? ["clean", task] : ["prune"];
    const list = (owner) => owner("worktree", "list", "--porcelain");
    const before = list(git);
    assert.match(before, /\/stale\r?\n/);
    // A copied .git file can name a real repository without owning the entry.
    const copy = join(root, "copy");
    mkdirSync(copy);
    copyFileSync(join(checkout, ".git"), join(copy, ".git"));
    run(root, "clean", copy);
    assert.equal(list(git), before);
    const checkWarning = ({ stderr }) => {
      if (command !== "clean") return;
      for (const name of ["stale", "locked"]) {
        const warnings = stderr.split("\n").filter((line) => line.includes(join(task, name)));
        assert.equal(warnings.length, 1, stderr);
        assert.ok(warnings[0].includes(join(dir, "main", ".git")));
      }
      assert.ok(!stderr.includes(join(root, "offline")));
      assert.ok(!stderr.includes(join(task, "unrelated")));
      assert.ok(!stderr.includes(join(task, "target")));
      assert.doesNotMatch(stderr, /worktree remove/);
    };
    checkWarning(run(root, ...args, "--dry-run"));
    assert.equal(list(git), before);
    assert.ok(existsSync(task));
    checkWarning(run(root, ...args));
    assert.ok(!existsSync(task));
    const after = list(git);
    assert.doesNotMatch(after, /\/(target|another)\r?\n/);
    assert.match(after, /\/stale\r?\n/);
    git("worktree", "repair", join(dir, "stale-away"));
    assert.match(list(git), /\/stale-away\r?\n/);
    repaired = true;
    assert.match(after, /\/live\r?\n/);
    assert.match(after, /\/offline\r?\n/);
    assert.match(after, /\/locked\r?\n/);
    assert.match(list(other), /\/unrelated\r?\n/);
  });
}

test("report flags only task folders strictly over 1 GB, even beyond the display limit", (t) => {
  const { dir, root } = sandbox(t);
  const missing = join(dir, "missing");
  assert.match(run(missing, "prune", "--dry-run").stderr, /root does not exist/);
  assert.equal(run(missing, "report").stderr.match(/root does not exist/g)?.length, 1);
  const file = join(dir, "data");
  writeFileSync(file, "");
  truncateSync(file, 50_000_000);
  const old = new Date(Date.now() - 2.5 * 86400000);
  const add = (name, extra = true) => {
    const folder = join(root, name);
    mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 20; i++) linkSync(file, join(folder, "data" + i));
    if (extra) {
      const tail = join(folder, "extra");
      writeFileSync(tail, "x");
      utimesSync(tail, old, old);
    }
  };
  add("boundary", false);
  add("expiring-backups/saved");
  add("claude/bundled-skills/version");
  add("claude/project/session");
  for (let i = 0; i < 26; i++) add("task-" + i);
  utimesSync(file, old, old);
  const { stdout, stderr } = run(root, "new", "example");
  assert.ok(existsSync(stdout.trim()));
  assert.doesNotMatch(stderr, /over 1 GB/);
  const report = run(root, "report").stdout;
  assert.equal(report.match(/over 1 GB/g)?.length, 27);
  assert.match(report, /1\.0 GB +2 days +task-25: over 1 GB/);
  const { entries } = JSON.parse(run(root, "report", "--json").stdout);
  assert.equal(entries.filter((unit) => unit.large).length, 27);
  assert.ok(entries.filter((unit) => unit.large).every((unit) => unit.bytes === 1_000_000_001 && unit.ageDays === 2));
});

test("clean empties a scratchpad and handles relative worktree registrations", (t) => {
  const { dir, root } = sandbox(t);
  const git = repo(join(dir, "main"));
  const pad = join(root, "claude", "project", "session", "scratchpad");
  const checkout = join(pad, "linked");
  const [major, minor] = git("version").split(" ")[2].split(".").map(Number);
  const relative = major > 2 || (major === 2 && minor >= 48);
  git("worktree", "add", "-q", "--detach", ...(relative ? ["--relative-paths"] : []), checkout);
  writeFileSync(join(checkout, "untracked"), "temp");
  const list = () => git("worktree", "list", "--porcelain");
  assert.match(list(), /linked\r?\n/);
  run(root, "clean", pad);
  assert.ok(existsSync(pad));
  assert.ok(!existsSync(checkout));
  assert.doesNotMatch(list(), /linked\r?\n/);
});

test("report labels junctions and new strips idle output without following them", (t) => {
  const { root, dir } = sandbox(t);
  const outside = join(dir, "outside");
  mkdirSync(outside);
  const link = join(root, "outside-link");
  symlinkSync(outside, link, "junction");
  for (const flags of [["--dry-run"], []]) {
    const result = spawnSync(process.execPath, [cli, "clean", link, "--root", root, ...flags], { encoding: "utf8", env });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /it is a link\. Leave it for the prune\./);
    assert.ok(existsSync(link) && existsSync(outside));
  }
  assert.match(run(root, "report").stdout, /outside-link: link, keep/);
  const data = join(outside, "cache");
  writeFileSync(data, "outside");
  const { entries } = JSON.parse(run(root, "report", "--json").stdout);
  assert.equal(entries[0].link, true);
  assert.equal(entries[0].files, 1);
  const task = join(root, "idle");
  const modules = join(task, "node_modules");
  mkdirSync(modules, { recursive: true });
  linkSync(data, join(modules, "copy"));
  symlinkSync(outside, join(task, "link"), "junction");
  const old = new Date(Date.now() - 2.5 * 86400000);
  utimesSync(data, old, old);
  lutimesSync(join(task, "link"), old, old);
  run(root, "new", "first", "--no-prune");
  assert.ok(existsSync(modules));
  run(root, "new", "second");
  assert.ok(!existsSync(modules));
  assert.ok(existsSync(data));
});

test("clean keeps a repository until its worktrees are included", (t) => {
  const { root } = sandbox(t);
  const main = join(root, "main");
  const git = repo(main);
  const child = join(root, "linked");
  git("worktree", "add", "-q", "--detach", child);
  const copy = join(main, "copy");
  mkdirSync(copy);
  copyFileSync(join(child, ".git"), join(copy, ".git"));
  for (const flags of [["--dry-run"], []]) {
    const result = spawnSync(process.execPath, [cli, "clean", main, "--root", root, ...flags], { encoding: "utf8", env });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /linked/);
    git("-C", child, "status");
  }
  run(root, "clean", copy);
  const pointer = join(main, ".git", "worktrees", "linked", "gitdir");
  renameSync(pointer, pointer + ".away");
  try {
    const result = spawnSync(process.execPath, [cli, "clean", main, "--root", root], { encoding: "utf8", env });
    assert.equal(result.status, 3);
    assert.match(result.stderr, /incomplete or unreadable worktree registration/);
  } finally {
    renameSync(pointer + ".away", pointer);
  }
  run(root, "clean", child);
  run(root, "clean", main);
  assert.ok(!existsSync(main));
});

test("the one-day strip leaves edited PlatformIO dependencies alone", (t) => {
  const { root } = sandbox(t);
  const pio = join(root, "task", ".pio");
  const old = new Date(Date.now() - 2 * 86400000);
  for (const sub of ["build", "libdeps/pkg/node_modules"]) {
    const folder = join(pio, sub);
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "source");
    writeFileSync(file, "edited");
    utimesSync(file, old, old);
  }
  const report = run(root, "report").stdout;
  assert.match(report, /no whole entries/);
  assert.match(report, /prune --dry-run --list/);
  assert.equal(JSON.parse(run(root, "report", "--json").stdout).actionScope, "whole entries");
  run(root, "prune");
  assert.ok(!existsSync(join(pio, "build")));
  assert.ok(existsSync(join(pio, "libdeps/pkg/node_modules/source")));
});

test("prune preserves the index of a moved worktree but releases a fully included pair", (t) => {
  const { dir, root, undo } = sandbox(t);
  const main = join(root, "main");
  const git = repo(main);
  const child = join(dir, "linked");
  const moved = join(dir, "moved");
  git("worktree", "add", "-q", "--detach", child);
  writeFileSync(join(child, "edit"), "staged");
  git("-C", child, "add", "edit");
  writeFileSync(join(child, "edit"), "different");
  renameSync(child, moved);
  undo.push(() => renameSync(moved, child));

  const pair = join(root, "pair");
  const clone = join(pair, "clone");
  git("clone", "-q", main, clone);
  git("-C", clone, "worktree", "add", "-q", "--detach", join(pair, "linked"));
  const old = new Date(Date.now() - 16 * 86400000);
  function age(folder) {
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, item.name);
      if (item.isDirectory()) age(path);
      else lutimesSync(path, old, old);
    }
  }
  age(root);
  const refusal = spawnSync(process.execPath, [cli, "clean", main, "--root", root], { encoding: "utf8", env });
  assert.equal(refusal.status, 2);
  assert.match(refusal.stderr, /missing here/);
  assert.doesNotMatch(refusal.stderr, /Clean your finished|worktree remove/);
  assert.match(refusal.stderr, /Tell the user/);
  const { entries } = JSON.parse(run(root, "report", "--json").stdout);
  assert.equal(entries.find((e) => e.path === main).action, "keep");
  assert.equal(entries.find((e) => e.path === pair).action, "delete");
  for (const flags of [["--dry-run"], []]) {
    const result = JSON.parse(run(root, "prune", "--json", ...flags).stdout);
    assert.equal(result.keptForGit[0].path, main);
    assert.equal(result.deleted[0].path, pair);
    assert.equal(existsSync(pair), !!flags.length);
    assert.equal(git("-C", moved, "show", ":edit"), "staged");
  }
});

test("a refused clean names only the deleted worktree and leaves other registrations intact", (t) => {
  const { dir, root, undo } = sandbox(t);
  const task = join(root, "test's task");
  mkdirSync(task);
  const store = join(task, "clone");
  const git = repo(store);
  const deleted = join(task, "deleted worktree");
  const moved = join(task, "moved");
  git("worktree", "add", "-q", "--detach", deleted);
  git("worktree", "add", "-q", "--detach", moved);
  // Reproduce a checkout deleted by hand before clean ran.
  rmSync(deleted, { recursive: true });
  // If the assertion fails, leave no orphaned registration in the fixture.
  undo.push(() => {
    if (existsSync(store) && git("worktree", "list", "--porcelain").includes("/deleted worktree")) {
      git("worktree", "remove", deleted);
    }
  });
  const clean = () => spawnSync(process.execPath, [cli, "clean", task, "--root", root], { encoding: "utf8", env });
  const refused = clean();
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /shell-deleted/);
  const hint = /git --git-dir "([^"]+)" worktree remove "([^"]+)"/.exec(refused.stderr);
  assert.ok(hint, refused.stderr);
  assert.equal(hint[1], join(store, ".git"));
  assert.equal(hint[2], deleted);
  const away = join(dir, "moved-away");
  renameSync(moved, away);
  undo.push(() => renameSync(away, moved));
  execFileSync("git", ["--git-dir", hint[1], "worktree", "remove", hint[2]], { env });
  const remaining = clean();
  assert.equal(remaining.status, 2);
  assert.ok(remaining.stderr.includes(moved));
  assert.ok(!remaining.stderr.includes(deleted));
  git("-C", away, "status");
  renameSync(away, moved);
  undo.pop();
  assert.equal(clean().status, 0);
  assert.ok(!existsSync(task));
});

test("clean gives no removal command for two registrations at the same missing path", (t) => {
  const { root, dir, undo } = sandbox(t);
  const main = join(root, "main");
  const git = repo(main);
  const first = join(root, "first");
  const second = join(root, "second");
  for (const path of [first, second]) git("worktree", "add", "-q", "--detach", path);
  writeFileSync(join(first, "edit"), "staged");
  git("-C", first, "add", "edit");
  writeFileSync(join(first, "edit"), "different");
  const away = join(dir, "away");
  renameSync(first, away);
  undo.push(() => renameSync(away, first));
  const pointer = join(main, ".git", "worktrees", "second", "gitdir");
  const original = join(dir, "gitdir.saved");
  renameSync(pointer, original);
  copyFileSync(join(main, ".git", "worktrees", "first", "gitdir"), pointer);
  undo.push(() => copyFileSync(original, pointer));
  for (const flags of [["--dry-run"], []]) {
    const result = spawnSync(process.execPath, [cli, "clean", main, "--root", root, ...flags], { encoding: "utf8", env });
    assert.equal(result.status, 2);
    assert.doesNotMatch(result.stderr, /worktree remove/);
    assert.match(result.stderr, /multiple registrations/);
    assert.equal(git("-C", away, "show", ":edit"), "staged");
  }
});
