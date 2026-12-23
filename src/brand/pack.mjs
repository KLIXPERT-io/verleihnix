// vx brand pack: brand source directory → dist/<name>-<version>.brand.
//
// The same gate as a template's pack: nothing is written until the check is clean and the semver
// policy holds against the previous version in the output directory (and the shared folder, when it
// is going there). The archive is the format a
// .lm uses (a ZIP with manifest.json at its root and a checksum per entry), so one loader, one
// cache and one safety check serve both. manifest.json is the compiled brand; the source JSON
// files travel beside it, so an extracted .brand is itself a brand source directory again.
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import semver from "semver";
import { UsageError } from "../core/errors.mjs";
import { diag, exitCodeFor } from "../core/diagnostics.mjs";
import { sha256, writeArchive } from "../pkg/archive.mjs";
import { assertBrandDir, checkBrand, printCheckSummary } from "./check.mjs";
import { brandFileName, diffBrands, isMajorBump } from "./model.mjs";
import { brandHome, installBrandFile, readBrandFile, scanBrandFiles } from "./resolve.mjs";

const WARN_BYTES = 25 * 1024 * 1024;

/**
 * @returns {Promise<{ file: string|null, bytes: number, manifest: object|null, entries: number,
 *   changes: object|null, installed: object|null, summary: object, diagnostics: object[] }>}
 */
export async function packBrand(dir, {
  outDir,
  deterministic = false,
  allowBreaking = false,
  strict = false,
  install = false,
  previousIn = [],
  env = process.env,
  reporter = null,
} = {}) {
  const root = path.resolve(dir);
  assertBrandDir(root);
  const checked = await checkBrand(root, { strict });
  const diagnostics = [...checked.diagnostics];
  const fail = () => ({ file: null, bytes: 0, manifest: checked.manifest, entries: 0, changes: null, installed: null, summary: checked.summary, diagnostics });
  if (diagnostics.some((d) => d.severity === "error") || !checked.manifest) return fail();

  const { manifest, entries } = brandArchiveEntries(root, checked);
  const bytes = writeArchive(entries, { deterministic });

  if (bytes.byteLength > WARN_BYTES) {
    diagnostics.push(diag("LM-W004", {
      path: root,
      message: `the brand package is ${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MB; every template that embeds it carries that weight`,
      hint: "Drop font weights and imagery no template or website uses, and downsample backdrops to the size they print at.",
    }));
  }

  const target = path.join(path.resolve(outDir), brandFileName(manifest.name, manifest.version));
  const changes = await semverPolicy({ manifest, dirs: [path.dirname(target), ...previousIn, ...(install ? [brandHome(env)] : [])], allowBreaking, diagnostics, reporter });
  if (diagnostics.some((d) => d.severity === "error")) return fail();

  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
  const installed = install ? await installBrandFile(target, { env }) : null;
  return { file: target, bytes: bytes.byteLength, manifest, entries: entries.length, changes, installed, summary: checked.summary, diagnostics };
}

/**
 * What a .brand archive holds, from a checked source directory: manifest.json (the compiled brand
 * with a checksum per file) first, then every file. vx lm pack embeds the same entries in a .lm.
 * @returns {{ manifest: object, entries: { path: string, data: Uint8Array }[] }}
 */
export function brandArchiveEntries(root, checked) {
  const files = checked.files.map((rel) => ({ path: rel, data: new Uint8Array(readFileSync(path.join(root, rel))) }));
  const checksums = {};
  for (const entry of files) checksums[entry.path] = sha256(entry.data);
  const manifest = { ...checked.manifest, files: checksums };
  const manifestBytes = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, entries: [{ path: "manifest.json", data: manifestBytes }, ...files] };
}

async function semverPolicy({ manifest, dirs, allowBreaking, diagnostics, reporter }) {
  const older = scanBrandFiles(dirs.map((dir) => ({ dir })))
    .filter((c) => c.name === manifest.name && semver.lt(c.version, manifest.version))
    .sort((a, b) => semver.rcompare(a.version, b.version));
  if (older.length === 0) return null;
  const previous = older[0];
  let before;
  try {
    ({ manifest: before } = await readBrandFile(previous.file));
  } catch {
    return null;
  }
  const diff = diffBrands(before, manifest);
  const against = { file: previous.file, version: previous.version };
  if (diff.kind === "major" && !isMajorBump(previous.version, manifest.version)) {
    const what = diff.removed.slice(0, 4).join(", ") + (diff.removed.length > 4 ? ` and ${diff.removed.length - 4} more` : "");
    if (allowBreaking) {
      reporter?.warn?.(`--allow-breaking: ${what} removed since ${previous.version} without a major bump`);
    } else {
      diagnostics.push(diag("BR-E009", {
        path: "brand.json#/version",
        message: `${what} removed since ${previous.version}, but ${manifest.version} is not a major bump`,
        hint: `Set "version" to ${semver.major(previous.version) === 0 ? semver.inc(previous.version, "minor") : semver.inc(previous.version, "major")} in brand.json, restore what was removed, or pass --allow-breaking while nothing depends on the brand yet.`,
        meta: { previous: previous.version, removed: diff.removed },
      }));
    }
  }
  return { against, ...diff };
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdBrandPack(ctx) {
  const { args, reporter, cwd, env } = ctx;
  const dirArg = args.positionals[0];
  if (!dirArg) {
    throw new UsageError("vx brand pack needs a brand source directory", {
      hint: "Run `vx brand pack brands/<name>`; add --store to put the package in the machine's shared folder.",
    });
  }
  const values = args.values ?? {};
  const outDir = values.out ? path.resolve(cwd, values.out) : path.join(cwd, "dist");
  const result = await packBrand(path.resolve(cwd, dirArg), {
    outDir,
    deterministic: Boolean(values.deterministic),
    allowBreaking: Boolean(values["allow-breaking"] ?? values.allowBreaking),
    strict: Boolean(values.strict),
    install: Boolean(values.store || values.install),
    env,
    reporter,
  });
  const exitCode = result.file ? exitCodeFor(result.diagnostics) : 1;
  return {
    exitCode,
    diagnostics: result.diagnostics,
    payload: {
      packed: Boolean(result.file),
      file: result.file,
      bytes: result.bytes,
      name: result.manifest?.name ?? result.summary?.name ?? null,
      version: result.manifest?.version ?? result.summary?.version ?? null,
      entries: result.entries,
      installed: result.installed,
      changes: result.changes,
      humanSummary: (out) => {
        printCheckSummary(out, result.summary);
        out.info("");
        if (!result.file) {
          out.info("nothing was written: fix the errors above (`vx brand check` shows the same list), then pack again.");
          return;
        }
        const kb = result.bytes >= 1024 * 1024 ? `${(result.bytes / (1024 * 1024)).toFixed(2)} MB` : `${(result.bytes / 1024).toFixed(1)} kB`;
        out.info(`packed ${result.manifest.name} ${result.manifest.version} to ${path.relative(cwd, result.file) || result.file} (${kb}, ${result.entries} entries)`);
        if (result.changes) out.info(`  ${result.changes.kind} change against ${result.changes.against.version}${result.changes.removed.length ? `: removed ${result.changes.removed.join(", ")}` : ""}`);
        if (result.installed) out.info(`  ${result.installed.status} in the shared folder: ${result.installed.file}`);
        else out.info(`  store it for every template and workspace on this machine: vx store ${path.relative(cwd, result.file) || result.file}`);
      },
    },
  };
}
