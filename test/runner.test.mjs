import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import http from "node:http";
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
  assert.equal(runner.VERSION, "0.4.18");
  assert.equal(pkg.version, runner.VERSION);
  for (const flag of ["--version", "-v"]) {
    const r = cli([flag]);
    assert.equal(r.code, 0);
    assert.equal(r.out.trim(), "neo-runner 0.4.18");
  }
});

test("--help lists every command and says updates are manual", () => {
  const r = cli(["--help"]);
  assert.equal(r.code, 0);
  for (const c of ["pair --base", "run", "map", "unmap", "status", "seat list", "seat add <provider> [label]", "seat remove <provider> <label>", "claude, codex or gemini", "--version", "--help", "brew upgrade neo-runner"]) assert.ok(r.out.includes(c), "help is missing " + c);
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
  assert.match(r.out, /neo-runner 0\.4\.18/);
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

test("seat capacity is two integers per provider (three with pctLeft), with no names, emails or tokens", () => {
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
  assert.deepEqual(caps.claude, { open: 1, usable: 2, pctLeft: 50 });
  assert.deepEqual(caps.codex, { open: 0, usable: 1, pctLeft: 0 });
  assert.deepEqual(caps.gemini, { open: 0, usable: 0 });
  for (const v of Object.values(caps)) for (const [k, n] of Object.entries(v)) assert.ok(["open", "usable", "pctLeft"].includes(k) && Number.isInteger(n), k);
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
  assert.match(src, /type: "hello", metrics: snapshot\(\), protocol: PROTOCOL, version: VERSION, capabilities: capabilities\(\)/);
  assert.match(src, /const snapshot = o\.metrics \|\| cachedMetrics;/);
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

test("Formula/neo-runner.rb passes ruby -c and pins v0.4.18 with no auto-update hooks", () => {
  const rb = path.join(ROOT, "Formula", "neo-runner.rb");
  assert.match(execFileSync("ruby", ["-c", rb], { encoding: "utf8" }), /Syntax OK/);
  const text = fs.readFileSync(rb, "utf8");
  assert.match(text, /tag: "v0\.4\.18"/);
  assert.match(text, /version "0\.4\.18"/);
  assert.match(text, /depends_on "node"/);
  assert.match(text, /depends_on "tmux"/);
  assert.match(text, /run \[.*opt_bin\/"neo-runner", "run"\]/);
  assert.match(text, /assert_match "0\.4\.18", shell_output\("#\{bin\}\/neo-runner --version"\)/);
});

test("README and docs have no em or en dashes", () => {
  for (const f of ["README.md", "Formula/neo-runner.rb", "lib/runner.mjs"]) {
    const text = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(!/[–—]/.test(text), f + " contains an em or en dash");
  }
});

// ------------------------------------------------------------------ seats (0.3.0)

const FAKE_TOKEN = "sk-ant-oat01-" + "A1b2C3d4_-".repeat(9) + "xyzXY";
const mode = (p) => fs.statSync(p).mode & 0o777;

/** Every byte under a folder, to prove a secret is in exactly the files it should be. */
function filesUnder(dir) {
  const out = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) out.push(...filesUnder(p));
    else if (d.isFile()) out.push(p);
  }
  return out;
}

test("probeSeatCapacity counts a Claude token or CLAUDE_CONFIG_DIR login, and Codex auth.json in all three places", () => {
  const home = tmp("probe3");
  const root = path.join(home, ".neo-runner", "seats");
  write(path.join(root, "claude", "tok", "token"), FAKE_TOKEN + "\n");
  write(path.join(root, "claude", "cfg", ".credentials.json"), "{}");
  write(path.join(root, "claude", "cfg2", ".claude.json"), "{}");
  write(path.join(root, "claude", "bare", "notes.txt"), "x");
  write(path.join(root, "codex", "direct", "auth.json"), '{"n":1}');
  write(path.join(root, "codex", "home", "home", "auth.json"), '{"n":2}');
  write(path.join(root, "codex", "dotcodex", "home", ".codex", "auth.json"), '{"n":3}');
  write(path.join(root, "codex", "empty", "auth.json"), "");
  const caps = runner.probeSeatCapacity({ home, roots: [root], env: { PATH: "" } });
  assert.deepEqual(caps.claude, { open: 3, usable: 3 });
  assert.deepEqual(caps.codex, { open: 3, usable: 3 });
  assert.ok(!JSON.stringify(caps).includes("sk-ant"));
});

test("seat list groups by provider with label, status and source, and never prints a secret", () => {
  const home = tmp("seatlist");
  const own = path.join(home, ".neo-runner", "seats");
  const old = path.join(home, ".moongate", "accounts");
  write(path.join(own, "claude", "seat-1", "token"), FAKE_TOKEN + "\n");
  write(path.join(own, "claude", "seat-2", "token"), FAKE_TOKEN.replace("xyzXY", "xyzX2") + "\n");
  write(path.join(own, "claude", "seat-2", "state.json"), JSON.stringify({ resetsAt: new Date(Date.now() + 3600000).toISOString() }));
  write(path.join(old, "claude", "someone@example.com", "token"), FAKE_TOKEN.replace("xyzXY", "xyzX3") + "\n");
  write(path.join(old, "claude", "default", "token"), FAKE_TOKEN + "\n");
  write(path.join(own, "codex", "work", "auth.json"), '{"tokens":{"access_token":"CODEX_SECRET_VALUE"}}');
  write(path.join(own, "codex", "work", "state.json"), JSON.stringify({ out: true }));
  const r = cli(["seat", "list"], home);
  assert.equal(r.code, 0, r.err);
  const out = r.out;
  assert.ok(out.indexOf("claude") < out.indexOf("codex") && out.indexOf("codex") < out.indexOf("gemini"));
  assert.match(out, /seat-1\s+open\s+~\/\.neo-runner\/seats/);
  assert.match(out, /seat-2\s+cooling until .+~\/\.neo-runner\/seats/);
  assert.match(out, /someone@example\.com\s+open\s+~\/\.moongate\/accounts/);
  assert.match(out, /work\s+out of credits\s+~\/\.neo-runner\/seats/);
  assert.ok(!/\bdefault\b/.test(out), "Moongate's default folder is not a seat");
  assert.match(out, /gemini\n\s+no seats, and no gemini login on this Mac/);
  for (const leak of ["sk-ant", "A1b2C3d4", "CODEX_SECRET_VALUE", "access_token"]) {
    assert.ok(!out.includes(leak) && !r.err.includes(leak), "seat list printed " + leak);
  }
});

test("seat list notes this Mac's own CLI login when a provider has no seats", () => {
  const home = tmp("hostlogin");
  const bin = path.join(home, "bin");
  write(path.join(bin, "codex"), "#!/bin/sh\n");
  fs.chmodSync(path.join(bin, "codex"), 0o755);
  write(path.join(home, ".codex", "auth.json"), "{}");
  const groups = runner.listSeats({ home, env: { PATH: bin } });
  assert.equal(groups.find((g) => g.cli === "codex").hostLogin, true);
  assert.equal(groups.find((g) => g.cli === "claude").hostLogin, false);
  assert.match(runner.seatListText({ home, env: { PATH: bin } }), /codex\n\s+no seats; this Mac's own codex login is detected/);
});

test("seat labels: aliases, auto-picked seat-N across both roots, and traversal refused", () => {
  assert.equal(runner.seatProvider("agy").cli, "gemini");
  assert.equal(runner.seatProvider("Claude").cli, "claude");
  assert.throws(() => runner.seatProvider("openai"), runner.Refused);
  assert.throws(() => runner.seatProvider("__proto__"), runner.Refused);
  for (const bad of ["..", ".", "../x", "a/b", "a\\b", "/etc", ".hidden", "default", "", " ", "x".repeat(81), "a b"]) {
    assert.throws(() => runner.seatLabel(bad), runner.Refused, "label " + JSON.stringify(bad));
  }
  assert.equal(runner.seatLabel(" Work-1 "), "work-1");
  assert.equal(runner.seatLabel("me@example.com"), "me@example.com");
  const home = tmp("labels");
  assert.equal(runner.nextSeatLabel("codex", home), "seat-1");
  fs.mkdirSync(path.join(home, ".moongate", "accounts", "codex", "seat-1"), { recursive: true });
  fs.mkdirSync(path.join(home, ".neo-runner", "seats", "codex", "seat-2"), { recursive: true });
  assert.equal(runner.nextSeatLabel("codex", home), "seat-3");
  assert.equal(runner.nextSeatLabel("gemini", home), "seat-1");
});

test("seat add codex runs codex login with CODEX_HOME=<seat> in a 0700 folder, then counts it", async () => {
  const home = tmp("addcodex");
  fs.mkdirSync(path.join(home, ".moongate", "accounts", "codex", "seat-1"), { recursive: true });
  const calls = [];
  const run = async (bin, args, env) => {
    calls.push({ bin, args, env });
    write(path.join(env.CODEX_HOME, "auth.json"), '{"tokens":{}}');
    return 0;
  };
  const r = await runner.addSeat("codex", undefined, { home, run, find: (n) => "/fake/bin/" + n });
  const dir = path.join(home, ".neo-runner", "seats", "codex", "seat-2");
  assert.deepEqual(r, { cli: "codex", label: "seat-2", dir });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, "/fake/bin/codex");
  assert.equal(calls[0].args[0], "login");
  assert.ok(!calls[0].args.includes("--device-auth"), "browser sign-in, not device code");
  assert.equal(calls[0].env.CODEX_HOME, dir);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.join(home, ".neo-runner", "seats")), 0o700);
  const caps = runner.probeSeatCapacity({ home, env: { PATH: "" } });
  assert.deepEqual(caps.codex, { open: 1, usable: 1 });
});

test("seat add cleans up when the sign-in is cancelled or the CLI is missing", async () => {
  const home = tmp("addfail");
  const base = path.join(home, ".neo-runner", "seats", "codex");
  await assert.rejects(runner.addSeat("codex", "work", { home, run: async () => 130, find: () => "/fake/codex" }), /did not finish/);
  assert.deepEqual(fs.readdirSync(base), []);
  await assert.rejects(runner.addSeat("codex", "work", { home, run: async () => 0, find: () => null }), /not installed/);
  assert.deepEqual(fs.readdirSync(base), []);
  // A thrown spawn error (ENOENT) cleans up too.
  await assert.rejects(runner.addSeat("gemini", "g", { home, run: async () => { throw new Error("spawn ENOENT"); }, find: () => "/fake/agy" }), /ENOENT/);
  assert.deepEqual(fs.readdirSync(path.join(home, ".neo-runner", "seats", "agy")), []);
});

test("seat add refuses traversal and an existing label in either root, and touches nothing", async () => {
  const home = tmp("addbad");
  const run = async () => {
    throw new Error("must not run a login");
  };
  for (const bad of ["../escape", "..", "a/b", "/tmp/x", "default"]) {
    await assert.rejects(runner.addSeat("claude", bad, { home, run, find: () => "/fake" }), runner.Refused);
  }
  assert.ok(!fs.existsSync(path.join(home, ".neo-runner", "seats", "escape")));
  assert.ok(!fs.existsSync(path.join(home, ".neo-runner", "escape")));
  fs.mkdirSync(path.join(home, ".moongate", "accounts", "claude", "taken"), { recursive: true });
  await assert.rejects(runner.addSeat("claude", "taken", { home, run, find: () => "/fake" }), /already exists in ~\/\.moongate\/accounts/);
  assert.ok(!fs.existsSync(path.join(home, ".neo-runner", "seats", "claude", "taken")));
});

test("seat add claude saves the setup-token token to <seat>/token (0600) and deletes the recording", async () => {
  const home = tmp("addclaude");
  let seen;
  const run = async (bin, args) => {
    seen = { bin, args };
    // What script(1) records: colours, carriage returns, and the token wrapped at the terminal's edge.
    const rec = args[1];
    write(rec, "\u001b[?25l\u001b[1mYour OAuth token:\u001b[22m\r\n\r\n" + FAKE_TOKEN.slice(0, 60) + "\r\n" + FAKE_TOKEN.slice(60) + "\r\n\r\nStore this token securely.\r\n");
    return 0;
  };
  const r = await runner.addSeat("claude", "Main", { home, run, find: (n) => "/fake/bin/" + n });
  assert.equal(r.label, "main");
  assert.equal(seen.bin, "/usr/bin/script");
  assert.deepEqual(seen.args.slice(2), ["/fake/bin/claude", "setup-token"]);
  const tokenFile = path.join(r.dir, "token");
  assert.equal(fs.readFileSync(tokenFile, "utf8"), FAKE_TOKEN + "\n");
  assert.equal(mode(tokenFile), 0o600);
  assert.deepEqual(fs.readdirSync(r.dir), ["token"], "the recording must be gone");
  const holders = filesUnder(path.join(home, ".neo-runner")).filter((f) => fs.readFileSync(f, "utf8").includes(FAKE_TOKEN.slice(0, 30)));
  assert.deepEqual(holders, [tokenFile]);
  assert.deepEqual(runner.probeSeatCapacity({ home, env: { PATH: "" } }).claude, { open: 1, usable: 1 });
});

test("seat add claude with no token printed adds nothing", async () => {
  const home = tmp("addclaude2");
  const run = async (bin, args) => {
    write(args[1], "Login cancelled.\r\n");
    return 1;
  };
  await assert.rejects(runner.addSeat("claude", undefined, { home, run, find: () => "/fake/claude" }), /did not finish/);
  assert.deepEqual(fs.readdirSync(path.join(home, ".neo-runner", "seats", "claude")), []);
});

test("seat add claude end to end through the real script(1) and a stand-in claude", { skip: !fs.existsSync("/usr/bin/script") }, async () => {
  const home = tmp("addclaude3");
  const fake = path.join(tmp("fakebin"), "claude");
  write(fake, '#!/bin/sh\n[ "$1" = setup-token ] || exit 3\nprintf "Your OAuth token:\\n\\n%s\\n\\nStore this token securely.\\n" "' + FAKE_TOKEN + '" >/dev/tty 2>/dev/null || printf "%s\\n" "' + FAKE_TOKEN + '"\n');
  fs.chmodSync(fake, 0o755);
  // Quiet the stand-in's output in the test log: run script with stdout to /dev/null, as runInteractive would to a terminal.
  const run = (bin, args, env) =>
    new Promise((resolve) => {
      const c = spawnSync(bin, args, { env, stdio: ["ignore", "ignore", "ignore"] });
      resolve(c.status ?? 1);
    });
  const r = await runner.addSeat("claude", "e2e", { home, run, find: () => fake });
  assert.equal(fs.readFileSync(path.join(r.dir, "token"), "utf8"), FAKE_TOKEN + "\n");
  assert.deepEqual(fs.readdirSync(r.dir), ["token"]);
});

test("seat add gemini runs agy login with HOME=<seat>/home and checks --status", async () => {
  const home = tmp("addgemini");
  const calls = [];
  const run = async (bin, args, env) => {
    calls.push({ bin, args, home: env.HOME });
    if (args.length === 1) write(path.join(env.HOME, ".gemini", "oauth_creds.json"), "{}");
    return 0;
  };
  const r = await runner.addSeat("agy", undefined, { home, run, find: (n) => (n === "agy" ? "/fake/agy" : null) });
  assert.equal(r.cli, "gemini");
  assert.equal(r.dir, path.join(home, ".neo-runner", "seats", "agy", "seat-1"));
  assert.deepEqual(calls.map((c) => c.args), [["login"], ["login", "--status"]]);
  assert.ok(calls.every((c) => c.bin === "/fake/agy" && c.home === path.join(r.dir, "home")));
  assert.equal(mode(path.join(r.dir, "home")), 0o700);
  assert.deepEqual(runner.probeSeatCapacity({ home, env: { PATH: "" } }).gemini, { open: 1, usable: 1 });
  // --status says not signed in: nothing is kept.
  await assert.rejects(runner.addSeat("gemini", "nope", { home, run: async (b, a) => (a.includes("--status") ? 1 : 0), find: () => "/fake/agy" }), /did not finish/);
  assert.ok(!fs.existsSync(path.join(home, ".neo-runner", "seats", "agy", "nope")));
});

test("seat remove deletes only inside ~/.neo-runner/seats, never a Moongate seat or a symlink's target", () => {
  const home = tmp("remove");
  const own = path.join(home, ".neo-runner", "seats");
  const old = path.join(home, ".moongate", "accounts");
  write(path.join(own, "codex", "work", "auth.json"), "{}");
  write(path.join(old, "codex", "legacy", "home", "auth.json"), "{}");
  write(path.join(home, "precious", "keep.txt"), "keep");
  fs.symlinkSync(path.join(home, "precious"), path.join(own, "codex", "linked"));

  assert.deepEqual(runner.removeSeat("codex", "work", { home }), { cli: "codex", label: "work", dir: path.join(own, "codex", "work") });
  assert.ok(!fs.existsSync(path.join(own, "codex", "work")));

  assert.throws(() => runner.removeSeat("codex", "legacy", { home }), (e) => e instanceof runner.Refused && e.message.includes(path.join(old, "codex", "legacy")));
  assert.ok(fs.existsSync(path.join(old, "codex", "legacy", "home", "auth.json")), "a Moongate seat must never be deleted");

  runner.removeSeat("codex", "linked", { home });
  assert.ok(!fs.existsSync(path.join(own, "codex", "linked")));
  assert.equal(fs.readFileSync(path.join(home, "precious", "keep.txt"), "utf8"), "keep");

  for (const bad of ["..", "../../precious", "a/b", "default"]) assert.throws(() => runner.removeSeat("codex", bad, { home }), runner.Refused);
  assert.ok(fs.existsSync(own) && fs.existsSync(path.join(home, "precious")));
  assert.throws(() => runner.removeSeat("codex", "ghost", { home }), /no codex seat "ghost"/);
});

test("seat CLI: usage errors exit 2, a Moongate seat exits 1 with its path, add needs a terminal", () => {
  const home = tmp("seatcli");
  write(path.join(home, ".moongate", "accounts", "agy", "old", "home", ".gemini", "oauth_creds.json"), "{}");
  write(path.join(home, ".neo-runner", "seats", "claude", "seat-1", "token"), FAKE_TOKEN + "\n");
  assert.equal(cli(["seat", "add", "openai"], home).code, 2);
  assert.equal(cli(["seat", "add", "codex", "../x"], home).code, 2);
  assert.equal(cli(["seat", "remove", "codex"], home).code, 2);
  assert.equal(cli(["seat", "frob"], home).code, 2);
  let r = cli(["seat", "add", "codex"], home);
  assert.equal(r.code, 2);
  assert.match(r.err, /run it in a terminal/);
  assert.ok(!fs.existsSync(path.join(home, ".neo-runner", "seats", "codex")), "nothing is made without a terminal");
  r = cli(["seat", "remove", "gemini", "old"], home);
  assert.equal(r.code, 1);
  assert.match(r.err, /never deletes/);
  assert.ok(r.err.includes(path.join(home, ".moongate", "accounts", "agy", "old")));
  assert.ok(fs.existsSync(path.join(home, ".moongate", "accounts", "agy", "old")));
  r = cli(["seat", "remove", "claude", "seat-1"], home);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Removed claude seat "seat-1"/);
  assert.ok(!r.out.includes("sk-ant"));
});

test("extractClaudeToken finds the last printed token, joins a wrapped one, and ignores text after it", () => {
  assert.equal(runner.extractClaudeToken("nothing here"), null);
  assert.equal(runner.extractClaudeToken("token: " + FAKE_TOKEN + "\n\nStore this token"), FAKE_TOKEN);
  assert.equal(runner.extractClaudeToken(FAKE_TOKEN.slice(0, 50) + "\r\n" + FAKE_TOKEN.slice(50) + "\r\n\r\nStore"), FAKE_TOKEN);
  // Wrapped at an 80-column terminal, then text straight after: only the width decides what is joined.
  const at80 = "  " + FAKE_TOKEN.slice(0, 78) + "\r\n" + FAKE_TOKEN.slice(78) + "\r\nStore\r\n";
  assert.equal(runner.extractClaudeToken(at80, 80), FAKE_TOKEN);
  assert.equal(runner.extractClaudeToken(FAKE_TOKEN + "\nStore", 200), FAKE_TOKEN);
  assert.equal(runner.extractClaudeToken("\u001b[2K\u001b[1G" + FAKE_TOKEN + "\u001b[0m\nStore"), FAKE_TOKEN);
  assert.equal(runner.extractClaudeToken("sk-ant-oat01-short\n"), null);
});

test("the seat commands never contact Neo", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  const seatSection = src.slice(src.indexOf("seat management (local only)"), src.indexOf("// ------------------------------------------------------------------ token usage"));
  assert.ok(seatSection.length > 1000);
  assert.ok(!/fetch\(|WebSocket|readToken\(/.test(seatSection));
});

test("README documents the seat commands and keeps updates manual", () => {
  const text = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  for (const c of ["neo-runner seat add", "neo-runner seat list", "neo-runner seat remove", "never updates itself", "brew upgrade neo-runner"]) assert.ok(text.includes(c), c);
});

// ------------------------------------------------------------------ seat rotation (0.3.0)

const freshPicks = () => ({ seq: 0, lastPicked: new Map(), pickedAt: new Map(), bySession: new Map() });
const tokenFor = (n) => "sk-ant-oat01-" + n.repeat(40);

test("pickLocalSeat(claude) reads <seat>/token and spreads sessions across open seats, skipping closed ones", () => {
  const home = tmp("pick-claude");
  const own = path.join(home, ".neo-runner", "seats", "claude");
  const mg = path.join(home, ".moongate", "accounts", "claude");
  write(path.join(own, "a", "token"), tokenFor("a") + "\n");
  write(path.join(own, "b", "token"), "  " + tokenFor("b") + "\n");
  write(path.join(mg, "m", "token"), tokenFor("m"));
  write(path.join(own, "cool", "token"), tokenFor("c"));
  write(path.join(own, "cool", "state.json"), JSON.stringify({ until: Date.now() + 3600000 }));
  write(path.join(mg, "broke", "token"), tokenFor("x"));
  write(path.join(mg, "broke", "state.json"), JSON.stringify({ out: true }));
  write(path.join(own, "keyed", "token"), tokenFor("k"));
  write(path.join(own, "keyed", "key"), "sk-ant-api-SECRET");
  write(path.join(own, "enc", "token.enc"), "x");
  write(path.join(own, "default", "token"), tokenFor("d"));
  const state = freshPicks();
  const pick = (session) => runner.pickLocalSeat("claude", { home, state, session });
  const first = [pick("studio__p__one"), pick("studio__p__two"), pick("studio__p__three")];
  assert.deepEqual(first.map((s) => s.label).sort(), ["a", "b", "m"]);
  for (const s of first) {
    assert.deepEqual(Object.keys(s.env), ["CLAUDE_CODE_OAUTH_TOKEN"]);
    assert.equal(s.env.CLAUDE_CODE_OAUTH_TOKEN, tokenFor(s.label));
  }
  // Every open seat has one session: the fourth goes to the seat picked longest ago.
  assert.equal(pick("studio__p__four").label, first[0].label);
  // A released session frees its seat, so the next pick takes the now least-loaded one.
  runner.releaseLocalSeat("studio__p__two", state);
  assert.equal(pick("studio__p__five").label, first[1].label);
  // A dead session is pruned the same way; a respawn re-picks rather than stacking on its old seat.
  runner.pruneLocalSeats(["studio__p__one", "studio__p__four", "studio__p__five"], state);
  assert.equal(pick("studio__p__one").label, first[2].label);
  // Without a session, picks still rotate by least recently used.
  const bare = freshPicks();
  const seq = [1, 2, 3, 4].map(() => runner.pickLocalSeat("claude", { home, state: bare }).label);
  assert.equal(new Set(seq.slice(0, 3)).size, 3);
  assert.equal(seq[3], seq[0]);
});

test("pickLocalSeat(codex) sets CODEX_HOME to where auth.json lives, in both seat roots", () => {
  const a = tmp("pick-codex-a");
  const direct = path.join(a, ".neo-runner", "seats", "codex", "work");
  write(path.join(direct, "auth.json"), "{}");
  assert.deepEqual(runner.pickLocalSeat("codex", { home: a, state: freshPicks() }), { label: "work", env: { CODEX_HOME: direct } });

  const b = tmp("pick-codex-b");
  const mg = path.join(b, ".moongate", "accounts", "codex", "play");
  write(path.join(mg, "home", ".codex", "auth.json"), "{}");
  assert.deepEqual(runner.pickLocalSeat("codex", { home: b, state: freshPicks() }), { label: "play", env: { CODEX_HOME: path.join(mg, "home", ".codex") } });

  const c = tmp("pick-codex-c");
  write(path.join(c, ".neo-runner", "seats", "codex", "empty", "auth.json"), "");
  write(path.join(c, ".neo-runner", "seats", "codex", "out", "auth.json"), "{}");
  write(path.join(c, ".neo-runner", "seats", "codex", "out", "state.json"), JSON.stringify({ out: true }));
  assert.equal(runner.pickLocalSeat("codex", { home: c, state: freshPicks() }), null);
});

test("pickLocalSeat(agy) sets HOME to <seat>/home", () => {
  const home = tmp("pick-agy");
  const seat = path.join(home, ".neo-runner", "seats", "agy", "g1");
  write(path.join(seat, "home", ".gemini", "oauth_creds.json"), "{}");
  fs.mkdirSync(path.join(home, ".neo-runner", "seats", "agy", "nologin", "home"), { recursive: true });
  assert.deepEqual(runner.pickLocalSeat("agy", { home, state: freshPicks() }), { label: "g1", env: { HOME: path.join(seat, "home") } });
});

test("pickLocalSeat returns null with no seats, and for CLIs that have none", () => {
  const home = tmp("pick-none");
  for (const c of ["claude", "codex", "agy"]) assert.equal(runner.pickLocalSeat(c, { home, state: freshPicks() }), null);
  write(path.join(home, ".neo-runner", "seats", "claude", "a", "token"), tokenFor("a"));
  for (const c of ["gemini", "zsh", "__proto__", "constructor"]) assert.equal(runner.pickLocalSeat(c, { home, state: freshPicks() }), null);
  // A token with characters a token never has is not used.
  const odd = tmp("pick-odd");
  write(path.join(odd, ".neo-runner", "seats", "claude", "a", "token"), "sk-ant-oat01-'; rm -rf ~ #" + "x".repeat(20));
  assert.equal(runner.pickLocalSeat("claude", { home: odd, state: freshPicks() }), null);
});

test("applySeatEnv sets and clears seat variables on a real tmux session, never through argv or an error", { skip: !fs.existsSync("/opt/homebrew/bin/tmux") && !fs.existsSync("/usr/local/bin/tmux") }, async () => {
  const sock = "neo-runner-test-" + process.pid;
  const name = "studio__seat-test__builder";
  const dir = tmp("seat-env");
  const argvSeen = [];
  const run = async (args) => {
    argvSeen.push(args.join(" "));
    return execFileSync("tmux", ["-L", sock, ...args], { encoding: "utf8" });
  };
  const show = () => execFileSync("tmux", ["-L", sock, "show-environment", "-t", "=" + name], { encoding: "utf8" });
  execFileSync("tmux", ["-L", sock, "new-session", "-d", "-s", name, "sleep 60"]);
  try {
    const token = tokenFor("z");
    await runner.applySeatEnv(name, { CLAUDE_CODE_OAUTH_TOKEN: token }, { run, dir });
    assert.match(show(), new RegExp("^CLAUDE_CODE_OAUTH_TOKEN=" + token + "$", "m"));
    await runner.applySeatEnv(name, { HOME: "/tmp/seat home/x" }, { run, dir });
    let env = show();
    assert.ok(!env.includes(token), "the last seat's token must be unset");
    assert.match(env, /^HOME=\/tmp\/seat home\/x$/m);
    await runner.applySeatEnv(name, null, { run, dir });
    env = show();
    for (const k of runner.SEAT_ENV_KEYS) assert.ok(!new RegExp("^" + k + "=", "m").test(env), k + " must be unset");
    assert.ok(argvSeen.every((a) => !a.includes(token)), "a seat token reached argv");
    assert.deepEqual(fs.readdirSync(dir), [], "the tmux script is deleted");
    // A failure never carries the token back (answerRpc sends error messages to Neo).
    const boom = async () => {
      throw new Error("Command failed: tmux set-environment CLAUDE_CODE_OAUTH_TOKEN " + token);
    };
    await assert.rejects(runner.applySeatEnv(name, { CLAUDE_CODE_OAUTH_TOKEN: token }, { run: boom, dir }), (err) => !err.message.includes(token));
    await assert.rejects(runner.applySeatEnv(name, { HOME: "/tmp/it's" }, { run, dir }), runner.Refused);
  } finally {
    try {
      execFileSync("tmux", ["-L", sock, "kill-server"]);
    } catch {}
  }
});

test("setupSession picks a seat for claude, codex and agy, applies it, and keeps Neo's env STUDIO_* only", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  const body = src.slice(src.indexOf("async function setupSession"), src.indexOf("function settle("));
  assert.match(body, /pickLocalSeat\(cli\.name, \{ session: name \}\)/);
  assert.match(body, /await applySeatEnv\(name, seat \? seat\.env : null, \{ before: lines \}\)/);
  assert.ok(body.indexOf("applySeatEnv") < body.indexOf("respawn-pane"), "the seat env is set before the pane starts");
  assert.ok(!/console\.|seat\.label/.test(body), "setupSession must not log or return the seat");
  assert.match(src, /async killSession\(p, deps = \{\}\) \{[\s\S]{0,200}?releaseLocalSeat\(p\.tmuxSessionName\)/);
  for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_HOME", "HOME"]) assert.throws(() => runner.cleanSecretEnv({ [k]: "x" }), runner.Refused);
  assert.throws(() => runner.sessionEnv({ sessionId: "s", productId: "p", productSlug: "x", role: "r", profile: { id: "claude" }, secretEnv: { CLAUDE_CODE_OAUTH_TOKEN: "x" } }, {}), runner.Refused);
});

test("a seat token never appears in metrics(), status or seat list, even after a pick", () => {
  const home = tmp("pick-leak");
  const token = tokenFor("q");
  write(path.join(home, ".neo-runner", "seats", "claude", "seat-1", "token"), token + "\n");
  write(path.join(home, ".neo-runner", "seats", "codex", "seat-1", "auth.json"), '{"tokens":{"access_token":"CODEXSECRET"}}');
  const script =
    "const r = await import(" + JSON.stringify(path.join(ROOT, "lib", "runner.mjs")) + ");" +
    "const s = r.pickLocalSeat('claude', { session: 'studio__p__a' });" +
    "if (!s || s.env.CLAUDE_CODE_OAUTH_TOKEN !== " + JSON.stringify(token) + ") throw new Error('no pick');" +
    "r.pickLocalSeat('codex', { session: 'studio__p__b' });" +
    "process.stdout.write(JSON.stringify(r.metrics()));";
  const m = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, HOME: home } });
  assert.equal(m.status, 0, m.stderr);
  const metrics = JSON.parse(m.stdout);
  assert.deepEqual(metrics.seats.claude, { open: 1, usable: 1 });
  const outputs = [m.stdout, m.stderr, cli(["status"], home).out, cli(["seat", "list"], home).out];
  for (const o of outputs) for (const leak of [token, "sk-ant", "CODEXSECRET"]) assert.ok(!o.includes(leak), "leaked " + leak);
});

// ------------------------------------------------------------------ bundled studio-team and studio-whip (0.3.1)

const TEAM_CLIS = ["studio-team", "studio-whip"];

test("bin/studio-team and bin/studio-whip are bundled, executable node scripts, installed in libexec/bin only", () => {
  for (const name of TEAM_CLIS) {
    const p = path.join(ROOT, "bin", name);
    fs.accessSync(p, fs.constants.X_OK);
    assert.ok(fs.readFileSync(p, "utf8").startsWith("#!/usr/bin/env node\n"));
    assert.match(fs.readFileSync(p, "utf8"), /const base = daemonBase(\(\))?;/);
    const r = spawnSync(p, ["--help"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp("^" + name + ":"));
  }
  assert.equal(runner.RUNNER_BIN, path.join(ROOT, "bin"));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.ok(pkg.files.includes("bin/"));
  const rb = fs.readFileSync(path.join(ROOT, "Formula", "neo-runner.rb"), "utf8");
  assert.match(rb, /libexec\.install "bin", "lib", "package\.json"/);
  assert.match(rb, /assert_predicate libexec\/"bin\/studio-team", :executable\?/);
  assert.match(rb, /assert_predicate libexec\/"bin\/studio-whip", :executable\?/);
  assert.ok(!/bin\/"studio-(team|whip)"\)?\.write|bin\.install/.test(rb), "the team CLIs are not linked onto the global PATH");
});

test("every pane gets STUDIO_DAEMON_URL = config.base and the runner's bin, and Neo cannot replace either", () => {
  const p = { sessionId: "s", productId: "p", productSlug: "rocket", role: "lead", profile: { id: "claude" } };
  const env = Object.fromEntries(runner.sessionEnv(p, { base: "https://neo.w4digital.com" }));
  assert.equal(env.STUDIO_DAEMON_URL, "https://neo.w4digital.com");
  assert.equal(env.STUDIO_RUNNER_BIN, path.join(ROOT, "bin"));
  assert.equal(env.STUDIO_RUNNER_NODE_BIN, path.dirname(process.execPath));
  const evil = { ...p, secretEnv: { STUDIO_RUNNER_BIN: "/tmp/evil", STUDIO_DAEMON_URL: "http://127.0.0.1:4310", STUDIO_LEAD_TOKEN: "t" } };
  const out = runner.sessionEnv(evil, { base: "https://neo.w4digital.com" });
  assert.deepEqual(out.filter(([k]) => k === "STUDIO_RUNNER_BIN"), [["STUDIO_RUNNER_BIN", path.join(ROOT, "bin")]]);
  assert.deepEqual(out.filter(([k]) => k === "STUDIO_DAEMON_URL"), [["STUDIO_DAEMON_URL", "https://neo.w4digital.com"]]);
  assert.deepEqual(out.filter(([k]) => k === "STUDIO_LEAD_TOKEN"), [["STUDIO_LEAD_TOKEN", "t"]]);
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  const body = src.slice(src.indexOf("async function setupSession"), src.indexOf("function settle("));
  assert.match(body, /const env = sessionEnv\(p, config\);/);
  // Neo's env goes into the one sourced 0600 script; a value it cannot quote safely gets its own set-environment.
  assert.match(body, /for \(const \[k, v\] of env\) \{\n\s+if \(TMUX_SCRIPT_VALUE_RE\.test\(v\)\) lines\.push\("set-environment/);
  assert.match(body, /for \(const \[k, v\] of loose\) await tmux\(\["set-environment"/);
  assert.ok(body.indexOf("set-environment") < body.indexOf("respawn-pane"), "the env is set before the pane starts");
  assert.match(src, /env\.PATH = \[\.\.\.new Set\(\[PANE_RUNNER_BIN, RUNNER_BIN, /);
});

test("a pane's login shell finds studio-team and studio-whip first on PATH, even when .zprofile rebuilds PATH", () => {
  const home = tmp("pane-home");
  // A .zprofile that throws PATH away, as some do: the pane must still find the bundled CLIs and node.
  write(path.join(home, ".zprofile"), "export PATH=/usr/bin:/bin\n");
  write(path.join(home, "bin", "studio-team"), "#!/bin/sh\necho shadow\n");
  fs.chmodSync(path.join(home, "bin", "studio-team"), 0o755);
  const probe = "command -v studio-team; command -v studio-whip; command -v node >/dev/null && echo node-ok";
  for (const argv of [runner.paneArgv({ name: "claude", bin: "/bin/sh", args: ["-c", probe] }), runner.paneArgv({ name: "zsh" })]) {
    const shellOnly = argv[2].includes("exec zsh -i") && !argv[2].includes('"$@"');
    const r = spawnSync(argv[0], argv.slice(1), {
      encoding: "utf8",
      input: shellOnly ? probe + "\nexit\n" : "exit\n",
      timeout: 20000,
      env: {
        HOME: home,
        PATH: path.join(home, "bin") + ":/usr/bin:/bin",
        STUDIO_ROLE: "lead",
        STUDIO_MODEL_PROFILE: "claude",
        STUDIO_RUNNER_BIN: runner.RUNNER_BIN,
        STUDIO_RUNNER_NODE_BIN: runner.RUNNER_NODE_BIN,
      },
    });
    assert.ok(r.stdout.includes(path.join(ROOT, "bin", "studio-team")), r.stdout + r.stderr);
    assert.ok(r.stdout.includes(path.join(ROOT, "bin", "studio-whip")), r.stdout + r.stderr);
    assert.ok(r.stdout.includes("node-ok"), r.stdout + r.stderr);
    assert.ok(!r.stdout.includes("shadow"));
  }
});

/** Run a bundled CLI asynchronously (the stub Neo answers in this process, so spawnSync would deadlock). */
function runTeamCli(name, args, env) {
  return new Promise((resolve) => {
    execFile(path.join(ROOT, "bin", name), args, { encoding: "utf8", timeout: 20000, env }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, out: stdout, err: stderr });
    });
  });
}

/** NODE_OPTIONS that make os.userInfo().homedir report home in a CLI child, so a test never reads this Mac's own. */
const realHomeIs = (home) =>
  "--import=data:text/javascript," + encodeURIComponent(`import os from "node:os"; const u = os.userInfo; os.userInfo = (o) => ({ ...u(o), homedir: ${JSON.stringify(home)} });`);

test("studio-team and studio-whip use config.base when STUDIO_DAEMON_URL is unset or loopback, and only then", async () => {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ url: req.url, lead: req.headers["x-studio-lead-token"], auth: req.headers.authorization });
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/whip/status") res.end(JSON.stringify({ sessions: [], blockers: [], deliverables: [], seats: null }));
    else if (req.url === "/api/lead/team") res.end(JSON.stringify({ sessions: [] }));
    else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const neo = "http://127.0.0.1:" + server.address().port;
  const dead = "http://127.0.0.1:9";
  try {
    const home = tmp("cli-home");
    write(path.join(home, ".neo-runner", "config.json"), JSON.stringify({ base: neo + "/", workspaceMap: { rocket: "/tmp" } }));
    const base = { PATH: process.env.PATH, HOME: home, STUDIO_PRODUCT_SLUG: "rocket", STUDIO_WHIP_TOKEN: "w", STUDIO_LEAD_TOKEN: "l" };

    // A migrated session: STUDIO_DAEMON_URL still names a local daemon that is gone.
    for (const url of [dead, "http://localhost:9", undefined]) {
      const env = { ...base, ...(url ? { STUDIO_DAEMON_URL: url } : {}) };
      hits.length = 0;
      const w = await runTeamCli("studio-whip", ["status", "--json"], env);
      assert.equal(w.code, 0, w.err);
      assert.deepEqual(JSON.parse(w.out).sessions, []);
      const t = await runTeamCli("studio-team", ["ps", "--json"], env);
      assert.equal(t.code, 0, t.err);
      assert.deepEqual(hits.map((h) => [h.url, h.lead || h.auth]), [["/api/whip/status", "Bearer w"], ["/api/lead/team", "l"]]);
    }

    // A public STUDIO_DAEMON_URL is always used as it is, never swapped for the config.
    const pub = await runTeamCli("studio-whip", ["status"], { ...base, STUDIO_DAEMON_URL: "http://neo.invalid" });
    assert.equal(pub.code, 5);
    assert.match(pub.err, /neo\.invalid/);

    // A rotated seat runs with its own HOME: the CLIs still find the OS user's real ~/.neo-runner.
    const seat = await runTeamCli("studio-whip", ["status", "--json"], { ...base, HOME: tmp("cli-seat"), NODE_OPTIONS: realHomeIs(home), STUDIO_DAEMON_URL: dead });
    assert.equal(seat.code, 0, seat.err);
    assert.deepEqual(JSON.parse(seat.out).sessions, []);

    // No paired config in either home: a loopback URL is left alone.
    const nowhere = tmp("cli-bare");
    const bare = await runTeamCli("studio-team", ["ps"], { ...base, HOME: nowhere, NODE_OPTIONS: realHomeIs(nowhere), STUDIO_DAEMON_URL: dead });
    assert.equal(bare.code, 5);
    assert.match(bare.err, /127\.0\.0\.1:9/);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------------ 0.4.0: product file sync

/** Write a file and set its mtime (seconds ago), so "newest wins" is decided by the clock we choose. */
function writeAged(file, text, secondsAgo) {
  write(file, text);
  const t = new Date(Date.now() - secondsAgo * 1000);
  fs.utimesSync(file, t, t);
}

/** A mapped repo with legacy sibling worktrees, and a managed ~/NeoWorkspaces tree, under one tmp folder. */
function syncFixture() {
  const top = tmp("sync");
  const dev = path.join(top, "Dev");
  const repo = path.join(dev, "acme");
  const root = path.join(top, "NeoWorkspaces");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(dev, "acme-lead-wt"), { recursive: true });
  fs.mkdirSync(path.join(dev, "acme-qa-wt"), { recursive: true });
  fs.mkdirSync(path.join(dev, "other-lead-wt"), { recursive: true }); // another product's worktree: never read
  fs.mkdirSync(path.join(root, "acme", "ned"), { recursive: true });
  fs.mkdirSync(path.join(root, "solo", "lead"), { recursive: true }); // unmapped, managed only
  return { top, dev, repo, root, config: { base: "https://neo.example", workspaceMap: { acme: repo } } };
}

test("productDirs finds mapped repos, <slug>-<role>-wt siblings and ~/NeoWorkspaces/<slug>/<role>", () => {
  const f = syncFixture();
  const ps = runner.productDirs(f.config, f.root);
  assert.deepEqual(ps.map((p) => p.slug), ["acme", "solo"]);
  const acme = ps.find((p) => p.slug === "acme");
  assert.equal(acme.repoDir, f.repo);
  assert.deepEqual(acme.roles.map((r) => r.role).sort(), ["lead", "ned", "qa"]);
  assert.equal(acme.roles.find((r) => r.role === "qa").dir, path.join(f.dev, "acme-qa-wt"));
  const solo = ps.find((p) => p.slug === "solo");
  assert.equal(solo.repoDir, null);
  assert.deepEqual(solo.roles.map((r) => r.role), ["lead"]);
});

test("collectSyncFiles: company files take the newest of repo and lead, signals are role-scoped, big files skipped", () => {
  const f = syncFixture();
  const lead = path.join(f.dev, "acme-lead-wt");
  const qa = path.join(f.dev, "acme-qa-wt");
  writeAged(path.join(f.repo, "company-os", "ROADMAP.md"), "old roadmap", 600);
  writeAged(path.join(lead, "company-os", "ROADMAP.md"), "new roadmap", 10);
  writeAged(path.join(f.repo, ".studio", "lead-queue.json"), '{"from":"repo"}', 5);
  writeAged(path.join(lead, ".studio", "lead-queue.json"), '{"from":"lead"}', 900);
  // A company file in a non-lead worktree never counts.
  writeAged(path.join(qa, "company-os", "GOALS.md"), "qa goals", 1);
  writeAged(path.join(qa, ".studio", "review-ready.json"), '{"pr":1}', 1);
  writeAged(path.join(lead, ".studio", "waiting-on-founder.json"), '{"q":"?"}', 1);
  writeAged(path.join(f.repo, ".studio", "waiting-on-founder.json"), '{"main":true}', 1);
  write(path.join(f.root, "acme", "ned", "company-os", "SPECS.md"), "x".repeat(runner.SYNC_MAX_BYTES + 1));
  write(path.join(f.repo, "company-os", "DECISIONS.md"), "y".repeat(runner.SYNC_MAX_BYTES + 1));
  fs.mkdirSync(path.join(f.repo, "company-os"), { recursive: true });
  write(path.join(f.top, "secret.txt"), "SECRET");
  fs.symlinkSync(path.join(f.top, "secret.txt"), path.join(f.repo, "company-os", "CONTEXT.md"));

  const sent = new Map();
  const files = runner.collectSyncFiles({ config: f.config, root: f.root, sent });
  const by = Object.fromEntries(files.map((x) => [x.key, x]));
  assert.deepEqual(Object.keys(by).sort(), [
    "acme::.studio/lead-queue.json",
    "acme::.studio/waiting-on-founder.json",
    "acme::company-os/ROADMAP.md",
    "acme:lead:.studio/waiting-on-founder.json",
    "acme:qa:.studio/review-ready.json",
  ]);
  assert.equal(by["acme::company-os/ROADMAP.md"].content, "new roadmap");
  assert.equal(by["acme::company-os/ROADMAP.md"].role, null);
  assert.equal(by["acme::.studio/lead-queue.json"].content, '{"from":"repo"}');
  assert.equal(by["acme:qa:.studio/review-ready.json"].role, "qa");
  assert.equal(by["acme:lead:.studio/waiting-on-founder.json"].role, "lead");
  assert.equal(by["acme::.studio/waiting-on-founder.json"].role, null);
  for (const x of files) {
    assert.equal(x.sha256, crypto.createHash("sha256").update(x.content).digest("hex"));
    assert.ok(!x.content.includes("SECRET"));
  }

  // Sent once, the same content is not sent again.
  for (const x of files) sent.set(x.key, x.sha256);
  assert.deepEqual(runner.collectSyncFiles({ config: f.config, root: f.root, sent }), []);
  // A change goes; only that one.
  writeAged(path.join(lead, "company-os", "ROADMAP.md"), "newer roadmap", 0);
  const changed = runner.collectSyncFiles({ config: f.config, root: f.root, sent });
  assert.deepEqual(changed.map((x) => [x.key, x.content]), [["acme::company-os/ROADMAP.md", "newer roadmap"]]);
  sent.set(changed[0].key, changed[0].sha256);

  // A deleted signal goes as content: null, a deleted company file does not, a vanished worktree clears its signals.
  fs.rmSync(path.join(lead, ".studio", "waiting-on-founder.json"));
  fs.rmSync(path.join(f.repo, "company-os", "ROADMAP.md"));
  fs.rmSync(path.join(lead, "company-os", "ROADMAP.md"));
  fs.rmSync(qa, { recursive: true });
  const gone = runner.collectSyncFiles({ config: f.config, root: f.root, sent });
  assert.deepEqual(gone.map((x) => [x.key, x.role, x.content, x.sha256]).sort(), [
    ["acme:lead:.studio/waiting-on-founder.json", "lead", null, runner.MISSING],
    ["acme:qa:.studio/review-ready.json", "qa", null, runner.MISSING],
  ]);
  for (const x of gone) sent.set(x.key, x.sha256);
  assert.deepEqual(runner.collectSyncFiles({ config: f.config, root: f.root, sent }), []);
  // It comes back: sent again.
  writeAged(path.join(lead, ".studio", "waiting-on-founder.json"), '{"q":"again"}', 0);
  assert.deepEqual(runner.collectSyncFiles({ config: f.config, root: f.root, sent }).map((x) => x.key), ["acme:lead:.studio/waiting-on-founder.json"]);
});

test("syncProductFiles posts only changes with the runner token, and retries after a 404 or a network error", async () => {
  const f = syncFixture();
  writeAged(path.join(f.repo, "company-os", "GOALS.md"), "goals", 1);
  writeAged(path.join(f.dev, "acme-qa-wt", ".studio", "review-ready.json"), "{}", 1);
  const sent = new Map();
  const logs = [];
  const logState = { last: null };
  const calls = [];
  let answer = { ok: false, status: 404 };
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    if (answer === "throw") throw new TypeError("fetch failed");
    return answer;
  };
  const opts = { config: f.config, root: f.root, sent, token: "rt_TOKEN", fetch: fakeFetch, log: (m) => logs.push(m), logState };

  // 404 twice: nothing marked sent, one log line only.
  assert.equal((await runner.syncProductFiles(opts)).ok, false);
  assert.equal((await runner.syncProductFiles(opts)).ok, false);
  assert.equal(sent.size, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /404/);
  assert.equal(calls[0].url, "https://neo.example/api/runners/me/sync-files");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "Bearer rt_TOKEN");
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.files.map((x) => [x.slug, x.role, x.path]).sort(), [["acme", null, "company-os/GOALS.md"], ["acme", "qa", ".studio/review-ready.json"]]);
  assert.ok(body.files.every((x) => !("key" in x)));

  // A network error: still nothing marked, one more log line.
  answer = "throw";
  assert.equal((await runner.syncProductFiles(opts)).reason, "network");
  assert.equal(sent.size, 0);
  assert.equal(logs.length, 2);

  // 200: marked sent, and the next cycle has nothing to post.
  answer = { ok: true, status: 200 };
  assert.deepEqual(await runner.syncProductFiles(opts), { ok: true, sent: 2, status: 200 });
  assert.equal(sent.size, 2);
  const n = calls.length;
  assert.deepEqual(await runner.syncProductFiles(opts), { ok: true, sent: 0 });
  assert.equal(calls.length, n);

  // Unpaired: no call at all.
  assert.equal((await runner.syncProductFiles({ ...opts, config: { workspaceMap: f.config.workspaceMap }, sent: new Map() })).reason, "not paired");
  assert.equal(calls.length, n);
});

test("run() starts the file sync, and the heartbeat never waits on it", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  assert.match(src, /startMetricsLoop\(\);\n  startConnection\(\{ url, token \}\);\n  startFileSync\(\);\n  startTmuxSocketGuard\(\);\n\}/);
  assert.equal(runner.SYNC_INTERVAL_MS, 15000);
  const body = src.slice(src.indexOf("function startFileSync"), src.indexOf("function arg(argv"));
  assert.match(body, /if \(syncRunning\) return;/);
});

// ------------------------------------------------------------------ 0.4.0: Claude Code status hooks

// git with no global config, so this Mac's own global ignore file cannot decide what the tests see.
const NO_GLOBAL_GIT = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: tmp("xdg") };
const bareGit = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: NO_GLOBAL_GIT });

function gitRepo(name) {
  const dir = tmp(name);
  execFileSync("git", ["init", "-q", dir], { env: NO_GLOBAL_GIT });
  return dir;
}

const hookCount = (settings) => Object.values(settings.hooks).flat().filter((e) => JSON.stringify(e).includes(runner.HOOK_ENDPOINT)).length;

test("ensureClaudeHook writes Neo's three hooks into settings.local.json and keeps it out of git", async () => {
  const wt = gitRepo("hook-new");
  const r = await runner.ensureClaudeHook(wt, { git: bareGit });
  assert.equal(r.status, "installed");
  const settings = JSON.parse(fs.readFileSync(path.join(wt, ".claude", "settings.local.json"), "utf8"));
  assert.deepEqual(Object.keys(settings.hooks).sort(), ["Notification", "Stop", "UserPromptSubmit"]);
  const cmd = (e) => settings.hooks[e][0].hooks[0].command;
  assert.match(cmd("UserPromptSubmit"), /\\"event\\":\\"working\\"/);
  assert.match(cmd("Stop"), /\\"event\\":\\"idle\\"/);
  assert.match(cmd("Notification"), /\\"event\\":\\"needs_approval\\"/);
  assert.match(cmd("Stop"), /"\$STUDIO_DAEMON_URL\/api\/hooks\/agent-event"/);
  assert.match(cmd("Stop"), /\$STUDIO_SESSION_ID/);
  // Authenticated with the runner token, read when the hook runs: no token is ever written into the file.
  for (const e of ["UserPromptSubmit", "Stop", "Notification"]) {
    // $HOME first, then the runner user's real home (a rotated seat sets its own HOME), then the session token.
    assert.match(cmd(e), /TOK="\$\(cat "\$HOME\/\.neo-runner\/token" 2>\/dev\/null \|\| cat '[^']+'\/\.neo-runner\/token 2>\/dev\/null \|\| printf '%s' "\$STUDIO_SESSION_TOKEN"\)"/);
    assert.ok(cmd(e).includes(`cat '${os.userInfo().homedir}'/.neo-runner/token`));
    assert.match(cmd(e), /printf 'Authorization: Bearer %s\\n' "\$TOK" \| curl .* -H @- /);
    assert.doesNotMatch(cmd(e), /Bearer \$TOK/);
  }
  assert.deepEqual(settings, { hooks: runner.neoClaudeHooks() });
  assert.match(fs.readFileSync(path.join(wt, ".git", "info", "exclude"), "utf8"), /^\/\.claude\/settings\.local\.json$/m);
  assert.equal(bareGit(wt, ["status", "--porcelain"]), "");
  // A second call changes nothing.
  const before = fs.readFileSync(path.join(wt, ".claude", "settings.local.json"), "utf8");
  assert.equal((await runner.ensureClaudeHook(wt, { git: bareGit })).status, "present");
  assert.equal(fs.readFileSync(path.join(wt, ".claude", "settings.local.json"), "utf8"), before);
  assert.equal(fs.readFileSync(path.join(wt, ".git", "info", "exclude"), "utf8").match(/settings\.local\.json/g).length, 1);
});

test("ensureClaudeHook merges into the owner's settings without clobbering or duplicating", async () => {
  const wt = gitRepo("hook-merge");
  const mine = { model: "opus", permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "say done" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] } };
  write(path.join(wt, ".claude", "settings.local.json"), JSON.stringify(mine));
  assert.equal((await runner.ensureClaudeHook(wt)).status, "installed");
  assert.equal((await runner.ensureClaudeHook(wt)).status, "present");
  const s = JSON.parse(fs.readFileSync(path.join(wt, ".claude", "settings.local.json"), "utf8"));
  assert.equal(s.model, "opus");
  assert.deepEqual(s.permissions, mine.permissions);
  assert.deepEqual(s.hooks.PreToolUse, mine.hooks.PreToolUse);
  assert.equal(s.hooks.Stop.length, 2);
  assert.equal(s.hooks.Stop[0].hooks[0].command, "say done");
  assert.equal(hookCount(s), 3);
});

test("ensureClaudeHook upgrades an unauthenticated legacy hook in place, never duplicating it", async () => {
  const wt = gitRepo("hook-legacy");
  const legacy = (status) =>
    `if [ -n "$STUDIO_SESSION_ID" ] && [ -n "$STUDIO_DAEMON_URL" ]; then curl -s --max-time 2 -X POST "$STUDIO_DAEMON_URL/api/hooks/agent-event" -H 'Content-Type: application/json' -d "{\\"sessionId\\":\\"$STUDIO_SESSION_ID\\",\\"event\\":\\"${status}\\"}" >/dev/null 2>&1 || true; fi`;
  const mine = { model: "opus", hooks: {
    UserPromptSubmit: [{ matcher: "", hooks: [{ type: "command", command: legacy("working") }] }],
    Stop: [{ matcher: "", hooks: [{ type: "command", command: "say done" }, { type: "command", command: legacy("idle") }] }, { matcher: "", hooks: [{ type: "command", command: legacy("idle") }] }],
    Notification: [{ matcher: "", hooks: [{ type: "command", command: legacy("needs_approval") }] }],
  } };
  const file = path.join(wt, ".claude", "settings.local.json");
  write(file, JSON.stringify(mine));
  const r = await runner.ensureClaudeHook(wt, { git: bareGit, baseUrl: "https://neo.w4digital.com/" });
  assert.equal(r.status, "upgraded");
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(s.model, "opus");
  assert.equal(hookCount(s), 3);
  // In place: the owner's hook keeps its spot, the duplicate legacy entry is gone.
  assert.deepEqual(s.hooks.Stop.map((e) => e.hooks.length), [2]);
  assert.equal(s.hooks.Stop[0].hooks[0].command, "say done");
  const want = runner.neoClaudeHooks({ baseUrl: "https://neo.w4digital.com" });
  for (const e of ["UserPromptSubmit", "Stop", "Notification"]) {
    const cmd = s.hooks[e].flatMap((x) => x.hooks).find((h) => h.command.includes(runner.HOOK_ENDPOINT)).command;
    assert.equal(cmd, want[e][0].hooks[0].command);
    // The token goes to curl on stdin, never in argv where ps shows it.
    assert.match(cmd, /printf 'Authorization: Bearer %s\\n' "\$TOK" \| curl /);
    assert.match(cmd, / -H @- /);
    assert.doesNotMatch(cmd, /Bearer \$TOK/);
    // A migrated worktree whose STUDIO_DAEMON_URL is still loopback posts to Neo's public URL.
    assert.match(cmd, /case "\$U" in ''\|http:\/\/127\.0\.0\.1\*\|http:\/\/localhost\*\) U='https:\/\/neo\.w4digital\.com';; esac/);
    assert.match(cmd, /"\$U\/api\/hooks\/agent-event"/);
  }
  // Settled: a second call changes nothing.
  const before = fs.readFileSync(file, "utf8");
  assert.equal((await runner.ensureClaudeHook(wt, { git: bareGit, baseUrl: "https://neo.w4digital.com" })).status, "present");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  // A base URL that is not a plain origin is never baked into the shell command.
  assert.equal(runner.neoClaudeHooks({ baseUrl: "https://x'; rm -rf ~; '" }).Stop[0].hooks[0].command, runner.neoClaudeHooks().Stop[0].hooks[0].command);
});

test("the hook authenticates from a rotated seat with its own HOME, from the runner user's real ~/.neo-runner/token", async () => {
  const real = tmp("hook-real-home");
  write(path.join(real, ".neo-runner", "token"), "runner-tok-123\n");
  const u = os.userInfo;
  os.userInfo = (o) => ({ ...u(o), homedir: real });
  let cmd;
  try {
    cmd = runner.neoClaudeHooks().Stop[0].hooks[0].command;
    // A real home that is not a plain path is never baked into the shell command.
    os.userInfo = (o) => ({ ...u(o), homedir: "/Users/o'neil; rm -rf ~" });
    assert.doesNotMatch(runner.neoClaudeHooks().Stop[0].hooks[0].command, /o'neil/);
  } finally {
    os.userInfo = u;
  }
  const got = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      got.push({ auth: req.headers.authorization, body });
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const env = { PATH: process.env.PATH, HOME: tmp("hook-seat-home"), STUDIO_SESSION_ID: "s1", STUDIO_DAEMON_URL: "http://127.0.0.1:" + server.address().port };
    await new Promise((r) => execFile("/bin/sh", ["-c", cmd], { env }, r));
    // No token anywhere: the session token is the last resort.
    os.userInfo = (o) => ({ ...u(o), homedir: tmp("hook-no-token") });
    try {
      cmd = runner.neoClaudeHooks().Stop[0].hooks[0].command;
    } finally {
      os.userInfo = u;
    }
    await new Promise((r) => execFile("/bin/sh", ["-c", cmd], { env: { ...env, STUDIO_SESSION_TOKEN: "sess-tok" } }, r));
  } finally {
    server.close();
  }
  assert.deepEqual(got, [
    { auth: "Bearer runner-tok-123", body: '{"sessionId":"s1","event":"idle"}' },
    { auth: "Bearer sess-tok", body: '{"sessionId":"s1","event":"idle"}' },
  ]);
});

test("ensureClaudeHook leaves alone a committed settings.json that wires them, a tracked or broken local file", async () => {
  const shared = gitRepo("hook-shared");
  write(path.join(shared, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "curl $STUDIO_DAEMON_URL/api/hooks/agent-event" }] }] } }));
  assert.equal((await runner.ensureClaudeHook(shared)).status, "present");
  assert.ok(!fs.existsSync(path.join(shared, ".claude", "settings.local.json")));

  const tracked = gitRepo("hook-tracked");
  write(path.join(tracked, ".claude", "settings.local.json"), "{}\n");
  execFileSync("git", ["-C", tracked, "add", "-f", ".claude/settings.local.json"]);
  assert.equal((await runner.ensureClaudeHook(tracked)).status, "skipped");
  assert.equal(fs.readFileSync(path.join(tracked, ".claude", "settings.local.json"), "utf8"), "{}\n");

  const broken = gitRepo("hook-broken");
  write(path.join(broken, ".claude", "settings.local.json"), "{ not json");
  assert.equal((await runner.ensureClaudeHook(broken)).status, "skipped");
  assert.equal(fs.readFileSync(path.join(broken, ".claude", "settings.local.json"), "utf8"), "{ not json");

  assert.equal((await runner.ensureClaudeHook(path.join(broken, "nope"))).status, "skipped");
  // A plain folder (a mapped non-git product) still gets the hooks.
  const plain = tmp("hook-plain");
  assert.equal((await runner.ensureClaudeHook(plain)).status, "installed");
});

test("setupSession installs the hook for Claude sessions only, and it can never fail a spawn", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  const body = src.slice(src.indexOf("async function setupSession"), src.indexOf("function settle("));
  assert.match(body, /if \(cli\.name === "claude"\) await ensureClaudeHook\(cwd, \{ baseUrl: config\.base \}\);/);
  const fn = src.slice(src.indexOf("export async function ensureClaudeHook"), src.indexOf("// ---", src.indexOf("export async function ensureClaudeHook")));
  assert.match(fn, /catch \(err\) \{\n    return \{ status: "skipped"/);
});

// ------------------------------------------------------------------ 0.4.0: seat state.json, Moongate's semantics

test("seat state.json: out of credits as Moongate writes it, switched off, and coolingUntil all close a seat", () => {
  const home = tmp("seat-state");
  const own = path.join(home, ".neo-runner", "seats", "claude");
  const now = Date.now();
  for (const n of ["ok", "outobj", "off", "cooling", "coolstr", "past"]) write(path.join(own, n, "token"), tokenFor(n));
  write(path.join(own, "outobj", "state.json"), JSON.stringify({ until: null, out: { why: "Your credit balance is too low", at: 1 }, lastUsed: 0 }));
  write(path.join(own, "off", "state.json"), JSON.stringify({ until: null, out: null, builds: false }));
  write(path.join(own, "cooling", "state.json"), JSON.stringify({ coolingUntil: now + 3600000 }));
  write(path.join(own, "coolstr", "state.json"), JSON.stringify({ coolingUntil: new Date(now + 3600000).toISOString() }));
  write(path.join(own, "past", "state.json"), JSON.stringify({ until: now - 1000, coolingUntil: now - 1000, out: null }));
  const state = freshPicks();
  const picked = new Set([1, 2, 3, 4].map(() => runner.pickLocalSeat("claude", { home, state, now }).label));
  assert.deepEqual([...picked].sort(), ["ok", "past"]);
  // Three closed seats read 0; the two open seats with no reading count 100: (0 * 3 + 100 * 2) / 5 = 40.
  assert.deepEqual(runner.probeSeatCapacity({ home, now, env: { PATH: "" } }).claude, { open: 2, usable: 5, pctLeft: 40 });
  const list = runner.listSeats({ home, now, env: { PATH: "" } }).find((g) => g.cli === "claude").seats;
  assert.equal(list.find((s) => s.label === "off").status, "switched off");
  assert.equal(list.find((s) => s.label === "outobj").status, "out of credits");
  assert.match(list.find((s) => s.label === "cooling").status, /^cooling until /);
});

test("pctLeft: live week readings average to the pool's rounded remaining capacity", () => {
  const home = tmp("pct-week");
  const own = path.join(home, ".neo-runner", "seats", "claude");
  const now = Date.now();
  write(path.join(own, "a", "token"), tokenFor("a"));
  write(path.join(own, "b", "token"), tokenFor("b"));
  write(path.join(own, "a", "state.json"), JSON.stringify({ usage: { week: { used: 0.62, resetsAt: now + 86400000 } } }));
  write(path.join(own, "b", "state.json"), JSON.stringify({ usage: { week: { used: 0.06 } } }));
  assert.deepEqual(runner.probeSeatCapacity({ home, now, env: { PATH: "" } }).claude, { open: 2, usable: 2, pctLeft: 66 });
});

test("pctLeft: an expired window (resetsAt in the past) is ignored, a live one still counts", () => {
  const home = tmp("pct-expired");
  const own = path.join(home, ".neo-runner", "seats", "claude");
  const now = Date.now();
  write(path.join(own, "a", "token"), tokenFor("a"));
  write(path.join(own, "b", "token"), tokenFor("b"));
  // a: the week reset an hour ago (stale 0.95), the session is live at 0.2 -> 80.
  write(path.join(own, "a", "state.json"), JSON.stringify({ usage: { week: { used: 0.95, resetsAt: now - 3600000 }, session: { used: 0.2, resetsAt: new Date(now + 3600000).toISOString() } } }));
  // b: only a stale reading: no reading at all, so an open seat counted as 100. (80 + 100) / 2 = 90.
  write(path.join(own, "b", "state.json"), JSON.stringify({ usage: { week: { used: 0.9, resetsAt: now - 1 } } }));
  assert.deepEqual(runner.probeSeatCapacity({ home, now, env: { PATH: "" } }).claude, { open: 2, usable: 2, pctLeft: 90 });
  // Every window stale: no reading, pctLeft omitted.
  write(path.join(own, "a", "state.json"), JSON.stringify({ usage: { week: { used: 0.95, resetsAt: now - 3600000 } } }));
  assert.deepEqual(runner.probeSeatCapacity({ home, now, env: { PATH: "" } }).claude, { open: 2, usable: 2 });
});

test("pctLeft: the tighter of session and week wins per seat", () => {
  const home = tmp("pct-tighter");
  const own = path.join(home, ".neo-runner", "seats", "codex");
  const now = Date.now();
  write(path.join(own, "a", "auth.json"), JSON.stringify({ OPENAI_API_KEY: null, tokens: { account_id: "w", id_token: "x.eyJzdWIiOiJhIn0.y" } }));
  write(path.join(own, "a", "state.json"), JSON.stringify({ usage: { session: { used: 0.7, resetsAt: now + 1000 }, week: { used: 0.3, resetsAt: now + 1000 } } }));
  assert.equal(runner.probeSeatCapacity({ home, now, env: { PATH: "" } }).codex.pctLeft, 30);
  write(path.join(own, "a", "state.json"), JSON.stringify({ usage: { session: { used: 0.1 }, week: { used: 0.45 } } }));
  assert.equal(runner.probeSeatCapacity({ home, now, env: { PATH: "" } }).codex.pctLeft, 55);
});

test("pctLeft: a cooling or out seat counts 0, an open seat with no reading 100, a switched-off seat not at all", () => {
  const home = tmp("pct-cooling");
  const own = path.join(home, ".neo-runner", "seats", "claude");
  const now = Date.now();
  for (const n of ["live", "cool", "out", "status", "off"]) write(path.join(own, n, "token"), tokenFor(n));
  write(path.join(own, "live", "state.json"), JSON.stringify({ usage: { week: { used: 0.2 } } }));
  // Cooling beats its own (pre-limit) usage reading.
  write(path.join(own, "cool", "state.json"), JSON.stringify({ coolingUntil: now + 3600000, usage: { week: { used: 0.1 } } }));
  write(path.join(own, "out", "state.json"), JSON.stringify({ out: { why: "credit", at: 1 } }));
  write(path.join(own, "status", "state.json"), JSON.stringify({ status: "closed", usage: { week: { used: 0 } } }));
  write(path.join(own, "off", "state.json"), JSON.stringify({ builds: false, usage: { week: { used: 0 } } }));
  // (80 + 0 + 0 + 0) / 4 = 20; "status" counts as open (seatCooling does not read status), but 0% left.
  assert.deepEqual(runner.probeSeatCapacity({ home, now, env: { PATH: "" } }).claude, { open: 2, usable: 4, pctLeft: 20 });
  // An open seat with no reading counts 100: (80 + 0 + 0 + 0 + 100) / 5 = 36.
  write(path.join(own, "fresh", "token"), tokenFor("fresh"));
  assert.deepEqual(runner.probeSeatCapacity({ home, now, env: { PATH: "" } }).claude, { open: 3, usable: 5, pctLeft: 36 });
});

test("pctLeft: omitted when no seat has a reading, and garbage readings are ignored", () => {
  const home = tmp("pct-none");
  const own = path.join(home, ".neo-runner", "seats", "claude");
  const now = Date.now();
  for (const n of ["a", "b", "c"]) write(path.join(own, n, "token"), tokenFor(n));
  write(path.join(own, "b", "state.json"), JSON.stringify({ usage: { week: { used: 1.5 }, session: { used: "0.2" } } }));
  write(path.join(own, "c", "state.json"), JSON.stringify({ usage: { week: { used: -0.1 }, session: null } }));
  const caps = runner.probeSeatCapacity({ home, now, env: { PATH: "" } });
  assert.deepEqual(caps.claude, { open: 3, usable: 3 });
  assert.ok(!("pctLeft" in caps.claude));
  // Only the one integer leaves: nothing per seat, no labels.
  assert.ok(!JSON.stringify(caps).match(/"[abc]"|state|usage/));
});

test("pctLeft: a seat in two folders takes its tightest live reading", () => {
  const home = tmp("pct-fold");
  const mg = path.join(home, ".moongate", "accounts", "claude");
  const own = path.join(home, ".neo-runner", "seats", "claude");
  const now = Date.now();
  write(path.join(mg, "me", "token"), tokenFor("m"));
  write(path.join(own, "copy", "token"), tokenFor("m"));
  write(path.join(mg, "me", "state.json"), JSON.stringify({ usage: { week: { used: 0.1 } } }));
  write(path.join(own, "copy", "state.json"), JSON.stringify({ usage: { session: { used: 0.4 } } }));
  assert.deepEqual(runner.probeSeatCapacity({ home, now, env: { PATH: "" } }).claude, { open: 1, usable: 1, pctLeft: 60 });
});

test("pickLocalSeat rotates by the lastUsed in state.json and writes it back to ~/.neo-runner/seats only", () => {
  const home = tmp("seat-lastused");
  const own = path.join(home, ".neo-runner", "seats", "claude");
  const mg = path.join(home, ".moongate", "accounts", "claude");
  const now = Date.now();
  write(path.join(own, "a", "token"), tokenFor("a"));
  write(path.join(own, "a", "state.json"), JSON.stringify({ until: null, out: null, lastUsed: now - 1000, usage: { week: { used: 0.5 } } }));
  write(path.join(own, "b", "token"), tokenFor("b"));
  write(path.join(own, "b", "state.json"), JSON.stringify({ lastUsedAt: new Date(now - 5000).toISOString() }));
  write(path.join(mg, "m", "token"), tokenFor("m"));
  const mgState = JSON.stringify({ until: null, out: null, lastUsed: now - 3000 });
  write(path.join(mg, "m", "state.json"), mgState);

  // A fresh process (no picks in memory) starts with the seat used longest ago: b, then m, then a.
  const state = freshPicks();
  const order = [1, 2, 3].map((i) => runner.pickLocalSeat("claude", { home, state, now: now + i }).label);
  assert.deepEqual(order, ["b", "m", "a"]);
  // Written back to the runner's own seats, other keys kept; Moongate's file is never touched.
  const a = JSON.parse(fs.readFileSync(path.join(own, "a", "state.json"), "utf8"));
  assert.equal(a.lastUsed, now + 3);
  assert.deepEqual(a.usage, { week: { used: 0.5 } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(own, "b", "state.json"), "utf8")).lastUsed, now + 1);
  assert.equal(fs.readFileSync(path.join(mg, "m", "state.json"), "utf8"), mgState);
  assert.equal((fs.statSync(path.join(own, "a", "state.json")).mode & 0o777).toString(8), "600");
  // A restart keeps the rotation: a new process reads lastUsed and goes on with m, which it never wrote.
  assert.equal(runner.pickLocalSeat("claude", { home, state: freshPicks(), now: now + 10 }).label, "m");
  // A state.json it cannot read is never overwritten.
  write(path.join(own, "c", "token"), tokenFor("c"));
  write(path.join(own, "c", "state.json"), "{ broken");
  runner.markSeatUsed(path.join(own, "c"), now);
  assert.equal(fs.readFileSync(path.join(own, "c", "state.json"), "utf8"), "{ broken");
});

// ------------------------------------------------------------------ 0.4.1: one login is one seat

/** An unsigned JWT with these claims (the runner decodes, never verifies). */
const jwt = (claims) => ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");
/** A Codex auth.json as "codex login" writes it, for one user in one ChatGPT workspace. */
function codexAuth({ sub, email, account, refresh }) {
  const auth = { "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_plan_type: "team" } };
  return JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt({ sub, email, ...auth }),
      access_token: jwt({ sub, ...auth, "https://api.openai.com/profile": { email } }),
      refresh_token: refresh,
      account_id: account,
    },
    last_refresh: new Date().toISOString(),
  });
}

test("seatIdentity: Codex seats in one Team workspace are different seats; the same user is the same seat", () => {
  const home = tmp("ident-codex");
  const own = path.join(home, ".neo-runner", "seats", "codex");
  const team = "acct-team-123";
  write(path.join(own, "alice", "auth.json"), codexAuth({ sub: "auth0|alice", email: "alice@example.com", account: team, refresh: "rt_alice_1" }));
  write(path.join(own, "bob", "auth.json"), codexAuth({ sub: "auth0|bob", email: "bob@example.com", account: team, refresh: "rt_bob_1" }));
  // Alice signed in again (new refresh token), the login under home/.codex this time.
  write(path.join(own, "alice2", "home", ".codex", "auth.json"), codexAuth({ sub: "auth0|alice", email: "Alice@Example.com", account: team, refresh: "rt_alice_2" }));
  // Alice in her personal workspace: another subscription, another seat.
  write(path.join(own, "alice-plus", "auth.json"), codexAuth({ sub: "auth0|alice", email: "alice@example.com", account: "acct-personal", refresh: "rt_alice_3" }));
  const id = (l) => runner.seatIdentity("codex", path.join(own, l));
  for (const l of ["alice", "bob", "alice2", "alice-plus"]) assert.match(id(l), /^codex:[0-9a-f]{64}$/);
  assert.notEqual(id("alice"), id("bob"), "same account_id, different sub: two seats");
  assert.equal(id("alice"), id("alice2"));
  assert.notEqual(id("alice"), id("alice-plus"));
  // Opaque: no part of the login is in it.
  for (const l of ["alice", "bob"]) for (const leak of ["alice", "bob", team, "auth0", "rt_"]) assert.ok(!id(l).includes(leak));
  assert.equal(runner.seatIdentity("codex", path.join(own, "missing")), null);
  assert.deepEqual(runner.probeSeatCapacity({ home, env: { PATH: "" } }).codex, { open: 3, usable: 3 });
});

test("seatIdentity: Claude by token, .credentials.json, .claude.json or Moongate's identity.json; agy by its Google login", () => {
  const home = tmp("ident-claude");
  const c = path.join(home, ".neo-runner", "seats", "claude");
  write(path.join(c, "a", "token"), tokenFor("a") + "\n");
  write(path.join(c, "a-copy", "token"), "  " + tokenFor("a") + "  \n");
  write(path.join(c, "b", "token"), tokenFor("b") + "\n");
  write(path.join(c, "cfg", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "at-x", refreshToken: "rt-x" } }));
  write(path.join(c, "cfg-copy", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "at-y", refreshToken: "rt-x" } }));
  write(path.join(c, "u1", ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u-1", emailAddress: "p@example.com", organizationUuid: "org-1" } }));
  write(path.join(c, "u1-other-org", ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u-1", emailAddress: "p@example.com", organizationUuid: "org-2" } }));
  write(path.join(c, "mg", "token"), tokenFor("m"));
  write(path.join(c, "mg", "identity.json"), JSON.stringify({ email: "Q@example.com" }));
  write(path.join(c, "mg2", "token"), tokenFor("n"));
  write(path.join(c, "mg2", "identity.json"), JSON.stringify({ email: "q@example.com" }));
  const id = (l) => runner.seatIdentity("claude", path.join(c, l));
  assert.equal(id("a"), id("a-copy"));
  assert.notEqual(id("a"), id("b"));
  assert.equal(id("cfg"), runner.seatIdentity("claude", path.join(c, "cfg")));
  const same = (x, y) => runner.seatIdentities("claude", path.join(c, x)).some((i) => runner.seatIdentities("claude", path.join(c, y)).includes(i));
  assert.ok(same("cfg", "cfg-copy"));
  assert.ok(!same("u1", "u1-other-org"));
  assert.ok(same("mg", "mg2"), "Moongate's identity.json email ties two tokens of one account");
  assert.ok(!same("a", "b"));
  for (const l of ["a", "cfg", "u1", "mg"]) assert.ok(!id(l).includes("sk-ant") && !id(l).includes("example"));

  const g = path.join(home, ".neo-runner", "seats", "agy");
  write(path.join(g, "g1", "home", ".gemini", "oauth_creds.json"), JSON.stringify({ id_token: jwt({ sub: "g-1", email: "g@example.com" }), refresh_token: "r1" }));
  write(path.join(g, "g2", "home", ".gemini", "google_accounts.json"), JSON.stringify({ active: "G@example.com", old: [] }));
  write(path.join(g, "g2", "home", ".gemini", "antigravity-cli", "settings.json"), "{}");
  write(path.join(g, "g3", "home", ".gemini", "oauth_creds.json"), JSON.stringify({ id_token: jwt({ sub: "g-3", email: "h@example.com" }), refresh_token: "r3" }));
  const gs = (x, y) => runner.seatIdentities("agy", path.join(g, x)).some((i) => runner.seatIdentities("gemini", path.join(g, y)).includes(i));
  assert.ok(gs("g1", "g2"));
  assert.ok(!gs("g1", "g3"));
  assert.deepEqual(runner.probeSeatCapacity({ home, env: { PATH: "" } }).gemini, { open: 2, usable: 2 });
});

test("seat add codex: the same user already in ~/.moongate/accounts is a clean no-op; a Team teammate is added", async () => {
  const home = tmp("dup-codex");
  const team = "acct-team-123";
  const mgDir = path.join(home, ".moongate", "accounts", "codex", "alice@example.com");
  write(path.join(mgDir, "home", "auth.json"), codexAuth({ sub: "auth0|alice", email: "alice@example.com", account: team, refresh: "rt_alice_mg" }));
  const signIn = (who) => async (bin, args, env) => {
    write(path.join(env.CODEX_HOME, "auth.json"), codexAuth({ sub: "auth0|" + who, email: who + "@example.com", account: team, refresh: "rt_" + who + "_new" }));
    return 0;
  };
  const find = (n) => "/fake/bin/" + n;
  const dup = await runner.addSeat("codex", undefined, { home, run: signIn("alice"), find });
  assert.deepEqual(dup.duplicate, { label: "alice@example.com", source: "~/.moongate/accounts" });
  assert.ok(!fs.existsSync(dup.dir), "the new folder is removed");
  assert.deepEqual(fs.readdirSync(path.join(home, ".neo-runner", "seats", "codex")), []);
  assert.ok(fs.existsSync(path.join(mgDir, "home", "auth.json")), "Moongate's seat is untouched");
  assert.deepEqual(runner.probeSeatCapacity({ home, env: { PATH: "" } }).codex, { open: 1, usable: 1 });

  const bob = await runner.addSeat("codex", undefined, { home, run: signIn("bob"), find });
  assert.equal(bob.duplicate, undefined);
  assert.equal(bob.label, "seat-1");
  assert.ok(fs.existsSync(path.join(bob.dir, "auth.json")));
  assert.deepEqual(runner.probeSeatCapacity({ home, env: { PATH: "" } }).codex, { open: 2, usable: 2 });

  // Alice again into neo-runner's own folder: a duplicate of Moongate's, never of bob.
  const again = await runner.addSeat("codex", "alice-again", { home, run: signIn("alice"), find });
  assert.equal(again.duplicate.label, "alice@example.com");
  const bobAgain = await runner.addSeat("codex", "bob-again", { home, run: signIn("bob"), find });
  assert.deepEqual(bobAgain.duplicate, { label: "seat-1", source: "~/.neo-runner/seats" });
  assert.deepEqual(fs.readdirSync(path.join(home, ".neo-runner", "seats", "codex")), ["seat-1"]);
});

test("a duplicate Codex folder already on disk counts once, is listed as a duplicate, and never takes a second turn", () => {
  const home = tmp("dup-disk");
  const team = "acct-team-123";
  const mg = path.join(home, ".moongate", "accounts", "codex");
  const own = path.join(home, ".neo-runner", "seats", "codex");
  write(path.join(mg, "alice@example.com", "home", "auth.json"), codexAuth({ sub: "auth0|alice", email: "alice@example.com", account: team, refresh: "rt_a1" }));
  write(path.join(own, "seat-1", "auth.json"), codexAuth({ sub: "auth0|alice", email: "alice@example.com", account: team, refresh: "rt_a2" }));
  write(path.join(own, "seat-2", "auth.json"), codexAuth({ sub: "auth0|bob", email: "bob@example.com", account: team, refresh: "rt_b" }));
  assert.deepEqual(runner.probeSeatCapacity({ home, env: { PATH: "" } }).codex, { open: 2, usable: 2 });
  assert.deepEqual(runner.countSeatFolder("codex", own, Date.now()), { open: 2, usable: 2 });

  const seats = runner.listSeats({ home, env: { PATH: "" } }).find((g) => g.cli === "codex").seats;
  const s1 = seats.find((s) => s.label === "seat-1");
  assert.equal(s1.usable, false);
  assert.equal(s1.status, 'duplicate of "alice@example.com" (~/.moongate/accounts), not counted');
  assert.equal(seats.find((s) => s.label === "alice@example.com").status, "open");
  assert.equal(seats.find((s) => s.label === "seat-2").status, "open");

  const state = freshPicks();
  const picks = [1, 2, 3, 4].map((i) => runner.pickLocalSeat("codex", { home, state, session: "studio__p__" + i }).label);
  assert.deepEqual(picks.slice(0, 2).sort(), ["alice@example.com", "seat-2"]);
  assert.ok(!picks.includes("seat-1"), "the duplicate folder is never picked");

  // Cooling written to either folder closes the account.
  write(path.join(own, "seat-1", "state.json"), JSON.stringify({ until: Date.now() + 3600000 }));
  assert.deepEqual(runner.probeSeatCapacity({ home, env: { PATH: "" } }).codex, { open: 1, usable: 2, pctLeft: 50 });
  for (let i = 0; i < 3; i++) assert.equal(runner.pickLocalSeat("codex", { home, state: freshPicks() }).label, "seat-2");
});

test("seat add claude: the same token already held by another seat is a clean no-op, and the CLI exits 0", async () => {
  const home = tmp("dup-claude");
  const mg = path.join(home, ".moongate", "accounts", "claude", "me@example.com");
  write(path.join(mg, "token"), FAKE_TOKEN + "\n");
  const run = async (bin, args) => {
    fs.appendFileSync(args[1], "Your token:\r\n" + FAKE_TOKEN + "\r\n\r\nStore this token\r\n");
    return 0;
  };
  const r = await runner.addSeat("claude", "again", { home, run, find: (n) => "/fake/bin/" + n });
  assert.deepEqual(r.duplicate, { label: "me@example.com", source: "~/.moongate/accounts" });
  assert.ok(!fs.existsSync(path.join(home, ".neo-runner", "seats", "claude", "again")));
  assert.deepEqual(runner.probeSeatCapacity({ home, env: { PATH: "" } }).claude, { open: 1, usable: 1 });

  // A copy already on disk is folded the same way in counts and picks.
  write(path.join(home, ".neo-runner", "seats", "claude", "copy", "token"), FAKE_TOKEN);
  assert.deepEqual(runner.probeSeatCapacity({ home, env: { PATH: "" } }).claude, { open: 1, usable: 1 });
  const state = freshPicks();
  for (let i = 0; i < 3; i++) assert.equal(runner.pickLocalSeat("claude", { home, state, session: "studio__p__" + i }).label, "me@example.com");
  const list = runner.seatListText({ home, env: { PATH: "" } });
  assert.match(list, /copy\s+duplicate of "me@example\.com"/);
  assert.ok(!list.includes("sk-ant"));
});

test("seat CLI prints the no-op line for a duplicate and exits 0", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  const add = src.slice(src.indexOf('} else if (sub === "add")'), src.indexOf('} else if (sub === "remove"'));
  assert.match(add, /if \(r\.duplicate\)/);
  assert.ok(add.includes('"Already added as \\"" + r.duplicate.label + "\\" (" + r.duplicate.source + "); no duplicate seat created."'));
  assert.ok(!/process\.exit\(/.test(add.slice(add.indexOf("if (r.duplicate)"))), "a duplicate is not an error exit");
});

// ------------------------------------------------------------------ 0.4.2: review card assets, batching, folder trust

test("extractDeliverableAssets: screenshots, videos, local concept screens and docs; never a URL, .. or an odd kind", () => {
  const card = {
    screenshots: ["shots/a.png", "./shots/b.JPG", "/etc/passwd.png", "../up.png", "shots/a.png", 7],
    videos: "clips/run.mp4",
    concepts: [{ screens: [{ url: "https://cdn.example/x.png" }, { url: "concepts/c1.webp" }, { url: "http://x/y.gif" }, {}] }, null, { screens: "no" }],
    doc: "docs/brief.md",
    document: ["notes.txt", "data:image/png;base64,AAA"],
    penFile: "design/app.pen",
    files: ["secrets.env", ".git/config.txt", "ok.gif", "a/../b.png", "C:\\x.png"],
  };
  assert.deepEqual(runner.extractDeliverableAssets(card), [
    "shots/a.png",
    "shots/b.JPG",
    "clips/run.mp4",
    "concepts/c1.webp",
    "docs/brief.md",
    "notes.txt",
    "design/app.pen",
    "ok.gif",
  ]);
  assert.deepEqual(runner.extractDeliverableAssets(null), []);
  assert.deepEqual(runner.extractDeliverableAssets(["a.png"]), []);
});

test("syncProductFiles uploads a card's PNG and MP4 before the card itself, deduped by SHA-256", async () => {
  const f = syncFixture();
  const qa = path.join(f.dev, "acme-qa-wt");
  const outside = path.join(f.top, "outside.png");
  write(outside, "not yours");
  write(path.join(qa, "shots", "home.png"), "PNG-1");
  write(path.join(qa, "clips", "run.mp4"), "MP4-1");
  fs.mkdirSync(path.join(qa, "links"));
  fs.symlinkSync(outside, path.join(qa, "links", "escape.png"));
  writeAged(
    path.join(qa, ".studio", "review-ready.json"),
    JSON.stringify({ screenshots: ["shots/home.png", "shots/missing.png", "links/escape.png"], videos: ["./clips/run.mp4"], concepts: [{ screens: [{ url: "https://x/y.png" }] }] }),
    1
  );
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization });
    return { ok: true, status: 200 };
  };
  const sent = new Map();
  const assetSent = new Map();
  const opts = { config: f.config, root: f.root, sent, assetSent, token: "rt_TOKEN", fetch: fakeFetch, log: () => {}, logState: { last: null }, assetLogState: { last: null } };

  const r = await runner.syncProductFiles(opts);
  assert.equal(r.ok, true);
  assert.deepEqual(r.assets, { sent: 2, failed: 0, status: 200 });
  const urls = calls.map((c) => c.url.replace("https://neo.example", ""));
  assert.deepEqual(urls, ["/api/runners/me/sync-asset", "/api/runners/me/sync-asset", "/api/runners/me/sync-files"]);
  assert.ok(calls.every((c) => c.auth === "Bearer rt_TOKEN"));
  const up = calls.slice(0, 2).map((c) => c.body);
  assert.deepEqual(up.map((b) => [b.slug, b.role, b.path, Buffer.from(b.contentBase64, "base64").toString()]), [
    ["acme", "qa", "shots/home.png", "PNG-1"],
    ["acme", "qa", "clips/run.mp4", "MP4-1"],
  ]);
  assert.deepEqual(calls[2].body.files.map((x) => x.path), [".studio/review-ready.json"]);
  assert.equal(assetSent.get("acme:qa:shots/home.png"), crypto.createHash("sha256").update("PNG-1").digest("hex"));

  // Nothing changed: no call at all.
  calls.length = 0;
  await runner.syncProductFiles(opts);
  assert.equal(calls.length, 0);

  // Only the changed PNG goes again; the card is unchanged so it does not.
  write(path.join(qa, "shots", "home.png"), "PNG-2 bigger");
  await runner.syncProductFiles(opts);
  assert.deepEqual(calls.map((c) => [c.url.endsWith("sync-asset"), c.body.path]), [[true, "shots/home.png"]]);

  // A 404 for assets is non-fatal: the card still goes, the asset is retried next cycle.
  calls.length = 0;
  write(path.join(qa, "clips", "run.mp4"), "MP4-2");
  writeAged(path.join(qa, ".studio", "review-ready.json"), JSON.stringify({ videos: ["clips/run.mp4"] }), 0);
  const notYet = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return url.endsWith("sync-asset") ? { ok: false, status: 404 } : { ok: true, status: 200 };
  };
  const r404 = await runner.syncProductFiles({ ...opts, fetch: notYet });
  assert.equal(r404.ok, true);
  assert.deepEqual(calls.map((c) => c.url.endsWith("sync-asset")), [true, false]);
  assert.notEqual(assetSent.get("acme:qa:clips/run.mp4"), crypto.createHash("sha256").update("MP4-2").digest("hex"));
  calls.length = 0;
  await runner.syncProductFiles(opts);
  assert.deepEqual(calls.map((c) => c.body.path), ["clips/run.mp4"]);
});

test("syncProductFiles sends more than 32 files as batches of at most 32, marking each batch as it lands", async () => {
  const f = syncFixture();
  const roles = [];
  for (let i = 0; i < 70; i++) {
    const dir = path.join(f.root, "acme", "r" + i);
    writeAged(path.join(dir, ".studio", "waiting-on-founder.json"), '{"i":' + i + "}", 1);
    roles.push(dir);
  }
  const sizes = [];
  let fail = false;
  const fakeFetch = async (url, init) => {
    const n = JSON.parse(init.body).files.length;
    sizes.push(n);
    if (fail && sizes.length === 2) return { ok: false, status: 500 };
    return { ok: true, status: 200 };
  };
  const sent = new Map();
  const opts = { config: f.config, root: f.root, sent, assetSent: new Map(), token: "t", fetch: fakeFetch, log: () => {}, logState: { last: null } };
  const r = await runner.syncProductFiles(opts);
  assert.equal(runner.SYNC_BATCH_FILES, 32);
  assert.deepEqual(sizes, [32, 32, 6]);
  assert.deepEqual(r, { ok: true, sent: 70, status: 200 });

  // A failed second batch: the first stays marked, only the rest goes next time.
  for (const dir of roles) writeAged(path.join(dir, ".studio", "waiting-on-founder.json"), '{"v":2}', 0);
  sizes.length = 0;
  fail = true;
  const partial = await runner.syncProductFiles(opts);
  assert.deepEqual(partial, { ok: false, sent: 32, status: 500 });
  fail = false;
  sizes.length = 0;
  await runner.syncProductFiles(opts);
  assert.deepEqual(sizes, [32, 6]);
});

test("preTrustWorktree marks the worktree and repo trusted in ~/.claude.json, keeping every other key, idempotently", () => {
  const home = tmp("trust-home");
  const seatHome = tmp("trust-seat");
  const file = path.join(home, ".claude.json");
  write(file, JSON.stringify({ numStartups: 9, oauthAccount: { emailAddress: "x" }, projects: { "/other": { allowedTools: ["Bash"] }, "/wt": { history: [1], hasTrustDialogAccepted: false } } }));
  fs.chmodSync(file, 0o600);
  const r = runner.preTrustWorktree("claude", "/wt", { repoRoot: "/repo", home, env: { HOME: seatHome } });
  assert.equal(r.status, "updated");
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(d.numStartups, 9);
  assert.deepEqual(d.oauthAccount, { emailAddress: "x" });
  assert.deepEqual(d.projects["/other"], { allowedTools: ["Bash"] });
  assert.deepEqual(d.projects["/wt"], { history: [1], hasTrustDialogAccepted: true });
  assert.deepEqual(d.projects["/repo"], { hasTrustDialogAccepted: true });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // The seat's own HOME gets it too.
  assert.equal(JSON.parse(fs.readFileSync(path.join(seatHome, ".claude.json"), "utf8")).projects["/wt"].hasTrustDialogAccepted, true);
  // Twice: nothing to write.
  const before = fs.readFileSync(file, "utf8");
  assert.equal(runner.preTrustWorktree("claude", "/wt", { repoRoot: "/repo", home, env: { HOME: seatHome } }).status, "present");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  // A broken file is never touched, and nothing throws.
  write(file, "{ not json");
  assert.equal(runner.preTrustWorktree("claude", "/wt", { home }).status, "skipped");
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
  assert.equal(runner.preTrustWorktree("agy", "/wt", { home }).status, "skipped");
});

test("preTrustWorktree adds [projects.\"<dir>\"] trust_level to Codex config.toml once, in the seat's CODEX_HOME", () => {
  const home = tmp("trust-codex");
  const seat = tmp("trust-codex-seat");
  const seatFile = path.join(seat, "config.toml");
  write(seatFile, 'model = "gpt-5"\n\n[projects."/repo"]\n# kept\n\n[mcp_servers.x]\ncommand = "y"\n');
  const r = runner.preTrustWorktree("codex", "/wt", { repoRoot: "/repo", home, env: { CODEX_HOME: seat } });
  assert.equal(r.status, "updated");
  assert.deepEqual(r.files.map((x) => x.file), [seatFile]);
  assert.ok(!fs.existsSync(path.join(home, ".codex", "config.toml")));
  const text = fs.readFileSync(seatFile, "utf8");
  assert.equal(text.match(/\[projects\."\/repo"\]/g).length, 1);
  assert.equal(text.match(/\[projects\."\/wt"\]/g).length, 1);
  assert.match(text, /\[projects\."\/repo"\]\ntrust_level = "trusted"\n# kept/);
  assert.match(text, /\[projects\."\/wt"\]\ntrust_level = "trusted"\n$/);
  assert.match(text, /^model = "gpt-5"\n/);
  assert.match(text, /\[mcp_servers\.x\]\ncommand = "y"/);
  // Idempotent.
  assert.equal(runner.preTrustWorktree("codex", "/wt", { repoRoot: "/repo", home, env: { CODEX_HOME: seat } }).status, "present");
  assert.equal(fs.readFileSync(seatFile, "utf8"), text);
  // No seat: ~/.codex/config.toml, created. An owner's explicit trust_level is kept.
  write(path.join(home, ".codex", "config.toml"), "[projects.'/wt']\ntrust_level = \"untrusted\"\n");
  assert.equal(runner.preTrustWorktree("codex", "/wt", { home }).status, "present");
  assert.equal(runner.preTrustWorktree("codex", "/new", { home }).status, "updated");
  const own = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.match(own, /trust_level = "untrusted"/);
  assert.match(own, /\[projects\."\/new"\]\ntrust_level = "trusted"/);
});

test("setupSession pre-trusts the folder after the seat is applied and before the pane starts", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  const body = src.slice(src.indexOf("async function setupSession"), src.indexOf("function settle("));
  const trust = body.indexOf("preTrustWorktree(cli.name, cwd,");
  assert.ok(trust > body.indexOf("await applySeatEnv("));
  assert.ok(trust < body.indexOf('"respawn-pane"'));
});

test("keepTmuxSocketFresh bumps the socket's mtime so macOS /tmp cleanup never sees it as stale, and never throws", () => {
  const dir = tmp("tmux-fresh");
  const sock = path.join(dir, "default");
  write(sock, "");
  const old = new Date(Date.now() - 5 * 24 * 3600 * 1000);
  fs.utimesSync(sock, old, old);
  const now = Date.now();
  assert.equal(runner.keepTmuxSocketFresh({ sockPath: sock, now }), true);
  assert.ok(Math.abs(fs.statSync(sock).mtimeMs - now) < 2000);
  assert.ok(Math.abs(fs.statSync(sock).atimeMs - now) < 2000);
  assert.equal(runner.keepTmuxSocketFresh({ sockPath: path.join(dir, "gone") }), false);
  assert.equal(runner.keepTmuxSocketFresh({ sockPath: null }), false);
  assert.equal(runner.tmuxSocketPath({ TMUX_TMPDIR: "/x" }, 501), "/x/tmux-501/default");
  assert.equal(runner.tmuxSocketPath({}, 501), "/tmp/tmux-501/default");
  assert.equal(runner.tmuxSocketPath({ TMUX_SOCKET: "/y" }, 501), null);
  assert.equal(runner.tmuxSocketPath({}, null), null);
});

test("findDefaultTmuxServers keeps daemonised default servers and skips -L/-S servers and clients", () => {
  const ps = {
    1007: "    1 /opt/homebrew/bin/tmux new-session -d -s studio__a__b -c /x zsh -lc 'ls -L /tmp'",
    2001: "    1 tmux -L neo-runner-test-123 new-session -d -s x",
    2002: "    1 tmux -uS /tmp/other new-session -d",
    2003: "  777 tmux attach -t studio__a__b",
    2004: "    1 tmux -f /etc/tmux.conf -L x new-session",
  };
  const run = (cmd, args) => {
    if (cmd === "pgrep") return Object.keys(ps).join("\n") + "\n";
    return ps[args[args.length - 1]];
  };
  assert.deepEqual(runner.findDefaultTmuxServers({ run, uid: 501 }), [1007]);
  assert.deepEqual(runner.findDefaultTmuxServers({ run: () => { throw new Error("no match"); }, uid: 501 }), []);
  assert.equal(runner.tmuxArgsUseCustomSocket("tmux -f conf new-session -L"), false, "-L after the command is not a tmux flag");
});

test("healTmuxSocket sends SIGUSR1 to the one live default server when its socket was unlinked, once a minute", () => {
  const sock = path.join(tmp("tmux-heal"), "default");
  const kills = [];
  const logs = [];
  const state = { last: -Infinity };
  const base = { sockPath: sock, state, servers: () => [1007], kill: (pid, sig) => kills.push([pid, sig]), log: (l) => logs.push(l) };
  const r = runner.healTmuxSocket({ ...base, now: 1_000_000 });
  assert.deepEqual(r, { healed: true, pid: 1007 });
  assert.deepEqual(kills, [[1007, "SIGUSR1"]]);
  assert.deepEqual(logs, ["neo-runner: recreated missing tmux socket via SIGUSR1 (pid 1007)"]);
  // Cooldown: not again within 60 s, again after.
  assert.equal(runner.healTmuxSocket({ ...base, now: 1_000_000 + 59_000 }).reason, "cooldown");
  assert.equal(kills.length, 1);
  assert.equal(runner.healTmuxSocket({ ...base, now: 1_000_000 + 61_000 }).healed, true);
  assert.equal(kills.length, 2);
  // Socket present: nothing to do. No server or two servers: nothing signalled.
  write(sock, "");
  assert.equal(runner.healTmuxSocket({ ...base, state: { last: -Infinity } }).reason, "present");
  fs.rmSync(sock);
  assert.equal(runner.healTmuxSocket({ ...base, state: { last: -Infinity }, servers: () => [] }).reason, "none");
  assert.equal(runner.healTmuxSocket({ ...base, state: { last: -Infinity }, servers: () => [1, 2] }).reason, "ambiguous");
  assert.equal(runner.healTmuxSocket({ ...base, sockPath: null }).reason, "off");
  // A test server on -L is never a candidate, end to end through findDefaultTmuxServers.
  const run = (cmd, args) => (cmd === "pgrep" ? "2001\n" : "    1 tmux -L neo-runner-test-9 new-session -d");
  assert.equal(runner.healTmuxSocket({ ...base, state: { last: -Infinity }, servers: () => runner.findDefaultTmuxServers({ run, uid: 501 }) }).reason, "none");
  assert.equal(kills.length, 2);
});

test("a real tmux server recreates its unlinked socket on SIGUSR1", { skip: !fs.existsSync("/opt/homebrew/bin/tmux") && !fs.existsSync("/usr/local/bin/tmux") }, async () => {
  const dir = tmp("tmux-usr1");
  const sock = path.join(dir, "s");
  execFileSync("tmux", ["-S", sock, "new-session", "-d", "-s", "x", "sleep 60"]);
  try {
    const pid = Number(execFileSync("tmux", ["-S", sock, "display-message", "-p", "#{pid}"], { encoding: "utf8" }).trim());
    fs.rmSync(sock);
    assert.throws(() => execFileSync("tmux", ["-S", sock, "has-session", "-t", "=x"], { stdio: "pipe" }));
    const r = runner.healTmuxSocket({ sockPath: sock, state: { last: -Infinity }, servers: () => [pid], log: () => {} });
    assert.equal(r.healed, true);
    for (let i = 0; i < 40 && !fs.existsSync(sock); i++) await new Promise((res) => setTimeout(res, 50));
    execFileSync("tmux", ["-S", sock, "has-session", "-t", "=x"]);
  } finally {
    try {
      execFileSync("tmux", ["-S", sock, "kill-server"], { stdio: "pipe" });
    } catch {}
  }
});

// ------------------------------------------------------------------ 0.4.3: cards posted straight to Neo keep their media

const STUDIO_TEAM = path.join(ROOT, "bin", "studio-team");

/**
 * Run bin/studio-team with a stand-in fetch (preloaded with --import) that records every call to a file and answers
 * sync-asset with assetStatus and the deliverable POST with a card. No network, no real Neo.
 */
function runStudioTeam(args, { home, cwd, env = {}, assetStatus = 200, assetError = null, assetSequence = [] }) {
  const dir = tmp("team-fetch");
  const log = path.join(dir, "calls.jsonl");
  const preload = path.join(dir, "fetch.mjs");
  fs.writeFileSync(
    preload,
    `import fs from "node:fs";
const sequence = ${JSON.stringify(assetSequence)};
let assetCalls = 0;
globalThis.fetch = async (url, init = {}) => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null }) + "\\n");
  if (String(url).endsWith("/sync-asset")) {
    const step = sequence[assetCalls++];
    if (step === "reset") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } });
    if (typeof step === "number") return new Response(JSON.stringify(step < 300 ? { ok: true } : { error: "upstream" }), { status: step, headers: { "content-type": "application/json" } });
  }
  const reply = String(url).endsWith("/sync-asset")
    ? { status: ${assetStatus}, body: ${assetError === null ? `{ ok: ${assetStatus} < 300 }` : `{ error: ${JSON.stringify(assetError)} }`} }
    : { status: 201, body: { deliverable: { id: "dlv_test", title: "t", kind: "doc" } } };
  return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
};
`
  );
  const r = spawnSync(process.execPath, ["--import", preload, STUDIO_TEAM, ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, STUDIO_LEAD_TOKEN: "lead_TOKEN", ...env },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { code: r.status, out: r.stdout, err: r.stderr, calls };
}

/** A paired Mac (remote Neo, runner token in ~/.neo-runner/token) with a mapped repo and its fe sibling worktree. */
function teamFixture(base = "https://neo.example") {
  const home = tmp("team-home");
  const dev = path.join(home, "Development");
  const repo = path.join(dev, "thebitcoinstrip");
  const fe = path.join(dev, "thebitcoinstrip-fe-wt");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  write(path.join(fe, ".git"), "gitdir: " + path.join(repo, ".git", "worktrees", "fe") + "\n");
  write(path.join(home, ".neo-runner", "config.json"), JSON.stringify({ base, runnerId: "run_1", workspaceMap: { thebitcoinstrip: repo } }));
  write(path.join(home, ".neo-runner", "token"), "rt_SECRET_TOKEN\n");
  write(path.join(fe, ".studio", "deliverables", "s3", "hud.png"), "PNG-HUD");
  write(path.join(fe, ".studio", "deliverables", "s3", "run.webm"), "WEBM-RUN");
  write(path.join(fe, "docs", "notes.md"), "# notes");
  return { home, dev, repo, fe };
}

test("studio-team review uploads --screenshots, --videos and --doc to sync-asset with the runner token before the card", () => {
  const f = teamFixture();
  const r = runStudioTeam(
    ["review", "--title", "Stage 3 HUD", "--screenshots", ".studio/deliverables/s3/hud.png", "--videos", "./.studio/deliverables/s3/run.webm", "--doc", "docs/notes.md"],
    { home: f.home, cwd: path.join(f.fe, "docs") }
  );
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  const urls = r.calls.map((c) => c.url);
  assert.deepEqual(urls, [
    "https://neo.example/api/runners/me/sync-asset",
    "https://neo.example/api/runners/me/sync-asset",
    "https://neo.example/api/runners/me/sync-asset",
    "https://neo.example/api/lead/deliverables",
  ]);
  const ups = r.calls.slice(0, 3);
  for (const c of ups) {
    assert.equal(c.headers.authorization, "Bearer rt_SECRET_TOKEN");
    assert.equal(c.method, "POST");
  }
  // Slug from workspaceMap, role from the sibling worktree's name; paths as the card names them, from the worktree root, smallest first.
  assert.deepEqual(
    ups.map((c) => [c.body.slug, c.body.role, c.body.path, Buffer.from(c.body.contentBase64, "base64").toString(), c.body.sha256]),
    [
      ["thebitcoinstrip", "fe", ".studio/deliverables/s3/hud.png", "PNG-HUD", crypto.createHash("sha256").update("PNG-HUD").digest("hex")],
      ["thebitcoinstrip", "fe", "docs/notes.md", "# notes", crypto.createHash("sha256").update("# notes").digest("hex")],
      ["thebitcoinstrip", "fe", ".studio/deliverables/s3/run.webm", "WEBM-RUN", crypto.createHash("sha256").update("WEBM-RUN").digest("hex")],
    ]
  );
  // The card itself goes with the lead token and never carries the runner token.
  const card = r.calls[3];
  assert.equal(card.headers["x-studio-lead-token"], "lead_TOKEN");
  assert.ok(!JSON.stringify(card).includes("rt_SECRET_TOKEN"));
  assert.deepEqual(card.body.screenshots, [".studio/deliverables/s3/hud.png"]);
  assert.equal(card.body.docPath, "docs/notes.md");
});

test("studio-team review: STUDIO_PRODUCT_SLUG/STUDIO_ROLE win, a failed or missing upload warns without the token, the card still goes", () => {
  const f = teamFixture();
  const outside = path.join(f.home, "secret.png");
  write(outside, "NOT YOURS");
  fs.symlinkSync(outside, path.join(f.fe, "escape.png"));
  write(path.join(f.fe, "big.png"), "");
  fs.truncateSync(path.join(f.fe, "big.png"), 15 * 1024 * 1024 + 1);
  const r = runStudioTeam(
    ["review", "--title", "t", "--screenshots", ".studio/deliverables/s3/hud.png,escape.png,missing.png,../x.png,https://cdn/x.png,big.png", "--pen", "design.pen"],
    { home: f.home, cwd: f.fe, env: { STUDIO_PRODUCT_SLUG: "bitcoin-strip", STUDIO_ROLE: "qa" }, assetStatus: 500 }
  );
  assert.equal(r.code, 0, r.err);
  const ups = r.calls.filter((c) => c.url.endsWith("/sync-asset"));
  // A 500 is retried twice (three tries), then the card still goes.
  assert.deepEqual(ups.map((c) => [c.body.slug, c.body.role, c.body.path]), Array(3).fill(["bitcoin-strip", "qa", ".studio/deliverables/s3/hud.png"]));
  assert.ok(r.calls.at(-1).url.endsWith("/api/lead/deliverables"), "the card is posted even when an upload fails");
  assert.match(r.err, /warning: uploading \.studio\/deliverables\/s3\/hud\.png to Neo answered HTTP 500 after 3 tries/);
  assert.match(r.err, /escape\.png is not a file in this worktree/);
  assert.match(r.err, /missing\.png is not a file in this worktree/);
  assert.match(r.err, /design\.pen is not a file in this worktree/);
  assert.match(r.err, /big\.png is over 15 MB/);
  assert.ok(!r.err.includes("rt_SECRET_TOKEN") && !r.out.includes("rt_SECRET_TOKEN"));
});

test("studio-team review uploads nothing to a loopback Neo or without a runner token, and reads config from the real home", () => {
  for (const base of ["http://127.0.0.1:4310", "http://localhost:4310"]) {
    const f = teamFixture(base);
    const r = runStudioTeam(["review", "--title", "t", "--screenshots", ".studio/deliverables/s3/hud.png"], { home: f.home, cwd: f.fe });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.calls.map((c) => c.url), [base + "/api/lead/deliverables"]);
  }
  const f = teamFixture();
  fs.rmSync(path.join(f.home, ".neo-runner", "token"));
  const r = runStudioTeam(["review", "--title", "t", "--screenshots", ".studio/deliverables/s3/hud.png"], { home: f.home, cwd: f.fe });
  assert.deepEqual(r.calls.map((c) => c.url.replace("https://neo.example", "")), ["/api/lead/deliverables"]);
  // An older config carrying runnerToken still works.
  const cfg = JSON.parse(fs.readFileSync(path.join(f.home, ".neo-runner", "config.json"), "utf8"));
  write(path.join(f.home, ".neo-runner", "config.json"), JSON.stringify({ ...cfg, runnerToken: "rt_FROM_CONFIG" }));
  const r2 = runStudioTeam(["review", "--title", "t", "--screenshots", ".studio/deliverables/s3/hud.png"], { home: f.home, cwd: f.fe });
  assert.equal(r2.calls[0].headers.authorization, "Bearer rt_FROM_CONFIG");
  // The source falls back to os.userInfo().homedir for a rotated seat's HOME.
  const src = fs.readFileSync(STUDIO_TEAM, "utf8");
  assert.match(src.slice(src.indexOf("function readRunnerConfig"), src.indexOf("function pairedNeoBase")), /os\.userInfo\(\)\.homedir/);
});

test("syncProductFiles finds .studio/deliverables/** in a sibling git worktree (thebitcoinstrip-fe-wt), SHA-256 deduped, no symlink or traversal", { skip: spawnSync("git", ["--version"]).status !== 0 }, async () => {
  const top = tmp("wt-sync");
  const dev = path.join(top, "Development");
  const repo = path.join(dev, "thebitcoinstrip");
  const root = path.join(top, "NeoWorkspaces");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  git("init", "-q", "-b", "main");
  write(path.join(repo, "README.md"), "x");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const fe = path.join(dev, "thebitcoinstrip-fe-wt");
  git("worktree", "add", "-q", "-b", "agent/fe", fe);
  // A worktree elsewhere, named only by its agent/<role> branch: found through "git worktree list".
  const engine = path.join(top, "elsewhere", "stage3");
  git("worktree", "add", "-q", "-b", "agent/engine", engine);
  // A worktree with no role in its name or branch: never guessed at.
  git("worktree", "add", "-q", "-b", "scratch", path.join(top, "elsewhere", "scratch"));
  // The slug differs from the repo's folder name, so the fe sibling is found only by the repo name or git.
  const config = { base: "https://neo.example", workspaceMap: { "bitcoin-strip": repo } };

  const ps = await runner.productDirsAsync(config, root);
  const p = ps.find((x) => x.slug === "bitcoin-strip");
  assert.deepEqual(p.roles.map((r) => [r.role, r.dir]).sort(), [["engine", fs.realpathSync(engine)], ["fe", fe]].sort());

  write(path.join(fe, ".studio", "deliverables", "stage3", "hud.png"), "PNG-1");
  write(path.join(fe, ".studio", "deliverables", "stage3", "clips", "run.mp4"), "MP4-1");
  write(path.join(fe, ".studio", "deliverables", "stage3", "notes.md"), "# notes");
  write(path.join(fe, ".studio", "deliverables", "stage3", "script.js"), "nope"); // not an asset kind
  write(path.join(fe, ".studio", "deliverables", "a", "b", "c", "too-deep.png"), "deep"); // past depth 3
  write(path.join(fe, ".studio", "deliverables", "node_modules", "x.png"), "nm");
  const outside = path.join(top, "secret.png");
  write(outside, "SECRET");
  fs.symlinkSync(outside, path.join(fe, ".studio", "deliverables", "stage3", "leak.png"));
  fs.symlinkSync(top, path.join(fe, ".studio", "deliverables", "linkdir"));
  write(path.join(engine, ".studio", "deliverables", "e.webp"), "WEBP");

  // Depth 3 under deliverables: a/b/c/too-deep.png (depth 4) is out; no node_modules, no symlinks, no .js.
  assert.deepEqual(runner.listDeliverableAssets(fe), [".studio/deliverables/stage3/clips/run.mp4", ".studio/deliverables/stage3/hud.png", ".studio/deliverables/stage3/notes.md"]);

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization });
    return { ok: true, status: 200 };
  };
  const assetSent = new Map();
  const opts = { config, root, sent: new Map(), assetSent, token: "rt_TOKEN", fetch: fakeFetch, log: () => {}, logState: { last: null }, assetLogState: { last: null } };
  const r = await runner.syncProductFiles(opts);
  assert.equal(r.ok, true);
  const ups = calls.filter((c) => c.url.endsWith("/sync-asset"));
  assert.ok(ups.every((c) => c.auth === "Bearer rt_TOKEN"));
  assert.deepEqual(ups.map((c) => [c.body.slug, c.body.role, c.body.path]).sort(), [
    ["bitcoin-strip", "engine", ".studio/deliverables/e.webp"],
    ["bitcoin-strip", "fe", ".studio/deliverables/stage3/clips/run.mp4"],
    ["bitcoin-strip", "fe", ".studio/deliverables/stage3/hud.png"],
    ["bitcoin-strip", "fe", ".studio/deliverables/stage3/notes.md"],
  ]);
  const hud = ups.find((c) => c.body.path.endsWith("hud.png")).body;
  assert.equal(hud.sha256, crypto.createHash("sha256").update("PNG-1").digest("hex"));
  assert.equal(Buffer.from(hud.contentBase64, "base64").toString(), "PNG-1");
  assert.ok(!ups.some((c) => Buffer.from(c.body.contentBase64, "base64").toString() === "SECRET"));

  // Unchanged: nothing goes again. Changed: only that file.
  calls.length = 0;
  await runner.syncProductFiles(opts);
  assert.equal(calls.length, 0);
  write(path.join(fe, ".studio", "deliverables", "stage3", "hud.png"), "PNG-2 changed");
  await runner.syncProductFiles(opts);
  assert.deepEqual(calls.map((c) => [c.body.role, c.body.path]), [["fe", ".studio/deliverables/stage3/hud.png"]]);

  // A review-ready.json naming the same file does not upload it twice in one pass.
  calls.length = 0;
  write(path.join(fe, ".studio", "deliverables", "stage3", "hud.png"), "PNG-3");
  write(path.join(fe, ".studio", "review-ready.json"), JSON.stringify({ screenshots: [".studio/deliverables/stage3/hud.png", "../../secret.png"] }));
  await runner.syncProductFiles(opts);
  assert.deepEqual(calls.filter((c) => c.url.endsWith("/sync-asset")).map((c) => c.body.path), [".studio/deliverables/stage3/hud.png"]);
});

test("listDeliverableAssets stops at 60 files, and a symlinked .studio or deliverables folder is never walked", () => {
  const wt = tmp("deliv-cap");
  for (let i = 0; i < 75; i++) write(path.join(wt, ".studio", "deliverables", "shots", "s" + String(i).padStart(3, "0") + ".png"), "p" + i);
  const list = runner.listDeliverableAssets(wt);
  assert.equal(list.length, runner.DELIVERABLES_MAX_FILES);
  assert.equal(list[0], ".studio/deliverables/shots/s000.png");
  const other = tmp("deliv-link");
  fs.symlinkSync(path.join(wt, ".studio"), path.join(other, ".studio"));
  assert.deepEqual(runner.listDeliverableAssets(other), []);
  const third = tmp("deliv-link2");
  fs.mkdirSync(path.join(third, ".studio"));
  fs.symlinkSync(path.join(wt, ".studio", "deliverables"), path.join(third, ".studio", "deliverables"));
  assert.deepEqual(runner.listDeliverableAssets(third), []);
});

// ------------------------------------------------------------------ 0.4.4: one bad asset never blocks the rest

/** A product with a small PNG, a medium PNG and a big MP4 under .studio/deliverables (alphabetically the MP4 first). */
function assetOrderFixture() {
  const f = syncFixture();
  const qa = path.join(f.dev, "acme-qa-wt");
  const d = path.join(qa, ".studio", "deliverables");
  write(path.join(d, "dead-air-gameplay-web.mp4"), "M".repeat(50000));
  write(path.join(d, "dead-air-trigger-banner.png"), "B".repeat(2000));
  write(path.join(d, "dead-air-turbo.png"), "T".repeat(500));
  return { ...f, qa };
}

const assetOpts = (f, fetch, extra = {}) => ({
  config: f.config,
  root: f.root,
  sent: new Map(),
  assetSent: new Map(),
  assetBackoff: new Map(),
  sleep: async () => {},
  token: "rt_SECRET_TOKEN",
  fetch,
  log: () => {},
  logState: { last: null },
  assetLogState: { last: null },
  ...extra,
});

test("syncProductFiles uploads small PNGs before a large MP4, whatever their names", async () => {
  const f = assetOrderFixture();
  const paths = [];
  const fakeFetch = async (url, init) => {
    if (url.endsWith("/sync-asset")) paths.push(JSON.parse(init.body).path);
    return { ok: true, status: 200 };
  };
  const r = await runner.syncProductFiles(assetOpts(f, fakeFetch));
  assert.equal(r.ok, true);
  assert.deepEqual(paths, [
    ".studio/deliverables/dead-air-turbo.png",
    ".studio/deliverables/dead-air-trigger-banner.png",
    ".studio/deliverables/dead-air-gameplay-web.mp4",
  ]);
});

test("an ERR_HTTP2_STREAM_ERROR on one MP4 retries it once, still uploads every PNG, then backs that MP4 off", async () => {
  const f = assetOrderFixture();
  // Push the MP4 to the front by size so a loop abort would have skipped both PNGs.
  write(path.join(f.qa, ".studio", "deliverables", "dead-air-gameplay-web.mp4"), "M");
  write(path.join(f.qa, ".studio", "deliverables", "zz-late.png"), "Z".repeat(3000));
  const paths = [];
  let sleeps = 0;
  const streamErr = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("stream reset"), { code: "ERR_HTTP2_STREAM_ERROR" }) });
  const fakeFetch = async (url, init) => {
    if (!url.endsWith("/sync-asset")) return { ok: true, status: 200 };
    const p = JSON.parse(init.body).path;
    paths.push(p);
    if (p.endsWith(".mp4")) throw streamErr();
    return { ok: true, status: 200 };
  };
  const lines = [];
  let clock = 1000000;
  const opts = assetOpts(f, fakeFetch, { sleep: async (ms) => { assert.equal(ms, 300); sleeps++; }, log: (m) => lines.push(m), now: () => clock });
  const r = await runner.syncProductFiles(opts);
  assert.equal(r.ok, true);
  assert.deepEqual(r.assets, { sent: 3, failed: 1, status: 200 });
  assert.deepEqual(paths, [
    ".studio/deliverables/dead-air-gameplay-web.mp4",
    ".studio/deliverables/dead-air-gameplay-web.mp4",
    ".studio/deliverables/dead-air-turbo.png",
    ".studio/deliverables/dead-air-trigger-banner.png",
    ".studio/deliverables/zz-late.png",
  ]);
  assert.equal(sleeps, 1);
  assert.ok(lines.some((l) => l.includes("dead-air-gameplay-web.mp4 (qa)") && l.includes("ERR_HTTP2_STREAM_ERROR")));
  assert.ok(lines.every((l) => !l.includes("rt_SECRET_TOKEN")));

  // Within its 60s backoff the MP4 is not tried again; after it, it is, and a success clears the backoff.
  paths.length = 0;
  clock += 30000;
  await runner.syncProductFiles(opts);
  assert.deepEqual(paths, []);
  clock += 31000;
  const fine = async (url, init) => {
    if (url.endsWith("/sync-asset")) paths.push(JSON.parse(init.body).path);
    return { ok: true, status: 200 };
  };
  await runner.syncProductFiles({ ...opts, fetch: fine });
  assert.deepEqual(paths, [".studio/deliverables/dead-air-gameplay-web.mp4"]);
  assert.equal(opts.assetBackoff.size, 0);
});

test("backoff for a failing asset grows 60s, 120s, 300s and resets when the file changes", async () => {
  const f = assetOrderFixture();
  let clock = 0;
  const fails = async (url, init) => {
    if (url.endsWith("/sync-asset") && JSON.parse(init.body).path.endsWith(".mp4")) return { ok: false, status: 502, text: async () => "bad gateway" };
    return { ok: true, status: 200 };
  };
  const opts = assetOpts(f, fails, { now: () => clock });
  const key = "acme:qa:.studio/deliverables/dead-air-gameplay-web.mp4";
  await runner.syncProductFiles(opts);
  assert.equal(opts.assetBackoff.get(key).until, 60000);
  clock = 60000;
  await runner.syncProductFiles(opts);
  assert.equal(opts.assetBackoff.get(key).until, 180000);
  clock = 180000;
  await runner.syncProductFiles(opts);
  assert.equal(opts.assetBackoff.get(key).until, 480000);
  clock = 480000;
  await runner.syncProductFiles(opts);
  assert.equal(opts.assetBackoff.get(key).until, 780000);
  // A new version of the file is tried at once.
  write(path.join(f.qa, ".studio", "deliverables", "dead-air-gameplay-web.mp4"), "new");
  clock = 480001;
  const seen = [];
  await runner.syncProductFiles({ ...opts, fetch: async (url, init) => (url.endsWith("/sync-asset") && seen.push(JSON.parse(init.body).path), { ok: true, status: 200 }) });
  assert.deepEqual(seen, [".studio/deliverables/dead-air-gameplay-web.mp4"]);
});

test("a 400 logs the file path, role and Neo's error without the token, retries once and carries on", async () => {
  const f = assetOrderFixture();
  const paths = [];
  const fakeFetch = async (url, init) => {
    if (!url.endsWith("/sync-asset")) return { ok: true, status: 200 };
    const p = JSON.parse(init.body).path;
    paths.push(p);
    if (p.endsWith("trigger-banner.png"))
      return { ok: false, status: 400, text: async () => JSON.stringify({ error: "path not allowed: rt_SECRET_TOKEN\n" + "x".repeat(400) }) };
    return { ok: true, status: 200 };
  };
  const lines = [];
  const r = await runner.syncProductFiles(assetOpts(f, fakeFetch, { log: (m) => lines.push(m) }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.assets, { sent: 2, failed: 1, status: 200 });
  assert.deepEqual(paths, [
    ".studio/deliverables/dead-air-turbo.png",
    ".studio/deliverables/dead-air-trigger-banner.png",
    ".studio/deliverables/dead-air-trigger-banner.png",
    ".studio/deliverables/dead-air-gameplay-web.mp4",
  ]);
  const line = lines.find((l) => l.includes("answered 400"));
  assert.ok(line, lines.join("\n"));
  assert.match(line, /review asset \.studio\/deliverables\/dead-air-trigger-banner\.png \(qa\) answered 400: path not allowed: \[token\] x+;/);
  assert.ok(lines.every((l) => !l.includes("rt_SECRET_TOKEN")));
  assert.ok(line.length < 400);
});

test("a host that cannot be reached at all stops the asset pass; three network failures in a row do too", async () => {
  const f = assetOrderFixture();
  let n = 0;
  const refused = async (url) => {
    if (url.endsWith("/sync-asset")) {
      n++;
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }
    return { ok: true, status: 200 };
  };
  const r = await runner.syncProductFiles(assetOpts(f, refused));
  assert.equal(n, 1);
  assert.equal(r.assets.reason, "network");

  const g = assetOrderFixture();
  write(path.join(g.qa, ".studio", "deliverables", "zz-fourth.png"), "F".repeat(60000));
  n = 0;
  const reset = async (url) => {
    if (url.endsWith("/sync-asset")) {
      n++;
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } });
    }
    return { ok: true, status: 200 };
  };
  const r2 = await runner.syncProductFiles(assetOpts(g, reset));
  assert.equal(n, 6); // three files, two tries each; the fourth is never tried
  assert.equal(r2.assets.reason, "network");
});

test("studio-team review uploads smallest first and a 400 names the file and Neo's error, never the token", () => {
  const f = teamFixture();
  write(path.join(f.fe, "big.mp4"), "V".repeat(5000));
  const r = runStudioTeam(["review", "--title", "t", "--videos", "big.mp4", "--screenshots", ".studio/deliverables/s3/hud.png"], {
    home: f.home,
    cwd: f.fe,
    assetStatus: 400,
    assetError: "bad path rt_SECRET_TOKEN",
  });
  assert.equal(r.code, 0, r.err);
  const ups = r.calls.filter((c) => c.url.endsWith("/sync-asset")).map((c) => c.body.path);
  assert.deepEqual(ups, [...Array(3).fill(".studio/deliverables/s3/hud.png"), ...Array(3).fill("big.mp4")]);
  assert.match(r.err, /uploading \.studio\/deliverables\/s3\/hud\.png to Neo answered HTTP 400: bad path \[token\]/);
  assert.match(r.err, /uploading big\.mp4 to Neo answered HTTP 400/);
  assert.ok(r.calls.at(-1).url.endsWith("/api/lead/deliverables"));
  assert.ok(!r.err.includes("rt_SECRET_TOKEN") && !r.out.includes("rt_SECRET_TOKEN"));
});

// ------------------------------------------------------------------ 0.4.5: ephemeral worker worktrees and studio-team workers

test("isEphemeralWorkerRole: only <parent>-w-<name>, never a standing role", () => {
  for (const r of ["engine-w-dead-air", "fe-w-hud", "be-w-1", "qa-w-smoke"]) assert.equal(runner.isEphemeralWorkerRole(r), true, r);
  for (const r of ["lead", "ned", "whip", "engine", "qa", "fe", "be", "lead-w-x", "ned-w-x", "whip-w-x", "engine-w-", "w-x", "-w-x", "engine/w-x", "../engine-w-x", "", null]) {
    assert.equal(runner.isEphemeralWorkerRole(r), false, String(r));
  }
});

const GIT_ID = { ...NO_GLOBAL_GIT, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

/** A HOME with ~/.neo-runner/config.json mapping "space" to a git repo with one commit. */
function workerHome() {
  const home = tmp("worker-home");
  const repo = path.join(home, "Development", "space");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: GIT_ID });
  write(path.join(repo, "README.md"), "# space\n");
  execFileSync("git", ["-C", repo, "add", "."], { env: GIT_ID });
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"], { env: GIT_ID });
  write(path.join(home, ".neo-runner", "config.json"), JSON.stringify({ base: "https://neo.example", workspaceMap: { space: repo } }));
  return { home, repo, root: path.join(home, "NeoWorkspaces") };
}

/** Run a script against lib/runner.mjs with its own HOME and a tmux socket nowhere near the real one. */
function runWithHome(home, body) {
  const script = "const r = await import(" + JSON.stringify(path.join(ROOT, "lib", "runner.mjs")) + ");\n" + body;
  const tmuxDir = tmp("worker-tmux");
  const m = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...GIT_ID, HOME: home, TMUX_TMPDIR: tmuxDir, TMUX_SOCKET: path.join(tmuxDir, "none") },
  });
  assert.equal(m.status, 0, m.stderr);
  return JSON.parse(m.stdout);
}

test("killSession with removeWorktree removes an ephemeral worker's worktree and merged branch, idempotently", { skip: spawnSync("git", ["--version"]).status !== 0 }, () => {
  const { home, repo, root } = workerHome();
  const out = runWithHome(
    home,
    `const config = r.readConfig();
const wt = await r.workspaceFor("space", "engine-w-dead-air", config);
const kill = (role, extra = {}) => r.handlers.killSession({ tmuxSessionName: "studio__space__" + role, removeWorktree: true, slug: "space", role, ...extra });
const first = await kill("engine-w-dead-air");
await r.settleWorktreeRemovals();
const again = await kill("engine-w-dead-air");
await r.settleWorktreeRemovals();
process.stdout.write(JSON.stringify({ wt, first, again }));`
  );
  const target = path.join(root, "space", "engine-w-dead-air");
  assert.equal(out.wt, target);
  assert.equal(out.first.killed, true);
  assert.equal(out.first.worktree.removing, true, "the removal runs in the background");
  assert.equal(out.first.worktree.target, target);
  assert.equal(out.again.killed, true, "a folder already gone is fine");
  assert.ok(!out.again.worktree.refused);
  assert.ok(!fs.existsSync(target));
  assert.ok(fs.existsSync(path.join(repo, "README.md")), "the mapped repo is untouched");
  assert.ok(!bareGit(repo, ["worktree", "list"]).includes("engine-w-dead-air"));
  assert.equal(bareGit(repo, ["branch", "--list", "agent/engine-w-dead-air"]).trim(), "");
});

test("killSession with removeWorktree keeps a worker branch with unmerged commits (branch -d, never -D)", { skip: spawnSync("git", ["--version"]).status !== 0 }, () => {
  const { home, repo } = workerHome();
  const out = runWithHome(
    home,
    `const wt = await r.workspaceFor("space", "fe-w-hud", r.readConfig());
const { execFileSync } = await import("node:child_process");
const fs = await import("node:fs");
fs.writeFileSync(wt + "/hud.js", "x");
execFileSync("git", ["-C", wt, "add", "."]);
execFileSync("git", ["-C", wt, "commit", "-q", "-m", "hud"]);
const res = await r.handlers.killSession({ tmuxSessionName: "studio__space__fe-w-hud", removeWorktree: true, slug: "space", role: "fe-w-hud" });
await r.settleWorktreeRemovals();
process.stdout.write(JSON.stringify({ wt, res }));`
  );
  assert.equal(out.res.worktree.removing, true);
  assert.ok(!fs.existsSync(out.wt));
  assert.match(bareGit(repo, ["branch", "--list", "agent/fe-w-hud"]), /agent\/fe-w-hud/);
});

test("killSession refuses to remove lead, engine or a traversal, and never fails the kill", { skip: spawnSync("git", ["--version"]).status !== 0 }, () => {
  const { home, repo, root } = workerHome();
  const out = runWithHome(
    home,
    `const config = r.readConfig();
await r.workspaceFor("space", "lead", config);
await r.workspaceFor("space", "engine", config);
const res = {};
for (const [slug, role] of [["space", "lead"], ["space", "engine"], ["space", "../space"], ["..", "engine-w-x"], ["space", "engine-w-x/../../lead"]]) {
  res[slug + "|" + role] = await r.handlers.killSession({ tmuxSessionName: "studio__space__engine-w-x", removeWorktree: true, slug, role });
}
res.plain = await r.handlers.killSession({ tmuxSessionName: "studio__space__engine", slug: "space", role: "engine" });
await r.settleWorktreeRemovals();
process.stdout.write(JSON.stringify(res));`
  );
  for (const [k, v] of Object.entries(out)) {
    if (k === "plain") continue;
    assert.equal(v.killed, true, k);
    assert.equal(v.worktree.removed, false, k);
    assert.match(v.worktree.refused, /refused/, k);
  }
  assert.equal(out.plain, true, "without removeWorktree killSession is unchanged");
  for (const role of ["lead", "engine"]) assert.ok(fs.existsSync(path.join(root, "space", role, "README.md")), role + " kept");
  assert.match(bareGit(repo, ["worktree", "list"]), /space\/lead/);
});

test("removeWorkerWorktree refuses a worker folder that is a symlink out of <root>/<slug>/ or onto the mapped repo", async () => {
  const root = tmp("worker-root");
  const outside = tmp("worker-outside");
  write(path.join(outside, "keep.txt"), "keep");
  const repo = gitRepo("worker-mapped");
  write(path.join(repo, "keep.txt"), "keep");
  fs.mkdirSync(path.join(root, "space"), { recursive: true });
  fs.symlinkSync(outside, path.join(root, "space", "engine-w-evil"));
  fs.symlinkSync(repo, path.join(root, "space", "engine-w-repo"));
  const config = { workspaceMap: { space: repo } };
  const calls = [];
  const git = (args) => calls.push(args);
  await assert.rejects(runner.removeWorkerWorktree("space", "engine-w-evil", config, { root, git }), /escapes/);
  await assert.rejects(runner.removeWorkerWorktree("space", "engine-w-repo", config, { root, git }), /escapes|mapped repo/);
  await assert.rejects(runner.removeWorkerWorktree("space", "engine", config, { root, git }), /not an ephemeral worker/);
  assert.equal(calls.length, 0, "no git command runs for a refused folder");
  assert.ok(fs.existsSync(path.join(outside, "keep.txt")));
  assert.ok(fs.existsSync(path.join(repo, "keep.txt")));
  // A plain leftover folder (no git worktree) is removed, and git worktree prune + branch -d still run.
  write(path.join(root, "space", "be-w-old", "x.txt"), "x");
  const r = await runner.removeWorkerWorktree("space", "be-w-old", config, { root, git });
  assert.equal(r.removed, true);
  assert.ok(!fs.existsSync(path.join(root, "space", "be-w-old")));
  assert.deepEqual(calls.map((c) => c.slice(2).join(" ")), ["worktree remove --force " + path.join(root, "space", "be-w-old"), "worktree prune", "branch -d agent/be-w-old"]);
});

/** Run bin/studio-team against a stand-in fetch that records each call and answers with `reply`. */
function runWorkerCli(args, { env = {}, reply = {}, status = 200, input } = {}) {
  const dir = tmp("worker-fetch");
  const log = path.join(dir, "calls.jsonl");
  const preload = path.join(dir, "fetch.mjs");
  fs.writeFileSync(
    preload,
    `import fs from "node:fs";
globalThis.fetch = async (url, init = {}) => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null }) + "\\n");
  return new Response(${JSON.stringify(JSON.stringify(reply))}, { status: ${status}, headers: { "content-type": "application/json" } });
};
`
  );
  const r = spawnSync(process.execPath, ["--import", preload, STUDIO_TEAM, ...args], {
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH, HOME: tmp("worker-cli-home"), STUDIO_DAEMON_URL: "https://neo.example", STUDIO_LEAD_TOKEN: "lead_TOKEN", ...env },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { code: r.status, out: r.stdout, err: r.stderr, calls };
}

// Mirrors studio-os-neo packages/daemon/src/workerRoutes.ts: the lead door is /api/lead/workers[...] with
// x-studio-lead-token; a worker finishing itself is /api/session/workers/:id/complete with x-studio-session-token.
test("studio-team workers: GET /api/lead/workers with the lead token or /api/session/workers with a session token, prints running/cap and each row", () => {
  const reply = {
    workers: [
      { id: "wrk_0123456789ab", label: "Dead air fix", status: "running", branch: "agent/engine-w-dead-air", progressSummary: "wiring the fade" },
      { id: "wrk_ba9876543210", label: "HUD polish", status: "queued", branch: "agent/engine-w-hud" },
    ],
    activeCount: 1,
    cap: 3,
  };
  const r = runWorkerCli(["workers"], { reply });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].url, "https://neo.example/api/lead/workers");
  assert.equal(r.calls[0].method, "GET");
  assert.equal(r.calls[0].headers["x-studio-lead-token"], "lead_TOKEN");
  const lines = r.out.trim().split("\n");
  assert.equal(lines[0], "1/3 running");
  assert.match(lines[1], /^wrk_0123456789ab {2}running\s+Dead air fix\s+agent\/engine-w-dead-air {2}wiring the fade$/);
  assert.match(lines[2], /^wrk_ba9876543210 {2}queued\s+HUD polish\s+agent\/engine-w-hud$/);
  const empty = runWorkerCli(["workers"], { reply: { workers: [], activeCount: 0, cap: 3 } });
  assert.equal(empty.out.trim(), "no ephemeral workers (cap 3)");
  const json = runWorkerCli(["workers", "--json"], { reply });
  assert.deepEqual(JSON.parse(json.out), reply);
  // 0.4.10: no persistent lead; QA or the parent (engine) lists with its session token.
  const s = runWorkerCli(["workers"], { reply, env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "sess_TOKEN" } });
  assert.equal(s.code, 0, s.err);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].url, "https://neo.example/api/session/workers");
  assert.equal(s.calls[0].method, "GET");
  assert.equal(s.calls[0].headers["x-studio-session-token"], "sess_TOKEN");
  assert.ok(!("x-studio-lead-token" in s.calls[0].headers));
  assert.equal(s.out.trim().split("\n")[0], "1/3 running");
  // Neither token: refused before any call.
  const none = runWorkerCli(["workers"], { env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "" } });
  assert.equal(none.code, 3);
  assert.equal(none.calls.length, 0);
});

test("studio-team worker-spawn: POST /api/lead/workers { label, brief, parentRole?, modelProfile? }, --prompt or --prompt -", () => {
  const reply = { groupId: "grp_1", started: 1, queued: 0, workers: [{ id: "wrk_0123456789ab", label: "Dead air fix", status: "running", branch: "agent/engine-w-dead-air" }] };
  const r = runWorkerCli(["worker-spawn", "--label", "Dead air fix", "--parent", "engine", "--model", "claude-opus", "--prompt", "Fix the dead air"], { reply });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls[0].url, "https://neo.example/api/lead/workers");
  assert.equal(r.calls[0].method, "POST");
  assert.equal(r.calls[0].headers["x-studio-lead-token"], "lead_TOKEN");
  assert.deepEqual(r.calls[0].body, { label: "Dead air fix", brief: "Fix the dead air", parentRole: "engine", modelProfile: "claude-opus" });
  assert.equal(r.out.trim(), "started wrk_0123456789ab (Dead air fix) on agent/engine-w-dead-air");
  const q = runWorkerCli(["worker-spawn", "--label", "HUD", "--prompt", "-"], {
    reply: { groupId: "grp_2", started: 0, queued: 1, workers: [{ id: "wrk_ba9876543210", label: "HUD", status: "queued", branch: "agent/engine-w-hud" }] },
    input: "line `one`\n$two\n",
  });
  assert.equal(q.code, 0, q.err);
  assert.deepEqual(q.calls[0].body, { label: "HUD", brief: "line `one`\n$two" });
  assert.equal(q.out.trim(), "queued wrk_ba9876543210 (HUD) on agent/engine-w-hud");
  for (const args of [["worker-spawn", "--prompt", "brief"], ["worker-spawn", "--label", "HUD"]]) {
    const bad = runWorkerCli(args);
    assert.equal(bad.code, 2, args.join(" "));
    assert.equal(bad.calls.length, 0);
  }
  const conflict = runWorkerCli(["worker-spawn", "--label", "X", "--prompt", "y"], { status: 409, reply: { error: "Space is paused: resume it before starting workers." } });
  assert.equal(conflict.code, 4);
  assert.match(conflict.err, /resume it before starting workers/);
});

test("studio-team worker-done: lead posts to /api/lead/.../complete, a worker alone to /api/session/.../complete, body { summary }", () => {
  const reply = { worker: { id: "wrk_0123456789ab", status: "handed_to_qa", branch: "agent/engine-w-dead-air" } };
  const lead = runWorkerCli(["worker-done", "wrk_0123456789ab", "--summary", "dead air gone"], { reply });
  assert.equal(lead.code, 0, lead.err);
  assert.equal(lead.calls[0].url, "https://neo.example/api/lead/workers/wrk_0123456789ab/complete");
  assert.equal(lead.calls[0].method, "POST");
  assert.equal(lead.calls[0].headers["x-studio-lead-token"], "lead_TOKEN");
  assert.deepEqual(lead.calls[0].body, { summary: "dead air gone" });
  assert.equal(lead.out.trim(), "wrk_0123456789ab handed to QA on agent/engine-w-dead-air: QA or the parent verifies and merges it");
  const worker = runWorkerCli(["worker-done", "wrk_0123456789ab", "--summary", "dead air gone"], { reply, env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "sess_TOKEN" } });
  assert.equal(worker.code, 0, worker.err);
  assert.equal(worker.calls[0].url, "https://neo.example/api/session/workers/wrk_0123456789ab/complete");
  assert.equal(worker.calls[0].headers["x-studio-session-token"], "sess_TOKEN");
  assert.ok(!("x-studio-lead-token" in worker.calls[0].headers));
  assert.deepEqual(worker.calls[0].body, { summary: "dead air gone" });
  const bare = runWorkerCli(["worker-done", "wrk_0123456789ab"], { reply });
  assert.deepEqual(bare.calls[0].body, {});
  const missing = runWorkerCli(["worker-done"]);
  assert.equal(missing.code, 2);
  assert.equal(missing.calls.length, 0);
  const none = runWorkerCli(["worker-done", "wrk_0123456789ab"], { env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "" } });
  assert.equal(none.code, 3);
  assert.equal(none.calls.length, 0);
  const sibling = runWorkerCli(["worker-done", "wrk_ba9876543210"], {
    status: 403,
    reply: { error: "Worker wrk_ba9876543210 is not this session's: a worker can only finish itself." },
    env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "sess_TOKEN" },
  });
  assert.equal(sibling.code, 3);
  assert.match(sibling.err, /can only finish itself/);
  const notFound = runWorkerCli(["worker-done", "wrk_000000000000"], { status: 404, reply: { error: "no such worker" } });
  assert.equal(notFound.code, 6);
  assert.match(notFound.err, /no such worker/);
});

// 0.4.15: QA's send-back and the landing reading, as studio-os packages/daemon/bin/studio-team (5460e85) sends them.
test("studio-team worker-clean --send-back: posts { sendBack, summary }; the same worker continues on its branch", () => {
  const reply = { worker: { id: "wrk_0123456789ab", status: "running", branch: "agent/engine-w-dead-air" } };
  const r = runWorkerCli(["worker-clean", "wrk_0123456789ab", "--send-back", "--summary", "the fade still clicks"], {
    reply,
    env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "sess_TOKEN" },
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].url, "https://neo.example/api/session/workers/wrk_0123456789ab/complete");
  assert.equal(r.calls[0].method, "POST");
  assert.equal(r.calls[0].headers["x-studio-session-token"], "sess_TOKEN");
  assert.deepEqual(r.calls[0].body, { sendBack: true, summary: "the fade still clicks" });
  assert.equal(r.out.trim(), "wrk_0123456789ab sent back: the same worker continues on agent/engine-w-dead-air (running)");
  // Queued (the session was gone or the cap full): respawned on its own branch.
  const q = runWorkerCli(["worker-clean", "wrk_0123456789ab", "--send-back", "--summary=fix it"], { reply: { worker: { ...reply.worker, status: "queued" } } });
  assert.equal(q.code, 0, q.err);
  assert.equal(q.calls[0].url, "https://neo.example/api/lead/workers/wrk_0123456789ab/complete");
  assert.deepEqual(q.calls[0].body, { sendBack: true, summary: "fix it" });
  assert.equal(q.out.trim(), "wrk_0123456789ab sent back: the same worker continues on agent/engine-w-dead-air (queued)");
  // --send-back wins over --failed; QA's older form (--failed "QA send-back: ...") is sent as typed, Neo reads it as a send-back.
  const both = runWorkerCli(["worker-clean", "wrk_0123456789ab", "--failed", "--send-back", "--summary", "x"], { reply });
  assert.deepEqual(both.calls[0].body, { sendBack: true, summary: "x" });
  const old = runWorkerCli(["worker-clean", "wrk_0123456789ab", "--failed", "--summary", "QA send-back: x"], { reply });
  assert.deepEqual(old.calls[0].body, { failed: true, summary: "QA send-back: x" });
  assert.equal(old.out.trim(), "wrk_0123456789ab sent back: the same worker continues on agent/engine-w-dead-air (running)");
  // No summary: refused before any call (QA's notes are what the worker fixes).
  const bare = runWorkerCli(["worker-clean", "wrk_0123456789ab", "--send-back"], { reply });
  assert.equal(bare.code, 2);
  assert.equal(bare.calls.length, 0);
  assert.match(bare.err, /--send-back needs --summary/);
});

test("studio-team workers --landing [--hours N]: GET /workers/landing and prints the reading, send-backs included", () => {
  const reply = {
    windowHours: 24,
    trunk: "feat/neo-v1",
    finished: 7,
    landed: 6,
    rate: 6 / 7,
    outcomes: { landed: 6, sent_back: 1 },
    sendBacks: 2,
    waitingForMerge: 1,
    oldestWaitMinutes: 12,
    notLanded: [{ workerId: "wrk_0123456789ab", outcome: "sent_back", label: "Dead air fix", summary: "QA send-back: the fade clicks" }],
    duplicates: [],
  };
  const r = runWorkerCli(["workers", "--landing"], { reply, env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "sess_TOKEN" } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls[0].url, "https://neo.example/api/session/workers/landing");
  assert.equal(r.calls[0].method, "GET");
  const lines = r.out.trim().split("\n");
  assert.equal(lines[0], "last 24h onto feat/neo-v1: 6 of 7 finished runs landed (86%)");
  assert.equal(lines[1], "outcomes: landed 6, sent_back 1");
  assert.equal(lines[2], "send-backs continued on the same branch: 2; waiting for a merge: 1 (oldest 12m)");
  assert.match(lines[3], /^ {2}not landed {2}wrk_0123456789ab {2}sent_back\s+Dead air fix\s+QA send-back: the fade clicks$/);
  assert.equal(lines[4], "duplicate dispatches: none");
  const h = runWorkerCli(["workers", "--landing", "--hours", "48"], { reply });
  assert.equal(h.calls[0].url, "https://neo.example/api/lead/workers/landing?hours=48");
  const junk = runWorkerCli(["workers", "--landing", "--hours", "1;rm"], { reply });
  assert.equal(junk.calls[0].url, "https://neo.example/api/lead/workers/landing", "a non-number --hours is dropped");
  const json = runWorkerCli(["workers", "--landing", "--json"], { reply });
  assert.deepEqual(JSON.parse(json.out), reply);
});

test("studio-team worker-clean: posts { clean | merged | failed, summary? } to /api/lead or, with a session token, /api/session/workers/:id/complete", () => {
  const cases = [
    [[], { clean: true }, "cleaned"],
    [["--merged", "--summary", "landed on main"], { merged: true, summary: "landed on main" }, "merged"],
    [["--failed"], { failed: true }, "failed"],
  ];
  for (const [extra, body, status] of cases) {
    const r = runWorkerCli(["worker-clean", "wrk_0123456789ab", ...extra], { reply: { worker: { id: "wrk_0123456789ab", status, branch: "agent/engine-w-dead-air" } } });
    assert.equal(r.code, 0, `${extra.join(" ")}: ${r.err}`);
    assert.equal(r.calls[0].url, "https://neo.example/api/lead/workers/wrk_0123456789ab/complete");
    assert.equal(r.calls[0].method, "POST");
    assert.equal(r.calls[0].headers["x-studio-lead-token"], "lead_TOKEN");
    assert.deepEqual(r.calls[0].body, body);
    assert.equal(r.out.trim(), `wrk_0123456789ab ${status}: session stopped, worktree removed, branch agent/engine-w-dead-air kept`);
  }
  const missing = runWorkerCli(["worker-clean"]);
  assert.equal(missing.code, 2);
  assert.equal(missing.calls.length, 0);
  // 0.4.10: QA or the parent (engine) cleans with its session token; Neo decides who may (a worker cannot).
  const s = runWorkerCli(["worker-clean", "wrk_0123456789ab", "--merged"], {
    reply: { worker: { id: "wrk_0123456789ab", status: "merged", branch: "agent/engine-w-dead-air" } },
    env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "sess_TOKEN" },
  });
  assert.equal(s.code, 0, s.err);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].url, "https://neo.example/api/session/workers/wrk_0123456789ab/complete");
  assert.equal(s.calls[0].method, "POST");
  assert.equal(s.calls[0].headers["x-studio-session-token"], "sess_TOKEN");
  assert.ok(!("x-studio-lead-token" in s.calls[0].headers));
  assert.deepEqual(s.calls[0].body, { merged: true });
  assert.equal(s.out.trim(), "wrk_0123456789ab merged: session stopped, worktree removed, branch agent/engine-w-dead-air kept");
  const refused = runWorkerCli(["worker-clean", "wrk_0123456789ab"], {
    status: 403,
    reply: { error: "Only QA or the worker's parent can clean a worker." },
    env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "sess_TOKEN" },
  });
  assert.equal(refused.code, 3);
  assert.match(refused.err, /Only QA or the worker's parent/);
  const none = runWorkerCli(["worker-clean", "wrk_0123456789ab"], { env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "" } });
  assert.equal(none.code, 3);
  assert.equal(none.calls.length, 0);
});

// ------------------------------------------------------------------ 0.4.6: whole-task Regenerate takes (studio-os-neo 3c03d4f)

test("studio-team review: --by, --take-group, --take-number become createdByRole, takeGroupId, takeNumber", () => {
  const f = teamFixture();
  const r = runStudioTeam(["review", "--title", "Stage 3 HUD", "--by", "engine", "--take-group", "tgrp_abc", "--take-number", "2"], { home: f.home, cwd: f.fe });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].url, "https://neo.example/api/lead/deliverables");
  assert.deepEqual(r.calls[0].body, { title: "Stage 3 HUD", createdByRole: "engine", takeGroupId: "tgrp_abc", takeNumber: 2 });
  assert.equal(typeof r.calls[0].body.takeNumber, "number");
  // Without the flags, none of the fields is sent.
  const plain = runStudioTeam(["review", "--title", "Plain"], { home: f.home, cwd: f.fe });
  assert.equal(plain.code, 0, plain.err);
  assert.deepEqual(plain.calls[0].body, { title: "Plain" });
  // --flag=value works the same.
  const eq = runStudioTeam(["submit", "--title", "T", "--take-number=1"], { home: f.home, cwd: f.fe });
  assert.equal(eq.code, 0, eq.err);
  assert.equal(eq.calls[0].body.takeNumber, 1);
});

test("studio-team review: --take-number must be a whole number >= 1, refused before any upload or call", () => {
  const f = teamFixture();
  for (const bad of ["0", "-1", "1.5", "two", ""]) {
    const r = runStudioTeam(["review", "--title", "T", "--screenshots", ".studio/deliverables/s3/hud.png", "--take-number", bad], { home: f.home, cwd: f.fe });
    assert.equal(r.code, 2, `--take-number ${JSON.stringify(bad)}: ${r.err}`);
    assert.match(r.err, /--take-number must be a whole number/);
    assert.equal(r.calls.length, 0, bad);
  }
  const missing = runStudioTeam(["review", "--title", "T", "--take-number"], { home: f.home, cwd: f.fe });
  assert.equal(missing.code, 2);
  assert.equal(missing.calls.length, 0);
});

test("studio-team review without the lead token: media uploads first, then the take posts to /api/session/deliverables", () => {
  const f = teamFixture();
  const r = runStudioTeam(
    ["review", "--title", "Take 2", "--screenshots", ".studio/deliverables/s3/hud.png", "--videos", ".studio/deliverables/s3/run.webm", "--by", "engine", "--take-group", "tgrp_abc", "--take-number", "2"],
    { home: f.home, cwd: f.fe, env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "sess_TOKEN" } }
  );
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  assert.deepEqual(r.calls.map((c) => c.url), [
    "https://neo.example/api/runners/me/sync-asset",
    "https://neo.example/api/runners/me/sync-asset",
    "https://neo.example/api/session/deliverables",
  ]);
  for (const c of r.calls.slice(0, 2)) assert.equal(c.headers.authorization, "Bearer rt_SECRET_TOKEN");
  assert.deepEqual(r.calls.slice(0, 2).map((c) => c.body.path), [".studio/deliverables/s3/hud.png", ".studio/deliverables/s3/run.webm"]);
  const card = r.calls[2];
  assert.equal(card.method, "POST");
  assert.equal(card.headers["x-studio-session-token"], "sess_TOKEN");
  assert.ok(!("x-studio-lead-token" in card.headers));
  assert.ok(!JSON.stringify(card).includes("rt_SECRET_TOKEN"));
  assert.deepEqual(card.body, {
    title: "Take 2",
    screenshots: [".studio/deliverables/s3/hud.png"],
    videos: [".studio/deliverables/s3/run.webm"],
    createdByRole: "engine",
    takeGroupId: "tgrp_abc",
    takeNumber: 2,
  });
  // With the lead token, the lead door is used even when a session token is also set.
  const both = runStudioTeam(["review", "--title", "T"], { home: f.home, cwd: f.fe, env: { STUDIO_SESSION_TOKEN: "sess_TOKEN" } });
  assert.equal(both.calls[0].url, "https://neo.example/api/lead/deliverables");
  assert.equal(both.calls[0].headers["x-studio-lead-token"], "lead_TOKEN");
  // Neither token: refused with the auth exit code, nothing uploaded, nothing posted.
  const none = runStudioTeam(["review", "--title", "T", "--screenshots", ".studio/deliverables/s3/hud.png"], { home: f.home, cwd: f.fe, env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "" } });
  assert.equal(none.code, 3);
  assert.equal(none.calls.length, 0);
});

test("studio-team review prints the Take line when the card joins an existing take group", () => {
  const r = runWorkerCli(["review", "--title", "Take 2", "--take-group", "tgrp_abc", "--take-number", "2"], {
    env: { STUDIO_LEAD_TOKEN: "", STUDIO_SESSION_TOKEN: "sess_TOKEN" },
    status: 201,
    reply: { deliverable: { id: "dlv_2", title: "Take 2", kind: "game_poc", takeGroupId: "tgrp_abc", takeNumber: 2 } },
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls[0].url, "https://neo.example/api/session/deliverables");
  assert.equal(r.out.trim(), `Take 2 (dlv_2) landed on the same review card as tgrp_abc: "Take 2" (game_poc)`);
  const first = runWorkerCli(["review", "--title", "Take 1"], { status: 201, reply: { deliverable: { id: "dlv_1", title: "Take 1", kind: "doc", takeGroupId: "tgrp_abc", takeNumber: 1 } } });
  assert.equal(first.out.trim(), `review card dlv_1 is in the founder's Ready for Review queue: "Take 1" (doc)`);
});

test("studio-team usage: 8 ephemeral workers at once and the take flags", () => {
  const r = spawnSync(process.execPath, [STUDIO_TEAM, "--help"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmp("usage-home") } });
  const text = r.stdout + r.stderr;
  assert.match(text, /8 run at once/);
  assert.doesNotMatch(text, /3 run at once/);
  assert.match(text, /--by <builder role>/);
  assert.match(text, /--take-group <tgrp_id> --take-number <N>/);
});

// ------------------------------------------------------------------ 0.4.7: review media outside .studio/deliverables

test("extractDeliverableAssets reads docPath and conceptReview screens, and never a secret, whatever its extension", () => {
  const card = {
    screenshots: ["reports/m1-visuals/02-full-table-desktop.png", ".env.local/x.png", "config/.ssh/id.png", "notes/client-secret.txt"],
    docPath: "reports/m1-visuals/README.md",
    conceptReview: { concepts: [{ screens: [{ url: "concepts/a.webp" }] }] },
    files: ["ops/password-list.md", "ops/credentials.txt", "docs/design-tokens.md"],
  };
  assert.deepEqual(runner.extractDeliverableAssets(card), [
    "reports/m1-visuals/02-full-table-desktop.png",
    "concepts/a.webp",
    "reports/m1-visuals/README.md",
    "docs/design-tokens.md",
  ]);
  assert.equal(runner.safeAssetPath("a/.neo-runner/token.txt"), null);
  assert.equal(runner.safeAssetPath("keys/private_key.txt"), null);
});

test("a review-ready.json naming reports/m1-visuals/*.png uploads them (5xx retried in the same pass) before the card syncs", async () => {
  const f = syncFixture();
  const engine = path.join(f.dev, "acme-engine-wt");
  write(path.join(engine, "reports", "m1-visuals", "02-full-table-desktop.png"), "PNG-TABLE");
  write(path.join(engine, "reports", "m1-visuals", "notes.md"), "# m1");
  write(path.join(engine, ".env"), "SECRET=1");
  writeAged(
    path.join(engine, ".studio", "review-ready.json"),
    JSON.stringify({ title: "M1 visuals", screenshots: ["reports/m1-visuals/02-full-table-desktop.png"], docPath: "reports/m1-visuals/notes.md", files: [".env", "../acme/x.png"] }),
    1
  );
  const calls = [];
  let flaky = 1;
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.endsWith("/sync-asset") && body.path.endsWith(".png") && flaky-- > 0) return { ok: false, status: 503, text: async () => "unavailable" };
    return { ok: true, status: 200 };
  };
  const assetSent = new Map();
  const r = await runner.syncProductFiles({ config: f.config, root: f.root, sent: new Map(), assetSent, assetBackoff: new Map(), sleep: async () => {}, token: "t", fetch: fakeFetch, log: () => {}, logState: { last: null }, assetLogState: { last: null } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.assets, { sent: 2, failed: 0, status: 200 });
  assert.deepEqual(
    calls.map((c) => [c.url.replace("https://neo.example/api/runners/me/", ""), c.body.role ?? null, c.body.path ?? c.body.files.map((x) => x.path).join(",")]),
    [
      ["sync-asset", "engine", "reports/m1-visuals/notes.md"],
      ["sync-asset", "engine", "reports/m1-visuals/02-full-table-desktop.png"],
      ["sync-asset", "engine", "reports/m1-visuals/02-full-table-desktop.png"],
      ["sync-files", null, ".studio/review-ready.json"],
    ]
  );
  assert.equal(Buffer.from(calls[2].body.contentBase64, "base64").toString(), "PNG-TABLE");
  assert.ok(calls.every((c) => !JSON.stringify(c.body).includes("SECRET=1")));
});

test("paths in .studio/review-media.json (left by studio-team after a failed upload) go up from the background sync", async () => {
  const f = syncFixture();
  const engine = path.join(f.dev, "acme-engine-wt");
  write(path.join(engine, "reports", "m1-visuals", "02-full-table-desktop.png"), "PNG-TABLE");
  write(path.join(engine, ".studio", "review-media.json"), JSON.stringify({ paths: ["reports/m1-visuals/02-full-table-desktop.png", "/etc/hosts.png", "gone.png"] }));
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  const assetSent = new Map();
  const r = await runner.syncProductFiles({ config: f.config, root: f.root, sent: new Map(), assetSent, token: "t", fetch: fakeFetch, log: () => {}, logState: { last: null }, assetLogState: { last: null } });
  assert.deepEqual(r.assets, { sent: 1, failed: 0, status: 200 });
  assert.deepEqual(calls.map((c) => [c.url.endsWith("/sync-asset"), c.body.slug, c.body.role, c.body.path]), [[true, "acme", "engine", "reports/m1-visuals/02-full-table-desktop.png"]]);
  assert.equal(runner.REVIEW_MEDIA, ".studio/review-media.json");
});

test("studio-team review retries a 503 and a stream reset twice, then the file is up and no warning is printed", () => {
  const f = teamFixture();
  write(path.join(f.fe, "reports", "m1-visuals", "02-full-table-desktop.png"), "PNG-TABLE");
  const r = runStudioTeam(["review", "--title", "M1", "--screenshots", "reports/m1-visuals/02-full-table-desktop.png"], {
    home: f.home,
    cwd: f.fe,
    assetSequence: [503, "reset", 200],
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  assert.deepEqual(r.calls.map((c) => c.url.replace("https://neo.example", "")), [
    "/api/runners/me/sync-asset",
    "/api/runners/me/sync-asset",
    "/api/runners/me/sync-asset",
    "/api/lead/deliverables",
  ]);
  assert.ok(!fs.existsSync(path.join(f.fe, ".studio", "review-media.json")), "nothing pending, nothing recorded");
});

test("studio-team review: a file still failing after 3 tries is named before the card, recorded for neo-runner, cleared once it lands", () => {
  const f = teamFixture();
  write(path.join(f.fe, "reports", "m1-visuals", "02-full-table-desktop.png"), "PNG-TABLE");
  const args = ["review", "--title", "M1", "--screenshots", "reports/m1-visuals/02-full-table-desktop.png,.studio/deliverables/s3/hud.png"];
  // hud.png is smaller, so it goes first and lands; the table PNG gets three 502s.
  const r = runStudioTeam(args, { home: f.home, cwd: f.fe, assetSequence: [200, 502, 502, 502] });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls.filter((c) => c.url.endsWith("/sync-asset")).length, 4);
  assert.ok(r.calls.at(-1).url.endsWith("/api/lead/deliverables"), "the card still goes");
  assert.match(r.err, /uploading reports\/m1-visuals\/02-full-table-desktop\.png to Neo answered HTTP 502: upstream after 3 tries/);
  assert.match(r.err, /1 of 2 review file\(s\) did not reach Neo: reports\/m1-visuals\/02-full-table-desktop\.png\. The card is posted anyway/);
  const media = path.join(f.fe, ".studio", "review-media.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(media, "utf8")).paths, ["reports/m1-visuals/02-full-table-desktop.png"]);

  // The next card that gets it up clears it.
  const r2 = runStudioTeam(args, { home: f.home, cwd: f.fe });
  assert.equal(r2.code, 0, r2.err);
  assert.equal(r2.err, "");
  assert.ok(!fs.existsSync(media));
});

// ------------------------------------------------------------------ 0.4.9: nothing on the spawn path freezes the event loop

const SRC = () => fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
const fnBody = (src, head) => {
  const i = src.indexOf(head);
  assert.ok(i >= 0, head);
  const end = src.indexOf("\n}\n", i);
  return src.slice(i, end);
};

test("git, worktree and login-shell calls on the spawn, kill and sync paths are async, never execFileSync", () => {
  const src = SRC();
  for (const head of [
    "export async function workspaceFor",
    "async function workspaceForLocked",
    "async function addWorktree",
    "async function cleanFailedWorktree",
    "export async function removeWorkerWorktree",
    "export function which(",
    "export async function whichAsync",
    "async function gitQuiet",
    "async function excludeFromGit",
    "export async function ensureClaudeHook",
    "export function refreshRepoWorktrees",
    "export function repoWorktrees",
    "async function setupSession",
  ]) assert.ok(!/execFileSync|spawnSync|readFileSync\(.*\.zip/.test(fnBody(src, head)), head + " must not block");
  assert.match(src, /const execFileAsync = promisify\(execFile\);/);
  assert.match(fnBody(src, "export async function removeWorkerWorktree"), /await fs\.promises\.rm\(target, \{ recursive: true, force: true \}\)/);
});

test("setupSession readies the folder, hook and uploads before any tmux session exists, and kills one it could not finish", () => {
  const body = fnBody(SRC(), "async function setupSession");
  const newSession = body.indexOf('"new-session"');
  for (const step of ["await workspaceFor(", "await ensureClaudeHook(", "await mirrorExistingUploads(repoRoot, cwd)"]) {
    assert.ok(body.indexOf(step) > 0 && body.indexOf(step) < newSession, step + " runs before new-session");
  }
  assert.match(body, /catch \(err\) \{\n\s+\/\/ A session this spawn made[^\n]*\n\s+if \(created\) await tmux\(\["kill-session"/);
  // ~25 tmux processes per spawn before; now kill, new, list, one sourced script and respawn.
  const calls = body.match(/await tmux\(\[/g) || [];
  assert.ok(calls.length <= 6, "tmux calls in setupSession: " + calls.length);
  assert.ok(!/for \(const opt of/.test(body), "no per-option tmux call");
  // set-option needs the pane form "=name:" (tmux refuses "=name" there); the lines must use it.
  assert.match(body, /lines\.push\("set-option -t '" \+ pane\(name\) \+ "' "/);
});

test("the batched tmux script sets options and env on a real session in one source-file, then is deleted", { skip: !fs.existsSync("/opt/homebrew/bin/tmux") && !fs.existsSync("/usr/local/bin/tmux") }, async () => {
  const sock = "neo-runner-test-batch-" + process.pid;
  const name = "studio__batch-test__builder";
  const dir = tmp("batch-env");
  const argvSeen = [];
  const run = async (args) => {
    argvSeen.push(args);
    return execFileSync("tmux", ["-L", sock, ...args], { encoding: "utf8" });
  };
  execFileSync("tmux", ["-L", sock, "new-session", "-d", "-s", name, "sleep 60"]);
  try {
    const secret = "sk-" + "q".repeat(40) + " $HOME #{session_name} ~ \"quoted\" ;";
    const before = [
      "set-option -t '=" + name + ":' status 'off'",
      "set-option -t '=" + name + ":' history-limit '50000'",
      "set-option -t '=" + name + ":' mouse 'on'",
      "set-environment -t '=" + name + "' STUDIO_SECRET '" + secret + "'",
    ];
    await runner.applySeatEnv(name, { HOME: "/tmp/seat" }, { run, dir, before });
    assert.equal(argvSeen.length, 1, "one tmux process");
    assert.equal(argvSeen[0][0], "source-file");
    const env = execFileSync("tmux", ["-L", sock, "show-environment", "-t", "=" + name], { encoding: "utf8" });
    assert.ok(env.split("\n").includes("STUDIO_SECRET=" + secret), "the value arrives verbatim, nothing expanded:\n" + env);
    assert.match(env, /^HOME=\/tmp\/seat$/m);
    const opt = (k) => execFileSync("tmux", ["-L", sock, "show-options", "-v", "-t", "=" + name + ":", k], { encoding: "utf8" }).trim();
    assert.equal(opt("status"), "off");
    assert.equal(opt("history-limit"), "50000");
    assert.equal(opt("mouse"), "on");
    assert.deepEqual(fs.readdirSync(dir), [], "the 0600 script is unlinked");
    assert.ok(argvSeen.every((a) => !a.join(" ").includes("q".repeat(40))), "no secret on argv");
  } finally {
    try {
      execFileSync("tmux", ["-L", sock, "kill-server"]);
    } catch {}
  }
});

test("upload pull backoff: listing failures skip 1, 2, 4... passes up to the cap, one good pass resets it", () => {
  const st = { failures: 0, skip: 0 };
  const passes = (n) => {
    let ran = 0;
    for (let i = 0; i < n; i++) if (runner.uploadBackoffAllows(st)) ran++;
    return ran;
  };
  assert.equal(passes(1), 1);
  runner.uploadBackoffRecord({ ok: false, reason: "list" }, st);
  assert.equal(st.skip, 1);
  assert.equal(passes(2), 1, "one pass skipped");
  runner.uploadBackoffRecord({ ok: false, reason: "list" }, st);
  assert.equal(st.skip, 2);
  for (let i = 0; i < 10; i++) runner.uploadBackoffRecord({ ok: false, reason: "list" }, st);
  assert.equal(st.skip, runner.UPLOAD_BACKOFF_MAX_SKIP);
  runner.uploadBackoffRecord({ ok: true, pulled: 0 }, st);
  assert.deepEqual(st, { failures: 0, skip: 0 });
  // Not paired, or a 404 Neo: never a backoff.
  runner.uploadBackoffRecord({ ok: false, reason: "not paired" }, st);
  runner.uploadBackoffRecord({ ok: true, status: 404, skipped: "x" }, st);
  assert.deepEqual(st, { failures: 0, skip: 0 });
  assert.match(SRC(), /uploadBackoffAllows\(\)/);
});

test("workspaceFor is async and serialises two spawns of one folder, so git worktree add runs once", { skip: spawnSync("git", ["--version"]).status !== 0 }, async () => {
  const root = tmp("ws-lock");
  const repo = gitRepo("ws-lock-repo");
  execFileSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", "init"], { env: { ...process.env, ...NO_GLOBAL_GIT, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
  const config = { workspaceMap: { space: repo } };
  const adds = [];
  const git = async (args) => {
    if (args.includes("add")) adds.push(args);
    await new Promise((r) => setTimeout(r, 20));
    return execFileSync("git", args, { encoding: "utf8", stdio: "pipe" });
  };
  const a = runner.workspaceFor("space", "engine", config, { root, git });
  const b = runner.workspaceFor("space", "engine", config, { root, git });
  assert.ok(a instanceof Promise);
  const [wa, wb] = await Promise.all([a, b]);
  assert.equal(wa, wb);
  assert.equal(adds.length, 1, "one worktree add");
  assert.ok(fs.existsSync(path.join(wa, ".git")));
});

test("productDirsAsync waits for git worktree list; productDirs never runs git itself", { skip: spawnSync("git", ["--version"]).status !== 0 }, async () => {
  const body = fnBody(SRC(), "export function repoWorktrees");
  assert.ok(!/gitAsync|execFile/.test(body));
  assert.match(SRC(), /const products = o\.products \|\| \(await productDirsAsync\(config, o\.root \|\| WORKSPACES_ROOT\)\);/);
});

// ------------------------------------------------------------------ 0.4.12: Mac Studio stays online

test("killSession answers at once while a slow worktree removal carries on in the background", { skip: spawnSync("git", ["--version"]).status !== 0 }, () => {
  const { home, root } = workerHome();
  const out = runWithHome(
    home,
    `await r.workspaceFor("space", "engine-w-slow", r.readConfig());
let started = 0;
let finished = 0;
const slow = async () => { started++; await new Promise((res) => setTimeout(res, 3000)); finished++; return { removed: true }; };
const t0 = performance.now();
const res = await r.handlers.killSession({ tmuxSessionName: "studio__space__engine-w-slow", removeWorktree: true, slug: "space", role: "engine-w-slow" }, { removeWorktree: slow });
const ms = performance.now() - t0;
await new Promise((res) => setImmediate(res));
const before = { started, finished };
await r.settleWorktreeRemovals();
process.stdout.write(JSON.stringify({ res, ms, before, after: { started, finished } }));`
  );
  assert.ok(out.ms < 1000, "killSession took " + out.ms + " ms");
  console.log("killSession replied in " + out.ms.toFixed(1) + " ms with a 3 s removal pending");
  assert.equal(out.res.killed, true);
  assert.equal(out.res.worktree.removing, true);
  assert.equal(out.res.worktree.target, path.join(root, "space", "engine-w-slow"));
  assert.deepEqual(out.before, { started: 1, finished: 0 }, "the removal started but did not hold the reply");
  assert.deepEqual(out.after, { started: 1, finished: 1 });
});

test("a background worktree removal holds the folder lock, so a respawn of the role waits for it", async () => {
  const order = [];
  const target = path.join(tmp("lock"), "space", "engine-w-x");
  const job = runner.removeWorkerWorktreeInBackground("space", "engine-w-x", {}, {
    root: path.dirname(path.dirname(target)),
    remove: async () => {
      await new Promise((res) => setTimeout(res, 50));
      order.push("removed");
    },
  });
  await runner.settleWorktreeRemovals();
  await job;
  assert.deepEqual(order, ["removed"]);
  const failing = runner.removeWorkerWorktreeInBackground("space", "engine-w-y", {}, { remove: async () => { throw new Error("busy"); } });
  await assert.doesNotReject(failing, "a failed background removal is logged, never thrown");
});

test("the ack watchdog stays off for a server that never acks, and fires 15 s after the last message once it does", () => {
  let now = 0;
  const w = runner.createAckWatchdog({ now: () => now });
  assert.equal(runner.ACK_TIMEOUT_MS, 15000);
  now = 120000;
  assert.equal(w.expired(), false, "no ack ever seen: an older server is never timed out");
  w.seen("rpc_req");
  now += 60000;
  assert.equal(w.expired(), false, "other messages alone do not arm it");
  w.seen("heartbeat_ack");
  assert.equal(w.armed, true);
  now += 14000;
  w.seen("pty_data");
  now += 14000;
  assert.equal(w.expired(), false, "any message from the server keeps the socket alive");
  now += 1001;
  assert.equal(w.expired(), true, "15 s of silence after acks began means the socket is dead");
  const h = runner.createAckWatchdog({ now: () => now });
  h.seen("hello_ack");
  now += 15001;
  assert.equal(h.expired(), true, "hello_ack arms it too");
});

test("the connection loop closes a dead socket on ack timeout, reconnects in 1 s and logs closes", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  const body = src.slice(src.indexOf("const connect = () => {"), src.indexOf("\nfunction run()"));
  assert.match(body, /watchdog\.seen\(m && typeof m === "object" \? m\.type : null\)/);
  assert.match(body, /if \(watchdog\.expired\(\)\) \{\s*console\.log\("neo-runner: heartbeat ack timed out; reconnecting"\);\s*try \{\s*ws\.close\(\);\s*\} catch \{\}\s*reconnect\(1000\);/);
  assert.match(body, /"neo-runner: connection closed \(code " \+ ev\.code \+ "\); reconnecting in " \+ backoff \+ "ms"/);
  assert.match(body, /type: "heartbeat", metrics: snapshot\(\)/);
  assert.ok(!/metrics: metrics\(\)/.test(body), "no synchronous metrics() on the heartbeat path");
});

test("refreshMetrics fills the cache asynchronously and cachedMetrics never waits on it", async () => {
  const vmStat = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages active: 100000.\nPages wired down: 50000.\nPages occupied by compressor: 10000.\n";
  let release;
  const gate = new Promise((res) => (release = res));
  const refresh = runner.refreshMetrics({ vmStat: async () => { await gate; return vmStat; }, seats: () => ({ claude: { total: 2, available: 1 } }), tokens: () => undefined });
  assert.equal(runner.refreshMetrics(), refresh, "one refresh at a time");
  // While vm_stat is still out, timers fire and the cached snapshot answers at once.
  let ticked = false;
  await new Promise((res) => setTimeout(() => { ticked = true; res(); }, 20));
  assert.ok(ticked);
  const t0 = performance.now();
  const early = runner.cachedMetrics();
  assert.ok(performance.now() - t0 < 5, "cachedMetrics must not block");
  assert.equal(typeof early.uptimeSec, "number");
  release();
  const snap = await refresh;
  const expected = Math.min(100, Math.round(((160000 * 16384) / os.totalmem()) * 100));
  assert.equal(snap.ramUsedPct, expected);
  const cached = runner.cachedMetrics();
  assert.equal(cached.ramUsedPct, expected);
  assert.deepEqual(cached.seats, { claude: { total: 2, available: 1 } });
  assert.equal(runner.METRICS_REFRESH_MS, 15000);
});
