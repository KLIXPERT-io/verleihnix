// Filesystem helpers. Directory failures become EnvError so the CLI can exit 3;
// everything else is the caller's business.

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EnvError } from "./errors.mjs";

const DIR_FAULTS = new Set(["EACCES", "EPERM", "EROFS", "ENOTDIR", "ENOSPC"]);

function asEnvError(error, message, hint) {
  if (error instanceof EnvError) return error;
  if (DIR_FAULTS.has(error?.code)) return new EnvError(`${message}: ${error.message}`, { hint, cause: error });
  return error;
}

export async function mkdirp(dir) {
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (error) {
    throw asEnvError(error, `cannot create ${dir}`, "Check the directory permissions, or pass --out to write somewhere writable.");
  }
  return dir;
}

export async function rmrf(target) {
  try {
    await fs.rm(target, { recursive: true, force: true });
  } catch (error) {
    throw asEnvError(error, `cannot remove ${target}`, "Check the directory permissions and that no process holds the files open.");
  }
}

export async function exists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Files directly inside `dir`, absolute and sorted. A missing directory is empty,
 * not an error — callers decide whether that matters.
 * @param {string} dir
 * @param {{ ext?: string|string[] }} [options]
 */
export async function listFiles(dir, { ext } = {}) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw asEnvError(error, `cannot read ${dir}`, "Check the directory exists and is readable.");
  }
  const wanted = ext === undefined ? null
    : (Array.isArray(ext) ? ext : [ext]).map((e) => (e.startsWith(".") ? e : `.${e}`).toLowerCase());
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => wanted === null || wanted.includes(path.extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, "en"))
    .map((name) => path.join(dir, name));
}

export async function hashFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export function hashBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The form manifest.files uses. */
export function sha256Base64(bytes) {
  return `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
}

export async function tempDir(prefix = "vx-") {
  try {
    return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  } catch (error) {
    throw asEnvError(error, "cannot create a temporary directory", "Check that TMPDIR points somewhere writable.");
  }
}

/** Relative POSIX paths of every file under `dir`, depth first, sorted per level. */
export async function* walk(dir, prefix = "") {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw asEnvError(error, `cannot read ${dir}`, "Check the directory exists and is readable.");
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
  for (const entry of entries) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) yield* walk(path.join(dir, entry.name), rel);
    else if (entry.isFile()) yield rel;
  }
}

/**
 * @param {string} src
 * @param {string} dest
 * @param {{ filter?: (relPath: string) => boolean }} [options]
 * @returns {Promise<string[]>} the relative paths copied
 */
export async function copyDir(src, dest, { filter } = {}) {
  const copied = [];
  await mkdirp(dest);
  for await (const rel of walk(src)) {
    if (filter && !filter(rel)) continue;
    const to = path.join(dest, rel);
    await mkdirp(path.dirname(to));
    await fs.copyFile(path.join(src, rel), to);
    copied.push(rel);
  }
  return copied;
}

/** Write through a sibling temp file: a reader never sees a half-written file. */
export async function atomicWrite(file, bytes) {
  const dir = path.dirname(file);
  await mkdirp(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.writeFile(tmp, bytes);
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw asEnvError(error, `cannot write ${file}`, "Check the directory permissions and free space.");
  }
  return file;
}
