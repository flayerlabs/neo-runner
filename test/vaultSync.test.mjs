// 0.4.16: Vault sync. Neo writes a product's Vault secrets to ~/.config/<productSlug>/<envFile> over the runner
// socket (syncVaultFiles, removeVaultFile). These tests hold the checks, the file format (byte for byte the Vault's
// own), the modes, the symlink refusals, and that no value ever reaches a log line or an RPC answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vs = await import(path.join(ROOT, "lib", "vaultSync.mjs"));
const runner = await import(path.join(ROOT, "lib", "runner.mjs"));

const SECRET = "sk_live_DO_NOT_LEAK_7f3a9c";
const PEM = "-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\\n" + SECRET + "\\n-----END PRIVATE KEY-----\\n";
const HEADER = (slug) => "# Written by Studio OS Vault for " + slug + ". Do not commit; do not paste into chat.";

function tmpRoot(name = "root") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "neo-runner-vault-" + name + "-")));
}

function mode(p) {
  return fs.lstatSync(p).mode & 0o777;
}

/** Every file name under dir, recursively (relative), to prove nothing was written. */
function tree(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? rel + "/" + e.name : e.name;
      out.push(r);
      if (e.isDirectory() && !e.isSymbolicLink()) walk(path.join(d, e.name), r);
    }
  };
  walk(dir, "");
  return out.sort();
}

function quiet() {
  const lines = [];
  return { log: (s) => lines.push(s), lines };
}

const good = (over = {}) => ({ productSlug: "space-game", envFile: "privy.env", keys: { PRIVY_APP_ID: "app_123" }, ...over });

// ------------------------------------------------------------------ happy path and format

test("syncVaultFiles creates a 0700 folder and a 0600 file in the Vault's exact format", () => {
  const root = tmpRoot();
  const q = quiet();
  const res = vs.syncVaultFiles(
    {
      files: [
        {
          productSlug: "space-game",
          envFile: "privy.env",
          keys: {
            PRIVY_APP_SECRET: SECRET + " with space",
            PRIVY_APP_ID: "app_123",
            PRIVY_PEM: PEM,
            QUOTED: "it's $HOME `x` \"q\" \\",
            EMPTY: "",
          },
        },
      ],
    },
    { configRoot: root, log: q.log },
  );
  assert.deepEqual(res, { ok: true, synced: [{ productSlug: "space-game", envFile: "privy.env", keyCount: 5 }] });
  const dir = path.join(root, "space-game");
  const file = path.join(dir, "privy.env");
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(file), 0o600);
  assert.ok(fs.lstatSync(file).isFile());
  const expected = [
    HEADER("space-game"),
    "# Sources: synced to this Mac by neo-runner from Neo's Vault.",
    "EMPTY=",
    "PRIVY_APP_ID=app_123",
    "PRIVY_APP_SECRET='" + SECRET + " with space'",
    // Literal backslash-n sequences stay one line, single-quoted, exactly as the Vault writes a pasted PEM.
    "PRIVY_PEM='" + PEM + "'",
    'QUOTED="it\'s \\$HOME \\`x\\` \\"q\\" \\\\"',
    "",
  ].join("\n");
  assert.equal(fs.readFileSync(file, "utf8"), expected);
  assert.equal(fs.readFileSync(file, "utf8").split("\n").length, 8, "one line per key, no raw newlines");
  assert.deepEqual(tree(dir), ["privy.env"], "no temp file left behind");
});

test("envLine matches studio-os vault.ts envLine byte for byte (when studio-os-neo is checked out beside this repo)", (t) => {
  const vaultTs = path.join(ROOT, "..", "studio-os-neo", "packages", "daemon", "src", "services", "vault.ts");
  if (!fs.existsSync(vaultTs)) return t.skip("studio-os-neo not checked out beside neo-runner");
  const src = fs.readFileSync(vaultTs, "utf8");
  const m = /function envLine\(key: string, value: string\): string \{([\s\S]*?)\n\}/.exec(src);
  assert.ok(m, "vault.ts still has envLine(key: string, value: string): string");
  const theirs = new Function("key", "value", m[1]);
  const samples = [
    "",
    "plain_value-1.2/3:4@5+6,7=8",
    "has space",
    "it's",
    "it's \"$HOME\" `cmd` \\ back",
    PEM,
    "tab\there",
    "unicode é ✓",
    "#hash",
    "a'b'c",
    "$(rm -rf ~)",
    "'",
    '"',
  ];
  for (let i = 0; i < 500; i++) {
    const chars = "aZ09 _./:@+,=-'\"$`\\#!&;|<>(){}*?~\té";
    let s = "";
    for (let j = 0; j < 1 + (i % 24); j++) s += chars[(i * 7 + j * 13 + j * j) % chars.length];
    samples.push(s);
  }
  for (const v of samples) assert.equal(vs.envLine("K_1", v), theirs("K_1", v), "envLine differs for a sample");
});

test("a pre-existing product folder is chmodded to 0700 and an existing Vault file is replaced atomically", () => {
  const root = tmpRoot();
  const dir = path.join(root, "space-game");
  fs.mkdirSync(dir, { mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  const opts = { configRoot: root, log: () => {} };
  vs.syncVaultFiles({ files: [good({ keys: { A: "1", B: "2" } })] }, opts);
  assert.equal(mode(dir), 0o700);
  const file = path.join(dir, "privy.env");
  const ino1 = fs.statSync(file).ino;
  fs.chmodSync(file, 0o644); // a loosened file is tightened again on the next sync
  const res = vs.syncVaultFiles({ files: [good({ keys: { A: "9" } })] }, opts);
  assert.equal(res.synced[0].keyCount, 1);
  assert.notEqual(fs.statSync(file).ino, ino1, "replaced by rename, not rewritten in place");
  assert.equal(mode(file), 0o600);
  assert.match(fs.readFileSync(file, "utf8"), /\nA=9\n$/);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /B=2/);
  assert.deepEqual(tree(dir), ["privy.env"]);
});

test("several files in one call, across products, each answered with a key count only", () => {
  const root = tmpRoot();
  const res = vs.syncVaultFiles(
    {
      files: [
        good(),
        good({ envFile: "stripe.env", keys: { STRIPE_KEY: SECRET, STRIPE_WEBHOOK: SECRET + "2" } }),
        good({ productSlug: "other-1", envFile: "a.b_c-d.env", keys: { X: "y" } }),
      ],
    },
    { configRoot: root, log: () => {} },
  );
  assert.deepEqual(res.synced, [
    { productSlug: "space-game", envFile: "privy.env", keyCount: 1 },
    { productSlug: "space-game", envFile: "stripe.env", keyCount: 2 },
    { productSlug: "other-1", envFile: "a.b_c-d.env", keyCount: 1 },
  ]);
  assert.deepEqual(tree(root), ["other-1", "other-1/a.b_c-d.env", "space-game", "space-game/privy.env", "space-game/stripe.env"]);
  assert.ok(!JSON.stringify(res).includes(SECRET));
});

test("an empty files list is a no-op and a missing config root is created 0700", () => {
  const base = tmpRoot();
  assert.deepEqual(vs.syncVaultFiles({ files: [] }, { configRoot: path.join(base, "nope"), log: () => {} }), { ok: true, synced: [] });
  assert.equal(fs.existsSync(path.join(base, "nope")), false);
  const root = path.join(base, "made", ".config");
  vs.syncVaultFiles({ files: [good()] }, { configRoot: root, log: () => {} });
  assert.equal(mode(root), 0o700);
  assert.ok(fs.existsSync(path.join(root, "space-game", "privy.env")));
});

// ------------------------------------------------------------------ remove

test("removeVaultFile removes the file and is idempotent; a missing folder or root is removed: false", () => {
  const root = tmpRoot();
  const opts = { configRoot: root, log: () => {} };
  vs.syncVaultFiles({ files: [good(), good({ envFile: "keep.env" })] }, opts);
  assert.deepEqual(vs.removeVaultFile({ productSlug: "space-game", envFile: "privy.env" }, opts), { ok: true, removed: true });
  assert.deepEqual(vs.removeVaultFile({ productSlug: "space-game", envFile: "privy.env" }, opts), { ok: true, removed: false });
  assert.deepEqual(tree(root), ["space-game", "space-game/keep.env"]);
  assert.deepEqual(vs.removeVaultFile({ productSlug: "never-made", envFile: "privy.env" }, opts), { ok: true, removed: false });
  assert.deepEqual(vs.removeVaultFile({ productSlug: "x", envFile: "x.env" }, { configRoot: path.join(root, "absent"), log: () => {} }), { ok: true, removed: false });
  assert.equal(fs.existsSync(path.join(root, "absent")), false, "remove never creates the root");
});

// ------------------------------------------------------------------ refusals: names, keys, values, sizes

const BAD_SLUGS = ["", "..", ".", "../etc", "a/b", "a\\b", "Space", "space game", "-lead", "a.b", "a_b", "a\u0000b", "a\nb", "x".repeat(65), 7, null];
const BAD_ENV_FILES = [
  "",
  ".env",
  ".privy.env",
  "../privy.env",
  "a/privy.env",
  "a\\privy.env",
  "privy..env",
  "a..b.env",
  "privy.env\u0000",
  "privy.txt",
  "privy.env.bak",
  "privy",
  "Privy.env",
  "pri vy.env",
  "x".repeat(65) + ".env",
  42,
];
const BAD_KEYS = ["lower", "1ABC", "_ABC", "A-B", "A B", "A.B", "", "Ä", "A\u0000", "__proto__", "A".repeat(129)];

test("bad product slugs are refused, nothing written", () => {
  const root = tmpRoot();
  for (const productSlug of BAD_SLUGS) {
    assert.throws(() => vs.syncVaultFiles({ files: [good({ productSlug })] }, { configRoot: root, log: () => {} }), vs.VaultRefused, JSON.stringify(productSlug));
    assert.throws(() => vs.removeVaultFile({ productSlug, envFile: "privy.env" }, { configRoot: root }), vs.VaultRefused);
  }
  assert.deepEqual(tree(root), []);
});

test("bad env file names are refused (.., slashes, backslashes, leading dot, NUL, not .env), nothing written", () => {
  const root = tmpRoot();
  for (const envFile of BAD_ENV_FILES) {
    assert.throws(() => vs.syncVaultFiles({ files: [good({ envFile })] }, { configRoot: root, log: () => {} }), vs.VaultRefused, JSON.stringify(envFile));
    assert.throws(() => vs.removeVaultFile({ productSlug: "space-game", envFile }, { configRoot: root }), vs.VaultRefused);
  }
  assert.deepEqual(tree(root), []);
  assert.equal(vs.syncVaultFiles({ files: [good({ envFile: "x".repeat(64) + ".env" })] }, { configRoot: root, log: () => {} }).ok, true, "64 + .env is the longest allowed");
});

test("bad key names, non-string values and multi-line or NUL values are refused without echoing them", () => {
  const root = tmpRoot();
  const opts = { configRoot: root, log: () => {} };
  for (const k of BAD_KEYS) {
    const keys = JSON.parse(JSON.stringify({ [k]: SECRET })); // JSON.parse makes __proto__ an own key, as the wire does
    assert.throws(() => vs.syncVaultFiles({ files: [good({ keys })] }, opts), (e) => e instanceof vs.VaultRefused && !e.message.includes(SECRET) && (k.length < 2 || !e.message.includes(k)));
  }
  for (const v of [SECRET + "\nX=1", SECRET + "\r", SECRET + "\u0000", 1, null, { a: 1 }, [SECRET]]) {
    assert.throws(() => vs.syncVaultFiles({ files: [good({ keys: { OK: v } })] }, opts), (e) => e instanceof vs.VaultRefused && !e.message.includes(SECRET));
  }
  for (const keys of [{}, [], "A=1", null, undefined]) {
    assert.throws(() => vs.syncVaultFiles({ files: [good({ keys })] }, opts), vs.VaultRefused);
  }
  assert.deepEqual(tree(root), []);
});

test("size caps: more than 64 keys, more than 128 KiB, more than 50 files, a repeated file, or files not an array", () => {
  const root = tmpRoot();
  const opts = { configRoot: root, log: () => {} };
  const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => ["K" + i, "v"]));
  assert.throws(() => vs.syncVaultFiles({ files: [good({ keys: many })] }, opts), /more than 64 keys/);
  const sixtyFour = Object.fromEntries(Array.from({ length: 64 }, (_, i) => ["K" + i, "v"]));
  assert.equal(vs.syncVaultFiles({ files: [good({ keys: sixtyFour })] }, opts).synced[0].keyCount, 64);
  assert.throws(() => vs.syncVaultFiles({ files: [good({ envFile: "big.env", keys: { BIG: "x".repeat(128 * 1024) } })] }, opts), /larger than 128 KiB/);
  assert.throws(() => vs.syncVaultFiles({ files: [good({ envFile: "big.env", keys: { A: "é".repeat(40 * 1024), B: "é".repeat(30 * 1024) } })] }, opts), /larger than 128 KiB/, "counted in bytes, not characters");
  const fifty = Array.from({ length: 51 }, (_, i) => good({ envFile: "f" + i + ".env" }));
  assert.throws(() => vs.syncVaultFiles({ files: fifty }, opts), /more than 50 files/);
  assert.equal(vs.syncVaultFiles({ files: fifty.slice(0, 50) }, opts).synced.length, 50);
  assert.throws(() => vs.syncVaultFiles({ files: [good({ envFile: "d.env" }), good({ envFile: "d.env" })] }, opts), /repeats a file/);
  for (const p of [{}, { files: "x" }, { files: { 0: good() } }, null]) assert.throws(() => vs.syncVaultFiles(p, opts), vs.VaultRefused);
  assert.ok(!fs.existsSync(path.join(root, "space-game", "big.env")));
  assert.ok(!fs.existsSync(path.join(root, "space-game", "d.env")));
});

test("one bad file refuses the whole call before any file is written", () => {
  const root = tmpRoot();
  assert.throws(() => vs.syncVaultFiles({ files: [good(), good({ productSlug: "other", envFile: "../x.env" })] }, { configRoot: root, log: () => {} }), /files\[1\]\.envFile/);
  assert.deepEqual(tree(root), []);
});

// ------------------------------------------------------------------ refusals: symlinks and foreign files

test("a symlinked product folder is refused for sync and remove; its target is untouched", () => {
  const root = tmpRoot();
  const outside = tmpRoot("outside");
  fs.chmodSync(outside, 0o755);
  fs.writeFileSync(path.join(outside, "privy.env"), HEADER("space-game") + "\nOLD=1\n");
  fs.symlinkSync(outside, path.join(root, "space-game"));
  const opts = { configRoot: root, log: () => {} };
  assert.throws(() => vs.syncVaultFiles({ files: [good()] }, opts), /space-game is a symlink/);
  assert.throws(() => vs.removeVaultFile({ productSlug: "space-game", envFile: "privy.env" }, opts), /space-game is a symlink/);
  assert.equal(fs.readFileSync(path.join(outside, "privy.env"), "utf8"), HEADER("space-game") + "\nOLD=1\n");
  assert.deepEqual(tree(outside), ["privy.env"]);
  assert.equal(mode(outside), 0o755, "the symlink target's mode was not changed");
});

test("a symlinked .env target is refused for sync and remove; the link and its target are untouched", () => {
  const root = tmpRoot();
  const outside = tmpRoot("outside");
  const victim = path.join(outside, "victim");
  fs.writeFileSync(victim, "precious\n", { mode: 0o644 });
  const dir = path.join(root, "space-game");
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.symlinkSync(victim, path.join(dir, "privy.env"));
  const opts = { configRoot: root, log: () => {} };
  assert.throws(() => vs.syncVaultFiles({ files: [good()] }, opts), /privy\.env is a symlink/);
  assert.throws(() => vs.removeVaultFile({ productSlug: "space-game", envFile: "privy.env" }, opts), /privy\.env is a symlink/);
  assert.ok(fs.lstatSync(path.join(dir, "privy.env")).isSymbolicLink());
  assert.equal(fs.readFileSync(victim, "utf8"), "precious\n");
  assert.equal(mode(victim), 0o644);
  assert.deepEqual(tree(dir), ["privy.env"], "no temp file left behind");
});

test("a dangling symlink at the target is refused too (O_EXCL alone would not catch a rename over it)", () => {
  const root = tmpRoot();
  const dir = path.join(root, "space-game");
  fs.mkdirSync(dir);
  fs.symlinkSync(path.join(tmpRoot("outside"), "not-yet"), path.join(dir, "privy.env"));
  assert.throws(() => vs.syncVaultFiles({ files: [good()] }, { configRoot: root, log: () => {} }), /is a symlink/);
});

test("a symlink later in the batch refuses the whole call before the first file is written", () => {
  const root = tmpRoot();
  fs.symlinkSync(tmpRoot("outside"), path.join(root, "evil"));
  assert.throws(() => vs.syncVaultFiles({ files: [good(), good({ productSlug: "evil" })] }, { configRoot: root, log: () => {} }), /evil is a symlink/);
  assert.deepEqual(tree(root), ["evil"]);
});

test("a product path that is a file, or a target that is a folder, is refused", () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "space-game"), "x");
  assert.throws(() => vs.syncVaultFiles({ files: [good()] }, { configRoot: root, log: () => {} }), /is not a directory/);
  const root2 = tmpRoot();
  fs.mkdirSync(path.join(root2, "space-game", "privy.env"), { recursive: true });
  assert.throws(() => vs.syncVaultFiles({ files: [good()] }, { configRoot: root2, log: () => {} }), /is not a regular file/);
  assert.throws(() => vs.removeVaultFile({ productSlug: "space-game", envFile: "privy.env" }, { configRoot: root2 }), /is not a regular file/);
});

test("an existing .env the Vault did not write (another app's ~/.config folder) is never overwritten or removed", () => {
  const root = tmpRoot();
  const dir = path.join(root, "gh");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "hosts.env"), "TOKEN=theirs\n", { mode: 0o600 });
  fs.writeFileSync(path.join(dir, "other.env"), HEADER("some-other-product") + "\nA=1\n", { mode: 0o600 });
  const opts = { configRoot: root, log: () => {} };
  assert.throws(() => vs.syncVaultFiles({ files: [good({ productSlug: "gh", envFile: "hosts.env" })] }, opts), /not written by the Vault/);
  assert.throws(() => vs.removeVaultFile({ productSlug: "gh", envFile: "hosts.env" }, opts), /not written by the Vault/);
  assert.throws(() => vs.syncVaultFiles({ files: [good({ productSlug: "gh", envFile: "other.env" })] }, opts), /not written by the Vault/, "header must name this product");
  assert.equal(fs.readFileSync(path.join(dir, "hosts.env"), "utf8"), "TOKEN=theirs\n");
  // A file the Studio OS daemon wrote itself (same header, its own Sources line) is ours to replace.
  fs.writeFileSync(path.join(dir, "vault.env"), HEADER("gh") + "\n# Sources: Privy (vsec_1)\nOLD=1\n", { mode: 0o600 });
  assert.equal(vs.syncVaultFiles({ files: [good({ productSlug: "gh", envFile: "vault.env" })] }, opts).ok, true);
});

test("a symlinked config root is allowed (dotfile managers), but containment is checked against its realpath", () => {
  const real = tmpRoot("realroot");
  const linkParent = tmpRoot("linkparent");
  const root = path.join(linkParent, ".config");
  fs.symlinkSync(real, root);
  vs.syncVaultFiles({ files: [good()] }, { configRoot: root, log: () => {} });
  assert.ok(fs.existsSync(path.join(real, "space-game", "privy.env")));
  assert.throws(() => vs.syncVaultFiles({ files: [good()] }, { configRoot: "relative/.config", log: () => {} }), /absolute/);
});

// ------------------------------------------------------------------ the wire: handlers, answerRpc, hello, leaks

test("the handlers answer the contract, refuse when the owner turned Vault sync off, and capabilities say so", async () => {
  const root = tmpRoot();
  const deps = { configRoot: root, log: () => {}, config: {} };
  assert.deepEqual(await runner.handlers.syncVaultFiles({ files: [good({ keys: { A: SECRET } })] }, deps), {
    ok: true,
    synced: [{ productSlug: "space-game", envFile: "privy.env", keyCount: 1 }],
  });
  assert.deepEqual(await runner.handlers.removeVaultFile({ productSlug: "space-game", envFile: "privy.env" }, deps), { ok: true, removed: true });
  const off = { ...deps, config: { vaultSync: false } };
  await assert.rejects(runner.handlers.syncVaultFiles({ files: [good()] }, off), /Vault sync is off on this Mac/);
  await assert.rejects(runner.handlers.removeVaultFile({ productSlug: "space-game", envFile: "privy.env" }, off), /Vault sync is off/);
  assert.deepEqual(tree(root), ["space-game"]);
  assert.deepEqual(runner.capabilities({}), { vaultSync: true });
  assert.deepEqual(runner.capabilities({ vaultSync: false }), { vaultSync: false });
  assert.deepEqual(runner.capabilities({ vaultSync: "no" }), { vaultSync: true }, "only an explicit false turns it off");
});

test("answerRpc refusals carry no secret value, and logs stay silent on refusal", async () => {
  const sent = [];
  const logs = [];
  const orig = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = (...a) => logs.push(a.join(" "));
  try {
    const bad = [
      { files: [good({ keys: { A: SECRET + "\n" } })] },
      { files: [good({ keys: { ["X_" + SECRET.toUpperCase()]: SECRET, lower: SECRET } })] },
      { files: [good({ envFile: SECRET + ".env/" })] },
      { files: [good({ productSlug: "../" + SECRET })] },
    ];
    for (const [i, params] of bad.entries()) await runner.answerRpc({ id: "v" + i, method: "syncVaultFiles", params }, (m) => sent.push(m));
    await runner.answerRpc({ id: "r", method: "removeVaultFile", params: { productSlug: SECRET, envFile: "x.env" } }, (m) => sent.push(m));
  } finally {
    [console.log, console.error, console.warn] = orig;
  }
  assert.equal(sent.length, 5);
  for (const m of sent) {
    assert.equal(m.ok, false);
    assert.match(m.error, /^refused: /);
  }
  const wire = JSON.stringify(sent) + logs.join("\n");
  assert.ok(!wire.includes(SECRET) && !wire.includes(SECRET.toUpperCase()), wire);
  assert.ok(!wire.includes("sk_live"), wire);
});

test("end to end in its own HOME: answerRpc writes ~/.config/<slug>/<file>, ignores a configRoot sent over the wire, and no value reaches stdout, stderr or the answer", () => {
  const home = tmpRoot("home");
  const decoy = tmpRoot("decoy");
  const script = `
    const runner = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "lib", "runner.mjs")).href)});
    const out = [];
    await runner.answerRpc({ id: "s1", method: "syncVaultFiles", params: {
      configRoot: ${JSON.stringify(decoy)},
      files: [{ productSlug: "space-game", envFile: "privy.env", keys: { PRIVY_APP_SECRET: ${JSON.stringify(SECRET)}, PRIVY_PEM: ${JSON.stringify(PEM)} } }],
    } }, (m) => out.push(m));
    await runner.answerRpc({ id: "s2", method: "removeVaultFile", params: { productSlug: "space-game", envFile: "gone.env" } }, (m) => out.push(m));
    process.stdout.write("RESULT " + JSON.stringify(out) + "\\n");
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(/^RESULT (.*)$/m.exec(r.stdout)[1]);
  assert.deepEqual(result, [
    { type: "rpc_res", id: "s1", ok: true, result: { ok: true, synced: [{ productSlug: "space-game", envFile: "privy.env", keyCount: 2 }] } },
    { type: "rpc_res", id: "s2", ok: true, result: { ok: true, removed: false } },
  ]);
  const file = path.join(home, ".config", "space-game", "privy.env");
  assert.equal(mode(file), 0o600);
  assert.equal(mode(path.dirname(file)), 0o700);
  assert.match(fs.readFileSync(file, "utf8"), new RegExp("\\nPRIVY_APP_SECRET=" + SECRET + "\\n"));
  assert.deepEqual(tree(decoy), [], "configRoot from the wire is ignored");
  assert.ok(!(r.stdout + r.stderr).replace(/^RESULT .*$/m, "").includes(SECRET), "no value in stdout or stderr");
  assert.ok(!(r.stdout + r.stderr).includes(SECRET), "no value anywhere in the child's output");
  assert.match(r.stdout, /vault sync wrote space-game\/privy\.env \(2 keys\)/);
});

test("the hello advertises capabilities.vaultSync and the README documents the new power", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "runner.mjs"), "utf8");
  assert.match(src, /type: "hello", metrics: snapshot\(\), protocol: PROTOCOL, version: VERSION, capabilities: capabilities\(\)/);
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.match(readme, /syncVaultFiles/);
  assert.match(readme, /"vaultSync": false/);
});

test("vaultSync.mjs logs nothing but slugs, file names and counts", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "vaultSync.mjs"), "utf8");
  const logCalls = src.match(/log\([^;]*;/g) || [];
  assert.ok(logCalls.length >= 2);
  for (const c of logCalls) assert.doesNotMatch(c, /keys\[|\.body|value|values/, c);
  assert.doesNotMatch(src, /console\.(error|warn|debug|info)/);
  assert.doesNotMatch(src, /[\u2013\u2014]/, "no em or en dashes");
});
