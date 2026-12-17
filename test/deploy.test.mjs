// 0.4.17: Neo Cloud v1. `studio-team deploy --dir <build> [--app <name>]` and `studio-team deployments`, ported from
// Studio OS (5f00a34). Runs the bundled CLI against a local stand-in for Neo; the CLI finds it the way a Mac worker
// does (loopback STUDIO_DAEMON_URL -> ~/.neo-runner/config.json base), and never reads this Mac's own pairing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "studio-team");
const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neo-runner-" + name + "-")));
const write = (p, body) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
};
/** Make os.userInfo().homedir report home in the CLI child, so it never falls back to this Mac's real ~/.neo-runner. */
const realHomeIs = (home) =>
  "--import=data:text/javascript," + encodeURIComponent(`import os from "node:os"; const u = os.userInfo; os.userInfo = (o) => ({ ...u(o), homedir: ${JSON.stringify(home)} });`);

const run = (args, env) =>
  new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env, encoding: "utf8" }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout, err: stderr }));
  });

/** A stand-in for Neo's /api/{session,lead}/cloud routes; records every request with its body unzipped. */
async function fakeNeo(reply) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const gz = req.headers["content-encoding"] === "gzip";
      const text = raw.length ? (gz ? zlib.gunzipSync(raw) : raw).toString("utf8") : "";
      const hit = { method: req.method, url: req.url, headers: req.headers, gz, body: text ? JSON.parse(text) : undefined };
      hits.push(hit);
      const [status, payload] = reply(hit);
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { hits, url: "http://127.0.0.1:" + server.address().port, close: () => new Promise((r) => server.close(r)) };
}

function pairedEnv(neoUrl, tokens) {
  const home = tmp("deploy-home");
  write(path.join(home, ".neo-runner", "config.json"), JSON.stringify({ base: neoUrl, workspaceMap: { rocket: "/tmp" } }));
  return { PATH: process.env.PATH, HOME: home, NODE_OPTIONS: realHomeIs(home), STUDIO_PRODUCT_SLUG: "rocket", STUDIO_DAEMON_URL: "http://127.0.0.1:9", ...tokens };
}

function buildDir() {
  const dir = tmp("deploy-dist");
  write(path.join(dir, "index.html"), "<!doctype html><h1>hi</h1>");
  write(path.join(dir, "assets", "app.js"), "console.log(1)");
  write(path.join(dir, "assets", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]));
  // Never uploaded: secrets, keys, VCS, dependencies, OS litter, symlinks.
  write(path.join(dir, ".env"), "SECRET=1");
  write(path.join(dir, ".env.production"), "SECRET=2");
  write(path.join(dir, "server.pem"), "x");
  write(path.join(dir, "deploy.key"), "x");
  write(path.join(dir, "id_rsa.pub"), "x");
  write(path.join(dir, ".npmrc"), "//registry/:_authToken=x");
  write(path.join(dir, ".DS_Store"), "x");
  write(path.join(dir, ".git", "config"), "[core]");
  write(path.join(dir, "node_modules", "dep", "index.js"), "x");
  fs.symlinkSync("/etc/hosts", path.join(dir, "hosts"));
  return dir;
}

const DEPLOYED = {
  deployment: {
    url: "https://rocket-play.games.example",
    pagesUrl: "https://rocket-play-abc.pages.dev",
    appSlug: "play",
    fileCount: 3,
    sizeBytes: 48,
    dnsReady: true,
  },
};

test("deploy gzips a JSON upload of the build, skips secrets/.git/node_modules/symlinks, and prints the live URL", async () => {
  const neo = await fakeNeo(() => [200, DEPLOYED]);
  try {
    const dir = buildDir();
    const r = await run(["deploy", "--dir", dir, "--app", " play "], pairedEnv(neo.url, { STUDIO_SESSION_TOKEN: "ses-1" }));
    assert.equal(r.code, 0, r.err);

    assert.equal(neo.hits.length, 1);
    const [hit] = neo.hits;
    assert.equal(hit.method, "POST");
    assert.equal(hit.url, "/api/session/cloud/deploy");
    assert.equal(hit.headers["x-studio-session-token"], "ses-1");
    assert.equal(hit.headers["x-studio-lead-token"], undefined);
    assert.equal(hit.headers["content-type"], "application/json");
    assert.ok(hit.gz, "the body is gzipped");

    assert.equal(hit.body.app, "play");
    assert.equal(hit.body.commitSha, undefined, "not a git checkout: no commitSha");
    const byPath = Object.fromEntries(hit.body.files.map((f) => [f.path, f]));
    assert.deepEqual(Object.keys(byPath).sort(), ["assets/app.js", "assets/logo.png", "index.html"]);
    assert.equal(Buffer.from(byPath["index.html"].base64, "base64").toString(), "<!doctype html><h1>hi</h1>");
    assert.deepEqual([...Buffer.from(byPath["assets/logo.png"].base64, "base64")], [0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
    assert.equal(byPath["index.html"].contentType, "text/html; charset=utf-8");
    assert.equal(byPath["assets/app.js"].contentType, "text/javascript; charset=utf-8");
    assert.equal(byPath["assets/logo.png"].contentType, "image/png");
    assert.doesNotMatch(JSON.stringify(hit.body), /SECRET|_authToken/);

    assert.match(r.out, /^Live: https:\/\/rocket-play\.games\.example$/m);
    assert.match(r.out, /^Pages: https:\/\/rocket-play-abc\.pages\.dev$/m);
    assert.match(r.err, /skipped 7 secret or system file\(s\) and 1 symlink\(s\)/);
    assert.match(r.err, /uploading 3 file\(s\)/);
  } finally {
    await neo.close();
  }
});

test("deploy prefers the lead token, and --json prints the daemon's answer", async () => {
  const neo = await fakeNeo(() => [200, DEPLOYED]);
  try {
    const r = await run(["deploy", "--dir", buildDir(), "--json"], pairedEnv(neo.url, { STUDIO_LEAD_TOKEN: "lead-1", STUDIO_SESSION_TOKEN: "ses-1" }));
    assert.equal(r.code, 0, r.err);
    assert.equal(neo.hits[0].url, "/api/lead/cloud/deploy");
    assert.equal(neo.hits[0].headers["x-studio-lead-token"], "lead-1");
    assert.equal(neo.hits[0].headers["x-studio-session-token"], undefined);
    assert.equal(neo.hits[0].body.app, undefined);
    assert.equal(JSON.parse(r.out).deployment.url, DEPLOYED.deployment.url);
  } finally {
    await neo.close();
  }
});

test("deploy refuses before uploading: no --dir, a missing folder, no token; a 409 exits 4", async () => {
  const neo = await fakeNeo(() => [409, { error: "rocket-play.games.example belongs to another product" }]);
  try {
    const env = pairedEnv(neo.url, { STUDIO_SESSION_TOKEN: "ses-1" });
    const noDir = await run(["deploy"], env);
    assert.equal(noDir.code, 2);
    assert.match(noDir.err, /deploy needs --dir/);
    const missing = await run(["deploy", "--dir", path.join(tmp("deploy-none"), "dist")], env);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /does not exist/);
    const stray = await run(["deploy", "dist"], env);
    assert.equal(stray.code, 2);
    const noToken = await run(["deploy", "--dir", buildDir()], pairedEnv(neo.url, {}));
    assert.equal(noToken.code, 3);
    assert.match(noToken.err, /neither STUDIO_LEAD_TOKEN nor STUDIO_SESSION_TOKEN/);
    assert.equal(neo.hits.length, 0, "nothing was sent");

    const taken = await run(["deploy", "--dir", buildDir(), "--app", "play"], env);
    assert.equal(taken.code, 4);
    assert.match(taken.err, /refused \(409\): rocket-play\.games\.example belongs to another product/);
  } finally {
    await neo.close();
  }
});

test("deployments lists the product's live URLs, and says when Neo Cloud is off or empty", async () => {
  let reply = {
    active: true,
    baseDomain: "games.example",
    deployments: [
      { appSlug: "default", url: "https://rocket.games.example", fileCount: 12, sizeBytes: 2 * 1024 * 1024, updatedAt: "2026-12-17T20:30:00.000Z", deployedBy: "engine" },
      { appSlug: "play", url: "https://rocket-play.games.example", fileCount: 3, sizeBytes: 48, updatedAt: "2026-12-17T21:00:00.000Z" },
    ],
  };
  const neo = await fakeNeo(() => [200, reply]);
  try {
    const env = pairedEnv(neo.url, { STUDIO_SESSION_TOKEN: "ses-1" });
    const r = await run(["deployments"], env);
    assert.equal(r.code, 0, r.err);
    assert.equal(neo.hits[0].method, "GET");
    assert.equal(neo.hits[0].url, "/api/session/cloud/deployments");
    assert.equal(neo.hits[0].headers["x-studio-session-token"], "ses-1");
    assert.match(r.out, /^default\s+https:\/\/rocket\.games\.example  \(12 files, 2\.0 MiB, updated 2026-12-17T20:30 by engine\)$/m);
    assert.match(r.out, /^play\s+https:\/\/rocket-play\.games\.example  \(3 files, 0\.00 MiB, updated 2026-12-17T21:00\)$/m);

    const lead = await run(["deployments"], pairedEnv(neo.url, { STUDIO_LEAD_TOKEN: "lead-1" }));
    assert.equal(lead.code, 0, lead.err);
    assert.equal(neo.hits[1].url, "/api/lead/cloud/deployments");

    reply = { active: true, baseDomain: "games.example", deployments: [] };
    assert.match((await run(["deployments"], env)).out, /No Neo Cloud deployments yet.*hosting domain games\.example/);
    reply = { active: false, deployments: [] };
    assert.match((await run(["deployments"], env)).out, /not enabled yet/);
  } finally {
    await neo.close();
  }
});
