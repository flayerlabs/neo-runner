import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runner = await import(path.join(ROOT, "lib", "runner.mjs"));

function tmp(name) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neo-runner-cos-" + name + "-")));
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const freshPicks = () => ({ seq: 0, lastPicked: new Map(), pickedAt: new Map(), bySession: new Map() });
const tokenFor = (n) => "sk-ant-oat01-" + n.repeat(40);

/**
 * A spawn stand-in: records each call (bin, args, opts, stdin) and answers with reply(call), which returns
 * { stdout, stderr, code } or { hang: true }.
 */
function fakeSpawn(reply) {
  const calls = [];
  const spawn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    const call = { bin, args, opts, stdin: "", killed: [] };
    calls.push(call);
    child.kill = (sig) => {
      call.killed.push(sig);
      setImmediate(() => child.emit("close", null, sig));
      return true;
    };
    child.stdin.on("data", (b) => (call.stdin += b.toString("utf8")));
    child.stdin.on("finish", () => {
      const r = reply(call, calls.length);
      if (r.hang) return;
      setImmediate(() => {
        if (r.stdout) child.stdout.write(r.stdout);
        if (r.stderr) child.stderr.write(r.stderr);
        child.stdout.end();
        child.stderr.end();
        setImmediate(() => child.emit("close", r.code ?? 0, null));
      });
    });
    return child;
  };
  return { spawn, calls };
}

const claudeOk = (text) => ({ stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text, session_id: "s-1" }) + "\n" });
const claudeLimit = () => ({
  stdout: JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "You've hit your weekly limit · resets Dec 20 at 1am" }) + "\n",
  code: 1,
});

function seatHome(labels) {
  const home = tmp("home");
  for (const l of labels) write(path.join(home, ".neo-runner", "seats", "claude", l, "token"), tokenFor(l) + "\n");
  return home;
}

function deps(extra) {
  const home = extra.home || tmp("home");
  return {
    which: (n) => "/fake/bin/" + n,
    config: {},
    home,
    root: path.join(home, "NeoWorkspaces"),
    state: freshPicks(),
    baseEnv: { PATH: "/usr/bin:/bin", HOME: home, ANTHROPIC_API_KEY: "sk-ant-api-SHOULD-NOT-PASS", GEMINI_API_KEY: "AIzaSHOULDNOTPASS000", KEEP: "1" },
    ...extra,
  };
}

// ------------------------------------------------------------------ validation

test("runCosTurn refuses any cli but claude or agy", async () => {
  for (const cli of [undefined, "", "codex", "zsh", "/bin/sh", "claude ", "CLAUDE", ["claude"]]) {
    await assert.rejects(runner.runCosTurn({ cli, prompt: "hi" }, deps({})), (e) => e instanceof runner.Refused && /cli must be claude or agy/.test(e.message));
  }
});

test("runCosTurn refuses a missing, empty, oversized or non-string prompt", async () => {
  const big = "x".repeat(1024 * 1024 + 1);
  for (const prompt of [undefined, "", "   ", 42, { a: 1 }, big, "a\u0000b"]) {
    await assert.rejects(runner.runCosTurn({ cli: "claude", prompt }, deps({})), runner.Refused);
  }
  // agy takes its prompt as an argument: a smaller cap.
  await assert.rejects(runner.runCosTurn({ cli: "agy", prompt: "x".repeat(runner.COS_AGY_PROMPT_MAX + 1) }, deps({ config: { cosAgy: true } })), /too long for agy/);
});

test("runCosTurn refuses a bad model, system prompt or product slug", async () => {
  for (const model of ["", "opus 4", "--dangerously-skip-permissions", "-p", "a/b", "x".repeat(65), "claude;rm", 7]) {
    await assert.rejects(runner.runCosTurn({ cli: "claude", prompt: "hi", model }, deps({})), /bad model/);
  }
  for (const productSlug of ["", "../etc", "/tmp", "Foo", "a b", "-x", 3]) {
    await assert.rejects(runner.runCosTurn({ cli: "claude", prompt: "hi", productSlug }, deps({})), /bad product slug/);
  }
  for (const systemPrompt of [5, "x".repeat(256 * 1024 + 1), "a\u0000"]) {
    await assert.rejects(runner.runCosTurn({ cli: "claude", prompt: "hi", systemPrompt }, deps({})), /bad system prompt/);
  }
});

test("checkCosTurn clamps timeoutMs and maxTurns and accepts ordinary model ids", () => {
  const base = { cli: "claude", prompt: "hi" };
  assert.equal(runner.checkCosTurn(base).timeoutMs, 180000);
  assert.equal(runner.checkCosTurn(base).maxTurns, 6);
  assert.equal(runner.checkCosTurn({ ...base, timeoutMs: 1 }).timeoutMs, 10000);
  assert.equal(runner.checkCosTurn({ ...base, timeoutMs: 1e9 }).timeoutMs, 300000);
  assert.equal(runner.checkCosTurn({ ...base, timeoutMs: "60000" }).timeoutMs, 180000);
  assert.equal(runner.checkCosTurn({ ...base, maxTurns: 0 }).maxTurns, 1);
  assert.equal(runner.checkCosTurn({ ...base, maxTurns: 99 }).maxTurns, 12);
  assert.equal(runner.checkCosTurn({ ...base, maxTurns: NaN }).maxTurns, 6);
  for (const m of ["claude-opus-4-6", "claude-sonnet-4-6", "opus", "sonnet", "haiku", "gemini-4-neon-high"]) assert.equal(runner.checkCosTurn({ ...base, model: m }).model, m);
});

test("runCosTurn is reachable over the RPC dispatch and refusals come back ok: false", async () => {
  assert.equal(typeof runner.handlers.runCosTurn, "function");
  const sent = [];
  await runner.answerRpc({ id: "r1", method: "runCosTurn", params: { cli: "bash", prompt: "id" } }, (m) => sent.push(m));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ok, false);
  assert.match(sent[0].error, /cli must be claude or agy/);
});

// ------------------------------------------------------------------ claude

test("claude runs read-only with fixed flags, the prompt on stdin, and returns { ok, text, seatLabel, cli }", async () => {
  const home = seatHome(["alpha"]);
  const f = fakeSpawn(() => claudeOk("  Here is the plan.  "));
  const prompt = "What should we ship next? " + "detail ".repeat(5000);
  const r = await runner.runCosTurn({ cli: "claude", prompt, model: "claude-opus-4-6", systemPrompt: "You are the Chief of Staff.", maxTurns: 3 }, deps({ home, spawn: f.spawn }));
  assert.deepEqual(r, { ok: true, text: "Here is the plan.", seatLabel: runner.cosSeatRef("alpha"), cli: "claude" });
  assert.equal(f.calls.length, 1);
  const c = f.calls[0];
  assert.equal(c.bin, "/fake/bin/claude");
  assert.deepEqual(c.args, [
    "-p", "--output-format", "json", "--no-session-persistence", "--max-turns", "3",
    "--tools", "Read,Grep,Glob", "--strict-mcp-config",
    "--disallowedTools", "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch",
    "--model", "claude-opus-4-6",
    "--append-system-prompt", "You are the Chief of Staff.",
  ]);
  assert.ok(!c.args.includes(prompt), "the prompt never goes on argv");
  // 0.4.13: plan mode's built-in prompt overrode the Chief of Staff's and made it refuse to emit action tags.
  assert.ok(!c.args.includes("--permission-mode"), "never --permission-mode");
  assert.ok(!c.args.includes("plan"), "never plan mode");
  const after = (flag) => c.args[c.args.indexOf(flag) + 1];
  assert.equal(after("--tools"), "Read,Grep,Glob");
  assert.ok(c.args.includes("--strict-mcp-config"));
  assert.ok(c.args.includes("--no-session-persistence"));
  assert.equal(c.stdin, prompt);
  assert.equal(c.opts.shell, false);
  assert.equal(c.opts.env.CLAUDE_CODE_OAUTH_TOKEN, tokenFor("alpha"));
  assert.equal(c.opts.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(c.opts.env.GEMINI_API_KEY, undefined);
  assert.equal(c.opts.env.KEEP, "1");
});

test("claude with no seat uses this Mac's own login and still strips API keys", async () => {
  const f = fakeSpawn(() => claudeOk("ok"));
  const r = await runner.runCosTurn({ cli: "claude", prompt: "hi" }, deps({ spawn: f.spawn }));
  assert.deepEqual(r, { ok: true, text: "ok", seatLabel: null, cli: "claude" });
  assert.equal(f.calls[0].opts.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(f.calls[0].opts.env.ANTHROPIC_API_KEY, undefined);
  assert.ok(!f.calls[0].args.includes("--model"));
  assert.ok(!f.calls[0].args.includes("--append-system-prompt"));
});

test("a usage limit on the first seat moves the turn to the next open seat", async () => {
  const home = seatHome(["one", "two"]);
  const f = fakeSpawn((call, n) => (n === 1 ? claudeLimit() : claudeOk("answered on the second seat")));
  const r = await runner.runCosTurn({ cli: "claude", prompt: "hi" }, deps({ home, spawn: f.spawn }));
  assert.equal(f.calls.length, 2);
  const used = f.calls.map((c) => c.opts.env.CLAUDE_CODE_OAUTH_TOKEN);
  assert.notEqual(used[0], used[1]);
  assert.equal(r.ok, true);
  assert.equal(r.text, "answered on the second seat");
  const second = ["one", "two"].find((l) => runner.cosSeatRef(l) === r.seatLabel);
  assert.equal(used[1], tokenFor(second));
});

test("every seat at its limit fails after at most four tries, with a scrubbed error", async () => {
  const home = seatHome(["a1", "a2", "a3", "a4", "a5", "a6"]);
  const f = fakeSpawn(() => ({ stdout: "", stderr: "Claude AI usage limit reached for nick@example.com token sk-ant-oat01-" + "z".repeat(40) + "\n", code: 1 }));
  await assert.rejects(runner.runCosTurn({ cli: "claude", prompt: "hi" }, deps({ home, spawn: f.spawn })), (e) => {
    assert.match(e.message, /every claude seat on this Mac is at its usage limit/);
    assert.ok(!/@example\.com|sk-ant/.test(e.message), e.message);
    return true;
  });
  assert.equal(f.calls.length, 4);
  assert.equal(new Set(f.calls.map((c) => c.opts.env.CLAUDE_CODE_OAUTH_TOKEN)).size, 4);
});

test("a non-quota failure stops at once and never rotates seats", async () => {
  const home = seatHome(["one", "two"]);
  const f = fakeSpawn(() => ({ stdout: JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 500 overloaded" }), code: 1 }));
  await assert.rejects(runner.runCosTurn({ cli: "claude", prompt: "hi" }, deps({ home, spawn: f.spawn })), /claude failed: API Error: 500 overloaded/);
  assert.equal(f.calls.length, 1);
});

test("an empty answer or max-turns stop is a failure, not an empty success", async () => {
  const f = fakeSpawn(() => ({ stdout: JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: false }) }));
  await assert.rejects(runner.runCosTurn({ cli: "claude", prompt: "hi" }, deps({ spawn: f.spawn })), /error_max_turns/);
});

test("a turn past its timeout is killed and reported", async () => {
  const f = fakeSpawn(() => ({ hang: true }));
  await assert.rejects(runner.runCosTurn({ cli: "claude", prompt: "hi" }, deps({ spawn: f.spawn, timeoutMs: 20 })), /timed out after 0s/);
  assert.deepEqual(f.calls[0].killed.slice(0, 1), ["SIGTERM"]);
});

test("the turn reads the mapped product folder, else ~/NeoWorkspaces/<slug>, else ~/NeoWorkspaces", async () => {
  const home = tmp("cwd");
  const repo = path.join(home, "code", "acme");
  fs.mkdirSync(repo, { recursive: true });
  const root = path.join(home, "NeoWorkspaces");
  fs.mkdirSync(path.join(root, "beta"), { recursive: true });
  const f = fakeSpawn(() => claudeOk("ok"));
  const d = deps({ home, root, spawn: f.spawn, config: { workspaceMap: { acme: repo, broken: "/nope/missing" } } });
  await runner.runCosTurn({ cli: "claude", prompt: "hi", productSlug: "acme" }, d);
  await runner.runCosTurn({ cli: "claude", prompt: "hi", productSlug: "beta" }, d);
  await runner.runCosTurn({ cli: "claude", prompt: "hi", productSlug: "broken" }, d);
  await runner.runCosTurn({ cli: "claude", prompt: "hi" }, d);
  assert.deepEqual(f.calls.map((c) => c.opts.cwd), [fs.realpathSync(repo), fs.realpathSync(path.join(root, "beta")), fs.realpathSync(root), fs.realpathSync(root)]);
});

test("parseClaudeCosOutput reads a single object, trailing JSON after log lines, and returns null for none", () => {
  assert.equal(runner.parseClaudeCosOutput(JSON.stringify({ type: "result", result: "a", is_error: false })).text, "a");
  assert.equal(runner.parseClaudeCosOutput("warming up\nnote: x\n" + JSON.stringify({ type: "result", result: "b", is_error: false }) + "\n").text, "b");
  assert.equal(runner.parseClaudeCosOutput('{"type":"system"}\n{"type":"result","result":"c","is_error":false}').text, "c");
  assert.equal(runner.parseClaudeCosOutput("plain text"), null);
  assert.equal(runner.parseClaudeCosOutput(""), null);
  assert.equal(runner.parseClaudeCosOutput(JSON.stringify({ type: "result", result: "x", is_error: true })).isError, true);
});

// ------------------------------------------------------------------ agy

test("agy is refused unless this Mac opts in with cosAgy: true", async () => {
  const f = fakeSpawn(() => ({ stdout: "{}" }));
  await assert.rejects(runner.runCosTurn({ cli: "agy", prompt: "hi" }, deps({ spawn: f.spawn })), /agy turns are off on this Mac/);
  assert.equal(f.calls.length, 0);
});

test("agy runs with fixed flags (never --dangerously-skip-permissions) and its JSON answer is parsed", async () => {
  const home = tmp("agy");
  write(path.join(home, ".neo-runner", "seats", "agy", "g1", "home", ".gemini", "oauth_creds.json"), "{}");
  const f = fakeSpawn(() => ({ stdout: "error: noise\n" + JSON.stringify({ conversation_id: "c-1", status: "SUCCESS", response: "Neon says hi\n", error: "" }) + "\n" }));
  const r = await runner.runCosTurn(
    { cli: "agy", prompt: "Status?", model: "gemini-4-neon-high", systemPrompt: "ignored for agy", timeoutMs: 60000 },
    deps({ home, spawn: f.spawn, config: { cosAgy: true } })
  );
  assert.deepEqual(r, { ok: true, text: "Neon says hi", seatLabel: runner.cosSeatRef("g1"), cli: "agy" });
  const c = f.calls[0];
  assert.equal(c.bin, "/fake/bin/agy");
  assert.deepEqual(c.args, ["--sandbox", "--disable-slash-commands", "--output-format", "json", "--print-timeout", "55s", "--model", "gemini-4-neon-high", "-p", "Status?"]);
  assert.ok(!c.args.includes("--dangerously-skip-permissions"));
  assert.ok(!c.args.includes("--add-dir"));
  assert.ok(!c.args.join(" ").includes("ignored for agy"));
  assert.equal(c.opts.env.HOME, path.join(home, ".neo-runner", "seats", "agy", "g1", "home"));
  assert.equal(c.opts.env.GEMINI_API_KEY, undefined);
});

test("an agy ERROR status is a failure; an agy quota error rotates to the next seat", async () => {
  const home = tmp("agy2");
  // Distinct logins: two folders holding the same login are one seat.
  for (const l of ["g1", "g2"]) write(path.join(home, ".neo-runner", "seats", "agy", l, "home", ".gemini", "oauth_creds.json"), JSON.stringify({ refresh_token: "rt-" + l }));
  const bad = fakeSpawn(() => ({ stdout: JSON.stringify({ conversation_id: "", status: "ERROR", response: "", error: "Error: empty prompt" }), code: 1 }));
  await assert.rejects(runner.runCosTurn({ cli: "agy", prompt: "hi" }, deps({ home, spawn: bad.spawn, config: { cosAgy: true } })), /agy failed: Error: empty prompt/);
  assert.equal(bad.calls.length, 1);
  const quota = fakeSpawn((c, n) =>
    n === 1
      ? { stdout: JSON.stringify({ status: "ERROR", response: "", error: "RESOURCE_EXHAUSTED: quota exceeded" }), code: 1 }
      : { stdout: JSON.stringify({ conversation_id: "c2", status: "SUCCESS", response: "second seat" }) }
  );
  const r = await runner.runCosTurn({ cli: "agy", prompt: "hi" }, deps({ home, spawn: quota.spawn, config: { cosAgy: true } }));
  assert.equal(quota.calls.length, 2);
  assert.notEqual(quota.calls[0].opts.env.HOME, quota.calls[1].opts.env.HOME);
  assert.equal(r.text, "second seat");
});

test("parseAgyCosOutput reads agy's JSON and returns null without one", () => {
  const o = runner.parseAgyCosOutput(JSON.stringify({ conversation_id: "c", status: "SUCCESS", response: "r", error: "" }));
  assert.deepEqual(o, { text: "r", isError: false, conversationId: "c", error: null });
  assert.equal(runner.parseAgyCosOutput("nothing here"), null);
});

// ------------------------------------------------------------------ scrubbing and seat exclusion

test("sanitizeCosError drops emails, tokens, keys and the home folder", () => {
  const s = runner.sanitizeCosError("at /Users/me/x for a@b.co with sk-ant-oat01-abcdefghijk and AIzaSyA1234567890abc and eyJhbGciOi.eyJzdWIi.sig", "/Users/me");
  assert.ok(!/a@b\.co|sk-ant|AIza|eyJ|\/Users\/me/.test(s), s);
  assert.ok(s.length <= 200);
});

test("the seat Neo is told about is a stable hash, never the label (often an email)", () => {
  const ref = runner.cosSeatRef("someone@example.com");
  assert.match(ref, /^seat-[0-9a-f]{8}$/);
  assert.equal(ref, runner.cosSeatRef("someone@example.com"));
  assert.notEqual(ref, runner.cosSeatRef("other@example.com"));
  assert.equal(runner.cosSeatRef(null), null);
});

test("pickLocalSeat skips excluded labels", () => {
  const home = seatHome(["x", "y"]);
  const state = freshPicks();
  assert.equal(runner.pickLocalSeat("claude", { home, state, exclude: ["x"] }).label, "y");
  assert.equal(runner.pickLocalSeat("claude", { home, state, exclude: ["x", "y"] }), null);
});
