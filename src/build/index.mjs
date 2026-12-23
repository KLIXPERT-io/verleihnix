// The build orchestrator. One child process per data file, always — even for a single file:
// @react-pdf/renderer 4.x leaks font subsets between documents rendered in the same process, so
// the second magnet in a run comes out with the first one's glyph table. A process boundary is the
// only reliable reset, and it costs a few hundred milliseconds.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CheckError, EXIT, EnvError, UsageError } from "../core/errors.mjs";
import { applyStrict, diag, exitCodeFor, sortDiagnostics } from "../core/diagnostics.mjs";
import { mkdirp } from "../core/fsx.mjs";
import { findWorkspace, resolveTemplate, shadowDiagnostics } from "../workspace/resolve.mjs";
import { checkDataFile } from "../check/index.mjs";
import { formatMs, formatReportBlock, makeReport, reportPath, writeReport } from "./report.mjs";

const CHILD = fileURLToPath(new URL("./child.mjs", import.meta.url));

const PLAIN = new Proxy({}, { get: () => (s) => String(s) });

const NOOP = {
  isJson: false,
  isVerbose: false,
  isQuiet: false,
  colour: PLAIN,
  step() {},
  info() {},
  warn() {},
  error() {},
  table() {},
  diagnostics() {},
};

/** A child that has not printed its report in five minutes is wedged, not slow. */
const CHILD_TIMEOUT_MS = 300_000;

/** Enough stderr to explain a crash, not enough to hold a runaway log in memory. */
const STDERR_LINES = 400;
const STDERR_TAIL = 20;

const colourOf = (reporter) => reporter?.colour ?? PLAIN;

const isPathish = (value) => value.includes("/") || value.includes("\\") || value.toLowerCase().endsWith(".json");

const slugOf = (file) => path.basename(file).replace(/\.json$/i, "");

/**
 * The locale a data file declares, or null when it declares none. Unreadable or malformed JSON is
 * not this function's problem: the child opens the same file and reports it properly.
 */
function declaredLocale(dataFile) {
  try {
    const spec = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    const value = spec?.locale;
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
}

/**
 * FR-019. A document's own `locale` decides how it is rendered — chrome labels, `/Lang`, the lot.
 * The workspace default is a default: it applies to files that declare nothing. Only an explicit
 * `--locale` outranks the file, and when it does we say so rather than silently translating a
 * German magnet into English chrome.
 *
 * Returns the value to hand the child as `options.locale`; null means "use the file's own".
 */
function resolveChildLocale({ dataFile, slug, options, reporter }) {
  const str = (v) => (typeof v === "string" && v !== "" ? v : null);
  const explicit = str(options.locale);
  const declared = declaredLocale(dataFile);
  if (explicit) {
    if (declared && declared !== explicit) {
      reporter.warn(`${slug}: rendering in "${explicit}" (--locale); the data file declares "${declared}"`);
    }
    return explicit;
  }
  return declared ? null : str(options.defaultLocale);
}

const rel = (from, file) => {
  const value = path.relative(from, file);
  return value === "" || value.startsWith("..") ? file : value;
};

/** Cap the pool at what this machine can actually run in parallel. */
export function clampJobs(value) {
  const max = typeof os.availableParallelism === "function" ? os.availableParallelism() : 4;
  const n = Number.isFinite(value) ? Math.floor(value) : 1;
  return Math.min(Math.max(n, 1), Math.max(max, 1));
}

export async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

// The child prints one JSON document, but a template that console.logs writes to the same pipe.
// The report is the last thing printed, so the last parseable suffix is the report.
export function extractJson(text) {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  try {
    const value = JSON.parse(trimmed);
    if (value && typeof value === "object") return value;
  } catch {
    // fall through to the line scan
  }
  const lines = trimmed.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trimStart().startsWith("{")) continue;
    try {
      const value = JSON.parse(lines.slice(i).join("\n"));
      if (value && typeof value === "object") return value;
    } catch {
      continue;
    }
  }
  // Noise after the report as well as before it: the report is then one whole line.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].trimStart().startsWith("{")) continue;
    try {
      const value = JSON.parse(lines[i]);
      if (value && typeof value === "object" && ("report" in value || "ok" in value)) return value;
    } catch {
      continue;
    }
  }
  return null;
}

function childFailure({ slug, dataFile, code, signal, stderr, timedOut }) {
  const tail = stderr.slice(-STDERR_TAIL);
  const why = timedOut
    ? `did not finish within ${Math.round(CHILD_TIMEOUT_MS / 1000)}s and was killed`
    : signal
      ? `was killed by ${signal}`
      : `exited with code ${code}`;
  const detail = tail.length > 0 ? `\n${tail.map((line) => `    ${line}`).join("\n")}` : "";
  return new CheckError(`building "${slug}" failed: the render process ${why} without printing a report${detail}`, {
    path: dataFile,
    hint: timedOut
      ? "A layout or block is looping. Run `vx lm build <slug> --verbose` and look at the last page the child measured."
      : "Run `vx lm build <slug> --verbose` to see the child's own output; a throw inside a layout or a block is the usual cause.",
  });
}

export function runChild({ payloadFile, slug, reporter, env }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(process.execPath, [CHILD, "--payload", payloadFile], {
        stdio: ["ignore", "pipe", "pipe"],
        env,
      });
    } catch (error) {
      reject(error);
      return;
    }

    const out = [];
    const stderr = [];
    let pending = "";
    let timedOut = false;

    // The ring buffer is for the crash report; the line itself is shown as it arrives. A template's
    // `console.error` (and its `console.log`, which the child redirects to stderr) is the only
    // debugging tool it has, so it is never hidden behind --verbose — only --quiet silences it.
    const keep = (line) => {
      stderr.push(line);
      if (stderr.length > STDERR_LINES) stderr.shift();
      if (typeof reporter.forward === "function") reporter.forward(`${slug} | ${line}`);
      else if (reporter.isVerbose) reporter.step(`${slug} | ${line}`);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) keep(line);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    }, CHILD_TIMEOUT_MS);
    timer.unref();

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(
        error?.code === "ENOENT"
          ? new EnvError(`cannot start the render process (${CHILD})`, {
              path: CHILD,
              hint: "Reinstall verleihnix; src/build/child.mjs did not ship with this install. `vx doctor` shows the rest.",
              cause: error,
            })
          : error,
      );
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (pending !== "") keep(pending);
      resolve({ stdout: out.join(""), stderr, code, signal, timedOut });
    });
  });
}

// pack.mjs calls buildOne(dataFile, { packageFile, … }); lint.mjs probes the signature and may
// call buildOne(packageFile, dataFile, { outDir }). Both forms land here, and so does a single
// bag, so neither caller can be broken by a signature that is none of its business.
function normaliseArgs(a, b, c) {
  if (a && typeof a === "object") return { ...a };
  if (typeof a === "string" && typeof b === "string") {
    const packageFirst = a.toLowerCase().endsWith(".lm") || !b.toLowerCase().endsWith(".lm");
    const packageFile = packageFirst ? a : b;
    const dataFile = packageFirst ? b : a;
    return { ...(c ?? {}), packageFile, dataFile };
  }
  return { ...(b ?? {}), dataFile: a };
}

/**
 * Build one data file in its own process. The signature `pack` and `lint` depend on; it needs no
 * workspace, only three absolute paths.
 *
 * @param {string|object} a absolute path of the data file, or the whole argument bag
 * @param {object} [b] `{ packageFile, outDir, options, reporter }`
 * @param {object} [c]
 * @returns {Promise<{ report: object|null, diagnostics: object[], exitCode: number,
 *                     slug: string, dataFile: string, pdfPath: string|null,
 *                     reportPath: string|null, ms: number }>}
 */
export async function buildOne(a, b, c) {
  const args = normaliseArgs(a, b, c);
  const reporter = args.reporter ?? NOOP;
  const options = { strict: false, verify: false, deterministic: false, allowOverflow: false, dumpBoxes: false, locale: null, defaultLocale: null, ...(args.options ?? {}) };

  for (const key of ["dataFile", "packageFile", "outDir"]) {
    if (typeof args[key] !== "string" || args[key] === "") {
      throw new UsageError(`buildOne needs ${key}`, {
        hint: "Call buildOne(dataFile, { packageFile, outDir, options }) with absolute paths.",
      });
    }
  }

  const dataFile = path.resolve(args.dataFile);
  const packageFile = path.resolve(args.packageFile);
  const outDir = path.resolve(args.outDir);
  const slug = slugOf(dataFile);

  if (!fs.existsSync(CHILD)) {
    throw new EnvError("the render process is missing from this install", {
      path: CHILD,
      hint: "Reinstall verleihnix; src/build/child.mjs did not ship. `vx doctor` shows the rest.",
    });
  }

  // The child knows one locale field, and it means "render in this". Precedence is settled here,
  // where the data file is readable; `defaultLocale` is a parent-side concept and stays behind.
  const { defaultLocale: _workspaceDefault, ...childOptions } = options;
  childOptions.locale = resolveChildLocale({ dataFile, slug, options, reporter });

  await mkdirp(outDir);
  const payloadFile = path.join(os.tmpdir(), `vx-build-${process.pid}-${randomBytes(6).toString("hex")}.json`);
  const env = { ...process.env };
  if (options.deterministic && !env.SOURCE_DATE_EPOCH) env.SOURCE_DATE_EPOCH = "315532800";

  const started = Date.now();
  let outcome;
  try {
    await fsp.writeFile(payloadFile, `${JSON.stringify({ packageFile, dataFile, outDir, options: childOptions })}\n`);
    reporter.step(`spawning ${path.basename(CHILD)} for ${slug}`);
    outcome = await runChild({ payloadFile, slug, reporter, env });
  } finally {
    await fsp.rm(payloadFile, { force: true });
  }

  const ms = Date.now() - started;
  const doc = extractJson(outcome.stdout);
  if (!doc) {
    throw childFailure({ slug, dataFile, code: outcome.code, signal: outcome.signal, stderr: outcome.stderr, timedOut: outcome.timedOut });
  }

  const raw = doc.report ?? null;
  let diagnostics = mergeDiagnostics(doc.diagnostics, raw?.diagnostics);

  if (!raw) {
    if (diagnostics.some((d) => d.severity === "error")) {
      return { report: null, diagnostics, exitCode: EXIT.FAIL, slug, dataFile, pdfPath: null, reportPath: null, ms };
    }
    throw new CheckError(
      `building "${slug}" failed: ${doc.error?.message ?? "the render process reported no page map"}`,
      {
        code: doc.error?.code ?? null,
        path: doc.error?.path ?? dataFile,
        hint:
          doc.error?.hint
          ?? "Run `vx lm build <slug> --verbose` to see the child's own output; a throw inside a layout or a block is the usual cause.",
      },
    );
  }

  const report = makeReport({ ...raw, slug: raw.slug ?? slug, deterministic: options.deterministic, env });
  diagnostics = decorateOverflow(diagnostics, report);
  diagnostics = applyStrict(diagnostics, options.strict);
  if (options.allowOverflow) {
    // --allow-overflow means "show me the spill and let me look at the PDF", so the finding stays
    // in the report and only its severity moves. Exit codes follow severity everywhere else.
    diagnostics = diagnostics.map((d) => (d.code === "LM-E004" && d.severity === "error" ? { ...d, severity: "warning" } : d));
  }
  diagnostics = sortDiagnostics(diagnostics);
  report.diagnostics = diagnostics;

  const written = await writeReport(report, outDir);
  const pdfPath = path.join(outDir, report.pdf.file);
  if (!fs.existsSync(pdfPath)) {
    throw new CheckError(`building "${slug}" reported ${report.total} pages but wrote no PDF at ${pdfPath}`, {
      path: pdfPath,
      hint: "Check that --out points at a writable directory, then re-run with --verbose.",
    });
  }

  // The child writes `<slug>.boxes.json` beside the PDF under --dump-boxes; the path is a
  // function of the slug, so the child's stdout envelope does not carry it.
  const boxesCandidate = path.join(outDir, `${report.slug}.boxes.json`);
  const boxesPath = options.dumpBoxes && fs.existsSync(boxesCandidate) ? boxesCandidate : null;

  return { report, diagnostics, exitCode: exitCodeFor(diagnostics), slug, dataFile, pdfPath, reportPath: written, boxesPath, ms };
}

const keyOf = (d) => `${d.code} ${d.path ?? ""} ${d.message}`;

/**
 * Collapse the copies of one finding a single document produces — the child prints its
 * diagnostics beside the report, and `check` may have seen the same thing first. Identity is
 * scoped to one document: `/pages/1` in two magnets is two findings, not one, and dropping
 * either loses the record of which magnet is affected while the summary still counts both.
 */
function mergeDiagnostics(...lists) {
  return dedupe(lists, keyOf);
}

function dedupe(lists, key) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const d of Array.isArray(list) ? list : []) {
      if (!d || typeof d.code !== "string") continue;
      const id = key(d);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(d);
    }
  }
  return out;
}

/**
 * Stamp a document's findings with the slug they belong to so the merged list of a multi-magnet
 * run stays readable. `meta.slug` carries it for machines; the message prefix carries it for the
 * human printer, which shows only severity, code, path and message. Copies, never the originals:
 * the per-file report is already written and keeps its own wording.
 */
function labelDiagnostics(list, slug, { prefix }) {
  return list.map((d) => ({
    ...d,
    message: prefix ? `${slug}: ${d.message}` : d.message,
    meta: { ...(d.meta ?? {}), slug: d.meta?.slug ?? slug },
  }));
}

// FR-020. The report's `overflow` is the measured truth; the diagnostic is how a person and an
// agent hear about it. If the child already said it, we do not say it twice.
/**
 * A page that is still placeholder text has not overflowed in any sense the author can act on —
 * the scaffold's guidance runs longer than the copy that will replace it, and telling someone to
 * cut copy they have not written yet is noise. So on a page that still carries LM-W005, the spill
 * becomes a warning naming the real next step. `--strict` still refuses the document, because
 * LM-W005 is itself promoted there (FR-013).
 *
 * This runs in the orchestrator, not in `buildOne`: the placeholder finding comes from the check
 * pass and the spill from the render, and the two only meet here. Keyed by slug as well as path,
 * so a placeholder in one magnet cannot excuse a spill in another.
 */
function demotePlaceholderOverflow(diagnostics) {
  const key = (d) => `${d.meta?.slug ?? ""} ${d.path ?? ""}`;
  const held = diagnostics.filter((d) => d.code === "LM-W005" && typeof d.path === "string");
  const placeheld = new Set(held.map(key));
  // A contents page carries no copy of its own — it draws the other entries' toc titles — so it
  // spills on their placeholders, never on anything at its own pointer.
  const scaffolded = new Set(held.map((d) => d.meta?.slug ?? ""));
  if (placeheld.size === 0) return diagnostics;
  return diagnostics.map((d) => {
    if (d.code !== "LM-E004" || d.severity !== "error") return d;
    const derived = d.meta?.role === "contents" || d.meta?.layout === "contents";
    if (!placeheld.has(key(d)) && !(derived && scaffolded.has(d.meta?.slug ?? ""))) return d;
    return {
      ...d,
      severity: "warning",
      message: `${d.message} — but this page is still placeholder text`,
      hint: "Replace the TODO placeholders with the supplied copy and build again. The scaffold's guidance is longer than the copy that replaces it, so this spill is expected until then.",
    };
  });
}

function decorateOverflow(diagnostics, report) {
  if (!report.overflow || report.overflow.length === 0) return diagnostics;
  const already = diagnostics.filter((d) => d.code === "LM-E004");
  const spoken = (id) => already.some((d) => d.meta?.id === id || d.message.includes(`"${id}"`));
  const extra = [];
  for (const spill of report.overflow) {
    if (spoken(spill.id)) continue;
    const index = report.entries.findIndex((e) => e.id === spill.id);
    const ordinal = index >= 0 ? index + 1 : null;
    extra.push(
      diag("LM-E004", {
        path: index >= 0 ? `/pages/${index}` : "/pages",
        message:
          `page entry ${ordinal ?? "?"} ("${spill.id}", layout "${spill.layout}") spans `
          + `${spill.pages[1] - spill.pages[0] + 1} physical pages (body budget ${spill.budgetPt} pt)`,
        meta: { id: spill.id, layout: spill.layout, pages: spill.pages, budgetPt: spill.budgetPt, slug: report.slug },
      }),
    );
  }
  return extra.length === 0 ? diagnostics : [...diagnostics, ...extra];
}

async function runCheck(file, { cwd, root, strict, reporter }) {
  try {
    const result = await checkDataFile(file, { cwd, root, strict });
    const list = Array.isArray(result) ? result : (result?.diagnostics ?? []);
    return list.filter((d) => d && typeof d.code === "string");
  } catch (error) {
    // A validator that cannot run must not stop a render; the build itself is the harder gate.
    reporter.warn(`could not validate ${path.basename(file)} before building (${error.message})`);
    return [];
  }
}

/**
 * Build a list of data files. FR-019: one child each, `--jobs N` of them at a time.
 *
 * @param {string[]} files absolute paths of data files
 * @param {{ packageFile: string, outDir: string, reporter?: object, jobs?: number,
 *           strict?: boolean, verify?: boolean, deterministic?: boolean, allowOverflow?: boolean,
 *           locale?: string|null, defaultLocale?: string|null, cwd?: string, root?: string,
 *           assetsDir?: string|null, check?: boolean,
 *           template?: { name: string, version: string }|null }} options
 * @returns {Promise<{ reports: object[], diagnostics: object[], exitCode: number,
 *                     results: object[], failed: object[], blocked: string[] }>}
 */
export async function buildMagnets(files, options = {}) {
  const {
    packageFile,
    outDir,
    reporter = NOOP,
    jobs = 1,
    strict = false,
    verify = false,
    deterministic = false,
    allowOverflow = false,
    dumpBoxes = false,
    locale = null,
    defaultLocale = null,
    cwd = process.cwd(),
    root = cwd,
    assetsDir = null,
    check = true,
  } = options;

  const list = [...new Set(files.map((file) => path.resolve(file)))];
  const colour = colourOf(reporter);
  const diagnostics = [];
  const reports = [];
  const results = [];
  const failed = [];
  const blocked = [];

  // One magnet's name in front of its findings only helps when there is more than one magnet.
  const named = list.length > 1;

  const buildable = [];
  for (const file of list) {
    const found = check ? await runCheck(file, { cwd, root, strict, reporter }) : [];
    diagnostics.push(...labelDiagnostics(found, slugOf(file), { prefix: named }));
    // Rendering a file that failed validation costs six seconds and produces a PDF whose problems
    // are harder to read than the diagnostics already in hand.
    if (found.some((d) => d.severity === "error")) {
      blocked.push(slugOf(file));
      reporter.info(`${colour.red("not built")}  ${slugOf(file)}  (check found errors)`);
      continue;
    }
    buildable.push(file);
  }

  // The workspace asset root travels to the child so `ctx.asset()` can look there after the
  // package; `root` only labels it in diagnostics ("assets/", not an absolute path).
  const childOptions = { strict, verify, deterministic, allowOverflow, dumpBoxes, locale, defaultLocale, assetsDir, root };
  const total = buildable.length;
  let done = 0;

  await pool(buildable, clampJobs(jobs), async (file) => {
    const slug = slugOf(file);
    try {
      const result = await buildOne(file, { packageFile, outDir, options: childOptions, reporter });
      done += 1;
      results.push(result);
      if (result.report) reports.push(result.report);
      diagnostics.push(...labelDiagnostics(result.diagnostics, slug, { prefix: named }));
      if (!reporter.isJson && !reporter.isQuiet && result.report) {
        for (const line of formatReportBlock(result.report, {
          colour,
          prefix: total > 1 ? `[${done}/${total}]` : "",
          pdfPath: result.pdfPath ? rel(cwd, result.pdfPath) : null,
          reportPath: result.reportPath ? rel(cwd, result.reportPath) : null,
          boxesPath: result.boxesPath ? rel(cwd, result.boxesPath) : null,
          wallMs: result.ms,
        })) {
          reporter.info(line);
        }
      } else {
        reporter.step(`built ${slug} in ${formatMs(result.ms)}`);
      }
    } catch (error) {
      done += 1;
      // With --all one broken magnet must not hide the nine that built.
      if (list.length === 1) throw error;
      failed.push({ slug, file, message: error.message, hint: error.hint ?? null, code: error.code ?? null });
      reporter.error(`${slug}: ${error.message}`);
      if (error.hint) reporter.info(colour.dim(`       hint: ${error.hint}`));
    }
  });

  // Scoped to the document: the same code at the same pointer in two magnets is two findings.
  const merged = sortDiagnostics(
    demotePlaceholderOverflow(dedupe([diagnostics], (d) => `${d.meta?.slug ?? ""}\u0000${keyOf(d)}`)),
  );
  const exitCode = failed.length > 0 || blocked.length > 0 ? EXIT.FAIL : exitCodeFor(merged);
  return { reports, diagnostics: merged, exitCode, results, failed, blocked };
}

/** Contract §8.1: the slug-shaped entry point, for callers that have a workspace. */
export async function build(slugs, { workspace, reporter = NOOP, outDir, ...rest } = {}) {
  const ws = workspace ?? findWorkspace(rest.cwd ?? process.cwd());
  const resolved = await resolveTemplate(ws.config, { cwd: rest.cwd ?? ws.root, root: ws.root });
  const files = selectFiles(ws, slugs ?? [], { all: !slugs || slugs.length === 0, cwd: rest.cwd ?? ws.root });
  return buildMagnets(files, {
    ...rest,
    packageFile: resolved.file,
    outDir: outDir ?? ws.dirs.outDir,
    reporter,
    cwd: rest.cwd ?? ws.root,
    root: ws.root,
    assetsDir: ws.dirs.assetsDir ?? null,
    locale: rest.locale ?? null,
    defaultLocale: ws.lm.locale ?? null,
  });
}

function contentFiles(contentDir) {
  let names;
  try {
    names = fs.readdirSync(contentDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".json") && !name.endsWith(".report.json"))
    .sort()
    .map((name) => path.join(contentDir, name));
}

function selectFiles(workspace, positionals, { all, cwd }) {
  const { contentDir } = workspace.dirs;
  const available = contentFiles(contentDir);

  if (all && positionals.length > 0) {
    // FR-022. Naming a magnet and asking for every magnet are two different requests; guessing
    // which one was meant would rebuild and overwrite ten PDFs for a caller that asked for one.
    throw new UsageError(
      `vx lm build takes slugs or --all, not both (got ${positionals.map((v) => JSON.stringify(v)).join(", ")} with --all)`,
      {
        hint: `Drop --all to build ${positionals.length === 1 ? "just that magnet" : "just those magnets"}, or drop the ${positionals.length === 1 ? "argument" : "arguments"} to build every data file in ${rel(cwd, contentDir)}.`,
      },
    );
  }

  if (all || positionals.length === 0) {
    if (!all) {
      throw new UsageError("vx lm build needs a slug, or --all", {
        hint:
          available.length > 0
            ? `Slugs in ${rel(cwd, contentDir)}: ${available.map(slugOf).join(", ")}.`
            : `No data files in ${rel(cwd, contentDir)} yet — run \`vx lm new <slug>\` first.`,
      });
    }
    if (available.length === 0) {
      throw new UsageError(`no data files in ${rel(cwd, contentDir)}`, {
        hint: "Run `vx lm new <slug>` to scaffold one, or point --cwd at the workspace that holds them.",
      });
    }
    return available;
  }

  const files = [];
  for (const value of positionals) {
    const file = isPathish(value)
      ? path.resolve(cwd, value)
      : path.join(contentDir, `${value}.json`);
    if (!fs.existsSync(file)) {
      throw new UsageError(`no data file for "${value}"`, {
        path: file,
        hint:
          available.length > 0
            ? `Known slugs: ${available.map(slugOf).join(", ")}. Or pass a path to the JSON file.`
            : `${rel(cwd, contentDir)} is empty — run \`vx lm new ${value}\` to scaffold it.`,
      });
    }
    files.push(file);
  }
  return files;
}

function humanSummaryFor({ reports, failed, blocked, spills, wallMs, outDir, cwd }) {
  return (reporter) => {
    const colour = colourOf(reporter);
    const pages = reports.reduce((sum, report) => sum + report.total, 0);
    const parts = [
      `${reports.length} ${reports.length === 1 ? "magnet" : "magnets"}`,
      `${pages} pages`,
      `in ${formatMs(wallMs)}`,
    ];
    const trouble = [
      spills > 0 ? colour.red(`${spills} spilled ${spills === 1 ? "entry" : "entries"} (LM-E004)`) : null,
      blocked.length > 0 ? colour.red(`${blocked.length} not built`) : null,
      failed.length > 0 ? colour.red(`${failed.length} failed`) : null,
    ].filter(Boolean);
    reporter.info(`${parts.join("  ")}${trouble.length > 0 ? `  —  ${trouble.join(", ")}` : ""}  →  ${rel(cwd, outDir)}`);
  };
}

/** @param {{ args: object, reporter: object, cwd: string, env: object }} ctx */
export async function cmdBuild(ctx) {
  const { values, positionals } = ctx.args;
  const reporter = ctx.reporter ?? NOOP;
  const env = ctx.env ?? process.env;

  if (values.watch && reporter.isJson) {
    throw new UsageError("--watch and --json cannot be combined", {
      hint: "A watcher emits one document per rebuild; --json promises exactly one. Drop one of the two flags.",
    });
  }

  const workspace = findWorkspace(ctx.cwd);
  const resolved = await resolveTemplate(workspace.config, { cwd: ctx.cwd, root: workspace.root, env });
  const notes = shadowDiagnostics(resolved);
  const outDir = values.out ? path.resolve(ctx.cwd, values.out) : workspace.dirs.outDir;
  const files = selectFiles(workspace, positionals, { all: Boolean(values.all), cwd: ctx.cwd });

  // FR-024: SOURCE_DATE_EPOCH in the environment means the same thing as the flag.
  const deterministic = Boolean(values.deterministic) || Boolean(env.SOURCE_DATE_EPOCH);
  const jobs = clampJobs(values.jobs ?? 1);

  const options = {
    packageFile: resolved.file,
    outDir,
    reporter,
    jobs,
    strict: Boolean(values.strict),
    verify: Boolean(values.verify),
    deterministic,
    allowOverflow: Boolean(values.allowOverflow),
    dumpBoxes: Boolean(values.dumpBoxes),
    locale: values.locale ?? null,
    defaultLocale: workspace.lm.locale ?? null,
    cwd: ctx.cwd,
    root: workspace.root,
    assetsDir: workspace.dirs.assetsDir,
  };

  reporter.step(`${resolved.name}@${resolved.version} (${rel(ctx.cwd, resolved.file)})`);
  reporter.step(`${files.length} file(s), ${jobs} at a time, into ${rel(ctx.cwd, outDir)}`);

  if (values.watch) {
    for (const note of notes) reporter.warn(`${note.code} ${note.message}`);
    const { watchBuild } = await import("./watch.mjs");
    return watchBuild({
      files,
      all: Boolean(values.all),
      contentDir: workspace.dirs.contentDir,
      template: { name: resolved.name, version: resolved.version },
      options,
    });
  }

  const started = Date.now();
  const outcome = await buildMagnets(files, options);
  const wallMs = Date.now() - started;

  const spills = outcome.reports.reduce((sum, report) => sum + report.overflow.length, 0);
  const built = outcome.results
    .filter((result) => result.report)
    .map((result) => ({
      slug: result.report.slug,
      pages: result.report.total,
      pdf: rel(ctx.cwd, result.pdfPath),
      report: rel(ctx.cwd, result.reportPath),
      boxes: result.boxesPath ? rel(ctx.cwd, result.boxesPath) : null,
      overflow: result.report.overflow.map((o) => o.id),
      ok: result.exitCode === EXIT.OK,
      ms: result.ms,
    }));

  return {
    exitCode: outcome.exitCode,
    diagnostics: [...notes, ...outcome.diagnostics],
    payload: {
      template: { name: resolved.name, version: resolved.version },
      outDir,
      built,
      blocked: outcome.blocked,
      failed: outcome.failed,
      // FR-020 AC: the spills are top level, verbatim, so a reader needs no report file.
      overflow: outcome.reports.flatMap((report) => report.overflow),
      reports: outcome.reports,
      humanSummary: humanSummaryFor({
        reports: outcome.reports,
        failed: outcome.failed,
        blocked: outcome.blocked,
        spills,
        wallMs,
        outDir,
        cwd: ctx.cwd,
      }),
    },
  };
}

export { contentFiles, reportPath, selectFiles, slugOf };
