import { readFile, writeFile, mkdir, mkdtemp, rename, rm, readdir, stat, lstat, chmod } from "node:fs/promises";
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { readArchive, sha256 } from "./archive.mjs";
import { CheckError } from "../core/errors.mjs";

const CACHE_ROOT = path.join(os.tmpdir(), "vx-lm");
const MARKER = ".vx-ok";
const HOLDS = ".holds";
const MANIFEST_ENTRY = "manifest.json";

const decode = (bytes) => new TextDecoder().decode(bytes);

/** Read and parse a package without touching the filesystem beyond the archive itself.
 *  Extends the contract: `inspect`, `diff` and `unpack` all need the entry map in memory. */
export async function readPackageEntries(file) {
  const abs = path.resolve(file);
  let raw;
  try {
    raw = new Uint8Array(await readFile(abs));
  } catch (cause) {
    throw new CheckError(`cannot read template package ${abs}`, {
      code: "LM-E101",
      path: abs,
      hint: "Check the path, or produce the package with `vx lm pack <template-dir>`.",
      cause,
    });
  }
  const entries = readArchive(raw);
  const manifestBytes = entries.get(MANIFEST_ENTRY);
  if (!manifestBytes) {
    throw new CheckError(`${path.basename(abs)} has no manifest.json at its root`, {
      code: "LM-E101",
      path: abs,
      hint: "Re-pack the template from source with `vx lm pack`.",
    });
  }
  let manifest;
  try {
    manifest = JSON.parse(decode(manifestBytes));
  } catch (cause) {
    throw new CheckError(`manifest.json of ${path.basename(abs)} is not valid JSON`, {
      code: "LM-E101",
      path: `${abs}:manifest.json`,
      hint: "Re-pack the template from source with `vx lm pack`.",
      cause,
    });
  }
  return { file: abs, raw, entries, manifest, bytes: raw.byteLength };
}

export async function readManifest(file) {
  const { manifest } = await readPackageEntries(file);
  return manifest;
}

/** Entry-by-entry verification against `manifest.files`; the first bad path wins.
 *  FR-002 asks for a checksum *per entry*, so coverage is part of the check and not a separate
 *  courtesy: a `files` map that omits an entry would otherwise leave that entry unsigned, and
 *  deleting one key is the cheapest way to hide a tampered file.
 *  @returns {number} the number of entries actually verified */
export function verifyChecksums(entries, manifest) {
  const files = manifest?.files ?? {};
  let verified = 0;
  for (const relPath of Object.keys(files).sort()) {
    const data = entries.get(relPath);
    if (!data) {
      throw new CheckError(`checksum mismatch ${relPath}: the entry is missing from the archive`, {
        code: "LM-E102",
        path: relPath,
        hint: "Re-pack the template from source with `vx lm pack`.",
      });
    }
    const actual = sha256(data);
    if (actual !== files[relPath]) {
      throw new CheckError(`checksum mismatch ${relPath}`, {
        code: "LM-E102",
        path: relPath,
        hint: "Re-pack the template from source with `vx lm pack`.",
      });
    }
    verified += 1;
  }
  for (const relPath of [...entries.keys()].sort()) {
    // The manifest is the checksum list; it cannot carry its own hash.
    if (relPath === MANIFEST_ENTRY || Object.hasOwn(files, relPath)) continue;
    throw new CheckError(`checksum mismatch ${relPath}: the entry is missing from manifest.files`, {
      code: "LM-E102",
      path: relPath,
      hint: "Re-pack the template from source with `vx lm pack`.",
    });
  }
  return verified;
}

export async function loadPackage(file, { extract = true, verify = true } = {}) {
  const { file: abs, raw, entries, manifest, bytes } = await readPackageEntries(file);
  if (verify) verifyChecksums(entries, manifest);

  if (!extract) {
    return { manifest, root: null, bytes, file: abs, dispose() {} };
  }

  const archiveHash = sha256(raw);
  const name = cacheName(manifest, archiveHash);
  let root = path.join(await cacheRoot(), name);
  // The hold goes down before the directory is judged: an extraction someone else is reading is one
  // nobody may delete, this process included.
  let hold = await takeHold(root);
  let created = false;

  if (!(await isUsableCache(root, archiveHash, entries, verify))) {
    if (heldBy(root).length <= 1) await discard(root);
    created = await extractTo(root, entries, manifest, archiveHash);
    if (!created && !(await isUsableCache(root, archiveHash, entries, verify))) {
      // Something we may neither trust nor remove sits on the cache path; extract out of its reach.
      release(root, hold, false);
      root = path.join(await mkdtemp(path.join(os.tmpdir(), "vx-lm-")), name);
      hold = await takeHold(root);
      created = await extractTo(root, entries, manifest, archiveHash);
    }
  }

  let disposed = false;

  return {
    manifest,
    root,
    bytes,
    file: abs,
    dispose() {
      if (disposed) return;
      disposed = true;
      release(root, hold, created);
    },
  };
}

export async function withPackage(file, fn, options = {}) {
  const pkg = await loadPackage(file, options);
  try {
    return await fn(pkg);
  } finally {
    pkg.dispose();
  }
}

/** Drop all but the `keep` most recently extracted packages that nobody is holding. */
export async function pruneCache({ keep = 8 } = {}) {
  let names;
  try {
    names = await readdir(CACHE_ROOT, { withFileTypes: true });
  } catch {
    return { removed: [], kept: [] };
  }
  const dirs = [];
  for (const item of names) {
    if (!item.isDirectory() || item.name.startsWith(".")) continue;
    const dir = path.join(CACHE_ROOT, item.name);
    let when = 0;
    try {
      when = (await stat(path.join(dir, MARKER))).mtimeMs;
    } catch {
      try {
        when = (await stat(dir)).mtimeMs;
      } catch {
        continue;
      }
    }
    dirs.push({ dir, when });
  }
  dirs.sort((a, b) => b.when - a.when);

  const removed = [];
  const kept = [];
  for (const [i, entry] of dirs.entries()) {
    if (i < keep || heldBy(entry.dir).length > 0) {
      kept.push(entry.dir);
      continue;
    }
    await rm(entry.dir, { recursive: true, force: true });
    await rm(holdDir(entry.dir), { recursive: true, force: true });
    removed.push(entry.dir);
  }
  return { removed, kept };
}

function cacheName(manifest, archiveHash) {
  const name = String(manifest?.name ?? "package").replace(/[^A-Za-z0-9._-]+/g, "-");
  const version = String(manifest?.version ?? "0.0.0").replace(/[^A-Za-z0-9._-]+/g, "-");
  const short = archiveHash.replace(/^sha256-/, "").replace(/[^A-Za-z0-9]/g, "").slice(0, 8);
  return `${name}-${version}-${short}`;
}

/** The shared root when this user owns it and nobody else can write it, otherwise a root only this
 *  process can reach. Resolved once: the answer cannot change under us without a new process. */
let pendingCacheRoot = null;

function cacheRoot() {
  pendingCacheRoot ??= resolveCacheRoot();
  return pendingCacheRoot;
}

async function resolveCacheRoot() {
  try {
    await mkdir(CACHE_ROOT, { recursive: true, mode: 0o700 });
    // A root we own but a loose umask left group-writable is ours to tighten, not to abandon.
    if (await ownedByUs(CACHE_ROOT)) await chmod(CACHE_ROOT, 0o700);
    if (await isPrivateDir(CACHE_ROOT)) return CACHE_ROOT;
  } catch {
    /* unusable shared root; the private one below always works */
  }
  // A root others can write is a root others can swap files in after we verified them.
  return await mkdtemp(path.join(os.tmpdir(), "vx-lm-"));
}

/** A real directory, owned by us, writable by nobody else — the precondition for trusting it. */
async function isPrivateDir(dir) {
  const info = await statDir(dir);
  return Boolean(info) && (info.mode & 0o022) === 0 && isOurs(info);
}

async function ownedByUs(dir) {
  const info = await statDir(dir);
  return Boolean(info) && isOurs(info);
}

const isOurs = (info) => typeof process.getuid !== "function" || info.uid === process.getuid();

async function statDir(dir) {
  try {
    const info = await lstat(dir);
    return info.isDirectory() ? info : null;
  } catch {
    return null;
  }
}

/** The marker is just a file in the directory it vouches for, so it proves nothing on its own: the
 *  cached tree has to be the archive, entry for entry. */
async function isUsableCache(root, archiveHash, entries, verify) {
  let marker;
  try {
    marker = JSON.parse(await readFile(path.join(root, MARKER), "utf8"));
  } catch {
    return false;
  }
  if (!verify) return true;
  if (marker?.archive !== archiveHash) return false;
  return (await isPrivateDir(root)) && (await matchesArchive(root, entries));
}

async function discard(root) {
  if (!existsSync(root)) return;
  try {
    await rm(root, { recursive: true, force: true });
  } catch {
    /* a directory we may not remove is one we must not use either; the caller extracts elsewhere */
  }
}

/** Byte-for-byte against the entries we just verified — the same guarantee `verifyChecksums` gives
 *  the archive, and cheaper than hashing because a first differing byte ends it. */
async function matchesArchive(root, entries) {
  const expected = [...entries.keys()].sort();
  let present;
  try {
    present = await listTree(root);
  } catch {
    return false;
  }
  if (present.length !== expected.length) return false;
  for (const [i, relPath] of present.entries()) {
    if (relPath !== expected[i]) return false;
    let data;
    try {
      data = await readFile(path.join(root, relPath));
    } catch {
      return false;
    }
    const want = entries.get(relPath);
    if (data.byteLength !== want.byteLength || !data.equals(want)) return false;
  }
  return true;
}

/** Sorted relative paths of every regular file below `root`, the marker aside. Anything that is
 *  neither a file nor a directory (a symlink, a fifo) is not something we wrote. */
async function listTree(dir, prefix = "") {
  const out = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const relPath = prefix ? `${prefix}/${item.name}` : item.name;
    if (!prefix && item.name === MARKER) continue;
    if (item.isDirectory()) out.push(...(await listTree(path.join(dir, item.name), relPath)));
    else if (item.isFile()) out.push(relPath);
    else throw new CheckError(`unexpected cache entry ${relPath}`, { code: "LM-E102", path: relPath });
  }
  return out.sort();
}

async function extractTo(root, entries, manifest, archiveHash) {
  const staging = path.join(path.dirname(root), `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  // 0700 so the finished directory stays private whatever the caller's umask is.
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    for (const [relPath, data] of entries) {
      const target = safeJoin(staging, relPath);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, data);
    }
    await writeFile(
      path.join(staging, MARKER),
      `${JSON.stringify({ archive: archiveHash, name: manifest?.name ?? null, version: manifest?.version ?? null, at: new Date().toISOString() })}\n`,
    );
    await rename(staging, root);
    return true;
  } catch (err) {
    await rm(staging, { recursive: true, force: true });
    // Another process finished the same content-addressed extraction first; its copy is ours too.
    if ((err?.code === "EEXIST" || err?.code === "ENOTEMPTY" || err?.code === "EPERM") && existsSync(path.join(root, MARKER))) {
      return false;
    }
    throw err;
  }
}

function safeJoin(root, relPath) {
  if (path.isAbsolute(relPath) || relPath.includes("\\") || relPath.split("/").includes("..")) {
    throw new CheckError(`unsafe archive entry ${relPath}`, {
      code: "LM-E101",
      path: relPath,
      hint: "Re-pack the template from source with `vx lm pack`.",
    });
  }
  const target = path.resolve(root, relPath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new CheckError(`unsafe archive entry ${relPath}`, {
      code: "LM-E101",
      path: relPath,
      hint: "Re-pack the template from source with `vx lm pack`.",
    });
  }
  return target;
}

const holdDir = (root) => path.join(path.dirname(root), HOLDS, path.basename(root));

async function takeHold(root) {
  const dir = holdDir(root);
  const token = path.join(dir, `${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(token, "");
    return token;
  } catch {
    return null;
  }
}

/** A hold is a `<pid>-<nonce>` file; a dead owner holds nothing. */
function heldBy(root) {
  let tokens;
  try {
    tokens = readdirSync(holdDir(root));
  } catch {
    return [];
  }
  return tokens.filter((token) => isAlive(Number.parseInt(token, 10)));
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function release(root, hold, created) {
  if (hold) {
    try {
      rmSync(hold, { force: true });
    } catch {
      /* the cache survives a lost token; pruneCache clears it later */
    }
  }
  if (!created || heldBy(root).length > 0) return;
  try {
    rmSync(root, { recursive: true, force: true });
    rmSync(holdDir(root), { recursive: true, force: true });
  } catch {
    /* ditto */
  }
}
