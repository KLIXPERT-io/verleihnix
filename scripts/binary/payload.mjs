// The single binary's payload: the package exactly as npm would install it, packed into one
// brotli stream that the launcher (scripts/binary/launcher.cjs) unpacks with node:zlib alone.
//
//   stage()     what `npm pack` ships, plus `npm ci --omit=dev --omit=optional` beside it
//   prune()     drop what no code path can load: sourcemaps, typings, docs, tests, package-manager
//               litter, and the parts of pdfjs-dist the engine never imports
//   pack()      one buffer — a little-endian u32 with the byte length of a JSON index, the index
//               ({ files: [[path, mode, size], …] }), then every file's bytes in index order
//   compress()  brotli; the launcher decompresses it once per version
//
// The optional @napi-rs/canvas is left out on purpose. It is the pdfjs rasteriser behind
// `vx lm preview --renderer pdfjs`, it is a native addon tied to one platform and one libc, and it
// is a third of the dependency tree; poppler's pdftoppm, which preview prefers anyway, is in every
// image that runs vx. Leaving it out also keeps the payload free of native code, so one payload
// serves every target.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

/** pdfjs-dist is a third of what remains. The engine imports the legacy build and nothing else. */
const PDFJS_KEEP = new Set(["package.json", "LICENSE", "legacy/build/pdf.mjs", "legacy/build/pdf.worker.mjs"]);
const PDFJS_KEEP_DIRS = ["standard_fonts/"];

/** Directories a package root may carry that nothing imports. */
const DROP_DIRS = new Set(["test", "tests", "__tests__", "benchmark", "bench", "example", "examples"]);

/** Sourcemaps and TypeScript: Node never loads either from node_modules. */
const DROP_FILE = /\.(?:map|ts|mts|cts)$/;

/** Prose, except the notices a redistributed package must keep. */
const DOC_FILE = /\.(?:md|markdown)$/i;
const NOTICE = /^(?:licen[cs]e|notice|copying|authors)/i;

/**
 * Run npm — the npm that runs this script when there is one, so `npm run build:binary` stages with
 * the same npm that installed the repo.
 */
function npm(args, { cwd }) {
  const cli = process.env.npm_execpath;
  const [command, argv] = cli && /\.c?js$/.test(cli) ? [process.execPath, [cli, ...args]] : ["npm", args];
  const result = spawnSync(command, argv, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`cannot run npm: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`npm ${args[0]} failed (exit ${result.status}):\n${`${result.stderr}${result.stdout}`.trim()}`);
  }
  return result.stdout;
}

/**
 * Lay the package out in `dir` as an install would: the files `npm pack` lists, then the
 * production dependencies from the lockfile. The lockfile is what makes this reproducible; it is
 * copied in for the install and removed again, because an install does not ship it either.
 * @returns {{ packed: number }} how many files came from the package itself
 */
export function stage({ repoRoot, dir }) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  const [listing] = JSON.parse(npm(["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: repoRoot }));
  for (const { path: rel } of listing.files) {
    const to = path.join(dir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, rel), to);
  }

  fs.copyFileSync(path.join(repoRoot, "package-lock.json"), path.join(dir, "package-lock.json"));
  npm(
    ["ci", "--omit=dev", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", "--loglevel=error"],
    { cwd: dir },
  );
  fs.rmSync(path.join(dir, "package-lock.json"));
  return { packed: listing.files.length };
}

/**
 * Remove what no code path loads, from node_modules only — the package's own files are shipped as
 * `npm pack` lists them. The end-to-end smoke (`npm run test:binary`) is the judge of "no code path":
 * it builds, verifies and rasterises a ten-page document from the pruned tree.
 * @returns {{ files: number, bytes: number }} what was removed
 */
export function prune(dir) {
  const removed = { files: 0, bytes: 0 };
  const drop = (abs) => {
    const { files, bytes } = measure(abs);
    removed.files += files;
    removed.bytes += bytes;
    fs.rmSync(abs, { recursive: true, force: true });
  };

  const walk = (abs, segments) => {
    const packageRoot = isPackageRoot(segments);
    for (const item of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = path.join(abs, item.name);
      if (item.isDirectory()) {
        // `.bin` (symlinks), `.github`, a vendored `.yarn` release: tooling, never code.
        if (item.name.startsWith(".") || (packageRoot && DROP_DIRS.has(item.name))) drop(child);
        else walk(child, [...segments, item.name]);
        continue;
      }
      const doc = DOC_FILE.test(item.name) && !NOTICE.test(item.name);
      if (item.name.startsWith(".") || DROP_FILE.test(item.name) || doc) drop(child);
    }
  };

  const modules = path.join(dir, "node_modules");
  walk(modules, ["node_modules"]);

  const pdfjs = path.join(modules, "pdfjs-dist");
  for (const rel of listFiles(pdfjs, { strict: false })) {
    if (PDFJS_KEEP.has(rel) || PDFJS_KEEP_DIRS.some((keep) => rel.startsWith(keep))) continue;
    drop(path.join(pdfjs, rel));
  }
  removeEmptyDirs(pdfjs);
  return removed;
}

// node_modules/<name> and node_modules/@scope/<name>, at any depth of nesting.
function isPackageRoot(segments) {
  const n = segments.length;
  if (n >= 2 && segments[n - 2] === "node_modules" && !segments[n - 1].startsWith("@")) return true;
  return n >= 3 && segments[n - 3] === "node_modules" && segments[n - 2].startsWith("@");
}

function measure(abs) {
  const info = fs.lstatSync(abs);
  if (!info.isDirectory()) return { files: 1, bytes: info.size };
  let files = 0;
  let bytes = 0;
  for (const name of fs.readdirSync(abs)) {
    const sub = measure(path.join(abs, name));
    files += sub.files;
    bytes += sub.bytes;
  }
  return { files, bytes };
}

function removeEmptyDirs(abs) {
  for (const item of fs.readdirSync(abs, { withFileTypes: true })) {
    if (item.isDirectory()) removeEmptyDirs(path.join(abs, item.name));
  }
  if (fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
}

/**
 * Every regular file under `root` as a sorted POSIX path. Strictly, anything else is an error: a
 * symlink would unpack as a copy or not at all, and a native addon (`.node`) would tie the payload
 * to the platform it was staged on.
 */
export function listFiles(root, { strict = true } = {}) {
  const out = [];
  const walk = (abs, prefix) => {
    for (const item of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) walk(path.join(abs, item.name), rel);
      else if (item.isFile()) {
        if (strict && item.name.endsWith(".node")) {
          throw new Error(`${rel} is a native addon; the payload must be platform-free (see the note on @napi-rs/canvas)`);
        }
        out.push(rel);
      } else if (strict) throw new Error(`${rel} is neither a file nor a directory; the payload carries files only`);
    }
  };
  walk(root, "");
  return out.sort();
}

/**
 * The staged tree as one buffer, in the format the launcher reads. Modes are normalised the way
 * `npm pack` normalises them, so the bytes depend on the tree and not on the builder's umask.
 * @returns {{ archive: Buffer, files: number, unpacked: number }}
 */
export function pack(dir) {
  const files = listFiles(dir);
  const entries = [];
  const chunks = [];
  let unpacked = 0;
  for (const rel of files) {
    const abs = path.join(dir, rel);
    const data = fs.readFileSync(abs);
    const mode = fs.statSync(abs).mode & 0o111 ? 0o755 : 0o644;
    entries.push([rel, mode, data.length]);
    chunks.push(data);
    unpacked += data.length;
  }
  const index = Buffer.from(JSON.stringify({ files: entries }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(index.length);
  return { archive: Buffer.concat([length, index, ...chunks]), files: files.length, unpacked };
}

/**
 * Brotli at quality 9 with the largest standard window. Quality 11 saves another half megabyte for
 * nine times the build time, beside a Node runtime of 120 MB; unpacking costs the same either way.
 */
export function compress(archive) {
  return zlib.brotliCompressSync(archive, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
      [zlib.constants.BROTLI_PARAM_LGWIN]: zlib.constants.BROTLI_MAX_WINDOW_BITS,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: archive.length,
    },
  });
}
