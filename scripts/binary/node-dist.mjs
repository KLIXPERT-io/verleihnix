// The Node a cross-built binary is made of: the official build for the target, downloaded from
// nodejs.org and checked against the release's SHASUMS256.txt before anything is taken out of it.
// The version is always the one running the build, because a single-executable blob only works
// in the Node version that produced it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const DIST = "https://nodejs.org/dist";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * The `node` executable of `node-v<version>-<target>`, cached under `cacheDir` once verified.
 * @param {{ version: string, target: string, cacheDir: string, log?: (line: string) => void }} options
 * @returns {Promise<string>} the path of the executable
 */
export async function officialNode({ version, target, cacheDir, log = () => {} }) {
  const name = `node-v${version}-${target}`;
  const tarball = `${name}.tar.gz`;
  const binary = path.join(cacheDir, `${name}-node`);
  // Only a verified executable is ever written here, and it is renamed into place whole.
  if (fs.existsSync(binary)) return binary;

  const sums = (await download(`${DIST}/v${version}/SHASUMS256.txt`)).toString("utf8");
  const expected = sums
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find(([, file]) => file === tarball)?.[0];
  if (!expected) throw new Error(`SHASUMS256.txt of Node v${version} lists no ${tarball}`);

  log(`downloading ${DIST}/v${version}/${tarball}`);
  const archive = await download(`${DIST}/v${version}/${tarball}`);
  const actual = sha256(archive);
  if (actual !== expected) throw new Error(`${tarball} does not match SHASUMS256.txt (got ${actual}, expected ${expected})`);
  log(`verified ${tarball} (sha256 ${actual})`);

  const member = `${name}/bin/node`;
  const executable = readTarMember(zlib.gunzipSync(archive), member);
  if (!executable) throw new Error(`${tarball} has no ${member}`);

  fs.mkdirSync(cacheDir, { recursive: true });
  const partial = `${binary}.tmp-${process.pid}`;
  fs.writeFileSync(partial, executable, { mode: 0o755 });
  fs.renameSync(partial, binary);
  return binary;
}

async function download(url) {
  let response;
  try {
    response = await fetch(url);
  } catch (cause) {
    throw new Error(`cannot download ${url}: ${cause?.cause?.message ?? cause.message}`);
  }
  if (!response.ok) throw new Error(`cannot download ${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * One regular file out of a tar archive. Just enough of the format for nodejs.org's tarballs:
 * 512-byte headers with octal sizes, the ustar prefix field, and the GNU (`L`) and pax (`x`)
 * records that carry a name too long for the header.
 */
function readTarMember(tar, wanted) {
  let offset = 0;
  let longName = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header[0] === 0) break;
    const size = Number.parseInt(field(header, 124, 12).trim() || "0", 8);
    const type = header[156];
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;

    if (type === 0x4c) {
      longName = field(body, 0, body.length);
      continue;
    }
    if (type === 0x78) {
      longName = paxPath(body) ?? longName;
      continue;
    }
    const prefix = field(header, 345, 155);
    const short = field(header, 0, 100);
    const name = longName ?? (prefix ? `${prefix}/${short}` : short);
    longName = null;
    // "0" and NUL are both a regular file.
    if (name === wanted && (type === 0x30 || type === 0)) return Buffer.from(body);
  }
  return null;
}

function field(bytes, at, length) {
  const slice = bytes.subarray(at, at + length);
  const end = slice.indexOf(0);
  return slice.toString("utf8", 0, end < 0 ? slice.length : end);
}

// A pax record is "<length> <key>=<value>\n".
function paxPath(body) {
  for (const record of body.toString("utf8").split("\n")) {
    const match = /^\d+ path=(.*)$/.exec(record);
    if (match) return match[1];
  }
  return null;
}
