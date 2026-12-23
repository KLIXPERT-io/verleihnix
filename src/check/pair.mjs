// FR-017. Two editions of one magnet are a matched pair when a reader could hold them side
// by side: same template, same number of pages, same layout in every slot, same blocks in
// every page, and — once both are built — the same physical page map.

import path from "node:path";
import fs from "node:fs";
import { readFile } from "node:fs/promises";

import { UsageError } from "../core/errors.mjs";
import { diag } from "../core/diagnostics.mjs";
import { parseJson } from "../core/jsonfile.mjs";

const CODE_FILE = /\.(mjs|cjs|js|ts)$/i;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const quote = (v) => `"${v}"`;
const entries = (n) => `${n} page ${n === 1 ? "entry" : "entries"}`;

async function readEdition(file, workspace) {
  const abs = path.resolve(file);
  const label = path.basename(abs);
  if (CODE_FILE.test(abs)) {
    return {
      file: abs,
      label,
      spec: null,
      diagnostic: diag("LM-E201", {
        path: label,
        message: `${label} is a module; --pair compares two JSON data files`,
        hint: `Convert it with \`vx lm migrate ${label}\` first, then compare the two JSON files.`,
      }),
    };
  }
  let text;
  try {
    text = await readFile(abs, "utf8");
  } catch (cause) {
    throw new UsageError(`cannot read ${file}`, {
      path: abs,
      hint: "Pass two data files: `vx lm check --pair content/guide-en.json content/guide-de.json`.",
      cause,
    });
  }
  let spec = null;
  let diagnostic = null;
  try {
    spec = parseJson(text, label);
  } catch (error) {
    diagnostic = diag("LM-E002", { path: label, message: error.message, hint: error.hint });
  }
  return { file: abs, label, spec, diagnostic, report: readReport(abs, spec, workspace) };
}

/** The build report beside the PDF, when the edition has been built. */
function readReport(file, spec, workspace) {
  const outDir = workspace?.dirs?.outDir ?? path.resolve(path.dirname(file), "../out");
  const slug = typeof spec?.slug === "string" && spec.slug !== "" ? spec.slug : path.basename(file, ".json");
  const candidate = path.join(outDir, `${slug}.report.json`);
  if (!fs.existsSync(candidate)) return null;
  try {
    return JSON.parse(fs.readFileSync(candidate, "utf8"));
  } catch {
    // An unreadable report is the build's problem; the structural comparison still stands.
    return null;
  }
}

const pagesOf = (spec) => (Array.isArray(spec?.pages) ? spec.pages : []);
const idOf = (page, index) => (typeof page?.id === "string" ? page.id : `entry ${index + 1}`);
const blockTypes = (page) =>
  (Array.isArray(page?.blocks) ? page.blocks : []).map((b) => (b && typeof b.type === "string" ? b.type : "?"));

function nameOf(ref) {
  if (typeof ref !== "string") return null;
  const at = ref.lastIndexOf("@");
  return at > 0 ? ref.slice(0, at) : ref;
}

function difference(kind, pointer, page, message, hint, meta) {
  return {
    kind,
    path: pointer,
    page: page ?? null,
    message,
    diagnostic: diag("LM-E002", { path: pointer, message, hint, meta: { pair: kind, ...(meta ?? {}) } }),
  };
}

function compareTemplates(a, b, out) {
  const left = a.spec.template;
  const right = b.spec.template;
  if (left === right) return;
  if (nameOf(left) !== nameOf(right)) {
    out.push(
      difference(
        "template",
        "/template",
        null,
        `${a.label} is built on ${quote(left)}, ${b.label} on ${quote(right)}`,
        `Set both files' ${quote("template")} to the same package; two editions rendered by different templates cannot match page for page.`,
        { a: left, b: right },
      ),
    );
    return;
  }
  out.push(
    difference(
      "template-range",
      "/template",
      null,
      `${a.label} pins ${quote(left)}, ${b.label} pins ${quote(right)}`,
      `Write the same range in both files, so a template upgrade moves the editions together.`,
      { a: left, b: right },
    ),
  );
}

function compareStructure(a, b, out) {
  const left = pagesOf(a.spec);
  const right = pagesOf(b.spec);

  if (left.length !== right.length) {
    out.push(
      difference(
        "page-count",
        "/pages",
        null,
        `${a.label} has ${entries(left.length)}, ${b.label} has ${right.length}`,
        left.length > right.length
          ? `Add the missing ${entries(left.length - right.length)} to ${b.label}, in the same slots as ${a.label}, or drop them from ${a.label}.`
          : `Add the missing ${entries(right.length - left.length)} to ${a.label}, in the same slots as ${b.label}, or drop them from ${b.label}.`,
        { a: left.length, b: right.length },
      ),
    );
  }

  const common = Math.min(left.length, right.length);
  for (let i = 0; i < common; i += 1) {
    const pageA = left[i];
    const pageB = right[i];
    if (pageA?.layout !== pageB?.layout) {
      out.push(
        difference(
          "layout",
          `/pages/${i}/layout`,
          idOf(pageA, i),
          `page entry ${i + 1} is layout ${quote(pageA?.layout ?? "—")} in ${a.label} and ${quote(pageB?.layout ?? "—")} in ${b.label}`,
          `Set both entries to the same layout, or move the odd entry so the two sequences line up.`,
          { a: pageA?.layout ?? null, b: pageB?.layout ?? null },
        ),
      );
      continue;
    }
    const typesA = blockTypes(pageA);
    const typesB = blockTypes(pageB);
    if (typesA.join("|") === typesB.join("|")) continue;
    out.push(
      difference(
        "blocks",
        `/pages/${i}/blocks`,
        idOf(pageA, i),
        `page ${quote(idOf(pageA, i))} holds [${typesA.join(", ")}] in ${a.label} and [${typesB.join(", ")}] in ${b.label}`,
        typesA.length === typesB.length
          ? `Change the block types so both pages read in the same order; a translation swaps words, not blocks.`
          : `${typesA.length > typesB.length ? `${b.label} is missing ${plural(typesA.length - typesB.length, "block")}` : `${b.label} carries ${plural(typesB.length - typesA.length, "block")} the other does not`} — add or cut blocks until the two pages hold the same sequence.`,
        { a: typesA, b: typesB },
      ),
    );
  }
}

function compareMaps(a, b, out) {
  if (!a.report || !b.report) return false;
  const left = Array.isArray(a.report.entries) ? a.report.entries : [];
  const right = Array.isArray(b.report.entries) ? b.report.entries : [];
  if (a.report.total !== b.report.total) {
    out.push(
      difference(
        "total",
        "/pages",
        null,
        `${a.label} renders ${plural(a.report.total ?? left.length, "physical page")}, ${b.label} renders ${b.report.total ?? right.length}`,
        `Find the entry that spills below and cut copy there until both editions print the same number of pages.`,
        { a: a.report.total ?? null, b: b.report.total ?? null },
      ),
    );
  }
  const common = Math.min(left.length, right.length);
  for (let i = 0; i < common; i += 1) {
    const one = left[i];
    const other = right[i];
    if (one.start === other.start && one.end === other.end) continue;
    const span = (e) => (e.start === e.end ? `page ${e.start}` : `pages ${e.start}–${e.end}`);
    out.push(
      difference(
        "page-map",
        `/pages/${i}`,
        one.id ?? other.id ?? null,
        `entry ${quote(one.id ?? other.id ?? String(i + 1))} sits on ${span(one)} in ${a.label} and on ${span(other)} in ${b.label}`,
        one.end > one.start || other.end > other.start
          ? `The longer edition spills: cut copy on that entry, or set \`dense: true\` on a block that honours it, until it fits one page again.`
          : `Cut or add copy on the entries before it so both editions reach this entry on the same page.`,
        { a: { start: one.start, end: one.end }, b: { start: other.start, end: other.end } },
      ),
    );
  }
  return true;
}

/**
 * FR-017.
 * @param {string} a
 * @param {string} b
 * @param {{ workspace?: object|null }} [options]
 * @returns {Promise<{ pair: string[], matched: boolean, pages: number|null, compared: string[],
 *                     differences: object[], diagnostics: object[], summary: string }>}
 */
export async function checkPair(a, b, { workspace = null } = {}) {
  const left = await readEdition(a, workspace);
  const right = await readEdition(b, workspace);
  const pair = [left.file, right.file];

  const broken = [left, right].filter((e) => e.diagnostic).map((e) => e.diagnostic);
  if (broken.length > 0) {
    return {
      pair,
      matched: false,
      pages: null,
      compared: [],
      differences: [],
      diagnostics: broken,
      summary: `not compared: ${broken.length === 2 ? "neither file" : "one file"} could be read as a data file`,
    };
  }

  const differences = [];
  compareTemplates(left, right, differences);
  compareStructure(left, right, differences);
  const comparedMaps = compareMaps(left, right, differences);

  const compared = ["template", "page count", "layout sequence", "block sequence"];
  if (comparedMaps) compared.push("page map");

  const pages = pagesOf(left.spec).length;
  if (differences.length === 0) {
    return {
      pair,
      matched: true,
      pages,
      compared,
      differences: [],
      diagnostics: [],
      summary: `matched, ${plural(pages, "page")} each${comparedMaps ? " — structure and page map" : " — structure only; build both to compare the page map"}`,
    };
  }

  const diagnostics = differences.map((d) => d.diagnostic);
  const named = [...new Set(differences.map((d) => d.page).filter(Boolean))];
  return {
    pair,
    matched: false,
    pages,
    compared,
    differences: differences.map(({ diagnostic, ...rest }) => rest),
    diagnostics,
    summary: `not a matched pair: ${plural(differences.length, "difference")}${named.length > 0 ? ` on ${named.map((n) => quote(n)).join(", ")}` : ""}`,
  };
}
