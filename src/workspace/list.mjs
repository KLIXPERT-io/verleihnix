import fs from "node:fs";
import path from "node:path";
import { diag, exitCodeFor } from "../core/diagnostics.mjs";
import { CONFIG_FILENAME } from "./config.mjs";
import { describeManifest } from "../store/store.mjs";
import { findWorkspace, resolveTemplate, shadowDiagnostics } from "./resolve.mjs";

const NOOP = { step() {}, info() {}, warn() {}, table() {} };

const COLUMNS = ["slug", "template", "locale", { key: "pages", align: "right" }, "pdf", { key: "built", align: "right" }];

function statOr(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function readSpec(file) {
  try {
    return { spec: JSON.parse(fs.readFileSync(file, "utf8")), error: null };
  } catch (error) {
    return { spec: null, error: error instanceof SyntaxError ? "invalid JSON" : error.message };
  }
}

/**
 * One row per content/<slug>.json: what it declares, and whether the PDF next to it is still the
 * PDF of that file.
 */
export function listMagnets(workspace) {
  const { contentDir, outDir } = workspace.dirs;
  let names;
  try {
    names = fs.readdirSync(contentDir);
  } catch {
    return [];
  }
  const rows = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json") || name.endsWith(".report.json")) continue;
    const file = path.join(contentDir, name);
    const dataStat = statOr(file);
    if (!dataStat?.isFile()) continue;
    const { spec, error } = readSpec(file);
    const slug = spec?.slug ?? name.slice(0, -".json".length);
    const pdfFile = path.join(outDir, `${slug}.pdf`);
    const pdfStat = statOr(pdfFile);
    const reportFile = path.join(outDir, `${slug}.report.json`);
    const report = statOr(reportFile) ? readSpec(reportFile).spec : null;

    rows.push({
      slug,
      file,
      error,
      template: spec?.template ?? null,
      locale: spec?.locale ?? null,
      pages: Array.isArray(spec?.pages) ? spec.pages.length : null,
      modified: new Date(dataStat.mtimeMs).toISOString(),
      pdf: pdfStat
        ? {
            file: pdfFile,
            bytes: pdfStat.size,
            builtAt: new Date(pdfStat.mtimeMs).toISOString(),
            fresh: pdfStat.mtimeMs >= dataStat.mtimeMs,
          }
        : null,
      report: report ? { total: report.total ?? null, builtAt: report.builtAt ?? null } : null,
    });
  }
  return rows;
}

function legacySpecs(contentDir) {
  try {
    return fs.readdirSync(contentDir).filter((n) => n.endsWith(".mjs") || n.endsWith(".js")).sort();
  } catch {
    return [];
  }
}

function tableRow(row) {
  return {
    slug: row.slug,
    template: row.error ? `! ${row.error}` : (row.template ?? "—"),
    locale: row.locale ?? "—",
    pages: row.pages === null ? "—" : String(row.pages),
    pdf: row.pdf ? (row.pdf.fresh ? "ok" : "stale") : "—",
    built: row.report?.total ? `${row.report.total} pp` : "—",
  };
}

/** @param {{ args: { values: object, positionals: string[] }, reporter: object, cwd: string }} ctx */
export async function cmdList(ctx) {
  const reporter = ctx.reporter ?? NOOP;
  const workspace = findWorkspace(ctx.cwd);
  const rows = listMagnets(workspace);

  let template = null;
  const diagnostics = [];
  try {
    const resolved = await resolveTemplate(workspace.config, { cwd: ctx.cwd, root: workspace.root, env: ctx.env ?? process.env });
    diagnostics.push(...shadowDiagnostics(resolved));
    const { title, customer, purpose } = describeManifest("template", resolved.manifest);
    const presets = (resolved.manifest.presets ?? []).map((p) => ({ id: p.id, displayName: p.displayName ?? null }));
    const locales = (resolved.manifest.locales ?? []).map((l) => l.code);
    template = { name: resolved.name, version: resolved.version, ref: resolved.ref, file: resolved.file, origin: resolved.origin, title, customer, purpose, presets, locales };
    reporter.info(`${template.name}@${template.version}  (${template.ref}${resolved.origin === "store" ? ", from the shared folder" : ""})`);
    if (purpose) reporter.info(`  purpose   ${purpose}`);
    if (presets.length > 0) reporter.info(`  presets   ${presets.map((p) => p.id).join(", ")}`);
    if (locales.length > 0) reporter.info(`  locales   ${locales.join(", ")}${workspace.lm.locale ? `  (default ${workspace.lm.locale})` : ""}`);
  } catch (error) {
    // A workspace whose package is missing still has content worth listing, so the listing
    // survives — but an agent reads stdout only (FR-022), so the failure has to travel in the
    // payload rather than as a stderr warning: `template: null` alone reads as "no template
    // configured". Exit 1, not 2: the command's own flags and arguments are fine; what does not
    // validate is the workspace, which is exactly what exit 1 means (contract §2). Every other
    // command that needs the package fails outright, so "list exits 0" was the odd one out.
    const [headline, ...detail] = String(error.message).split("\n");
    diagnostics.push(
      diag("LM-E009", {
        path: workspace.configPath,
        message: `${headline} — \`lm.template\` in ${CONFIG_FILENAME} does not resolve to a package`,
        hint: error.hint ?? undefined,
        meta: { template: workspace.lm?.template ?? null, detail: String(error.message) },
      }),
    );
    // The "searched: … found: …" tail only reads as a whole, so a human keeps the whole text.
    if (detail.length > 0) reporter.info(String(error.message));
  }

  const legacy = legacySpecs(workspace.dirs.contentDir);
  if (rows.length === 0) {
    reporter.info("no content yet");
    if (legacy.length > 0) reporter.info(`${legacy.length} legacy spec(s) in content/ — run \`vx lm migrate\``);
    return {
      exitCode: exitCodeFor(diagnostics),
      payload: { root: workspace.root, template, magnets: [], legacy },
      diagnostics,
    };
  }

  reporter.table(rows.map(tableRow), COLUMNS);
  const stale = rows.filter((r) => r.pdf && !r.pdf.fresh).length;
  const unbuilt = rows.filter((r) => !r.pdf).length;
  if (stale > 0 || unbuilt > 0) {
    reporter.info(`${rows.length} magnet(s): ${unbuilt} never built, ${stale} older than their data file — \`vx lm build --all\``);
  }
  if (legacy.length > 0) reporter.info(`${legacy.length} legacy spec(s) in content/ — run \`vx lm migrate\``);

  return {
    exitCode: exitCodeFor(diagnostics),
    payload: { root: workspace.root, template, magnets: rows, legacy },
    diagnostics,
  };
}
