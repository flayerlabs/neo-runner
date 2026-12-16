import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const up = await import(path.join(ROOT, "lib", "uploadPull.mjs"));
const runner = await import(path.join(ROOT, "lib", "runner.mjs"));

const TOKEN = "tok-" + "x".repeat(24);
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";

function tmp(name) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neo-upl-" + name + "-")));
}
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const modeOf = (f) => fs.statSync(f).mode & 0o777;

/** A product: a repo folder and two worktrees, all real folders. */
function product(slug = "rocket") {
  const base = tmp(slug);
  const repoDir = path.join(base, "repo");
  const wt1 = path.join(base, "wt", "lead");
  const wt2 = path.join(base, "wt", "engine-w-a");
  for (const d of [repoDir, wt1, wt2]) fs.mkdirSync(d, { recursive: true });
  return { base, p: { slug, repoDir, roles: [{ role: "lead", dir: wt1 }, { role: "engine-w-a", dir: wt2 }] }, repoDir, wt1, wt2 };
}

/**
 * A fake Neo: files is { "<slug>|<relPath>": { bytes, sha256?, size?, header?, status? } }; listing defaults to one entry
 * per file. opts.listStatus forces the listing status. Records every request.
 */
async function fakeNeo(files, opts = {}) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    hits.push({ path: u.pathname, query: u.searchParams.get("path"), auth: req.headers.authorization });
    if (req.headers.authorization !== "Bearer " + TOKEN) {
      res.writeHead(401).end();
      return;
    }
    if (u.pathname === "/api/runners/me/uploads") {
      if (opts.listStatus) {
        res.writeHead(opts.listStatus, { "content-type": "application/json" }).end('{"error":"nope"}');
        return;
      }
      const uploads =
        opts.listing ||
        Object.entries(files).map(([k, f]) => {
          const [slug, relPath] = k.split("|");
          return { slug, relPath, size: f.size ?? f.bytes.length, mtimeMs: 1, sha256: f.sha256 || sha(f.bytes) };
        });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ uploads }));
      return;
    }
    const m = /^\/api\/runners\/me\/uploads\/([^/]+)\/file$/.exec(u.pathname);
    if (m) {
      const f = files[decodeURIComponent(m[1]) + "|" + u.searchParams.get("path")];
      if (!f) {
        res.writeHead(404).end();
        return;
      }
      const headers = { "content-type": "application/octet-stream" };
      if (f.header) headers["x-content-sha256"] = f.header;
      if (f.chunked) headers["transfer-encoding"] = "chunked";
      else headers["content-length"] = String(f.bytes.length);
      res.writeHead(f.status || 200, headers);
      res.end(f.bytes);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  return { base, hits, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

// ------------------------------------------------------------------ path allowlist

test("allowlist: the two flat folders, safe kinds only, never sidecars, traversal or blocked kinds", () => {
  for (const ok of [
    ".studio/cos-attachments/" + UUID + ".zip",
    ".studio/cos-attachments/" + UUID + ".png",
    "company-os/references/foil.tsx",
    "company-os/references/Brand_Guide-v2.PDF",
    "company-os/references/a.b.c.md",
  ]) assert.equal(up.uploadRelPathProblem(ok), null, ok);

  for (const bad of [
    "../secret",
    "company-os/references/../secret.png",
    "company-os/references/sub/a.png",
    "company-os/references/..a.png",
    "company-os/references/a..png",
    "company-os/references/.hidden.png",
    "company-os/references/has space.png",
    "company-os/references/semi;colon.png",
    "company-os/references/$(x).png",
    "company-os/references/noext",
    "/company-os/references/a.png",
    "company-os\\references\\a.png",
    ".studio/cos-attachments/" + UUID + ".json",
    ".studio/cos-attachments/" + UUID.toUpperCase() + ".png",
    ".studio/cos-attachments/not-a-uuid.png",
    ".studio/cos-attachments/sub/" + UUID + ".png",
    ".studio/lead-queue.json",
    "company-os/ROADMAP.md",
    "company-os/references/run.sh",
    "company-os/references/run.SH",
    "company-os/references/setup.exe",
    "company-os/references/disk.dmg",
    "company-os/references/macro.xlsm",
    "company-os/references/macro.docm",
    "company-os/references/lib.dylib",
    "company-os/references/x.command",
    "company-os/references/x.jar",
    "company-os/references/x.py",
    "company-os/references/x.php",
    ".studio/cos-attachments/" + UUID + ".sh",
    "",
    null,
    42,
  ]) assert.notEqual(up.uploadRelPathProblem(bad), null, String(bad));

  // Every blocked kind is refused even with a valid name; no blocked kind is in the safe set.
  for (const ext of up.UPLOAD_BLOCKED_EXTENSIONS) {
    assert.ok(!up.UPLOAD_SAFE_EXTENSIONS.has(ext), ext);
    assert.notEqual(up.uploadRelPathProblem("company-os/references/x" + ext), null, ext);
  }
  assert.equal(up.uploadMaxBytes(".studio/cos-attachments/" + UUID + ".png"), 24 * 1024 * 1024);
  assert.equal(up.uploadMaxBytes("company-os/references/a.png"), 100 * 1024 * 1024);
  assert.equal(up.UPLOAD_MAX_PULLS, 100);
});

test("listing entries: bad slug, bad sha256, oversize and negative sizes are refused", () => {
  const good = { slug: "rocket", relPath: "company-os/references/a.png", size: 3, mtimeMs: 1, sha256: "a".repeat(64) };
  assert.equal(typeof up.checkUploadEntry(good), "object");
  assert.equal(up.checkUploadEntry({ ...good, slug: "../x" }), "bad slug");
  assert.equal(up.checkUploadEntry({ ...good, slug: "Rocket" }), "bad slug");
  assert.equal(up.checkUploadEntry({ ...good, sha256: "A".repeat(64) }), "bad sha256");
  assert.equal(up.checkUploadEntry({ ...good, sha256: "a".repeat(63) }), "bad sha256");
  assert.equal(up.checkUploadEntry({ ...good, size: -1 }), "bad size");
  assert.equal(up.checkUploadEntry({ ...good, size: 1.5 }), "bad size");
  assert.equal(up.checkUploadEntry({ ...good, size: 100 * 1024 * 1024 + 1 }), "too big");
  assert.equal(up.checkUploadEntry({ ...good, relPath: ".studio/cos-attachments/" + UUID + ".png", size: 24 * 1024 * 1024 + 1 }), "too big");
  assert.equal(up.checkUploadEntry(null), "not an object");
});

// ------------------------------------------------------------------ the pull

test("a .zip attachment and a .tsx reference download, verify, land 0600 and mirror into every worktree", async () => {
  const { p, repoDir, wt1, wt2 } = product();
  const zip = Buffer.from("PK\u0003\u0004 not really a zip, never extracted");
  const tsx = Buffer.from("export const Foil = () => <div/>;\n");
  const cosRel = ".studio/cos-attachments/" + UUID + ".zip";
  const refRel = "company-os/references/foil.tsx";
  const neo = await fakeNeo({ ["rocket|" + cosRel]: { bytes: zip, header: sha(zip) }, ["rocket|" + refRel]: { bytes: tsx, chunked: true } });
  try {
    const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
    assert.equal(r.ok, true);
    assert.equal(r.pulled, 2);
    assert.equal(r.mirrored, 4);
    assert.equal(r.refused, 0);
    for (const dir of [repoDir, wt1, wt2]) {
      assert.deepEqual(fs.readFileSync(path.join(dir, cosRel)), zip);
      assert.deepEqual(fs.readFileSync(path.join(dir, refRel)), tsx);
      assert.equal(modeOf(path.join(dir, cosRel)), 0o600);
      assert.equal(modeOf(path.join(dir, refRel)), 0o600);
      // The .zip stays a .zip: nothing extracted beside it, no temp files left.
      assert.deepEqual(fs.readdirSync(path.join(dir, ".studio/cos-attachments")), [UUID + ".zip"]);
      assert.deepEqual(fs.readdirSync(path.join(dir, "company-os/references")), ["foil.tsx"]);
    }
    // Every request carried the token; the file URL encodes slug and path.
    assert.ok(neo.hits.every((h) => h.auth === "Bearer " + TOKEN));
    assert.ok(neo.hits.some((h) => h.path === "/api/runners/me/uploads/rocket/file" && h.query === cosRel));

    // A second pass downloads nothing: every copy already matches its SHA-256.
    const before = neo.hits.length;
    const r2 = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
    assert.equal(r2.pulled, 0);
    assert.equal(r2.mirrored, 0);
    assert.equal(r2.unchanged, 2);
    assert.equal(neo.hits.length, before + 1); // the listing only

    // A worktree that appears later gets the files on the next pass, without a download.
    const wt3 = path.join(path.dirname(wt1), "qa");
    fs.mkdirSync(wt3);
    p.roles.push({ role: "qa", dir: wt3 });
    const r3 = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
    assert.equal(r3.pulled, 0);
    assert.equal(r3.mirrored, 2);
    assert.equal(neo.hits.length, before + 2);
    assert.deepEqual(fs.readFileSync(path.join(wt3, refRel)), tsx);
  } finally {
    await neo.close();
  }
});

test("an existing local copy with the same SHA-256 is not downloaded again; a changed one is replaced", async () => {
  const { p, repoDir } = product();
  const rel = "company-os/references/brief.md";
  const bytes = Buffer.from("# brief v2\n");
  fs.mkdirSync(path.join(repoDir, "company-os/references"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, rel), bytes);
  const neo = await fakeNeo({ ["rocket|" + rel]: { bytes } });
  try {
    const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
    assert.equal(r.pulled, 0);
    assert.ok(!neo.hits.some((h) => h.path.endsWith("/file")));
    fs.writeFileSync(path.join(repoDir, rel), "# brief v1\n");
    const r2 = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
    assert.equal(r2.pulled, 1);
    assert.deepEqual(fs.readFileSync(path.join(repoDir, rel)), bytes);
    assert.equal(modeOf(path.join(repoDir, rel)), 0o600);
  } finally {
    await neo.close();
  }
});

test("traversal, sub-folders, sidecars, blocked kinds and unmapped slugs never reach disk", async () => {
  const { base, p, repoDir, wt1 } = product();
  const b = Buffer.from("payload");
  const s = sha(b);
  const entries = [
    "../secret.txt",
    "company-os/references/../../secret.txt",
    "company-os/references/sub/a.png",
    ".studio/cos-attachments/" + UUID + ".json",
    "company-os/references/run.sh",
    "company-os/references/setup.exe",
    "company-os/references/disk.dmg",
    "company-os/references/macro.xlsm",
    ".studio/lead-queue.json",
  ].map((relPath) => ({ slug: "rocket", relPath, size: b.length, mtimeMs: 1, sha256: s }));
  entries.push({ slug: "ghost", relPath: "company-os/references/a.png", size: b.length, mtimeMs: 1, sha256: s });
  entries.push({ slug: "../rocket", relPath: "company-os/references/a.png", size: b.length, mtimeMs: 1, sha256: s });
  const files = {};
  for (const e of entries) files[e.slug + "|" + e.relPath] = { bytes: b };
  const neo = await fakeNeo(files, { listing: entries });
  try {
    const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
    assert.equal(r.pulled, 0);
    assert.equal(r.refused, entries.length);
    assert.ok(!neo.hits.some((h) => h.path.endsWith("/file")), "no file was even requested");
    assert.ok(!fs.existsSync(path.join(repoDir, ".studio")));
    assert.ok(!fs.existsSync(path.join(repoDir, "company-os")));
    assert.ok(!fs.existsSync(path.join(wt1, "company-os")));
    assert.ok(!fs.existsSync(path.join(base, "secret.txt")));
    assert.ok(!fs.existsSync(path.join(path.dirname(base), "secret.txt")));
    assert.ok(!fs.existsSync(path.join(base, "ghost")));
  } finally {
    await neo.close();
  }
});

test("oversized payloads are refused: by the listing, by Content-Length, and while streaming", async () => {
  const { p, repoDir } = product();
  const big = Buffer.alloc(up.COS_ATTACHMENT_MAX_BYTES + 1, 7);
  const small = Buffer.from("tiny");
  const a = ".studio/cos-attachments/" + UUID + ".png";
  const b = ".studio/cos-attachments/" + UUID.replace("0f8f", "1f8f") + ".png";
  const c = ".studio/cos-attachments/" + UUID.replace("0f8f", "2f8f") + ".png";
  const neo = await fakeNeo(
    {
      ["rocket|" + a]: { bytes: big },
      ["rocket|" + b]: { bytes: big },
      ["rocket|" + c]: { bytes: big, chunked: true },
    },
    {
      listing: [
        { slug: "rocket", relPath: a, size: big.length, mtimeMs: 1, sha256: sha(big) }, // over the cap in the listing
        { slug: "rocket", relPath: b, size: small.length, mtimeMs: 1, sha256: sha(big) }, // lies: Content-Length catches it
        { slug: "rocket", relPath: c, size: small.length, mtimeMs: 1, sha256: sha(big) }, // lies, chunked: the stream cap catches it
      ],
    }
  );
  try {
    const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
    assert.equal(r.pulled, 0);
    assert.equal(r.refused, 3);
    assert.ok(!neo.hits.some((h) => h.query === a), "an oversized listing entry is never requested");
    const dir = path.join(repoDir, ".studio/cos-attachments");
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
  } finally {
    await neo.close();
  }
});

test("a SHA-256 mismatch (body or X-Content-Sha256 header) is discarded and never written", async () => {
  const { p, repoDir, wt1 } = product();
  const bytes = Buffer.from("real bytes");
  const evil = Buffer.from("evil bytes");
  const r1 = "company-os/references/one.png";
  const r2 = "company-os/references/two.png";
  const neo = await fakeNeo(
    { ["rocket|" + r1]: { bytes: evil }, ["rocket|" + r2]: { bytes, header: "b".repeat(64) } },
    {
      listing: [
        { slug: "rocket", relPath: r1, size: bytes.length, mtimeMs: 1, sha256: sha(bytes) },
        { slug: "rocket", relPath: r2, size: bytes.length, mtimeMs: 1, sha256: sha(bytes) },
      ],
    }
  );
  try {
    const logs = [];
    const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN, log: (k, m) => logs.push(m) });
    assert.equal(r.pulled, 0);
    assert.equal(r.refused, 2);
    const dir = path.join(repoDir, "company-os/references");
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
    assert.ok(!fs.existsSync(path.join(wt1, "company-os")));
    assert.ok(logs.some((m) => /did not match its SHA-256/.test(m)));
    assert.ok(logs.every((m) => !m.includes(TOKEN)));
  } finally {
    await neo.close();
  }
});

test("a symlinked folder or file anywhere on the way is refused, in the repo and in a worktree", async () => {
  const outside = tmp("outside");
  const bytes = Buffer.from("ref");
  const rel = "company-os/references/a.png";
  const cosRel = ".studio/cos-attachments/" + UUID + ".png";

  // 1. company-os itself is a symlink out of the repo.
  {
    const { p, repoDir } = product();
    fs.symlinkSync(outside, path.join(repoDir, "company-os"));
    const neo = await fakeNeo({ ["rocket|" + rel]: { bytes } });
    try {
      const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
      assert.equal(r.pulled, 0);
      assert.equal(r.refused, 1);
      assert.deepEqual(fs.readdirSync(outside), []);
    } finally {
      await neo.close();
    }
  }
  // 2. references/ is a symlink.
  {
    const { p, repoDir } = product();
    fs.mkdirSync(path.join(repoDir, "company-os"));
    fs.symlinkSync(outside, path.join(repoDir, "company-os/references"));
    const neo = await fakeNeo({ ["rocket|" + rel]: { bytes } });
    try {
      const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
      assert.equal(r.pulled, 0);
      assert.deepEqual(fs.readdirSync(outside), []);
    } finally {
      await neo.close();
    }
  }
  // 3. The target file is a symlink to a file outside: never followed, never overwritten.
  {
    const { p, repoDir } = product();
    const victim = path.join(outside, "victim.txt");
    fs.writeFileSync(victim, "keep me");
    fs.mkdirSync(path.join(repoDir, ".studio/cos-attachments"), { recursive: true });
    fs.symlinkSync(victim, path.join(repoDir, cosRel));
    const neo = await fakeNeo({ ["rocket|" + cosRel]: { bytes } });
    try {
      const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
      assert.equal(r.pulled, 0);
      assert.equal(fs.readFileSync(victim, "utf8"), "keep me");
      assert.ok(fs.lstatSync(path.join(repoDir, cosRel)).isSymbolicLink());
    } finally {
      await neo.close();
    }
  }
  // 4. The repo is fine but one worktree has a symlinked .studio: the repo and the other worktree get it, that one does not.
  {
    const { p, repoDir, wt1, wt2 } = product();
    fs.symlinkSync(outside, path.join(wt1, ".studio"));
    const neo = await fakeNeo({ ["rocket|" + cosRel]: { bytes } });
    try {
      const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
      assert.equal(r.pulled, 1);
      assert.equal(r.mirrored, 1);
      assert.equal(r.refused, 1);
      assert.ok(fs.existsSync(path.join(repoDir, cosRel)));
      assert.ok(fs.existsSync(path.join(wt2, cosRel)));
      assert.deepEqual(fs.readdirSync(outside).filter((n) => n !== "victim.txt"), []);
    } finally {
      await neo.close();
    }
  }
  // 5. A worktree root that is itself a symlink is refused.
  {
    const { p, repoDir } = product();
    const linkRoot = path.join(path.dirname(repoDir), "linked-wt");
    fs.symlinkSync(outside, linkRoot);
    p.roles = [{ role: "lead", dir: linkRoot }];
    const neo = await fakeNeo({ ["rocket|" + rel]: { bytes } });
    try {
      const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
      assert.equal(r.pulled, 1);
      assert.equal(r.mirrored, 0);
      assert.ok(!fs.existsSync(path.join(outside, "company-os")));
    } finally {
      await neo.close();
    }
  }
});

test("an older Neo without the uploads route (404) is a quiet no-op; other failures log once without the token", async () => {
  const { p, repoDir } = product();
  const neo = await fakeNeo({}, { listStatus: 404 });
  try {
    const logs = [];
    const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN, log: (k, m) => logs.push(m) });
    assert.equal(r.ok, true);
    assert.equal(r.status, 404);
    assert.equal(r.pulled, 0);
    assert.deepEqual(logs, []);
    assert.deepEqual(fs.readdirSync(repoDir), []);
  } finally {
    await neo.close();
  }
  const neo500 = await fakeNeo({}, { listStatus: 500 });
  try {
    const logs = [];
    const r = await up.pullFounderUploads({ products: [p], base: neo500.base, token: TOKEN, log: (k, m) => logs.push(m) });
    assert.equal(r.ok, false);
    assert.equal(logs.length, 1);
  } finally {
    await neo500.close();
  }
  // Unreachable host: never throws.
  const r = await up.pullFounderUploads({ products: [p], base: "http://127.0.0.1:1", token: TOKEN });
  assert.equal(r.ok, false);
  // Not paired: nothing is fetched.
  let called = false;
  const r2 = await up.pullFounderUploads({ products: [p], base: "", token: TOKEN, fetch: () => (called = true) });
  assert.equal(r2.reason, "not paired");
  assert.equal(called, false);
});

test("the runner's own pullFounderUploads is quiet against a 404 and uses its config's base and token", async () => {
  const { p } = product();
  const neo = await fakeNeo({}, { listStatus: 404 });
  try {
    const logs = [];
    const r = await runner.pullFounderUploads({ config: { base: neo.base + "/" }, token: TOKEN, products: [p], log: (m) => logs.push(m), logState: { last: null } });
    assert.equal(r.status, 404);
    assert.deepEqual(logs, []);
    assert.equal(neo.hits[0].path, "/api/runners/me/uploads");
  } finally {
    await neo.close();
  }
});

test("at most UPLOAD_MAX_PULLS downloads per pass; the rest come on the next", async () => {
  const { p, repoDir } = product();
  const files = {};
  for (let i = 0; i < 5; i++) files["rocket|company-os/references/f" + i + ".txt"] = { bytes: Buffer.from("file " + i) };
  const neo = await fakeNeo(files);
  try {
    const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN, maxPulls: 3 });
    assert.equal(r.pulled, 3);
    const r2 = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN, maxPulls: 3 });
    assert.equal(r2.pulled, 2);
    assert.equal(fs.readdirSync(path.join(repoDir, "company-os/references")).length, 5);
    // maxPulls can only lower the hard cap, never raise it.
    const r3 = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN, maxPulls: 10000 });
    assert.equal(r3.pulled, 0);
  } finally {
    await neo.close();
  }
});

test("a product with no mapped repo pulls into its first workspace and mirrors into the rest", async () => {
  const { p, wt1, wt2 } = product();
  p.repoDir = null;
  const rel = "company-os/references/plan.pdf";
  const bytes = Buffer.from("%PDF-1.4");
  const neo = await fakeNeo({ ["rocket|" + rel]: { bytes } });
  try {
    const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
    assert.equal(r.pulled, 1);
    assert.equal(r.mirrored, 1);
    assert.equal(modeOf(path.join(wt1, rel)), 0o600);
    assert.equal(modeOf(path.join(wt2, rel)), 0o600);
  } finally {
    await neo.close();
  }
});

// ------------------------------------------------------------------ spawn-time mirror

test("mirrorExistingUploads copies only safe regular files from the repo into a new worktree", async () => {
  const { repoDir, wt1 } = product();
  const outside = tmp("outside");
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  const cos = path.join(repoDir, ".studio/cos-attachments");
  const refs = path.join(repoDir, "company-os/references");
  fs.mkdirSync(cos, { recursive: true });
  fs.mkdirSync(refs, { recursive: true });
  fs.writeFileSync(path.join(cos, UUID + ".zip"), "zip");
  fs.writeFileSync(path.join(cos, UUID + ".json"), "{}"); // sidecar: stays behind
  fs.writeFileSync(path.join(refs, "foil.tsx"), "tsx");
  fs.writeFileSync(path.join(refs, "run.sh"), "#!/bin/sh"); // blocked
  fs.mkdirSync(path.join(refs, "sub"));
  fs.writeFileSync(path.join(refs, "sub", "a.png"), "png"); // nested: stays behind
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(refs, "link.txt")); // symlink: stays behind

  const r = await up.mirrorExistingUploads(repoDir, wt1);
  assert.equal(r.written, 2);
  assert.deepEqual(fs.readdirSync(path.join(wt1, ".studio/cos-attachments")), [UUID + ".zip"]);
  assert.deepEqual(fs.readdirSync(path.join(wt1, "company-os/references")), ["foil.tsx"]);
  assert.equal(modeOf(path.join(wt1, "company-os/references/foil.tsx")), 0o600);
  assert.equal(modeOf(path.join(wt1, ".studio/cos-attachments", UUID + ".zip")), 0o600);

  // Idempotent.
  assert.deepEqual(await up.mirrorExistingUploads(repoDir, wt1), { written: 0, unchanged: 2, refused: 0 });
  // Same folder: nothing.
  assert.deepEqual(await up.mirrorExistingUploads(repoDir, repoDir), { written: 0, unchanged: 0, refused: 0 });

  // A symlinked references folder in the repo is never read from.
  const { repoDir: repo2, wt1: wtB } = product("other");
  fs.mkdirSync(path.join(repo2, "company-os"));
  fs.symlinkSync(outside, path.join(repo2, "company-os/references"));
  assert.equal((await up.mirrorExistingUploads(repo2, wtB)).written, 0);
  assert.ok(!fs.existsSync(path.join(wtB, "company-os")));

  // A symlinked target folder in the worktree is refused, never written through.
  const { repoDir: repo3, wt1: wtC } = product("third");
  fs.mkdirSync(path.join(repo3, "company-os/references"), { recursive: true });
  fs.writeFileSync(path.join(repo3, "company-os/references/a.md"), "a");
  fs.mkdirSync(path.join(wtC, "company-os"));
  const outside2 = tmp("outside2");
  fs.symlinkSync(outside2, path.join(wtC, "company-os/references"));
  const r3 = await up.mirrorExistingUploads(repo3, wtC);
  assert.equal(r3.written, 0);
  assert.equal(r3.refused, 1);
  assert.deepEqual(fs.readdirSync(outside2), []);
});

test("writeUploadAtomic refuses bad bytes, bad paths and blocked kinds before touching disk", () => {
  const { repoDir } = product();
  const b = Buffer.from("x");
  assert.throws(() => up.writeUploadAtomic(repoDir, "company-os/references/a.png", b, "0".repeat(64)), up.UploadRefused);
  assert.throws(() => up.writeUploadAtomic(repoDir, "company-os/references/a.sh", b, sha(b)), up.UploadRefused);
  assert.throws(() => up.writeUploadAtomic(repoDir, "../a.png", b, sha(b)), up.UploadRefused);
  assert.deepEqual(fs.readdirSync(repoDir), []);
  assert.equal(up.writeUploadAtomic(repoDir, "company-os/references/a.png", b, sha(b)), "written");
  assert.equal(up.writeUploadAtomic(repoDir, "company-os/references/a.png", b, sha(b)), "unchanged");
  assert.equal(modeOf(path.join(repoDir, "company-os/references/a.png")), 0o600);
  // A folder where the file should be is refused.
  fs.mkdirSync(path.join(repoDir, "company-os/references/b.png"));
  assert.throws(() => up.writeUploadAtomic(repoDir, "company-os/references/b.png", b, sha(b)), up.UploadRefused);
});

// ------------------------------------------------------------------ CoS attachments never reach git

const gitT = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

/** A real git repo with one commit and two linked worktrees (git worktree add). */
function gitProduct(slug = "rocket") {
  const base = tmp(slug + "-git");
  const repoDir = path.join(base, "repo");
  fs.mkdirSync(repoDir);
  gitT(repoDir, "init", "-q", "-b", "main");
  gitT(repoDir, "commit", "-q", "--allow-empty", "-m", "init");
  const wt1 = path.join(base, "wt", "lead");
  const wt2 = path.join(base, "wt", "engine-w-a");
  gitT(repoDir, "worktree", "add", "-q", "-b", "lead", wt1);
  gitT(repoDir, "worktree", "add", "-q", "-b", "engine", wt2);
  return { p: { slug, repoDir, roles: [{ role: "lead", dir: wt1 }, { role: "engine-w-a", dir: wt2 }] }, repoDir, wt1, wt2 };
}

const ruleCount = (file) => fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() === up.COS_EXCLUDE_RULE).length;

test("a pulled CoS attachment puts /.studio/cos-attachments/ in the repo's info/exclude once; git add -A never stages it", async () => {
  const { p, repoDir, wt1, wt2 } = gitProduct();
  const exclude = path.join(repoDir, ".git", "info", "exclude");
  fs.writeFileSync(exclude, "# owner's own\n*.owner"); // no trailing newline: kept intact
  const png = Buffer.from("\u0089PNG founder screenshot");
  const cosRel = ".studio/cos-attachments/" + UUID + ".png";
  const neo = await fakeNeo({ ["rocket|" + cosRel]: { bytes: png } });
  try {
    const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
    assert.equal(r.pulled, 1);
    assert.equal(r.mirrored, 2);
    const text = fs.readFileSync(exclude, "utf8");
    assert.ok(text.startsWith("# owner's own\n*.owner\n"), text);
    assert.equal(ruleCount(exclude), 1);
    // Linked worktrees share the common dir's exclude: no info/exclude inside their per-worktree gitdirs.
    assert.ok(!fs.existsSync(path.join(repoDir, ".git", "worktrees", "lead", "info")));
    for (const dir of [repoDir, wt1, wt2]) {
      assert.deepEqual(fs.readFileSync(path.join(dir, cosRel)), png);
      gitT(dir, "add", "-A");
      assert.equal(gitT(dir, "diff", "--cached", "--name-only"), "");
      assert.equal(gitT(dir, "status", "--porcelain", "--untracked-files=all"), "");
    }

    // Again, unchanged, and a spawn-time mirror into a new worktree: still exactly one rule.
    await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
    const wt3 = path.join(path.dirname(wt1), "qa");
    gitT(repoDir, "worktree", "add", "-q", "-b", "qa", wt3);
    assert.equal((await up.mirrorExistingUploads(repoDir, wt3)).written, 1);
    assert.equal(up.excludeCosAttachmentsFromGit(wt3), false);
    assert.equal(ruleCount(exclude), 1);
    assert.equal(gitT(wt3, "status", "--porcelain", "--untracked-files=all"), "");
  } finally {
    await neo.close();
  }
});

test("the exclude is never written through a symlink or a gitdir that does not point back", () => {
  const outside = tmp("outside-git");
  const victim = path.join(outside, "exclude");
  fs.writeFileSync(victim, "untouched\n");

  // .git/info/exclude a symlink: refused, the target untouched.
  const { repoDir: a } = gitProduct("a");
  fs.rmSync(path.join(a, ".git", "info"), { recursive: true, force: true });
  fs.mkdirSync(path.join(a, ".git", "info"));
  fs.symlinkSync(victim, path.join(a, ".git", "info", "exclude"));
  assert.equal(up.gitExcludeFile(a), null);
  assert.equal(up.excludeCosAttachmentsFromGit(a), false);

  // .git/info a symlinked folder: refused.
  const { repoDir: b } = gitProduct("b");
  fs.rmSync(path.join(b, ".git", "info"), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(b, ".git", "info"));
  assert.equal(up.excludeCosAttachmentsFromGit(b), false);

  // A .git file pointing at a folder outside that does not point back: refused.
  const c = tmp("c");
  fs.mkdirSync(path.join(outside, "fake-gitdir"));
  fs.writeFileSync(path.join(c, ".git"), "gitdir: " + path.join(outside, "fake-gitdir") + "\n");
  fs.writeFileSync(path.join(outside, "fake-gitdir", "commondir"), "..\n");
  assert.equal(up.excludeCosAttachmentsFromGit(c), false);

  // .git itself a symlink: refused.
  const d = tmp("d");
  fs.symlinkSync(path.join(a, ".git"), path.join(d, ".git"));
  assert.equal(up.excludeCosAttachmentsFromGit(d), false);

  // Not a git checkout at all: nothing written, nothing thrown.
  assert.equal(up.excludeCosAttachmentsFromGit(tmp("plain")), false);

  assert.equal(fs.readFileSync(victim, "utf8"), "untouched\n");
  assert.deepEqual(fs.readdirSync(outside).sort(), ["exclude", "fake-gitdir"]);
  assert.ok(!fs.existsSync(path.join(outside, "fake-gitdir", "info")));
});

// ------------------------------------------------------------------ 0.4.9: async, instant mirror and the CoS MANIFEST.json

const MANIFEST = ".studio/cos-attachments/MANIFEST.json";

test("MANIFEST.json: exactly that name in cos-attachments, 256 KB at most; every other .json sidecar is still refused", () => {
  assert.equal(up.COS_MANIFEST_REL, MANIFEST);
  assert.equal(up.uploadRelPathProblem(MANIFEST), null);
  assert.equal(up.uploadMaxBytes(MANIFEST), 256 * 1024);
  for (const bad of [
    ".studio/cos-attachments/manifest.json",
    ".studio/cos-attachments/MANIFEST.JSON",
    ".studio/cos-attachments/MANIFEST.json.zip",
    ".studio/cos-attachments/MANIFEST.jsonx",
    ".studio/cos-attachments/xMANIFEST.json",
    ".studio/cos-attachments/sub/MANIFEST.json",
    ".studio/cos-attachments/../MANIFEST.json",
    ".studio/MANIFEST.json",
    ".studio/cos-attachments/" + UUID + ".json",
    ".studio/cos-attachments/other.json",
  ]) assert.notEqual(up.uploadRelPathProblem(bad), null, bad);
  const e = { slug: "rocket", relPath: MANIFEST, sha256: "a".repeat(64), mtimeMs: 1 };
  assert.equal(typeof up.checkUploadEntry({ ...e, size: 256 * 1024 }), "object");
  assert.equal(up.checkUploadEntry({ ...e, size: 256 * 1024 + 1 }), "too big");
});

test("MANIFEST.json pulls from Neo and mirrors into a worktree 0600, kept out of git like the attachments", async () => {
  const { p, repoDir, wt1, wt2 } = gitProduct("manifest");
  const body = Buffer.from(JSON.stringify({ [UUID + ".zip"]: "foil-card-kit.zip" }));
  const neo = await fakeNeo({ ["manifest|" + MANIFEST]: { bytes: body } });
  try {
    const r = await up.pullFounderUploads({ products: [p], base: neo.base, token: TOKEN });
    assert.equal(r.pulled, 1);
    assert.equal(r.refused, 0);
    for (const dir of [repoDir, wt1, wt2]) {
      assert.deepEqual(fs.readFileSync(path.join(dir, MANIFEST)), body);
      assert.equal(modeOf(path.join(dir, MANIFEST)), 0o600);
      assert.equal(gitT(dir, "status", "--porcelain", "--untracked-files=all"), "");
    }
  } finally {
    await neo.close();
  }
  // Spawn-time mirror of a repo that has one.
  const wt3 = path.join(path.dirname(wt1), "qa");
  gitT(repoDir, "worktree", "add", "-q", "-b", "qa", wt3);
  assert.equal((await up.mirrorExistingUploads(repoDir, wt3)).written, 1);
  assert.equal(modeOf(path.join(wt3, MANIFEST)), 0o600);
  assert.equal(gitT(wt3, "status", "--porcelain", "--untracked-files=all"), "");
  // Over the cap, it stays behind.
  const { repoDir: big, wt1: wtBig } = product("bigmanifest");
  fs.mkdirSync(path.join(big, ".studio/cos-attachments"), { recursive: true });
  fs.writeFileSync(path.join(big, MANIFEST), Buffer.alloc(256 * 1024 + 1, 0x20));
  const rb = await up.mirrorExistingUploads(big, wtBig);
  assert.equal(rb.written, 0);
  assert.equal(rb.refused, 1);
  assert.ok(!fs.existsSync(path.join(wtBig, MANIFEST)));
});

test("mirrorExistingUploads is async and never blocks the event loop, even over many files", async () => {
  const { repoDir, wt1 } = product("busy");
  const refs = path.join(repoDir, "company-os/references");
  fs.mkdirSync(refs, { recursive: true });
  const mb = Buffer.alloc(1024 * 1024, 7);
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(refs, "ref-" + i + ".png"), mb);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  try {
    const pending = up.mirrorExistingUploads(repoDir, wt1);
    assert.ok(pending instanceof Promise, "returns a promise");
    const r = await pending;
    assert.equal(r.written, 40);
    // A sync mirror would have run start to end without a single timer firing in between.
    assert.ok(ticks > 0, "the event loop ran while mirroring");
    ticks = 0;
    const again = await up.mirrorExistingUploads(repoDir, wt1);
    assert.deepEqual(again, { written: 0, unchanged: 40, refused: 0 });
  } finally {
    clearInterval(timer);
  }
  assert.equal(modeOf(path.join(wt1, "company-os/references/ref-0.png")), 0o600);
  // Every copy kept its source's mtime, so the second pass above hashed nothing; check them all, many times over.
  for (let i = 0; i < 40; i++) {
    const a = fs.statSync(path.join(refs, "ref-" + i + ".png")).mtimeMs;
    const b = fs.statSync(path.join(wt1, "company-os/references/ref-" + i + ".png")).mtimeMs;
    assert.ok(Math.abs(a - b) < 1, "ref-" + i + ": " + a + " vs " + b);
  }
});

test("mirrorUpload: size and mtime match is unchanged without hashing; same size new mtime is hashed; different bytes are copied", async () => {
  const { repoDir, wt1 } = product("fast");
  const rel = "company-os/references/brief.md";
  fs.mkdirSync(path.join(repoDir, "company-os/references"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, rel), "AAAA");
  assert.equal(await up.mirrorUpload(repoDir, wt1, rel, null), "written");
  const src = fs.statSync(path.join(repoDir, rel));
  const dst = path.join(wt1, rel);
  const near = (a, b) => Math.abs(a - b) < 1;
  assert.ok(near(fs.statSync(dst).mtimeMs, src.mtimeMs), "the copy keeps the source's mtime");
  // Same size and mtime: trusted as unchanged, no bytes read (a sync of the same bytes is what this skips).
  fs.writeFileSync(dst, "BBBB");
  fs.utimesSync(dst, src.atimeMs / 1000, src.mtimeMs / 1000);
  assert.equal(await up.mirrorUpload(repoDir, wt1, rel, null), "unchanged");
  // Same bytes, another mtime: hashed, unchanged, and the mtime is brought in line for next time.
  fs.writeFileSync(dst, "AAAA");
  fs.utimesSync(dst, new Date(1000), new Date(1000));
  assert.equal(await up.mirrorUpload(repoDir, wt1, rel, null), "unchanged");
  assert.ok(near(fs.statSync(dst).mtimeMs, src.mtimeMs));
  // Same size, other bytes, another mtime: copied.
  fs.writeFileSync(dst, "CCCC");
  fs.utimesSync(dst, new Date(2000), new Date(2000));
  assert.equal(await up.mirrorUpload(repoDir, wt1, rel, null), "written");
  assert.equal(fs.readFileSync(dst, "utf8"), "AAAA");
  // With Neo's sha256, a source that does not match it is never written.
  fs.rmSync(dst);
  await assert.rejects(up.mirrorUpload(repoDir, wt1, rel, "0".repeat(64)), up.UploadRefused);
  assert.ok(!fs.existsSync(dst));
  assert.deepEqual(fs.readdirSync(path.dirname(dst)), [], "no temp file left behind");
});

test("the mirror clones with COPYFILE_FICLONE, falls back to a plain copy, and always lands 0600, never executable", async () => {
  const { repoDir, wt1, wt2 } = product("clone");
  const rel = "company-os/references/tool.js";
  fs.mkdirSync(path.join(repoDir, "company-os/references"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, rel), "console.log(1)");
  fs.chmodSync(path.join(repoDir, rel), 0o755);
  const real = fs.promises.copyFile;
  const flags = [];
  fs.promises.copyFile = async (src, dst, mode) => {
    flags.push(mode);
    if (mode & fs.constants.COPYFILE_FICLONE) {
      const err = new Error("clone not supported");
      err.code = "ENOTSUP";
      throw err;
    }
    return real(src, dst, mode);
  };
  try {
    assert.equal(await up.mirrorUpload(repoDir, wt1, rel, null), "written");
  } finally {
    fs.promises.copyFile = real;
  }
  assert.ok(flags[0] & fs.constants.COPYFILE_FICLONE, "a clone is tried first");
  assert.ok(flags[0] & fs.constants.COPYFILE_EXCL);
  assert.ok(!(flags[1] & fs.constants.COPYFILE_FICLONE) && flags[1] & fs.constants.COPYFILE_EXCL, "then a plain exclusive copy");
  assert.equal(fs.readFileSync(path.join(wt1, rel), "utf8"), "console.log(1)");
  assert.equal(modeOf(path.join(wt1, rel)), 0o600);
  // The real clone path (APFS) too.
  assert.equal(await up.mirrorUpload(repoDir, wt2, rel, null), "written");
  assert.equal(modeOf(path.join(wt2, rel)), 0o600);
  assert.deepEqual(fs.readdirSync(path.join(wt2, "company-os/references")), ["tool.js"]);
});

test("the async mirror still refuses every symlink: source file, source folder, target file and target folder", async () => {
  const outside = tmp("sym-outside");
  fs.writeFileSync(path.join(outside, "secret.md"), "secret");
  const rel = "company-os/references/a.md";

  // Source file is a symlink.
  const s1 = product("sym1");
  fs.mkdirSync(path.join(s1.repoDir, "company-os/references"), { recursive: true });
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(s1.repoDir, rel));
  await assert.rejects(up.mirrorUpload(s1.repoDir, s1.wt1, rel, null), up.UploadRefused);
  assert.ok(!fs.existsSync(path.join(s1.wt1, "company-os")));

  // Source folder is a symlink.
  const s2 = product("sym2");
  fs.mkdirSync(path.join(s2.repoDir, "company-os"));
  fs.symlinkSync(outside, path.join(s2.repoDir, "company-os/references"));
  await assert.rejects(up.mirrorUpload(s2.repoDir, s2.wt1, "company-os/references/secret.md", null), up.UploadRefused);

  // Target file is a symlink: refused, and what it points at is untouched.
  const s3 = product("sym3");
  fs.mkdirSync(path.join(s3.repoDir, "company-os/references"), { recursive: true });
  fs.writeFileSync(path.join(s3.repoDir, rel), "new");
  fs.mkdirSync(path.join(s3.wt1, "company-os/references"), { recursive: true });
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(s3.wt1, rel));
  await assert.rejects(up.mirrorUpload(s3.repoDir, s3.wt1, rel, null), up.UploadRefused);
  assert.equal(fs.readFileSync(path.join(outside, "secret.md"), "utf8"), "secret");

  // Target folder is a symlink: refused, nothing written through it.
  const s4 = product("sym4");
  fs.mkdirSync(path.join(s4.repoDir, "company-os/references"), { recursive: true });
  fs.writeFileSync(path.join(s4.repoDir, rel), "new");
  fs.mkdirSync(path.join(s4.wt1, "company-os"));
  const outside2 = tmp("sym-outside2");
  fs.symlinkSync(outside2, path.join(s4.wt1, "company-os/references"));
  await assert.rejects(up.mirrorUpload(s4.repoDir, s4.wt1, rel, null), up.UploadRefused);
  assert.deepEqual(fs.readdirSync(outside2), []);

  // The worktree root itself a symlink.
  const s5 = product("sym5");
  fs.mkdirSync(path.join(s5.repoDir, "company-os/references"), { recursive: true });
  fs.writeFileSync(path.join(s5.repoDir, rel), "new");
  const linkRoot = path.join(path.dirname(s5.wt1), "linked");
  fs.symlinkSync(outside2, linkRoot);
  await assert.rejects(up.mirrorUpload(s5.repoDir, linkRoot, rel, null), up.UploadRefused);
  assert.deepEqual(fs.readdirSync(outside2), []);

  // Paths outside the allowlist are refused before any disk access.
  await assert.rejects(up.mirrorUpload(s5.repoDir, s5.wt1, "company-os/references/run.sh", null), up.UploadRefused);
  await assert.rejects(up.mirrorUpload(s5.repoDir, s5.wt1, ".studio/cos-attachments/" + UUID + ".json", null), up.UploadRefused);
});

test("the upload listing waits 30 s before it gives up", () => {
  assert.equal(up.LIST_TIMEOUT_MS, 30000);
});
