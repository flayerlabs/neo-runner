// 0.4.14: the token scan runs in a worker thread and the WebSocket opens at once, never behind it.
// On the founder's Mac Studio the in-thread scan froze the event loop for 6 to 54 s per call.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runner = await import(path.join(ROOT, "lib", "runner.mjs"));

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/** The worst event-loop stall while fn runs, sampled every 5 ms. */
async function maxStallDuring(fn) {
  let max = 0;
  let last = performance.now();
  const t = setInterval(() => {
    const n = performance.now();
    max = Math.max(max, n - last - 5);
    last = n;
  }, 5);
  try {
    const out = await fn();
    return { max, out };
  } finally {
    clearInterval(t);
  }
}

/** A WebSocket stand-in: records what was sent and lets the test fire open/close, or never fire anything. */
function fakeSockets() {
  const made = [];
  class FakeWS {
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      this.readyState = 0;
      this.sent = [];
      this.closed = 0;
      this.handlers = {};
      made.push(this);
    }
    addEventListener(type, fn) {
      (this.handlers[type] ||= []).push(fn);
    }
    fire(type, ev = {}) {
      for (const fn of this.handlers[type] || []) fn(ev);
    }
    open() {
      this.readyState = 1;
      this.fire("open");
    }
    send(s) {
      this.sent.push(JSON.parse(s));
    }
    close() {
      this.closed++;
      this.readyState = 2;
    }
  }
  return { FakeWS, made };
}

const noPtys = () => ({ closeAll() {}, handle() {} });
const stay = () => {};

test("startConnection opens the socket synchronously, without waiting on any metrics or token scan", () => {
  const { FakeWS, made } = fakeSockets();
  let scans = 0;
  runner.startConnection({
    url: "wss://neo.example/ws/runner",
    token: "t0k",
    WebSocket: FakeWS,
    createPtyHost: noPtys, onUnlinked: stay,
    connectTimeoutMs: 60000,
    metrics: () => ({ ramUsedPct: 1, tokenUsage: (scans++, undefined) }),
  });
  assert.equal(made.length, 1, "the socket exists before startConnection returns");
  assert.equal(made[0].opts.headers.Authorization, "Bearer t0k");
  assert.equal(scans, 0, "nothing is read before the socket opens");
  made[0].open();
  assert.equal(made[0].sent[0].type, "hello");
  assert.equal(made[0].sent[0].version, runner.VERSION);
  // Stop this socket's timers so the test process can exit.
  made[0].fire("close", { code: 4003 });
});

test("run() starts the metrics loop and the connection side by side, never chained", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  const run = src.slice(src.indexOf("\nfunction run()"), src.indexOf("\nfunction mapCmd("));
  assert.match(run, /startMetricsLoop\(\);\n  startConnection\(\{ url, token \}\);/);
  assert.ok(!/\.finally\(|await /.test(run), "run() must not wait on anything before connecting");
  assert.equal(runner.CONNECT_TIMEOUT_MS, 15000);
});

test("a socket stuck CONNECTING is closed after the connect timeout and a new one is opened", async () => {
  const { FakeWS, made } = fakeSockets();
  const logs = [];
  const log = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    runner.startConnection({ url: "wss://neo.example/ws/runner", token: "t", WebSocket: FakeWS, createPtyHost: noPtys, onUnlinked: stay, connectTimeoutMs: 150 });
    await sleep(75);
    assert.equal(made[0].closed, 0, "not before the timeout");
    await sleep(150);
    assert.equal(made[0].closed, 1, "a hung handshake is force-closed");
    assert.ok(logs.some((l) => /connect timed out after 150ms; reconnecting in 1000ms/.test(l)));
    // A late close event from the dead socket must not schedule a second reconnect.
    made[0].fire("close", { code: 1006 });
    for (let i = 0; i < 200 && made.length < 2; i++) await sleep(10);
    assert.equal(made.length, 2, "one reconnect after the 1 s backoff");
    // The new socket opens in time: its timer is cleared and it is never closed.
    made[1].open();
    await sleep(250);
    assert.equal(made.length, 2, "no second reconnect");
    assert.equal(made[1].closed, 0);
    assert.equal(made[1].sent[0].type, "hello");
    made[1].fire("close", { code: 4003 });
  } finally {
    console.log = log;
  }
});

test("refreshMetrics stays under 50 ms while a token scan worker is busy for seconds", async () => {
  // A stand-in worker that burns 2 s of CPU (as a scan of a busy Mac would), then posts its totals.
  const code = `
    const { parentPort } = require("node:worker_threads");
    const end = Date.now() + 2000;
    while (Date.now() < end) {}
    parentPort.postMessage({ type: "tokens", usage: { rocket: { totalTokens: 42 } }, complete: true, ms: 2000 });
  `;
  const w = runner.startTokenWorker({ script: code, eval: true });
  try {
    const opts = { vmStat: async () => "", seats: () => ({}) };
    const { max, out } = await maxStallDuring(async () => {
      const times = [];
      for (let i = 0; i < 10; i++) {
        const t = performance.now();
        await runner.refreshMetrics(opts);
        times.push(performance.now() - t);
        await sleep(100);
      }
      return times;
    });
    assert.ok(Math.max(...out) < 50, "refreshMetrics took " + Math.max(...out).toFixed(1) + " ms");
    assert.ok(max < 50, "event loop stalled " + max.toFixed(1) + " ms");
    assert.equal((await runner.refreshMetrics(opts)).tokenUsage, undefined, "no totals until the worker posts");
    for (let i = 0; i < 40 && !runner.latestTokenUsage(); i++) await sleep(100);
    assert.deepEqual(runner.latestTokenUsage(), { rocket: { totalTokens: 42 } });
    assert.deepEqual((await runner.refreshMetrics(opts)).tokenUsage, { rocket: { totalTokens: 42 } });
  } finally {
    await w.stop();
  }
});

test("the real tokenWorker.mjs scans in its thread and posts only per-product numbers", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neo-runner-tokw-")));
  const ws = path.join(home, "NeoWorkspaces");
  const mapped = path.join(home, "Projects", "rocket");
  fs.mkdirSync(mapped, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  const folder = path.join(home, ".claude", "projects", runner.encodeProjectDir(mapped));
  fs.mkdirSync(folder, { recursive: true });
  const iso = new Date().toISOString();
  fs.writeFileSync(
    path.join(folder, "s.jsonl"),
    JSON.stringify({ type: "assistant", cwd: mapped, timestamp: iso, message: { id: "m1", content: "SECRET", usage: { input_tokens: 7, output_tokens: 3 } } }) + "\n",
  );
  const posts = [];
  const w = runner.startTokenWorker({
    workerData: { home, root: ws, config: { workspaceMap: { rocket: mapped } }, intervalMs: 60000 },
    onUsage: (usage, m) => posts.push({ usage, m }),
  });
  try {
    for (let i = 0; i < 100 && !posts.length; i++) await sleep(50);
    assert.equal(posts.length, 1);
    const { usage, m } = posts[0];
    assert.equal(m.complete, true);
    assert.equal(typeof m.ms, "number");
    assert.deepEqual(Object.keys(usage), ["rocket"]);
    assert.equal(usage.rocket.totalTokens, 10);
    assert.equal(usage.rocket.outputTokens, 3);
    const wire = JSON.stringify(m);
    for (const leak of ["SECRET", home, "m1"]) assert.ok(!wire.includes(leak), "worker leaked " + leak);
  } finally {
    await w.stop();
  }
});

test("a worker that dies is restarted, and the last totals stay meanwhile", async () => {
  const code = `
    const { parentPort } = require("node:worker_threads");
    parentPort.postMessage({ type: "tokens", usage: { a: { totalTokens: 1 } }, complete: true });
    setTimeout(() => process.exit(1), 10);
  `;
  const posts = [];
  const w = runner.startTokenWorker({ script: code, eval: true, restartMs: 30, onUsage: (u) => posts.push(u) });
  try {
    for (let i = 0; i < 60 && posts.length < 2; i++) await sleep(25);
    assert.ok(posts.length >= 2, "restarted after exiting");
  } finally {
    await w.stop();
  }
});
