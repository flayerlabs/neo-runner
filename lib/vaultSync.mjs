// Vault sync: Neo writes a product's Vault secrets to this Mac as ~/.config/<productSlug>/<envFile>, the same file and
// the same format Studio OS's own Vault writes on the machine it runs on (studio-os packages/daemon/src/services/
// vault.ts, envLine and rewriteEnvFile). Two RPCs reach this file: syncVaultFiles and removeVaultFile.
//
// What is checked, on every call, before anything is written or removed:
// - names: productSlug /^[a-z0-9][a-z0-9-]{0,63}$/, envFile /^[a-z0-9][a-z0-9._-]{0,63}\.env$/ with no "..", no
//   slash, backslash or NUL; key names /^[A-Z][A-Z0-9_]{0,127}$/; values one line (no NUL, CR or LF, as the Vault
//   itself refuses); at most 64 keys and 128 KiB per file, 50 files per call, no file twice in one call. Every file in
//   the call is checked before the first one is written.
// - place: the file is always <configRoot>/<productSlug>/<envFile>. The product folder and the file must not be
//   symlinks (lstat), the folder must be a real directory owned by this user, and its realpath must be exactly
//   realpath(configRoot)/<productSlug>. Checked again just before the rename.
// - ownership of the file: an existing file is replaced or removed only when its first line is the Vault's own header
//   for that product, so a slug that happens to match another app's ~/.config folder never clobbers that app's file.
// - writing: folder chmod 0700 (even when it already existed); a temp file beside the target opened
//   O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW with mode 0600, fchmod 0600, fsync, then an atomic rename over the target.
//
// Values never leave this file: no log line, error or RPC answer carries a value, a key name Neo sent that was
// refused, or the file's contents. Answers carry the product slug, the file name and a key count only.
//
// Known limit: Node has no openat(), so a process running as this same user could still race a symlink into place
// between the last check and the rename. Such a process can already read and write ~/.config directly.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const VAULT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const VAULT_ENV_FILE_RE = /^[a-z0-9][a-z0-9._-]{0,63}\.env$/;
export const VAULT_KEY_RE = /^[A-Z][A-Z0-9_]{0,127}$/;
export const VAULT_MAX_FILES = 50;
export const VAULT_MAX_KEYS = 64;
export const VAULT_MAX_FILE_BYTES = 128 * 1024;
export const DEFAULT_CONFIG_ROOT = path.join(os.homedir(), ".config");

export class VaultRefused extends Error {}

/** The Vault's first header line for a product: written first, and required on any file this replaces or removes. */
export function vaultHeader(slug) {
  return "# Written by Studio OS Vault for " + slug + ". Do not commit; do not paste into chat.";
}

/** Byte for byte the Vault's envLine: bare when safe, else single-quoted, else double-quoted with \ " $ ` escaped. */
export function envLine(key, value) {
  if (/^[A-Za-z0-9_./:@+,=-]*$/.test(value)) return key + "=" + value;
  if (!value.includes("'")) return key + "='" + value + "'";
  return key + '="' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`") + '"';
}

/** The whole file: the Vault's header, then one line per key in sorted order, then a final newline. */
export function envFileBody(slug, keys) {
  return [
    vaultHeader(slug),
    "# Sources: synced to this Mac by neo-runner from Neo's Vault.",
    ...Object.keys(keys)
      .sort()
      .map((k) => envLine(k, keys[k])),
    "",
  ].join("\n");
}

/** On unless the owner set "vaultSync": false in ~/.neo-runner/config.json. */
export function vaultSyncEnabled(config) {
  return !(config && config.vaultSync === false);
}

function checkSlug(slug, where) {
  if (typeof slug !== "string" || !VAULT_SLUG_RE.test(slug)) throw new VaultRefused("refused: " + where + ".productSlug is not a valid product slug");
  return slug;
}

function checkEnvFile(name, where) {
  if (
    typeof name !== "string" ||
    !VAULT_ENV_FILE_RE.test(name) ||
    name.startsWith(".") ||
    name.includes("..") ||
    /[\\/\u0000]/.test(name)
  ) {
    throw new VaultRefused("refused: " + where + ".envFile must look like name.env (a-z, 0-9, . _ -)");
  }
  return name;
}

function plainObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Check one { productSlug, envFile, keys } entry; returns a clean copy with the serialized body. Never echoes input. */
export function checkVaultFile(f, where = "file") {
  if (!plainObject(f)) throw new VaultRefused("refused: " + where + " must be an object");
  const productSlug = checkSlug(f.productSlug, where);
  const envFile = checkEnvFile(f.envFile, where);
  if (!plainObject(f.keys)) throw new VaultRefused("refused: " + where + ".keys must be an object of KEY: value");
  const entries = Object.entries(f.keys);
  if (entries.length === 0) throw new VaultRefused("refused: " + where + ".keys is empty (use removeVaultFile to remove a file)");
  if (entries.length > VAULT_MAX_KEYS) throw new VaultRefused("refused: " + where + ".keys has more than " + VAULT_MAX_KEYS + " keys");
  const keys = Object.create(null);
  entries.forEach(([k, v], i) => {
    if (!VAULT_KEY_RE.test(k)) throw new VaultRefused("refused: " + where + ".keys key #" + (i + 1) + " is not UPPER_SNAKE_CASE");
    if (typeof v !== "string") throw new VaultRefused("refused: " + where + ".keys value for key #" + (i + 1) + " is not a string");
    if (/[\u0000\r\n]/.test(v)) throw new VaultRefused("refused: " + where + ".keys value for key #" + (i + 1) + " contains a NUL or line break");
    keys[k] = v;
  });
  const body = envFileBody(productSlug, keys);
  if (Buffer.byteLength(body, "utf8") > VAULT_MAX_FILE_BYTES) throw new VaultRefused("refused: " + where + " is larger than " + VAULT_MAX_FILE_BYTES / 1024 + " KiB");
  return { productSlug, envFile, keyCount: entries.length, body };
}

/** Check a whole syncVaultFiles request before anything touches the disk. */
export function checkSyncRequest(p) {
  const files = p && p.files;
  if (!Array.isArray(files)) throw new VaultRefused("refused: files must be an array");
  if (files.length > VAULT_MAX_FILES) throw new VaultRefused("refused: more than " + VAULT_MAX_FILES + " files in one call");
  const seen = new Set();
  return files.map((f, i) => {
    const c = checkVaultFile(f, "files[" + i + "]");
    const id = c.productSlug + "/" + c.envFile;
    if (seen.has(id)) throw new VaultRefused("refused: files[" + i + "] repeats a file already in this call");
    seen.add(id);
    return c;
  });
}

// ------------------------------------------------------------------ the disk

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

/** The config root's realpath, created 0700 when missing. The root itself may be a symlink (dotfile managers do that). */
function realRoot(configRoot, create) {
  if (typeof configRoot !== "string" || !path.isAbsolute(configRoot)) throw new VaultRefused("refused: config root is not an absolute path");
  if (create && !fs.existsSync(configRoot)) fs.mkdirSync(configRoot, { recursive: true, mode: 0o700 });
  let st;
  try {
    st = fs.statSync(configRoot);
  } catch (err) {
    if (err && err.code === "ENOENT" && !create) return null;
    throw err;
  }
  if (!st.isDirectory()) throw new VaultRefused("refused: the config root is not a directory");
  return fs.realpathSync(configRoot);
}

/** <root>/<slug>: not a symlink, a directory this user owns, realpath exactly realRoot/<slug>. null when missing. */
function productDir(configRoot, rootReal, slug, create) {
  const dir = path.join(configRoot, slug);
  let st = lstatOrNull(dir);
  if (!st) {
    if (!create) return null;
    fs.mkdirSync(dir, { mode: 0o700 });
    st = fs.lstatSync(dir);
  }
  if (st.isSymbolicLink()) throw new VaultRefused("refused: ~/.config/" + slug + " is a symlink");
  if (!st.isDirectory()) throw new VaultRefused("refused: ~/.config/" + slug + " is not a directory");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new VaultRefused("refused: ~/.config/" + slug + " is owned by another user");
  const real = fs.realpathSync(dir);
  if (real !== path.join(rootReal, slug) || !real.startsWith(rootReal + path.sep)) {
    throw new VaultRefused("refused: ~/.config/" + slug + " resolves outside the config root");
  }
  return dir;
}

/** The first line of a regular, non-symlink file (read O_NOFOLLOW, at most 512 bytes). */
function firstLine(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8").split("\n")[0];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The target: missing (null), or a regular file this user owns that the Vault wrote for this product. */
function checkTarget(dir, slug, envFile) {
  const file = path.join(dir, envFile);
  const st = lstatOrNull(file);
  const shown = "~/.config/" + slug + "/" + envFile;
  if (!st) return { file, exists: false };
  if (st.isSymbolicLink()) throw new VaultRefused("refused: " + shown + " is a symlink");
  if (!st.isFile()) throw new VaultRefused("refused: " + shown + " is not a regular file");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new VaultRefused("refused: " + shown + " is owned by another user");
  if (firstLine(file) !== vaultHeader(slug)) throw new VaultRefused("refused: " + shown + " was not written by the Vault; leaving it alone");
  return { file, exists: true };
}

/** A failure from the disk, named by file and errno code only (fs messages carry paths). */
function diskError(err, where) {
  if (err instanceof VaultRefused) return err;
  return new Error("vault sync failed for " + where + (err && typeof err.code === "string" ? " (" + err.code + ")" : ""));
}

function writeOne(configRoot, rootReal, f) {
  const dir = productDir(configRoot, rootReal, f.productSlug, true);
  fs.chmodSync(dir, 0o700);
  const { file } = checkTarget(dir, f.productSlug, f.envFile);
  const tmp = path.join(dir, "." + f.envFile + ".neo-" + process.pid + "-" + crypto.randomBytes(6).toString("hex") + ".tmp");
  const bytes = Buffer.from(f.body, "utf8");
  let fd;
  let renamed = false;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    let off = 0;
    while (off < bytes.length) off += fs.writeSync(fd, bytes, off, bytes.length - off, off);
    fs.fchmodSync(fd, 0o600);
    try {
      fs.fsyncSync(fd);
    } catch {}
    fs.closeSync(fd);
    fd = undefined;
    // The folder or file may have been swapped for a symlink while we wrote: check both again just before the rename.
    productDir(configRoot, rootReal, f.productSlug, false);
    checkTarget(dir, f.productSlug, f.envFile);
    fs.renameSync(tmp, file);
    renamed = true;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    if (!renamed) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }
  const st = fs.lstatSync(file);
  if (!st.isFile()) throw new VaultRefused("refused: ~/.config/" + f.productSlug + "/" + f.envFile + " changed under us");
  if ((st.mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  // Make the rename itself durable; best effort, a folder fsync is not supported everywhere.
  try {
    const dfd = fs.openSync(dir, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch {}
}

/**
 * syncVaultFiles({ files: [{ productSlug, envFile, keys }] }) -> { ok: true, synced: [{ productSlug, envFile, keyCount }] }.
 * opts.configRoot replaces ~/.config (tests only; never reachable over the wire); opts.log replaces console.log.
 * Every file is checked (names, sizes, then symlinks and ownership on disk) before the first is written. Each file is
 * replaced atomically; a disk failure part way leaves earlier files written, and Neo can resend the whole call.
 */
export function syncVaultFiles(p, opts = {}) {
  const configRoot = opts.configRoot || DEFAULT_CONFIG_ROOT;
  const log = opts.log || ((s) => console.log(s));
  const files = checkSyncRequest(p);
  if (files.length === 0) return { ok: true, synced: [] };
  const rootReal = realRoot(configRoot, true);
  // Preflight: refuse the whole call if any folder or file on disk is wrong, before writing any of it.
  files.forEach((f, i) => {
    try {
      const dir = productDir(configRoot, rootReal, f.productSlug, false);
      if (dir) checkTarget(dir, f.productSlug, f.envFile);
    } catch (err) {
      throw diskError(err, "files[" + i + "]");
    }
  });
  const synced = [];
  files.forEach((f, i) => {
    try {
      writeOne(configRoot, rootReal, f);
    } catch (err) {
      throw diskError(err, "files[" + i + "]");
    }
    synced.push({ productSlug: f.productSlug, envFile: f.envFile, keyCount: f.keyCount });
  });
  log("neo-runner: vault sync wrote " + synced.map((s) => s.productSlug + "/" + s.envFile + " (" + s.keyCount + " keys)").join(", "));
  return { ok: true, synced };
}

/**
 * removeVaultFile({ productSlug, envFile }) -> { ok: true, removed: boolean }. removed is false when there was nothing
 * to remove. Refuses a symlink, a non-file, or a file the Vault did not write.
 */
export function removeVaultFile(p, opts = {}) {
  const configRoot = opts.configRoot || DEFAULT_CONFIG_ROOT;
  const log = opts.log || ((s) => console.log(s));
  if (!plainObject(p)) throw new VaultRefused("refused: params must be an object");
  const productSlug = checkSlug(p.productSlug, "params");
  const envFile = checkEnvFile(p.envFile, "params");
  try {
    const rootReal = realRoot(configRoot, false);
    if (!rootReal) return { ok: true, removed: false };
    const dir = productDir(configRoot, rootReal, productSlug, false);
    if (!dir) return { ok: true, removed: false };
    const { file, exists } = checkTarget(dir, productSlug, envFile);
    if (!exists) return { ok: true, removed: false };
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if (err && err.code === "ENOENT") return { ok: true, removed: false };
      throw err;
    }
  } catch (err) {
    throw diskError(err, "params");
  }
  log("neo-runner: vault sync removed " + productSlug + "/" + envFile);
  return { ok: true, removed: true };
}
