// `vx lm check` — the command an agent runs most often, and the one whose messages decide
// whether its loop converges. Nothing here renders, imports a template, or reaches the
// network: everything it reports is knowable from the data file and the package.

import path from "node:path";
import fs from "node:fs";
import { readFile } from "node:fs/promises";

import { CheckError, UsageError } from "../core/errors.mjs";
import { applyStrict, diag, exitCodeFor, sortDiagnostics } from "../core/diagnostics.mjs";
import { listFiles } from "../core/fsx.mjs";
import { parseJson } from "../core/jsonfile.mjs";
import { readPackageEntries } from "../pkg/load.mjs";
import { findWorkspace, resolveTemplate, shadowDiagnostics } from "../workspace/resolve.mjs";
import { findWorkspaceAsset, workspaceAssetsOf } from "../workspace/assets.mjs";
import { runRules } from "./rules.mjs";
import { checkFidelity } from "./fidelity.mjs";
import { checkPair } from "./pair.mjs";

const decode = (bytes) => new TextDecoder().decode(bytes);
const quoteField = (name) => `\`${name}\``;
const CODE_FILE = /\.(mjs|cjs|js|ts)$/i;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function relativise(file, root) {
  if (!root) return file;
  const rel = path.relative(root, file);
  return rel === "" || rel.startsWith("..") ? file : rel;
}

function flatKeys(value, prefix = "", out = new Set()) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, child] of Object.entries(value)) {
    const full = prefix === "" ? key : `${prefix}.${key}`;
    if (child !== null && typeof child === "object" && !Array.isArray(child)) flatKeys(child, full, out);
    else out.add(full);
  }
  return out;
}

function parseEntry(entries, file, what) {
  const bytes = entries.get(file);
  if (!bytes) return null;
  try {
    return JSON.parse(decode(bytes));
  } catch (cause) {
    throw new CheckError(`the template's ${what} (${file}) is not valid JSON`, {
      hint: "Re-pack the template from source (`vx lm pack <template-dir>`); the archive is inconsistent.",
      cause,
    });
  }
}

/**
 * Everything the rules need from the package, read once per command. The archive is read in
 * memory — `check` never extracts a template and never imports one.
 *
 * @returns {Promise<{ file: string, manifest: object, contentSchema: object,
 *                     assets: Set<string>, assetList: string[], labels: Map<string, object> }>}
 */
export async function loadTemplateContext(workspace, { template = null } = {}) {
  const resolved = await resolveTemplate(workspace.config, {
    cwd: workspace.root,
    root: workspace.root,
    override: template,
  });
  const { entries, manifest } = await readPackageEntries(resolved.file);

  const schemaPath = typeof manifest.schema === "string" ? manifest.schema : "schema/content.schema.json";
  const contentSchema = parseEntry(entries, schemaPath, "content schema");
  if (!contentSchema) {
    throw new CheckError(`${path.basename(resolved.file)} carries no content schema at ${schemaPath}`, {
      path: resolved.file,
      hint: "Template coder: add the file the manifest's `schema` field names, then re-pack the template.",
    });
  }

  const assetsRoot = typeof manifest.assetsRoot === "string" && manifest.assetsRoot !== "" ? manifest.assetsRoot : "assets";
  const prefix = `${assetsRoot.replace(/\/+$/, "")}/`;
  const assets = new Set();
  const assetList = [];
  for (const name of entries.keys()) {
    if (!name.startsWith(prefix)) continue;
    assets.add(name);
    assets.add(name.slice(prefix.length));
    assetList.push(name);
  }
  assetList.sort((a, b) => a.localeCompare(b, "en"));

  const labels = new Map();
  for (const locale of Array.isArray(manifest.locales) ? manifest.locales : []) {
    if (!locale || typeof locale.code !== "string") continue;
    const parsed = typeof locale.labels === "string" ? parseEntry(entries, locale.labels, `${locale.code} labels`) : null;
    labels.set(locale.code, { entry: locale, values: parsed ?? {} });
  }

  return { file: resolved.file, manifest, contentSchema, assets, assetList, labels, notes: shadowDiagnostics(resolved) };
}

/** The label keys this locale must carry: the manifest's list, else the default locale's keys. */
function labelExpectations(manifest, labels, locale) {
  const declared = Array.isArray(manifest?.labelKeys) ? manifest.labelKeys.map(String) : null;
  const defaultCode = (Array.isArray(manifest?.locales) ? manifest.locales : []).find((l) => l?.default)?.code
    ?? (Array.isArray(manifest?.locales) ? manifest.locales : [])[0]?.code
    ?? null;
  const required = new Set(declared ?? (defaultCode ? flatKeys(labels.get(defaultCode)?.values ?? {}) : []));
  const available = flatKeys(labels.get(locale)?.values ?? {});
  return { locale, required, available };
}

/** slug → the files that claim it, for LM-E008. */
export async function collectSlugs(contentDir) {
  const map = new Map();
  for (const file of await listFiles(contentDir, { ext: ".json" })) {
    let slug = null;
    try {
      slug = JSON.parse(await readFile(file, "utf8"))?.slug;
    } catch {
      // An unreadable neighbour is that file's own diagnostic, not this one's.
    }
    if (typeof slug !== "string" || slug === "") continue;
    const bucket = map.get(slug) ?? [];
    bucket.push(file);
    map.set(slug, bucket);
  }
  return map;
}

function notJson(file, root) {
  return diag("LM-E201", {
    path: relativise(file, root),
    message: `${path.basename(file)} is a module; a lead magnet is one JSON data file`,
    hint: `Convert it with \`vx lm migrate ${relativise(file, root)}\`, check the JSON it writes, then delete the module.`,
    meta: { file: relativise(file, root) },
  });
}

function summaryFor(file, root, slug, diagnostics) {
  const counts = { error: 0, warning: 0 };
  for (const d of diagnostics) {
    if (d.severity === "error") counts.error += 1;
    else if (d.severity === "warning") counts.warning += 1;
  }
  return { file: relativise(file, root), slug: slug ?? null, ok: counts.error === 0, counts };
}

function resolveSource(value, { file, root }) {
  const candidates = [path.resolve(root ?? path.dirname(file), value), path.resolve(path.dirname(file), value)];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function workspaceAt(dir) {
  try {
    return findWorkspace(dir);
  } catch {
    return null;
  }
}

/**
 * Validate one data file.
 *
 * @param {string} file
 * @param {{ workspace?: object|null, manifest?: object, contentSchema?: object,
 *           strict?: boolean, source?: string|null, template?: object|null,
 *           allSlugs?: Map<string, string[]> }} [options]
 * @returns {Promise<{ diagnostics: import("../core/diagnostics.mjs").Diagnostic[], summary: object }>}
 */
export async function checkDataFile(file, options = {}) {
  const abs = path.resolve(file);
  // A caller that names a workspace root without handing over the workspace (the build's
  // pre-check) still gets the workspace's asset root: check and build must resolve alike.
  const workspace = options.workspace ?? (typeof options.root === "string" ? workspaceAt(options.root) : null);
  const root = workspace?.root ?? null;
  const strict = Boolean(options.strict);

  if (CODE_FILE.test(abs)) {
    const diagnostics = [notJson(abs, root)];
    return { diagnostics, summary: summaryFor(abs, root, null, diagnostics) };
  }

  let text;
  try {
    text = await readFile(abs, "utf8");
  } catch (cause) {
    throw new UsageError(`cannot read ${relativise(abs, root)}`, {
      path: abs,
      hint: "Check the path; `vx lm list` prints the data files this workspace knows about.",
      cause,
    });
  }

  let dataFile;
  try {
    dataFile = parseJson(text, relativise(abs, root));
  } catch (error) {
    // A syntax error is one finding about one file, not a reason to abandon the run.
    const diagnostics = [
      diag("LM-E002", { path: relativise(abs, root), message: error.message, hint: error.hint, meta: { parse: true } }),
    ];
    return { diagnostics, summary: summaryFor(abs, root, null, diagnostics) };
  }

  const template = options.template
    ?? (options.manifest && options.contentSchema
      ? { manifest: options.manifest, contentSchema: options.contentSchema, assets: new Set(), assetList: [], labels: new Map() }
      : await loadTemplateContext(workspace ?? findWorkspace(path.dirname(abs))));

  const allSlugs = options.allSlugs
    ?? (workspace ? await collectSlugs(workspace.dirs.contentDir) : new Map([[dataFile.slug, [abs]]]));
  const workspaceAssets = workspaceAssetsOf(workspace);

  const ctx = {
    manifest: template.manifest,
    contentSchema: template.contentSchema,
    workspace,
    allSlugs,
    strict,
    file: abs,
    assets: template.assets ?? new Set(),
    assetList: template.assetList ?? [],
    labels: labelExpectations(template.manifest, template.labels ?? new Map(), dataFile.locale),
    // The same second root `ctx.asset()` has at build time: the workspace's assets directory,
    // or nothing at all outside a workspace (pack and template check build presets there).
    workspaceAssetsLabel: workspaceAssets?.label ?? null,
    hasWorkspaceAsset: (rel) => findWorkspaceAsset(workspaceAssets, rel) !== null,
  };

  const diagnostics = runRules(dataFile, ctx);

  const sourceRef = options.source ?? (typeof dataFile.source === "string" ? dataFile.source : null);
  if (sourceRef) {
    const sourceFile = resolveSource(sourceRef, { file: abs, root });
    if (!sourceFile && options.source) {
      throw new UsageError(`--source ${sourceRef} does not exist`, {
        path: sourceRef,
        hint: "Point --source at the author's copy file (Markdown or plain text), relative to the workspace root.",
      });
    }
    if (!sourceFile) {
      diagnostics.push(
        diag("LM-E002", {
          path: "/source",
          message: `the source file ${JSON.stringify(sourceRef)} does not exist`,
          hint: `Fix the path in ${quoteField("source")}, place the author's copy there, or remove the field to switch the fidelity rules off.`,
          meta: { source: sourceRef },
        }),
      );
    } else {
      const result = await checkFidelity(dataFile, {
        sourcePath: sourceFile,
        sourceText: await readFile(sourceFile, "utf8"),
        contentSchema: template.contentSchema,
        strict,
      });
      diagnostics.push(...(Array.isArray(result) ? result : result?.diagnostics ?? []));
    }
  }

  const finished = sortDiagnostics(
    applyStrict(diagnostics, strict).map((d) => ({
      ...d,
      meta: { ...(d.meta ?? {}), file: relativise(abs, root) },
    })),
  );
  return { diagnostics: finished, summary: summaryFor(abs, root, dataFile.slug, finished) };
}

/**
 * Validate every data file in the workspace's content directory.
 * @param {object} workspace the object `findWorkspace` returns
 */
export async function checkAll(workspace, options = {}) {
  const files = await listFiles(workspace.dirs.contentDir, { ext: [".json", ".mjs", ".cjs", ".js"] });
  return checkFiles(files, workspace, options);
}

async function checkFiles(files, workspace, options = {}) {
  const template = options.template ?? (await loadTemplateContext(workspace, { template: options.templateRef ?? null }));
  const allSlugs = options.allSlugs ?? (await collectSlugs(workspace.dirs.contentDir));
  const diagnostics = [];
  const summaries = [];
  for (const file of files) {
    const result = await checkDataFile(file, { ...options, workspace, template, allSlugs });
    diagnostics.push(...result.diagnostics);
    summaries.push(result.summary);
  }
  return { files: summaries, diagnostics: sortDiagnostics([...(template.notes ?? []), ...diagnostics]), template };
}

/** Positional arguments are paths, slugs, or file names inside the content directory. */
function resolveTargets(positionals, { workspace, cwd }) {
  const contentDir = workspace.dirs.contentDir;
  return positionals.map((arg) => {
    const candidates = [
      path.resolve(cwd, arg),
      path.resolve(contentDir, arg),
      path.resolve(contentDir, `${arg}.json`),
    ];
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (!found) {
      throw new UsageError(`no data file at ${arg}`, {
        path: arg,
        hint: `Pass a path, or the slug of a file in ${relativise(contentDir, workspace.root)}; \`vx lm list\` prints them.`,
      });
    }
    if (fs.statSync(found).isDirectory()) {
      throw new UsageError(`${arg} is a directory`, {
        path: arg,
        hint: "Name one data file, or run `vx lm check --all` for the whole content directory.",
      });
    }
    return found;
  });
}

function verdict(summaries, diagnostics) {
  const errors = diagnostics.filter((d) => d.severity === "error").length;
  const warnings = diagnostics.filter((d) => d.severity === "warning").length;
  const counted = `${plural(summaries.length, "file")}`;
  if (errors === 0 && warnings === 0) return `checked ${counted}: clean`;
  const parts = [];
  if (errors > 0) parts.push(plural(errors, "error"));
  if (warnings > 0) parts.push(plural(warnings, "warning"));
  return `checked ${counted}: ${parts.join(", ")} in ${plural(summaries.filter((s) => s.counts.error + s.counts.warning > 0).length, "file")}`;
}

/** Human output groups by file; the last line is the verdict. */
function humanSummaryFor(summaries, diagnostics) {
  return (reporter) => {
    if (summaries.length > 1) {
      reporter.table(
        summaries.map((s) => ({
          file: s.file,
          errors: s.counts.error === 0 ? "" : String(s.counts.error),
          warnings: s.counts.warning === 0 ? "" : String(s.counts.warning),
          verdict: s.counts.error > 0 ? "fails" : s.counts.warning > 0 ? "warns" : "clean",
        })),
        [{ key: "file" }, { key: "errors", align: "right" }, { key: "warnings", align: "right" }, { key: "verdict" }],
      );
    }
    reporter.info(verdict(summaries, diagnostics));
  };
}

/**
 * @param {{ args: { values: object, positionals: string[] }, reporter: object, cwd: string }} ctx
 * @returns {Promise<{ exitCode: number, payload: object, diagnostics: object[] }>}
 */
export async function cmdCheck(ctx) {
  const { args, reporter, cwd } = ctx;
  const values = args.values ?? {};
  const positionals = args.positionals ?? [];
  const strict = Boolean(values.strict);

  if (values.pair) {
    const pair = Array.isArray(values.pair) ? values.pair : [values.pair];
    if (pair.length !== 2) {
      throw new UsageError(`--pair takes two data files, got ${pair.length}`, {
        hint: "Write it as `vx lm check --pair content/guide-en.json content/guide-de.json`.",
      });
    }
    let workspace = null;
    try {
      workspace = findWorkspace(cwd);
    } catch {
      // A pair is compared file against file; the workspace only adds the build reports.
    }
    const [a, b] = pair.map((file) => path.resolve(cwd, file));
    const result = await checkPair(a, b, { workspace, strict });
    const diagnostics = sortDiagnostics(applyStrict(result.diagnostics, strict));
    const exitCode = exitCodeFor(diagnostics);
    return {
      exitCode,
      diagnostics,
      payload: {
        pair: result.pair,
        matched: result.matched,
        pages: result.pages,
        differences: result.differences,
        humanSummary: (r) => r.info(result.summary),
      },
    };
  }

  const workspace = findWorkspace(cwd);
  const everything = Boolean(values.all) || positionals.length === 0;
  if (values.all && positionals.length > 0) {
    reporter.warn(`--all checks the whole content directory; ignoring the ${plural(positionals.length, "named file")}`);
  }
  const targets = everything
    ? await listFiles(workspace.dirs.contentDir, { ext: [".json", ".mjs", ".cjs", ".js"] })
    : resolveTargets(positionals, { workspace, cwd });

  if (targets.length === 0) {
    return {
      exitCode: 0,
      diagnostics: [],
      payload: {
        files: [],
        humanSummary: (r) =>
          r.info(`no data files in ${relativise(workspace.dirs.contentDir, workspace.root)} — \`vx lm new <slug>\` writes the first one`),
      },
    };
  }

  reporter.step(`checking ${plural(targets.length, "file")} against ${workspace.config.lm?.template ?? "the workspace template"}`);

  const { files, diagnostics } = await checkFiles(targets, workspace, {
    strict,
    source: values.source ?? null,
    templateRef: values.template ?? null,
  });

  return {
    exitCode: exitCodeFor(diagnostics),
    diagnostics,
    payload: { files, humanSummary: humanSummaryFor(files, diagnostics) },
  };
}
