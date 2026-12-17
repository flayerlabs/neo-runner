// neo-runner: keeps this machine connected to Neo and runs this founder's agents on it.
// One outbound WebSocket (nothing listens on this Mac), a heartbeat every 3 s. Phase 2: Neo asks it to start,
// prompt, read and attach to agent sessions in tmux, here, signed in with this Mac's seats (or its own CLI login when
// it has none). Every request is checked here as well: only studio__* tmux sessions, a fixed set of keys, STUDIO_*
// session secrets, workspaces under ~/NeoWorkspaces (or a folder you mapped yourself), and argv arrays only, never a
// shell string. An unmapped product with a GitHub remote gets its own clone in ~/NeoWorkspaces/<slug>/_repo, so every
// role and worker is a real git worktree; the remote is checked (https:// or git@ only) and goes to git after "--".
// "neo-runner seat add|list|remove" manages subscription logins on this Mac only; Neo sees two counts per provider.
// Every 15 s it also sends Neo a fixed list of small product state files (.studio/ signals, company-os/ docs) that
// changed, over HTTPS to the same URL; and it gives Claude Code agents Neo's status hooks in .claude/settings.local.json.
// It also pulls (never pushes) the founder's uploads from Neo (.studio/cos-attachments, company-os/references) into
// products this Mac already knows and their worktrees: allowlisted names and kinds, size-capped, SHA-256 checked,
// written 0600 with no symlink on the way, never extracted or run (lib/uploadPull.mjs).
// Neo's Chief of Staff can also run one read-only turn here (runCosTurn): claude with only its read tools (no plan mode), on
// this Mac's seats; agy only when the owner allows it in config.json, since no agy flag keeps it read-only.
// Neo can write a product's Vault secrets to ~/.config/<product>/<name>.env (syncVaultFiles, removeVaultFile): checked
// names, no symlinks, 0700 folder, 0600 file written atomically, values never logged or echoed (lib/vaultSync.mjs).
// The owner turns that off with "vaultSync": false in config.json.
// It never updates itself: new versions arrive only when you run "brew upgrade neo-runner".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { pullFounderUploads as pullUploadsOnce, mirrorExistingUploads } from "./uploadPull.mjs";
import { syncVaultFiles, removeVaultFile, vaultSyncEnabled } from "./vaultSync.mjs";

export const VERSION = "0.4.18";
export const PROTOCOL = 2;
const DIR = path.join(os.homedir(), ".neo-runner");
const CONFIG = path.join(DIR, "config.json");
const TOKEN = path.join(DIR, "token");
const PID_FILE = path.join(DIR, "runner.pid");
export const WORKSPACES_ROOT = path.join(os.homedir(), "NeoWorkspaces");
// The runner's own bin/, holding the bundled studio-team and studio-whip CLIs (libexec/bin under Homebrew). Every
// agent pane gets it first on PATH, and the folder of the node running this runner last, so their
// "#!/usr/bin/env node" resolves even when the login shell's PATH has no node.
export const RUNNER_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin");
export const RUNNER_NODE_BIN = path.dirname(process.execPath);

/**
 * The Homebrew opt/ path for a folder inside a versioned Cellar keg, when it exists and still has the probe file:
 * <prefix>/Cellar/<formula>/<ver>/<rest> -> <prefix>/opt/<formula>/<rest>. "brew upgrade" deletes the old keg, so a
 * pane that has the Cellar path on its PATH loses studio-team (and node) mid-session; opt/ always points at the
 * current keg. Null when the folder is not in a Cellar keg of that formula, or opt/ has no usable probe file.
 */
export function stableHomebrewDir(dir, formula, probe, opts = {}) {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return null;
  const m = new RegExp("^(/.*?)/Cellar/" + escapeRe(formula) + "/[^/]+((?:/[^/]+)*)$").exec(path.resolve(dir));
  if (!m) return null;
  const stable = path.join(m[1], "opt", formula, m[2] || "");
  const access = opts.access || ((f) => fs.accessSync(f, fs.constants.X_OK));
  try {
    access(path.join(stable, probe));
    return stable;
  } catch {
    return null;
  }
}

// What panes get on PATH: the stable opt/ folder first when there is one, the folder this runner runs from after it.
export const RUNNER_STABLE_BIN = stableHomebrewDir(RUNNER_BIN, "neo-runner", "studio-team");
export const PANE_RUNNER_BIN = RUNNER_STABLE_BIN || RUNNER_BIN;
export const PANE_RUNNER_BIN_FALLBACK = RUNNER_STABLE_BIN ? RUNNER_BIN : "";
export const PANE_NODE_BIN = stableHomebrewDir(RUNNER_NODE_BIN, "node", "node") || RUNNER_NODE_BIN;

export const SESSION_RE = /^studio__[a-z0-9][a-z0-9_-]{0,80}__[a-z0-9][a-z0-9_-]{0,40}$/;
export const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/;
export const ROLE_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
export const ALLOWED_KEYS = ["1", "2", "3", "Enter", "Escape", "Up", "Down"];
export const SECRET_ENV_RE = /^STUDIO_[A-Z0-9_]{1,64}$/;
const PTY_ID_RE = /^pty_[0-9a-f]{16}$/;
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ARG_RE = /^[A-Za-z0-9_.:=\/@+,-]{1,200}$/;
export const MAX_PTYS = 16;
const MAX_PROMPT_CHARS = 1024 * 1024;
const MAX_ENV_VALUE = 4096;
// Every git (and login-shell) call the runner makes while it is up goes through this: never execFileSync, which
// would freeze the event loop, the 3 s heartbeat and every fetch for as long as git takes.
const execFileAsync = promisify(execFile);
export const GIT_TIMEOUT_MS = 60000;
// git worktree add on a 400-500 MB checkout under fseventsd load can take longer than a routine git call. It has to
// finish (or fail and be cleaned up) inside Neo's spawn RPC, SPAWN_TIMEOUT_MS = 90 s in studio-os-neo's
// remote-runner.ts, or Neo gives up on a spawn this Mac is still doing. 75 s leaves 15 s for the rest of the spawn.
export const WORKTREE_ADD_TIMEOUT_MS = 75000;
export async function gitAsync(args, timeout = GIT_TIMEOUT_MS, env) {
  try {
    return await execFileAsync("git", args, { encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}) });
  } catch (err) {
    throw gitFailure(err, args, timeout);
  }
}

export class GitError extends Error {}

/** "worktree add", "clone", "rev-parse": the git subcommand in argv, past -C <dir> and -c <k=v>. */
export function gitSubcommand(args) {
  const a = Array.isArray(args) ? args.map(String) : [];
  let i = 0;
  while (i < a.length && a[i].startsWith("-")) i += a[i] === "-C" || a[i] === "-c" ? 2 : 1;
  const sub = a[i] || "";
  const next = a[i + 1];
  return ["worktree", "remote", "stash", "submodule"].includes(sub) && next && !next.startsWith("-") ? sub + " " + next : sub;
}

function isTimeout(err) {
  if (!err || err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return false;
  return Boolean(err.timedOut || err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT");
}

/**
 * A git failure in one short line, never the "Command failed: git -C <path> ..." line execFile puts first. A timeout
 * says so with the time; anything else leads with git's own fatal:/error: lines. The stderr, exit code and signal stay
 * on the error. An error that already went through here comes back as it is.
 */
export function gitFailure(err, args, timeout = GIT_TIMEOUT_MS) {
  if (err instanceof GitError) return err;
  const sub = gitSubcommand(args) || "command";
  const lines = String((err && err.stderr) || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const timedOut = isTimeout(err);
  let msg;
  if (timedOut) {
    const secs = Math.round(timeout / 100) / 10;
    msg = "git " + sub + " timed out after " + secs + "s (repo checkout may be large or disk busy)";
    if (lines.length) msg += "; last git output: " + lines[lines.length - 1].slice(0, 160);
  } else {
    const fatal = lines.filter((l) => /^(fatal|error):/i.test(l));
    let why = (fatal.length ? fatal : lines.slice(-1)).join(" ").slice(0, 300);
    if (!why) {
      const m = String((err && err.message) || err || "");
      why = m.startsWith("Command failed:") ? (err && typeof err.code === "number" ? "exit code " + err.code : "no output") : m.split("\n")[0].slice(0, 300);
    }
    msg = "git " + sub + " failed: " + why;
  }
  const out = new GitError(msg);
  if (err && typeof err === "object") {
    for (const k of ["stdout", "stderr", "code", "signal", "killed"]) if (err[k] !== undefined) out[k] = err[k];
  }
  out.timedOut = timedOut;
  out.cause = err;
  return out;
}

// ------------------------------------------------------------------ checks (exported for tests)

export class Refused extends Error {}

export function assertSession(name) {
  if (typeof name !== "string" || !SESSION_RE.test(name)) throw new Refused("refused: not a Neo agent session name");
  return name;
}

export function assertKey(key) {
  if (typeof key !== "string" || !ALLOWED_KEYS.includes(key)) throw new Refused("refused: only 1, 2, 3, Enter, Escape, Up or Down");
  return key;
}

/** Session secrets: STUDIO_* keys only, plain one-line values. Anything else refuses the whole request. */
export function cleanSecretEnv(raw) {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Refused("refused: secretEnv must be an object");
  const out = [];
  for (const [k, v] of Object.entries(raw)) {
    if (!SECRET_ENV_RE.test(k)) throw new Refused("refused: secret env key " + JSON.stringify(k.slice(0, 40)) + " is not STUDIO_*");
    if (typeof v !== "string" || v.length > MAX_ENV_VALUE || /[\u0000\r\n]/.test(v)) throw new Refused("refused: bad value for " + k);
    out.push([k, v]);
  }
  return out;
}

function hasTraversal(p) {
  return String(p).split(/[\\/]+/).includes("..");
}

function inside(root, p) {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function readConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
    return c && typeof c === "object" ? c : {};
  } catch {
    return {};
  }
}

function writeConfig(c) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG + ".tmp", JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(CONFIG + ".tmp", CONFIG);
}

/** A folder the founder mapped with "neo-runner map": absolute, no "..", an existing directory. */
export function mappedDir(slug, config) {
  const map = config && typeof config.workspaceMap === "object" && config.workspaceMap ? config.workspaceMap : {};
  const raw = Object.prototype.hasOwnProperty.call(map, slug) ? map[slug] : undefined;
  if (raw === undefined) return null;
  if (typeof raw !== "string" || !path.isAbsolute(raw) || hasTraversal(raw)) throw new Refused("refused: the mapped folder for " + slug + " is not a plain absolute path");
  let real;
  try {
    real = fs.realpathSync(raw);
  } catch {
    throw new Refused("the mapped folder for " + slug + " does not exist: " + raw);
  }
  if (!fs.statSync(real).isDirectory()) throw new Refused("the mapped folder for " + slug + " is not a folder");
  if (real === "/" || real === os.homedir()) throw new Refused("refused: map a project folder, not / or your home folder");
  return real;
}

// A product's own clone when nobody mapped a folder: <root>/<slug>/_repo. "_" never starts a role, so no role's
// folder can ever be it.
export const AUTO_REPO = "_repo";
const REPO_URL_MAX = 300;
const CLONE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * A product's git remote from Neo: null when absent, else https://host[:port]/path or git@host:path, nothing else.
 * No whitespace, control characters, credentials, query or fragment, no leading "-" anywhere git or ssh could read it
 * as a flag, no ".." segment. file://, ext::, local paths and every other transport are refused. It only ever goes to
 * git after "--", as one argv element.
 */
export function cleanRepoUrl(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const bad = () => new Refused("refused: repoUrl must be a plain https:// or git@ remote");
  if (typeof raw !== "string" || raw.length > REPO_URL_MAX) throw bad();
  if (/[\s\u0000-\u001f\u007f]/.test(raw) || raw.startsWith("-")) throw bad();
  const host = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*";
  const repoPath = "[A-Za-z0-9_][A-Za-z0-9._~-]*(?:/[A-Za-z0-9_][A-Za-z0-9._~-]*)*";
  const https = new RegExp("^https://" + host + "(?::[0-9]{1,5})?/" + repoPath + "/?$");
  const ssh = new RegExp("^git@" + host + ":" + repoPath + "$");
  if (!https.test(raw) && !ssh.test(raw)) throw bad();
  if (raw.split(/[/:]/).some((seg) => seg === "." || seg === "..")) throw bad();
  return raw;
}

/** <root>/<slug>/_repo when it is a real folder (no symlink) inside root with a .git, else null. */
export function autoRepoDir(slug, root = WORKSPACES_ROOT) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) return null;
  const dir = path.join(root, slug, AUTO_REPO);
  try {
    if (!fs.lstatSync(dir).isDirectory()) return null;
    if (!fs.existsSync(path.join(dir, ".git"))) return null;
    const real = fs.realpathSync(dir);
    return inside(fs.realpathSync(root), real) ? real : null;
  } catch {
    return null;
  }
}

/** The product's base repo: the mapped folder (throws as mappedDir does), else its own _repo clone, else null. */
export function productRepoDir(slug, config, root = WORKSPACES_ROOT) {
  return mappedDir(slug, config) || autoRepoDir(slug, root);
}

/** A folder holding nothing but what the runner itself writes (Claude Code's hook settings), so it can make way. */
function onlyRunnerFiles(dir) {
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name !== ".claude" || !e.isDirectory()) return false;
      for (const f of fs.readdirSync(path.join(dir, e.name), { withFileTypes: true })) {
        if (!f.isFile() || !/^settings\.local\.json(?:\.[A-Za-z0-9.-]+)?$/.test(f.name)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Clone repoUrl into <root>/<slug>/_repo, once: one clone per product at a time, and a second caller finds the first
 * one's clone. The clone lands in a temp folder and is renamed into place, so a failed or killed clone never leaves a
 * _repo that looks usable. Never prompts for a password (it fails instead).
 */
async function ensureAutoRepo(slug, repoUrl, root, git) {
  const dir = path.join(root, slug, AUTO_REPO);
  return withFolderLock(dir, async () => {
    const have = autoRepoDir(slug, root);
    if (have) return have;
    if (fs.existsSync(dir) || isSymlink(dir)) {
      if (isSymlink(dir) || !fs.statSync(dir).isDirectory() || fs.readdirSync(dir).length > 0) {
        throw new Refused(dir + " is in the way of " + slug + "'s clone (it is not a git repo). Move it away, then start the agent again.");
      }
      fs.rmdirSync(dir);
    }
    const tmpDir = path.join(root, slug, AUTO_REPO + ".clone-" + crypto.randomBytes(4).toString("hex"));
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ASKPASS: "", SSH_ASKPASS: "" };
    try {
      await git(["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always", "clone", "--quiet", "--", repoUrl, tmpDir], { timeout: CLONE_TIMEOUT_MS, env });
      if (!fs.existsSync(path.join(tmpDir, ".git"))) throw new Error("the clone has no .git");
      fs.renameSync(tmpDir, dir);
    } catch (err) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      const why = String((err && (err.timedOut ? err.message : err.stderr || err.message)) || err).split("\n").map((l) => l.trim()).filter(Boolean).slice(-1)[0] || "git clone failed";
      console.warn("neo-runner: could not clone " + repoUrl + " for " + slug + ": " + why);
      throw new Error(
        "could not clone " + repoUrl + " into " + dir + " (" + why.slice(0, 300) + "). Check this Mac can reach it (gh auth login, or an ssh key for git@ remotes), or map a checkout you already have: neo-runner map " + slug + " <folder>"
      );
    }
    const got = autoRepoDir(slug, root);
    if (!got) throw new Error("the clone of " + repoUrl + " for " + slug + " did not land in " + dir);
    return got;
  });
}

function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Where a role works. ~/NeoWorkspaces/<slug>/<role>, created if missing. With a mapped git repo it is a git
 * worktree of that repo on agent/<role> (one checkout per role, so two agents never share an index); a mapped
 * folder that is not a git repo is used as it is. Unmapped, the product's own clone in <slug>/_repo is the repo: made
 * from opts.repoUrl (Neo's remote for the product) the first time, so no worker ever starts in an empty folder.
 */
export async function workspaceFor(slug, role, config, opts = {}) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) throw new Refused("refused: bad product slug");
  if (typeof role !== "string" || !ROLE_RE.test(role)) throw new Refused("refused: bad role");
  const root = opts.root || WORKSPACES_ROOT;
  const target = path.join(root, slug, role);
  if (!inside(root, target)) throw new Refused("refused: workspace escapes " + root);
  // Async git means two spawns for one folder could now interleave; one at a time per folder, as before.
  return withFolderLock(target, () => workspaceForLocked(slug, role, config, opts, root, target));
}

const folderLocks = new Map();
async function withFolderLock(key, fn) {
  const prev = folderLocks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  folderLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (folderLocks.get(key) === tail) folderLocks.delete(key);
  }
}

async function workspaceForLocked(slug, role, config, opts, root, target) {
  const mapped = mappedDir(slug, config);
  const repoUrl = cleanRepoUrl(opts.repoUrl);
  fs.mkdirSync(path.join(root, slug), { recursive: true, mode: 0o700 });
  if (mapped && !fs.existsSync(path.join(mapped, ".git"))) return mapped;
  const git = opts.git || ((args, o = {}) => gitAsync(args, o.timeout, o.env));
  let base = mapped;
  let auto = false;
  if (!base && !fs.existsSync(path.join(target, ".git"))) {
    base = autoRepoDir(slug, root) || (repoUrl ? await ensureAutoRepo(slug, repoUrl, root, git) : null);
    auto = Boolean(base);
  }
  if (base && !fs.existsSync(path.join(target, ".git"))) {
    // An empty folder from before the mapping (or one holding only the runner's own hook settings) makes way for the
    // worktree; one with other files in it is never touched.
    let keep = false;
    if (fs.existsSync(target)) {
      if (fs.readdirSync(target).length > 0 && !onlyRunnerFiles(target)) {
        // A standing role that has worked here before the product had a repo keeps its folder (as 0.4.10 gave it); a
        // worker never starts without the code.
        if (!auto || isEphemeralWorkerRole(role)) throw new Refused(target + " already has files in it. Move them away, then start the agent again.");
        console.warn("neo-runner: " + target + " has files from before " + slug + " had a repo; it stays a plain folder. Move them away for a git worktree.");
        keep = true;
      } else {
        await fs.promises.rm(target, { recursive: true, force: true });
      }
    }
    if (!keep) await addWorktree(git, base, target, "agent/" + role);
  }
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const real = fs.realpathSync(target);
  if (!inside(fs.realpathSync(root), real)) throw new Refused("refused: workspace escapes " + root);
  return real;
}

// git refuses a worktree add whose registration outlived its folder (the folder was deleted by hand, or an add was
// killed): "'<path>' is a missing but already registered worktree", or the branch "is already checked out at" /
// "already used by worktree at" a folder that is gone. A prune clears those.
const STALE_WORKTREE_RE = /already registered|already checked out at|already used by worktree at/i;

/**
 * git worktree add <target> on agent/<role> (a new branch when there is none), with its own timeout. A stale
 * registration is pruned and the add tried once more. When the add still fails or times out, nothing it left behind
 * poisons the next spawn: the partial folder goes, the registration is pruned, and a branch this attempt created is
 * deleted with -d (so never one holding commits). The folder lock is held by the caller.
 */
async function addWorktree(git, base, target, branch) {
  const branchExists = async () => {
    try {
      await git(["-C", base, "rev-parse", "--verify", "--quiet", "refs/heads/" + branch]);
      return true;
    } catch {
      return false;
    }
  };
  const existed = await branchExists();
  const attempt = async (exists) => {
    const args = ["-C", base, "worktree", "add", ...(exists ? [target, branch] : ["-b", branch, target])];
    try {
      await git(args, { timeout: WORKTREE_ADD_TIMEOUT_MS });
    } catch (err) {
      throw gitFailure(err, args, WORKTREE_ADD_TIMEOUT_MS);
    }
  };
  try {
    try {
      await attempt(existed);
    } catch (err) {
      if (err.timedOut || !STALE_WORKTREE_RE.test(String(err.stderr || "") + "\n" + err.message)) throw err;
      console.warn("neo-runner: " + err.message + " (pruning stale worktrees and trying once more)");
      await git(["-C", base, "worktree", "prune"], { timeout: 10000 }).catch(() => {});
      // A -b add can create the branch before it refuses the folder, so look again.
      await attempt(existed || (await branchExists()));
    }
  } catch (err) {
    await cleanFailedWorktree(git, base, target, existed ? null : branch);
    throw err;
  }
}

/**
 * After a failed or timed-out worktree add: unlock the half-made registration (git locks it while it checks out),
 * move the partial folder aside at once and delete it in the background (a half checkout of a big repo is slow to
 * delete, and Neo is waiting on the spawn), prune, and delete a branch this attempt created if it has no commits.
 * Every step is best effort; the add's own error is what the caller reports.
 */
async function cleanFailedWorktree(git, base, target, newBranch) {
  await git(["-C", base, "worktree", "unlock", target], { timeout: 10000 }).catch(() => {});
  if (fs.existsSync(target) || isSymlink(target)) {
    const aside = path.join(path.dirname(target), "." + path.basename(target) + ".failed-" + crypto.randomBytes(4).toString("hex"));
    let gone = target;
    try {
      fs.renameSync(target, aside);
      gone = aside;
    } catch {}
    const job = fs.promises.rm(gone, { recursive: true, force: true }).catch((e) => {
      console.warn("neo-runner: could not remove " + gone + ": " + String(e && e.message ? e.message : e).slice(0, 200));
    });
    if (gone === target) await job;
    else {
      worktreeRemovals.add(job);
      job.finally(() => worktreeRemovals.delete(job));
    }
  }
  await git(["-C", base, "worktree", "prune"], { timeout: 10000 }).catch(() => {});
  if (newBranch) await git(["-C", base, "branch", "-d", newBranch], { timeout: 10000 }).catch(() => {});
}

/** Roles that are never ephemeral, whatever their name: the standing crew keeps its checkout. */
export const STANDING_ROLES = new Set(["lead", "ned", "whip", "engine", "qa", "fe", "be"]);

/** An ephemeral worker's role: <parent>-w-<name> (e.g. engine-w-dead-air), never a standing role. */
export function isEphemeralWorkerRole(role) {
  return typeof role === "string" && ROLE_RE.test(role) && !STANDING_ROLES.has(role) && /^[a-z0-9][a-z0-9_-]*-w-[a-z0-9][a-z0-9_-]*$/.test(role) && !/^(?:lead|ned|whip)/.test(role);
}

/**
 * Every refusal removeWorkerWorktree makes, synchronously and before anything is touched: { target, mapped } or a
 * Refused. killSession runs it inline so Neo still hears a refusal in the reply, then deletes in the background.
 */
export function checkWorkerWorktree(slug, role, config, opts = {}) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) throw new Refused("refused: bad product slug");
  if (typeof role !== "string" || !ROLE_RE.test(role)) throw new Refused("refused: bad role");
  if (!isEphemeralWorkerRole(role)) throw new Refused("refused: " + role + " is not an ephemeral worker role");
  const root = opts.root || WORKSPACES_ROOT;
  const slugDir = path.resolve(root, slug);
  const target = path.resolve(slugDir, role);
  const rel = path.relative(slugDir, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) throw new Refused("refused: worktree escapes " + slugDir);
  let mapped = null;
  try {
    mapped = productRepoDir(slug, config, root);
  } catch {}
  if (fs.existsSync(target)) {
    // Through symlinks too: the real folder must still be inside <root>/<slug>/ and never be the mapped repo.
    const real = fs.realpathSync(target);
    let realSlugDir = slugDir;
    try {
      realSlugDir = fs.realpathSync(slugDir);
    } catch {}
    const realRel = path.relative(realSlugDir, real);
    if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) throw new Refused("refused: worktree escapes " + slugDir);
    if (mapped && (real === mapped || inside(real, mapped))) throw new Refused("refused: will not remove the mapped repo");
  }
  return { target, mapped };
}

/**
 * Remove an ephemeral worker's worktree at <root>/<slug>/<role> once its session is killed. Refuses anything that is
 * not a worker role, anything outside <root>/<slug>/, and the mapped repo itself. Idempotent: a folder already gone
 * is fine. The branch agent/<role> is deleted with -d only, so unmerged commits are never silently lost.
 */
export async function removeWorkerWorktree(slug, role, config, opts = {}) {
  const { target, mapped } = checkWorkerWorktree(slug, role, config, opts);
  const git = opts.git || ((args) => gitAsync(args));
  const result = { removed: false, branchDeleted: false, target };
  if (fs.existsSync(target)) {
    let gone = false;
    if (mapped) {
      try {
        await git(["-C", mapped, "worktree", "remove", "--force", target]);
        gone = !fs.existsSync(target);
      } catch {}
    }
    if (!gone) await fs.promises.rm(target, { recursive: true, force: true });
    result.removed = true;
  }
  if (mapped) {
    try {
      await git(["-C", mapped, "worktree", "prune"]);
    } catch {}
    try {
      await git(["-C", mapped, "branch", "-d", "agent/" + role]);
      result.branchDeleted = true;
    } catch {}
  }
  return result;
}

// A worktree holding node_modules can take 20 s and more to delete, longer than Neo waits for an RPC. killSession
// answers at once and the deletion carries on here, under the folder's lock, so a spawn of the same role straight
// after waits for the folder to be gone instead of racing it.
const worktreeRemovals = new Set();
export function removeWorkerWorktreeInBackground(slug, role, config, opts = {}) {
  const target = path.resolve(opts.root || WORKSPACES_ROOT, slug, role);
  const remove = opts.remove || removeWorkerWorktree;
  const job = withFolderLock(target, () => remove(slug, role, config, opts)).catch((err) => {
    console.log("neo-runner: worktree removal for " + slug + "/" + role + " did not finish: " + String(err && err.message ? err.message : err).slice(0, 200));
  });
  worktreeRemovals.add(job);
  job.finally(() => worktreeRemovals.delete(job));
  return job;
}

/** Resolves once every background worktree removal started so far has finished (tests, and a clean shutdown). */
export async function settleWorktreeRemovals() {
  while (worktreeRemovals.size) await Promise.all([...worktreeRemovals]);
}

const SEARCH_DIRS = () => [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  path.join(os.homedir(), ".local", "bin"),
  path.join(os.homedir(), ".claude", "local"),
  path.join(os.homedir(), ".npm-global", "bin"),
  ...String(process.env.PATH || "").split(":").filter((d) => d && path.isAbsolute(d)),
];

const whichCache = new Map();
const LOGIN_SHELL_MISS_MS = 60000;
const loginShellMiss = new Map(); // bin -> when the login shell last did not know it

function whichInDirs(bin) {
  for (const d of SEARCH_DIRS()) {
    const p = path.join(d, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return null;
}

/**
 * Where bin is: the usual folders and PATH, or what whichAsync already learned from your login shell. Never runs a
 * shell itself (that took up to 15 s with the event loop frozen); call whichAsync first where the login shell matters.
 */
export function which(bin) {
  if (whichCache.has(bin)) return whichCache.get(bin);
  const found = whichInDirs(bin);
  if (found) whichCache.set(bin, found);
  return found;
}

/** which, falling back to your login shell's PATH (nvm, volta, asdf...) without blocking; a miss is retried after a minute. */
export async function whichAsync(bin) {
  const quick = which(bin);
  if (quick) return quick;
  const missed = loginShellMiss.get(bin);
  if (missed !== undefined && Date.now() - missed < LOGIN_SHELL_MISS_MS) return null;
  let found = null;
  try {
    // bin is from a fixed list, and passed as an argument.
    const { stdout } = await execFileAsync("/bin/zsh", ["-lc", 'command -v -- "$1"', "neo-runner", bin], { encoding: "utf8", timeout: 15000 });
    const out = String(stdout).trim();
    if (out && path.isAbsolute(out)) found = out;
  } catch {}
  if (found) {
    whichCache.set(bin, found);
    loginShellMiss.delete(bin);
  } else loginShellMiss.set(bin, Date.now());
  return found;
}

/** The CLI a profile runs on this Mac: a fixed set of binaries, never a path Neo sends. */
export function cliFor(profile, find = which) {
  if (!profile || typeof profile !== "object") throw new Refused("refused: no model profile");
  const id = String(profile.id || "");
  if (!PROFILE_ID_RE.test(id)) throw new Refused("refused: bad model profile id");
  const cmd = path.basename(String(profile.cmd || ""));
  let names;
  if (cmd === "zsh" || id === "shell") names = ["zsh"];
  else if (cmd === "claude" || id.startsWith("claude")) names = ["claude"];
  else if (cmd === "codex" || id.startsWith("codex")) names = ["codex"];
  else if (cmd === "gemini") names = ["gemini", "agy"];
  else if (cmd === "agy" || id.startsWith("gemini") || id.startsWith("agy")) names = ["agy"];
  else throw new Refused("refused: this Mac does not run " + JSON.stringify(cmd || id));
  if (names[0] === "zsh") return { bin: "/bin/zsh", name: "zsh", args: [] };
  const args = Array.isArray(profile.args) ? profile.args : [];
  if (args.length > 32 || !args.every((a) => typeof a === "string" && ARG_RE.test(a))) throw new Refused("refused: unexpected CLI arguments");
  for (const n of names) {
    const bin = find(n);
    if (bin) return { bin, name: n, args: n === cmd || names.length === 1 ? args : [] };
  }
  throw new Refused("the " + names[0] + " CLI is not installed on this Mac. Install it and sign in, then start the agent again.");
}

/** cliFor, asking your login shell (without blocking) for a CLI the usual folders do not have. */
export async function cliForAsync(profile) {
  const looked = [];
  try {
    return cliFor(profile, (n) => {
      looked.push(n);
      return which(n);
    });
  } catch (err) {
    if (!looked.length) throw err;
  }
  for (const n of looked) await whichAsync(n);
  return cliFor(profile);
}

// The pane: a login zsh runs the CLI with its arguments as "$@" (no interpolation), then stays open.
// PATH is set after the login profile has run, so a .zprofile that rebuilds PATH cannot drop the bundled CLIs.
// STUDIO_RUNNER_BIN is Homebrew's stable opt/ folder when there is one, so "brew upgrade" never takes studio-team away
// from a live pane; the folder this runner runs from follows it, as a fallback.
const PANE_PATH = 'export PATH="$STUDIO_RUNNER_BIN$' + '{STUDIO_RUNNER_BIN_FALLBACK:+:$STUDIO_RUNNER_BIN_FALLBACK}:$PATH:$STUDIO_RUNNER_NODE_BIN"; ';
const PANE_SCRIPT =
  PANE_PATH +
  "printf '\\033[36m[neo]\\033[0m role=%s model=%s on this Mac%s\\n' \"$STUDIO_ROLE\" \"$STUDIO_MODEL_PROFILE\" \"$" + "{STUDIO_AB_SANDBOX:+ [A/B SANDBOX]}\"; " +
  '"$@"; code=$?; echo ""; echo "[neo] CLI exited ($code). Dropping to zsh shell..."; exec zsh -i';
const SHELL_SCRIPT = PANE_PATH + "printf '\\033[36m[neo]\\033[0m role=%s shell on this Mac\\n' \"$STUDIO_ROLE\"; exec zsh -i";

export function paneArgv(cli) {
  if (cli.name === "zsh") return ["/bin/zsh", "-lc", SHELL_SCRIPT];
  return ["/bin/zsh", "-lc", PANE_SCRIPT, "neo-runner", cli.bin, ...cli.args];
}

/**
 * The workspace a session works in: its suffix (the role, or role-run-xxxx for an A/B run, role-<tag> for a task
 * run), so a sandbox run never shares the persistent agent's checkout. Falls back to the role.
 */
export function workspaceKey(name, slug, role) {
  const prefix = "studio__" + String(slug).toLowerCase().replace(/[^a-z0-9_-]/g, "-") + "__";
  if (typeof name === "string" && name.startsWith(prefix)) {
    const key = name.slice(prefix.length).replace(/__[0-9a-f]{6}$/, "");
    if (ROLE_RE.test(key)) return key;
  }
  return role;
}

/**
 * Everything the session's environment gets: Neo's ids, this Mac's Neo URL, where the bundled CLIs are, and the
 * session's STUDIO_* secrets. Neo's secrets never replace one of the runner's own values (so never the PATH dirs).
 */
export function sessionEnv(p, config) {
  const pub = {
    STUDIO_SESSION_ID: p.sessionId,
    STUDIO_PRODUCT_ID: p.productId,
    STUDIO_PRODUCT_SLUG: p.productSlug,
    STUDIO_ROLE: p.role,
    STUDIO_MODEL_PROFILE: p.profile && p.profile.id,
    // Agents here reach Neo on its public URL, never the Neo host's loopback address.
    STUDIO_DAEMON_URL: typeof config.base === "string" ? config.base : "",
    STUDIO_RUNNER: "neo-runner",
    STUDIO_RUNNER_BIN: PANE_RUNNER_BIN,
    // Always set (empty when there is no fallback), so a session secret can never put its own folder on PATH.
    STUDIO_RUNNER_BIN_FALLBACK: PANE_RUNNER_BIN_FALLBACK,
    STUDIO_RUNNER_NODE_BIN: PANE_NODE_BIN,
  };
  const out = [];
  for (const [k, v] of Object.entries(pub)) {
    if (typeof v !== "string" || v.length > 300 || /[\u0000\r\n]/.test(v)) throw new Refused("refused: bad " + k);
    out.push([k, v]);
  }
  if (p.isAbSandbox === true) out.push(["STUDIO_AB_SANDBOX", "1"]);
  for (const [k, v] of cleanSecretEnv(p.secretEnv)) if (!out.some(([e]) => e === k)) out.push([k, v]);
  return out;
}

// ------------------------------------------------------------------ tmux

function tmuxBin() {
  if (process.env.NEO_RUNNER_TMUX) return process.env.NEO_RUNNER_TMUX;
  return which("tmux") || "tmux";
}

function childEnv() {
  const env = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  env.PATH = [...new Set([PANE_RUNNER_BIN, RUNNER_BIN, ...SEARCH_DIRS(), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.LANG = env.LANG || "en_US.UTF-8";
  return env;
}

// macOS's daily /tmp cleaner (03:00ish, periodic 110.clean-tmps) deletes files untouched for 3 days, and a tmux
// socket counts: it unlinked /tmp/tmux-501/default under a live server holding 35 agent sessions, so every
// list-sessions said "no server running" and Neo marked them all stopped. Worse, the next new-session would have
// started a second, empty server on that path and orphaned the old one for good. Two guards: touch the socket every
// few minutes so it is never stale, and when it is gone but the old server is alive, SIGUSR1 makes tmux recreate it.

export const TMUX_FRESH_MS = 5 * 60 * 1000;
export const TMUX_HEAL_COOLDOWN_MS = 60 * 1000;

/** The default tmux socket this runner talks to, or null where that does not apply (no POSIX uid, custom socket). */
export function tmuxSocketPath(env = process.env, uid = typeof process.getuid === "function" ? process.getuid() : null) {
  if (uid == null || env.TMUX_SOCKET) return null;
  return path.join(env.TMUX_TMPDIR || "/tmp", "tmux-" + uid, "default");
}

/** Bump the socket's atime/mtime to now so the /tmp cleaner never sees it as old. Never throws. */
export function keepTmuxSocketFresh(opts = {}) {
  const sock = "sockPath" in opts ? opts.sockPath : tmuxSocketPath();
  if (!sock) return false;
  const now = new Date(opts.now ?? Date.now());
  try {
    fs.utimesSync(sock, now, now);
    return true;
  } catch {
    return false;
  }
}

/** True when a tmux command line picks its own socket (-L name / -S path) in the flags before the command. */
export function tmuxArgsUseCustomSocket(args) {
  const words = String(args || "").trim().split(/\s+/).slice(1);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w.startsWith("-") || w === "--") return false;
    if (/^-[2CDlNuVv]*[LS]/.test(w)) return true;
    if (/^-[2CDlNuVv]*[cfT]$/.test(w)) i++;
  }
  return false;
}

/**
 * PIDs of this user's live tmux servers on the default socket. A server is daemonised (parent 1); a client in a
 * terminal is not, and is never signalled. Servers started with -L/-S (the tests' neo-runner-test-*) are skipped.
 */
export function findDefaultTmuxServers(opts = {}) {
  const run = opts.run || ((cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }));
  const uid = opts.uid ?? process.getuid();
  let pids;
  try {
    pids = String(run("pgrep", ["-u", String(uid), "-x", "tmux"])).split(/\s+/).filter((p) => /^\d+$/.test(p)).map(Number);
  } catch {
    return [];
  }
  const out = [];
  for (const pid of pids) {
    try {
      const m = /^\s*(\d+)\s+(.*)$/s.exec(String(run("ps", ["-o", "ppid=,args=", "-p", String(pid)])));
      if (m && m[1] === "1" && !tmuxArgsUseCustomSocket(m[2].trim())) out.push(pid);
    } catch {}
  }
  return out;
}

const tmuxHealState = { last: -Infinity };

/**
 * When the default socket is gone but exactly one default tmux server is still alive, send it SIGUSR1 (tmux then
 * recreates its socket). At most once per minute; two candidates is ambiguous and nothing is signalled.
 */
export function healTmuxSocket(opts = {}) {
  const sock = "sockPath" in opts ? opts.sockPath : tmuxSocketPath();
  if (!sock) return { healed: false, reason: "off" };
  const exists = opts.exists || fs.existsSync;
  if (exists(sock)) return { healed: false, reason: "present" };
  const state = opts.state || tmuxHealState;
  const now = opts.now ?? Date.now();
  if (now - state.last < TMUX_HEAL_COOLDOWN_MS) return { healed: false, reason: "cooldown" };
  state.last = now;
  const pids = (opts.servers || findDefaultTmuxServers)();
  if (pids.length !== 1) return { healed: false, reason: pids.length ? "ambiguous" : "none" };
  const pid = pids[0];
  try {
    (opts.kill || process.kill)(pid, "SIGUSR1");
  } catch {
    return { healed: false, reason: "kill-failed" };
  }
  (opts.log || console.log)("neo-runner: recreated missing tmux socket via SIGUSR1 (pid " + pid + ")");
  return { healed: true, pid };
}

/** Heal a missing default socket before tmux would start a second server on it; true once it is back. */
async function ensureTmuxSocket() {
  const sock = tmuxSocketPath();
  if (!sock || fs.existsSync(sock)) return false;
  if (!healTmuxSocket({ sockPath: sock }).healed) return false;
  for (let i = 0; i < 40 && !fs.existsSync(sock); i++) await new Promise((r) => setTimeout(r, 50));
  return fs.existsSync(sock);
}

/** Every five minutes while the runner is up: keep the socket fresh, and heal it if it went missing anyway. */
function startTmuxSocketGuard() {
  const tick = () => {
    keepTmuxSocketFresh();
    void ensureTmuxSocket().catch(() => {});
  };
  tick();
  setInterval(tick, TMUX_FRESH_MS);
}

async function tmux(args) {
  await ensureTmuxSocket().catch(() => {});
  if (!process.env.NEO_RUNNER_TMUX) await whichAsync("tmux");
  return new Promise((resolve, reject) => {
    execFile(tmuxBin(), args, { env: childEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 15000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/** tmux ran and said no (exit 1: no such session / no server) or is not installed. */
function absent(err) {
  return typeof err?.code === "number" || err?.code === "ENOENT";
}

const exact = (name) => "=" + assertSession(name);
const pane = (name) => exact(name) + ":";

async function isAlive(name) {
  try {
    await tmux(["has-session", "-t", exact(name)]);
    return true;
  } catch (err) {
    if (absent(err)) return false;
    throw err;
  }
}

// A tmux value that can go in a sourced script as one single-quoted word: no quote, backslash or control character.
const TMUX_SCRIPT_VALUE_RE = /^[^'\\\u0000-\u001f\u007f]{0,4096}$/;

async function setupSession(p, fresh) {
  const name = assertSession(p.tmuxSessionName);
  const config = readConfig();
  const env = sessionEnv(p, config);
  const cli = await cliForAsync(p.profile);
  if (typeof p.role !== "string" || !ROLE_RE.test(p.role)) throw new Refused("refused: bad role");
  const repoUrl = cleanRepoUrl(p.repoUrl);
  // The folder, its hooks and the founder's uploads are ready before any tmux session exists, so a worktree that fails
  // or takes long never leaves an orphan session behind. All of it is async: the heartbeat keeps beating meanwhile.
  const cwd = await workspaceFor(p.productSlug, workspaceKey(name, p.productSlug, p.role), config, { repoUrl });
  // Claude Code reports working / idle / needs_approval to Neo through its hooks (never fails a spawn).
  if (cli.name === "claude") await ensureClaudeHook(cwd, { baseUrl: config.base });
  let repoRoot = null;
  try {
    repoRoot = productRepoDir(p.productSlug, config);
  } catch {}
  // The founder's uploads already in the repo are in the worktree before the first prompt (never fails a spawn).
  if (repoRoot) await mirrorExistingUploads(repoRoot, cwd).catch(() => {});
  // This Mac's own seat for the CLI (picked here, never chosen or seen by Neo), else its default login.
  const alive = await handlers.listAliveSessions().catch(() => null);
  if (alive) pruneLocalSeats(alive);
  const seat = Object.prototype.hasOwnProperty.call(SEAT_FOLDER_FOR_CLI, cli.name) ? pickLocalSeat(cli.name, { session: name }) : null;
  if (!seat) releaseLocalSeat(name);
  // Options and Neo's env go to tmux in one sourced 0600 script with the seat's env (never on a command line that stays
  // in ps); a value a script cannot quote safely goes on its own set-environment, as before.
  const lines = [];
  const loose = [];
  if (fresh) {
    // set-option takes a pane target ("=name:"); the bare "=name" every release before 0.4.9 sent was refused by tmux
    // ("no such session") and swallowed, so none of these ever applied. remain-on-exit stays off as it has always been in
    // practice: on, a dead pane would still pass isAlive and Neo would never respawn it.
    for (const [k, v] of [["status", "off"], ["history-limit", "50000"], ["mouse", "on"], ["default-terminal", "xterm-256color"]]) {
      lines.push("set-option -t '" + pane(name) + "' " + k + " '" + v + "'");
    }
  }
  for (const [k, v] of env) {
    if (TMUX_SCRIPT_VALUE_RE.test(v)) lines.push("set-environment -t '" + exact(name) + "' " + k + " '" + v + "'");
    else loose.push([k, v]);
  }
  let created = false;
  try {
    if (fresh) {
      await tmux(["kill-session", "-t", exact(name)]).catch(() => {});
      await tmux(["new-session", "-d", "-s", name, "-x", "180", "-y", "48", "-c", cwd]);
      created = true;
    }
    for (const [k, v] of loose) await tmux(["set-environment", "-t", exact(name), k, v]);
    await applySeatEnv(name, seat ? seat.env : null, { before: lines });
    // The new folder is trusted before the CLI starts, so it never waits on a first-run trust prompt (never fails a spawn).
    preTrustWorktree(cli.name, cwd, { repoRoot, env: seat ? seat.env : null });
    await tmux(["respawn-pane", "-k", "-t", pane(name), "-c", cwd, ...paneArgv(cli)]);
  } catch (err) {
    // A session this spawn made and could not finish is not left behind on this Mac.
    if (created) await tmux(["kill-session", "-t", exact(name)]).catch(() => {});
    throw err;
  }
  if (!fresh) await tmux(["clear-history", "-t", pane(name)]).catch(() => {});
  return { cwd, cli: cli.name };
}

function settle(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export const handlers = {
  async spawnSession(p) {
    return setupSession(p, true);
  },
  async respawnSession(p) {
    return setupSession(p, !(await isAlive(assertSession(p.tmuxSessionName))));
  },
  async isAlive(p) {
    return isAlive(p.tmuxSessionName);
  },
  async listAliveSessions() {
    try {
      const out = await tmux(["list-sessions", "-F", "#{session_name}"]);
      return out.split("\n").map((s) => s.trim()).filter((s) => SESSION_RE.test(s));
    } catch (err) {
      if (absent(err) && /no server running|No such file or directory/i.test(String(err.stderr || err.message)) && (await ensureTmuxSocket().catch(() => false))) {
        return handlers.listAliveSessions();
      }
      if (absent(err)) return [];
      throw err;
    }
  },
  async sendPrompt(p) {
    const name = assertSession(p.tmuxSessionName);
    if (typeof p.prompt !== "string" || p.prompt.length > MAX_PROMPT_CHARS) throw new Refused("refused: prompt missing or too long");
    const id = crypto.randomBytes(6).toString("hex");
    const tmpDir = path.join(DIR, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    const file = path.join(tmpDir, "prompt-" + id + ".txt");
    fs.writeFileSync(file, p.prompt, { encoding: "utf8", mode: 0o600 });
    const buf = "neo_" + id;
    try {
      await tmux(["load-buffer", "-b", buf, file]);
      await tmux(["paste-buffer", "-p", "-d", "-b", buf, "-t", pane(name)]);
      await settle(Math.min(1500, 200 + Math.ceil(p.prompt.length / 40)));
      await tmux(["send-keys", "-t", pane(name), "Enter"]);
    } finally {
      fs.rmSync(file, { force: true });
      await tmux(["delete-buffer", "-b", buf]).catch(() => {});
    }
    return true;
  },
  async sendInterrupt(p) {
    await tmux(["send-keys", "-t", pane(p.tmuxSessionName), "C-c"]);
    return true;
  },
  async sendEnter(p) {
    await tmux(["send-keys", "-t", pane(p.tmuxSessionName), "Enter"]);
    return true;
  },
  async sendKey(p) {
    const name = assertSession(p.tmuxSessionName);
    const key = assertKey(p.key);
    await tmux(["send-keys", "-t", pane(name), ...(/^[0-9]$/.test(key) ? ["-l", key] : [key])]);
    return true;
  },
  // The second argument is never reachable over the wire (answerRpc passes params only); tests use it.
  async killSession(p, deps = {}) {
    await tmux(["kill-session", "-t", exact(p.tmuxSessionName)]).catch(() => {});
    releaseLocalSeat(p.tmuxSessionName);
    if (p && p.removeWorktree === true) {
      const slug = typeof p.slug === "string" ? p.slug : p.productSlug;
      // Only ever an ephemeral worker's own folder; a refusal never fails the kill itself. The refusal checks run
      // now so Neo hears them; the deletion runs in the background and never holds the reply.
      try {
        const config = readConfig();
        const { target } = checkWorkerWorktree(slug, p.role, config);
        removeWorkerWorktreeInBackground(slug, p.role, config, { remove: deps.removeWorktree });
        return { killed: true, worktree: { removed: false, removing: true, target } };
      } catch (err) {
        return { killed: true, worktree: { removed: false, refused: String(err && err.message ? err.message : err) } };
      }
    }
    return true;
  },
  async captureScrollback(p) {
    const name = assertSession(p.tmuxSessionName);
    const lines = Number.isInteger(p.lines) ? Math.min(50000, Math.max(0, p.lines)) : 200;
    try {
      return await tmux(["capture-pane", "-p", ...(p.joinWrapped === true ? ["-J"] : []), "-t", pane(name), "-S", "-" + lines]);
    } catch {
      return "";
    }
  },
  async repaintClients(p) {
    const name = assertSession(p.tmuxSessionName);
    try {
      const out = await tmux(["list-clients", "-t", exact(name), "-F", "#{client_tty}"]);
      const ttys = out.split("\n").map((s) => s.trim()).filter((t) => /^\/dev\/[A-Za-z0-9]+$/.test(t));
      await Promise.all(ttys.map((t) => tmux(["refresh-client", "-t", t]).catch(() => {})));
    } catch {}
    return true;
  },
  async listPanePids() {
    const out = {};
    try {
      const text = await tmux(["list-panes", "-a", "-F", "#{session_name}\t#{pane_pid}"]);
      for (const line of text.split("\n")) {
        const [name, pid] = line.split("\t");
        const n = Number(pid);
        if (SESSION_RE.test(name || "") && Number.isInteger(n) && n > 0 && !(name in out)) out[name] = n;
      }
    } catch {}
    return out;
  },
  async runCosTurn(p) {
    return runCosTurn(p);
  },
  // Vault secrets to ~/.config/<productSlug>/<envFile>; every check lives in lib/vaultSync.mjs. The second argument
  // (configRoot, log) is never reachable over the wire (answerRpc passes params only); tests use it.
  async syncVaultFiles(p, deps = {}) {
    assertVaultSyncOn(deps.config);
    return syncVaultFiles(p, deps);
  },
  async removeVaultFile(p, deps = {}) {
    assertVaultSyncOn(deps.config);
    return removeVaultFile(p, deps);
  },
};

function assertVaultSyncOn(config = readConfig()) {
  if (!vaultSyncEnabled(config)) throw new Refused('refused: Vault sync is off on this Mac ("vaultSync": false in ~/.neo-runner/config.json)');
}

/** What this runner can do beyond protocol 2's basics; sent in the hello. */
export function capabilities(config = readConfig()) {
  return { vaultSync: vaultSyncEnabled(config) };
}

// ------------------------------------------------------------------ Chief of Staff turns
// Neo's Chief of Staff can run one turn here, on this Mac's seats, instead of on Neo's server. Neo sends the prompt
// and a few checked options; the CLI, its flags and its folder are chosen here. Claude runs read-only (no plan mode;
// Read/Grep/Glob only, no MCP servers, nothing saved); the prompt goes on stdin. agy cannot be held read-only by any
// flag (checked on agy 1.5.32: headless, it wrote a file and ran a shell command without
// --dangerously-skip-permissions, and --settings deny rules did not stop it), so it is refused unless the owner turns
// it on in ~/.neo-runner/config.json with "cosAgy": true.

export const COS_CLIS = ["claude", "agy"];
export const COS_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const COS_SYSTEM_MAX = 256 * 1024;
// agy has no stdin prompt in print mode, so its prompt is an argument: kept well under macOS's 1 MiB ARG_MAX.
export const COS_AGY_PROMPT_MAX = 200 * 1024;
export const COS_TIMEOUT_MIN = 10_000;
export const COS_TIMEOUT_MAX = 300_000;
export const COS_TIMEOUT_DEFAULT = 180_000;
export const COS_MAX_TURNS_DEFAULT = 6;
export const COS_MAX_SEAT_TRIES = 4;
export const COS_MAX_CONCURRENT = 4;
const COS_MAX_OUTPUT = 8 * 1024 * 1024;
// API keys in the runner's own environment would bill an API account instead of this Mac's subscription logins.
export const COS_STRIPPED_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"];
const COS_QUOTA_RE =
  /usage limit|rate[ _-]?limit|you['’]ve (?:hit|reached) your (?:[\w-]+\s+)?limit|\blimit reached|quota|resource[ _]exhausted|too many requests|\b429\b|exhausted your|capacity exhausted|out of (?:extra )?usage|credit balance is too low/i;
let cosRunning = 0;

/** Neo's request, checked: every field typed and bounded, anything else refused. */
export function checkCosTurn(p) {
  if (!p || typeof p !== "object") throw new Refused("refused: no request");
  if (typeof p.cli !== "string" || !COS_CLIS.includes(p.cli)) throw new Refused("refused: cli must be claude or agy");
  if (typeof p.prompt !== "string" || !p.prompt.trim() || p.prompt.length > MAX_PROMPT_CHARS) throw new Refused("refused: prompt missing or too long");
  if (p.cli === "agy" && p.prompt.length > COS_AGY_PROMPT_MAX) throw new Refused("refused: prompt too long for agy");
  if (/\u0000/.test(p.prompt)) throw new Refused("refused: prompt has a NUL byte");
  if (p.systemPrompt !== undefined && p.systemPrompt !== null && (typeof p.systemPrompt !== "string" || p.systemPrompt.length > COS_SYSTEM_MAX || /\u0000/.test(p.systemPrompt))) {
    throw new Refused("refused: bad system prompt");
  }
  if (p.model !== undefined && p.model !== null && (typeof p.model !== "string" || !COS_MODEL_RE.test(p.model))) throw new Refused("refused: bad model");
  if (p.productSlug !== undefined && p.productSlug !== null && (typeof p.productSlug !== "string" || !SLUG_RE.test(p.productSlug))) throw new Refused("refused: bad product slug");
  const num = (v, min, max, dflt) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : dflt);
  return {
    cli: p.cli,
    prompt: p.prompt,
    systemPrompt: typeof p.systemPrompt === "string" && p.systemPrompt ? p.systemPrompt : null,
    model: typeof p.model === "string" ? p.model : null,
    productSlug: typeof p.productSlug === "string" ? p.productSlug : null,
    timeoutMs: num(p.timeoutMs, COS_TIMEOUT_MIN, COS_TIMEOUT_MAX, COS_TIMEOUT_DEFAULT),
    maxTurns: num(p.maxTurns, 1, 12, COS_MAX_TURNS_DEFAULT),
  };
}

/** claude's argv: fixed flags only; the prompt is not here (it goes on stdin). */
export function cosClaudeArgv(t) {
  // No --permission-mode plan: Claude Code's plan-mode prompt overrides the Chief of Staff's own and makes it refuse to
  // emit its action tags. Read-only comes from the tool lock instead: only Read, Grep and Glob exist, none of this
  // Mac's MCP servers load, and the write, shell and web tools are denied by name as well.
  const args = ["-p", "--output-format", "json", "--no-session-persistence", "--max-turns", String(t.maxTurns)];
  args.push("--tools", "Read,Grep,Glob", "--strict-mcp-config");
  args.push("--disallowedTools", "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch");
  if (t.model) args.push("--model", t.model);
  if (t.systemPrompt) args.push("--append-system-prompt", t.systemPrompt);
  return args;
}

/** agy's argv: -p and its prompt last (-p takes the next token). No --dangerously-skip-permissions, no --add-dir. */
export function cosAgyArgv(t) {
  const args = ["--sandbox", "--disable-slash-commands", "--output-format", "json", "--print-timeout", Math.max(10, Math.floor(t.timeoutMs / 1000) - 5) + "s"];
  if (t.model) args.push("--model", t.model);
  args.push("-p", t.prompt);
  return args;
}

/** JSON objects in CLI stdout: the whole text, else each line that starts with "{", last first. */
function jsonObjects(stdout) {
  const text = String(stdout || "").trim();
  const out = [];
  if (!text) return out;
  const tryParse = (s) => {
    try {
      const o = JSON.parse(s);
      if (o && typeof o === "object" && !Array.isArray(o)) out.push(o);
    } catch {}
  };
  tryParse(text);
  if (out.length) return out;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trimStart().startsWith("{")) continue;
    tryParse(lines.slice(i).join("\n").trim());
    if (!out.length) tryParse(lines[i].trim());
    if (out.length) break;
  }
  return out;
}

/** claude -p --output-format json: { text, isError, sessionId, subtype } or null when there is no result object. */
export function parseClaudeCosOutput(stdout) {
  for (const o of jsonObjects(stdout)) {
    if (!("result" in o) && o.type !== "result" && !("is_error" in o)) continue;
    return {
      text: typeof o.result === "string" ? o.result : "",
      isError: o.is_error === true || (typeof o.subtype === "string" && o.subtype.startsWith("error")),
      sessionId: typeof o.session_id === "string" ? o.session_id : null,
      subtype: typeof o.subtype === "string" ? o.subtype : null,
    };
  }
  return null;
}

/** agy --output-format json: { text, isError, conversationId, error } or null. */
export function parseAgyCosOutput(stdout) {
  for (const o of jsonObjects(stdout)) {
    if (!("response" in o) && !("status" in o) && !("conversation_id" in o)) continue;
    const status = typeof o.status === "string" ? o.status.toUpperCase() : "";
    return {
      text: typeof o.response === "string" ? o.response : "",
      isError: status === "ERROR" || (typeof o.error === "string" && o.error !== ""),
      conversationId: typeof o.conversation_id === "string" && o.conversation_id ? o.conversation_id : null,
      error: typeof o.error === "string" && o.error ? o.error : null,
    };
  }
  return null;
}

/**
 * What Neo is told about the seat a turn ran on: a stable short hash of its label, never the label itself (labels are
 * often the login's email address, and Neo never sees which seat this Mac picked).
 */
export function cosSeatRef(label) {
  return typeof label === "string" && label ? "seat-" + crypto.createHash("sha256").update("neo-runner-cos\u0000" + label).digest("hex").slice(0, 8) : null;
}

export function isCosQuotaText(text) {
  return typeof text === "string" && COS_QUOTA_RE.test(text);
}

/** An error line safe to send to Neo: no email, token, key or home folder path, one line, short. */
export function sanitizeCosError(text, home = os.homedir()) {
  let s = String(text || "").replace(/[\u0000-\u001f\u007f]+/g, " ");
  if (home && home.length > 1) s = s.split(home).join("~");
  s = s
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}/g, "[redacted]")
    .replace(/\bAIza[A-Za-z0-9_-]{10,}/g, "[redacted]")
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g, "[redacted]")
    .replace(/\b[A-Za-z0-9_+/=-]{32,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return s.slice(0, 200);
}

/**
 * The folder a turn reads: the product's mapped folder or its own _repo clone, else ~/NeoWorkspaces/<slug> when it exists, else
 * ~/NeoWorkspaces (made if missing), else the temp folder. Never a path from Neo.
 */
export function cosCwd(slug, config, opts = {}) {
  const root = opts.root || WORKSPACES_ROOT;
  if (slug && SLUG_RE.test(slug)) {
    try {
      const mapped = productRepoDir(slug, config, root);
      if (mapped) return mapped;
    } catch {}
    try {
      const dir = fs.realpathSync(path.join(root, slug));
      if (fs.statSync(dir).isDirectory() && inside(fs.realpathSync(root), dir)) return dir;
    } catch {}
  }
  try {
    fs.mkdirSync(root, { recursive: true });
    return fs.realpathSync(root);
  } catch {
    return os.tmpdir();
  }
}

/** The child's environment: the runner's PATH setup, no API keys, and the seat's login when there is one. */
export function cosEnv(seatEnv, base = childEnv()) {
  const env = { ...base };
  for (const k of COS_STRIPPED_ENV) delete env[k];
  if (seatEnv) for (const [k, v] of Object.entries(seatEnv)) env[k] = v;
  env.NO_COLOR = "1";
  return env;
}

/** Run one CLI process: argv only, stdin optional, killed at the timeout, output capped. */
export function runCosProcess(bin, args, opts) {
  const o = opts || {};
  const spawnFn = o.spawn || spawn;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(bin, args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], shell: false });
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: String(err && err.message ? err.message : err), timedOut: false });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let done = false;
    const outDec = new StringDecoder("utf8");
    const errDec = new StringDecoder("utf8");
    const kill = (sig) => {
      try {
        child.kill(sig);
      } catch {}
    };
    let hard = null;
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      hard = setTimeout(() => kill("SIGKILL"), 5000);
      hard.unref?.();
    }, o.timeoutMs || COS_TIMEOUT_DEFAULT);
    timer.unref?.();
    child.stdout?.on("data", (b) => {
      if (stdout.length < COS_MAX_OUTPUT) stdout += outDec.write(b);
      else kill("SIGTERM");
    });
    child.stderr?.on("data", (b) => {
      if (stderr.length < 256 * 1024) stderr += errDec.write(b);
    });
    child.stdin?.on("error", () => {});
    const finish = (code, err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (hard) clearTimeout(hard);
      resolve({ code: typeof code === "number" ? code : null, stdout: stdout + outDec.end(), stderr: (err ? String(err.message || err) + "\n" : "") + stderr + errDec.end(), timedOut });
    };
    child.on("error", (err) => finish(null, err));
    child.on("close", (code) => finish(code));
    if (child.stdin) {
      if (typeof o.input === "string") child.stdin.end(o.input);
      else child.stdin.end();
    }
  });
}

/**
 * One Chief of Staff turn on this Mac: the open seat for the CLI (or this Mac's own login when it has none), and on a
 * usage limit the next open seat, up to COS_MAX_SEAT_TRIES. { ok, text, seatLabel, cli } (seatLabel: cosSeatRef, or null
 * for this Mac's own login), or a short, scrubbed error.
 * deps (tests only): spawn, which, config, home, root, state, now, baseEnv, timeoutMs.
 */
export async function runCosTurn(p, deps = {}) {
  const t = checkCosTurn(p);
  if (typeof deps.timeoutMs === "number") t.timeoutMs = deps.timeoutMs;
  const config = deps.config || readConfig();
  if (t.cli === "agy" && config.cosAgy !== true) {
    throw new Refused('refused: agy turns are off on this Mac (agy cannot be held read-only); set "cosAgy": true in ~/.neo-runner/config.json to allow them');
  }
  if (cosRunning >= COS_MAX_CONCURRENT) throw new Refused("refused: this Mac is already running " + COS_MAX_CONCURRENT + " Chief of Staff turns");
  cosRunning++;
  try {
    const bin = deps.which ? deps.which(t.cli) : await whichAsync(t.cli);
    if (!bin) throw new Refused("the " + t.cli + " CLI is not installed on this Mac");
    const cwd = cosCwd(t.productSlug, config, { root: deps.root });
    const args = t.cli === "claude" ? cosClaudeArgv(t) : cosAgyArgv(t);
    const input = t.cli === "claude" ? t.prompt : undefined;
    const pickOpts = { home: deps.home, state: deps.state, now: deps.now, persist: deps.persist };
    const tried = [];
    let seat = pickLocalSeat(t.cli, { ...pickOpts, exclude: tried });
    let lastWhy = "";
    for (let attempt = 0; attempt < COS_MAX_SEAT_TRIES; attempt++) {
      const r = await runCosProcess(bin, args, { cwd, env: cosEnv(seat ? seat.env : null, deps.baseEnv), input, timeoutMs: t.timeoutMs, spawn: deps.spawn });
      const out = t.cli === "claude" ? parseClaudeCosOutput(r.stdout) : parseAgyCosOutput(r.stdout);
      const text = out ? out.text.trim() : "";
      if (!r.timedOut && r.code === 0 && out && !out.isError && text) {
        return { ok: true, text, seatLabel: cosSeatRef(seat ? seat.label : null), cli: t.cli };
      }
      if (r.timedOut) throw new Error(t.cli + " timed out after " + Math.round(t.timeoutMs / 1000) + "s");
      const all = [out ? out.text : r.stdout, out && out.error ? out.error : "", r.stderr].join("\n");
      lastWhy =
        (out && (out.error || (out.isError && out.text))) ||
        String(r.stderr || "").trim().split("\n").filter(Boolean).slice(-1)[0] ||
        (out ? (out.subtype ? out.subtype : "empty answer") : "exit " + r.code);
      if (!isCosQuotaText(all)) throw new Error(t.cli + " failed: " + sanitizeCosError(lastWhy));
      // A usage limit: the next open seat on this Mac, if there is one.
      if (!seat) break;
      tried.push(seat.label);
      seat = pickLocalSeat(t.cli, { ...pickOpts, exclude: tried });
      if (!seat) break;
    }
    throw new Error("every " + t.cli + " seat on this Mac is at its usage limit (" + sanitizeCosError(lastWhy).slice(0, 120) + ")");
  } finally {
    cosRunning--;
  }
}

// ------------------------------------------------------------------ terminals

// A tiny PTY bridge: python3's pty.openpty, the window size set with TIOCSWINSZ, a select loop copying bytes, and
// resize requests ("cols rows" lines) on fd 3. No native addon to compile on this Mac.
const PTY_BRIDGE = [
  "import os, sys, pty, fcntl, termios, struct, select, signal",
  "cols, rows = int(sys.argv[1]), int(sys.argv[2])",
  "argv = sys.argv[3:]",
  "master, slave = pty.openpty()",
  "def size(c, r):",
  "    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))",
  "size(cols, rows)",
  "pid = os.fork()",
  "if pid == 0:",
  "    os.setsid()",
  "    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)",
  "    for fd in (0, 1, 2): os.dup2(slave, fd)",
  "    os.closerange(3, 256)",
  "    os.execvp(argv[0], argv)",
  "os.close(slave)",
  "def stop(*_):",
  "    try: os.kill(pid, signal.SIGHUP)",
  "    except OSError: pass",
  "    os._exit(0)",
  "signal.signal(signal.SIGTERM, stop)",
  "signal.signal(signal.SIGHUP, stop)",
  "ins = [master, 0, 3]",
  "ctl = b''",
  "while True:",
  "    try: r, _, _ = select.select(ins, [], [])",
  "    except InterruptedError: continue",
  "    if master in r:",
  "        try: data = os.read(master, 65536)",
  "        except OSError: data = b''",
  "        if not data: break",
  "        os.write(1, data)",
  "    if 0 in r:",
  "        data = os.read(0, 65536)",
  "        if not data: stop()",
  "        os.write(master, data)",
  "    if 3 in r:",
  "        data = os.read(3, 4096)",
  "        if not data: ins.remove(3)",
  "        ctl += data",
  "        while b'\\n' in ctl:",
  "            line, ctl = ctl.split(b'\\n', 1)",
  "            try:",
  "                c, rr = [int(x) for x in line.split()]",
  "                size(max(20, min(500, c)), max(8, min(200, rr)))",
  "            except Exception: pass",
  "_, status = os.waitpid(pid, 0)",
  "sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1)",
].join("\n");

let pythonBin;
function python() {
  if (pythonBin !== undefined) return pythonBin;
  pythonBin = null;
  const candidates = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3"];
  // /usr/bin/python3 is a stub that pops an installer dialog unless the Command Line Tools are installed.
  try {
    execFileSync("/usr/bin/xcode-select", ["-p"], { stdio: "pipe", timeout: 5000 });
    candidates.push("/usr/bin/python3");
  } catch {}
  for (const c of candidates) {
    try {
      execFileSync(c, ["-c", "import pty, fcntl, termios, select"], { stdio: "pipe", timeout: 10000 });
      pythonBin = c;
      break;
    } catch {}
  }
  return pythonBin;
}

const clampCols = (c) => Math.min(500, Math.max(20, Math.round(Number(c)) || 100));
const clampRows = (r) => Math.min(200, Math.max(8, Math.round(Number(r)) || 30));

export function createPtyHost(send) {
  const ptys = new Map();
  const open = async (m) => {
    if (typeof m.ptyId !== "string" || !PTY_ID_RE.test(m.ptyId) || ptys.has(m.ptyId)) return;
    const fail = (text) => {
      send({ type: "pty_out", ptyId: m.ptyId, data: "\r\n\u001b[31m[neo-runner] " + text + "\u001b[0m\r\n" });
      send({ type: "pty_exit", ptyId: m.ptyId, exitCode: 1, signal: null });
    };
    if (ptys.size >= MAX_PTYS) return fail("too many terminals open on this Mac (" + MAX_PTYS + ").");
    let name;
    try {
      name = assertSession(m.tmuxSessionName);
    } catch (err) {
      return fail(err.message);
    }
    ptys.set(m.ptyId, null);
    if (!(await isAlive(name).catch(() => false))) {
      ptys.delete(m.ptyId);
      return fail("that agent is not running on this Mac.");
    }
    if (!ptys.has(m.ptyId)) return; // closed while we checked
    const cols = clampCols(m.cols);
    const rows = clampRows(m.rows);
    const py = python();
    const attach = [tmuxBin(), "attach-session", "-t", exact(name)];
    const child = py
      ? spawn(py, ["-c", PTY_BRIDGE, String(cols), String(rows), ...attach], { cwd: os.homedir(), env: childEnv(), stdio: ["pipe", "pipe", "ignore", "pipe"] })
      : spawn("/usr/bin/script", ["-q", "/dev/null", "/bin/sh", "-c", 'stty cols "$1" rows "$2"; shift 2; exec "$@"', "sh", String(cols), String(rows), ...attach], {
          cwd: os.homedir(),
          env: childEnv(),
          stdio: ["pipe", "pipe", "ignore"],
        });
    const decoder = new StringDecoder("utf8");
    const entry = { child, resizable: Boolean(py) };
    ptys.set(m.ptyId, entry);
    child.stdout.on("data", (buf) => {
      const data = decoder.write(buf);
      if (data) send({ type: "pty_out", ptyId: m.ptyId, data });
    });
    child.stdin.on("error", () => {});
    child.stdio[3]?.on?.("error", () => {});
    child.on("error", () => {});
    child.on("close", (code, signal) => {
      if (ptys.get(m.ptyId) !== entry) return;
      ptys.delete(m.ptyId);
      const rest = decoder.end();
      if (rest) send({ type: "pty_out", ptyId: m.ptyId, data: rest });
      send({ type: "pty_exit", ptyId: m.ptyId, exitCode: typeof code === "number" ? code : 1, signal: signal ? os.constants.signals[signal] ?? null : null });
    });
  };
  const close = (ptyId) => {
    const entry = ptys.get(ptyId);
    ptys.delete(ptyId);
    if (!entry) return;
    try {
      entry.child.kill("SIGTERM");
    } catch {}
  };
  return {
    count: () => ptys.size,
    handle(m) {
      if (m.type === "pty_open") void open(m);
      else if (m.type === "pty_close") close(m.ptyId);
      else if (m.type === "pty_in") {
        const e = ptys.get(m.ptyId);
        if (e && typeof m.data === "string" && m.data.length <= 1024 * 1024) e.child.stdin.write(m.data);
      } else if (m.type === "pty_resize") {
        const e = ptys.get(m.ptyId);
        if (e && e.resizable) e.child.stdio[3].write(clampCols(m.cols) + " " + clampRows(m.rows) + "\n");
      }
    },
    closeAll() {
      for (const id of [...ptys.keys()]) close(id);
    },
  };
}

/** One rpc_req: run it, answer with rpc_res. Unknown methods and refused arguments answer ok: false. */
export async function answerRpc(m, send) {
  const id = typeof m.id === "string" && m.id.length <= 64 ? m.id : null;
  if (!id) return;
  const fn = Object.prototype.hasOwnProperty.call(handlers, m.method) ? handlers[m.method] : null;
  try {
    if (!fn) throw new Refused("refused: unknown method");
    const params = m.params && typeof m.params === "object" && !Array.isArray(m.params) ? m.params : {};
    const result = await fn(params);
    send({ type: "rpc_res", id, ok: true, result });
  } catch (err) {
    send({ type: "rpc_res", id, ok: false, error: String(err && err.message ? err.message : err).slice(0, 300) });
  }
}

// ------------------------------------------------------------------ presence (Phase 1)

function sh(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

// Privacy: the machine is named by its generic Apple model only ("Mac Studio"), never by anything the owner typed
// or that identifies them (the Sharing name, the local or DNS host name, the login name). Neo's server enforces the
// same allowlist.
const MAC_MODEL_RE = /^(?:Mac Studio|MacBook Pro|MacBook Air|MacBook|Mac mini|iMac|Mac Pro)$/;
function macModel() {
  const model = /^\s*Model Name:\s*(.+?)\s*$/m.exec(sh("system_profiler", ["SPHardwareDataType"]))?.[1] ?? "";
  return MAC_MODEL_RE.test(model) ? model : "Mac";
}

function info() {
  const arch = os.arch() === "arm64" ? "arm64" : os.arch() === "x64" ? "x64" : null;
  const cpuModel = sh("sysctl", ["-n", "machdep.cpu.brand_string"]) || os.cpus()[0]?.model || null;
  return {
    name: macModel(),
    platform: "macos",
    arch,
    cpuModel,
    ramGb: Math.round(os.totalmem() / 1024 ** 3),
    gpuInfo: arch === "arm64" ? "Apple Silicon GPU" : null,
  };
}

// macOS counts file cache as used in os.freemem(); vm_stat's active + wired + compressed pages is what Activity
// Monitor calls "Memory Used".
function ramUsedPct() {
  return ramFromVmStat(sh("vm_stat", []));
}

export function ramFromVmStat(out) {
  const page = Number(/page size of (\d+) bytes/.exec(out)?.[1]);
  const pages = (label) => Number(new RegExp(label + ":\\s+(\\d+)").exec(out)?.[1] ?? NaN);
  const used = (pages("Pages active") + pages("Pages wired down") + pages("Pages occupied by compressor")) * page;
  if (Number.isFinite(used) && used > 0) return Math.min(100, Math.round((used / os.totalmem()) * 100));
  return Math.round((1 - os.freemem() / os.totalmem()) * 100);
}

/** CPU busy % since the last call on this sampler (each caller keeps its own, so two never share a window). */
function cpuSampler() {
  let last = os.cpus();
  return () => {
    const now = os.cpus();
    let idle = 0;
    let total = 0;
    now.forEach((c, i) => {
      const p = last[i]?.times ?? { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 };
      const t = c.times;
      const d = (t.user - p.user) + (t.nice - p.nice) + (t.sys - p.sys) + (t.idle - p.idle) + (t.irq - p.irq);
      total += d;
      idle += t.idle - p.idle;
    });
    last = now;
    return total > 0 ? Math.round((1 - idle / total) * 100) : undefined;
  };
}

function diskFreeGb() {
  try {
    const s = fs.statfsSync(os.homedir());
    return Math.round((s.bavail * s.bsize) / 1024 ** 3);
  } catch {
    return undefined;
  }
}

const cpuForMetrics = cpuSampler();
/** The synchronous snapshot: kept for tests and one-off callers. Never on the heartbeat's path (it spawns vm_stat). */
export function metrics() {
  return {
    cpuPct: cpuForMetrics(),
    ramUsedPct: ramUsedPct(),
    diskFreeGb: diskFreeGb(),
    uptimeSec: Math.round(os.uptime()),
    seats: seatCapacity(),
    tokenUsage: tokenUsage(),
  };
}

// The heartbeat sends a snapshot refreshed off its path every 15 s, so a beat costs no spawn and no disk scan.
// Before, every 3 s beat ran vm_stat, the seat probe and the token scan synchronously and froze the event loop for
// up to ~2 s, long enough for Neo to miss beats and RPC replies.
// 0.4.14: the token scan no longer runs on this thread at all. On the founder's Mac Studio it took 6 to 54 s per call
// (its 250 ms budget only bounded reads, never the walk: ~5,500 folders under ~/.claude/projects and ~3,900 stats),
// which held back the first connect and tripped the 15 s ack watchdog. It runs in a worker thread (tokenWorker.mjs)
// and posts its totals back; a refresh here only reads the latest ones.
export const METRICS_REFRESH_MS = 15000;
const cpuForCache = cpuSampler();
let lastMetrics = null;
let metricsRefresh = null;
let lastTokenUsage;

const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

/** The latest per-product token totals the scan worker posted, or undefined before its first scan lands. */
export function latestTokenUsage() {
  return lastTokenUsage;
}

/**
 * Rebuild the cached snapshot: vm_stat (async) and the seat probe (cached, tens of ms), each on its own turn of the
 * loop, plus the token totals the worker last posted (no disk). One at a time.
 */
export function refreshMetrics(o = {}) {
  if (metricsRefresh) return metricsRefresh;
  const vmStat = o.vmStat || (() => execFileAsync("vm_stat", [], { encoding: "utf8", timeout: 5000 }).then((r) => r.stdout));
  const seats = o.seats || seatCapacity;
  const tokens = o.tokens || latestTokenUsage;
  metricsRefresh = (async () => {
    let ram;
    try {
      ram = ramFromVmStat(String(await vmStat()));
    } catch {
      ram = ramFromVmStat("");
    }
    await yieldLoop();
    let seatValue;
    try {
      seatValue = seats();
    } catch {}
    let tokenValue;
    try {
      tokenValue = tokens();
    } catch {}
    lastMetrics = {
      cpuPct: cpuForCache(),
      ramUsedPct: ram,
      diskFreeGb: diskFreeGb(),
      uptimeSec: Math.round(os.uptime()),
      seats: seatValue,
      tokenUsage: tokenValue,
    };
    return lastMetrics;
  })().finally(() => {
    metricsRefresh = null;
  });
  return metricsRefresh;
}

/** The latest snapshot, in well under a millisecond. Before the first refresh lands: the cheap fields only. */
export function cachedMetrics() {
  if (lastMetrics) return { ...lastMetrics, uptimeSec: Math.round(os.uptime()) };
  return { ramUsedPct: ramFromVmStat(""), diskFreeGb: diskFreeGb(), uptimeSec: Math.round(os.uptime()) };
}

/**
 * The token scan in its own thread: it scans at once, again every TOKEN_SCAN_MS (sooner while a first scan of a busy
 * Mac is still catching up), and posts { usage, complete, ms }. A worker that dies is restarted after a minute; the
 * last totals stay meanwhile. o.script / o.eval / o.workerData exist for tests.
 */
export function startTokenWorker(o = {}) {
  const onUsage = o.onUsage || ((usage) => (lastTokenUsage = usage));
  const restartMs = o.restartMs ?? TOKEN_SCAN_MS;
  let worker = null;
  let stopped = false;
  let restartTimer = null;
  const spawnWorker = () => {
    if (stopped) return;
    try {
      worker = new Worker(o.script || new URL("./tokenWorker.mjs", import.meta.url), { eval: !!o.eval, workerData: o.workerData || {} });
    } catch (err) {
      console.log("neo-runner: token scan worker did not start (" + (err && err.message ? err.message : err) + ")");
      return;
    }
    worker.unref();
    worker.on("message", (m) => {
      if (m && typeof m === "object" && m.type === "tokens" && m.usage && typeof m.usage === "object") onUsage(m.usage, m);
    });
    worker.on("error", (err) => console.log("neo-runner: token scan worker failed (" + (err && err.message ? err.message : err) + ")"));
    worker.on("exit", () => {
      worker = null;
      if (stopped) return;
      restartTimer = setTimeout(spawnWorker, restartMs);
      restartTimer.unref?.();
    });
  };
  spawnWorker();
  return {
    stop() {
      stopped = true;
      if (restartTimer) clearTimeout(restartTimer);
      return worker ? worker.terminate() : Promise.resolve();
    },
  };
}

function startMetricsLoop() {
  startTokenWorker();
  const tick = () => refreshMetrics().catch(() => {});
  const t = setInterval(tick, METRICS_REFRESH_MS);
  t.unref?.();
  return tick();
}

// ------------------------------------------------------------------ dead-socket watchdog
// A tunnel that half-closes the WebSocket leaves readyState at 1: beats go into nothing while Neo marks this Mac
// offline. Once the server shows it acknowledges beats (a heartbeat_ack or hello_ack), silence from it for longer
// than timeoutMs means the socket is dead and the runner reconnects. A server that never acks is never timed out,
// so older Neo servers keep working as before.
export const ACK_TIMEOUT_MS = 15000;
export function createAckWatchdog(o = {}) {
  const timeoutMs = o.timeoutMs ?? ACK_TIMEOUT_MS;
  const now = o.now || Date.now;
  let lastServerMessageAt = now();
  let armed = false;
  return {
    /** Any message from the server, of any type. */
    seen(type) {
      lastServerMessageAt = now();
      if (type === "heartbeat_ack" || type === "hello_ack") armed = true;
    },
    get armed() {
      return armed;
    },
    get lastServerMessageAt() {
      return lastServerMessageAt;
    },
    expired() {
      return armed && now() - lastServerMessageAt > timeoutMs;
    },
  };
}

// ------------------------------------------------------------------ seat capacity (anonymous counts only)
// How many subscription seats this Mac can run agents on, per provider. Only two integers per provider ever leave
// this machine, plus a third (pctLeft, the pool's average remaining window, 0..100) when any seat's state.json has a
// usage reading: never an email, a token, a folder name, a per-seat figure or any file's contents. Presence and size
// checks, the reset time and usage windows in a seat's own state.json, and each seat's login identity
// (seatIdentities), read here only to count two folders holding the same login once. That identity is a SHA-256 hash kept in memory: never printed or sent.

const SEAT_PROVIDERS = [
  { cli: "claude", folder: "claude", bins: ["claude"] },
  { cli: "codex", folder: "codex", bins: ["codex"] },
  { cli: "gemini", folder: "agy", bins: ["agy"] },
];
const SEAT_ROOTS = [path.join(os.homedir(), ".moongate", "accounts"), path.join(os.homedir(), ".neo-runner", "seats")];
const SEAT_NAME_RE = /^[a-z0-9][a-z0-9._@+-]{0,79}$/;
export const SEAT_CACHE_MS = 30000;
let seatCache = null;

export function fileHas(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function dirHas(dir) {
  try {
    return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * A seat folder holds its provider's login (presence only here; seatIdentities reads it to tell logins apart). Claude: a setup-token "token" file, or a
 * CLAUDE_CONFIG_DIR login's files. Codex: auth.json with CODEX_HOME set to the seat, to <seat>/home, or a HOME of
 * <seat>/home.
 */
export function seatHasCredential(cli, dir) {
  if (cli === "claude") {
    return ["token", "token.enc", ".credentials.json", ".claude.json"].some((f) => fileHas(path.join(dir, f)));
  }
  if (cli === "codex") {
    return [["auth.json"], ["home", "auth.json"], ["home", ".codex", "auth.json"]].some((p) => fileHas(path.join(dir, ...p)));
  }
  const home = path.join(dir, "home");
  return (
    fileHas(path.join(home, "Library", "Keychains", "login.keychain-db")) ||
    fileHas(path.join(home, ".gemini", "oauth_creds.json")) ||
    fileHas(path.join(home, ".gemini", ".agy-seat-verified")) ||
    dirHas(path.join(home, ".gemini", "antigravity-cli")) ||
    dirHas(path.join(home, ".config", "agy"))
  );
}

/** A seat's state.json as an object, or null (missing, too big, or not JSON). */
function readSeatState(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, "state.json"), "utf8");
    if (raw.length > 256 * 1024) return null;
    const st = JSON.parse(raw);
    return st && typeof st === "object" && !Array.isArray(st) ? st : null;
  } catch {
    return null;
  }
}

const timeOf = (v) => (typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN);

/**
 * A seat's cooling state from its state.json, read the way Moongate's accounts.mjs reads it: { closed, out, until, off }.
 * until is the latest future reset (until, resetsAt or coolingUntil) or null; out is any truthy "out" (Moongate writes
 * { why, at }, older files true); off is the owner's switch (builds: false), which keeps a seat out of every pick.
 */
export function seatCooling(dir, now) {
  const st = readSeatState(dir);
  if (!st) return { closed: false, out: false, until: null, off: false };
  let until = null;
  for (const v of [st.until, st.resetsAt, st.coolingUntil]) {
    const t = timeOf(v);
    if (Number.isFinite(t) && t > now && (until === null || t > until)) until = t;
  }
  const out = Boolean(st.out);
  return { closed: out || until !== null, out, until, off: st.builds === false };
}

/** When a seat was last picked, by this runner or by Moongate (lastUsed or lastUsedAt in its state.json), or 0. */
export function seatLastUsed(dir) {
  const st = readSeatState(dir);
  if (!st) return 0;
  let at = 0;
  for (const v of [st.lastUsed, st.lastUsedAt]) {
    const t = timeOf(v);
    if (Number.isFinite(t) && t > at) at = t;
  }
  return at;
}

/**
 * Record a pick in a seat's state.json (lastUsed, Moongate's name for it), keeping every other key, written atomically
 * at 0600. Only ever called for seats in ~/.neo-runner/seats: Moongate's own folder is never written to.
 */
export function markSeatUsed(dir, now) {
  try {
    let st = {};
    if (fs.existsSync(path.join(dir, "state.json"))) {
      st = readSeatState(dir);
      if (!st) return; // unreadable or too big: never overwritten
    }
    const tmp = path.join(dir, "state." + process.pid + "." + crypto.randomBytes(3).toString("hex") + ".tmp");
    fs.writeFileSync(tmp, JSON.stringify({ until: null, out: null, ...st, lastUsed: now }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, "state.json"));
  } catch {}
}

/** Closed until later: out of credits, or a reset time (until / resetsAt) still in the future. */
export function seatClosed(dir, now) {
  return seatCooling(dir, now).closed;
}

/** Counts in one seat folder (Moongate's accounts/<cli>/ or ~/.neo-runner/seats/<cli>/), or null when it has none. */
export function countSeatFolder(cli, root, now) {
  const names = seatNamesIn(root);
  if (names.length === 0) return null;
  return countSeatDirs(cli, names.map((n) => path.join(root, n)), now);
}

/**
 * { open, usable } over seat folders given in canonical order. A folder holding the same login as an earlier one
 * (foldDuplicateSeats) adds nothing: one account is one seat however many folders hold it.
 */
export function countSeatDirs(cli, dirs, now) {
  let usable = 0;
  let open = 0;
  let sum = 0;
  let read = 0;
  for (const g of seatGroups(cli, dirs, now)) {
    if (g.cooling.off) continue; // switched off by its owner: not capacity
    usable++;
    if (!g.cooling.closed) open++;
    const left = seatLeftPct(g.members, g.cooling, now);
    if (left !== null) {
      sum += left;
      read++;
    }
  }
  if (read === 0) return { open, usable };
  // A usable seat with no reading is open (closed seats read 0) and unspent as far as we know: it counts 100.
  return { open, usable, pctLeft: Math.max(0, Math.min(100, Math.round((sum + 100 * (usable - read)) / usable))) };
}

/** usage.session or usage.week as the fraction left (0..1) while its window is live, else null. */
function windowLeft(w, now) {
  if (!w || typeof w !== "object") return null;
  const used = w.used;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 1) return null;
  if (w.resetsAt != null && !(timeOf(w.resetsAt) > now)) return null; // window already reset: the reading is stale
  return 1 - used;
}

/**
 * One folded seat's remaining capacity, 0..100, or null when none of its folders holds a live reading. Cooling or out
 * (any member) is 0. Otherwise the tighter of the 5-hour (session) and 7-day (week) windows, as Neo's poolCapacity.ts
 * reads them, and the tightest across the seat's folders. Reads state.json only (readSeatState, 256 KiB cap).
 */
function seatLeftPct(dirs, cooling, now) {
  if (cooling.closed) return 0;
  let best = null;
  for (const dir of dirs) {
    const st = readSeatState(dir);
    if (!st) continue;
    if (st.status === "closed" || st.status === "out") return 0;
    const usage = st.usage && typeof st.usage === "object" ? st.usage : null;
    if (!usage) continue;
    const live = [windowLeft(usage.session, now), windowLeft(usage.week, now)].filter((v) => v !== null);
    if (live.length === 0) continue;
    const left = Math.min(...live) * 100;
    if (best === null || left < best) best = left;
  }
  return best;
}

/** The CLI is installed: on PATH, or where Homebrew, npm and the CLIs' own installers put it. */
export function cliInstalled(bin, env, home) {
  const dirs = String((env && env.PATH) || "").split(":").filter(Boolean);
  dirs.push("/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local", "bin"), path.join(home, ".claude", "local"), path.join(home, ".npm-global", "bin"));
  for (const d of dirs) {
    try {
      fs.accessSync(path.join(d, bin), fs.constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

/** This Mac's own CLI login exists (presence only: the Claude Keychain entry is never read). */
export function hostLoginPresent(cli, home) {
  if (cli === "claude") return fileHas(path.join(home, ".claude", ".credentials.json")) || fileHas(path.join(home, ".claude.json"));
  if (cli === "codex") return fileHas(path.join(home, ".codex", "auth.json"));
  return (
    fileHas(path.join(home, ".gemini", "oauth_creds.json")) ||
    dirHas(path.join(home, ".gemini", "antigravity-cli")) ||
    dirHas(path.join(home, ".config", "agy"))
  );
}

/** Per provider { open, usable, pctLeft? }: the seat folders when there are any, else this Mac's own login (1 or 0). */
export function probeSeatCapacity(opts) {
  const o = opts || {};
  const home = o.home || os.homedir();
  const roots = o.roots || [path.join(home, ".moongate", "accounts"), path.join(home, ".neo-runner", "seats")];
  const now = o.now || Date.now();
  const env = o.env || process.env;
  const out = {};
  for (const p of SEAT_PROVIDERS) {
    // Across every root at once, in the order given (Moongate's first by default), so a login in both counts once.
    const dirs = roots.flatMap((r) => seatNamesIn(path.join(r, p.folder)).map((n) => path.join(r, p.folder, n)));
    const counted = countSeatDirs(p.cli, dirs, now);
    if (counted.usable > 0) {
      out[p.cli] = counted;
      continue;
    }
    const ok = p.bins.some((b) => cliInstalled(b, env, home)) && hostLoginPresent(p.cli, home);
    out[p.cli] = ok ? { open: 1, usable: 1 } : { open: 0, usable: 0 };
  }
  return out;
}

// ------------------------------------------------------------------ seat identity (local only)
// Which login a seat folder holds, so two folders signed in to the same account count and rotate as one seat. Read
// from the provider's own files on this Mac and reduced to SHA-256 hashes: no token, email or id is kept, printed,
// logged or sent. A Codex seat is its user (the JWT sub or email) within its workspace (account_id), never the
// workspace alone: seats of one ChatGPT Team workspace share account_id and are different seats.

const IDENTITY_FILE_MAX = 1024 * 1024;

function readSmallText(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size === 0 || st.size > IDENTITY_FILE_MAX) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readSmallJson(file) {
  const text = readSmallText(file);
  if (text === null) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** A JWT's payload claims (base64url, not verified: only used to tell logins apart), or null. */
export function jwtClaims(jwt) {
  if (typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length < 2 || !parts[1] || parts[1].length > 64 * 1024) return null;
  try {
    const v = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const idStr = (v) => (typeof v === "string" ? v.trim() : "");
const idSha = (v) => crypto.createHash("sha256").update(v).digest("hex");
const firstOf = (list, pick) => {
  for (const x of list) {
    const v = x ? idStr(pick(x)) : "";
    if (v) return v;
  }
  return "";
};

function codexIdentityKeys(dir) {
  let text = null;
  for (const rel of [["auth.json"], ["home", ".codex", "auth.json"], ["home", "auth.json"]]) {
    text = readSmallText(path.join(dir, ...rel));
    if (text !== null) break;
  }
  if (text === null) return [];
  let auth = null;
  try {
    auth = JSON.parse(text);
  } catch {}
  const keys = [];
  const t = auth && typeof auth.tokens === "object" && auth.tokens ? auth.tokens : {};
  const idToken = typeof t.id_token === "string" ? t.id_token : t.id_token && typeof t.id_token.raw_jwt === "string" ? t.id_token.raw_jwt : "";
  const claims = [jwtClaims(idToken), jwtClaims(t.access_token)];
  const authClaim = (c) => (c["https://api.openai.com/auth"] && typeof c["https://api.openai.com/auth"] === "object" ? c["https://api.openai.com/auth"] : {});
  const profileClaim = (c) => (c["https://api.openai.com/profile"] && typeof c["https://api.openai.com/profile"] === "object" ? c["https://api.openai.com/profile"] : {});
  const sub = firstOf(claims, (c) => c.sub);
  const email = (firstOf(claims, (c) => c.email) || firstOf(claims, (c) => profileClaim(c).email)).toLowerCase();
  const account = idStr(t.account_id) || firstOf(claims, (c) => authClaim(c).chatgpt_account_id);
  if (sub) keys.push("sub:" + sub + ":" + account);
  if (email) keys.push("email:" + email + ":" + account);
  const tok = idStr(t.refresh_token) || idStr(t.access_token);
  if (tok) keys.push("tok:" + tok);
  if (auth && idStr(auth.OPENAI_API_KEY)) keys.push("key:" + idStr(auth.OPENAI_API_KEY));
  if (keys.length === 0) keys.push("file:" + idSha(text));
  return keys;
}

function emailFromIdentityFile(dir) {
  // Moongate writes <seat>/identity.json { email } for the seats it signs in.
  const j = readSmallJson(path.join(dir, "identity.json"));
  return j ? idStr(j.email).toLowerCase() : "";
}

function claudeIdentityKeys(dir) {
  const keys = [];
  const token = readSmallText(path.join(dir, "token"));
  if (token !== null && idStr(token)) keys.push("tok:" + idStr(token));
  const creds = readSmallJson(path.join(dir, ".credentials.json"));
  if (creds) {
    const o = creds.claudeAiOauth && typeof creds.claudeAiOauth === "object" ? creds.claudeAiOauth : {};
    const acct = firstOf([o, creds], (x) => x.accountUuid) || firstOf([o, creds], (x) => x.sub);
    const email = firstOf([o, creds], (x) => x.email || x.emailAddress).toLowerCase();
    if (acct) keys.push("acct:" + acct);
    if (email) keys.push("email:" + email);
    const tok = idStr(o.refreshToken) || idStr(o.accessToken);
    if (tok) keys.push("tok:" + tok);
  }
  for (const f of [path.join(dir, ".claude.json"), path.join(dir, "home", ".claude.json")]) {
    const j = readSmallJson(f);
    const a = j && j.oauthAccount && typeof j.oauthAccount === "object" ? j.oauthAccount : null;
    if (!a) continue;
    // accountUuid is the user; the same user in two organizations is two seats.
    const org = idStr(a.organizationUuid);
    if (idStr(a.accountUuid)) keys.push("acct:" + idStr(a.accountUuid) + ":" + org);
    if (idStr(a.emailAddress)) keys.push("email:" + idStr(a.emailAddress).toLowerCase() + ":" + org);
  }
  const email = emailFromIdentityFile(dir);
  if (email) keys.push("email:" + email);
  if (keys.length === 0) {
    const enc = readSmallText(path.join(dir, "token.enc"));
    if (enc !== null) keys.push("file:" + idSha(enc));
  }
  return keys;
}

function geminiIdentityKeys(dir) {
  const keys = [];
  const gem = path.join(dir, "home", ".gemini");
  const credsText = readSmallText(path.join(gem, "oauth_creds.json"));
  let creds = null;
  try {
    creds = credsText === null ? null : JSON.parse(credsText);
  } catch {}
  if (creds && typeof creds === "object") {
    const c = jwtClaims(creds.id_token);
    if (c && idStr(c.sub)) keys.push("sub:" + idStr(c.sub));
    if (c && idStr(c.email)) keys.push("email:" + idStr(c.email).toLowerCase());
    if (idStr(creds.refresh_token)) keys.push("tok:" + idStr(creds.refresh_token));
  }
  const accounts = readSmallJson(path.join(gem, "google_accounts.json"));
  if (accounts && idStr(accounts.active)) keys.push("email:" + idStr(accounts.active).toLowerCase());
  const email = emailFromIdentityFile(dir);
  if (email) keys.push("email:" + email);
  if (keys.length === 0 && credsText !== null) keys.push("file:" + idSha(credsText));
  return keys;
}

const IDENTITY_READERS = { claude: claudeIdentityKeys, codex: codexIdentityKeys, gemini: geminiIdentityKeys, agy: geminiIdentityKeys };

/**
 * Every identity a seat folder's login is known by (opaque "<cli>:<sha256>" strings), or [] when nothing in it can
 * be read. Two folders sharing any one of them hold the same login.
 */
export function seatIdentities(cli, dir) {
  const read = Object.prototype.hasOwnProperty.call(IDENTITY_READERS, cli) ? IDENTITY_READERS[cli] : null;
  if (!read) return [];
  const name = cli === "agy" ? "gemini" : cli;
  try {
    return [...new Set(read(dir))].map((k) => name + ":" + idSha(name + "\n" + k));
  } catch {
    return [];
  }
}

/** A seat's main identity (an opaque "<cli>:<sha256>"), or null when its login cannot be read. */
export function seatIdentity(cli, dir) {
  const ids = seatIdentities(cli, dir);
  return ids.length ? ids[0] : null;
}

/**
 * Mark the seats that hold the same login as an earlier one. seats: [{ dir }] in canonical order (Moongate's folder
 * first, then label order). A seat sharing any identity with an earlier seat gets dupOf = that earlier (canonical)
 * seat. Returns the canonical seats, each with members = itself and its duplicates. A seat with no readable identity
 * is never folded.
 */
export function foldDuplicateSeats(cli, seats) {
  const owner = new Map();
  const canon = [];
  for (const s of seats) {
    const ids = seatIdentities(cli, s.dir);
    let first = null;
    for (const id of ids) if (owner.has(id)) { first = owner.get(id); break; }
    if (first) {
      s.dupOf = first;
      first.members.push(s);
    } else {
      s.members = [s];
      canon.push(s);
      first = s;
    }
    for (const id of ids) if (!owner.has(id)) owner.set(id, first);
  }
  return canon;
}

/** One login's cooling over every folder holding it: closed or off when any folder says so, until the latest. */
function mergedCooling(dirs, now) {
  const all = dirs.map((d) => seatCooling(d, now));
  let until = null;
  for (const c of all) if (c.until !== null && (until === null || c.until > until)) until = c.until;
  const out = all.some((c) => c.out);
  return { closed: all.some((c) => c.closed), out, until, off: all.some((c) => c.off) };
}

/** Pool seats (credential, no API key) among dirs, folded by login: [{ dir, members, cooling }] in canonical order. */
function seatGroups(cli, dirs, now) {
  const seats = dirs.filter((d) => !fs.existsSync(path.join(d, "key")) && seatHasCredential(cli === "agy" ? "gemini" : cli, d)).map((dir) => ({ dir }));
  return foldDuplicateSeats(cli, seats).map((s) => ({ dir: s.dir, members: s.members.map((m) => m.dir), cooling: mergedCooling(s.members.map((m) => m.dir), now) }));
}

/** The probe at most every 30 s (the heartbeat runs every 3 s). */
function seatCapacity() {
  const now = Date.now();
  if (seatCache && now - seatCache.at < SEAT_CACHE_MS) return seatCache.value;
  let value;
  try {
    value = probeSeatCapacity({ roots: SEAT_ROOTS, now });
  } catch {
    value = undefined;
  }
  seatCache = { at: now, value };
  return value;
}

// ------------------------------------------------------------------ seat management (local only)
// "neo-runner seat add | list | remove". A seat is a folder in ~/.neo-runner/seats/<folder>/<label> holding a login
// made by the provider's own CLI on this Mac. Nothing here talks to Neo: the heartbeat's two counts per provider
// pick a new seat up within 30 s. No command prints a token or any credential file's contents.

const SEAT_ALIASES = { claude: "claude", codex: "codex", gemini: "gemini", agy: "gemini" };

function seatError(message, exitCode) {
  const err = new Refused(message);
  err.exitCode = exitCode;
  return err;
}

/** The provider for "claude", "codex", "gemini" or "agy". */
export function seatProvider(name) {
  const cli = Object.prototype.hasOwnProperty.call(SEAT_ALIASES, String(name).toLowerCase()) ? SEAT_ALIASES[String(name).toLowerCase()] : null;
  if (!cli) throw seatError("pick a provider: claude, codex or gemini (agy works too).", 2);
  return SEAT_PROVIDERS.find((p) => p.cli === cli);
}

/** A seat label: one plain folder name, lowercase, never "default" (Moongate's own login), "." or "..". */
export function seatLabel(raw) {
  const label = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!label || /[\\/]/.test(label) || hasTraversal(label) || !SEAT_NAME_RE.test(label) || label === "default") {
    throw seatError('refused: a seat label is up to 80 lowercase letters, digits and . _ @ + -, starting with a letter or digit, not "default".', 2);
  }
  return label;
}

/** Where seats live: neo-runner's own folder first (the only one it adds to or deletes from), then Moongate's. */
export function seatRootsFor(home) {
  return [
    { root: path.join(home, ".neo-runner", "seats"), source: "~/.neo-runner/seats", owned: true },
    { root: path.join(home, ".moongate", "accounts"), source: "~/.moongate/accounts", owned: false },
  ];
}

function seatNamesIn(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== "default" && SEAT_NAME_RE.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

function formatWhen(ms) {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Every seat on this Mac, per provider: label, source and status. A folder holding the same login as another (Moongate's
 * first) is listed as a duplicate and not counted. Presence, size, state.json and hashed identities only.
 */
export function listSeats(opts) {
  const o = opts || {};
  const home = o.home || os.homedir();
  const now = o.now || Date.now();
  const env = o.env || process.env;
  return SEAT_PROVIDERS.map((p) => {
    const found = [];
    for (const r of seatRootsFor(home)) {
      const base = path.join(r.root, p.folder);
      for (const label of seatNamesIn(base)) found.push({ label, source: r.source, dir: path.join(base, label) });
    }
    const where = new Map(found.map((f) => [f.dir, f]));
    const groups = seatGroups(p.cli, canonicalSeatOrder(home, found.map((f) => f.dir)), now);
    const groupOf = new Map();
    for (const g of groups) for (const m of g.members) groupOf.set(m, g);
    const seats = [];
    for (const f of found) {
      let status;
      let usable = false;
      const g = groupOf.get(f.dir);
      if (fs.existsSync(path.join(f.dir, "key"))) status = "own API key (not shared)";
      else if (!g) status = "no login";
      else if (g.dir !== f.dir) {
        const c = where.get(g.dir);
        status = 'duplicate of "' + c.label + '" (' + c.source + "), not counted";
      } else {
        const c = g.cooling;
        usable = !c.off;
        status = c.off ? "switched off" : !c.closed ? "open" : c.until !== null ? "cooling until " + formatWhen(c.until) : "out of credits";
      }
      seats.push({ label: f.label, source: f.source, status, usable });
    }
    const hostLogin = seats.some((s) => s.usable) ? null : p.bins.some((b) => cliInstalled(b, env, home)) && hostLoginPresent(p.cli, home);
    return { cli: p.cli, seats, hostLogin };
  });
}

/** The table "neo-runner seat list" prints. */
export function seatListText(opts) {
  const groups = listSeats(opts);
  const rows = groups.flatMap((g) => g.seats);
  const w1 = Math.max(5, ...rows.map((s) => s.label.length)) + 2;
  const w2 = Math.max(6, ...rows.map((s) => s.status.length)) + 2;
  const lines = [];
  for (const g of groups) {
    lines.push(g.cli);
    if (g.seats.length) {
      lines.push("  " + "LABEL".padEnd(w1) + "STATUS".padEnd(w2) + "SOURCE");
      for (const s of g.seats) lines.push("  " + s.label.padEnd(w1) + s.status.padEnd(w2) + s.source);
    }
    if (g.hostLogin === true) lines.push("  " + (g.seats.length ? "no usable seat; " : "no seats; ") + "this Mac's own " + g.cli + " login is detected, and Neo counts it as 1 seat.");
    else if (g.hostLogin === false) lines.push("  " + (g.seats.length ? "no usable seat" : "no seats") + ", and no " + g.cli + " login on this Mac. Add one: neo-runner seat add " + g.cli);
    lines.push("");
  }
  lines.push("Seats stay on this Mac. Neo only ever sees two numbers per provider: usable and open.");
  return lines.join("\n");
}

/** Seat folders in canonical order for folding duplicates: Moongate's folder first (the original), then neo-runner's. */
function canonicalSeatOrder(home, dirs) {
  const mg = path.join(home, ".moongate", "accounts") + path.sep;
  return [...dirs.filter((d) => d.startsWith(mg)), ...dirs.filter((d) => !d.startsWith(mg))];
}

/** The seat (other than dir) already holding the same login as dir: { label, source, dir }, or null. */
export function findSeatHoldingSameLogin(provider, dir, home) {
  const p = seatProvider(provider);
  const ids = new Set(seatIdentities(p.cli, dir));
  if (ids.size === 0) return null;
  for (const r of [...seatRootsFor(home)].reverse()) {
    const base = path.join(r.root, p.folder);
    for (const label of seatNamesIn(base)) {
      const other = path.join(base, label);
      if (other === dir || fs.existsSync(path.join(other, "key"))) continue;
      if (seatIdentities(p.cli, other).some((id) => ids.has(id))) return { label, source: r.source, dir: other };
    }
  }
  return null;
}

/** The next free "seat-N" for a provider, checked against both seat folders. */
export function nextSeatLabel(provider, home) {
  const p = seatProvider(provider);
  const taken = (label) => seatRootsFor(home).some((r) => fs.existsSync(path.join(r.root, p.folder, label)));
  for (let n = 1; ; n++) if (!taken("seat-" + n)) return "seat-" + n;
}

/**
 * The sk-ant-oat01- token "claude setup-token" printed, from a terminal recording, or null. A token the terminal
 * wrapped (its line reaches the terminal's width, columns) is joined with the lines after it made only of token
 * characters. Without a known width, only a token shorter than the 108 characters these tokens have is joined.
 */
export function extractClaudeToken(text, columns) {
  const clean = String(text || "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "");
  const lines = clean.split("\n");
  let found = null;
  for (let i = 0; i < lines.length; i++) {
    const m = /sk-ant-oat01-[A-Za-z0-9_-]+/.exec(lines[i]);
    if (!m) continue;
    let tok = m[0];
    const line = lines[i].trimEnd();
    const wrapped = line.endsWith(tok) && (columns > 0 ? line.length >= columns - 1 : tok.length < 108);
    if (wrapped) {
      for (let j = i + 1; j < lines.length && /^[A-Za-z0-9_-]+$/.test(lines[j].trim()); j++) {
        tok += lines[j].trim();
        if (!(columns > 0 && lines[j].trimEnd().length >= columns - 1)) break;
      }
    }
    if (tok.length >= 40 && tok.length <= 400) found = tok;
  }
  return found;
}

/** Run a CLI in this terminal (its browser sign-in opens on this Mac). Ctrl-C stops the CLI, not neo-runner. */
function runInteractive(bin, args, env) {
  return new Promise((resolve, reject) => {
    const ignore = () => {};
    process.on("SIGINT", ignore);
    const child = spawn(bin, args, { stdio: "inherit", env, cwd: os.homedir() });
    child.on("error", (err) => {
      process.off("SIGINT", ignore);
      reject(err);
    });
    child.on("close", (code) => {
      process.off("SIGINT", ignore);
      resolve(typeof code === "number" ? code : 1);
    });
  });
}

function seatEnv(extra) {
  return { ...childEnv(), ...extra };
}

const SEAT_LOGINS = {
  // "claude setup-token" signs in in the browser and prints a long-lived token, the same "token" file Moongate's
  // seats hold. It runs under script(1) so it keeps a real terminal; the recording is read once and deleted.
  async claude(dir, { run, find }) {
    const bin = find("claude");
    if (!bin) throw seatError("the claude CLI is not installed on this Mac. Install Claude Code, then run this again.", 1);
    const rec = path.join(dir, ".setup-token.rec");
    fs.writeFileSync(rec, "", { mode: 0o600 });
    try {
      const code = await run("/usr/bin/script", ["-q", rec, bin, "setup-token"], seatEnv({}));
      let text = "";
      try {
        if (fs.statSync(rec).size <= 4 * 1024 * 1024) text = fs.readFileSync(rec, "utf8");
      } catch {}
      const token = extractClaudeToken(text, process.stdout.columns);
      text = "";
      if (!token) throw seatError("claude setup-token did not finish (exit " + code + "), so no seat was added.", 1);
      fs.writeFileSync(path.join(dir, "token"), token + "\n", { mode: 0o600 });
    } finally {
      fs.rmSync(rec, { force: true });
    }
  },
  // "codex login" with CODEX_HOME set to the seat: the browser sign-in writes <seat>/auth.json.
  async codex(dir, { run, find }) {
    const bin = find("codex");
    if (!bin) throw seatError("the codex CLI is not installed on this Mac. Install Codex, then run this again.", 1);
    const env = seatEnv({ CODEX_HOME: dir });
    const code = await run(bin, ["login", "-c", 'cli_auth_credentials_store="file"'], env);
    if (!fileHas(path.join(dir, "auth.json"))) throw seatError("codex login did not finish (exit " + code + "), so no seat was added.", 1);
  },
  // "agy login" with HOME set to <seat>/home, so the sign-in lands in the seat, not this Mac's own login.
  async gemini(dir, { run, find, warn }) {
    const bin = find("agy");
    if (!bin) throw seatError("the agy CLI is not installed on this Mac. Install it, then run this again.", 1);
    const home = path.join(dir, "home");
    fs.mkdirSync(home, { mode: 0o700 });
    const env = seatEnv({ HOME: home });
    const code = await run(bin, ["login"], env);
    const status = await run(bin, ["login", "--status"], env);
    if (status !== 0) throw seatError("agy login did not finish (exit " + code + "), so no seat was added.", 1);
    if (!seatHasCredential("gemini", dir)) warn("agy says it is signed in, but its login is not inside the seat folder, so Neo may not count this seat.");
  },
};

/**
 * Add a seat: make ~/.neo-runner/seats/<folder>/<label> (mode 700) and run the provider's own sign-in into it. A
 * sign-in that fails or is cancelled leaves nothing behind. opts.run / opts.find stand in for spawning in tests.
 */
export async function addSeat(provider, label, opts) {
  const o = opts || {};
  const home = o.home || os.homedir();
  const p = seatProvider(provider);
  const name = label === undefined || label === null || label === "" ? nextSeatLabel(p.cli, home) : seatLabel(label);
  const roots = seatRootsFor(home);
  for (const r of roots) {
    if (fs.existsSync(path.join(r.root, p.folder, name))) throw seatError("a " + p.cli + ' seat "' + name + '" already exists in ' + r.source + ". Pick another label.", 1);
  }
  const base = path.join(roots[0].root, p.folder);
  const dir = path.join(base, name);
  if (path.dirname(dir) !== base || !inside(base, dir)) throw seatError("refused: that label leaves " + base, 2);
  fs.mkdirSync(roots[0].root, { recursive: true, mode: 0o700 });
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  try {
    await SEAT_LOGINS[p.cli](dir, { run: o.run || runInteractive, find: o.find || which, warn: o.warn || ((m) => console.error("neo-runner: " + m)) });
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  seatCache = null;
  // Signed in to an account this Mac already has a seat for: the new folder goes, nothing is added.
  const same = findSeatHoldingSameLogin(p.cli, dir, home);
  if (same) {
    fs.rmSync(dir, { recursive: true, force: true });
    return { cli: p.cli, label: name, dir, duplicate: { label: same.label, source: same.source } };
  }
  return { cli: p.cli, label: name, dir };
}

/** Remove a seat from ~/.neo-runner/seats. A seat in ~/.moongate/accounts is never deleted, only pointed at. */
export function removeSeat(provider, label, opts) {
  const o = opts || {};
  const home = o.home || os.homedir();
  const p = seatProvider(provider);
  const name = seatLabel(label);
  const [own, legacy] = seatRootsFor(home);
  const base = path.join(own.root, p.folder);
  const dir = path.join(base, name);
  if (path.dirname(dir) !== base || !inside(base, dir)) throw seatError("refused: that label leaves " + base, 2);
  let st = null;
  try {
    st = fs.lstatSync(dir);
  } catch {}
  if (st) {
    // A symlink is unlinked, never followed.
    if (st.isSymbolicLink() || !st.isDirectory()) fs.unlinkSync(dir);
    else fs.rmSync(dir, { recursive: true, force: true });
    seatCache = null;
    return { cli: p.cli, label: name, dir };
  }
  const old = path.join(legacy.root, p.folder, name);
  if (fs.existsSync(old)) {
    throw seatError("the " + p.cli + ' seat "' + name + '" lives in Moongate\'s folder, which neo-runner never deletes. Remove it yourself if you mean to: ' + old, 1);
  }
  throw seatError("no " + p.cli + ' seat "' + name + '" in ' + own.source + ". See: neo-runner seat list", 1);
}

const SEAT_USAGE = [
  "usage: neo-runner seat list",
  "       neo-runner seat add <claude|codex|gemini> [label]",
  "       neo-runner seat remove <claude|codex|gemini> <label>",
].join("\n");

async function seatCmd(argv) {
  const sub = argv[1];
  try {
    if (sub === undefined || sub === "list" || sub === "ls") {
      console.log(seatListText());
    } else if (sub === "add") {
      if (!argv[2]) throw seatError(SEAT_USAGE, 2);
      const p = seatProvider(argv[2]);
      if (argv[3] !== undefined) seatLabel(argv[3]);
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw seatError("seat add signs in through your browser: run it in a terminal on this Mac.", 2);
      console.log("neo-runner: signing in to " + p.cli + " in your browser. Nothing is sent to Neo.");
      const r = await addSeat(argv[2], argv[3]);
      if (r.duplicate) {
        console.log("Already added as \"" + r.duplicate.label + "\" (" + r.duplicate.source + "); no duplicate seat created.");
        return;
      }
      console.log("Added " + r.cli + ' seat "' + r.label + '" locally. Neo picks up the new seat count automatically within 30s (no tokens or emails leave this Mac).');
    } else if (sub === "remove" || sub === "rm") {
      if (!argv[2] || !argv[3]) throw seatError(SEAT_USAGE, 2);
      const r = removeSeat(argv[2], argv[3]);
      console.log("Removed " + r.cli + ' seat "' + r.label + '" from this Mac. The login itself stays valid with ' + r.cli + " until you sign it out there.");
    } else throw seatError(SEAT_USAGE, 2);
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    console.error(err.message.startsWith("usage:") ? err.message : "neo-runner: " + err.message);
    process.exit(err.exitCode || 1);
  }
}

// ------------------------------------------------------------------ seat rotation (local only)
// Which seat a new agent session signs in with. Seats are spread by how many live sessions each already has, then
// least recently picked, so three agents started together land on three seats. The choice and the login it carries
// stay in this process and the session's tmux environment: never logged, never in argv, never sent to Neo (an
// error says only that the seat could not be applied). With no usable seat the session uses this Mac's own login.
// Only seats with a credential the CLI can be pointed at count here: a Claude "token" file (not token.enc or a
// CLAUDE_CONFIG_DIR login), a Codex auth.json, an agy login under <seat>/home.

const SEAT_FOLDER_FOR_CLI = { claude: "claude", codex: "codex", agy: "agy" };
const SEAT_CHECK_CLI = { claude: "claude", codex: "codex", agy: "gemini" };
// Every variable a seat may set. Each one a seat does not set is unset, so a respawn never keeps the last seat.
export const SEAT_ENV_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_HOME", "HOME"];
const SEAT_TOKEN_RE = /^[A-Za-z0-9._-]{20,1000}$/;
// A value written inside tmux single quotes, so never a quote, a backslash or a control character.
const SEAT_VALUE_RE = /^[^'\\\u0000-\u001f\u007f]{1,1024}$/;
const seatPicks = { seq: 0, lastPicked: new Map(), pickedAt: new Map(), bySession: new Map() };

/** The env that points a CLI at one seat folder, or null when the seat has no credential it can use. */
export function seatLaunchEnv(folder, dir) {
  let env = null;
  if (folder === "claude") {
    const file = path.join(dir, "token");
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size > 0 && st.size <= 4096) {
        const token = fs.readFileSync(file, "utf8").trim();
        if (SEAT_TOKEN_RE.test(token)) env = { CLAUDE_CODE_OAUTH_TOKEN: token };
      }
    } catch {}
  } else if (folder === "codex") {
    for (const home of [dir, path.join(dir, "home", ".codex"), path.join(dir, "home")]) {
      if (fileHas(path.join(home, "auth.json"))) {
        env = { CODEX_HOME: home };
        break;
      }
    }
  } else if (folder === "agy") {
    if (seatHasCredential("gemini", dir)) env = { HOME: path.join(dir, "home") };
  }
  if (env && !Object.values(env).every((v) => SEAT_VALUE_RE.test(v))) return null;
  return env;
}

/** Forget the seat a session had (it was killed, or is about to pick again). */
export function releaseLocalSeat(session, state = seatPicks) {
  state.bySession.delete(session);
}

/** Forget the seats of sessions that are no longer alive. */
export function pruneLocalSeats(alive, state = seatPicks) {
  const keep = new Set(alive);
  for (const s of [...state.bySession.keys()]) if (!keep.has(s)) state.bySession.delete(s);
}

/**
 * An open seat for a CLI ("claude", "codex" or "agy") from ~/.neo-runner/seats and ~/.moongate/accounts:
 * { label, env }, or null when there is none (the CLI then uses this Mac's own login). Skips API-key seats,
 * seats with no usable credential, and seats cooling, out of credits or switched off in their state.json (Moongate's
 * semantics). Picks the seat with the fewest live sessions, then the one used longest ago: the later of this process's
 * own pick and the state.json lastUsed (so a restart, or Moongate's own builds, keep the rotation fair). A pick from
 * ~/.neo-runner/seats is written back to its state.json. With opts.session, records the pick for that session.
 * opts.exclude (labels) skips accounts already tried, so a caller can move on after a usage limit.
 */
export function pickLocalSeat(cli, opts) {
  const o = opts || {};
  const folder = Object.prototype.hasOwnProperty.call(SEAT_FOLDER_FOR_CLI, cli) ? SEAT_FOLDER_FOR_CLI[cli] : null;
  if (!folder) return null;
  const home = o.home || os.homedir();
  const now = o.now || Date.now();
  const state = o.state || seatPicks;
  if (o.session) releaseLocalSeat(o.session, state);
  const load = new Map();
  for (const k of state.bySession.values()) load.set(k, (load.get(k) || 0) + 1);
  const found = new Map();
  for (const r of seatRootsFor(home)) {
    const base = path.join(r.root, folder);
    for (const label of seatNamesIn(base)) found.set(path.join(base, label), { label, owned: r.owned });
  }
  // One account is one seat, however many folders hold it: a duplicate never takes a second turn, and the account
  // is skipped when any of its folders says it is cooling, out or off.
  const seats = [];
  const rank = new Map([...found.keys()].map((d, i) => [d, i]));
  const exclude = o.exclude instanceof Set ? o.exclude : new Set(Array.isArray(o.exclude) ? o.exclude : []);
  for (const g of seatGroups(SEAT_CHECK_CLI[cli], canonicalSeatOrder(home, [...found.keys()]), now)) {
    if (g.cooling.closed || g.cooling.off) continue;
    if (exclude.size && g.members.some((d) => exclude.has(found.get(d).label))) continue;
    const usedAt = Math.max(...g.members.map((d) => Math.max(seatLastUsed(d), (state.pickedAt && state.pickedAt.get(d)) || 0)));
    const lastPicked = Math.max(...g.members.map((d) => state.lastPicked.get(d) || 0));
    const busy = g.members.reduce((n, d) => n + (load.get(d) || 0), 0);
    seats.push({ key: g.dir, members: g.members, usedAt, lastPicked, busy, order: rank.get(g.dir) });
  }
  seats.sort(
    (a, b) =>
      a.busy - b.busy ||
      a.usedAt - b.usedAt ||
      a.lastPicked - b.lastPicked ||
      a.order - b.order
  );
  for (const s of seats) {
    // The canonical folder's login, else a duplicate's (say Moongate's holds a CLAUDE_CONFIG_DIR login, ours a token).
    for (const dir of s.members) {
      const env = seatLaunchEnv(folder, dir);
      if (!env) continue;
      const f = found.get(dir);
      state.lastPicked.set(dir, ++state.seq);
      if (!state.pickedAt) state.pickedAt = new Map();
      state.pickedAt.set(dir, now);
      if (f.owned && o.persist !== false) markSeatUsed(dir, now);
      if (o.session) state.bySession.set(o.session, dir);
      return { label: f.label, env };
    }
  }
  return null;
}

/**
 * Put a seat's env on a tmux session (and unset the seat variables it does not set) through a 0600 tmux script that
 * is deleted straight away, so a token is never in a process's argv, a log, or an error that goes back to Neo.
 */
export async function applySeatEnv(name, env, opts) {
  const o = opts || {};
  const run = o.run || tmux;
  const dir = o.dir || path.join(DIR, "tmp");
  const target = "'" + exact(name) + "'";
  const before = Array.isArray(o.before) ? o.before : [];
  const lines = SEAT_ENV_KEYS.map((k) => {
    const v = env && Object.prototype.hasOwnProperty.call(env, k) ? env[k] : undefined;
    if (v === undefined) return "set-environment -u -t " + target + " " + k;
    if (typeof v !== "string" || !SEAT_VALUE_RE.test(v)) throw new Refused("refused: this seat's login could not be applied");
    return "set-environment -t " + target + " " + k + " '" + v + "'";
  });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "seat-" + crypto.randomBytes(6).toString("hex") + ".conf");
  try {
    fs.writeFileSync(file, [...before, ...lines].join("\n") + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    await run(["source-file", file]);
  } catch {
    throw new Error("could not apply this seat's login to the session");
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// ------------------------------------------------------------------ token usage (anonymous numbers only)
// How many tokens this Mac's agents spent per product, so Neo shows real compute for products that run here (the
// CLIs write their transcripts on this Mac, never on Neo's server). Only numbers per product slug ever leave this
// machine: Claude Code's usage counters (input, output, cache read, cache write) and Codex's token_count totals,
// summed. A transcript line is parsed here only to find those counters and its working folder (to tell which
// product it belongs to); no prompt, message, code, file path, email or credential is kept or sent. Transcripts
// untouched for 30 days are skipped, a folder no product owns is never opened, and an unchanged file costs one stat.

export const TOKEN_SCAN_MS = 60000;
const TOKEN_MAX_AGE_MS = 30 * 86400000;
const TOKEN_CHUNK_BYTES = 4 * 1024 * 1024;
const TOKEN_META_MAX_BYTES = 1024 * 1024;
const TOKEN_WEEK_DAYS = 7;
let tokenCache = null;
const tokenFileCache = new Map();

/** The local calendar day of an epoch ms ("2026-12-15"). */
export function dayKeyOf(ms) {
  const d = new Date(ms);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

/** Claude Code's project folder name for a path: every character but a letter, digit or "-" becomes "-". */
export function encodeProjectDir(p) {
  return String(p).replace(/[^a-zA-Z0-9-]/g, "-");
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^()|[\]{}\\$]/g, "\\$&");
}

function realOrSame(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Where each product's agents work on this Mac: ~/NeoWorkspaces/<slug> (every role folder inside), the folder mapped
 * with "neo-runner map" (and anything inside it, Claude Code's own worktrees included), and its sibling worktrees
 * named <repo>-...-wt or <slug>-...-wt beside it.
 */
export function tokenTargets(config, root) {
  const map = config && typeof config.workspaceMap === "object" && config.workspaceMap ? config.workspaceMap : {};
  const slugs = new Set(Object.keys(map).filter((s) => SLUG_RE.test(s)));
  try {
    for (const d of fs.readdirSync(root, { withFileTypes: true })) if (d.isDirectory() && SLUG_RE.test(d.name)) slugs.add(d.name);
  } catch {}
  const out = [];
  for (const slug of slugs) {
    const roots = [...new Set([path.join(root, slug), realOrSame(path.join(root, slug))])];
    const mapped = [];
    const raw = Object.prototype.hasOwnProperty.call(map, slug) ? map[slug] : undefined;
    if (typeof raw === "string" && path.isAbsolute(raw) && !hasTraversal(raw)) {
      for (const m of new Set([path.resolve(raw), realOrSame(path.resolve(raw))])) {
        if (m === "/" || m === os.homedir()) continue;
        const names = [...new Set([path.basename(m), slug])];
        mapped.push({ dir: m, parent: path.dirname(m), sibling: new RegExp("^(?:" + names.map(escapeRe).join("|") + ")-(?:.+-)?wt$") });
      }
    }
    out.push({ slug, roots, mapped });
  }
  return out;
}

/** The product a working folder belongs to (the most specific match wins), or null. */
export function slugForCwd(cwd, targets) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return null;
  const c = path.resolve(cwd);
  let best = null;
  let score = -1;
  const take = (slug, s) => {
    if (s > score) {
      best = slug;
      score = s;
    }
  };
  for (const t of targets) {
    for (const r of t.roots) if (c === r || c.startsWith(r + path.sep)) take(t.slug, r.length);
    for (const m of t.mapped) {
      if (c === m.dir || c.startsWith(m.dir + path.sep)) take(t.slug, m.dir.length);
      else {
        // A sibling worktree (<parent>/<repo>-feature-wt), or a folder inside one.
        const rel = path.relative(m.parent, c);
        const top = rel.split(path.sep)[0];
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && m.sibling.test(top)) take(t.slug, m.parent.length + 1 + top.length);
      }
    }
  }
  return best;
}

/** The product a Claude Code project folder name could belong to (its name is a lossy copy of the path), or null. */
export function slugForProjectFolder(name, targets) {
  let best = null;
  let score = -1;
  const take = (slug, s) => {
    if (s > score) {
      best = slug;
      score = s;
    }
  };
  for (const t of targets) {
    for (const r of t.roots) {
      const e = encodeProjectDir(r);
      if (name === e || name.startsWith(e + "-")) take(t.slug, e.length);
    }
    for (const m of t.mapped) {
      const e = encodeProjectDir(m.dir);
      if (name === e || name.startsWith(e + "-")) take(t.slug, e.length);
      const p = encodeProjectDir(m.parent) + "-";
      if (name.startsWith(p) && m.sibling.test(name.slice(p.length).split("--")[0])) take(t.slug, p.length);
    }
  }
  return best;
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

/** Every Claude Code projects folder on this Mac: the login's own and each seat's. */
export function claudeProjectRoots(home) {
  const out = [path.join(home, ".claude", "projects")];
  for (const base of [path.join(home, ".moongate", "accounts", "claude"), path.join(home, ".neo-runner", "seats", "claude")]) {
    for (const seat of listDirs(base)) out.push(path.join(seat, "projects"), path.join(seat, "home", ".claude", "projects"));
  }
  return out.filter((d) => fs.existsSync(d));
}

/** Every Codex sessions folder on this Mac: the login's own and each seat's home. */
export function codexSessionRoots(home) {
  const out = [path.join(home, ".codex", "sessions")];
  for (const base of [path.join(home, ".moongate", "accounts", "codex"), path.join(home, ".neo-runner", "seats", "codex")]) {
    for (const seat of listDirs(base)) out.push(path.join(seat, "sessions"), path.join(seat, "home", "sessions"), path.join(seat, "home", ".codex", "sessions"));
  }
  return out.filter((d) => fs.existsSync(d));
}

function jsonlIn(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith(".jsonl")).map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

const tokNum = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

function newTokenState(kind, slug) {
  return { kind, slug, mtimeMs: 0, size: 0, offset: 0, cwd: null, cwdChecked: false, skipped: false, byId: new Map(), anon: [], prevTotal: null, prevOut: null, codexUses: [] };
}

/** One Claude Code transcript line: only assistant usage counters (streamed repeats of one reply count once). */
export function feedClaudeTokens(st, line) {
  const hasUsage = line.indexOf('"usage"') >= 0;
  if (!hasUsage && (st.cwd || line.indexOf('"cwd"') < 0)) return;
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return;
  }
  if (!o || typeof o !== "object") return;
  if (!st.cwd && typeof o.cwd === "string") st.cwd = o.cwd;
  const msg = o.message;
  const u = msg && typeof msg === "object" ? msg.usage : null;
  if (o.type !== "assistant" || !u || typeof u !== "object") return;
  const out = tokNum(u.output_tokens);
  const total = tokNum(u.input_tokens) + out + tokNum(u.cache_read_input_tokens) + tokNum(u.cache_creation_input_tokens);
  if (total <= 0) return;
  const at = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
  const use = { total, out, day: Number.isFinite(at) ? dayKeyOf(at) : null };
  const id = typeof msg.id === "string" ? msg.id : null;
  if (!id) {
    st.anon.push(use);
    return;
  }
  const prev = st.byId.get(id);
  // Keep the first-seen day, take the final (fullest) usage.
  if (!prev) st.byId.set(id, use);
  else if (out > prev.out || (out === prev.out && total > prev.total)) st.byId.set(id, { total, out, day: prev.day });
}

/** One Codex rollout line: token_count totals are cumulative per session, so a line adds only its growth. */
export function feedCodexTokens(st, line) {
  if (line.indexOf('"token_count"') < 0) return;
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return;
  }
  const p = o && o.payload;
  if (!p || typeof p !== "object" || p.type !== "token_count" || !p.info || typeof p.info !== "object") return;
  const at = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
  const day = Number.isFinite(at) ? dayKeyOf(at) : null;
  const usageOf = (u) => {
    if (!u || typeof u !== "object") return null;
    const total = typeof u.total_tokens === "number" && Number.isFinite(u.total_tokens) ? Math.max(0, u.total_tokens) : tokNum(u.input_tokens) + tokNum(u.output_tokens);
    return { total, out: tokNum(u.output_tokens) };
  };
  const cum = usageOf(p.info.total_token_usage);
  let add;
  if (cum) {
    add = { total: st.prevTotal === null ? cum.total : cum.total - st.prevTotal, out: st.prevOut === null ? cum.out : cum.out - st.prevOut };
    // A cumulative total never shrinks within a session; if it does (a reset), the new total is new spend.
    if (add.total < 0) add = { total: cum.total, out: cum.out };
    if (add.out < 0) add.out = 0;
    st.prevTotal = cum.total;
    st.prevOut = cum.out;
  } else add = usageOf(p.info.last_token_usage) || { total: 0, out: 0 };
  if (add.total > 0) st.codexUses.push({ total: add.total, out: Math.min(add.out, add.total), day });
}

/** The cwd in a Codex rollout's first line (session_meta), read in small pieces; null until it is fully written. */
function codexCwd(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const chunks = [];
    let pos = 0;
    while (pos < TOKEN_META_MAX_BYTES) {
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) return null;
      const part = buf.subarray(0, n);
      const nl = part.indexOf(0x0a);
      chunks.push(nl >= 0 ? part.subarray(0, nl) : part);
      if (nl >= 0) break;
      pos += n;
    }
    const head = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const cwd = head && head.type === "session_meta" && head.payload && head.payload.cwd;
    return typeof cwd === "string" ? cwd : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Read the complete lines appended since last time, up to the deadline; the rest waits for the next scan. */
function readTokenLines(file, st, size, deadline, feed) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    let carry = Buffer.alloc(0);
    let pos = st.offset;
    while (pos < size) {
      const len = Math.min(TOKEN_CHUNK_BYTES, size - pos);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, pos);
      if (n <= 0) break;
      pos += n;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      const nl = data.lastIndexOf(0x0a);
      if (nl < 0) {
        carry = data;
        continue;
      }
      for (const raw of data.subarray(0, nl).toString("utf8").split("\n")) {
        const l = raw.trim();
        if (l) feed(st, l);
      }
      st.offset += nl + 1;
      carry = Buffer.from(data.subarray(nl + 1));
      if (Date.now() > deadline) return false;
    }
    return true;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Per product slug on this Mac: { totalTokens, outputTokens, todayTokens, rolling7dTokens, updatedAt } over the
 * transcripts of the last 30 days. Numbers only. "complete" is false when the time budget ran out first (a first
 * scan of a busy Mac): the next call carries on from where this one stopped, re-reading nothing.
 */
export function scanTokenUsage(opts) {
  const o = opts || {};
  const home = o.home || os.homedir();
  const now = o.now || Date.now();
  const cache = o.cache || tokenFileCache;
  const deadline = Date.now() + (o.budgetMs || 250);
  const targets = o.targets || tokenTargets(o.config || readConfig(), o.root || WORKSPACES_ROOT);
  const seen = new Set();
  let complete = true;
  const visit = (file, kind, slugHint) => {
    seen.add(file);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return;
    }
    if (now - stat.mtimeMs > TOKEN_MAX_AGE_MS) return;
    let st = cache.get(file);
    const unchanged = st && st.size === stat.size && st.mtimeMs === stat.mtimeMs;
    // A rollout no product owned stays unread until a product claims its folder (a folder mapped later).
    if (unchanged && (st.skipped ? !slugForCwd(st.cwd, targets) : st.offset >= stat.size)) return;
    if (!st || stat.size < st.offset || st.kind !== kind || st.skipped) {
      const prev = st;
      st = newTokenState(kind, slugHint);
      if (prev && prev.kind === kind && prev.cwdChecked) {
        st.cwd = prev.cwd;
        st.cwdChecked = true;
      }
      cache.set(file, st);
    }
    if (!complete || Date.now() > deadline) {
      complete = false;
      return;
    }
    if (kind === "codex") {
      if (!st.cwdChecked) {
        st.cwd = codexCwd(file);
        if (!st.cwd) return; // not fully written yet: look again next time
        st.cwdChecked = true;
      }
      st.slug = slugForCwd(st.cwd, targets);
      if (!st.slug) {
        // Not this Mac's Neo work: never read past its first line.
        st.skipped = true;
        st.size = stat.size;
        st.mtimeMs = stat.mtimeMs;
        return;
      }
    }
    const done = readTokenLines(file, st, stat.size, deadline, kind === "codex" ? feedCodexTokens : feedClaudeTokens);
    if (done) {
      st.size = stat.size;
      st.mtimeMs = stat.mtimeMs;
    } else complete = false;
  };
  for (const projects of o.claudeRoots || claudeProjectRoots(home)) {
    for (const folder of listDirs(projects)) {
      const slug = slugForProjectFolder(path.basename(folder), targets);
      if (!slug) continue; // a folder no product owns is never opened
      for (const f of jsonlIn(folder)) visit(f, "claude", slug);
      for (const sub of listDirs(folder)) for (const f of jsonlIn(path.join(sub, "subagents"))) visit(f, "claude", slug);
    }
  }
  const walk = (dir, depth) => {
    for (const d of listDirs(dir)) if (depth < 4) walk(d, depth + 1);
    for (const f of jsonlIn(dir)) visit(f, "codex", null);
  };
  for (const sessions of o.codexRoots || codexSessionRoots(home)) walk(sessions, 0);
  for (const f of [...cache.keys()]) if (!seen.has(f)) cache.delete(f);

  const today = dayKeyOf(now);
  const week = new Set();
  for (let i = 0; i < TOKEN_WEEK_DAYS; i++) week.add(dayKeyOf(now - i * 86400000));
  const sums = {};
  const add = (slug, u) => {
    const s = sums[slug] || (sums[slug] = { totalTokens: 0, outputTokens: 0, todayTokens: 0, rolling7dTokens: 0 });
    s.totalTokens += u.total;
    s.outputTokens += u.out;
    if (u.day === today) s.todayTokens += u.total;
    if (u.day && week.has(u.day)) s.rolling7dTokens += u.total;
  };
  for (const st of cache.values()) {
    // The working folder decides (a mapping may have changed since the file was read); the folder name only without one.
    const slug = st.cwd ? slugForCwd(st.cwd, targets) : st.kind === "claude" ? st.slug : null;
    if (!slug || st.skipped) continue;
    if (st.kind === "claude") {
      st.byId.forEach((u) => add(slug, u));
      for (const u of st.anon) add(slug, u);
    } else for (const u of st.codexUses) add(slug, u);
  }
  const updatedAt = new Date(now).toISOString();
  const usage = {};
  for (const [slug, s] of Object.entries(sums)) {
    usage[slug] = {
      totalTokens: Math.round(s.totalTokens),
      outputTokens: Math.round(s.outputTokens),
      todayTokens: Math.round(s.todayTokens),
      rolling7dTokens: Math.round(s.rolling7dTokens),
      updatedAt,
    };
  }
  return { usage, complete };
}

/** The synchronous scan, for metrics() only (tests, one-off callers). The runner uses the worker (startTokenWorker). */
function tokenUsage() {
  const now = Date.now();
  if (tokenCache && tokenCache.complete && now - tokenCache.at < TOKEN_SCAN_MS) return tokenCache.value;
  try {
    const r = scanTokenUsage({ now });
    tokenCache = { at: now, value: r.usage, complete: r.complete };
  } catch {
    tokenCache = { at: now, value: tokenCache ? tokenCache.value : undefined, complete: true };
  }
  return tokenCache.value;
}

// ------------------------------------------------------------------ Claude Code status hooks (agent events)
// The same hooks Neo's own spawner writes (packages/daemon/src/services/claudeHooks.ts): UserPromptSubmit -> working,
// Stop -> idle, Notification -> needs_approval, posted to "$STUDIO_DAEMON_URL/api/hooks/agent-event" with the session's
// own STUDIO_SESSION_ID. They go into the worktree's .claude/settings.local.json (local-only, kept out of git through
// the repo's info/exclude, never a tracked .gitignore), merged into whatever the owner already has there.
// Each post carries "Authorization: Bearer <runner token>", read when the hook runs from $HOME/.neo-runner/token, then
// the runner user's real home (a rotated seat, agy or Gemini, runs with its own HOME), else STUDIO_SESSION_TOKEN, so no
// token is ever written into a settings file. The header goes to curl on stdin (-H @-), so the token is never in argv
// where ps would show it.

export const HOOK_ENDPOINT = "/api/hooks/agent-event";
const HOOK_EVENTS = [
  ["UserPromptSubmit", "working"],
  ["Stop", "idle"],
  ["Notification", "needs_approval"],
];
const HOOK_AUTH = "Authorization: Bearer";

/** A public base URL safe to bake into a shell command, without its trailing slash, or "" when it is not one. */
function hookBase(baseUrl) {
  const b = typeof baseUrl === "string" ? baseUrl.trim().replace(/\/+$/, "") : "";
  return /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(b) ? b : "";
}

/** The OS user's real home, single-quoted for the shell, or "" when it is not a plain path safe to bake in. */
function hookRealHome() {
  let h = "";
  try {
    h = os.userInfo().homedir;
  } catch {}
  return typeof h === "string" && /^\/[A-Za-z0-9._@+\/-]*$/.test(h) ? `'${h}'` : "";
}

// With a baseUrl, a missing or loopback STUDIO_DAEMON_URL (a session migrated off a local daemon) posts there instead.
const hookCommand = (status, baseUrl) => {
  const base = hookBase(baseUrl);
  const real = hookRealHome();
  const realTok = real ? `cat ${real}/.neo-runner/token 2>/dev/null || ` : "";
  const url = base ? "$U" : "$STUDIO_DAEMON_URL";
  const pick = base ? `U="$STUDIO_DAEMON_URL"; case "$U" in ''|http://127.0.0.1*|http://localhost*) U='${base}';; esac; ` : "";
  return (
    pick +
    `if [ -n "$STUDIO_SESSION_ID" ] && [ -n "${url}" ]; then ` +
    `TOK="$(cat "$HOME/.neo-runner/token" 2>/dev/null || ${realTok}printf '%s' "$STUDIO_SESSION_TOKEN")"; ` +
    `printf '${HOOK_AUTH} %s\\n' "$TOK" | curl -s --max-time 2 -X POST "${url}${HOOK_ENDPOINT}" -H @- -H 'Content-Type: application/json' ` +
    `-d "{\\"sessionId\\":\\"$STUDIO_SESSION_ID\\",\\"event\\":\\"${status}\\"}" >/dev/null 2>&1 || true; fi`
  );
};

/** { UserPromptSubmit: [...], Stop: [...], Notification: [...] } exactly as Neo writes them (opts.baseUrl: see above). */
export function neoClaudeHooks(opts) {
  const baseUrl = opts && opts.baseUrl;
  return Object.fromEntries(HOOK_EVENTS.map(([event, status]) => [event, [{ matcher: "", hooks: [{ type: "command", command: hookCommand(status, baseUrl) }] }]]));
}

/** Our hook, any version of it, or any other post to the endpoint that sends no token: both get replaced. */
const replaceableHook = (cmd) => typeof cmd === "string" && cmd.includes(HOOK_ENDPOINT) && (!cmd.includes(HOOK_AUTH) || cmd.includes(".neo-runner/token"));

/**
 * hooks with Neo's three in place: for each event the first replaceable hook becomes the current command, later ones
 * are dropped (an entry left with no hooks goes too), and the command is appended only when the event has no post to
 * the endpoint at all. Every other hook and entry is kept as it was, in order.
 */
function mergeNeoHooks(hooks, baseUrl) {
  const out = { ...hooks };
  for (const [event, status] of HOOK_EVENTS) {
    const want = hookCommand(status, baseUrl);
    const entries = Array.isArray(out[event]) ? out[event] : [];
    let wired = false;
    const next = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || !Array.isArray(entry.hooks)) {
        next.push(entry);
        continue;
      }
      const kept = [];
      for (const h of entry.hooks) {
        const cmd = h && h.command;
        if (replaceableHook(cmd)) {
          if (!wired) kept.push({ ...h, command: want });
          wired = true;
        } else {
          if (typeof cmd === "string" && cmd.includes(HOOK_ENDPOINT)) wired = true;
          kept.push(h);
        }
      }
      if (kept.length || !entry.hooks.length) next.push({ ...entry, hooks: kept });
    }
    if (!wired) next.push({ matcher: "", hooks: [{ type: "command", command: want }] });
    out[event] = next;
  }
  return out;
}

function wiresNeoHooks(file) {
  try {
    return fs.readFileSync(file, "utf8").includes(HOOK_ENDPOINT);
  } catch {
    return false;
  }
}

async function gitQuiet(cwd, args) {
  return (await gitAsync(["-C", cwd, ...args], 10000)).stdout;
}

/** Keep rel out of git in this worktree through info/exclude (shared by the repo's worktrees, never committed). */
async function excludeFromGit(worktree, rel, git) {
  try {
    await git(worktree, ["check-ignore", "-q", "--no-index", rel]);
    return false; // already ignored
  } catch {}
  let excludeRel = "";
  try {
    excludeRel = String(await git(worktree, ["rev-parse", "--git-path", "info/exclude"])).trim();
  } catch {
    return false; // not a git checkout
  }
  if (!excludeRel) return false;
  const file = path.resolve(worktree, excludeRel);
  const rule = "/" + rel.split(path.sep).join("/");
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (current.split("\n").some((l) => l.trim() === rule)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, (current === "" || current.endsWith("\n") ? "" : "\n") + "# neo-runner: local Claude Code status hooks\n" + rule + "\n");
  return true;
}

/**
 * Make sure Claude Code in worktreePath reports working / idle / needs_approval to Neo, authenticated. Idempotent, and
 * never throws:
 *  - a committed .claude/settings.json that already posts to the hook endpoint is left alone (two copies would post
 *    every event twice, and a committed file is the owner's to change)
 *  - a settings.local.json git tracks, a symlink, or one that is not a JSON object, is never touched
 *  - otherwise Neo's three hooks are merged into settings.local.json's hooks, keeping every other key and hook; an
 *    older hook of ours, or one posting to the endpoint with no token, is upgraded in place, never duplicated
 * Returns { status: "present" | "installed" | "upgraded" | "skipped", file?, reason? }. opts.git stands in for git in
 * tests; opts.baseUrl (Neo's public URL) is where hooks post when STUDIO_DAEMON_URL is unset or loopback.
 */
export async function ensureClaudeHook(worktreePath, opts) {
  const git = (opts && opts.git) || gitQuiet;
  const baseUrl = opts && opts.baseUrl;
  try {
    if (typeof worktreePath !== "string" || !path.isAbsolute(worktreePath) || !fs.statSync(worktreePath).isDirectory()) {
      return { status: "skipped", reason: "no such folder" };
    }
    const shared = path.join(worktreePath, ".claude", "settings.json");
    if (wiresNeoHooks(shared)) return { status: "present", file: shared };
    const rel = path.join(".claude", "settings.local.json");
    const local = path.join(worktreePath, rel);
    let tracked = false;
    try {
      await git(worktreePath, ["ls-files", "--error-unmatch", rel]);
      tracked = true;
    } catch {}
    if (tracked) return wiresNeoHooks(local) ? { status: "present", file: local } : { status: "skipped", reason: "settings.local.json is tracked by git" };
    let settings = {};
    let existed = false;
    if (fs.existsSync(local)) {
      if (fs.lstatSync(local).isSymbolicLink()) return { status: "skipped", reason: "settings.local.json is a symlink" };
      try {
        settings = JSON.parse(fs.readFileSync(local, "utf8"));
      } catch {
        return { status: "skipped", reason: "settings.local.json is not valid JSON" };
      }
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) return { status: "skipped", reason: "settings.local.json is not a JSON object" };
      existed = true;
    }
    const before = settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks) ? settings.hooks : {};
    const hooks = mergeNeoHooks(before, baseUrl);
    if (existed && JSON.stringify(hooks) === JSON.stringify(settings.hooks)) return { status: "present", file: local };
    const upgraded = existed && JSON.stringify(before).includes(HOOK_ENDPOINT);
    settings.hooks = hooks;
    // The ignore rule first, so the file is never untracked-and-visible to an agent's "git add -A".
    await excludeFromGit(worktreePath, rel, git);
    fs.mkdirSync(path.dirname(local), { recursive: true });
    const tmp = local + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, local);
    return { status: upgraded ? "upgraded" : "installed", file: local };
  } catch (err) {
    return { status: "skipped", reason: String(err && err.message ? err.message : err).slice(0, 200) };
  }
}

// ------------------------------------------------------------------ folder trust (Claude Code and Codex)
// A freshly made worktree is a folder neither CLI has seen, so each would stop on its first-run "do you trust this
// folder?" prompt with nobody at the pane to answer it. Before the pane starts, the folder (and the mapped repo it is a
// worktree of) is marked trusted in the CLI's own config: projects[<dir>].hasTrustDialogAccepted in ~/.claude.json,
// [projects."<dir>"] trust_level = "trusted" in Codex's config.toml. Only that one key is ever added; every other key
// stays as it was, a file that does not parse is never touched, and an explicit trust_level the owner set is kept.

/** Write text to file through a temp file and a rename, keeping the file's mode. */
function writeAtomic(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
  fs.writeFileSync(tmp, text, { encoding: "utf8", mode: mode === undefined ? 0o600 : mode });
  fs.renameSync(tmp, file);
}

/** Mark dirs trusted in one Claude Code .claude.json. Returns "present" | "updated" | "skipped: <why>". */
export function trustClaudeDirs(file, dirs) {
  let data = {};
  let mode;
  let text = null;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return "skipped: not a regular file";
    mode = st.mode & 0o777;
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code !== "ENOENT") return "skipped: " + String(err.message).slice(0, 120);
  }
  if (text !== null && text.trim() !== "") {
    try {
      data = JSON.parse(text);
    } catch {
      return "skipped: not valid JSON";
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return "skipped: not a JSON object";
  }
  if (data.projects !== undefined && (!data.projects || typeof data.projects !== "object" || Array.isArray(data.projects))) return "skipped: projects is not an object";
  const projects = data.projects || {};
  let changed = false;
  for (const d of dirs) {
    const prev = Object.prototype.hasOwnProperty.call(projects, d) ? projects[d] : undefined;
    if (prev && typeof prev === "object" && !Array.isArray(prev)) {
      if (prev.hasTrustDialogAccepted === true) continue;
      prev.hasTrustDialogAccepted = true;
    } else {
      projects[d] = { hasTrustDialogAccepted: true };
    }
    changed = true;
  }
  if (!changed) return "present";
  data.projects = projects;
  writeAtomic(file, JSON.stringify(data, null, 2) + "\n", mode);
  return "updated";
}

const tomlString = (s) => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
const escapeReSrc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Mark dirs trusted in one Codex config.toml, without duplicating a [projects."<dir>"] table that is already there. */
export function trustCodexDirs(file, dirs) {
  let text = "";
  let mode;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return "skipped: not a regular file";
    mode = st.mode & 0o777;
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code !== "ENOENT") return "skipped: " + String(err.message).slice(0, 120);
  }
  let lines = text === "" ? [] : text.split("\n");
  let changed = false;
  for (const d of dirs) {
    // Codex writes [projects."<dir>"]; a hand-written [projects.'<dir>'] is the same table.
    const header = new RegExp("^\\s*\\[\\s*projects\\s*\\.\\s*(?:" + escapeReSrc(tomlString(d)) + "|" + escapeReSrc("'" + d + "'") + ")\\s*\\]\\s*(#.*)?$");
    const at = lines.findIndex((l) => header.test(l));
    if (at === -1) {
      while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
      if (lines.length) lines.push("");
      lines.push("[projects." + tomlString(d) + "]", 'trust_level = "trusted"', "");
      changed = true;
      continue;
    }
    let end = at + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
    if (lines.slice(at + 1, end).some((l) => /^\s*trust_level\s*=/.test(l))) continue; // the owner's own choice stays
    lines.splice(at + 1, 0, 'trust_level = "trusted"');
    changed = true;
  }
  if (!changed) return "present";
  let out = lines.join("\n");
  if (!out.endsWith("\n")) out += "\n";
  writeAtomic(file, out, mode);
  return "updated";
}

/**
 * Pre-trust a spawned worktree (and the repo it is a worktree of) for the CLI about to start in it, so it never stalls
 * on a first-run trust prompt. cli: "claude" | "codex" (anything else is a no-op). opts: repoRoot, home (this Mac's
 * own home), env (the seat env the pane gets: its HOME for Claude, its CODEX_HOME for Codex). Never throws; returns
 * { status: "updated" | "present" | "skipped", files: [{ file, result }] }.
 */
export function preTrustWorktree(cli, cwd, opts) {
  const o = opts || {};
  const files = [];
  try {
    if (cli !== "claude" && cli !== "codex") return { status: "skipped", reason: "no trust prompt for " + cli, files };
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return { status: "skipped", reason: "no folder", files };
    const dirs = [cwd];
    if (typeof o.repoRoot === "string" && path.isAbsolute(o.repoRoot) && o.repoRoot !== cwd) dirs.push(o.repoRoot);
    const home = o.home || os.homedir();
    const env = o.env || {};
    const seatHome = typeof env.HOME === "string" && path.isAbsolute(env.HOME) ? env.HOME : null;
    let targets;
    if (cli === "claude") {
      targets = [...new Set([path.join(home, ".claude.json"), ...(seatHome ? [path.join(seatHome, ".claude.json")] : [])])];
    } else {
      const codexHome = typeof env.CODEX_HOME === "string" && path.isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : path.join(home, ".codex");
      targets = [path.join(codexHome, "config.toml")];
    }
    for (const file of targets) {
      let result;
      try {
        result = cli === "claude" ? trustClaudeDirs(file, dirs) : trustCodexDirs(file, dirs);
      } catch (err) {
        result = "skipped: " + String(err && err.message ? err.message : err).slice(0, 120);
      }
      files.push({ file, result });
    }
    const status = files.some((f) => f.result === "updated") ? "updated" : files.every((f) => f.result === "present") ? "present" : "skipped";
    return { status, files };
  } catch (err) {
    return { status: "skipped", reason: String(err && err.message ? err.message : err).slice(0, 200), files };
  }
}

// ------------------------------------------------------------------ product file sync (.studio/ and company-os/)
// Every 15 s, the few small state files Neo shows for a product (the lead's queue, the company-os docs, and each
// role's waiting-on-founder / review-ready signals) are read from the folders this Mac's agents work in and sent to
// Neo, only when one changed. A fixed list of relative paths, regular files only (never a symlink), 256 KB at most.

export const SYNC_INTERVAL_MS = 15000;
export const SYNC_MAX_BYTES = 256 * 1024;
const SYNC_BATCH_BYTES = 4 * 1024 * 1024;
export const SYNC_BATCH_FILES = 32; // Neo's MAX_SYNC_FILES
export const COMPANY_FILES = [".studio/lead-queue.json", "company-os/ROADMAP.md", "company-os/DECISIONS.md", "company-os/GOALS.md", "company-os/CONTEXT.md", "company-os/SPECS.md"];
export const SIGNAL_FILES = [".studio/waiting-on-founder.json", ".studio/review-ready.json"];
export const MISSING = "MISSING";
const syncSent = new Map();

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

const WORKTREE_CACHE_MS = 60000;
const worktreeCache = new Map(); // repoDir -> { at, list: [{ dir, branch }] }

export function parseWorktreeList(out) {
  const list = [];
  let cur = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { dir: line.slice(9), branch: null };
      list.push(cur);
    } else if (cur && line.startsWith("branch refs/heads/")) cur.branch = line.slice(18);
  }
  return list;
}

const worktreeRefresh = new Map(); // repoDir -> the "git worktree list" in flight

/** Run "git worktree list --porcelain" for repoDir (async) into the cache, unless it is fresh; one run per repo at a time. */
export function refreshRepoWorktrees(repoDir, opts = {}) {
  const hit = worktreeCache.get(repoDir);
  if (!opts.force && hit && Date.now() - hit.at < WORKTREE_CACHE_MS) return Promise.resolve(hit.list);
  if (worktreeRefresh.has(repoDir)) return worktreeRefresh.get(repoDir);
  const run = (async () => {
    let list = [];
    if (fs.existsSync(path.join(repoDir, ".git"))) {
      try {
        list = parseWorktreeList((await gitAsync(["-C", repoDir, "worktree", "list", "--porcelain"], 5000)).stdout);
      } catch {
        list = [];
      }
    }
    worktreeCache.set(repoDir, { at: Date.now(), list });
    return list;
  })().finally(() => worktreeRefresh.delete(repoDir));
  worktreeRefresh.set(repoDir, run);
  return run;
}

/**
 * The git worktrees of a mapped repo ([{ dir, branch }]), from "git worktree list --porcelain", cached for a minute so
 * the 15 s sync never runs git every cycle. [] when it is not a git repo or git fails. Never runs git itself: a stale
 * or missing entry starts an async refresh and this answers with what the cache has (productDirsAsync waits for it).
 * opts.gitWorktrees replaces git.
 */
export function repoWorktrees(repoDir, opts = {}) {
  if (typeof opts.gitWorktrees === "function") return opts.gitWorktrees(repoDir) || [];
  const hit = worktreeCache.get(repoDir);
  if (hit && Date.now() - hit.at < WORKTREE_CACHE_MS) return hit.list;
  void refreshRepoWorktrees(repoDir).catch(() => {});
  return hit ? hit.list : [];
}

/** The role a worktree of a mapped repo belongs to: <slug|repo>-<role>-wt by name, else branch agent/<role>, else null. */
export function worktreeRole(dir, branch, names) {
  const base = path.basename(dir);
  for (const n of names) {
    const prefix = n + "-";
    if (base.startsWith(prefix) && base.endsWith("-wt")) {
      const role = base.slice(prefix.length, -3);
      if (ROLE_RE.test(role)) return role;
    }
  }
  const m = /^agent\/([a-z0-9][a-z0-9_-]{0,40})$/.exec(branch || "");
  return m ? m[1] : null;
}

/**
 * Every product this Mac knows and where its agents work: [{ slug, repoDir, roles: [{ role, dir }] }]. Products are
 * the mapped ones (workspaceMap) and every folder in ~/NeoWorkspaces. Roles are the legacy sibling worktrees beside a
 * mapped repo (<parent>/<slug>-<role>-wt or <parent>/<repo>-<role>-wt), the managed ones (~/NeoWorkspaces/<slug>/<role>),
 * and any other git worktree of the mapped repo whose folder or agent/<role> branch names its role. One folder is
 * listed once. opts.gitWorktrees (tests) replaces "git worktree list".
 */
export function productDirs(config, root, opts = {}) {
  const map = config && typeof config.workspaceMap === "object" && config.workspaceMap ? config.workspaceMap : {};
  const slugs = new Set(Object.keys(map).filter((s) => SLUG_RE.test(s)));
  for (const d of listDirs(root)) if (SLUG_RE.test(path.basename(d))) slugs.add(path.basename(d));
  const out = [];
  for (const slug of [...slugs].sort()) {
    const raw = Object.prototype.hasOwnProperty.call(map, slug) ? map[slug] : undefined;
    let repoDir = null;
    if (typeof raw === "string" && path.isAbsolute(raw) && !hasTraversal(raw) && isDir(raw)) {
      const real = realOrSame(raw);
      if (real !== "/" && real !== os.homedir()) repoDir = real;
    }
    // Unmapped: the product's own clone, whose worktrees all live in <root>/<slug> (so no sibling scan).
    const autoRepo = raw === undefined ? autoRepoDir(slug, root) : null;
    if (autoRepo) repoDir = autoRepo;
    const roles = [];
    const seen = new Set(repoDir ? [repoDir] : []);
    const add = (role, dir) => {
      const real = realOrSame(dir);
      if (seen.has(real)) return;
      seen.add(real);
      roles.push({ role, dir });
    };
    const names = repoDir ? [...new Set([slug, path.basename(repoDir)])] : [slug];
    if (repoDir && !autoRepo) {
      for (const d of listDirs(path.dirname(repoDir))) {
        if (d === repoDir) continue;
        const role = worktreeRole(d, null, names);
        if (role) add(role, d);
      }
    }
    for (const d of listDirs(path.join(root, slug))) {
      const role = path.basename(d);
      if (ROLE_RE.test(role)) add(role, d);
    }
    if (repoDir) {
      const managed = realOrSame(path.join(root, slug));
      for (const wt of repoWorktrees(repoDir, opts)) {
        if (!wt || typeof wt.dir !== "string" || !path.isAbsolute(wt.dir) || !isDir(wt.dir)) continue;
        const real = realOrSame(wt.dir);
        if (seen.has(real)) continue;
        const rel = path.relative(managed, real);
        const role = !rel.startsWith("..") && !path.isAbsolute(rel) && rel && !rel.includes(path.sep) && ROLE_RE.test(rel) ? rel : worktreeRole(real, wt.branch, names);
        if (role) add(role, real);
      }
    }
    out.push({ slug, repoDir, roles });
  }
  return out;
}

/** productDirs with each mapped repo's "git worktree list" brought up to date first, async (the loops use this). */
export async function productDirsAsync(config, root, opts = {}) {
  if (typeof opts.gitWorktrees !== "function") {
    const first = productDirs(config, root, { ...opts, gitWorktrees: () => [] });
    await Promise.all(first.filter((p) => p.repoDir).map((p) => refreshRepoWorktrees(p.repoDir).catch(() => [])));
  }
  return productDirs(config, root, opts);
}

/** A whitelisted file: { content, mtimeMs }, "big" when over the size cap, or null when absent or not a regular file. */
function readSyncFile(dir, rel) {
  const file = path.join(dir, rel);
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!st.isFile()) return null; // a symlink or a folder is never followed
  if (st.size > SYNC_MAX_BYTES) return "big";
  try {
    return { content: fs.readFileSync(file, "utf8"), mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

const sha256 = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

/**
 * The files to send now, given what was sent before (sent: key -> sha256 | MISSING, key = "slug:role:relPath"):
 * [{ key, slug, role, path, content, sha256, mtimeMs }], only those whose content changed. Company files take the
 * newest copy across the main repo and the lead worktree(s). Signal files are read in the main repo (role null) and in
 * every role worktree (role set); one that was sent and is now gone (or whose worktree is gone) goes as content: null.
 */
export function collectSyncFiles(opts) {
  const o = opts || {};
  const sent = o.sent || syncSent;
  const products = o.products || productDirs(o.config || readConfig(), o.root || WORKSPACES_ROOT);
  const found = new Map(); // key -> { slug, role, path, content, mtimeMs } | "big"
  const take = (key, entry) => {
    const prev = found.get(key);
    if (entry === "big") {
      if (!prev) found.set(key, "big");
      return;
    }
    if (!prev || prev === "big" || entry.mtimeMs > prev.mtimeMs) found.set(key, entry);
  };
  for (const p of products) {
    const leads = p.roles.filter((r) => r.role === "lead").map((r) => r.dir);
    for (const rel of COMPANY_FILES) {
      for (const dir of [p.repoDir, ...leads].filter(Boolean)) {
        const f = readSyncFile(dir, rel);
        if (f) take(p.slug + "::" + rel, f === "big" ? f : { slug: p.slug, role: null, path: rel, ...f });
      }
    }
    for (const rel of SIGNAL_FILES) {
      const places = [...(p.repoDir ? [{ role: null, dir: p.repoDir }] : []), ...p.roles];
      for (const { role, dir } of places) {
        const f = readSyncFile(dir, rel);
        if (f) take(p.slug + ":" + (role || "") + ":" + rel, f === "big" ? f : { slug: p.slug, role, path: rel, ...f });
      }
    }
  }
  const out = [];
  for (const [key, f] of found) {
    if (f === "big") continue; // over the cap: neither sent nor taken as deleted
    const hash = sha256(f.content);
    if (sent.get(key) !== hash) out.push({ key, slug: f.slug, role: f.role, path: f.path, content: f.content, sha256: hash, mtimeMs: Math.round(f.mtimeMs) });
  }
  // A signal that was sent and is no longer anywhere: tell Neo it is cleared.
  for (const [key, hash] of sent) {
    if (hash === MISSING || found.has(key)) continue;
    const [slug, role, ...rest] = key.split(":");
    const rel = rest.join(":");
    if (!SIGNAL_FILES.includes(rel)) continue;
    out.push({ key, slug, role: role || null, path: rel, content: null, sha256: MISSING, mtimeMs: null });
  }
  return out;
}

// ------------------------------------------------------------------ review card assets
// A role's .studio/review-ready.json names the screenshots, videos and docs its review card shows. Before the card
// itself goes to Neo, each of those files goes up on its own (POST <base>/api/runners/me/sync-asset), so the card never
// appears with broken images. Only plain relative paths inside the worktree that wrote the card, of an allowed kind,
// regular files (never a symlink out), 15 MB at most. A file goes again only when its SHA-256 changed.

export const ASSET_MAX_BYTES = 15 * 1024 * 1024;
export const ASSET_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm", ".md", ".txt", ".pen"];
const REVIEW_READY = ".studio/review-ready.json";
// studio-team review posts a card straight to Neo and records the files it names here ({ paths: [...] }), so a file
// whose upload failed there (a 502, a timeout) still reaches Neo from this sync, wherever in the worktree it lives.
export const REVIEW_MEDIA = ".studio/review-media.json";
// Never sent, whatever the extension: env files, key folders, and names that say secret, credential or password.
const SECRET_SEGMENT = /^(\.env(\..*)?|\.ssh|\.aws|\.gnupg|\.neo-runner|\.npmrc|\.netrc)$/i;
const SECRET_NAME = /secret|credential|password|private[-_.]?key/i;
const assetSent = new Map(); // "slug:role:relPath" -> sha256 Neo has
const assetHashes = new Map(); // absolute file -> { size, mtimeMs, sha256 }, so an unchanged file is never re-read

/** A plain relative path inside a worktree, of an allowed kind, normalised ("./a.png" -> "a.png"), or null. */
export function safeAssetPath(raw) {
  if (typeof raw !== "string") return null;
  let p = raw.trim();
  if (!p || p.length > 512 || /[\u0000-\u001f\\]/.test(p)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return null; // http:, https:, data:, file: and the like
  if (p.startsWith("/") || p.startsWith("~")) return null;
  while (p.startsWith("./")) p = p.slice(2);
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === ".." || s === ".git" || SECRET_SEGMENT.test(s) || SECRET_NAME.test(s))) return null;
  if (!ASSET_EXTENSIONS.includes(path.extname(p).toLowerCase())) return null;
  return p;
}

/**
 * Every local asset a parsed review-ready.json names, deduped, in order: screenshots, videos, concept screens, docs
 * (doc, docPath, document), the pen file, files. Anywhere in the worktree, not only under .studio/deliverables.
 */
export function extractDeliverableAssets(card) {
  if (!card || typeof card !== "object" || Array.isArray(card)) return [];
  const raw = [];
  const strings = (v) => (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  raw.push(...strings(card.screenshots), ...strings(card.videos));
  const concepts = card.conceptReview && Array.isArray(card.conceptReview.concepts) ? card.conceptReview.concepts : card.concepts;
  if (Array.isArray(concepts)) {
    for (const c of concepts) {
      if (!c || typeof c !== "object" || !Array.isArray(c.screens)) continue;
      for (const s of c.screens) if (s && typeof s === "object" && typeof s.url === "string") raw.push(s.url);
    }
  }
  for (const k of ["doc", "docPath", "document", "penFile", "files"]) raw.push(...strings(card[k]));
  const out = [];
  for (const r of raw) {
    const p = safeAssetPath(r);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/** An asset file on disk: { file, size, sha256 }, or null when absent, not a regular file, outside dir, or too big. */
function readAssetMeta(dir, rel) {
  const file = path.join(dir, rel);
  let st;
  try {
    st = fs.lstatSync(file);
    if (!st.isFile() || st.size > ASSET_MAX_BYTES) return null;
    const real = fs.realpathSync(file);
    if (!inside(fs.realpathSync(dir), real)) return null; // a symlinked folder on the way never leads out
  } catch {
    return null;
  }
  const prev = assetHashes.get(file);
  if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return { file, size: st.size, sha256: prev.sha256 };
  try {
    const buf = fs.readFileSync(file);
    if (buf.length > ASSET_MAX_BYTES) return null;
    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    assetHashes.set(file, { size: st.size, mtimeMs: st.mtimeMs, sha256: hash });
    return { file, size: st.size, sha256: hash };
  } catch {
    return null;
  }
}

export const DELIVERABLES_DIR = ".studio/deliverables";
export const DELIVERABLES_MAX_DEPTH = 3;
export const DELIVERABLES_MAX_FILES = 60;

/**
 * The asset files under <dir>/.studio/deliverables (relative to dir, sorted): allowed kinds only, at most
 * DELIVERABLES_MAX_DEPTH folders deep and DELIVERABLES_MAX_FILES files, never through a symlink (file or folder),
 * never into node_modules or .git. A card written straight to Neo (studio-team review) names files here, so they
 * reach Neo even when no review-ready.json names them.
 */
export function listDeliverableAssets(dir) {
  const out = [];
  const top = path.join(dir, DELIVERABLES_DIR);
  try {
    if (!fs.lstatSync(path.join(dir, ".studio")).isDirectory() || !fs.lstatSync(top).isDirectory()) return out;
  } catch {
    return out;
  }
  const walk = (abs, rel, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (out.length >= DELIVERABLES_MAX_FILES) return;
      if (e.isSymbolicLink()) continue;
      const r = rel + "/" + e.name;
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === ".git" || depth >= DELIVERABLES_MAX_DEPTH) continue;
        walk(path.join(abs, e.name), r, depth + 1);
      } else if (e.isFile()) {
        const safe = safeAssetPath(r);
        if (safe) out.push(safe);
      }
    }
  };
  walk(top, DELIVERABLES_DIR, 1);
  return out;
}

/**
 * The assets to upload now: [{ key, slug, role, path, file, sha256 }] for every review-ready.json present in a product's
 * repo or role worktrees, every path its .studio/review-media.json lists (cards studio-team posted straight to Neo),
 * and every asset file under each one's .studio/deliverables, only those whose SHA-256 differs
 * from what Neo has (sent: key -> sha256). One key ("slug:role:relPath") is listed once.
 */
export function collectReviewAssets(opts) {
  const o = opts || {};
  const sent = o.sent || assetSent;
  const products = o.products || productDirs(o.config || readConfig(), o.root || WORKSPACES_ROOT);
  const out = [];
  const listed = new Set();
  for (const p of products) {
    const places = [...(p.repoDir ? [{ role: null, dir: p.repoDir }] : []), ...p.roles];
    for (const { role, dir } of places) {
      const rels = [];
      const f = readSyncFile(dir, REVIEW_READY);
      if (f && f !== "big") {
        try {
          rels.push(...extractDeliverableAssets(JSON.parse(f.content)));
        } catch {}
      }
      const m = readSyncFile(dir, REVIEW_MEDIA);
      if (m && m !== "big") {
        try {
          rels.push(...extractDeliverableAssets({ files: JSON.parse(m.content).paths }));
        } catch {}
      }
      rels.push(...listDeliverableAssets(dir));
      for (const rel of rels) {
        const key = p.slug + ":" + (role || "") + ":" + rel;
        if (listed.has(key)) continue;
        const meta = readAssetMeta(dir, rel);
        if (!meta) continue;
        listed.add(key);
        if (sent.get(key) !== meta.sha256) out.push({ key, slug: p.slug, role: role || null, path: rel, file: meta.file, size: meta.size, sha256: meta.sha256 });
      }
    }
  }
  return out;
}

// Codes that mean Neo's host itself cannot be reached: every other asset would fail the same way, so the cycle stops.
const ASSET_HOST_DOWN = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
// A timeout only means the host is down when it hits a small file; a big upload timing out is that file's problem.
const ASSET_SMALL_BYTES = 1024 * 1024;
// Statuses worth one clean retry of the same file before moving on to the rest.
const ASSET_RETRY_STATUS = new Set([400, 413, 500, 502, 503, 504]);
const ASSET_BACKOFF_MS = [60000, 120000, 300000];
const ASSET_NET_ABORT_AFTER = 3; // consecutive files failing on the network
const assetBackoff = new Map(); // key -> { sha256, fails, until }: a failing file waits before it is tried again

/** The short reason Neo gave ({ error } or plain text), at most 160 chars, one line, never the token. */
async function assetErrorSnippet(res, token) {
  let text = "";
  try {
    if (res && typeof res.text === "function") text = await res.text();
    else if (res && typeof res.json === "function") text = JSON.stringify(await res.json());
  } catch {
    return "";
  }
  if (typeof text !== "string" || !text) return "";
  let msg = text;
  try {
    const j = JSON.parse(text);
    if (j && typeof j.error === "string") msg = j.error;
    else if (j && j.error) msg = JSON.stringify(j.error);
    else msg = "";
  } catch {}
  msg = msg.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (token) msg = msg.split(token).join("[token]");
  return msg.slice(0, 160);
}

/**
 * Upload the changed review card assets, one POST each, smallest first, so images and docs never wait behind a big
 * video. One file's failure never stops the rest: a network error or a 400/413/5xx is retried once after a short pause,
 * then the file is skipped for this pass and waits 60s, 120s, then 300s before it is tried again (in memory, per key
 * and SHA-256). Only a host that cannot be reached at all (connection refused, no DNS, a small file timing out, or
 * three files in a row failing on the network) or a 404 (Neo does not take assets yet) stops the cycle. Never throws.
 * Returns { sent, failed, status?, reason? }.
 */
async function uploadReviewAssets({ products, base, token, doFetch, sent, once, backoff, sleep, now }) {
  const waits = backoff || assetBackoff;
  const pause = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const clock = now || Date.now;
  let ok = 0;
  let failed = 0;
  let lastStatus;
  let netInARow = 0;
  const assets = collectReviewAssets({ products, sent }).sort((a, b) => (a.size || 0) - (b.size || 0));
  const giveUp = (a) => {
    const prev = waits.get(a.key);
    const fails = prev && prev.sha256 === a.sha256 ? prev.fails + 1 : 1;
    waits.set(a.key, { sha256: a.sha256, fails, until: clock() + ASSET_BACKOFF_MS[Math.min(fails, ASSET_BACKOFF_MS.length) - 1] });
  };
  const where = (a) => a.path + (a.role ? " (" + a.role + ")" : "");
  for (const a of assets) {
    const w = waits.get(a.key);
    if (w && w.sha256 === a.sha256 && clock() < w.until) {
      failed++;
      continue;
    }
    let buf;
    try {
      buf = fs.readFileSync(a.file);
    } catch {
      failed++;
      continue;
    }
    // The file changed between hashing and reading: it goes next cycle with its new hash.
    if (crypto.createHash("sha256").update(buf).digest("hex") !== a.sha256) {
      failed++;
      continue;
    }
    const body = JSON.stringify({ slug: a.slug, role: a.role ?? null, path: a.path, sha256: a.sha256, contentBase64: buf.toString("base64") });
    let done = false;
    let lastNet = null;
    let lastHttp = null;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      if (attempt) await pause(300);
      let res;
      try {
        res = await doFetch(base + "/api/runners/me/sync-asset", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + token },
          body,
          signal: AbortSignal.timeout(120000),
        });
      } catch (err) {
        const code = String((err && err.cause && err.cause.code) || (err && err.code) || (err && err.name) || "");
        lastNet = code || String(err && err.message).slice(0, 80);
        const timedOut = code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "TimeoutError";
        if (ASSET_HOST_DOWN.has(code) || (timedOut && buf.length <= ASSET_SMALL_BYTES)) {
          once("asset-network", "neo-runner: review asset upload could not reach Neo (" + lastNet + "); retrying quietly.");
          return { sent: ok, failed: failed + 1, reason: "network" }; // the host is down: the rest would fail the same way
        }
        continue; // a stream reset on this one file: try it once more
      }
      lastNet = null;
      lastStatus = res.status;
      if (res.ok) {
        done = true;
        break;
      }
      if (res.status === 404) {
        once("asset-404", "neo-runner: Neo does not take review assets yet (404); retrying quietly.");
        return { sent: ok, failed: failed + 1, status: 404 }; // no point posting the rest this cycle
      }
      lastHttp = { status: res.status, error: await assetErrorSnippet(res, token) };
      if (!ASSET_RETRY_STATUS.has(res.status)) break;
    }
    if (done) {
      netInARow = 0;
      waits.delete(a.key);
      sent.set(a.key, a.sha256);
      ok++;
      continue;
    }
    failed++;
    giveUp(a);
    if (lastNet !== null) {
      netInARow++;
      once("asset-net:" + a.key, "neo-runner: review asset " + where(a) + " failed on the network twice (" + lastNet + "); trying the rest, this one again later.");
      if (netInARow >= ASSET_NET_ABORT_AFTER) {
        once("asset-network", "neo-runner: " + netInARow + " review assets in a row could not reach Neo; retrying quietly.");
        return { sent: ok, failed, reason: "network" };
      }
    } else if (lastHttp) {
      netInARow = 0;
      once(
        "asset-http" + lastHttp.status + ":" + a.key,
        "neo-runner: review asset " + where(a) + " answered " + lastHttp.status + (lastHttp.error ? ": " + lastHttp.error : "") + "; trying the rest, this one again later."
      );
    }
  }
  return { sent: ok, failed, status: lastStatus };
}

let syncLogged = null;
const assetLogState = { last: null };
let syncRunning = false;

/**
 * One sync: collect the changed files and POST { files } to <base>/api/runners/me/sync-files with the runner token. The
 * sent-hash cache moves only on a 2xx, so a failure is retried next time. Logs once per kind of failure, never the
 * content. Never throws. Review card assets go first (see uploadReviewAssets), then the files in batches of at most
 * SYNC_BATCH_FILES files and SYNC_BATCH_BYTES bytes. opts: config, root, sent, assetSent, assetBackoff, sleep, now, token, fetch, log, products (tests).
 */
export async function syncProductFiles(opts) {
  const o = opts || {};
  const sent = o.sent || syncSent;
  const log = o.log || ((m) => console.log(m));
  const once = (kind, msg) => {
    if (o.logState ? o.logState.last === kind : syncLogged === kind) return;
    if (o.logState) o.logState.last = kind;
    else syncLogged = kind;
    log(msg);
  };
  try {
    const config = o.config || readConfig();
    const base = typeof config.base === "string" ? config.base.replace(/\/+$/, "") : "";
    const token = o.token !== undefined ? o.token : readToken() || (typeof config.runnerToken === "string" ? config.runnerToken : "");
    if (!base || !token) return { ok: false, sent: 0, reason: "not paired" };
    const products = o.products || (await productDirsAsync(config, o.root || WORKSPACES_ROOT));
    const doFetch = o.fetch || fetch;
    // Review card assets first, so the card's images and videos are on Neo by the time the card is.
    // Assets log on their own "once" slot, so an asset 404 and a good file sync never take turns logging every cycle.
    const assetLog = o.assetLogState || assetLogState;
    const onceAsset = (kind, msg) => {
      if (assetLog.last === kind) return;
      assetLog.last = kind;
      log(msg);
    };
    const assets = await uploadReviewAssets({
      products,
      base,
      token,
      doFetch,
      sent: o.assetSent || assetSent,
      once: onceAsset,
      backoff: o.assetBackoff,
      sleep: o.sleep,
      now: o.now,
    });
    if (!assets.failed) assetLog.last = null;
    const all = collectSyncFiles({ sent, config, products });
    if (!all.length) return { ok: true, sent: 0, ...(assets.sent || assets.failed ? { assets } : {}) };
    // Batches of at most SYNC_BATCH_FILES files and SYNC_BATCH_BYTES bytes, sent one after another.
    const batches = [];
    let cur = [];
    let bytes = 0;
    for (const f of all) {
      const size = f.content === null ? 0 : Buffer.byteLength(f.content, "utf8");
      if (cur.length && (cur.length >= SYNC_BATCH_FILES || bytes + size > SYNC_BATCH_BYTES)) {
        batches.push(cur);
        cur = [];
        bytes = 0;
      }
      cur.push(f);
      bytes += size;
    }
    if (cur.length) batches.push(cur);
    let done = 0;
    let status;
    for (const files of batches) {
      let res;
      try {
        res = await doFetch(base + "/api/runners/me/sync-files", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + token },
          body: JSON.stringify({ files: files.map(({ key, ...f }) => f) }),
          signal: AbortSignal.timeout(15000),
        });
      } catch (err) {
        once("network", "neo-runner: file sync could not reach Neo (" + String(err && err.cause ? err.cause.code || err.message : err && err.message).slice(0, 80) + "); retrying quietly.");
        return { ok: false, sent: done, reason: "network" };
      }
      if (!res.ok) {
        if (res.status === 404) once("404", "neo-runner: Neo does not take file sync yet (404); retrying quietly.");
        else once("http" + res.status, "neo-runner: file sync answered " + res.status + "; retrying quietly.");
        return { ok: false, sent: done, status: res.status };
      }
      // Each batch is marked as it lands, so a later batch that fails is the only one retried.
      for (const f of files) sent.set(f.key, f.sha256);
      done += files.length;
      status = res.status;
    }
    if (o.logState) o.logState.last = null;
    else syncLogged = null;
    return { ok: true, sent: done, status, ...(assets.sent || assets.failed ? { assets } : {}) };
  } catch (err) {
    once("error", "neo-runner: file sync failed (" + String(err && err.message).slice(0, 80) + "); retrying quietly.");
    return { ok: false, sent: 0, reason: "error" };
  }
}

const uploadLogState = { last: null };
let uploadPullRunning = false;
// Consecutive listing failures (a timeout, Neo down) skip 1, 2, 4... passes of the 15 s loop, at most UPLOAD_BACKOFF_MAX_SKIP
// (about 4 minutes), so a blip costs one quiet log line and no hammering; one good listing resets it.
export const UPLOAD_BACKOFF_MAX_SKIP = 16;
const uploadBackoff = { failures: 0, skip: 0 };

/** Whether this pass of the loop should pull, given the backoff state; counts a skipped pass down. */
export function uploadBackoffAllows(state = uploadBackoff) {
  if (state.skip > 0) {
    state.skip--;
    return false;
  }
  return true;
}

/** Record a pass's result: a failed listing doubles the passes skipped next; anything else resets. */
export function uploadBackoffRecord(r, state = uploadBackoff) {
  if (r && r.ok === false && (r.reason === "list" || r.reason === "error" || (r.status && r.status >= 500))) {
    state.failures++;
    state.skip = Math.min(UPLOAD_BACKOFF_MAX_SKIP, 2 ** (state.failures - 1));
  } else {
    state.failures = 0;
    state.skip = 0;
  }
}

/**
 * One pull of the founder's uploads from Neo into the products this Mac knows (see lib/uploadPull.mjs). Logs once per
 * kind of trouble, never the token. A Neo without the uploads route (404) is a quiet no-op. Never throws.
 * opts: config, root, token, fetch, log, products, logState (tests).
 */
export async function pullFounderUploads(opts) {
  const o = opts || {};
  const state = o.logState || uploadLogState;
  const log = o.log || ((m) => console.log(m));
  try {
    const config = o.config || readConfig();
    const base = typeof config.base === "string" ? config.base.replace(/\/+$/, "") : "";
    const token = o.token !== undefined ? o.token : readToken() || (typeof config.runnerToken === "string" ? config.runnerToken : "");
    if (!base || !token) return { ok: false, pulled: 0, reason: "not paired" };
    const products = o.products || (await productDirsAsync(config, o.root || WORKSPACES_ROOT));
    const r = await pullUploadsOnce({
      products,
      base,
      token,
      fetch: o.fetch,
      log: (kind, msg) => {
        if (state.last === kind) return;
        state.last = kind;
        log(msg);
      },
    });
    if (r.ok && !r.failed) state.last = null;
    return r;
  } catch (err) {
    if (state.last !== "error") {
      state.last = "error";
      log("neo-runner: founder upload pull failed (" + String(err && err.message).slice(0, 80) + "); retrying quietly.");
    }
    return { ok: false, pulled: 0, reason: "error" };
  }
}

/** The sync every 15 s, one at a time, off the heartbeat's path. Founder uploads pull on their own lane beside it. */
function startFileSync() {
  const tick = async () => {
    if (!uploadPullRunning && uploadBackoffAllows()) {
      uploadPullRunning = true;
      void pullFounderUploads()
        .then((r) => uploadBackoffRecord(r))
        .finally(() => {
          uploadPullRunning = false;
        });
    }
    if (syncRunning) return;
    syncRunning = true;
    try {
      await syncProductFiles();
    } finally {
      syncRunning = false;
    }
  };
  setTimeout(() => void tick(), 2000);
  setInterval(() => void tick(), SYNC_INTERVAL_MS);
}

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function pair(argv) {
  const base = String(arg(argv, "--base") || "").replace(/\/+$/, "");
  const code = String(arg(argv, "--code") || "");
  if (!/^https?:\/\/[^\s/]+(?:\/\S*)?$/.test(base) || !code) {
    console.error("usage: neo-runner pair --base <url> --code <pair-code>   (copy both from Neo: Settings, Your hardware)");
    process.exit(2);
  }
  const res = await fetch(base + "/api/hardware/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, info: info() }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.runnerToken) {
    console.error("neo-runner: " + (body.error || "pairing failed (" + res.status + ")."));
    process.exit(1);
  }
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(TOKEN, body.runnerToken + "\n", { mode: 0o600 });
  // A re-pair keeps the folders you mapped.
  const prev = readConfig();
  writeConfig({ base, runnerId: body.runner?.id ?? null, workspaceMap: prev.workspaceMap && typeof prev.workspaceMap === "object" ? prev.workspaceMap : {} });
  console.log("neo-runner: paired as " + (body.runner?.name ?? "this machine") + ".");
}

function readToken() {
  try {
    return fs.readFileSync(TOKEN, "utf8").trim();
  } catch {
    return "";
  }
}

/** The pid of a running "neo-runner run", or null. */
function runningPid() {
  let pid;
  try {
    pid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code !== "EPERM") return null;
  }
  // A pid can be reused by another program after a crash: only count it while it still looks like neo-runner.
  return /neo-runner|runner\.mjs/.test(sh("/bin/ps", ["-p", String(pid), "-o", "command="])) ? pid : null;
}

// ------------------------------------------------------------------ the connection loop
// One outbound WebSocket to Neo, reconnecting with backoff. It is opened the moment run() starts: never behind a
// metrics refresh (0.4.13 waited on the first one, and a slow token scan held the first connect back for up to 54 s).
export const CONNECT_TIMEOUT_MS = 15000;

/** Open the connection and keep it open. Everything but url and token is injectable for tests. */
export function startConnection(o) {
  const { url, token } = o;
  const WS = o.WebSocket || globalThis.WebSocket;
  const connectTimeoutMs = o.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const snapshot = o.metrics || cachedMetrics;
  const makePtys = o.createPtyHost || createPtyHost;
  const onRpc = o.answerRpc || answerRpc;
  const onUnlinked =
    o.onUnlinked ||
    (() => {
      console.log("neo-runner: this machine was unlinked in Neo. Stopping.");
      process.exit(0);
    });
  let backoff = 1000;
  const connect = () => {
    let timer = null;
    let done = false;
    let connectTimer = null;
    const ws = new WS(url, { headers: { Authorization: "Bearer " + token } });
    const watchdog = createAckWatchdog();
    const send = (msg) => {
      if (!done && ws.readyState === 1) ws.send(JSON.stringify(msg));
    };
    const ptys = makePtys(send);
    // One teardown per socket, whichever comes first: the close event, or the watchdog giving up on a dead socket
    // whose close handshake may never finish.
    const teardown = () => {
      if (done) return false;
      done = true;
      if (timer) clearInterval(timer);
      if (connectTimer) clearTimeout(connectTimer);
      ptys.closeAll();
      return true;
    };
    const reconnect = (delay) => {
      if (teardown()) setTimeout(connect, delay);
    };
    // A TLS or tunnel handshake that hangs leaves the socket CONNECTING with no open, error or close, ever: give up on
    // it after connectTimeoutMs and try again with the same backoff as a close.
    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (done || ws.readyState !== 0) return;
      console.log("neo-runner: connect timed out after " + connectTimeoutMs + "ms; reconnecting in " + backoff + "ms");
      try {
        ws.close();
      } catch {}
      reconnect(backoff);
      backoff = Math.min(backoff * 2, 60000);
    }, connectTimeoutMs);
    ws.addEventListener("open", () => {
      if (done) return;
      if (connectTimer) clearTimeout(connectTimer);
      connectTimer = null;
      backoff = 1000;
      watchdog.seen(null);
      send({ type: "hello", metrics: snapshot(), protocol: PROTOCOL, version: VERSION, capabilities: capabilities() });
      timer = setInterval(() => {
        if (watchdog.expired()) {
          console.log("neo-runner: heartbeat ack timed out; reconnecting");
          try {
            ws.close();
          } catch {}
          reconnect(1000);
          return;
        }
        send({ type: "heartbeat", metrics: snapshot() });
      }, 3000);
    });
    ws.addEventListener("message", (ev) => {
      if (done) return;
      let m;
      try {
        m = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"));
      } catch {
        watchdog.seen(null);
        return;
      }
      watchdog.seen(m && typeof m === "object" ? m.type : null);
      if (!m || typeof m !== "object") return;
      if (m.type === "rpc_req") void onRpc(m, send);
      else if (typeof m.type === "string" && m.type.startsWith("pty_")) ptys.handle(m);
    });
    ws.addEventListener("close", (ev) => {
      if (ev.code === 4003) {
        teardown();
        onUnlinked();
        return;
      }
      if (done) return;
      console.log("neo-runner: connection closed (code " + ev.code + "); reconnecting in " + backoff + "ms");
      reconnect(backoff);
      backoff = Math.min(backoff * 2, 60000);
    });
    ws.addEventListener("error", () => {});
  };
  connect();
}

function run() {
  const { base } = readConfig();
  const token = readToken();
  if (typeof base !== "string" || !base || !token) {
    // Exit 0 so a service manager that restarts on failure does not loop on an unpaired Mac.
    console.error("neo-runner: this Mac is not paired yet. Run: neo-runner pair --base <url> --code <pair-code>, then start it again.");
    process.exit(0);
  }
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(PID_FILE, process.pid + "\n", { mode: 0o600 });
  const dropPid = () => {
    try {
      if (fs.readFileSync(PID_FILE, "utf8").trim() === String(process.pid)) fs.rmSync(PID_FILE, { force: true });
    } catch {}
  };
  process.on("exit", dropPid);
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(0));
  console.log("neo-runner " + VERSION + ": connecting to " + base);
  const url = String(base).replace(/^http/, "ws") + "/ws/runner";
  // Connect at once, never behind a refresh. The loop's first refresh (vm_stat async, then the seat probe) usually
  // lands before the handshake does; if not, the hello carries the cheap fields and the next beat the rest.
  startMetricsLoop();
  startConnection({ url, token });
  startFileSync();
  startTmuxSocketGuard();
}

function mapCmd(argv) {
  const slug = argv[1];
  const dir = argv[2];
  const config = readConfig();
  const map = config.workspaceMap && typeof config.workspaceMap === "object" ? config.workspaceMap : {};
  if (!slug) {
    const entries = Object.entries(map);
    if (!entries.length) console.log("neo-runner: no folders mapped. New products work in " + WORKSPACES_ROOT + ".");
    for (const [s, d] of entries) console.log(s + " -> " + d);
    return;
  }
  if (!SLUG_RE.test(slug) || !dir) {
    console.error("usage: neo-runner map <product-slug> <folder>   (the slug is the product's name in its Neo link)");
    process.exit(2);
  }
  if (hasTraversal(dir)) {
    console.error("neo-runner: give the folder's full path, without '..'.");
    process.exit(2);
  }
  let real;
  try {
    real = fs.realpathSync(path.resolve(dir));
  } catch {
    console.error("neo-runner: " + dir + " does not exist.");
    process.exit(1);
  }
  if (!fs.statSync(real).isDirectory() || real === "/" || real === os.homedir()) {
    console.error("neo-runner: map a project folder (not a file, / or your home folder).");
    process.exit(1);
  }
  writeConfig({ ...config, workspaceMap: { ...map, [slug]: real } });
  console.log("neo-runner: " + slug + " now works in " + real + (fs.existsSync(path.join(real, ".git")) ? " (each agent gets its own git worktree of it under " + path.join(WORKSPACES_ROOT, slug) + ")." : "."));
}

function unmapCmd(argv) {
  const slug = argv[1];
  const config = readConfig();
  const map = config.workspaceMap && typeof config.workspaceMap === "object" ? { ...config.workspaceMap } : {};
  if (!slug || !(slug in map)) {
    console.error("neo-runner: " + (slug ? slug + " is not mapped." : "usage: neo-runner unmap <product-slug>"));
    process.exit(slug ? 1 : 2);
  }
  delete map[slug];
  writeConfig({ ...config, workspaceMap: map });
  console.log("neo-runner: " + slug + " is unmapped. New agents work in " + path.join(WORKSPACES_ROOT, slug) + ".");
}


/** What this Mac is set up as. Never prints the token, only whether it is there. */
export function statusText() {
  const config = readConfig();
  const map = config.workspaceMap && typeof config.workspaceMap === "object" ? config.workspaceMap : {};
  const pid = runningPid();
  const lines = [
    "neo-runner " + VERSION + " (protocol " + PROTOCOL + ")",
    "paired with: " + (typeof config.base === "string" && config.base ? config.base : "not paired"),
    "runner id:   " + (config.runnerId ?? "none"),
    "token:       " + (readToken() ? "present (" + TOKEN + ")" : "missing"),
    "process:     " + (pid ? "running (pid " + pid + ")" : "not running"),
    "workspaces:  " + WORKSPACES_ROOT,
  ];
  const entries = Object.entries(map);
  lines.push("mapped:      " + (entries.length ? "" : "none"));
  for (const [s, d] of entries) lines.push("  " + s + " -> " + d);
  return lines.join("\n");
}

export const HELP = [
  "neo-runner " + VERSION + ": connect this Mac to Neo so your AI crew runs on your own hardware.",
  "",
  "usage:",
  "  neo-runner pair --base <url> --code <pair-code>   pair this Mac once (the code comes from Neo)",
  "  neo-runner run                                    stay connected (brew services start neo-runner runs this)",
  "  neo-runner map [<product-slug> <folder>]          list mapped folders, or work in a folder you already have",
  "  neo-runner unmap <product-slug>                   go back to ~/NeoWorkspaces/<product-slug>",
  "  neo-runner status                                 version, pairing, mapped folders, whether it is running",
  "  neo-runner seat list                              every seat on this Mac, per provider, and whether it is open",
  "  neo-runner seat add <provider> [label]            sign a new seat in through your browser (default label seat-N)",
  "  neo-runner seat remove <provider> <label>         delete a seat from ~/.neo-runner/seats",
  "                                                    <provider> is claude, codex or gemini (agy works too)",
  "  neo-runner --version                              print the version",
  "  neo-runner --help                                 print this help",
  "",
  "Seats stay on this Mac: Neo only ever sees how many are usable and open, never a token or an email.",
  "Updates are manual only: brew upgrade neo-runner",
].join("\n");

/** The command line. argv is everything after "neo-runner". */
export async function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  if (cmd === "pair") await pair(argv);
  else if (cmd === "run") run();
  else if (cmd === "map") mapCmd(argv);
  else if (cmd === "unmap") unmapCmd(argv);
  else if (cmd === "status") console.log(statusText());
  else if (cmd === "seat" || cmd === "seats") await seatCmd(argv);
  else if (cmd === "--version" || cmd === "-v" || cmd === "version") console.log("neo-runner " + VERSION);
  else if (cmd === "--help" || cmd === "-h" || cmd === "help") console.log(HELP);
  else {
    console.error((cmd ? "neo-runner: unknown command " + JSON.stringify(cmd) + "\n\n" : "") + HELP);
    process.exit(2);
  }
}
