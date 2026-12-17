// 0.4.15: a QA send-back continues the SAME worker on its OWN branch. Neo kills the old session with removeWorktree
// (the worktree goes, the unmerged branch stays: `git branch -d` refuses it), then respawns the same role; the runner
// checks out agent/<role> again with every earlier commit.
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
const git = async (args) => ({ stdout: realGit(args) });

test("send-back round trip: the worker's worktree is removed, its branch kept, and the respawn has its earlier commits", { skip: NO_GIT }, async () => {
  const root = tmp("sendback-root");
  const repo = path.join(root, "snakes", "_repo");
  fs.mkdirSync(path.dirname(repo), { recursive: true });
  realGit(["init", "-q", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, "README.md"), "# snakes\n");
  realGit(["-C", repo, "add", "."]);
  realGit(["-C", repo, "commit", "-q", "-m", "init"]);
  const role = "engine-w-dead-air-1a2b";

  // Round 1: the worker starts, commits its fix, hands off to QA.
  const wt = await runner.workspaceFor("snakes", role, {}, { root, git });
  assert.equal(realGit(["-C", wt, "rev-parse", "--abbrev-ref", "HEAD"]).trim(), "agent/" + role);
  fs.writeFileSync(path.join(wt, "fade.js"), "export const fade = 1;\n");
  realGit(["-C", wt, "add", "."]);
  realGit(["-C", wt, "commit", "-q", "-m", "round 1: fade"]);
  const round1 = realGit(["-C", wt, "rev-parse", "HEAD"]).trim();

  // QA sends it back; Neo's sendBack kills the session with removeWorktree: true.
  const removed = await runner.removeWorkerWorktree("snakes", role, {}, { root, git });
  assert.equal(removed.removed, true);
  assert.equal(removed.branchDeleted, false, "unmerged work: the branch stays");
  assert.ok(!fs.existsSync(wt));
  assert.equal(realGit(["-C", repo, "rev-parse", "agent/" + role]).trim(), round1);

  // Round 2: the same role respawns on the same branch, round 1's commit in place.
  const wt2 = await runner.workspaceFor("snakes", role, {}, { root, git });
  assert.equal(wt2, wt);
  assert.equal(realGit(["-C", wt2, "rev-parse", "--abbrev-ref", "HEAD"]).trim(), "agent/" + role);
  assert.equal(realGit(["-C", wt2, "rev-parse", "HEAD"]).trim(), round1);
  assert.equal(fs.readFileSync(path.join(wt2, "fade.js"), "utf8"), "export const fade = 1;\n");
});

test("send-back while the old worktree is still being deleted: the respawn waits for it, then reattaches the branch", { skip: NO_GIT }, async () => {
  const root = tmp("sendback-race");
  const repo = path.join(root, "snakes", "_repo");
  fs.mkdirSync(path.dirname(repo), { recursive: true });
  realGit(["init", "-q", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, "README.md"), "# snakes\n");
  realGit(["-C", repo, "add", "."]);
  realGit(["-C", repo, "commit", "-q", "-m", "init"]);
  const role = "engine-w-hud-9f8e";
  const wt = await runner.workspaceFor("snakes", role, {}, { root, git });
  fs.writeFileSync(path.join(wt, "hud.js"), "1\n");
  realGit(["-C", wt, "add", "."]);
  realGit(["-C", wt, "commit", "-q", "-m", "hud"]);
  const head = realGit(["-C", wt, "rev-parse", "HEAD"]).trim();
  // A slow removal (node_modules) runs in the background under the folder's lock, as killSession starts it.
  const slow = (slug, r, config, opts) => new Promise((res) => setTimeout(res, 50)).then(() => runner.removeWorkerWorktree(slug, r, config, { ...opts, root, git }));
  runner.removeWorkerWorktreeInBackground("snakes", role, {}, { root, remove: slow });
  const wt2 = await runner.workspaceFor("snakes", role, {}, { root, git });
  await runner.settleWorktreeRemovals();
  assert.ok(fs.existsSync(path.join(wt2, "hud.js")), "the respawned worktree is there after the removal settled");
  assert.equal(realGit(["-C", wt2, "rev-parse", "HEAD"]).trim(), head);
});
