// neo-runner's token scan, in its own thread so the walk over every Claude Code and Codex transcript folder never
// stalls the main thread's WebSocket, heartbeat or RPC replies (on a busy Mac the walk alone took seconds).
// It scans at once, then every TOKEN_SCAN_MS; while a first scan of a busy Mac is still catching up (its budget ran out
// before every file was read), the next pass starts after a second and carries on from the byte offsets it reached.
// Unchanged transcripts cost one stat each; a grown one is read only from where the last scan stopped.
// Only the per-product numbers scanTokenUsage returns are posted back: no path, prompt or message.
import { parentPort, workerData } from "node:worker_threads";
import { scanTokenUsage, TOKEN_SCAN_MS } from "./runner.mjs";

const o = workerData && typeof workerData === "object" ? workerData : {};
const intervalMs = typeof o.intervalMs === "number" ? o.intervalMs : TOKEN_SCAN_MS;
// Off the main thread a long budget is harmless; it only decides how often a partial total is posted.
const budgetMs = typeof o.budgetMs === "number" ? o.budgetMs : 20000;
const opts = { budgetMs };
for (const k of ["home", "root", "config"]) if (o[k] !== undefined) opts[k] = o[k];

function pass() {
  const t0 = performance.now();
  let complete = true;
  try {
    const r = scanTokenUsage({ ...opts, now: Date.now() });
    complete = r.complete;
    parentPort.postMessage({ type: "tokens", usage: r.usage, complete: r.complete, ms: Math.round(performance.now() - t0) });
  } catch {}
  setTimeout(pass, complete ? intervalMs : 1000);
}

pass();
