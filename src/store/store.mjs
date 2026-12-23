// The shared folder: one place on the machine that holds every template (.lm) and every brand
// (.brand), and the first place vx looks for either. Both kinds follow the same rules — how a
// package is named on disk, how a name finds it, what it says about itself — so the rules live
// here, and src/workspace/resolve.mjs and src/brand/resolve.mjs only add what differs.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import semver from "semver";
import { CheckError } from "../core/errors.mjs";
import { readArchive, sha256 } from "../pkg/archive.mjs";

const SEGMENT = "[a-z0-9][a-z0-9-]*";

export const KINDS = Object.freeze({
  template: Object.freeze({
    kind: "template",
    family: "lm",
    ext: ".lm",
    folder: "templates",
    source: "template.json",
    name: new RegExp(`^${SEGMENT}/${SEGMENT}$`),
    shadowCode: "LM-W020",
  }),
  brand: Object.freeze({
    kind: "brand",
    family: "brand",
    ext: ".brand",
    folder: "brands",
    source: "brand.json",
    name: new RegExp(`^${SEGMENT}$`),
    shadowCode: "BR-W009",
  }),
});

const FILE_RE = /^(.+?)-(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*)$/;

/** The shared folder. VX_STORE_DIR moves it (CI, tests, a mount a team shares). */
export function storeRoot(env = process.env) {
  if (env?.VX_STORE_DIR) return path.resolve(env.VX_STORE_DIR);
  const data = env?.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(data, "verleihnix");
}

/** Where one kind lives in it. VX_BRAND_HOME, from 0.1.0, still moves the brands on their own. */
export function storeDir(kind, env = process.env) {
  if (kind === "brand" && env?.VX_BRAND_HOME) return path.resolve(env.VX_BRAND_HOME);
  return path.join(storeRoot(env), KINDS[kind].folder);
}

/** The kind a file name claims, or null. */
export function kindOfFile(file) {
  const lower = String(file).toLowerCase();
  return Object.values(KINDS).find((k) => lower.endsWith(k.ext))?.kind ?? null;
}

/** The kind of source directory this is — it holds template.json or brand.json — or null. */
export function kindOfDir(dir) {
  return Object.values(KINDS).find((k) => existsSync(path.join(dir, k.source)))?.kind ?? null;
}

/** acme/guide 1.0.0 → acme-guide-1.0.0.lm; acme 1.0.0 → acme-1.0.0.brand. */
export function packageFileName(kind, name, version) {
  return `${name.replace(/\//g, "-")}-${version}${KINDS[kind].ext}`;
}

/** "acme/guide@^1": what a workspace, a template or a command writes to mean this package. */
export function refOf({ name, version }) {
  return semver.valid(version) ? `${name}@^${semver.major(version)}` : name;
}

/**
 * dist/ of the starting directory and of every parent up to the project root (.git or
 * vx.config.json). Outside a project only the starting directory's dist/ counts: walking on to
 * /tmp/dist or /dist would pick up whatever another job left there.
 */
export function nearbyDirs(base) {
  const start = path.resolve(base ?? process.cwd());
  const out = [];
  let dir = start;
  for (let i = 0; i < 32; i += 1) {
    out.push(path.join(dir, "dist"));
    if (existsSync(path.join(dir, ".git")) || existsSync(path.join(dir, "vx.config.json"))) return out;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [path.join(start, "dist")];
}

/**
 * Every package file of one kind in the given directories, by file name; no archive is opened.
 * @param {{ dir: string, origin: string }[]} dirs
 * @returns {{ file: string, filename: string, dir: string, origin: string, prefix: string|null, version: string|null }[]}
 */
export function scanFiles(kind, dirs) {
  const { ext } = KINDS[kind];
  const out = [];
  const seen = new Set();
  for (const { dir, origin } of dirs) {
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const filename of names.sort()) {
      if (!filename.toLowerCase().endsWith(ext)) continue;
      const file = path.join(dir, filename);
      if (seen.has(file)) continue;
      seen.add(file);
      const m = FILE_RE.exec(filename.slice(0, -ext.length));
      const named = m && semver.valid(m[2]);
      out.push({ file, filename, dir, origin, prefix: named ? m[1] : null, version: named ? m[2] : null });
    }
  }
  return out;
}

/**
 * The rule both kinds resolve by: the shared folder first. Its highest matching version wins; the
 * other directories count only when it has no match. What that leaves behind is reported, not
 * hidden: `shadowed` names a nearby package that is newer, or has the same version and other
 * contents, because the usual reason is a pack that was never stored.
 *
 * @template {{ file: string, version: string, origin: string }} C
 * @param {C[]} matches every candidate of the right name inside the range, nearest directory first
 * @returns {{ best: C|null, shadowed: { file: string, version: string, reason: "newer"|"differs" }|null }}
 */
export function pickStoreFirst(matches) {
  // Equal versions keep their order, so the nearer copy wins among the directories.
  const highest = (list) => list.reduce((a, b) => (a === null || semver.gt(b.version, a.version) ? b : a), null);
  const best = highest(matches.filter((m) => m.origin === "store"));
  const near = highest(matches.filter((m) => m.origin !== "store"));
  if (!best || !near) return { best: best ?? near, shadowed: null };
  const at = { file: near.file, version: near.version };
  if (semver.gt(near.version, best.version)) return { best, shadowed: { ...at, reason: "newer" } };
  if (near.version === best.version && !sameContents(near.file, best.file)) return { best, shadowed: { ...at, reason: "differs" } };
  return { best, shadowed: null };
}

/** Same bytes, or the same manifest: it checksums every entry, and two packs differ in timestamps. */
export function sameContents(a, b) {
  try {
    const [x, y] = [a, b].map((file) => new Uint8Array(readFileSync(file)));
    if (sha256(x) === sha256(y)) return true;
    const [m, n] = [x, y].map((raw) => new TextDecoder().decode(readArchive(raw).get("manifest.json")));
    return m === n;
  } catch {
    return false;
  }
}

/** What a shadowed package means, as the fields of a diagnostic. */
export function shadowFields(kind, { name, version, shadowed }) {
  return {
    path: shadowed.file,
    message: shadowed.reason === "newer"
      ? `using ${name}@${version} from the shared folder; ${shadowed.version} is newer and not stored`
      : `using ${name}@${version} from the shared folder; the copy here has the same version and other contents`,
    hint: `Run \`vx store ${shadowed.file}\` to use it everywhere, or name the file itself as the ${kind} to use it only here.`,
    meta: { using: version, found: shadowed.version, reason: shadowed.reason },
  };
}

// ==========================================================================
// what a package says about itself
// ==========================================================================

// A scaffold's "TODO: …" and "[…]" are prompts for the author, not descriptions.
const PROMPT = /^\s*(?:TODO|TBD|FIXME)\b|^\s*\[[\s\S]*\]\s*$/i;
const said = (value) => (typeof value === "string" && value.trim() !== "" && !PROMPT.test(value) ? value.trim() : null);

/**
 * Title, customer, purpose and description: what a person or an agent chooses by. `customer` falls
 * back to what the package already says (a template's name starts with it, a brand is one);
 * `missing` names the fields nobody can derive.
 */
export function describeManifest(kind, manifest) {
  const m = manifest ?? {};
  const name = typeof m.name === "string" ? m.name : null;
  const purpose = said(m.purpose);
  const description = said(m.description);
  return {
    title: said(m.displayName) ?? name,
    customer: said(m.customer) ?? (kind === "brand" ? said(m.identity?.name) ?? said(m.displayName) ?? name : name?.split("/")[0] ?? null),
    purpose,
    description,
    locales: (Array.isArray(m.locales) ? m.locales : []).map((l) => l?.code).filter(Boolean),
    missing: [purpose ? null : "purpose", description ? null : "description"].filter(Boolean),
  };
}

// ==========================================================================
// storing
// ==========================================================================

/**
 * Copy a verified package into the shared folder under its canonical file name.
 * @param {{ kind: string, file: string, manifest: object, raw: Uint8Array, env?: object }} pkg
 * @returns {{ file: string, name: string, version: string, status: "stored"|"replaced"|"unchanged" }}
 */
export function copyToStore({ kind, file, manifest, raw, env = process.env }) {
  const { name, version } = manifest;
  // The name and the version become a path, so a manifest may not smuggle one in.
  if (typeof name !== "string" || !KINDS[kind].name.test(name) || !semver.valid(version)) {
    throw new CheckError(`${path.basename(file)} calls itself ${JSON.stringify(name ?? null)} ${JSON.stringify(version ?? null)}, which is not a ${kind} name and a version`, {
      path: path.resolve(file),
      hint: `Fix "name" and "version" in ${KINDS[kind].source} and pack it again.`,
    });
  }
  const dir = storeDir(kind, env);
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, packageFileName(kind, name, version));
  let status = "stored";
  if (existsSync(target)) {
    const before = new Uint8Array(readFileSync(target));
    if (sha256(before) === sha256(raw)) return { file: target, name, version, status: "unchanged" };
    const holder = nameIn(before);
    // acme/health-guide and acme-health/guide share a file name; neither may replace the other.
    if (holder !== null && holder !== name) {
      throw new CheckError(`the shared folder already has ${path.basename(target)}, and it is ${holder}, not ${name}`, {
        path: target,
        hint: `Rename one of the two ${kind}s: both names turn into the same file name.`,
      });
    }
    status = "replaced";
  }
  // Copy beside the target, then rename: a reader never sees half a package.
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    copyFileSync(file, tmp);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return { file: target, name, version, status };
}

function nameIn(raw) {
  try {
    return JSON.parse(new TextDecoder().decode(readArchive(raw).get("manifest.json"))).name ?? null;
  } catch {
    return null; // unreadable: replacing it is the repair
  }
}

/** The size of a file, or null when it went away. */
export function sizeOf(file) {
  try {
    return statSync(file).size;
  } catch {
    return null;
  }
}
