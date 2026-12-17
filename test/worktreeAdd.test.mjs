// 0.4.18: git worktree add on a big checkout. A timeout says it timed out (not "Command failed: git -C ..."), a
// failed or killed add leaves nothing behind for the next spawn, and a stale registration is pruned and retried once.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runner = await import(path.join(ROOT, "lib", "runner.mjs"));
const skip = spawnSync("git", ["--version"]).status !== 0;

const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neo-runner-" + name + "-")));
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
const realGit = (args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: GIT_ENV });

/** A mapped product repo with one commit, and a workspace root. */
function product() {
  const repo = tmp("wt-repo");
  realGit(["init", "-q", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, "README.md"), "# space\n");
  realGit(["-C", repo, "add", "."]);
  realGit(["-C", repo, "commit", "-q", "-m", "init"]);
  return { repo, root: tmp("wt-root"), config: { workspaceMap: { space: repo } } };
}

/** Real git, recording every call; `hook(args, o)` may act first and return true to skip real git. */
function recordingGit(hook) {
  const calls = [];
  const git = async (args, o = {}) => {
    calls.push({ args, o });
    if (hook && (await hook(args, o))) return { stdout: "" };
    return { stdout: realGit(args) };
  };
  return { git, calls };
}

const isAdd = (args) => args.includes("worktree") && args.includes("add");
const named = (calls, word) => calls.filter((c) => c.args.includes("worktree") && c.args.includes(word));
const branches = (repo) => realGit(["-C", repo, "branch", "--format=%(refname:short)"]).split("\n").filter(Boolean);
const worktrees = (repo) => realGit(["-C", repo, "worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree ")).length;

/** What execFile rejects with when its timeout kills git. */
function killedByTimeout(args, stderr) {
  const err = new Error("Command failed: git " + args.join(" ") + "\n" + stderr);
  Object.assign(err, { killed: true, signal: "SIGTERM", code: null, stderr });
  return err;
}

// ------------------------------------------------------------------ messages

test("gitSubcommand finds the subcommand past -C and -c, with worktree's verb", () => {
  assert.equal(runner.gitSubcommand(["-C", "/x", "worktree", "add", "-b", "agent/a", "/y"]), "worktree add");
  assert.equal(runner.gitSubcommand(["-c", "protocol.allow=never", "clone", "--quiet", "--", "u", "d"]), "clone");
  assert.equal(runner.gitSubcommand(["-C", "/x", "rev-parse", "--verify"]), "rev-parse");
});

test("a killed git worktree add says it timed out, with the time and git's last line, never the command line", () => {
  const args = ["-C", "/Users/me/NeoWorkspaces/space/_repo", "worktree", "add", "-b", "agent/engine-w-a", "/Users/me/NeoWorkspaces/space/engine-w-a"];
  const e = runner.gitFailure(killedByTimeout(args, "Preparing worktree (new branch 'agent/engine-w-a')\nUpdating files:  41% (1200/2900)\n"), args, runner.WORKTREE_ADD_TIMEOUT_MS);
  assert.ok(e instanceof runner.GitError);
  assert.equal(e.timedOut, true);
  assert.equal(e.message, "git worktree add timed out after 75s (repo checkout may be large or disk busy); last git output: Updating files:  41% (1200/2900)");
  assert.ok(!e.message.includes("Command failed"));
  assert.ok(!e.message.includes("-C"));
  assert.equal(e.signal, "SIGTERM");
  assert.match(e.stderr, /Preparing worktree/);
  assert.equal(runner.gitFailure(e, args), e, "formatting twice changes nothing");
  // ETIMEDOUT counts too; a maxBuffer kill is not a timeout.
  assert.match(runner.gitFailure(Object.assign(new Error("x"), { code: "ETIMEDOUT" }), args, 60000).message, /^git worktree add timed out after 60s/);
  const big = Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true, signal: "SIGTERM" });
  assert.equal(runner.gitFailure(big, args).timedOut, false);
});

test("any other git failure leads with git's fatal:/error: lines", () => {
  const args = ["-C", "/r", "worktree", "add", "/t", "agent/x"];
  const err = Object.assign(new Error("Command failed: git -C /r worktree add /t agent/x\nPreparing worktree (checking out 'agent/x')\nfatal: '/t' already exists"), {
    code: 128,
    stderr: "Preparing worktree (checking out 'agent/x')\nfatal: '/t' already exists\n",
  });
  const e = runner.gitFailure(err, args);
  assert.equal(e.message, "git worktree add failed: fatal: '/t' already exists");
  assert.equal(e.code, 128);
  assert.equal(e.timedOut, false);
  assert.equal(runner.gitFailure(Object.assign(new Error("Command failed: git -C /r status"), { code: 1, stderr: "" }), ["-C", "/r", "status"]).message, "git status failed: exit code 1");
});

test("gitAsync itself: a real timeout and a real failure both read cleanly", { skip }, async () => {
  // hash-object --stdin waits on stdin, which execFile never closes: it runs until the timeout kills it.
  await assert.rejects(runner.gitAsync(["hash-object", "--stdin"], 300), (e) => {
    assert.ok(e instanceof runner.GitError);
    assert.match(e.message, /^git hash-object timed out after 0\.3s \(repo checkout may be large or disk busy\)$/);
    return true;
  });
  const notRepo = tmp("wt-not-repo");
  await assert.rejects(runner.gitAsync(["-C", notRepo, "worktree", "add", path.join(notRepo, "x")]), (e) => {
    assert.match(e.message, /^git worktree add failed: fatal: not a git repository/);
    assert.ok(!e.message.includes("Command failed"));
    assert.equal(e.timedOut, false);
    return true;
  });
});

// ------------------------------------------------------------------ workspaceFor

test("workspaceFor gives worktree add its own timeout, inside Neo's 90 s spawn RPC", { skip }, async () => {
  const { root, config } = product();
  const { git, calls } = recordingGit();
  await runner.workspaceFor("space", "engine", config, { root, git });
  const add = calls.find((c) => isAdd(c.args));
  assert.equal(add.o.timeout, runner.WORKTREE_ADD_TIMEOUT_MS);
  assert.ok(runner.WORKTREE_ADD_TIMEOUT_MS > runner.GIT_TIMEOUT_MS);
  assert.ok(runner.WORKTREE_ADD_TIMEOUT_MS <= 90000 - 10000, "leaves room in studio-os-neo's SPAWN_TIMEOUT_MS (90 s)");
});

test("a worktree add killed mid-checkout times out clearly and leaves nothing behind: folder, registration, new branch", { skip }, async () => {
  const { repo, root, config } = product();
  const role = "engine-w-big";
  const target = path.join(root, "space", role);
  let killOnce = true;
  const { git, calls } = recordingGit(async (args) => {
    if (!isAdd(args) || !killOnce) return false;
    killOnce = false;
    // What a killed add leaves: the branch, a registered (and locked, as git locks it while checking out) worktree,
    // and a half-written folder.
    realGit(args);
    realGit(["-C", repo, "worktree", "lock", "--reason", "initializing", target]);
    fs.writeFileSync(path.join(target, "half-written.bin"), "x");
    throw killedByTimeout(args, "Preparing worktree (new branch 'agent/" + role + "')\n");
  });
  await assert.rejects(runner.workspaceFor("space", role, config, { root, git }), (e) => {
    assert.match(e.message, /^git worktree add timed out after 75s \(repo checkout may be large or disk busy\)/);
    assert.ok(!e.message.includes("Command failed"));
    return true;
  });
  await runner.settleWorktreeRemovals();
  assert.ok(!fs.existsSync(target), "partial folder removed");
  assert.deepEqual(fs.readdirSync(path.join(root, "space")), [], "nothing set aside is left either");
  assert.equal(worktrees(repo), 1, "registration pruned");
  assert.deepEqual(branches(repo), ["main"], "the branch this attempt made is gone");
  assert.equal(named(calls, "add").length, 1, "a timeout is not retried");

  // The next spawn starts clean.
  const wt = await runner.workspaceFor("space", role, config, { root, git });
  assert.equal(wt, target);
  assert.ok(fs.existsSync(path.join(wt, ".git")));
  assert.ok(fs.existsSync(path.join(wt, "README.md")));
  assert.ok(!fs.existsSync(path.join(wt, "half-written.bin")));
});

test("a failed add with a partial folder and no registration is cleaned, and leads with git's fatal line", { skip }, async () => {
  const { repo, root, config } = product();
  const role = "fe-w-hud";
  const target = path.join(root, "space", role);
  let failOnce = true;
  const { git } = recordingGit(async (args) => {
    if (!isAdd(args) || !failOnce) return false;
    failOnce = false;
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "junk"), "x");
    throw Object.assign(new Error("Command failed: git -C " + repo + " worktree add -b agent/" + role + " " + target), {
      code: 128,
      stderr: "Preparing worktree (new branch 'agent/" + role + "')\nerror: unable to write file src/a.js\nfatal: could not checkout\n",
    });
  });
  await assert.rejects(runner.workspaceFor("space", role, config, { root, git }), (e) => {
    assert.equal(e.message, "git worktree add failed: error: unable to write file src/a.js fatal: could not checkout");
    return true;
  });
  await runner.settleWorktreeRemovals();
  assert.ok(!fs.existsSync(target));
  const wt = await runner.workspaceFor("space", role, config, { root, git });
  assert.ok(fs.existsSync(path.join(wt, ".git")));
  assert.ok(!fs.existsSync(path.join(wt, "junk")));
});

test("a branch that existed before the failed add is never deleted", { skip }, async () => {
  const { repo, root, config } = product();
  realGit(["-C", repo, "branch", "agent/engine"]);
  const { git, calls } = recordingGit(async (args) => {
    if (isAdd(args)) throw killedByTimeout(args, "");
    return false;
  });
  await assert.rejects(runner.workspaceFor("space", "engine", config, { root, git }), /timed out/);
  assert.ok(branches(repo).includes("agent/engine"));
  assert.ok(!calls.some((c) => c.args.includes("branch") && c.args.includes("-d")));
});

test("a stale registration (folder deleted by hand) is pruned and the add tried once more", { skip }, async () => {
  const { repo, root, config } = product();
  const role = "engine-w-stale";
  const target = path.join(root, "space", role);
  const first = recordingGit();
  await runner.workspaceFor("space", role, config, { root, git: first.git });
  fs.rmSync(target, { recursive: true, force: true }); // registration and branch stay behind
  assert.equal(worktrees(repo), 2);

  const { git, calls } = recordingGit();
  const wt = await runner.workspaceFor("space", role, config, { root, git });
  assert.equal(wt, target);
  assert.ok(fs.existsSync(path.join(wt, "README.md")));
  const adds = named(calls, "add");
  const prunes = named(calls, "prune");
  assert.equal(adds.length, 2, "one retry");
  assert.equal(prunes.length, 1);
  assert.ok(calls.indexOf(prunes[0]) > calls.indexOf(adds[0]) && calls.indexOf(prunes[0]) < calls.indexOf(adds[1]));
  assert.equal(worktrees(repo), 2);
});

test("a stale-looking failure that persists is retried once only, then cleaned and reported", { skip }, async () => {
  const { root, config } = product();
  const stale = (args) =>
    Object.assign(new Error("Command failed: git " + args.join(" ")), {
      code: 128,
      stderr: "fatal: '" + args[args.length - 1] + "' is a missing but already registered worktree;\nuse 'add -f' to override, or 'prune' or 'remove' to clear\n",
    });
  const { git, calls } = recordingGit(async (args) => {
    if (isAdd(args)) throw stale(args);
    return false;
  });
  await assert.rejects(runner.workspaceFor("space", "qa", config, { root, git }), (e) => /^git worktree add failed: fatal: '.*' is a missing but already registered worktree;$/.test(e.message));
  assert.equal(named(calls, "add").length, 2);
  assert.equal(named(calls, "prune").length, 2, "one before the retry, one in the cleanup");
});
