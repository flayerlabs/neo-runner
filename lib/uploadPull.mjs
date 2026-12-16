// Founder uploads, pulled down from Neo (pull-only, never pushed back). The founder drops files into Neo: CoS chat
// attachments (.studio/cos-attachments/<uuid>.<ext>) and Decision/Review references (company-os/references/<file>).
// This module fetches them over HTTPS with the runner token into the product's own repo on this Mac and copies them
// into every worktree of that product, so local agents can read them.
//
// Every rule is enforced here, whatever Neo sends:
// - Two flat folders only, each with a strict name pattern; a fixed allowlist of safe extensions; dangerous ones refused.
// - Size caps (24 MB attachments, 100 MB references) checked against the listing, Content-Length and the bytes as they
//   stream; at most UPLOAD_MAX_PULLS downloads per pass.
// - The SHA-256 of the bytes must match the listing (and X-Content-Sha256 when sent) before anything touches disk.
// - Only products this Mac already knows (its own workspace discovery); a slug never creates a folder.
// - No symlink anywhere from the repo or worktree root down to the file; a temp file opened O_EXCL|O_NOFOLLOW with mode
//   0600, then an atomic rename. Never executable, never extracted (.zip stays a .zip), never run.
// - CoS attachments are kept out of git: every repo or worktree one lands in gets /.studio/cos-attachments/ in its
//   repo's local info/exclude (never a tracked .gitignore), so `git add -A` there never commits a founder's chat upload.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const COS_ATTACHMENTS_DIR = ".studio/cos-attachments";
export const REFERENCES_DIR = "company-os/references";
export const COS_ATTACHMENT_REL_RE = /^\.studio\/cos-attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,8}$/;
export const REFERENCE_REL_RE = /^company-os\/references\/[A-Za-z0-9][A-Za-z0-9._-]{0,160}\.[A-Za-z0-9]{1,8}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
// Neo's read-only index of the founder's CoS attachments (<uuid>.<ext> -> original name), the one .json allowed there.
export const COS_MANIFEST_REL = COS_ATTACHMENTS_DIR + "/MANIFEST.json";
export const COS_MANIFEST_MAX_BYTES = 256 * 1024;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/;

// Neo's safe set. Anything not in here is refused.
export const UPLOAD_SAFE_EXTENSIONS = new Set(
  [
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".heic", ".heif",
    ".mp4", ".mov", ".webm", ".m4v",
    ".pdf", ".md", ".txt", ".json", ".yaml", ".yml", ".csv",
    ".xlsx", ".xls", ".ods", ".docx", ".doc", ".rtf", ".eml", ".msg",
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".scss", ".glsl", ".wgsl", ".sql", ".toml", ".xml", ".html", ".htm",
    ".pen", ".zip",
  ]
);
// Refused outright, even if the allowlist ever grew to include one by mistake.
export const UPLOAD_BLOCKED_EXTENSIONS = new Set(
  [".sh", ".bash", ".zsh", ".exe", ".bat", ".cmd", ".ps1", ".dmg", ".pkg", ".app", ".command", ".dylib", ".so", ".dll", ".xlsm", ".docm", ".scr", ".msi", ".vbs", ".jar"]
);

export const COS_ATTACHMENT_MAX_BYTES = 24 * 1024 * 1024;
export const REFERENCE_MAX_BYTES = 100 * 1024 * 1024;
export const UPLOAD_MAX_PULLS = 100;
// The listing itself: a hard cap on its bytes and entries, so a broken server cannot make the runner chew forever.
export const UPLOAD_LIST_MAX_BYTES = 4 * 1024 * 1024;
export const UPLOAD_LIST_MAX_ENTRIES = 5000;
// Files copied from the repo into one worktree when an agent starts there.
export const UPLOAD_MIRROR_MAX_FILES = 1000;
export const LIST_TIMEOUT_MS = 30000;
const FILE_TIMEOUT_MS = 180000;

export class UploadRefused extends Error {}

/** The size cap for a relPath that passed uploadRelPathOk, else 0. */
export function uploadMaxBytes(relPath) {
  if (relPath === COS_MANIFEST_REL) return COS_MANIFEST_MAX_BYTES;
  if (COS_ATTACHMENT_REL_RE.test(relPath)) return COS_ATTACHMENT_MAX_BYTES;
  if (REFERENCE_REL_RE.test(relPath)) return REFERENCE_MAX_BYTES;
  return 0;
}

/**
 * Why a relPath is refused (a short reason), or null when it is a founder upload this runner may write: one of the two
 * flat folders, its strict pattern, no "..", a safe extension, never a blocked one, never a .json sidecar of an attachment
 * (the one exception is exactly .studio/cos-attachments/MANIFEST.json, Neo's index of the attachments, 256 KB at most).
 */
export function uploadRelPathProblem(relPath) {
  if (typeof relPath !== "string" || !relPath || relPath.length > 220) return "bad path";
  if (relPath.includes("\\") || relPath.includes("\0") || relPath.split("/").includes("..") || relPath.includes("..")) return "path traversal";
  if (relPath === COS_MANIFEST_REL) return null;
  const isCos = COS_ATTACHMENT_REL_RE.test(relPath);
  const isRef = !isCos && REFERENCE_REL_RE.test(relPath);
  if (!isCos && !isRef) return "outside the two upload folders";
  const ext = path.posix.extname(relPath).toLowerCase();
  if (UPLOAD_BLOCKED_EXTENSIONS.has(ext)) return "blocked extension " + ext;
  if (!UPLOAD_SAFE_EXTENSIONS.has(ext)) return "extension not allowed " + ext;
  if (isCos && ext === ".json") return "attachment sidecar";
  return null;
}

export function uploadRelPathOk(relPath) {
  return uploadRelPathProblem(relPath) === null;
}

/** A listing entry, checked: { slug, relPath, size, mtimeMs, sha256 } or a reason string. */
export function checkUploadEntry(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return "not an object";
  if (typeof e.slug !== "string" || !SLUG_RE.test(e.slug)) return "bad slug";
  const why = uploadRelPathProblem(e.relPath);
  if (why) return why;
  if (typeof e.sha256 !== "string" || !SHA256_RE.test(e.sha256)) return "bad sha256";
  if (!Number.isSafeInteger(e.size) || e.size < 0) return "bad size";
  if (e.size > uploadMaxBytes(e.relPath)) return "too big";
  const mtimeMs = typeof e.mtimeMs === "number" && Number.isFinite(e.mtimeMs) ? e.mtimeMs : 0;
  return { slug: e.slug, relPath: e.relPath, size: e.size, mtimeMs, sha256: e.sha256 };
}

// ------------------------------------------------------------------ filesystem confinement

/**
 * Walk from root down to root/relPath with lstat. Throws UploadRefused on any symlink (root included) or a
 * non-directory folder on the way. With create, missing folders are made (0700) one at a time and checked again.
 * Returns { file, target } where target is the lstat of the file (or null when absent); a symlinked or non-regular
 * file throws.
 */
export function confinedTarget(root, relPath, { create = false } = {}) {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw new UploadRefused("root is not absolute");
  const rootSt = lstatOrNull(root);
  if (!rootSt) throw new UploadRefused("root is missing");
  if (rootSt.isSymbolicLink()) throw new UploadRefused("root is a symlink");
  if (!rootSt.isDirectory()) throw new UploadRefused("root is not a folder");
  const parts = relPath.split("/");
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    let st = lstatOrNull(cur);
    if (!st) {
      if (!create) return { file: path.join(root, ...parts), target: null, missingDir: true };
      try {
        fs.mkdirSync(cur, { mode: 0o700 });
      } catch (err) {
        if (!err || err.code !== "EEXIST") throw err;
      }
      st = lstatOrNull(cur);
      if (!st) throw new UploadRefused("could not create " + parts.slice(0, i + 1).join("/"));
    }
    if (st.isSymbolicLink()) throw new UploadRefused("symlink at " + parts.slice(0, i + 1).join("/"));
    if (!st.isDirectory()) throw new UploadRefused("not a folder: " + parts.slice(0, i + 1).join("/"));
  }
  const file = path.join(cur, parts[parts.length - 1]);
  const target = lstatOrNull(file);
  if (target && target.isSymbolicLink()) throw new UploadRefused("symlink at " + relPath);
  if (target && !target.isFile()) throw new UploadRefused("not a regular file: " + relPath);
  return { file, target };
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  }
}

// ------------------------------------------------------------------ keep CoS attachments out of git

export const COS_EXCLUDE_RULE = "/" + COS_ATTACHMENTS_DIR + "/";
const GIT_POINTER_MAX_BYTES = 4096;
const EXCLUDE_MAX_BYTES = 1024 * 1024;

function sameFile(a, b) {
  try {
    const x = fs.statSync(a);
    const y = fs.statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

function readPointer(file) {
  const b = readConfined(file, GIT_POINTER_MAX_BYTES);
  return b ? b.toString("utf8").trim() : null;
}

/**
 * The info/exclude git reads for root (a repo or a linked worktree), found without running git and without following
 * a symlink at any step git itself would not have written: root/.git a real folder (a repo) or a real file whose
 * "gitdir:" names a real folder that points back at this .git (a worktree); that folder's commondir, when present, a
 * real folder holding it under worktrees/; info and info/exclude never symlinks. null when any of that fails.
 */
export function gitExcludeFile(root) {
  try {
    if (typeof root !== "string" || !path.isAbsolute(root)) return null;
    const dotGit = path.join(root, ".git");
    const st = lstatOrNull(dotGit);
    if (!st || st.isSymbolicLink()) return null;
    let gitDir;
    if (st.isDirectory()) gitDir = dotGit;
    else if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readPointer(dotGit) || "");
      if (!m) return null;
      gitDir = path.resolve(root, m[1].trim());
      const g = lstatOrNull(gitDir);
      if (!g || g.isSymbolicLink() || !g.isDirectory()) return null;
      const back = readPointer(path.join(gitDir, "gitdir"));
      if (!back || !sameFile(path.resolve(gitDir, back), dotGit)) return null; // not this worktree's own gitdir
    } else return null;
    let commonDir = gitDir;
    const cd = lstatOrNull(path.join(gitDir, "commondir")) ? readPointer(path.join(gitDir, "commondir")) : "";
    if (cd === null) return null;
    if (cd) {
      commonDir = path.resolve(gitDir, cd);
      const c = lstatOrNull(commonDir);
      if (!c || c.isSymbolicLink() || !c.isDirectory()) return null;
      if (!sameFile(path.dirname(gitDir), path.join(commonDir, "worktrees"))) return null;
    }
    const info = path.join(commonDir, "info");
    const i = lstatOrNull(info);
    if (i && (i.isSymbolicLink() || !i.isDirectory())) return null;
    const file = path.join(info, "exclude");
    const f = lstatOrNull(file);
    if (f && (f.isSymbolicLink() || !f.isFile())) return null;
    return file;
  } catch {
    return null;
  }
}

/**
 * Add /.studio/cos-attachments/ to root's local info/exclude once (shared by all of a repo's worktrees, never
 * committed). Appends through O_NOFOLLOW; never throws. true when the rule was added, false when it was already there
 * or root is not a git checkout we can safely reach.
 */
export function excludeCosAttachmentsFromGit(root) {
  try {
    const file = gitExcludeFile(root);
    if (!file) return false;
    const info = path.dirname(file);
    if (!lstatOrNull(info)) {
      try {
        fs.mkdirSync(info, { mode: 0o755 });
      } catch (err) {
        if (!err || err.code !== "EEXIST") return false;
      }
      const i = lstatOrNull(info);
      if (!i || i.isSymbolicLink() || !i.isDirectory()) return false;
    }
    let current = "";
    if (lstatOrNull(file)) {
      const b = readConfined(file, EXCLUDE_MAX_BYTES);
      if (b === null) return false;
      current = b.toString("utf8");
    }
    if (current.split(/\r?\n/).some((l) => l.trim() === COS_EXCLUDE_RULE)) return false;
    const text = (current === "" || current.endsWith("\n") ? "" : "\n") + "# neo-runner: founder CoS chat uploads, never committed\n" + COS_EXCLUDE_RULE + "\n";
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o644);
      if (!fs.fstatSync(fd).isFile()) return false;
      fs.writeSync(fd, text);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

function isCosAttachment(relPath) {
  return typeof relPath === "string" && relPath.startsWith(COS_ATTACHMENTS_DIR + "/");
}

// path -> { size, mtimeMs, ino, sha256 }: a file already hashed is not read again while it looks the same.
const hashCache = new Map();

/** The SHA-256 of a regular, non-symlink file (read with O_NOFOLLOW), up to maxBytes; null when that cannot be had. */
export function fileSha256(file, maxBytes, cache = hashCache) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const hit = cache.get(file);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ino === st.ino) return hit.sha256;
    const h = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      total += n;
      if (total > maxBytes) return null;
      h.update(buf.subarray(0, n));
    }
    const sha256 = h.digest("hex");
    cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, sha256 });
    return sha256;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Read a regular, non-symlink file (O_NOFOLLOW) of at most maxBytes; null otherwise. */
function readConfined(file, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = fs.readFileSync(fd);
    return buf.length > maxBytes ? null : buf;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Write bytes (already verified against sha256) to root/relPath: path and extension checked again, no symlink on the
 * way, a temp file in the target folder (O_CREAT|O_EXCL|O_NOFOLLOW, 0600), fsync, chmod 0600, the path checked once
 * more, then an atomic rename. Returns "unchanged" when the file there already has that SHA-256, else "written".
 * Throws UploadRefused on a refusal.
 */
export function writeUploadAtomic(root, relPath, bytes, sha256) {
  const why = uploadRelPathProblem(relPath);
  if (why) throw new UploadRefused(why);
  if (!SHA256_RE.test(sha256)) throw new UploadRefused("bad sha256");
  const max = uploadMaxBytes(relPath);
  if (!Buffer.isBuffer(bytes) || bytes.length > max) throw new UploadRefused("too big");
  if (crypto.createHash("sha256").update(bytes).digest("hex") !== sha256) throw new UploadRefused("sha256 mismatch");
  const { file, target } = confinedTarget(root, relPath, { create: true });
  if (isCosAttachment(relPath)) excludeCosAttachmentsFromGit(root); // before the file exists, so no `git add -A` race
  if (target && fileSha256(file, max) === sha256) return "unchanged";
  const dir = path.dirname(file);
  const tmp = path.join(dir, "." + path.basename(file) + ".neo-" + process.pid + "-" + crypto.randomBytes(6).toString("hex") + ".tmp");
  let fd;
  let renamed = false;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeSync(fd, bytes, 0, bytes.length, 0);
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // The folders may have been swapped for a symlink while we wrote: check the whole chain again just before rename.
    confinedTarget(root, relPath);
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
  hashCache.delete(file);
  return "written";
}

/** The SHA-256 of a regular, non-symlink file, read without blocking the event loop; null when that cannot be had. */
export async function fileSha256Async(file, maxBytes, cache = hashCache) {
  let fh;
  try {
    fh = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBytes) return null;
    const hit = cache ? cache.get(file) : null;
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ino === st.ino) return hit.sha256;
    const h = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      h.update(buf.subarray(0, bytesRead));
    }
    const sha256 = h.digest("hex");
    if (cache) cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, sha256 });
    return sha256;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/** Same mtime within a millisecond: utimes takes float seconds, so a copied mtime can land a fraction of one off. */
function sameMtime(a, b) {
  return Math.abs(a.mtimeMs - b.mtimeMs) < 1;
}

/**
 * Copy src (a regular file already checked by confinedTarget, srcSt its lstat) to dstRoot/relPath: a clone where the
 * disk can (APFS copy-on-write, instant), else a plain copy, into a temp file (COPYFILE_EXCL) in the target folder;
 * the source held open with O_NOFOLLOW and required to be the same file (dev, inode, size) before and after the copy;
 * with sha256 the copy is hashed and must match; then chmod 0600, the source's mtime (so the next mirror sees it
 * unchanged without hashing), the destination chain checked again, and an atomic rename. Never blocks the event loop.
 */
async function copyUploadAtomic(src, srcSt, dstRoot, relPath, sha256) {
  const max = uploadMaxBytes(relPath);
  const { file } = confinedTarget(dstRoot, relPath, { create: true });
  if (isCosAttachment(relPath)) excludeCosAttachmentsFromGit(dstRoot); // before the file exists, so no `git add -A` race
  const tmp = path.join(path.dirname(file), "." + path.basename(file) + ".neo-" + process.pid + "-" + crypto.randomBytes(6).toString("hex") + ".tmp");
  let fh;
  let renamed = false;
  try {
    fh = await fs.promises.open(src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile() || st.dev !== srcSt.dev || st.ino !== srcSt.ino) throw new UploadRefused("source changed under us");
    if (st.size > max) throw new UploadRefused("too big");
    try {
      await fs.promises.copyFile(src, tmp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    } catch (err) {
      if (err && err.code === "EEXIST") throw err;
      await fs.promises.rm(tmp, { force: true });
      await fs.promises.copyFile(src, tmp, fs.constants.COPYFILE_EXCL);
    }
    const after = await fs.promises.lstat(src);
    const out = await fs.promises.lstat(tmp);
    if (!after.isFile() || after.dev !== st.dev || after.ino !== st.ino || after.size !== st.size) throw new UploadRefused("source changed under us");
    if (!out.isFile() || out.size !== st.size) throw new UploadRefused("copy is not the source");
    if (sha256 && (await fileSha256Async(tmp, max, null)) !== sha256) throw new UploadRefused("sha256 mismatch");
    await fs.promises.chmod(tmp, 0o600);
    await fs.promises.utimes(tmp, st.atimeMs / 1000, st.mtimeMs / 1000);
    // The folders may have been swapped for a symlink while we copied: check the whole chain again just before rename.
    confinedTarget(dstRoot, relPath);
    await fs.promises.rename(tmp, file);
    renamed = true;
  } finally {
    if (fh) await fh.close().catch(() => {});
    if (!renamed) await fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
  hashCache.delete(file);
  return "written";
}

/**
 * Copy root/relPath from srcRoot into dstRoot when it differs, with the same confinement as a download: both chains
 * free of symlinks, the allowlist and size cap, a 0600 file. Fast and async: a destination that is a regular file with
 * the source's size and mtime is unchanged (no hashing); same size but another mtime is compared by SHA-256; anything
 * else is cloned in (copyUploadAtomic). sha256, when given (Neo's listing), must match what is written.
 * "unchanged", "written", or "missing" when the source is not there. Throws UploadRefused on a refusal.
 */
export async function mirrorUpload(srcRoot, dstRoot, relPath, sha256) {
  const why = uploadRelPathProblem(relPath);
  if (why) throw new UploadRefused(why);
  const max = uploadMaxBytes(relPath);
  const src = confinedTarget(srcRoot, relPath);
  if (!src.target) return "missing";
  if (src.target.size > max) throw new UploadRefused("too big");
  const dst = confinedTarget(dstRoot, relPath);
  if (dst.target && dst.target.size === src.target.size) {
    let same = sameMtime(dst.target, src.target);
    if (!same) {
      const want = sha256 || (await fileSha256Async(src.file, max));
      same = !!want && (await fileSha256Async(dst.file, max)) === want;
      // Same bytes: take the source's mtime, so the next mirror needs no hashing.
      if (same) await fs.promises.utimes(dst.file, src.target.atimeMs / 1000, src.target.mtimeMs / 1000).catch(() => {});
    }
    if (same) {
      if (isCosAttachment(relPath)) excludeCosAttachmentsFromGit(dstRoot);
      return "unchanged";
    }
  }
  return copyUploadAtomic(src.file, src.target, dstRoot, relPath, sha256);
}

/**
 * When an agent starts in worktree, copy the founder uploads already in repoRoot into it: every regular file directly in
 * <repo>/.studio/cos-attachments and <repo>/company-os/references whose name passes the allowlist and size cap, never
 * through a symlink. Async (never blocks the runner's heartbeat); never throws. Returns { written, unchanged, refused }.
 */
export async function mirrorExistingUploads(repoRoot, worktree, opts = {}) {
  const out = { written: 0, unchanged: 0, refused: 0 };
  if (!repoRoot || !worktree || path.resolve(repoRoot) === path.resolve(worktree)) return out;
  const max = opts.maxFiles || UPLOAD_MIRROR_MAX_FILES;
  let n = 0;
  for (const folder of [COS_ATTACHMENTS_DIR, REFERENCES_DIR]) {
    let entries;
    try {
      // The folder chain in the repo must be plain folders too, or nothing is read from it.
      const probe = confinedTarget(repoRoot, folder + "/x");
      if (probe.missingDir) continue;
      entries = await fs.promises.readdir(path.join(repoRoot, folder), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (n >= max) return out;
      if (!e.isFile()) continue; // symlinks, folders, sockets: never
      const rel = folder + "/" + e.name;
      if (!uploadRelPathOk(rel)) continue;
      n++;
      try {
        const r = await mirrorUpload(repoRoot, worktree, rel, null);
        if (r === "written") out.written++;
        else if (r === "unchanged") out.unchanged++;
      } catch {
        out.refused++;
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ network

function headerOf(res, name) {
  try {
    return res && res.headers && typeof res.headers.get === "function" ? res.headers.get(name) : null;
  } catch {
    return null;
  }
}

/** The response body as one Buffer, refusing (and cancelling the stream) the moment it would pass maxBytes. */
export async function readCapped(res, maxBytes) {
  const len = headerOf(res, "content-length");
  if (len !== null && len !== undefined && /^\d+$/.test(String(len)) && Number(len) > maxBytes) {
    try {
      if (res.body && typeof res.body.cancel === "function") await res.body.cancel();
    } catch {}
    throw new UploadRefused("too big");
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        throw new UploadRefused("too big");
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, total);
  }
  // A test double without a stream.
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new UploadRefused("too big");
  return buf;
}

/**
 * One pass: list Neo's founder uploads, and for each one for a product this Mac knows, pull it into the product's
 * primary folder (its mapped repo, else its first workspace) when the SHA-256 there differs, then copy it into every
 * other worktree of that product. A 404 on the listing (a Neo from before uploads) is a quiet no-op. Never throws.
 *
 * opts: products ([{ slug, repoDir, roles: [{ role, dir }] }], from the runner's productDirs), base, token, fetch,
 * log(msg) (once per kind of trouble), maxPulls.
 * Returns { ok, pulled, mirrored, unchanged, refused, failed, skipped?, status?, reason? }.
 */
export async function pullFounderUploads(opts) {
  const o = opts || {};
  const res0 = { ok: true, pulled: 0, mirrored: 0, unchanged: 0, refused: 0, failed: 0 };
  const log = typeof o.log === "function" ? o.log : () => {};
  const doFetch = o.fetch || fetch;
  const base = typeof o.base === "string" ? o.base.replace(/\/+$/, "") : "";
  const token = typeof o.token === "string" ? o.token : "";
  if (!base || !token) return { ...res0, ok: false, reason: "not paired" };
  const maxPulls = Number.isSafeInteger(o.maxPulls) && o.maxPulls > 0 ? Math.min(o.maxPulls, UPLOAD_MAX_PULLS) : UPLOAD_MAX_PULLS;
  const auth = { authorization: "Bearer " + token };
  const clean = (s) => String(s || "").split(token).join("[token]").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 120);

  let listing;
  try {
    const res = await doFetch(base + "/api/runners/me/uploads", { headers: auth, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    if (res.status === 404) {
      try {
        if (res.body && typeof res.body.cancel === "function") await res.body.cancel();
      } catch {}
      return { ...res0, status: 404, skipped: "neo has no uploads route" };
    }
    if (!res.ok) {
      log("http" + res.status, "neo-runner: founder upload list answered " + res.status + "; retrying quietly.");
      return { ...res0, ok: false, status: res.status };
    }
    const body = JSON.parse((await readCapped(res, UPLOAD_LIST_MAX_BYTES)).toString("utf8"));
    if (!body || !Array.isArray(body.uploads)) throw new Error("no uploads array");
    listing = body.uploads.slice(0, UPLOAD_LIST_MAX_ENTRIES);
  } catch (err) {
    log("list", "neo-runner: founder upload list failed (" + clean(err && (err.cause && err.cause.code ? err.cause.code : err.message)) + "); retrying quietly.");
    return { ...res0, ok: false, reason: "list" };
  }

  const bySlug = new Map();
  for (const p of o.products || []) {
    if (!p || typeof p.slug !== "string" || !SLUG_RE.test(p.slug)) continue;
    const dirs = [];
    const seen = new Set();
    for (const d of [p.repoDir, ...(Array.isArray(p.roles) ? p.roles.map((r) => r && r.dir) : [])]) {
      if (typeof d !== "string" || !path.isAbsolute(d) || seen.has(path.resolve(d))) continue;
      seen.add(path.resolve(d));
      dirs.push(path.resolve(d));
    }
    if (dirs.length) bySlug.set(p.slug, dirs);
  }

  const out = { ...res0 };
  let pulls = 0;
  for (const raw of listing) {
    const e = checkUploadEntry(raw);
    if (typeof e === "string") {
      out.refused++;
      continue;
    }
    const dirs = bySlug.get(e.slug);
    if (!dirs) {
      out.refused++; // a slug this Mac does not know: never a new folder
      continue;
    }
    const [primary, ...others] = dirs;
    const max = uploadMaxBytes(e.relPath);
    let have;
    try {
      const t = confinedTarget(primary, e.relPath);
      have = t.target ? (await fileSha256Async(t.file, max)) === e.sha256 : false;
    } catch {
      out.refused++;
      continue;
    }
    if (!have) {
      if (pulls >= maxPulls) continue; // the rest come next pass
      pulls++;
      try {
        const url = base + "/api/runners/me/uploads/" + encodeURIComponent(e.slug) + "/file?path=" + encodeURIComponent(e.relPath);
        const res = await doFetch(url, { headers: auth, signal: AbortSignal.timeout(FILE_TIMEOUT_MS) });
        if (!res.ok) {
          try {
            if (res.body && typeof res.body.cancel === "function") await res.body.cancel();
          } catch {}
          out.failed++;
          log("file" + res.status, "neo-runner: founder upload " + e.relPath + " answered " + res.status + "; trying again later.");
          continue;
        }
        const bytes = await readCapped(res, max);
        const sha = crypto.createHash("sha256").update(bytes).digest("hex");
        const header = headerOf(res, "x-content-sha256");
        if (sha !== e.sha256 || (header !== null && header !== undefined && String(header).trim().toLowerCase() !== e.sha256)) {
          out.refused++;
          log("sha:" + e.relPath, "neo-runner: founder upload " + e.relPath + " did not match its SHA-256; discarded.");
          continue;
        }
        const r = writeUploadAtomic(primary, e.relPath, bytes, e.sha256);
        if (r === "written") out.pulled++;
        else out.unchanged++;
      } catch (err) {
        if (err instanceof UploadRefused) out.refused++;
        else out.failed++;
        log("pull:" + e.relPath, "neo-runner: founder upload " + e.relPath + " was not pulled (" + clean(err && err.message) + ").");
        continue;
      }
    } else {
      out.unchanged++;
      if (isCosAttachment(e.relPath)) excludeCosAttachmentsFromGit(primary);
    }
    for (const dir of others) {
      try {
        const r = await mirrorUpload(primary, dir, e.relPath, e.sha256);
        if (r === "written") out.mirrored++;
      } catch {
        out.refused++;
      }
    }
  }
  return out;
}
