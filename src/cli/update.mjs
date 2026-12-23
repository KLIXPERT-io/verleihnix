// `vx update` — the newest release of the single binary, put where this one runs from.
//
// Besides `vx lm review` this is the only command that reaches the network, and it does so only
// when someone types it: no other command looks for a newer version, because a vx that changed
// between two builds could change the PDF. Everything that can refuse does so before the running
// file is touched. The download goes beside it, has to match the release's published sha256 and has
// to answer `--version` on this machine; then one rename swaps it in. The old file stays intact
// until that rename, so an update that fails or is interrupted leaves the vx that was there.
//
// The releases are public, so the requests carry no login. GitHub limits anonymous requests per
// address, and an office or a CI runner shares one; only when that limit is hit does vx ask again
// with the user's own token ($GH_TOKEN, $GITHUB_TOKEN, or the one `gh` holds). The token is sent to
// api.github.com and nowhere else: a download is answered with a redirect to a signed URL on another
// host, and fetch drops the Authorization header when a redirect leaves the origin.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import semver from "semver";

import { EXIT, EnvError, UsageError } from "../core/errors.mjs";
import { engineVersion } from "./help.mjs";

const run = promisify(execFile);

const REPO = "KLIXPERT-io/verleihnix";
const API = `https://api.github.com/repos/${REPO}`;
const RELEASES = `https://github.com/${REPO}/releases`;
const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** For the small answers. A download has no limit of its own: 125 MB on a slow line is not a fault. */
const ANSWER_MS = 30_000;
/** The first start of a version unpacks its engine, which a cold disk can make slow. */
const START_MS = 120_000;

const UNCHANGED = "this vx is unchanged";

/** How GitHub says that an address or a token has asked too often. */
const LIMITED = new Set([403, 429]);

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

// ==========================================================================
// GitHub
// ==========================================================================

async function githubToken(env) {
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) {
    const value = env[name]?.trim();
    if (value) return { value, from: `$${name}` };
  }
  try {
    const { stdout } = await run("gh", ["auth", "token", "--hostname", "github.com"], { env, timeout: 10_000 });
    const value = stdout.trim();
    if (value) return { value, from: "gh" };
  } catch {
    // no gh, or nobody logged in: the refusal stands, and refused() names the way out
  }
  return null;
}

function unreachable(cause, signal) {
  if (signal?.aborted) return new EnvError(`interrupted; ${UNCHANGED}`, { cause });
  return new EnvError(`cannot reach GitHub (${cause?.cause?.code ?? cause?.message ?? cause}); ${UNCHANGED}`, {
    hint: "vx update needs api.github.com and the host it redirects downloads to. Every other command works offline.",
    cause,
  });
}

function refused(status, { token, what }) {
  if (status === 401) {
    return new EnvError(`GitHub does not accept the token from ${token?.from ?? "this machine"}`, {
      hint: "Run `gh auth login`, or set GH_TOKEN to a valid token.",
    });
  }
  if (status === 404) return new EnvError(`GitHub has no ${what}`, { hint: `See ${RELEASES}.` });
  if (LIMITED.has(status)) {
    return new EnvError(`GitHub takes no more requests from ${token ? `the token in ${token.from}` : "this address"} for now (${status})`, {
      hint: token ? "Try again in an hour." : "Try again in an hour, or log in to raise the limit: `gh auth login`, or a token in GH_TOKEN.",
    });
  }
  return new EnvError(`GitHub answered ${status} for ${what}`, { hint: "Try again in a few minutes." });
}

/** One GET below the repository's API root. Only a 2xx answer comes back. */
async function github(source, route, options) {
  const { what, accept = "application/vnd.github+json", signal } = options;
  const { token } = source;
  let response;
  try {
    response = await source.fetch(`${API}${route}`, {
      headers: {
        accept,
        "user-agent": "verleihnix",
        "x-github-api-version": "2022-11-28",
        ...(token ? { authorization: `Bearer ${token.value}` } : {}),
      },
      signal,
    });
  } catch (cause) {
    throw unreachable(cause, source.signal);
  }
  if (response.ok) return response;
  await response.body?.cancel().catch(() => {});
  if (LIMITED.has(response.status) && !token) {
    source.token = await githubToken(source.env);
    if (source.token) return github(source, route, options);
  }
  throw refused(response.status, { token, what });
}

/** An answer small enough to hold, under one time limit from request to last byte. */
async function answer(source, route, options, read) {
  const signal = AbortSignal.any([source.signal, AbortSignal.timeout(ANSWER_MS)]);
  const response = await github(source, route, { ...options, signal });
  try {
    return await read(response);
  } catch (cause) {
    throw unreachable(cause, source.signal);
  }
}

/** The release to install: the one named, else the newest that is neither a draft nor a pre-release. */
async function findRelease(source, wanted) {
  const route = wanted ? `/releases/tags/v${wanted}` : "/releases/latest";
  const release = await answer(source, route, { what: wanted ? `release v${wanted}` : "release" }, (r) => r.json());
  const version = semver.valid(String(release?.tag_name ?? "").replace(/^v/, ""));
  if (!version) throw new EnvError(`the release tagged "${release?.tag_name}" has no version in its name`, { hint: `See ${RELEASES}.` });
  return { version, url: release.html_url ?? RELEASES, assets: Array.isArray(release.assets) ? release.assets : [] };
}

/** The binary for this platform and the checksum published beside it. */
function pickAssets(release, target) {
  const name = `vx-${release.version}-${target}`;
  const find = (wanted) => release.assets.find((asset) => asset?.name === wanted && asset.state !== "starter");
  const binary = find(name);
  if (!binary) {
    const built = release.assets.map((asset) => String(asset?.name)).filter((n) => !n.endsWith(".sha256"));
    throw new EnvError(`vx ${release.version} has no binary for ${target}`, {
      hint: built.length > 0 ? `It was built for: ${built.join(", ")}.` : `Its release has no binaries yet; see ${release.url}.`,
    });
  }
  const checksum = find(`${name}.sha256`);
  if (!checksum) {
    throw new EnvError(`vx ${release.version} was published without a checksum for ${target}, so it is not installed`, {
      hint: `The release needs ${name}.sha256; see ${release.url}.`,
    });
  }
  return { name, binary, checksum };
}

const assetRoute = (asset) => `/releases/assets/${Number(asset.id)}`;
const BYTES = "application/octet-stream";

async function publishedDigest(source, { name, checksum }) {
  const text = await answer(source, assetRoute(checksum), { what: checksum.name, accept: BYTES }, (r) => r.text());
  // `<sha256>  <file>`, as sha256sum writes it; the name guards against a checksum of another file.
  const [, digest, file] = /^([0-9a-f]{64}) [ *](\S+)\s*$/.exec(text) ?? [];
  if (file !== name) throw new EnvError(`${checksum.name} is not a sha256 of ${name}; ${UNCHANGED}`, { hint: `See ${RELEASES}.` });
  return digest;
}

/** Stream the binary into `file`, hashing on the way. The handle is closed before anyone runs it. */
async function download(source, { name, binary }, file) {
  const response = await github(source, assetRoute(binary), { what: name, accept: BYTES, signal: source.signal });
  const hash = createHash("sha256");
  const handle = await fsp.open(file, "wx", 0o700);
  try {
    const chunks = response.body[Symbol.asyncIterator]();
    for (;;) {
      const { done, value } = await chunks.next().catch((cause) => {
        throw unreachable(cause, source.signal);
      });
      if (done) break;
      hash.update(value);
      await handle.writeFile(value);
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

// ==========================================================================
// this machine
// ==========================================================================

/** Why this vx cannot be replaced by a release binary, or null when it can. */
function notReplaceable({ sea, root }) {
  if (sea) return null;
  const checkout = fs.existsSync(path.join(root, ".git"));
  return new EnvError(`vx update replaces the single binary, and this vx runs from ${checkout ? "a git checkout" : "an installed package"}`, {
    path: root,
    hint: checkout
      ? "Run `git pull` and `npm install` there."
      : `Update it with the package manager that installed it, or install the binary from ${RELEASES}.`,
  });
}

/** The real file behind this process, once it is certain that it can be replaced. */
async function replaceableFile(binary) {
  let file;
  try {
    // Through a symlink to the file itself: the link stays, what it points at is updated.
    file = await fsp.realpath(binary);
  } catch (cause) {
    throw new EnvError("the vx that is running is no longer on disk", { path: binary, hint: "Another update may have replaced it; run `vx --version`.", cause });
  }
  const dir = path.dirname(file);
  try {
    // The swap is a rename, so it is the directory that has to be writable, not the file.
    await fsp.access(dir, fs.constants.W_OK);
  } catch (cause) {
    throw new EnvError(`cannot replace ${file}: this user may not write to ${dir}`, {
      path: file,
      hint: "Run it as the user who owns that directory, or move vx to a directory you own, such as ~/.local/bin.",
      cause,
    });
  }
  return { file, mode: (await fsp.stat(file)).mode & 0o777 };
}

/** A binary for the wrong libc or a full cache disk shows here, while the old vx is still in place. */
async function mustStart(file, { version, env, signal }) {
  let said;
  try {
    const { stdout } = await run(file, ["--version"], { env, signal, timeout: START_MS });
    if (stdout.trim() === version) return;
    said = `it answers --version with ${JSON.stringify(stdout.trim())}`;
  } catch (cause) {
    if (signal.aborted) throw unreachable(cause, signal);
    said = String(cause?.stderr || cause?.message || cause).trim();
  }
  throw new EnvError(`vx ${version} does not start on this machine; ${UNCHANGED}\n${said}`, {
    hint: "The binary needs Linux with glibc 2.28 or newer, and a cache directory it can write (VX_CACHE_DIR).",
  });
}

/**
 * Bring the agent skills that are already installed up to the new version. The new binary does it,
 * because only it carries them, and only for folders vx wrote: skills nobody installed stay out,
 * and somebody's own folder or link is reported and left alone. A failure here is a warning. The
 * update itself is done by then.
 */
async function refreshSkills(vx, { env, cwd }) {
  const ask = async (args) => {
    const options = { env, cwd, timeout: START_MS, maxBuffer: 16 * 1024 * 1024 };
    // Exit 1 is an answer too: `--check` says "out of date" that way.
    const { stdout } = await run(vx, ["skills", "install", ...args, "--json"], options).catch((err) => {
      if (err?.code === EXIT.FAIL && err.stdout) return err;
      throw err;
    });
    return JSON.parse(stdout);
  };
  try {
    const checked = await ask(["--check"]);
    const named = (status) => checked.skills.filter((skill) => skill.status === status).map((skill) => skill.name);
    const stale = named("stale");
    if (stale.length > 0) {
      const done = await ask(["--only", stale.join(",")]);
      const failed = done.skills.filter((skill) => skill.status !== "updated");
      if (failed.length > 0) throw new Error(failed.map((skill) => `${skill.name} ${skill.status}`).join(", "));
    }
    return { dir: checked.dir, updated: stale, leftAlone: named("differs"), error: null };
  } catch (err) {
    return { dir: null, updated: [], leftAlone: [], error: String(err?.stderr || err?.message || err).trim().split("\n")[0] };
  }
}

// ==========================================================================
// the command
// ==========================================================================

function wantedVersion(value) {
  if (value === undefined || value === null) return null;
  const version = semver.valid(String(value).trim().replace(/^v/, ""));
  if (!version) throw new UsageError(`--to expects a version, got "${value}"`, { hint: "Name one release, for example --to 0.3.0." });
  return version;
}

/** current | available | ahead (this vx is newer than the newest release) */
function compare(version, release, wanted) {
  if (semver.eq(release.version, version)) return "current";
  return wanted || semver.gt(release.version, version) ? "available" : "ahead";
}

async function install({ source, assets, version, binary, env, reporter }) {
  const { file, mode } = await replaceableFile(binary);
  const expected = await publishedDigest(source, assets);
  const staging = path.join(path.dirname(file), `.vx.${randomBytes(6).toString("hex")}.tmp`);
  try {
    reporter.info(`downloading ${assets.name} (${megabytes(assets.binary.size)})`);
    const digest = await download(source, assets, staging);
    if (digest !== expected) {
      throw new EnvError(`the download does not match its published sha256; ${UNCHANGED}`, {
        hint: `Expected ${expected}, got ${digest}. Try again; if it stays, the release is damaged.`,
      });
    }
    reporter.step(`sha256 ${digest} matches; starting it once`);
    await mustStart(staging, { version, env, signal: source.signal });
    await fsp.chmod(staging, mode);
    await fsp.rename(staging, file);
    return { file, sha256: digest };
  } catch (err) {
    if (typeof err?.code === "string" && err.syscall) {
      throw new EnvError(`cannot write the new vx beside ${file} (${err.code}); ${UNCHANGED}`, { path: file, hint: "Check the free space and the permissions of that directory.", cause: err });
    }
    throw err;
  } finally {
    await fsp.rm(staging, { force: true }).catch(() => {});
  }
}

/**
 * @param {import("./registry.mjs").CommandCtx} ctx
 * @param {object} [machine] what the tests replace: the network, the running binary and its version
 */
export async function cmdUpdate(ctx, machine = {}) {
  const { args, reporter, env, cwd } = ctx;
  const {
    fetch = globalThis.fetch,
    sea = isSea(),
    root = ENGINE_ROOT,
    binary = process.execPath,
    version = engineVersion(),
    target = `${process.platform}-${process.arch}`,
  } = machine;
  const values = args.values ?? {};
  const wanted = wantedVersion(values.to);
  const blocked = notReplaceable({ sea, root });
  if (blocked && !values.check) throw blocked;

  // Ctrl-C has to run the cleanup below, or it would leave 125 MB beside the binary.
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const source = { fetch, env, token: null, signal: interrupt.signal };
    const release = await findRelease(source, wanted);
    const status = compare(version, release, wanted);
    const payload = { status, version, release: release.version, url: release.url };

    if (status !== "available") {
      reporter.info(status === "current"
        ? `vx ${version} is ${wanted ? "already installed" : "the newest release"}.`
        : `vx ${version} is newer than the newest release, ${release.version}. \`vx update --to ${release.version}\` goes back to it.`);
      return { exitCode: EXIT.OK, payload };
    }
    if (values.check) {
      reporter.info(`vx ${release.version} is available; this is ${version}. ${blocked ? blocked.hint : `Run \`vx update${wanted ? ` --to ${wanted}` : ""}\`.`}`);
      reporter.info(`what changed: ${release.url}`);
      return { exitCode: EXIT.FAIL, payload };
    }

    const assets = pickAssets(release, target);
    const installed = await install({ source, assets, version: release.version, binary, env, reporter });
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    reporter.info(`updated ${installed.file}: vx ${version} -> ${release.version}`);

    const skills = await refreshSkills(installed.file, { env, cwd });
    if (skills.updated.length > 0) reporter.info(`updated the agent skills in ${skills.dir}: ${skills.updated.join(", ")}`);
    if (skills.leftAlone.length > 0) reporter.warn(`not updated, because vx did not write them: ${skills.leftAlone.join(", ")} in ${skills.dir}. \`vx skills install --force\` replaces them.`);
    if (skills.error) reporter.warn(`the agent skills were not checked (${skills.error}). Run \`vx skills install --check\`.`);
    reporter.info(`what changed: ${release.url}`);
    return { exitCode: EXIT.OK, payload: { ...payload, status: "updated", ...installed, skills } };
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
