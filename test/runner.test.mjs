import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "neo-runner");
const runner = await import(path.join(ROOT, "lib", "runner.mjs"));

function tmp(name) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neo-runner-" + name + "-")));
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Run the CLI with its own HOME, so nothing touches the real ~/.neo-runner. */
function cli(args, home) {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { ...process.env, HOME: home || tmp("home") } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("--version and -v print the version, which matches package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(runner.VERSION, "0.2.0");
  assert.equal(pkg.version, runner.VERSION);
  for (const flag of ["--version", "-v"]) {
    const r = cli([flag]);
    assert.equal(r.code, 0);
    assert.equal(r.out.trim(), "neo-runner 0.2.0");
  }
});

test("--help lists every command and says updates are manual", () => {
  const r = cli(["--help"]);
  assert.equal(r.code, 0);
  for (const c of ["pair --base", "run", "map", "unmap", "status", "--version", "--help", "brew upgrade neo-runner"]) assert.match(r.out, new RegExp(c.replace(/[-]/g, "\\-")));
});

test("an unknown command exits 2 with the help", () => {
  const r = cli(["frobnicate"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /unknown command/);
  assert.match(r.err, /neo-runner status/);
});

test("status shows the pairing and mapped folders but never the token", () => {
  const home = tmp("status");
  const secret = "neo_rt_" + "f".repeat(48);
  const project = path.join(home, "Projects", "space-game");
  fs.mkdirSync(project, { recursive: true });
  write(path.join(home, ".neo-runner", "token"), secret + "\n");
  write(
    path.join(home, ".neo-runner", "config.json"),
    JSON.stringify({ base: "https://neo.example.com", runnerId: "run_123", workspaceMap: { "space-game": project } }),
  );
  const r = cli(["status"], home);
  assert.equal(r.code, 0);
  assert.match(r.out, /neo-runner 0\.2\.0/);
  assert.match(r.out, /https:\/\/neo\.example\.com/);
  assert.match(r.out, /run_123/);
  assert.match(r.out, /token:\s+present/);
  assert.match(r.out, /process:\s+not running/);
  assert.match(r.out, /space-game -> /);
  assert.ok(!r.out.includes(secret) && !r.err.includes(secret), "status printed the token");
  assert.ok(!r.out.includes("f".repeat(16)), "status printed part of the token");
});

test("status on an unpaired Mac says so", () => {
  const r = cli(["status"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /not paired/);
  assert.match(r.out, /token:\s+missing/);
});

test("run on an unpaired Mac exits 0 with a hint, so a service does not restart-loop", () => {
  const r = cli(["run"]);
  assert.equal(r.code, 0);
  assert.match(r.err, /not paired/);
});

test("pair refuses a missing or non-http base before any network call", () => {
  assert.equal(cli(["pair", "--code", "neo_pair_0123456789abcdef"]).code, 2);
  assert.equal(cli(["pair", "--base", "file:///etc", "--code", "x"]).code, 2);
  assert.equal(cli(["pair", "--base", "https://neo.example.com"]).code, 2);
});

test("map and unmap round-trip through config.json", () => {
  const home = tmp("map");
  const project = path.join(home, "work", "my-app");
  fs.mkdirSync(project, { recursive: true });
  let r = cli(["map", "my-app", project], home);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".neo-runner", "config.json"), "utf8")).workspaceMap["my-app"], project);
  r = cli(["map"], home);
  assert.match(r.out, /my-app -> /);
  assert.equal(cli(["map", "my-app", home], home).code, 1, "home folder must be refused");
  assert.equal(cli(["map", "my-app", project + "/../my-app"], home).code, 2, "'..' must be refused");
  r = cli(["unmap", "my-app"], home);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, ".neo-runner", "config.json"), "utf8")).workspaceMap, {});
  assert.equal(cli(["unmap", "my-app"], home).code, 1);
});

test("seat capacity is two integers per provider, with no names, emails or tokens", () => {
  const home = tmp("seats");
  const root = path.join(home, ".neo-runner", "seats");
  const email = "someone@example.com";
  const seatToken = "sk-ant-oat01-SECRETSECRETSECRET";
  // Claude: two usable seats (one closed until tomorrow), one API-key seat, one with no login, one "default".
  write(path.join(root, "claude", email, "token"), seatToken);
  write(path.join(root, "claude", "seat-b", "token.enc"), "x");
  write(path.join(root, "claude", "seat-b", "state.json"), JSON.stringify({ until: Date.now() + 86400000 }));
  write(path.join(root, "claude", "keyed", "token"), "x");
  write(path.join(root, "claude", "keyed", "key"), "sk-ant-api-SECRET");
  fs.mkdirSync(path.join(root, "claude", "empty"), { recursive: true });
  write(path.join(root, "claude", "default", "token"), "x");
  // Codex: one seat out of credits.
  write(path.join(root, "codex", "work", "home", "auth.json"), "{}");
  write(path.join(root, "codex", "work", "state.json"), JSON.stringify({ out: true }));

  const caps = runner.probeSeatCapacity({ home, roots: [root], env: { PATH: "" } });
  assert.deepEqual(Object.keys(caps).sort(), ["claude", "codex", "gemini"]);
  assert.deepEqual(caps.claude, { open: 1, usable: 2 });
  assert.deepEqual(caps.codex, { open: 0, usable: 1 });
  assert.deepEqual(caps.gemini, { open: 0, usable: 0 });
  for (const v of Object.values(caps)) assert.deepEqual(Object.keys(v).sort(), ["open", "usable"]);
  const wire = JSON.stringify(caps);
  for (const leak of [email, seatToken, "seat-b", "keyed", home, "SECRET"]) assert.ok(!wire.includes(leak), "seat capacity leaked " + leak);
});

test("token usage sums numbers per product slug, and never carries prompts, text or paths", () => {
  const home = tmp("tokens");
  const ws = path.join(home, "NeoWorkspaces");
  const mapped = path.join(home, "Projects", "rocket");
  fs.mkdirSync(path.join(ws, "rocket", "builder"), { recursive: true });
  fs.mkdirSync(mapped, { recursive: true });
  const config = { workspaceMap: { rocket: mapped } };
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const prompt = "PRIVATE PROMPT: build my secret game";
  const reply = "PRIVATE REPLY with code";

  // Claude Code: a project folder for the mapped repo, one for an unrelated folder that must never count.
  const claudeRoot = path.join(home, ".claude", "projects");
  const owned = path.join(claudeRoot, runner.encodeProjectDir(mapped));
  const lines = [
    { type: "user", cwd: mapped, message: { role: "user", content: prompt }, timestamp: iso },
    // A streamed reply appears twice with the same id: only the fuller usage counts.
    { type: "assistant", cwd: mapped, timestamp: iso, message: { id: "msg_1", content: reply, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
    { type: "assistant", cwd: mapped, timestamp: iso, message: { id: "msg_1", content: reply, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 } } },
  ];
  write(path.join(owned, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const elsewhere = path.join(home, "Diary");
  write(
    path.join(claudeRoot, runner.encodeProjectDir(elsewhere), "s2.jsonl"),
    JSON.stringify({ type: "assistant", cwd: elsewhere, timestamp: iso, message: { id: "msg_x", usage: { input_tokens: 999999, output_tokens: 1 } } }) + "\n",
  );

  // Codex: a rollout in a NeoWorkspaces role folder with cumulative totals, and one elsewhere.
  const codexRoot = path.join(home, ".codex", "sessions");
  const rollout = [
    { type: "session_meta", payload: { cwd: path.join(ws, "rocket", "builder"), instructions: prompt } },
    { timestamp: iso, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 100, output_tokens: 10 } } } },
    { timestamp: iso, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 250, output_tokens: 30 } } } },
  ];
  write(path.join(codexRoot, "2026", "12", "15", "rollout-a.jsonl"), rollout.map((l) => JSON.stringify(l)).join("\n") + "\n");
  write(
    path.join(codexRoot, "2026", "12", "15", "rollout-b.jsonl"),
    [
      { type: "session_meta", payload: { cwd: elsewhere } },
      { timestamp: iso, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 777777, output_tokens: 1 } } } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n",
  );

  const r = runner.scanTokenUsage({ home, now, config, root: ws, cache: new Map(), budgetMs: 5000 });
  assert.equal(r.complete, true);
  assert.deepEqual(Object.keys(r.usage), ["rocket"]);
  const u = r.usage.rocket;
  // Claude 10 + 20 + 100 + 50 = 180 (output 20); Codex 250 (output 30).
  assert.equal(u.totalTokens, 430);
  assert.equal(u.outputTokens, 50);
  assert.equal(u.todayTokens, 430);
  assert.equal(u.rolling7dTokens, 430);
  assert.deepEqual(Object.keys(u).sort(), ["outputTokens", "rolling7dTokens", "todayTokens", "totalTokens", "updatedAt"]);
  const wire = JSON.stringify(r.usage);
  for (const leak of [prompt, reply, "PRIVATE", home, mapped, "msg_1", "Diary"]) assert.ok(!wire.includes(leak), "token usage leaked " + leak);
});

test("the hello payload carries the version, and no hostname or ComputerName lookup exists", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  assert.match(src, /type: "hello", metrics: metrics\(\), protocol: PROTOCOL, version: VERSION/);
  assert.ok(!/os\.hostname\(/.test(src), "os.hostname() must not be used");
  assert.ok(!/ComputerName|LocalHostName/.test(src), "scutil names must not be read");
});

test("no auto-update path: the runner never downloads or replaces its own code", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  assert.ok(!/runner\.mjs"\s*\)|api\/hardware\/runner/.test(src), "must not fetch runner source");
  assert.ok(!/self-?update|autoUpdate|auto_update/i.test(src));
  const fetches = src.match(/fetch\(/g) || [];
  assert.equal(fetches.length, 1, "only pairing makes an HTTP request");
});

test("the refusal checks still hold", () => {
  assert.throws(() => runner.assertSession("../etc"), runner.Refused);
  assert.equal(runner.assertSession("studio__rocket__builder"), "studio__rocket__builder");
  assert.throws(() => runner.assertKey("C-c"), runner.Refused);
  assert.throws(() => runner.cleanSecretEnv({ PATH: "/tmp" }), runner.Refused);
  assert.throws(() => runner.cliFor({ id: "evil", cmd: "/bin/rm" }), runner.Refused);
});

test("Formula/neo-runner.rb passes ruby -c and pins v0.2.0 with no auto-update hooks", () => {
  const rb = path.join(ROOT, "Formula", "neo-runner.rb");
  assert.match(execFileSync("ruby", ["-c", rb], { encoding: "utf8" }), /Syntax OK/);
  const text = fs.readFileSync(rb, "utf8");
  assert.match(text, /tag: "v0\.2\.0"/);
  assert.match(text, /version "0\.2\.0"/);
  assert.match(text, /depends_on "node"/);
  assert.match(text, /depends_on "tmux"/);
  assert.match(text, /run \[.*opt_bin\/"neo-runner", "run"\]/);
  assert.match(text, /assert_match "0\.2\.0", shell_output\("#\{bin\}\/neo-runner --version"\)/);
});

test("README and docs have no em or en dashes", () => {
  for (const f of ["README.md", "Formula/neo-runner.rb", "lib/runner.mjs"]) {
    const text = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(!/[–—]/.test(text), f + " contains an em or en dash");
  }
});
