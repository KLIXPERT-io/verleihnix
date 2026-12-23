#!/usr/bin/env node
// `npm run build:binary` — vx as one self-contained executable, for a sandbox that downloads a
// single file pinned by its sha256 instead of running `npm install`.
//
//   npm run build:binary                                   dist/bin/vx-<version>-<this platform>
//   npm run build:binary -- --target linux-arm64           a cross build
//   npm run build:binary -- --target linux-x64,linux-arm64 --out <dir>
//
// The binary is a Node single executable application whose only script is
// scripts/binary/launcher.cjs and whose payload is the installed package
// (scripts/binary/payload.mjs). The launcher unpacks the payload into a cache directory once per
// version and runs the engine from there. Beside every binary goes `<binary>.sha256`, in the
// format `sha256sum -c` reads.
//
// The runtime inside the binary is the Node running this script, because a single-executable
// blob only works in the Node version that produced it. For this machine's own platform that is
// process.execPath, when it is a self-contained build; for any other target it is the official
// build of the same version, downloaded from nodejs.org and checked against SHASUMS256.txt.
// Snapshot and code cache stay off, which is what lets one blob serve every target.
//
// macOS is not built here: a Mach-O binary must be re-signed after injection, and only a Mac can
// sign it. Build it on a Mac, following Node's single-executable-applications guide.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { officialNode } from "./binary/node-dist.mjs";
import { compress, pack, prune, stage } from "./binary/payload.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const WORK = path.join(REPO, "dist", "binary-build");
const LAUNCHER = fileURLToPath(new URL("./binary/launcher.cjs", import.meta.url));

/** The resource name and fuse Node's single-executable support looks for (Node 24). */
const RESOURCE = "NODE_SEA_BLOB";
const FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

const TARGETS = ["linux-x64", "linux-arm64"];

const USAGE = `usage: node scripts/build-binary.mjs [--target <platform-arch>[,…]] [--out <dir>]

  --target  ${TARGETS.join(", ")} (default: this machine's, ${process.platform}-${process.arch})
  --out     where the binaries go (default: dist/bin)`;

const log = (line) => process.stderr.write(`${line}\n`);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function targetsFrom(value) {
  const targets = (value ?? `${process.platform}-${process.arch}`).split(",").map((t) => t.trim()).filter(Boolean);
  for (const target of targets) {
    if (TARGETS.includes(target)) continue;
    if (target.startsWith("darwin-")) {
      throw new Error(`${target} is not built here: a macOS binary has to be re-signed after injection, and only a Mac can sign it. Build it on a Mac.`);
    }
    throw new Error(`unknown target ${JSON.stringify(target)}; this script builds ${TARGETS.join(" and ")}`);
  }
  return [...new Set(targets)];
}

/**
 * This machine's own Node, when it can be the runtime of a binary that runs elsewhere: an
 * official-style build of the target platform, linking no shared libnode, OpenSSL or ICU of the
 * distribution it was installed from.
 */
function hostNode(target) {
  if (`${process.platform}-${process.arch}` !== target || process.release?.name !== "node") return null;
  const variables = process.config?.variables ?? {};
  const shared = Object.keys(variables).some((key) => key.startsWith("node_shared") && variables[key] === true);
  return shared ? null : process.execPath;
}

function postjectCli() {
  try {
    return createRequire(import.meta.url).resolve("postject/dist/cli.js");
  } catch {
    throw new Error("postject is not installed; run `npm install` (it is a devDependency) and build again");
  }
}

function run(command, args, what, { cwd } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`${what}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${what} failed (exit ${result.status}):\n${`${result.stderr}${result.stdout}`.trim()}`);
  return result;
}

/** Stage, prune, pack and compress the payload, and describe it in the meta asset. */
function buildPayload(pkg) {
  const stageDir = path.join(WORK, "stage");
  log(`staging ${pkg.name} ${pkg.version} (npm pack + production dependencies, without @napi-rs/canvas)`);
  const { packed } = stage({ repoRoot: REPO, dir: stageDir });
  const removed = prune(stageDir);
  log(`pruned ${removed.files} files (${megabytes(removed.bytes)}) no code path loads`);

  const entry = path.posix.normalize(String(pkg.bin?.vx ?? "bin/vx.mjs")).replace(/^\.\//, "");
  if (!fs.existsSync(path.join(stageDir, entry))) throw new Error(`the staged package has no ${entry}`);

  const { archive, files, unpacked } = pack(stageDir);
  log(`packing ${files} files (${packed} from the package), ${megabytes(unpacked)}`);
  const payload = compress(archive);
  fs.rmSync(stageDir, { recursive: true, force: true });

  const meta = {
    name: pkg.name,
    version: pkg.version,
    node: process.versions.node,
    entry,
    payload: { sha256: sha256(payload), bytes: payload.length, unpacked, files },
  };
  log(`payload ${megabytes(payload.length)} compressed, ${megabytes(unpacked)} unpacked, sha256 ${meta.payload.sha256}`);
  return { payload, meta };
}

/** The preparation blob: the launcher plus two assets, made by the Node that will run it. */
function buildBlob({ payload, meta }) {
  const files = {
    payload: path.join(WORK, "vx-payload.br"),
    meta: path.join(WORK, "vx-meta.json"),
    config: path.join(WORK, "sea-config.json"),
    blob: path.join(WORK, "sea-prep.blob"),
  };
  fs.writeFileSync(files.payload, payload);
  fs.writeFileSync(files.meta, `${JSON.stringify(meta, null, 2)}\n`);
  const config = {
    // Relative, and resolved against the repository by running from there: the blob records this
    // path, and an absolute one would make the bytes depend on where the checkout lives.
    main: path.relative(REPO, LAUNCHER).split(path.sep).join("/"),
    output: files.blob,
    // --json promises one document on stdout, and the warning is noise on stderr too.
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets: { "vx-meta.json": files.meta, "vx-payload.br": files.payload },
  };
  fs.writeFileSync(files.config, `${JSON.stringify(config, null, 2)}\n`);
  run(process.execPath, ["--experimental-sea-config", files.config], "generating the single-executable blob", { cwd: REPO });
  return files.blob;
}

async function buildTarget(target, { blob, outDir, version }) {
  const base = hostNode(target)
    ?? (await officialNode({ version: process.versions.node, target, cacheDir: path.join(WORK, "node"), log }));
  const file = path.join(outDir, `vx-${version}-${target}`);
  const partial = `${file}.tmp-${process.pid}`;
  fs.mkdirSync(outDir, { recursive: true });
  try {
    fs.copyFileSync(base, partial);
    fs.chmodSync(partial, 0o755);
    // postject prints LIEF's notes about the ELF it rewrites; they are shown only on failure.
    run(process.execPath, [postjectCli(), partial, RESOURCE, blob, "--sentinel-fuse", FUSE], `injecting into ${path.basename(base)}`);
    fs.renameSync(partial, file);
  } finally {
    fs.rmSync(partial, { force: true });
  }
  const bytes = fs.readFileSync(file);
  const digest = sha256(bytes);
  fs.writeFileSync(`${file}.sha256`, `${digest}  ${path.basename(file)}\n`);
  return { target, file, digest, size: bytes.length, base };
}

/** The binary for this machine must unpack and answer before it is called built. */
function selfCheck(file, version) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "vx-binary-check-"));
  try {
    const result = spawnSync(file, ["--version"], { encoding: "utf8", env: { ...process.env, VX_CACHE_DIR: cache } });
    if (result.status !== 0 || result.stdout !== `${version}\n`) {
      throw new Error(`${path.basename(file)} --version answered ${JSON.stringify(result.stdout)} (exit ${result.status}):\n${result.stderr}`.trim());
    }
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: { target: { type: "string" }, out: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    log(USAGE);
    return;
  }
  const targets = targetsFrom(values.target);
  const outDir = path.resolve(values.out ?? path.join(REPO, "dist", "bin"));
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));

  fs.mkdirSync(WORK, { recursive: true });
  const blob = buildBlob(buildPayload(pkg));

  for (const target of targets) {
    const built = await buildTarget(target, { blob, outDir, version: pkg.version });
    const native = `${process.platform}-${process.arch}` === target;
    if (native) selfCheck(built.file, pkg.version);
    log(`built ${path.relative(process.cwd(), built.file) || built.file}  ${megabytes(built.size)}  (node ${process.versions.node} from ${built.base === process.execPath ? "this machine" : "nodejs.org"}${native ? ", self-check passed" : ""})`);
    log(`      sha256 ${built.digest}`);
  }
}

main().catch((err) => {
  log(`error  build:binary: ${err?.message ?? err}`);
  if (err?.stack && process.env.VX_DEBUG) log(err.stack);
  process.exitCode = 1;
});
