// The build report (reportVersion 1) and the human page map printed beside it.
// Key order is fixed here rather than left to the caller: under --deterministic two builds of the
// same input must produce byte-identical report files, and an object literal is the cheapest
// stable sort there is.

import { readFileSync } from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { CheckError } from "../core/errors.mjs";
import { sortDiagnostics } from "../core/diagnostics.mjs";
import { readJson, stringifyJson } from "../core/jsonfile.mjs";
import { atomicWrite, mkdirp } from "../core/fsx.mjs";

const Ajv = Ajv2020.default ?? Ajv2020;
const formats = addFormats.default ?? addFormats;

const SCHEMA_URL = new URL("../../schema/report.schema.json", import.meta.url);

export const REPORT_VERSION = 1;

/** 1980-01-01T00:00:00Z — the ZIP epoch, and what `pack` uses when SOURCE_DATE_EPOCH is unset. */
const DEFAULT_EPOCH = Date.UTC(1980, 0, 1);

const PLAIN = new Proxy({}, { get: () => (s) => String(s) });

let compiled = null;

// Compiled on first use: importing this module must not touch the disk.
const LAST_BLOCK_SCHEMA = {
  type: "object",
  required: ["index", "type", "splits"],
  additionalProperties: false,
  description: "The entry's final block when it cannot split across pages — the one block whose move ends the spill.",
  properties: {
    index: { type: "integer", minimum: 0 },
    type: { type: "string", minLength: 1 },
    splits: { type: "boolean" },
  },
};

// schema/report.schema.json pins each overflow row to the four keys of Appendix B and
// forbids the rest, so the additive key is declared here, on the in-memory copy, rather
// than by editing a file this module only reads.
function withExtensions(schema) {
  const item = schema?.properties?.overflow?.items;
  if (item?.properties && item.additionalProperties === false) item.properties.lastBlock = LAST_BLOCK_SCHEMA;
  return schema;
}

function validator() {
  if (compiled) return compiled;
  const schema = withExtensions(JSON.parse(readFileSync(SCHEMA_URL, "utf8")));
  const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
  formats(ajv);
  compiled = ajv.compile(schema);
  return compiled;
}

const num = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);
const int = (value, fallback = 0) => (Number.isFinite(value) ? Math.round(value) : fallback);
const pt = (value) => Math.round(num(value) * 100) / 100;
const str = (value, fallback = "") => (typeof value === "string" && value !== "" ? value : fallback);

const ROLES = new Set(["cover", "contents", "body", "closing", "other"]);

/** FR-024. `SOURCE_DATE_EPOCH` in seconds, or the 1980 epoch. */
export function sourceDateEpoch(env = process.env) {
  const raw = env?.SOURCE_DATE_EPOCH;
  if (raw === undefined || raw === null || String(raw).trim() === "") return new Date(DEFAULT_EPOCH);
  const seconds = Number(String(raw).trim());
  if (!Number.isFinite(seconds) || seconds < 0) return new Date(DEFAULT_EPOCH);
  return new Date(Math.floor(seconds) * 1000);
}

/** ISO 8601, seconds precision, always UTC — Appendix B's `2026-09-18T15:00:00Z`. */
export function isoSeconds(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function normaliseEntry(entry) {
  const start = Math.max(1, int(entry?.start, 1));
  const end = Math.max(start, int(entry?.end, start));
  const role = ROLES.has(entry?.role) ? entry.role : null;
  const out = { id: str(entry?.id, "?"), layout: str(entry?.layout, "?"), role, start, end };
  // The body budget reading of the entry's first page (additive within reportVersion 1):
  // present only when the child measured it, so an older report round-trips unchanged.
  if (Number.isFinite(entry?.usedPt) && Number.isFinite(entry?.remainingPt)) {
    out.usedPt = pt(Math.max(0, entry.usedPt));
    out.remainingPt = pt(entry.remainingPt);
    // A page the layout sets absolutely (a cover) has no flow, so its 0 pt is "nothing to
    // measure", not "empty". Additive too, and written only when true.
    if (entry.absolute === true) out.absolute = true;
  }
  return out;
}

function normaliseToc(item) {
  const page = Number.isFinite(item?.page) ? Math.max(1, Math.round(item.page)) : null;
  // `seq` is the row's document-wide ordinal ("01".."NN"), additive within reportVersion 1.
  const seq = typeof item?.seq === "string" && item.seq !== "" ? { seq: item.seq } : {};
  return { id: str(item?.id, "?"), ...seq, title: typeof item?.title === "string" ? item.title : "", page };
}

// The block the spill hangs on, when it is one that cannot split. Additive within
// reportVersion 1 (Appendix B): a reader that knows the four keys keeps working.
function normaliseLastBlock(value) {
  if (!value || typeof value !== "object") return null;
  const type = str(value.type, "");
  if (type === "") return null;
  return { index: Math.max(0, int(value.index, 0)), type, splits: value.splits === true };
}

function normaliseOverflow(item) {
  const start = Math.max(1, int(item?.pages?.[0], 1));
  const end = Math.max(start + 1, int(item?.pages?.[1], start + 1));
  const lastBlock = normaliseLastBlock(item?.lastBlock);
  const out = {
    id: str(item?.id, "?"),
    layout: str(item?.layout, "?"),
    pages: [start, end],
    budgetPt: pt(item?.budgetPt),
  };
  if (lastBlock) out.lastBlock = lastBlock;
  return out;
}

function normaliseDiagnostic(d) {
  const out = {
    code: String(d?.code ?? ""),
    severity: d?.severity === "warning" || d?.severity === "env" ? d.severity : "error",
    path: d?.path === undefined || d?.path === null ? null : String(d.path),
    message: str(d?.message, "(no message)"),
    hint: str(d?.hint, "(no hint)"),
  };
  if (d?.meta && typeof d.meta === "object") out.meta = d.meta;
  return out;
}

// measureMs and renderMs lead; anything else a pass wants to record (verifyMs) follows, sorted,
// so the key order of `timings` is a property of the report and not of the caller.
function normaliseTimings(timings, deterministic) {
  const source = timings && typeof timings === "object" ? timings : {};
  const out = {
    measureMs: deterministic ? 0 : num(source.measureMs),
    renderMs: deterministic ? 0 : num(source.renderMs),
  };
  for (const key of Object.keys(source).sort()) {
    if (key === "measureMs" || key === "renderMs") continue;
    if (!Number.isFinite(source[key])) continue;
    out[key] = deterministic ? 0 : source[key];
  }
  return out;
}

/**
 * schema/report.schema.json, field for field. Idempotent: feeding a report back through it changes nothing,
 * which is what lets `writeReport` normalise whatever the child handed up.
 *
 * @param {{ slug: string, template?: object, page?: object, total?: number, entries?: object[],
 *           toc?: object[], overflow?: object[], diagnostics?: object[], pdf?: object,
 *           timings?: object, builtAt?: string|Date, deterministic?: boolean, env?: object }} fields
 */
export function makeReport({
  slug,
  template,
  page,
  total,
  entries = [],
  toc = [],
  overflow = [],
  diagnostics = [],
  pdf,
  timings,
  builtAt,
  deterministic = false,
  env = process.env,
} = {}) {
  const id = str(slug, "untitled");
  const rows = (Array.isArray(entries) ? entries : []).map(normaliseEntry);
  const size = typeof page?.size === "string" ? page.size : "custom";
  const pdfFile = path.basename(str(pdf?.file, `${id}.pdf`));

  return {
    reportVersion: REPORT_VERSION,
    slug: id,
    template: { name: str(template?.name, "unknown"), version: str(template?.version, "0.0.0") },
    page: { size, w: num(page?.w), h: num(page?.h) },
    total: Math.max(0, int(total, rows.reduce((max, e) => Math.max(max, e.end), 0))),
    entries: rows,
    toc: (Array.isArray(toc) ? toc : []).map(normaliseToc),
    overflow: (Array.isArray(overflow) ? overflow : []).map(normaliseOverflow),
    diagnostics: sortDiagnostics(Array.isArray(diagnostics) ? diagnostics : []).map(normaliseDiagnostic),
    pdf: { file: pdfFile, bytes: Math.max(0, int(pdf?.bytes)), sha256: str(pdf?.sha256, "") },
    timings: normaliseTimings(timings, deterministic),
    // Under --deterministic the clock is not an input: the timestamp comes from SOURCE_DATE_EPOCH
    // whatever the caller passed, or two builds of the same file differ in one line.
    builtAt: deterministic ? isoSeconds(sourceDateEpoch(env)) : isoSeconds(builtAt ?? new Date()),
  };
}

/** @returns {{ ok: boolean, errors: Array<{ path: string, message: string }> }} */
export function validateReport(report) {
  const validate = validator();
  const ok = validate(report) === true;
  const errors = ok
    ? []
    : (validate.errors ?? []).map((e) => ({
        path: e.instancePath === "" ? "/" : e.instancePath,
        message: `${e.message}${e.params?.additionalProperty ? ` ("${e.params.additionalProperty}")` : ""}`,
      }));
  return { ok, errors };
}

export function reportPath(outDir, slug) {
  return path.join(outDir, `${slug}.report.json`);
}

/**
 * Normalises, validates against schema/report.schema.json, and writes `<slug>.report.json`.
 * @returns {Promise<string>} the path written
 */
export async function writeReport(report, outDir) {
  const normalised = makeReport(report ?? {});
  const { ok, errors } = validateReport(normalised);
  if (!ok) {
    throw new CheckError(
      `the build report for "${normalised.slug}" does not match schema/report.schema.json: ${errors
        .map((e) => `${e.path} ${e.message}`)
        .join("; ")}`,
      {
        hint: "This is an engine bug, not a data-file problem. Re-run with --verbose and report the child's output.",
      },
    );
  }
  await mkdirp(outDir);
  const file = reportPath(outDir, normalised.slug);
  await atomicWrite(file, stringifyJson(normalised));
  return file;
}

/**
 * @param {string} target `<outDir>` with a slug, or the path of a report file
 * @param {string} [slug]
 */
export async function readReport(target, slug) {
  const file = slug === undefined ? target : reportPath(target, slug);
  let raw;
  try {
    raw = await readJson(file);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.cause?.code === "ENOENT") {
      throw new CheckError(`no build report at ${file}`, {
        path: file,
        hint: `Run \`vx lm build ${slug ?? path.basename(file, ".report.json")}\` first; the report is written beside the PDF.`,
        cause: error,
      });
    }
    throw error;
  }
  if (raw?.reportVersion !== REPORT_VERSION) {
    throw new CheckError(`${file} is reportVersion ${raw?.reportVersion ?? "unknown"}, not ${REPORT_VERSION}`, {
      path: file,
      hint: "Rebuild the magnet with this version of vx; reports are not migrated.",
    });
  }
  return raw;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "? B";
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  const units = ["kB", "MB", "GB"];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function formatMs(ms) {
  if (!Number.isFinite(ms)) return "?";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

/**
 * The page map, one line per entry, aligned so a 16-page document reads in two seconds:
 * a gutter that only a spilled entry writes in, the physical page range, the entry id,
 * the layout, and the reason a line is interesting.
 *
 * @param {object} report
 * @param {{ colour?: object, indent?: string }} [options]
 * @returns {string[]}
 */
export function formatPageMap(report, { colour = PLAIN, indent = "  " } = {}) {
  const entries = report?.entries ?? [];
  if (entries.length === 0) return [];
  const spills = new Map((report?.overflow ?? []).map((o) => [o.id, o]));

  const rows = entries.map((entry) => {
    const end = entry.end ?? entry.start;
    const span = end - entry.start + 1;
    const spill = spills.get(entry.id) ?? null;
    // `used / budget pt` of the entry's first page — the number an author cuts copy against.
    // A page set absolutely has no such number; `—` says so instead of claiming 0 pt.
    const measured = Number.isFinite(entry.usedPt) && Number.isFinite(entry.remainingPt);
    const pinned = measured && entry.absolute === true;
    const budget = !measured
      ? ""
      : pinned
        ? "—"
        : `${Math.round(entry.usedPt)} / ${Math.round(entry.usedPt + entry.remainingPt)} pt`;
    return {
      spill,
      pages: span > 1 ? `${entry.start}–${end}` : String(entry.start),
      id: String(entry.id),
      layout: String(entry.layout ?? ""),
      budget,
      over: measured && !pinned && entry.remainingPt < 0,
      note: spill
        ? `spills onto ${span} pages, body budget ${spill.budgetPt} pt`
        : span > 1
          ? `flows across ${span} pages`
          : "",
    };
  });

  const width = (key, header) => Math.max(header.length, ...rows.map((r) => r[key].length));
  const wPages = width("pages", "pages");
  const wId = width("id", "entry");
  const wLayout = width("layout", "layout");
  const anyBudget = rows.some((r) => r.budget !== "");
  const wBudget = anyBudget ? width("budget", "body") : 0;

  const lines = [
    colour.dim(
      `${indent}  ${"pages".padStart(wPages)}  ${"entry".padEnd(wId)}  ${"layout".padEnd(wLayout)}${anyBudget ? `  ${"body".padStart(wBudget)}` : ""}`.trimEnd(),
    ),
  ];
  for (const row of rows) {
    const gutter = row.spill ? colour.red("!") : " ";
    const pages = row.spill ? colour.red(row.pages.padStart(wPages)) : row.pages.padStart(wPages);
    const budget = anyBudget ? `  ${row.over ? colour.red(row.budget.padStart(wBudget)) : row.budget.padStart(wBudget)}` : "";
    const note = row.note === "" ? "" : `  ${row.spill ? colour.red(row.note) : colour.dim(row.note)}`;
    lines.push(`${indent}${gutter} ${pages}  ${row.id.padEnd(wId)}  ${row.layout.padEnd(wLayout)}${budget}${note}`.trimEnd());
  }
  return lines;
}

/**
 * The whole per-document block: headline, page map, timings and the paths that were written.
 * Shared by `build` and `build --watch` so a rebuild looks exactly like a build.
 *
 * @param {object} report
 * @param {{ colour?: object, indent?: string, prefix?: string, pdfPath?: string,
 *           reportPath?: string, boxesPath?: string, wallMs?: number }} [options]
 * @returns {string[]}
 */
export function formatReportBlock(
  report,
  { colour = PLAIN, indent = "  ", prefix = "", pdfPath = null, reportPath: reportFile = null, boxesPath = null, wallMs = null } = {},
) {
  const spills = report?.overflow?.length ?? 0;
  const head = [
    prefix ? colour.dim(prefix) : null,
    colour.bold(String(report?.slug ?? "?")),
    `${report?.total ?? 0} pages`,
    report?.pdf?.bytes ? formatBytes(report.pdf.bytes) : null,
    spills > 0 ? colour.red(`${spills} spilled`) : null,
  ]
    .filter(Boolean)
    .join("  ");

  const lines = [head, ...formatPageMap(report, { colour, indent })];

  const measured = num(report?.timings?.measureMs) + num(report?.timings?.renderMs) > 0;
  const timing = measured
    ? `measure ${formatMs(report.timings.measureMs)} · render ${formatMs(report.timings.renderMs)}`
    : Number.isFinite(wallMs)
      ? `built in ${formatMs(wallMs)}`
      : null;
  const footer = [timing, pdfPath, reportFile, boxesPath].filter(Boolean).join("  ·  ");
  if (footer) lines.push(colour.dim(`${indent}${footer}`));
  return lines;
}
