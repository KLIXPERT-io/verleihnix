// The .lm container: a ZIP with manifest.json at its root, read defensively and written
// reproducibly. Nothing here trusts an entry name until it has been proven safe.
import { createHash } from "node:crypto";
import path from "node:path";
import { zipSync, unzipSync, strToU8 } from "fflate";
import { CheckError } from "../core/errors.mjs";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const CD_HEADER = 46;
const MAX_COMMENT = 0xffff;

const DOS_EPOCH_MS = Date.UTC(1980, 0, 1, 0, 0, 0);
const DOS_MAX_MS = Date.UTC(2099, 11, 31, 23, 59, 58);

const REPACK =
  "Re-pack the template from source with `vx lm pack`; a .lm may only contain relative paths under its root.";

const unsafe = (message, entry) =>
  new CheckError(message, { code: "LM-E101", path: entry ?? null, hint: REPACK });

const rd2 = (b, o) => b[o] | (b[o + 1] << 8);
const rd4 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

function wr4(b, o, v) {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

/**
 * Reject every entry name that could write outside the package root, and say which one.
 * Used by the writer, the reader and `src/pkg/load.mjs` before anything touches the disk.
 * @param {string} name
 * @returns {string} the name, unchanged, when it is safe
 */
export function assertSafeEntryName(name) {
  if (typeof name !== "string" || name.length === 0) {
    throw unsafe("archive entry with an empty name", typeof name === "string" ? name : null);
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw unsafe(`archive entry name contains a control character: ${JSON.stringify(name)}`, name);
  }
  if (name.includes("\\")) {
    throw unsafe(`archive entry name contains a backslash: ${JSON.stringify(name)}`, name);
  }
  if (/^[A-Za-z]:/.test(name)) {
    throw unsafe(`archive entry name carries a drive letter: ${JSON.stringify(name)}`, name);
  }
  if (name.startsWith("/")) {
    throw unsafe(`archive entry name is absolute: ${JSON.stringify(name)}`, name);
  }

  // A trailing slash marks a directory entry; it is the one empty segment that is legitimate.
  const body = name.endsWith("/") ? name.slice(0, -1) : name;
  if (body.length === 0) {
    throw unsafe("archive entry with an empty name", name);
  }
  for (const segment of body.split("/")) {
    if (segment === "") {
      throw unsafe(`archive entry name has an empty path segment: ${JSON.stringify(name)}`, name);
    }
    if (segment === "." || segment === "..") {
      throw unsafe(`archive entry name escapes the package root: ${JSON.stringify(name)}`, name);
    }
  }

  const root = "/__vx_root__";
  const resolved = path.posix.resolve(root, body);
  if (!resolved.startsWith(`${root}/`)) {
    throw unsafe(`archive entry name escapes the package root: ${JSON.stringify(name)}`, name);
  }
  return name;
}

function assertNotSymlink(name, externalAttrs) {
  // Unix mode lives in the high 16 bits of the external file attributes; 0xA000 is S_IFLNK.
  if (((externalAttrs >>> 16) & 0xf000) === 0xa000) {
    throw unsafe(`archive entry is a symlink: ${JSON.stringify(name)}`, name);
  }
}

function findEocd(bytes) {
  if (!ArrayBuffer.isView(bytes) || bytes.length < 22) {
    throw unsafe("file is too small to be a .lm archive");
  }
  const floor = Math.max(0, bytes.length - 22 - MAX_COMMENT);
  for (let i = bytes.length - 22; i >= floor; i--) {
    if (rd4(bytes, i) === EOCD_SIG) return i;
  }
  throw unsafe("file has no ZIP end-of-central-directory record; it is not a .lm archive");
}

/**
 * Parse the central directory without inflating a single byte, validating every name on the way
 * through. `inspect` reads a 25 MB package this way in milliseconds.
 * @returns {Array<{ path: string, size: number, compressedSize: number, method: number,
 *                   crc32: number, externalAttrs: number, offset: number, directory: boolean }>}
 */
function centralDirectory(bytes) {
  const eocd = findEocd(bytes);
  if (eocd >= 20 && rd4(bytes, eocd - 20) === ZIP64_EOCD_LOCATOR_SIG) {
    throw unsafe("zip64 archives are not supported; a .lm package stays below 4 GB");
  }
  const count = rd2(bytes, eocd + 10);
  const cdSize = rd4(bytes, eocd + 12);
  const cdOffset = rd4(bytes, eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw unsafe("zip64 archives are not supported; a .lm package stays below 4 GB");
  }
  if (cdOffset + cdSize > bytes.length) {
    throw unsafe("archive central directory is truncated");
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries = [];
  const seen = new Set();
  let at = cdOffset;
  for (let i = 0; i < count; i++) {
    if (at + CD_HEADER > bytes.length || rd4(bytes, at) !== CD_SIG) {
      throw unsafe("archive central directory is corrupt");
    }
    const nameLen = rd2(bytes, at + 28);
    const extraLen = rd2(bytes, at + 30);
    const commentLen = rd2(bytes, at + 32);
    const end = at + CD_HEADER + nameLen + extraLen + commentLen;
    if (end > bytes.length) {
      throw unsafe("archive central directory is truncated");
    }
    const name = decoder.decode(bytes.subarray(at + CD_HEADER, at + CD_HEADER + nameLen));
    assertSafeEntryName(name);
    const externalAttrs = rd4(bytes, at + 38);
    assertNotSymlink(name, externalAttrs);
    if (seen.has(name)) {
      throw unsafe(`archive lists the entry ${JSON.stringify(name)} twice`, name);
    }
    seen.add(name);
    entries.push({
      path: name,
      compressedSize: rd4(bytes, at + 20),
      size: rd4(bytes, at + 24),
      method: rd2(bytes, at + 10),
      crc32: rd4(bytes, at + 16),
      externalAttrs,
      offset: rd4(bytes, at + 42),
      directory: name.endsWith("/"),
    });
    at = end;
  }
  return entries;
}

/**
 * Entry metadata only — no inflation, no allocation of the payloads.
 * Directory entries are dropped; a .lm addresses files by full path.
 */
export function listArchive(bytes) {
  return centralDirectory(bytes)
    .filter((entry) => !entry.directory)
    .map(({ path: entryPath, size, compressedSize, method, crc32 }) => ({
      path: entryPath,
      size,
      compressedSize,
      method,
      crc32,
    }));
}

/**
 * Inflate a whole archive. Every name is proven safe before the first byte is inflated, so a
 * hostile archive never reaches a caller that is about to write to disk.
 * @returns {Map<string, Uint8Array>} in central-directory order
 */
export function readArchive(bytes) {
  const entries = centralDirectory(bytes);
  const wanted = new Set(entries.filter((entry) => !entry.directory).map((entry) => entry.path));

  let unzipped;
  try {
    unzipped = unzipSync(bytes, {
      filter: (file) => wanted.has(assertSafeEntryName(file.name)),
    });
  } catch (err) {
    if (err instanceof CheckError) throw err;
    throw unsafe(`archive could not be read: ${err?.message ?? err}`);
  }

  for (const name of Object.keys(unzipped)) {
    if (!wanted.has(name)) {
      throw unsafe(`archive entry ${JSON.stringify(name)} is not in the central directory`, name);
    }
  }

  const out = new Map();
  for (const entry of entries) {
    if (entry.directory) continue;
    const data = unzipped[entry.path];
    if (!data) {
      throw unsafe(`archive entry ${JSON.stringify(entry.path)} has no data`, entry.path);
    }
    out.set(entry.path, data);
  }
  return out;
}

function toBytes(data, name) {
  if (typeof data === "string") return strToU8(data);
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new CheckError(`archive entry ${JSON.stringify(name)} has no byte payload`, {
    path: name,
    hint: "Pass `data` as a Uint8Array or a string for every entry.",
  });
}

// UTF-8 byte order, not UTF-16 code-unit order: the ZIP stores the name as UTF-8, so that is the
// order a second implementation would reproduce.
function byName(a, b) {
  const x = strToU8(a.path);
  const y = strToU8(b.path);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    if (x[i] !== y[i]) return x[i] - y[i];
  }
  return x.length - y.length;
}

function dosDateTime(ms) {
  const d = new Date(Math.min(Math.max(ms, DOS_EPOCH_MS), DOS_MAX_MS));
  return (
    (((d.getUTCFullYear() - 1980) << 25) |
      ((d.getUTCMonth() + 1) << 21) |
      (d.getUTCDate() << 16) |
      (d.getUTCHours() << 11) |
      (d.getUTCMinutes() << 5) |
      (d.getUTCSeconds() >> 1)) >>>
    0
  );
}

function sourceDateEpochMs(env) {
  const raw = env?.SOURCE_DATE_EPOCH;
  if (raw == null || String(raw).trim() === "") return DOS_EPOCH_MS;
  const seconds = Number(String(raw).trim());
  return Number.isFinite(seconds) ? Math.trunc(seconds) * 1000 : DOS_EPOCH_MS;
}

// fflate derives the DOS timestamp from the *local* fields of the Date it is handed, so a fixed
// instant still encodes differently in another timezone. Stamp the headers afterwards instead.
function stampTimestamps(bytes, dos) {
  const eocd = findEocd(bytes);
  const count = rd2(bytes, eocd + 10);
  let at = rd4(bytes, eocd + 16);
  for (let i = 0; i < count; i++) {
    const localHeader = rd4(bytes, at + 42);
    if (localHeader + 14 > bytes.length) {
      throw unsafe("archive local header is truncated");
    }
    wr4(bytes, localHeader + 10, dos);
    wr4(bytes, at + 12, dos);
    at += CD_HEADER + rd2(bytes, at + 28) + rd2(bytes, at + 30) + rd2(bytes, at + 32);
  }
  return bytes;
}

/**
 * @param {Array<{ path: string, data: Uint8Array|string, mtime?: Date }>} entries
 * @param {{ deterministic?: boolean, env?: object }} [opts]
 * @returns {Uint8Array}
 *
 * Deterministic mode (FR-007, FR-024) fixes everything a second run could drift on: entry order
 * (UTF-8 byte order), timestamps (SOURCE_DATE_EPOCH or 1980-01-01), compression level, the OS
 * byte and the external attributes. No extra fields are written in either mode.
 */
export function writeArchive(entries, { deterministic = false, env = process.env } = {}) {
  if (!Array.isArray(entries)) {
    throw new CheckError("writeArchive expects an array of entries", {
      hint: "Pass `[{ path, data }]`.",
    });
  }

  const seen = new Set();
  const prepared = entries.map((entry) => {
    const name = assertSafeEntryName(entry?.path);
    if (name.endsWith("/")) {
      throw unsafe(`archive entry ${JSON.stringify(name)} is a directory`, name);
    }
    if (seen.has(name)) {
      throw unsafe(`archive entry ${JSON.stringify(name)} is listed twice`, name);
    }
    seen.add(name);
    return { path: name, data: toBytes(entry.data, name), mtime: entry.mtime };
  });

  if (deterministic) prepared.sort(byName);

  const zippable = Object.create(null);
  for (const entry of prepared) {
    const opts = { level: 6, os: 0, attrs: 0 };
    if (!deterministic && entry.mtime instanceof Date) opts.mtime = entry.mtime;
    zippable[entry.path] = [entry.data, opts];
  }

  const bytes = zipSync(zippable, { level: 6, os: 0, attrs: 0 });
  return deterministic ? stampTimestamps(bytes, dosDateTime(sourceDateEpochMs(env))) : bytes;
}

/** The checksum format `manifest.files` uses. */
export function sha256(bytes) {
  const data = typeof bytes === "string" ? strToU8(bytes) : bytes;
  return `sha256-${createHash("sha256").update(data).digest("base64")}`;
}
