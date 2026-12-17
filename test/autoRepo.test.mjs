// 0.4.11: an unmapped product with a remote gets its own clone in <root>/<slug>/_repo, so no role or worker ever starts
// in an empty folder; and panes find studio-team through Homebrew's stable opt/ folder across "brew upgrade".
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runner = await import(path.join(ROOT, "lib", "runner.mjs"));
const NO_GIT = spawnSync("git", ["--version"]).status !== 0;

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

/** A bare repo with one commit (README.md), standing in for GitHub. */
function bareRemote() {
  const work = tmp("remote-work");
  realGit(["init", "-q", "-b", "main", work]);
  fs.writeFileSync(path.join(work, "README.md"), "# snakes\n");
  realGit(["-C", work, "add", "."]);
  realGit(["-C", work, "commit", "-q", "-m", "init"]);
  const bare = path.join(tmp("remote"), "snakes.git");
  realGit(["clone", "-q", "--bare", work, bare]);
  return bare;
}

const URL = "https://github.com/flayerlabs/snakes-and-death-ladders.git";

/** A git dep that runs real git, except a clone of URL clones the local bare repo instead. Records every call. */
function fakeGit(bare, { delay = 0, failClone = false } = {}) {
  const calls = [];
  const git = async (args, o = {}) => {
    calls.push({ args, o });
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const i = args.indexOf("clone");
    if (i >= 0) {
      if (failClone) {
        const err = new Error("Command failed");
        err.stderr = "Cloning into '_repo.clone-x'...\nfatal: repository '" + URL + "' not found\n";
        throw err;
      }
      const dd = args.indexOf("--");
      assert.ok(dd > i, "the URL goes after --");
      assert.equal(args[dd + 1], URL);
      return { stdout: realGit(["clone", "-q", "--", bare, args[dd + 2]]) };
    }
    return { stdout: realGit(args) };
  };
  return { git, calls, clones: () => calls.filter((c) => c.args.includes("clone")) };
}

// ------------------------------------------------------------------ cleanRepoUrl

test("cleanRepoUrl accepts plain https:// and git@ remotes, and null for none", () => {
  for (const ok of [
    URL,
    "https://github.com/flayerlabs/snakes-and-death-ladders",
    "https://github.com/flayerlabs/snakes-and-death-ladders/",
    "https://gitlab.example.com:8443/group/sub/repo.git",
    "git@github.com:flayerlabs/snakes-and-death-ladders.git",
    "git@github.com:flayerlabs/neo_runner",
  ]) {
    assert.equal(runner.cleanRepoUrl(ok), ok, ok);
  }
  for (const none of [undefined, null, ""]) assert.equal(runner.cleanRepoUrl(none), null);
});

test("cleanRepoUrl refuses flags, other transports, local paths, credentials, whitespace and control characters", () => {
  for (const bad of [
    "--upload-pack=touch /tmp/pwned",
    "-u/tmp/x",
    "--config=core.sshCommand=touch /tmp/pwned",
    "file:///etc",
    "file:///Users/user/secret-repo",
    "/Users/user/secret-repo",
    "../other",
    "./repo",
    "ext::sh -c touch% /tmp/pwned",
    "ssh://git@github.com/a/b.git",
    "git://github.com/a/b.git",
    "http://github.com/a/b.git",
    "https://user:token@github.com/a/b.git",
    "https://github.com/a/b.git?x=1",
    "https://github.com/a/b.git#frag",
    "https://github.com/a/../b.git",
    "https://github.com/a/b c.git",
    "https://github.com/a/b.git ",
    "https://github.com/a/b.git\n--upload-pack=x",
    "https://github.com/a/b\u0000.git",
    "https://github.com/a/b\u001b.git",
    "https://github.com/a/b\t.git",
    "https://-oProxyCommand=x/a/b",
    "https://github.com/-a/b",
    "https://github.com",
    "git@-oProxyCommand=touch:a/b",
    "git@github.com:-a/b",
    "git@github.com:/abs/b",
    "git@github.com:a/b c",
    "https://github.com/" + "a".repeat(300),
    42,
    {},
    ["https://github.com/a/b"],
  ]) {
    assert.throws(() => runner.cleanRepoUrl(bad), (e) => e instanceof runner.Refused, JSON.stringify(bad));
  }
});

// ------------------------------------------------------------------ the product's own clone

test("an unmapped product with a repoUrl is cloned once into <slug>/_repo, and standing roles and workers get real worktrees", { skip: NO_GIT }, async () => {
  const root = tmp("auto-root");
  const f = fakeGit(bareRemote());
  for (const role of ["engine", "lead", "engine-w-dead-air"]) {
    const wt = await runner.workspaceFor("snakes", role, {}, { root, git: f.git, repoUrl: URL });
    assert.equal(wt, path.join(root, "snakes", role));
    assert.ok(fs.statSync(path.join(wt, ".git")).isFile(), role + " is a git worktree (.git file), not a plain folder");
    assert.equal(fs.readFileSync(path.join(wt, "README.md"), "utf8"), "# snakes\n", role + " has the code");
    assert.equal(realGit(["-C", wt, "rev-parse", "--abbrev-ref", "HEAD"]).trim(), "agent/" + role);
  }
  const repo = path.join(root, "snakes", "_repo");
  assert.ok(fs.statSync(path.join(repo, ".git")).isDirectory());
  assert.equal(f.clones().length, 1, "one clone for the product");
  const clone = f.clones()[0];
  assert.equal(clone.o.env.GIT_TERMINAL_PROMPT, "0", "a clone never waits on a password prompt");
  assert.ok(clone.o.timeout > 0);
  assert.deepEqual(clone.args.slice(0, 6), ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always"]);
  const list = realGit(["-C", repo, "worktree", "list"]);
  for (const role of ["engine", "lead", "engine-w-dead-air"]) assert.ok(list.includes(path.join(root, "snakes", role)), role + " is in worktree list");
  assert.deepEqual(fs.readdirSync(path.join(root, "snakes")).filter((n) => n.includes(".clone-")), [], "no temp clone left");
  // Later spawns use the clone that is there, with or without a repoUrl.
  await runner.workspaceFor("snakes", "qa", {}, { root, git: f.git });
  await runner.workspaceFor("snakes", "fe-w-hud", {}, { root, git: f.git, repoUrl: URL });
  assert.equal(f.clones().length, 1);
  assert.ok(fs.existsSync(path.join(root, "snakes", "qa", ".git")));
  assert.ok(fs.existsSync(path.join(root, "snakes", "fe-w-hud", "README.md")));
});

test("concurrent spawns of one unmapped product clone _repo once", { skip: NO_GIT }, async () => {
  const root = tmp("auto-race");
  const f = fakeGit(bareRemote(), { delay: 15 });
  const roles = ["lead", "engine", "qa", "engine-w-a", "engine-w-b", "fe-w-c"];
  const out = await Promise.all(roles.map((role) => runner.workspaceFor("snakes", role, {}, { root, git: f.git, repoUrl: URL })));
  assert.equal(f.clones().length, 1, "one clone");
  for (const [i, wt] of out.entries()) {
    assert.equal(wt, path.join(root, "snakes", roles[i]));
    assert.ok(fs.existsSync(path.join(wt, "README.md")), roles[i] + " has the code");
  }
});

test("a failed clone throws an actionable error, leaves no _repo and no empty worker folder", { skip: NO_GIT }, async () => {
  const root = tmp("auto-fail");
  const f = fakeGit(bareRemote(), { failClone: true });
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(" "));
  try {
    for (const role of ["engine-w-dead-air", "engine"]) {
      await assert.rejects(runner.workspaceFor("snakes", role, {}, { root, git: f.git, repoUrl: URL }), (e) => {
        assert.match(e.message, /could not clone https:\/\/github\.com\/flayerlabs\/snakes-and-death-ladders\.git/);
        assert.match(e.message, /not found/);
        assert.match(e.message, /neo-runner map snakes <folder>/);
        return true;
      });
      assert.ok(!fs.existsSync(path.join(root, "snakes", role)), role + " got no empty folder");
    }
  } finally {
    console.warn = warn;
  }
  assert.ok(!fs.existsSync(path.join(root, "snakes", "_repo")));
  assert.deepEqual(fs.readdirSync(path.join(root, "snakes")), []);
  assert.ok(warned.some((w) => /could not clone/.test(w)), "the failure is logged");
});

test("a bad repoUrl is refused before git runs; no repoUrl and no clone keeps the plain folder as before", { skip: NO_GIT }, async () => {
  const root = tmp("auto-none");
  const f = fakeGit(bareRemote());
  await assert.rejects(runner.workspaceFor("snakes", "engine-w-x", {}, { root, git: f.git, repoUrl: "--upload-pack=touch /tmp/pwned" }), runner.Refused);
  await assert.rejects(runner.workspaceFor("snakes", "engine-w-x", {}, { root, git: f.git, repoUrl: "file:///etc" }), runner.Refused);
  assert.equal(f.calls.length, 0, "git never ran");
  const wt = await runner.workspaceFor("scratch", "engine", {}, { root, git: f.git });
  assert.equal(wt, path.join(root, "scratch", "engine"));
  assert.deepEqual(fs.readdirSync(wt), []);
  assert.equal(f.calls.length, 0);
});

test("a folder holding only the runner's hook settings makes way for the worktree; a worker's folder with files is refused", { skip: NO_GIT }, async () => {
  const root = tmp("auto-old");
  const f = fakeGit(bareRemote());
  // What 0.4.10 left behind: an empty worker folder with Neo's hooks in it.
  const old = path.join(root, "snakes", "engine-w-dead-air");
  fs.mkdirSync(path.join(old, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(old, ".claude", "settings.local.json"), "{}\n");
  const wt = await runner.workspaceFor("snakes", "engine-w-dead-air", {}, { root, git: f.git, repoUrl: URL });
  assert.ok(fs.existsSync(path.join(wt, ".git")) && fs.existsSync(path.join(wt, "README.md")));
  // A worker folder with real files is never touched.
  const busy = path.join(root, "snakes", "fe-w-hud");
  fs.mkdirSync(busy, { recursive: true });
  fs.writeFileSync(path.join(busy, "work.js"), "x");
  await assert.rejects(runner.workspaceFor("snakes", "fe-w-hud", {}, { root, git: f.git }), /already has files in it/);
  assert.equal(fs.readFileSync(path.join(busy, "work.js"), "utf8"), "x");
  // A standing role that worked here before the product had a repo keeps its folder, as 0.4.10 gave it.
  const lead = path.join(root, "snakes", "lead");
  fs.mkdirSync(lead, { recursive: true });
  fs.writeFileSync(path.join(lead, "notes.md"), "keep");
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await runner.workspaceFor("snakes", "lead", {}, { root, git: f.git }), lead);
  } finally {
    console.warn = warn;
  }
  assert.equal(fs.readFileSync(path.join(lead, "notes.md"), "utf8"), "keep");
});

test("a mapped repo still wins over _repo and a repoUrl", { skip: NO_GIT }, async () => {
  const root = tmp("auto-mapped");
  const mapped = tmp("auto-mapped-repo");
  realGit(["clone", "-q", bareRemote(), mapped]);
  const f = fakeGit(bareRemote());
  const wt = await runner.workspaceFor("snakes", "engine-w-a", { workspaceMap: { snakes: mapped } }, { root, git: f.git, repoUrl: URL });
  assert.equal(f.clones().length, 0);
  assert.ok(realGit(["-C", mapped, "worktree", "list"]).includes(wt));
  assert.ok(!fs.existsSync(path.join(root, "snakes", "_repo")));
});

test("removeWorkerWorktree, productDirs and cosCwd recognise _repo as an unmapped product's repo", { skip: NO_GIT }, async () => {
  const root = tmp("auto-rm");
  const f = fakeGit(bareRemote());
  await runner.workspaceFor("snakes", "engine", {}, { root, git: f.git, repoUrl: URL });
  const wt = await runner.workspaceFor("snakes", "engine-w-dead-air", {}, { root, git: f.git });
  const repo = path.join(root, "snakes", "_repo");
  assert.equal(runner.autoRepoDir("snakes", root), repo);
  assert.equal(runner.productRepoDir("snakes", {}, root), repo);
  assert.equal(runner.cosCwd("snakes", {}, { root }), repo);
  const p = runner.productDirs({}, root, { gitWorktrees: () => [] }).find((x) => x.slug === "snakes");
  assert.equal(p.repoDir, repo);
  assert.deepEqual(p.roles.map((r) => r.role).sort(), ["engine", "engine-w-dead-air"], "_repo is never a role");

  const res = await runner.removeWorkerWorktree("snakes", "engine-w-dead-air", {}, { root });
  assert.equal(res.removed, true);
  assert.equal(res.branchDeleted, true);
  assert.ok(!fs.existsSync(wt));
  assert.ok(!realGit(["-C", repo, "worktree", "list"]).includes("engine-w-dead-air"), "worktree pruned from _repo");
  assert.equal(realGit(["-C", repo, "branch", "--list", "agent/engine-w-dead-air"]).trim(), "");
  assert.ok(fs.existsSync(path.join(repo, "README.md")), "_repo untouched");
  await assert.rejects(runner.removeWorkerWorktree("snakes", "_repo", {}, { root }), runner.Refused);
});

test("autoRepoDir ignores a symlinked _repo and a _repo with no .git", () => {
  const root = tmp("auto-link");
  const elsewhere = tmp("auto-elsewhere");
  fs.mkdirSync(path.join(elsewhere, ".git"));
  fs.mkdirSync(path.join(root, "a"), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(root, "a", "_repo"));
  assert.equal(runner.autoRepoDir("a", root), null);
  fs.mkdirSync(path.join(root, "b", "_repo"), { recursive: true });
  assert.equal(runner.autoRepoDir("b", root), null);
  assert.equal(runner.autoRepoDir("../a", root), null);
});

test("spawnSession and respawnSession check p.repoUrl before any folder or tmux work, and hand it to workspaceFor", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  const body = src.slice(src.indexOf("async function setupSession"), src.indexOf("function settle("));
  assert.match(body, /const repoUrl = cleanRepoUrl\(p\.repoUrl\);/);
  assert.match(body, /await workspaceFor\(p\.productSlug, workspaceKey\(name, p\.productSlug, p\.role\), config, \{ repoUrl \}\)/);
  assert.ok(body.indexOf("cleanRepoUrl(p.repoUrl)") < body.indexOf("await workspaceFor("));
  assert.ok(body.indexOf("cleanRepoUrl(p.repoUrl)") < body.indexOf("new-session"));
  assert.match(body, /repoRoot = productRepoDir\(p\.productSlug, config\);/);
});

// ------------------------------------------------------------------ stable Homebrew bin

/** A fake Homebrew prefix: Cellar/neo-runner/<ver>/libexec/bin/studio-team, and opt/neo-runner -> that keg. */
function fakeBrew(ver = "0.4.10", { opt = true, exec = true } = {}) {
  const prefix = tmp("brew");
  const bin = path.join(prefix, "Cellar", "neo-runner", ver, "libexec", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "studio-team"), "#!/bin/sh\necho team\n", { mode: exec ? 0o755 : 0o644 });
  if (opt) {
    fs.mkdirSync(path.join(prefix, "opt"));
    fs.symlinkSync(path.join("..", "Cellar", "neo-runner", ver), path.join(prefix, "opt", "neo-runner"));
  }
  return { prefix, bin };
}

test("stableHomebrewDir maps a Cellar keg's libexec/bin to opt/neo-runner/libexec/bin when studio-team is there", () => {
  const { prefix, bin } = fakeBrew();
  const stable = path.join(prefix, "opt", "neo-runner", "libexec", "bin");
  assert.equal(runner.stableHomebrewDir(bin, "neo-runner", "studio-team"), stable);
  // After "brew upgrade": the old keg is gone, opt/ points at the new one, and the stable path still works.
  fs.mkdirSync(path.join(prefix, "Cellar", "neo-runner", "0.4.11", "libexec", "bin"), { recursive: true });
  fs.writeFileSync(path.join(prefix, "Cellar", "neo-runner", "0.4.11", "libexec", "bin", "studio-team"), "#!/bin/sh\n", { mode: 0o755 });
  fs.unlinkSync(path.join(prefix, "opt", "neo-runner"));
  fs.symlinkSync(path.join("..", "Cellar", "neo-runner", "0.4.11"), path.join(prefix, "opt", "neo-runner"));
  fs.rmSync(path.join(prefix, "Cellar", "neo-runner", "0.4.10"), { recursive: true });
  fs.accessSync(path.join(stable, "studio-team"), fs.constants.X_OK);
  // Node's keg too.
  const node = path.join(prefix, "Cellar", "node", "25.2.1", "bin");
  fs.mkdirSync(node, { recursive: true });
  fs.writeFileSync(path.join(node, "node"), "", { mode: 0o755 });
  fs.mkdirSync(path.join(prefix, "opt"), { recursive: true });
  fs.symlinkSync(path.join("..", "Cellar", "node", "25.2.1"), path.join(prefix, "opt", "node"));
  assert.equal(runner.stableHomebrewDir(node, "node", "node"), path.join(prefix, "opt", "node", "bin"));
});

test("stableHomebrewDir is null outside a Cellar keg, with no opt/ link, or when studio-team is not executable", () => {
  assert.equal(runner.stableHomebrewDir(path.join(ROOT, "bin"), "neo-runner", "studio-team"), null);
  assert.equal(runner.stableHomebrewDir(fakeBrew("0.4.10", { opt: false }).bin, "neo-runner", "studio-team"), null);
  assert.equal(runner.stableHomebrewDir(fakeBrew("0.4.10", { exec: false }).bin, "neo-runner", "studio-team"), null);
  assert.equal(runner.stableHomebrewDir("/opt/homebrew/Cellar/neo-runner-evil/0.4.10/libexec/bin", "neo-runner", "studio-team"), null);
  assert.equal(runner.stableHomebrewDir("relative/Cellar/neo-runner/1/libexec/bin", "neo-runner", "studio-team"), null);
  assert.equal(runner.stableHomebrewDir(undefined, "neo-runner", "studio-team"), null);
  // Run from a git checkout, the pane gets the checkout's bin and no fallback.
  assert.equal(runner.RUNNER_STABLE_BIN, null);
  assert.equal(runner.PANE_RUNNER_BIN, path.join(ROOT, "bin"));
  assert.equal(runner.PANE_RUNNER_BIN_FALLBACK, "");
});

test("a pane puts the stable bin first and the Cellar bin after it; an empty fallback adds no empty PATH entry", () => {
  const { prefix, bin } = fakeBrew();
  const stable = path.join(prefix, "opt", "neo-runner", "libexec", "bin");
  const argv = runner.paneArgv({ name: "claude", bin: "/bin/sh", args: ["-c", 'printf "%s" "$PATH"'] });
  const run = (fallback) =>
    spawnSync(argv[0], argv.slice(1), {
      encoding: "utf8",
      input: "exit\n",
      timeout: 20000,
      env: { HOME: tmp("pane-home"), PATH: "/usr/bin:/bin", STUDIO_ROLE: "lead", STUDIO_MODEL_PROFILE: "claude", STUDIO_RUNNER_BIN: stable, STUDIO_RUNNER_BIN_FALLBACK: fallback, STUDIO_RUNNER_NODE_BIN: "/n" },
    }).stdout;
  const withFallback = run(bin).split("\n").find((l) => l.startsWith(stable));
  assert.ok(withFallback, "PATH starts with the stable bin");
  const dirs = withFallback.split(":");
  assert.deepEqual(dirs.slice(0, 2), [stable, bin]);
  assert.equal(dirs.at(-1).startsWith("/n"), true);
  const without = run("").split("\n").find((l) => l.startsWith(stable));
  assert.ok(!without.split(":").includes(""), "no empty entry (that would put the cwd on PATH)");
  assert.ok(!without.split(":").includes(bin), "no fallback when there is none");
});

test("sessionEnv always sets STUDIO_RUNNER_BIN_FALLBACK, so a session secret can never set it", () => {
  const p = { sessionId: "s", productId: "p", productSlug: "rocket", role: "lead", profile: { id: "claude" }, secretEnv: { STUDIO_RUNNER_BIN_FALLBACK: "/tmp/evil" } };
  const out = runner.sessionEnv(p, { base: "https://neo.example" });
  assert.deepEqual(out.filter(([k]) => k === "STUDIO_RUNNER_BIN_FALLBACK"), [["STUDIO_RUNNER_BIN_FALLBACK", runner.PANE_RUNNER_BIN_FALLBACK]]);
  assert.deepEqual(out.filter(([k]) => k === "STUDIO_RUNNER_BIN"), [["STUDIO_RUNNER_BIN", runner.PANE_RUNNER_BIN]]);
});
