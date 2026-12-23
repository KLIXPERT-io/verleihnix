// How a brand reference finds a brand.
//
// A brand is referred to the way a template is: a path to a .brand file, a brand source
// directory, or "<name>@<range>". A name is looked up in the machine's shared folder first
// (src/store/store.mjs), so a brand stored once is one name away from every template, workspace
// and tool on the machine. Only when it has no match do the dist/ directories count, from the
// referring directory up to its project root (the first directory with .git or vx.config.json),
// and then any the caller adds (a workspace's packagesDir).
import { existsSync } from "node:fs";
import path from "node:path";
import semver from "semver";
import { CheckError, UsageError, VxError } from "../core/errors.mjs";
import { diag } from "../core/diagnostics.mjs";
import { loadPackage, readPackageEntries, verifyChecksums } from "../pkg/load.mjs";
import { KINDS, copyToStore, describeManifest, nearbyDirs, pickStoreFirst, scanFiles, shadowFields, sizeOf, storeDir } from "../store/store.mjs";
import { BRAND_EXT, BRAND_FORMAT, BRAND_SOURCE, NAME_RE, isFile } from "./model.mjs";

export { nearbyDirs };

/** Where stored brands live: brands/ in the shared folder. VX_BRAND_HOME moves them on their own. */
export function brandHome(env = process.env) {
  return storeDir("brand", env);
}

/** "acme@^1" → { name, range }; a path or a bare name → null range handling below. */
export function parseBrandRef(ref) {
  if (typeof ref !== "string" || ref.trim() === "") {
    throw new UsageError("no brand reference given", {
      hint: "Pass a .brand file, a brand source directory, or <name>@<range> (for example acme@^1).",
    });
  }
  const value = ref.trim();
  if (value.toLowerCase().endsWith(BRAND_EXT)) return { kind: "file", ref: value };
  if (/[\\/]/.test(value) || value === "." || value === "..") return { kind: "dir", ref: value };
  const at = value.lastIndexOf("@");
  const name = at > 0 ? value.slice(0, at) : value;
  const range = at > 0 ? value.slice(at + 1) : "*";
  if (!NAME_RE.test(name)) {
    throw new UsageError(`brand reference "${value}" is not <name>@<range>, a .brand file or a directory`, {
      hint: 'Write it as "acme@^1", "acme", "./brands/acme" or "dist/acme-1.0.0.brand".',
    });
  }
  if (range !== "*" && semver.validRange(range) === null) {
    throw new UsageError(`"${range}" is not a semver range (in "${value}")`, {
      hint: "Use a range npm would take: ^1, ~1.2.0, >=1 <2, or an exact version.",
    });
  }
  return { kind: "name", ref: value, name, range };
}

/** Every .brand file in the given directories, by file name (no archive is opened). */
export function scanBrandFiles(dirs) {
  return scanFiles("brand", dirs)
    .filter((c) => c.version !== null)
    .map(({ file, dir, origin, prefix, version }) => ({ file, dir, origin, name: prefix, version }));
}

function searchDirs({ base, extraDirs = [], env }) {
  return [
    { dir: brandHome(env), origin: "store" },
    ...nearbyDirs(base).map((dir) => ({ dir, origin: "dist" })),
    ...extraDirs.filter(Boolean).map((dir) => ({ dir: path.resolve(dir), origin: "workspace" })),
  ];
}

/** BR-W009 when the shared folder won over a nearby brand that is newer or differs, else nothing. */
export function shadowDiagnostics(resolved, fields = {}) {
  return resolved?.shadowed ? [diag(KINDS.brand.shadowCode, { ...shadowFields("brand", resolved), ...fields })] : [];
}

/**
 * @returns {{ kind: "file"|"dir", file?: string, dir?: string, name?: string, version?: string,
 *             origin: string, shadowed?: object|null, ref: string }}
 */
export function resolveBrandRef(ref, { base = process.cwd(), extraDirs = [], env = process.env } = {}) {
  const parsed = parseBrandRef(ref);
  if (parsed.kind === "file") {
    const file = path.resolve(base, parsed.ref);
    if (!isFile(file)) {
      throw new CheckError(`brand package not found: ${file}`, {
        code: "BR-E010",
        path: file,
        hint: "Pack it first (`vx brand pack brands/<name>`), or fix the path.",
      });
    }
    return { kind: "file", file, origin: "path", ref: parsed.ref };
  }
  if (parsed.kind === "dir") {
    const dir = path.resolve(base, parsed.ref);
    if (!isFile(path.join(dir, BRAND_SOURCE))) {
      throw new CheckError(`no brand.json in ${dir}`, {
        code: "BR-E010",
        path: dir,
        hint: "Point at a brand source directory (the one holding brand.json), a .brand file, or <name>@<range>.",
      });
    }
    return { kind: "dir", dir, origin: "source", ref: parsed.ref };
  }

  const dirs = searchDirs({ base, extraDirs, env });
  const all = scanBrandFiles(dirs);
  const matches = all.filter((c) => c.name === parsed.name && semver.satisfies(c.version, parsed.range, { includePrerelease: true }));
  const { best, shadowed } = pickStoreFirst(matches);
  if (best) return { kind: "file", file: best.file, name: best.name, version: best.version, origin: best.origin, shadowed, ref: parsed.ref };
  const lines = [`no brand matches ${parsed.name}@${parsed.range}`, "searched:"];
  for (const { dir, origin } of dirs) lines.push(`  ${dir}  (${origin}${existsSync(dir) ? "" : ", does not exist"})`);
  const sameName = all.filter((c) => c.name === parsed.name);
  // One line per version, with every place it sits: the same file in dist/ and the store is one version.
  const versions = new Map();
  for (const c of sameName) versions.set(c.version, [...(versions.get(c.version) ?? []), c.origin]);
  const found = [...versions].sort(([a], [b]) => semver.rcompare(a, b)).map(([v, origins]) => `${parsed.name}@${v} (${[...new Set(origins)].join(", ")})`);
  lines.push(found.length ? `found: ${found.join(", ")}` : `found: no ${parsed.name} brand at all`);
  throw new CheckError(lines.join("\n"), {
    code: "BR-E010",
    path: parsed.ref,
    hint: `Store it (\`vx store brands/${parsed.name}\`, or \`vx store <file.brand>\`), widen the range, or point at the .brand file. \`vx list\` shows what is there.`,
  });
}

// ==========================================================================
// reading a .brand
// ==========================================================================

function asBrandError(err, file) {
  if (err instanceof VxError && (err.code === "LM-E101" || err.code === "LM-E102")) {
    return new CheckError(`${path.basename(file)}: ${err.message}`, { code: "BR-E011", path: file, cause: err });
  }
  return err;
}

function assertBrandManifest(manifest, file) {
  if (manifest?.brand !== BRAND_FORMAT || typeof manifest?.name !== "string") {
    throw new CheckError(`${path.basename(file)} is not a brand package (manifest.json has no "brand": 1)`, {
      code: "BR-E011",
      path: file,
      hint: "Pass a file written by `vx brand pack`; a .lm is a template package, not a brand.",
    });
  }
}

/** The archive's entries and manifest, checksums verified, nothing extracted. */
export async function readBrandFile(file) {
  try {
    const read = await readPackageEntries(file);
    assertBrandManifest(read.manifest, read.file);
    verifyChecksums(read.entries, read.manifest);
    return read;
  } catch (err) {
    throw asBrandError(err, path.resolve(file));
  }
}

/**
 * A brand ready to read files from: a .brand extracted to the shared cache, or a source directory
 * checked and compiled in place.
 * @returns {Promise<{ manifest: object, root: string, file: string|null, origin: string,
 *                     source: "file"|"dir", dispose(): void }>}
 */
export async function openBrand(ref, { base = process.cwd(), extraDirs = [], env = process.env, strict = false } = {}) {
  const resolved = resolveBrandRef(ref, { base, extraDirs, env });
  if (resolved.kind === "dir") {
    const { checkBrand } = await import("./check.mjs");
    const result = await checkBrand(resolved.dir, { strict });
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    if (errors.length > 0 || !result.manifest) {
      throw new CheckError(`the brand in ${resolved.dir} has ${errors.length} error${errors.length === 1 ? "" : "s"}: ${errors.slice(0, 3).map((d) => `${d.code} ${d.message}`).join("; ")}`, {
        code: errors[0]?.code ?? "BR-E001",
        path: resolved.dir,
        hint: `Run \`vx brand check ${resolved.dir}\` and fix what it names.`,
      });
    }
    return { manifest: result.manifest, root: resolved.dir, file: null, origin: "source", source: "dir", diagnostics: result.diagnostics, logos: result.logos, dispose() {} };
  }
  let pkg;
  try {
    const read = await readPackageEntries(resolved.file);
    assertBrandManifest(read.manifest, read.file);
    pkg = await loadPackage(resolved.file, { extract: true, verify: true });
  } catch (err) {
    throw asBrandError(err, resolved.file);
  }
  return { manifest: pkg.manifest, root: pkg.root, file: resolved.file, origin: resolved.origin, source: "file", diagnostics: shadowDiagnostics(resolved), logos: null, dispose: () => pkg.dispose() };
}

// ==========================================================================
// the store
// ==========================================================================

/**
 * Copy a packed brand into the shared folder as <name>-<version>.brand.
 * @returns {Promise<{ file: string, name: string, version: string, status: "stored"|"replaced"|"unchanged" }>}
 */
export async function storeBrandFile(file, { env = process.env } = {}) {
  const { manifest, raw } = await readBrandFile(file);
  return { ...copyToStore({ kind: "brand", file, manifest, raw, env }), manifest };
}

/** The same under its 0.1.0 name, where a first copy is "installed". */
export async function installBrandFile(file, options) {
  const { manifest: _manifest, ...stored } = await storeBrandFile(file, options);
  return { ...stored, status: stored.status === "stored" ? "installed" : stored.status };
}

/** Every brand the shared folder and the nearby dist/ directories hold, newest version first per name. */
export async function listBrands({ base = process.cwd(), extraDirs = [], env = process.env } = {}) {
  const dirs = searchDirs({ base, extraDirs, env });
  const found = scanBrandFiles(dirs);
  const out = [];
  for (const entry of found) {
    let manifest = null;
    let error = null;
    try {
      ({ manifest } = await readPackageEntries(entry.file));
    } catch (err) {
      error = err?.message ?? String(err);
    }
    out.push({
      name: entry.name,
      version: entry.version,
      displayName: manifest?.displayName ?? null,
      ...describeManifest("brand", manifest),
      origin: entry.origin,
      file: entry.file,
      bytes: sizeOf(entry.file),
      ok: Boolean(manifest && manifest.brand === BRAND_FORMAT),
      error,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name) || semver.rcompare(a.version, b.version) || Number(b.origin === "store") - Number(a.origin === "store"));
  return { home: brandHome(env), searched: dirs, brands: out };
}
