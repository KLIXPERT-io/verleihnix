// One document, one process — always, even for a single file (FR-019). @react-pdf's font
// store carries subset state between documents, and the second document in a process
// silently loses glyphs, so the parent spawns this for every data file:
//
//   node src/build/child.mjs --payload <tmpfile.json>
//
// It prints exactly one JSON document to stdout and exits 0 even when the build failed:
// the parent decides the exit code from the diagnostics.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { CheckError, UsageError, isVxError } from "../core/errors.mjs";
import { CATALOGUE, applyStrict, diag, sortDiagnostics } from "../core/diagnostics.mjs";
import { loadPackage } from "../pkg/load.mjs";
import { normaliseManifest } from "../pkg/manifest.mjs";
import { describeWorkspaceAssets } from "../workspace/assets.mjs";
import { renderToBuffer } from "@react-pdf/renderer";
import { makeHooks, installGlobalStubs, restoreGlobals } from "./hooks.mjs";
import {
  buildDocument,
  collectOverflow,
  deriveToc,
  makeCollector,
  measure,
  normalisePdf,
  sourceDateEpoch,
} from "./render.mjs";
import { makeReport } from "./report.mjs";
import { bodyUsage, boxesDocument, collectFixedMixes, collectGeometry, flattenBoxes } from "./boxes.mjs";

// ==========================================================================
// stdout discipline
// ==========================================================================

// Captured before anything else can touch it: the single JSON document goes through here
// and nothing else ever does. A template that logs gets its line on stderr.
const emitRaw = process.stdout.write.bind(process.stdout);

function guardStdout() {
  process.stdout.write = (chunk, encoding, callback) => process.stderr.write(chunk, encoding, callback);
  for (const name of ["log", "info", "debug", "dir", "table", "trace", "group", "groupEnd"]) {
    if (typeof console[name] === "function") console[name] = (...args) => console.error(...args);
  }
}

// stdout is a pipe, and `process.exit` truncates a pipe that has not drained. Wait for the
// write to reach the OS, but never hang on a parent that stopped reading.
function emit(payload) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    timer.unref();
    emitRaw(`${JSON.stringify(payload)}\n`, () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// ==========================================================================
// payload
// ==========================================================================

function payloadFileFrom(argv) {
  const flagged = argv.indexOf("--payload");
  if (flagged >= 0 && argv[flagged + 1]) return argv[flagged + 1];
  const inline = argv.find((arg) => arg.startsWith("--payload="));
  if (inline) return inline.slice("--payload=".length);
  throw new UsageError("build child: --payload <file> is required", {
    hint: "The parent writes the payload; run `vx lm build` rather than this module directly.",
  });
}

async function readJsonFile(file, what) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (cause) {
    throw new CheckError(`cannot read ${what} ${file}`, {
      path: file,
      hint: "Check the path and that the file is readable.",
      cause,
    });
  }
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new CheckError(`${what} ${file} is not valid JSON`, {
      code: what === "the data file" ? "LM-E002" : undefined,
      path: file,
      hint: "Fix the JSON syntax the parser names, then run the command again.",
      cause,
    });
  }
}

function readJsonIfPresent(file) {
  if (!file || !existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

// ==========================================================================
// the build
// ==========================================================================

async function run(payload) {
  const { packageFile, dataFile, outDir, options = {} } = payload;
  const strict = options.strict === true;
  const allowOverflow = options.allowOverflow === true;
  const deterministic = options.deterministic === true || process.env.SOURCE_DATE_EPOCH !== undefined;
  const epoch = sourceDateEpoch();

  const spec = await readJsonFile(dataFile, "the data file");
  const handle = await loadPackage(packageFile, { extract: true, verify: options.verifyChecksums !== false });

  let hooks = null;
  let cagedUp = false;
  try {
    const manifest = normaliseManifest(handle.manifest);
    const root = handle.root;

    const requested = options.locale ?? spec.locale ?? manifest.defaultLocale;
    const locale = manifest.localeIndex[requested];
    if (!locale) {
      throw new CheckError(
        `locale ${JSON.stringify(requested ?? null)} not supported by template (${manifest.locales.map((l) => l.code).join(", ")})`,
        {
          code: "LM-E202",
          path: "/locale",
          hint: `Set \`locale\` to one of ${manifest.locales.map((l) => l.code).join(", ")}, or ask the template coder for a label file.`,
        },
      );
    }

    // The locale file is the floor; the data file's `labels` override it per magnet.
    const localeLabels = readJsonIfPresent(locale.labels ? insidePackage(root, locale.labels, `locales[${locale.code}].labels`) : null) ?? {};
    const labels = { ...localeLabels, ...(spec.labels ?? {}) };
    const tokens = readJsonIfPresent(insidePackage(root, typeof manifest.tokens === "string" ? manifest.tokens : "tokens.json", "tokens")) ?? {};

    // The brand vx lm pack embedded: its faces registered and its logos parsed before the cage
    // goes up, so ctx.brand never reads a file while template code runs.
    let brand = null;
    if (manifest.brand) {
      const { embeddedRef } = await import("../brand/embed.mjs");
      const { makeBrandContext, readEmbeddedBrand, registerBrandFonts } = await import("../brand/runtime.mjs");
      const embedded = readEmbeddedBrand(root, embeddedRef(manifest).root);
      registerBrandFonts(embedded.manifest, embedded.root);
      brand = makeBrandContext(embedded.manifest, embedded.root, { locale: locale.code });
    }

    hooks = registerHooks(makeHooks(root, { engineResolve: (specifier) => import.meta.resolve(specifier) }));
    installGlobalStubs();
    cagedUp = true;

    const entryFile = insidePackage(root, manifest.entry, "entry");
    const entryModule = await importEntry(entryFile, manifest.entry);
    for (const name of ["layouts", "blocks"]) {
      if (!entryModule[name] || typeof entryModule[name] !== "object") {
        throw new CheckError(`template contract: missing export ${JSON.stringify(name)}`, {
          code: "LM-E103",
          path: manifest.entry,
          hint: `Template coder: the entry module must export \`${name}\` (FR-004).`,
        });
      }
    }

    const pkg = {
      manifest,
      root,
      layouts: entryModule.layouts,
      blocks: entryModule.blocks,
      document: typeof entryModule.document === "function" ? entryModule.document : null,
      tokens,
      themes: entryModule.themes ?? null,
      labels,
      locale: locale.code,
      brand,
      // The second root `ctx.asset()` looks in, after the package: the workspace's assets
      // directory. Absent when pack or template check builds a preset outside a workspace.
      workspaceAssets: describeWorkspaceAssets(options.assetsDir ?? null, options.root ?? null),
    };

    // `vx lm template check --stress`: the same package, locale and cage, but the data file is a
    // seed the sweep grows into its own document (src/build/stress.mjs), and nothing is written.
    if (options.stress && typeof options.stress === "object") {
      const { layOutStress, readStress } = await import("./stress.mjs");
      const sweep = await layOutStress(spec, pkg, options.stress);
      restoreGlobals();
      hooks.deregister();
      hooks = null;
      cagedUp = false;
      return { report: null, diagnostics: [], stress: readStress(sweep) };
    }

    const measureStart = Date.now();
    const pageMap = await measure(spec, pkg);
    const measureMs = Date.now() - measureStart;

    const toc = deriveToc(spec, manifest, pageMap);
    const { overflow, diagnostics: overflowDiagnostics } = collectOverflow(spec, manifest, pageMap, {
      severity: allowOverflow ? "warning" : "error",
    });

    const renderStart = Date.now();
    const { bytes, layout } = await renderFinal(spec, pkg, pageMap, { deterministic, epoch });
    const renderMs = Date.now() - renderStart;

    // No template code runs past this point; let the process be a normal process again.
    restoreGlobals();
    hooks.deregister();
    hooks = null;
    cagedUp = false;

    const slug = typeof spec.slug === "string" && spec.slug !== "" ? spec.slug : path.basename(dataFile, ".json");
    const targetDir = path.resolve(outDir ?? ".");
    await mkdir(targetDir, { recursive: true });
    const pdfFile = path.join(targetDir, `${slug}.pdf`);
    await writeFile(pdfFile, bytes);

    // The geometry of the document that was written, read off the tree the final pass laid
    // out: text past the footer (LM-W010), text over text (LM-W011), a fixed element the
    // renderer mishandles (LM-W012), and how full each entry's first page is.
    const boxes = flattenBoxes(layout, { spec, pageMap });
    const usage = bodyUsage(boxes, spec, manifest, pageMap);
    const diagnostics = [
      ...overflowDiagnostics,
      ...collectGeometry(boxes, spec, manifest, pageMap),
      ...collectFixedMixes(layout, { spec, pageMap }),
    ];
    // `--dump-boxes`: the same list, beside the PDF. The parent derives the path from the
    // slug, so the child's stdout envelope stays as it is.
    if (options.dumpBoxes === true) {
      const page = { w: manifest.page.w, h: manifest.page.h };
      await writeFile(path.join(targetDir, `${slug}.boxes.json`), `${JSON.stringify(boxesDocument({ slug, page, boxes }), null, 1)}\n`);
    }
    if (options.verify === true) {
      diagnostics.push(...(await verify(bytes, spec, { manifest, root, pageMap, file: pdfFile })));
    }
    const findings = sortDiagnostics(applyStrict(diagnostics, strict));

    const report = makeReport({
      slug,
      template: { name: manifest.name, version: manifest.version },
      page: { size: manifest.page.size, w: manifest.page.w, h: manifest.page.h },
      total: pageMap.total,
      entries: entriesOf(spec, manifest, pageMap, usage),
      toc: toc.map((item) => ({ id: item.id, seq: item.seq, title: item.title, note: item.note, page: item.page })),
      overflow,
      diagnostics: findings,
      pdf: {
        file: path.basename(pdfFile),
        bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
      timings: { measureMs, renderMs },
      deterministic,
      builtAt: deterministic ? epoch : new Date(),
    });

    return { report, diagnostics: findings };
  } finally {
    if (cagedUp) restoreGlobals();
    if (hooks) hooks.deregister();
    handle.dispose();
  }
}

// A bare specifier the engine does not carry falls through to Node's own resolution and
// fails there; name the template file, not the engine's node_modules.
async function importEntry(entryFile, relative) {
  try {
    return await import(pathToFileURL(entryFile).href);
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND") {
      throw new CheckError(`template contract: ${relative} imports something the engine does not provide — ${error.message}`, {
        code: "LM-E103",
        path: relative,
        hint: "Template coder: a template may only import the engine's renderer, react, and its own relative modules; everything else arrives through `ctx`.",
        cause: error,
      });
    }
    throw error;
  }
}

// Every path a manifest names is joined onto the extraction root, and a packed manifest is
// never re-validated against the schema on the way into a build — so `entry` of
// "../../../x.mjs" would run a module that lives outside the package, which is also a
// module the resolve hook was never asked about: no stub, no LM-E104, FR-004 gone. The
// join is the containment check.
function insidePackage(root, rel, field) {
  const limit = path.resolve(root);
  const target = path.resolve(limit, rel);
  if (typeof rel !== "string" || rel === "" || path.isAbsolute(rel) || (target !== limit && !target.startsWith(limit + path.sep))) {
    throw new CheckError(`manifest \`${field}\` (${JSON.stringify(rel ?? null)}) points outside the template package`, {
      code: "LM-E101",
      path: typeof rel === "string" ? rel : null,
      hint: "Re-pack the template from its source directory (`vx lm pack <template-dir>`); every path in the manifest is relative and stays inside the package.",
    });
  }
  return target;
}

/**
 * Pass 2, measured like pass 1. The probes cost nothing and they are the only way to know
 * that the document the reader gets is the document that was measured: pass 2 renders with
 * `ctx.pages.total` and `ctx.toc[].page` filled in, values pass 1 rendered as null, so a
 * layout whose height depends on them lays out differently in the two passes.
 * @returns {Promise<{ bytes: Uint8Array, layout: object|null }>} the PDF and the tree the
 *   renderer laid out for it (`buildDocument`'s `onLayout`) — the same layout pass, so the
 *   tree is free and describes exactly these bytes.
 */
async function renderFinal(spec, pkg, pageMap, { deterministic = false, epoch = null }) {
  const when = deterministic ? (epoch ?? sourceDateEpoch()) : null;
  const dates = when ? { creationDate: when, modificationDate: when } : null;
  const collector = makeCollector();
  let layout = null;
  // Composed from render.mjs's own pieces rather than `renderPdf`, which has nowhere to
  // put the collector: one render, three products — the bytes, the map of the bytes, and
  // the boxes of the bytes.
  const buffer = await renderToBuffer(
    buildDocument(spec, pkg, { pageMap, dates, onProbe: collector.onProbe, onLayout: (tree) => { layout = tree; } }),
  );
  assertConverged(pageMap, collector.result());
  const raw = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  return { bytes: deterministic ? normalisePdf(raw, when) : raw, layout };
}

const spanText = (span) =>
  span && Number.isFinite(span.start)
    ? span.start === span.end
      ? `page ${span.start}`
      : `pages ${span.start}-${span.end}`
    : "nowhere";

// A page map that does not survive its own render is the failure the two-pass design
// exists to prevent: the report, the derived contents page and the exit code would all
// describe a document that was never written. Stop, and name what moved.
function assertConverged(measured, rendered) {
  const ids = new Set([...Object.keys(measured?.byId ?? {}), ...Object.keys(rendered?.byId ?? {})]);
  const moved = [];
  for (const id of [...ids].sort()) {
    const before = measured?.byId?.[id] ?? null;
    const after = rendered?.byId?.[id] ?? null;
    if (before && after && before.start === after.start && before.end === after.end) continue;
    moved.push(`${JSON.stringify(id)} ${spanText(before)} -> ${spanText(after)}`);
  }
  if (moved.length === 0 && measured?.total === rendered?.total) return;
  const totals = measured?.total === rendered?.total ? `${rendered?.total} pages` : `${measured?.total} pages measured, ${rendered?.total} rendered`;
  throw new CheckError(
    `the document did not converge: the final render moved ${moved.length} page ${moved.length === 1 ? "entry" : "entries"} (${totals}) — ${moved.join("; ")}`,
    {
      code: "LM-E103",
      path: "/pages",
      hint: "Template coder: a layout may print `ctx.pages.total` and `ctx.toc[].page`, but its height must not depend on them — pass 1 renders those as null, so draw the same box either way (reserve the space, do not add or drop an element).",
    },
  );
}

// `usage` is `bodyUsage`'s map, keyed by entry index: how much of the body budget the
// entry's first page uses, and what is left — negative when the page is over-full —
// or that the page is set absolutely and has nothing in the flow to measure.
function entriesOf(spec, manifest, pageMap, usage = new Map()) {
  const entries = Array.isArray(spec.pages) ? spec.pages : [];
  return entries.map((entry, index) => {
    const span = pageMap.byId[entry?.id] ?? { start: null, end: null };
    const used = usage.get(index) ?? null;
    return {
      id: entry?.id ?? null,
      layout: entry?.layout ?? null,
      role: manifest.layoutIndex[entry?.layout]?.role ?? "other",
      start: span.start,
      end: span.end,
      ...(used ? { usedPt: used.usedPt, remainingPt: used.remainingPt } : {}),
      ...(used?.absolute === true ? { absolute: true } : {}),
    };
  });
}

// verify.mjs is imported here and nowhere else, so a build without --verify never pays
// for pdfjs and never fails because of it.
async function verify(bytes, spec, { manifest, root, pageMap, file }) {
  const { verifyPdfText } = await import("./verify.mjs");
  const contentSchema = readJsonIfPresent(manifest.schema ? insidePackage(root, manifest.schema, "schema") : null) ?? {};
  const result = await verifyPdfText(bytes, spec, { contentSchema, pageMap, manifest, root, file });
  if (Array.isArray(result)) return result;
  return Array.isArray(result?.diagnostics) ? result.diagnostics : [];
}

// ==========================================================================
// failure
// ==========================================================================

function describe(error) {
  if (isVxError(error)) {
    return { code: error.code ?? null, message: error.message, hint: error.hint ?? null, path: error.path ?? null };
  }
  return { code: null, message: String(error?.message ?? error), hint: null, path: null, stack: error?.stack ?? null };
}

// An LM code on the error makes it a finding the author can act on; anything else is a
// crash and stays in `error` only.
function diagnosticsFor(error) {
  const code = error?.code;
  if (typeof code !== "string" || !CATALOGUE[code]) return [];
  return [diag(code, { path: error.path ?? null, message: error.message, hint: error.hint ?? undefined })];
}

// ==========================================================================
// main
// ==========================================================================

guardStdout();

try {
  const payload = await readJsonFile(payloadFileFrom(process.argv.slice(2)), "the build payload");
  const { report, diagnostics, stress } = await run(payload);
  await emit({ ok: !diagnostics.some((d) => d.severity === "error"), report, diagnostics, ...(stress ? { stress } : {}) });
} catch (error) {
  const diagnostics = diagnosticsFor(error);
  try {
    await emit({ ok: false, report: null, diagnostics, error: describe(error) });
  } catch {
    // Nothing describable reached stdout; the parent turns a silent child into a
    // CheckError naming the slug.
    process.exitCode = 1;
  }
}

// The renderer leaves font handles and timers behind; without this the child lingers.
process.exit(process.exitCode ?? 0);
