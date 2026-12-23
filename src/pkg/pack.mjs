import { readFile, writeFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { pathToFileURL, fileURLToPath } from "node:url";
import semver from "semver";
import { CheckError, UsageError, VxError } from "../core/errors.mjs";
import { diag, exitCodeFor } from "../core/diagnostics.mjs";
import { writeArchive, sha256 } from "./archive.mjs";
import { validateManifest, checkEditorialRules } from "./manifest.mjs";
import { lintTemplate } from "./lint.mjs";
import { diffPackages, packageView, readPackageView } from "./diff.mjs";
import { scanFiles, storeDir } from "../store/store.mjs";

const WARN_BYTES = 15 * 1024 * 1024;
const MAX_BYTES = 25 * 1024 * 1024;
const PRUNED_DIRS = new Set(["node_modules", ".git", "dist", "out"]);
const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const NULL_REPORTER = { step() {}, info() {}, warn() {}, table() {}, diagnostics() {}, isJson: false };

export async function cmdPack(ctx) {
  const { args, reporter, cwd } = ctx;
  const dirArg = args.positionals?.[0];
  if (!dirArg) {
    throw new UsageError("vx lm pack needs a template directory", {
      hint: "Run `vx lm pack <template-dir>`; pass `--out <dir>` to choose where the .lm lands.",
    });
  }
  const values = args.values ?? {};
  const env = ctx.env ?? process.env;
  const outDir = values.out ? path.resolve(cwd, values.out) : path.join(cwd, "dist");

  const result = await packTemplate(path.resolve(cwd, dirArg), {
    outDir,
    previousIn: values.store ? [storeDir("template", env)] : [],
    deterministic: Boolean(values.deterministic),
    skipPresets: flag(values, "skipPresets", "skip-presets"),
    allowBreaking: flag(values, "allowBreaking", "allow-breaking"),
    reporter,
  });

  const exitCode = result.file ? exitCodeFor(result.diagnostics) : 1;
  const store = values.store && result.file ? await import("../store/commands.mjs") : null;
  const stored = store ? await store.storePackage(result.file, { env }) : null;

  return {
    exitCode,
    diagnostics: result.diagnostics,
    payload: {
      packed: Boolean(result.file),
      file: result.file,
      bytes: result.bytes,
      name: result.manifest?.name ?? null,
      version: result.manifest?.version ?? null,
      entries: result.entries,
      deterministic: Boolean(values.deterministic),
      presets: result.presets,
      changes: result.changes,
      stored,
      humanSummary: (out) => {
        if (!result.file) {
          out.info(`nothing was written: ${result.manifest?.name ?? path.basename(dirArg)} did not pack cleanly`);
          return;
        }
        out.info(
          `packed ${result.manifest.name} ${result.manifest.version} to ${path.relative(cwd, result.file) || result.file} (${megabytes(result.bytes)}, ${result.entries} entries)`,
        );
        for (const preset of result.presets) {
          out.info(`  preset ${preset.id}: ${preset.pages ?? "?"} pages${preset.overflow?.length ? `, overflow on ${preset.overflow.join(", ")}` : ""}`);
        }
        if (result.changes && result.changes.kind !== "none") {
          out.info(`  ${result.changes.kind} change against ${path.basename(result.changes.against.file)}: ${result.changes.changes.length} differences`);
        }
        if (stored) store.printStored(out, stored);
        else out.info(`  store it for every workspace on this machine: vx store ${path.relative(cwd, result.file) || result.file}`);
      },
    },
  };
}

/**
 * The pipeline refuses to write anything until the manifest validates, the entry module keeps the
 * engine contract, the semver policy holds and every preset has been built for real.
 */
export async function packTemplate(dir, {
  outDir,
  previousIn = [],
  deterministic = false,
  skipPresets = false,
  allowBreaking = false,
  reporter = NULL_REPORTER,
} = {}) {
  const log = reporter ?? NULL_REPORTER;
  const root = path.resolve(dir);
  const diagnostics = [];
  const fail = (result = {}) => ({
    file: null,
    bytes: 0,
    manifest: result.manifest ?? null,
    entries: 0,
    presets: [],
    changes: null,
    diagnostics: dedupe(diagnostics),
  });

  log.step(`reading ${path.join(root, "template.json")}`);
  const manifest = await readTemplateJson(root);

  diagnostics.push(...(await collect(() => validateManifest(manifest, { file: path.join(root, "template.json"), packed: false }))));
  diagnostics.push(...(await collect(() => checkEditorialRules(manifest))));
  if (hasError(diagnostics)) return fail({ manifest });

  diagnostics.push(...(await checkReferences(root, manifest)));
  if (hasError(diagnostics)) return fail({ manifest });

  // The lint owns the deep template checks; its preset build is skipped because pack runs its own.
  log.step("linting the template");
  diagnostics.push(...(await collect(() => lintTemplate(root, { skipBuild: true, reporter: log }))));

  log.step("loading the entry module with I/O stubbed");
  diagnostics.push(...(await checkEntryContract(root, manifest)));
  if (hasError(diagnostics)) return fail({ manifest });

  log.step("collecting files");
  const files = await collectFiles(root, manifest);

  // The brand template.json names is resolved once, here, and travels inside the package.
  let brand = null;
  if (manifest.brand !== undefined) {
    log.step(`embedding the brand ${manifest.brand}`);
    const { EMBED_ROOT, embedBrand } = await import("../brand/embed.mjs");
    if (files.some((f) => f.path === EMBED_ROOT || f.path.startsWith(`${EMBED_ROOT}/`))) {
      diagnostics.push(diag("BR-E001", {
        path: `${EMBED_ROOT}/`,
        message: `the template has its own ${EMBED_ROOT}/ directory, where pack embeds the brand`,
        hint: `Rename the template's ${EMBED_ROOT}/ directory; pack writes the brand there.`,
      }));
      return fail({ manifest });
    }
    const embedded = await embedBrand(root, manifest.brand);
    diagnostics.push(...embedded.diagnostics);
    if (hasError(diagnostics) || !embedded.ref) return fail({ manifest });
    files.push(...embedded.entries);
    brand = embedded.ref;
  }

  const checksums = {};
  for (const entry of files) checksums[entry.path] = sha256(entry.data);

  const { files: _previous, ...source } = manifest;
  const packed = { ...source, ...(brand ? { brand } : {}), files: checksums };
  const manifestBytes = new TextEncoder().encode(`${JSON.stringify(packed, null, 2)}\n`);

  const archiveEntries = [{ path: "manifest.json", data: manifestBytes }, ...files.map(({ path: p, data }) => ({ path: p, data }))];
  const bytes = writeArchive(archiveEntries, { deterministic });

  if (bytes.byteLength > MAX_BYTES) {
    throw new CheckError(
      `the package is ${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MB; the limit is 25 MB`,
      {
        code: "LM-W004",
        path: root,
        hint: "Drop unused assets, or move oversized backdrops out of the package.",
      },
    );
  }
  if (bytes.byteLength > WARN_BYTES) {
    diagnostics.push(
      diag("LM-W004", {
        path: root,
        message: `the package is ${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MB (warning threshold 15 MB)`,
        hint: "Drop assets no layout references, or compress the plates.",
      }),
    );
  }

  const target = path.join(path.resolve(outDir ?? path.join(process.cwd(), "dist")), fileNameFor(packed));

  log.step("comparing with the previous version");
  const changes = await checkSemverPolicy({ root, manifest: packed, dirs: [path.dirname(target), ...previousIn], allowBreaking, diagnostics, log });
  if (hasError(diagnostics)) return fail({ manifest: packed });

  const presets = skipPresets
    ? []
    : await buildPresets({ root, manifest: packed, archive: bytes, deterministic, diagnostics, log });
  if (skipPresets) {
    log.warn("--skip-presets: no preset was built, so this package is unverified; pack again without it before you ship.");
  }
  if (hasError(diagnostics)) return fail({ manifest: packed });

  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);

  return {
    file: target,
    bytes: bytes.byteLength,
    manifest: packed,
    entries: archiveEntries.length,
    presets,
    changes,
    diagnostics: dedupe(diagnostics),
  };
}

async function readTemplateJson(root) {
  const file = path.join(root, "template.json");
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (cause) {
    throw new CheckError(`no template.json in ${root}`, {
      path: file,
      hint: "Run `vx lm pack` from a template source directory, or scaffold one with `vx lm template new`.",
      cause,
    });
  }
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new CheckError(`template.json is not valid JSON: ${cause.message}`, {
      path: file,
      hint: "Fix the JSON syntax the message names.",
      cause,
    });
  }
}

/** Everything the manifest points at must exist before a byte is hashed. */
async function checkReferences(root, manifest) {
  const out = [];
  const miss = (relPath, what) =>
    diag("LM-E112", {
      path: relPath,
      message: `${what} "${relPath}" is missing from the template directory`,
      hint: `Add the file, or point the manifest at the path that exists.`,
    });

  if (!manifest.guide) {
    out.push(
      diag("LM-E107", {
        path: "guide",
        message: "the manifest declares no authoring guide",
        hint: 'Write the guide and set `"guide": "SKILL.md"` in template.json.',
      }),
    );
  } else if (!(await isFile(path.join(root, manifest.guide)))) {
    out.push(
      diag("LM-E107", {
        path: manifest.guide,
        message: `authoring guide "${manifest.guide}" is missing`,
        hint: "Write the guide at that path; a package ships its own authoring instructions.",
      }),
    );
  }

  for (const [relPath, what] of [
    [manifest.entry, "entry module"],
    [manifest.schema, "content schema"],
  ]) {
    if (!relPath) continue;
    if (!(await isFile(path.join(root, relPath)))) out.push(miss(relPath, what));
  }
  for (const locale of manifest.locales ?? []) {
    if (locale?.labels && !(await isFile(path.join(root, locale.labels)))) {
      out.push(miss(locale.labels, `label file for locale "${locale.code}"`));
    }
  }
  for (const font of manifest.fonts ?? []) {
    if (font?.file && !(await isFile(path.join(root, font.file)))) out.push(miss(font.file, "font"));
  }
  for (const preset of manifest.presets ?? []) {
    if (preset?.file && !(await isFile(path.join(root, preset.file)))) out.push(miss(preset.file, `preset "${preset.id}"`));
  }
  if (manifest.assetsRoot && !(await isDir(path.join(root, manifest.assetsRoot)))) {
    out.push(miss(manifest.assetsRoot, "assets root"));
  }
  return out;
}

/** FR-004: the contract is checked by importing the entry with fs, net and fetch stubbed out. */
async function checkEntryContract(root, manifest) {
  if (!manifest.entry) return [];
  const entry = path.join(root, manifest.entry);
  const restore = await stubEnvironment(root);
  try {
    const mod = await import(`${pathToFileURL(entry).href}?vx=${randomBytes(4).toString("hex")}`);
    const out = [];
    for (const name of ["layouts", "blocks"]) {
      const value = mod[name];
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        out.push(
          diag("LM-E103", {
            path: manifest.entry,
            message: `template contract: missing export ${name}`,
            hint: `Export \`${name}\` from ${manifest.entry}: an object keyed by ${name === "layouts" ? "layout id" : "block type"}.`,
          }),
        );
      }
    }
    if (mod.document !== undefined && typeof mod.document !== "function") {
      out.push(
        diag("LM-E103", {
          path: manifest.entry,
          message: "template contract: `document` is exported but is not a function",
          hint: "Export `document(spec, ctx)` as a function, or drop the export and take the engine default.",
        }),
      );
    }
    return out;
  } catch (err) {
    if (err instanceof VxError && err.code === "LM-E104") {
      return [
        diag("LM-E104", {
          path: manifest.entry,
          message: `template attempted I/O while loading: ${err.message}`,
          hint: "Read nothing at import time; take assets through ctx.asset() and fonts through ctx.font().",
        }),
      ];
    }
    return [
      diag("LM-E103", {
        path: manifest.entry,
        message: `template contract: the entry module failed to load (${err?.message ?? err})`,
        hint: "Fix the import error the message names, then pack again.",
      }),
    ];
  } finally {
    await restore();
  }
}

/** The build child owns the real sandbox; pack borrows it so `pack` and `build` agree. */
async function stubEnvironment(root) {
  const globals = ["fetch", "XMLHttpRequest", "WebSocket"];
  const saved = new Map(globals.map((name) => [name, globalThis[name]]));
  for (const name of globals) {
    globalThis[name] = () => {
      throw new VxError("template attempted network access", { code: "LM-E104", exitCode: 1, hint: "Templates never reach the network." });
    };
  }
  let unhook = null;
  try {
    const { registerHooks } = await import("node:module");
    const { makeHooks } = await import("../build/hooks.mjs");
    const registered = registerHooks(makeHooks(root, ENGINE_ROOT));
    unhook = typeof registered?.deregister === "function" ? () => registered.deregister() : null;
  } catch {
    // Without the loader hooks the export check still runs; the preset build enforces LM-E104.
  }
  return async () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
    if (unhook) unhook();
  };
}

// inventory.json is deliberately not collected: it records how the brand was ported (which of the
// design's assets were taken, and why the rest were not), which no author and no build ever reads.
async function collectFiles(root, manifest) {
  const wanted = new Set();
  const guide = manifest.guide ?? null;

  for (const relPath of [manifest.entry, manifest.schema, guide, "README.md", "tokens.json"]) {
    if (relPath && (await isFile(path.join(root, relPath)))) wanted.add(toPosix(relPath));
  }
  for (const locale of manifest.locales ?? []) if (locale?.labels) wanted.add(toPosix(locale.labels));
  for (const font of manifest.fonts ?? []) if (font?.file) wanted.add(toPosix(font.file));
  for (const preset of manifest.presets ?? []) if (preset?.file) wanted.add(toPosix(preset.file));

  const trees = new Set(["template"]);
  if (manifest.assetsRoot) trees.add(toPosix(manifest.assetsRoot));
  if (manifest.entry) trees.add(toPosix(path.dirname(manifest.entry)));
  for (const tree of trees) {
    if (!tree || tree === "." || !(await isDir(path.join(root, tree)))) continue;
    await walk(root, tree, guide, wanted);
  }

  const list = [...wanted].filter((relPath) => relPath !== "template.json").sort();
  const out = [];
  for (const relPath of list) {
    const abs = path.join(root, relPath);
    if (!(await isFile(abs))) continue;
    out.push({ path: relPath, data: new Uint8Array(await readFile(abs)) });
  }
  return out;
}

async function walk(root, rel, guide, into) {
  let items;
  try {
    items = await readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const item of items.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const relPath = rel ? `${rel}/${item.name}` : item.name;
    if (item.name.startsWith(".") || PRUNED_DIRS.has(item.name)) continue;
    if (item.isSymbolicLink()) continue;
    if (item.isDirectory()) {
      await walk(root, relPath, guide, into);
      continue;
    }
    if (!item.isFile()) continue;
    if (/\.(md|lm)$/i.test(item.name) && relPath !== guide && item.name !== "README.md") continue;
    into.add(relPath);
  }
}

/** FR-008: the previous version in the output directory — and in the shared folder, when the package
 *  is going there — decides how big the bump must be. */
async function checkSemverPolicy({ root, manifest, dirs, allowBreaking, diagnostics, log }) {
  const previous = findPrevious(dirs, manifest);
  if (!previous) return null;

  const before = await readPackageView(previous.file);
  const after = packageView({
    manifest,
    schema: await readJsonFile(path.join(root, manifest.schema ?? "")),
    labels: await readLabelFiles(root, manifest),
  });
  const result = diffPackages(before, after);
  const against = { file: previous.file, version: previous.version };

  if (result.kind === "major" && !isMajorBump(previous.version, manifest.version)) {
    const first = result.changes.find((c) => c.kind === "major");
    const detail = `${first.what} "${first.id}" ${first.detail}`;
    if (allowBreaking) {
      log.warn(`--allow-breaking: ${detail} against ${path.basename(previous.file)} without a major bump`);
    } else {
      diagnostics.push(
        diag("LM-E105", {
          path: "version",
          message: `breaking change requires major bump: ${detail} (${previous.version} to ${manifest.version})`,
          hint: `Set "version" to ${nextMajor(previous.version)} in template.json, or pass --allow-breaking if the change is intentional and nothing is published yet.`,
          meta: { previous: previous.version, changes: result.changes.filter((c) => c.kind === "major") },
        }),
      );
    }
  }
  return { against, ...result };
}

function findPrevious(dirs, manifest) {
  const base = String(manifest.name ?? "").replace(/\//g, "-");
  if (!base) return null;
  return scanFiles("template", dirs.map((dir) => ({ dir })))
    .filter((c) => c.prefix === base && (!semver.valid(manifest.version) || semver.lt(c.version, manifest.version)))
    .sort((a, b) => semver.rcompare(a.version, b.version))[0] ?? null;
}

/** 0.x minors carry breaking changes by npm convention, so they count as a major bump. */
function isMajorBump(from, to) {
  if (!semver.valid(from) || !semver.valid(to)) return true;
  if (semver.major(to) > semver.major(from)) return true;
  return semver.major(from) === 0 && semver.minor(to) > semver.minor(from);
}

function nextMajor(version) {
  if (!semver.valid(version)) return "the next major";
  return semver.major(version) === 0 ? semver.inc(version, "minor") : semver.inc(version, "major");
}

/** FR-005: every preset is built from the archive that is about to be written, not from source. */
async function buildPresets({ root, manifest, archive, deterministic, diagnostics, log }) {
  const presets = manifest.presets ?? [];
  if (!presets.length) {
    log.warn("the manifest declares no presets; nothing was built to prove this package renders");
    return [];
  }

  const { buildOne } = await import("../build/index.mjs");
  const workspace = path.join(os.tmpdir(), `vx-pack-${process.pid}-${randomBytes(4).toString("hex")}`);
  const contentDir = path.join(workspace, "content");
  const outDir = path.join(workspace, "out");
  const packageFile = path.join(workspace, fileNameFor(manifest));
  const summaries = [];

  try {
    await mkdir(contentDir, { recursive: true });
    await mkdir(outDir, { recursive: true });
    await writeFile(packageFile, archive);

    for (const preset of presets) {
      const spec = await readJsonFile(path.join(root, preset.file ?? ""));
      if (!spec) {
        diagnostics.push(
          diag("LM-E112", {
            path: preset.file ?? preset.id,
            message: `preset "${preset.id}" is not readable JSON`,
            hint: "Fix the preset file, or drop it from the manifest.",
          }),
        );
        continue;
      }
      const slug = spec.slug ?? preset.id;
      // The preset is packed with the version it is being packed into, whatever range it pins.
      const dataFile = path.join(contentDir, `${slug}.json`);
      await writeFile(
        dataFile,
        `${JSON.stringify({ ...spec, slug, template: `${manifest.name}@${manifest.version}` }, null, 2)}\n`,
      );

      log.step(`building preset ${preset.id}`);
      const started = Date.now();
      let result;
      try {
        result = await buildOne(dataFile, {
          packageFile,
          outDir,
          options: { deterministic, strict: false, verify: false, allowOverflow: false },
        });
      } catch (err) {
        diagnostics.push(presetFailure(preset.id, err));
        summaries.push({ id: preset.id, slug, ok: false, pages: null, ms: Date.now() - started });
        continue;
      }

      const produced = (result?.diagnostics ?? []).map((d) => ({
        ...d,
        message: `preset "${preset.id}": ${d.message}${entryOf(d)}`,
        meta: { ...(d.meta ?? {}), preset: preset.id, slug },
      }));
      diagnostics.push(...produced);
      const ok = !produced.some((d) => d.severity === "error");
      if (!ok) {
        log.warn(
          `preset "${preset.id}" failed: ${produced
            .filter((d) => d.severity === "error")
            .map((d) => `${d.code}${d.path ? ` ${d.path}` : ""}`)
            .join(", ")}`,
        );
      }
      summaries.push({
        id: preset.id,
        slug,
        ok,
        pages: result?.report?.total ?? null,
        overflow: (result?.report?.overflow ?? []).map((o) => o.id),
        ms: Date.now() - started,
      });
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
  return summaries;
}

function presetFailure(id, err) {
  if (err instanceof VxError && err.code) {
    return {
      code: err.code,
      severity: "error",
      path: err.path ?? null,
      message: `preset "${id}": ${err.message}`,
      hint: err.hint ?? "Fix the preset, then pack again.",
      meta: { preset: id },
    };
  }
  throw err;
}

function entryOf(d) {
  const id = d?.meta?.id ?? d?.meta?.entry ?? null;
  return id && !String(d.message).includes(String(id)) ? ` (page entry "${id}")` : "";
}

function fileNameFor(manifest) {
  return `${String(manifest.name ?? "package").replace(/\//g, "-")}-${manifest.version ?? "0.0.0"}.lm`;
}

async function readJsonFile(file) {
  if (!file) return null;
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function readLabelFiles(root, manifest) {
  const out = {};
  for (const locale of manifest.locales ?? []) {
    if (!locale?.code) continue;
    out[locale.code] = (await readJsonFile(path.join(root, locale.labels ?? ""))) ?? {};
  }
  return out;
}

/** Sibling modules may report diagnostics as an array, as `{ diagnostics }`, or by throwing. */
async function collect(fn) {
  let result;
  try {
    result = await fn();
  } catch (err) {
    if (err instanceof VxError && err.code) {
      return [
        {
          code: err.code,
          severity: "error",
          path: err.path ?? null,
          message: err.message,
          hint: err.hint ?? "Fix the problem the message names, then pack again.",
        },
      ];
    }
    throw err;
  }
  return asDiagnostics(result);
}

function asDiagnostics(result) {
  if (!result) return [];
  const list = Array.isArray(result) ? result : Array.isArray(result.diagnostics) ? result.diagnostics : [];
  return list.filter((d) => d && typeof d === "object" && typeof d.code === "string");
}

/** The lint and pack check some of the same ground; the same finding is reported once, and the
 *  first reporter wins because its pointer is usually the more precise one. */
function dedupe(diagnostics) {
  const seen = new Set();
  const out = [];
  for (const d of diagnostics) {
    const at = String(d.path ?? "").split("#")[0];
    const what = String(d.message ?? "").replace(/["'`]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
    const key = `${d.code}|${at}|${what}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

const hasError = (diagnostics) => diagnostics.some((d) => d.severity === "error");
const megabytes = (n) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(2)} MB` : `${(n / 1024).toFixed(1)} kB`);
const toPosix = (relPath) => String(relPath).split(path.sep).join("/").replace(/^\.\//, "");
const flag = (values, camel, dashed) => Boolean(values[camel] ?? values[dashed]);

async function isFile(p) {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

async function isDir(p) {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}
