// The single binary's injected main script. Node runs it in place of a main module and hands
// it a `require` that reaches builtins and nothing else, so it carries no dependency and does
// one job: put the engine on disk once, then run it from there.
//
// The engine cannot run from inside the executable. The build's resolve hook gives a template
// the engine's own react and @react-pdf/renderer through `import.meta.resolve`, schema files and
// the render child are found beside the modules that use them, and every document renders in a
// fresh process. All of that needs a real tree of files, and this script's job is to make one:
//
//   1. The payload is the installed package — what `npm pack` ships plus its production
//      node_modules — packed into one brotli asset by scripts/binary/payload.mjs.
//   2. It is unpacked once per version into a private cache directory: into a staging directory
//      first, then renamed into place, so nobody ever sees half a tree.
//   3. Every later start costs a stat and a small read before the engine is imported.
//
// Nothing here writes to stdout. Under --json stdout belongs to the one document the engine
// prints, and a launcher that cannot start says so on stderr with exit code 3.
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { createHash, randomBytes } = require("node:crypto");
const { pathToFileURL } = require("node:url");
const sea = require("node:sea");

const META_ASSET = "vx-meta.json";
const PAYLOAD_ASSET = "vx-payload.br";
const MARKER = ".vx-ok";
const EXIT_ENV = 3;

/** A staging directory this old, whose process is gone, was abandoned by a killed start. */
const STALE_MS = 10 * 60 * 1000;

const MOVE_HINT = "Set VX_CACHE_DIR to a directory you own, and run vx again.";

class LaunchError extends Error {
  constructor(message, hint) {
    super(message);
    this.hint = hint ?? null;
  }
}

const uid = () => (typeof process.getuid === "function" ? process.getuid() : null);

// ==========================================================================
// the cache directory
// ==========================================================================

/**
 * Where unpacked versions live. `$VX_CACHE_DIR` is a decision and is never second-guessed: if it
 * cannot be used, that is the error. The defaults are a preference order — XDG, then ~/.cache,
 * then the temp directory — because a sandbox's home is often missing or read-only.
 */
function cacheBase() {
  const explicit = process.env.VX_CACHE_DIR;
  if (explicit) {
    const dir = path.resolve(explicit);
    // The render children inherit this environment and must land on the same tree whatever
    // their working directory is, so a relative value is handed down resolved.
    process.env.VX_CACHE_DIR = dir;
    return claim(dir, { follow: true });
  }
  const refused = [];
  for (const dir of defaultBases()) {
    try {
      return claim(dir, { follow: false });
    } catch (err) {
      refused.push(err.message);
    }
  }
  throw new LaunchError(`has nowhere to unpack itself: ${refused.join("; ")}`, MOVE_HINT);
}

function defaultBases() {
  const bases = [];
  const xdg = process.env.XDG_CACHE_HOME;
  // The XDG spec says a relative value is invalid and must be ignored.
  if (xdg && path.isAbsolute(xdg)) bases.push(path.join(xdg, "verleihnix"));
  let home = null;
  try {
    home = os.homedir();
  } catch {
    // no passwd entry and no $HOME: the temp directory below still works
  }
  if (home && path.isAbsolute(home)) bases.push(path.join(home, ".cache", "verleihnix"));
  bases.push(path.join(os.tmpdir(), `verleihnix-${uid() ?? "user"}`));
  return bases;
}

/**
 * Create the directory or adopt it, but only if it is ours: a directory someone else owns is one
 * where they can swap files in after we unpacked them. A default location must not be a symlink
 * (in the shared temp directory that is how a squatter would point us at their tree); a path the
 * user named explicitly is followed.
 */
function claim(dir, { follow }) {
  try {
    makeDirs(dir);
  } catch (cause) {
    throw new LaunchError(`cannot create ${dir} (${cause.code ?? cause.message})`, MOVE_HINT);
  }
  const target = follow ? fs.realpathSync(dir) : dir;
  const info = fs.lstatSync(target);
  if (!info.isDirectory()) {
    throw new LaunchError(`will not use ${dir}: it is not a directory`, MOVE_HINT);
  }
  const me = uid();
  if (me !== null && info.uid !== me) {
    throw new LaunchError(`will not use ${dir}: it belongs to uid ${info.uid}, not to this user (uid ${me})`, MOVE_HINT);
  }
  // Ours, but a loose umask left it open to others; ours to tighten, not to abandon.
  if ((info.mode & 0o077) !== 0) fs.chmodSync(target, 0o700);
  return target;
}

/**
 * `mkdir -p`, one component at a time from the nearest ancestor that exists. Not
 * `fs.mkdirSync(dir, { recursive: true })`: on Node 24 that spins forever when mkdir answers
 * ENOENT under a parent that exists, which is what /proc does for a $HOME such as
 * /proc/nonexistent — and a launcher that hangs is worse than one that falls back.
 */
function makeDirs(dir) {
  const missing = [];
  for (let current = dir; !fs.existsSync(current); current = path.dirname(current)) {
    missing.push(current);
    if (path.dirname(current) === current) break;
  }
  for (const each of missing.reverse()) {
    try {
      fs.mkdirSync(each, { mode: 0o700 });
    } catch (err) {
      // a concurrent start made it first
      if (err.code !== "EEXIST") throw err;
    }
  }
}

// ==========================================================================
// the unpacked tree
// ==========================================================================

/**
 * True when this version is already unpacked. The rename that publishes a tree is atomic and the
 * marker is written before it, so a tree without a valid marker was not made by us; it is
 * reported rather than deleted, because a running vx may be reading it.
 */
function isReady(root, meta) {
  let info;
  try {
    info = fs.lstatSync(root);
  } catch {
    return false;
  }
  const me = uid();
  if (!info.isDirectory() || (me !== null && info.uid !== me)) {
    throw new LaunchError(`will not use ${root}: it is not a directory this user owns`, `Remove ${root}, or set VX_CACHE_DIR to a directory you own.`);
  }
  let marker = null;
  try {
    marker = JSON.parse(fs.readFileSync(path.join(root, MARKER), "utf8"));
  } catch {
    // no marker, or not ours: judged below
  }
  if (marker?.sha256 === meta.payload.sha256 && fs.existsSync(path.join(root, meta.entry))) return true;
  throw new LaunchError(`found an incomplete engine at ${root}`, `Delete ${root} and run vx again; it is unpacked afresh.`);
}

/**
 * Unpack the payload beside `root` and rename it into place. Two cold starts racing each other
 * both unpack; the first rename wins and the loser, whose rename fails on the existing tree,
 * uses the winner's — the same race src/pkg/load.mjs settles for its package cache.
 */
function unpack(base, root, meta) {
  sweep(base);

  // A view of the asset where it sits in the executable, not a copy; it is only ever read.
  const packed = Buffer.from(sea.getRawAsset(PAYLOAD_ASSET));
  if (createHash("sha256").update(packed).digest("hex") !== meta.payload.sha256) {
    throw new LaunchError("is damaged: its payload does not match the checksum it was built with", "Download the binary again and compare its sha256 with the published one.");
  }
  const raw = zlib.brotliDecompressSync(packed);

  // The format scripts/binary/payload.mjs writes: a little-endian u32 with the byte length of a
  // JSON index, the index — [path, mode, size] per file — and then every file's bytes in index
  // order.
  const indexLength = raw.readUInt32LE(0);
  const index = JSON.parse(raw.toString("utf8", 4, 4 + indexLength));
  let offset = 4 + indexLength;

  const staging = path.join(base, `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    const made = new Set([staging]);
    for (const [rel, mode, size] of index.files) {
      const target = inside(staging, rel);
      const dir = path.dirname(target);
      if (!made.has(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        made.add(dir);
      }
      // The packaged modes, as npm would install them: `vx lm template new` copies files out of
      // this tree, and the copies must not inherit anything stricter or looser.
      fs.writeFileSync(target, raw.subarray(offset, offset + size), { mode });
      offset += size;
    }
    if (offset !== raw.length) throw new LaunchError("is damaged: its payload index does not match its data", "Download the binary again.");
    fs.writeFileSync(
      path.join(staging, MARKER),
      `${JSON.stringify({ name: meta.name, version: meta.version, sha256: meta.payload.sha256, files: index.files.length, at: new Date().toISOString() })}\n`,
      { mode: 0o600 },
    );
    fs.renameSync(staging, root);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    if ((err.code === "EEXIST" || err.code === "ENOTEMPTY" || err.code === "EPERM") && isReady(root, meta)) return;
    throw err;
  }
}

// The index is built by our own build from our own tree, so this never fires on a real binary.
// It is here because a path that leaves the staging directory is the one mistake an unpacker
// must not make, whoever made the index.
function inside(staging, rel) {
  const target = path.resolve(staging, rel);
  if (typeof rel !== "string" || rel === "" || path.isAbsolute(rel) || !target.startsWith(staging + path.sep)) {
    throw new LaunchError(`is damaged: its payload names an unsafe path ${JSON.stringify(rel)}`, "Download the binary again.");
  }
  return target;
}

/** A start that was killed mid-unpack leaves its staging directory behind; clear the old ones. */
function sweep(base) {
  let names;
  try {
    names = fs.readdirSync(base);
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^\.tmp-(\d+)-[0-9a-f]+$/.exec(name);
    if (!match || isAlive(Number(match[1]))) continue;
    const dir = path.join(base, name);
    try {
      // The age guard covers a process in another PID namespace sharing the same cache.
      if (Date.now() - fs.lstatSync(dir).mtimeMs < STALE_MS) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // someone else is clearing it, or it is not ours to clear; neither stops this start
    }
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// ==========================================================================
// what to run
// ==========================================================================

/**
 * The build starts one render process per document with `spawn(process.execPath, [CHILD, …])`
 * (src/build/index.mjs). Under the binary, process.execPath is this executable, so a first
 * argument that is an absolute path to a script inside the unpacked tree is that child asking to
 * run, and it runs exactly as `node <script> …` would. Anything else is a vx command line. A
 * script outside the tree is never run: the binary is vx, not a Node that runs what it is given.
 */
function route(root, meta) {
  // A single executable sees [execPath, argv0, ...user arguments]; the engine expects what
  // `node <entry> ...` gives it, [execPath, entry, ...arguments].
  const script = innerScript(root, process.argv[2]);
  if (script) {
    process.argv.splice(1, 2, script);
    return script;
  }
  const entry = path.join(root, meta.entry);
  process.argv.splice(1, 1, entry);
  return entry;
}

function innerScript(root, candidate) {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate) || !/\.[cm]?js$/.test(candidate)) return null;
  try {
    const real = fs.realpathSync(candidate);
    const tree = fs.realpathSync(root);
    return real.startsWith(tree + path.sep) && fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

// ==========================================================================
// main
// ==========================================================================

function fail(err, prefix) {
  const known = err instanceof LaunchError;
  process.stderr.write(`error  verleihnix ${known ? err.message : `${prefix}: ${err?.message ?? err}`}\n`);
  if (known && err.hint) process.stderr.write(`       hint: ${err.hint}\n`);
  if (err?.stack && process.env.VX_DEBUG) process.stderr.write(`${err.stack}\n`);
}

let entry = null;
try {
  const meta = JSON.parse(sea.getAsset(META_ASSET, "utf8"));
  const base = cacheBase();
  const root = path.join(base, `${meta.version}-${meta.payload.sha256.slice(0, 12)}`);
  if (!isReady(root, meta)) unpack(base, root, meta);
  entry = route(root, meta);
} catch (err) {
  fail(err, "cannot unpack itself");
  process.exitCode = EXIT_ENV;
}

if (entry) {
  import(pathToFileURL(entry).href).catch((err) => {
    fail(err, "failed to start");
    process.exitCode = 1;
  });
}
