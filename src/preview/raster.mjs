// Turning a built PDF into pixels. poppler's pdftoppm is the fast path; pdfjs with
// @napi-rs/canvas is the portable one. Neither is a hard requirement of the engine, so the
// absence of both is an environment error (LM-X001) and never a crash.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { CheckError, EnvError, UsageError } from "../core/errors.mjs";
import { CATALOGUE } from "../core/diagnostics.mjs";
import { mkdirp, rmrf } from "../core/fsx.mjs";
import { importPdfjs } from "../core/pdfjs.mjs";

const run = promisify(execFile);

export const RENDERERS = ["pdftoppm", "pdfjs"];

const X001_HINT = CATALOGUE["LM-X001"].hint;
const NO_RASTERISER_HINT =
  "Install poppler (`pdftoppm`) — on Debian/Ubuntu `apt install poppler-utils`, on macOS "
  + "`brew install poppler` — or install the pure-JS fallback with `npm install @napi-rs/canvas` "
  + "and run again with `--renderer pdfjs`.";

function resolves(specifier) {
  try {
    import.meta.resolve(specifier);
    return true;
  } catch {
    return false;
  }
}

/** poppler prints its version banner on stderr and exits 0. */
export async function pdftoppmVersion() {
  try {
    const { stdout, stderr } = await run("pdftoppm", ["-v"], { timeout: 10_000 });
    const match = /pdftoppm\s+version\s+([\w.]+)/i.exec(`${stderr ?? ""}${stdout ?? ""}`);
    return match ? match[1] : "unknown";
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "EACCES") return null;
    const text = `${error?.stderr ?? ""}${error?.stdout ?? ""}`;
    const match = /pdftoppm\s+version\s+([\w.]+)/i.exec(text);
    return match ? match[1] : null;
  }
}

export function hasPdfjsRasteriser() {
  return resolves("pdfjs-dist/legacy/build/pdf.mjs") && resolves("@napi-rs/canvas");
}

/** @returns {Promise<{ pdftoppm: string|null, pdfjs: boolean }>} */
export async function detectRenderers() {
  return { pdftoppm: await pdftoppmVersion(), pdfjs: hasPdfjsRasteriser() };
}

function noRasteriser() {
  return new EnvError("no rasteriser: `pdftoppm` is not on PATH and @napi-rs/canvas is not installed", {
    code: "LM-X001",
    hint: NO_RASTERISER_HINT,
  });
}

async function chooseRenderer(requested) {
  if (requested === "pdftoppm") {
    const version = await pdftoppmVersion();
    if (!version) throw new EnvError("`pdftoppm` not found, and --renderer pdftoppm asked for it", { code: "LM-X001", hint: X001_HINT });
    return "pdftoppm";
  }
  if (requested === "pdfjs") {
    if (!hasPdfjsRasteriser()) {
      throw new EnvError("the pdfjs rasteriser needs @napi-rs/canvas, which is not installed", {
        code: "LM-X001",
        hint: "Run `npm install @napi-rs/canvas`, or drop --renderer pdfjs and install poppler (`pdftoppm`).",
      });
    }
    return "pdfjs";
  }
  if (requested !== null && requested !== undefined && requested !== "") {
    throw new UsageError(`--renderer does not accept "${requested}"`, {
      hint: `Valid values: ${RENDERERS.join(", ")}.`,
    });
  }
  if (await pdftoppmVersion()) return "pdftoppm";
  if (hasPdfjsRasteriser()) return "pdfjs";
  throw noRasteriser();
}

function normalisePages(pages) {
  const list = [...new Set((pages ?? []).map((n) => Number(n)))].sort((a, b) => a - b);
  if (list.length === 0) throw new UsageError("no pages to rasterise", { hint: "Pass --pages 1,4,16, a range such as --pages 8-12, or --pages all." });
  for (const n of list) {
    if (!Number.isInteger(n) || n < 1) {
      throw new UsageError(`"${n}" is not a page number`, { hint: "Pages are counted from 1: --pages 1,4,16 or --pages 8-12." });
    }
  }
  return list;
}

/** Consecutive pages become one pdftoppm invocation; gaps start a new one. */
function runsOf(pages) {
  const runs = [];
  for (const page of pages) {
    const last = runs[runs.length - 1];
    if (last && page === last.last + 1) last.last = page;
    else runs.push({ first: page, last: page });
  }
  return runs;
}

async function assertReadable(file) {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error("not a file");
  } catch (cause) {
    throw new CheckError(`cannot read the PDF at ${file}`, {
      path: file,
      hint: "Build the magnet first with `vx lm build <slug>`, or point --out at the directory that holds the PDF.",
      cause,
    });
  }
}

/** pdftoppm zero-pads to the digit count of the document, so its names are normalised here. */
async function withPdftoppm(file, pages, { dpi, outDir, nameFor }) {
  const scratch = path.join(outDir, `.vx-raster-${process.pid}-${Date.now().toString(36)}`);
  await mkdirp(scratch);
  const written = [];
  try {
    for (const { first, last } of runsOf(pages)) {
      const root = path.join(scratch, `r${first}`);
      try {
        await run("pdftoppm", ["-png", "-r", String(dpi), "-f", String(first), "-l", String(last), file, root], {
          maxBuffer: 1 << 20,
          timeout: 300_000,
        });
      } catch (cause) {
        throw new CheckError(`pdftoppm failed on page${first === last ? ` ${first}` : `s ${first}-${last}`}: ${String(cause?.stderr ?? cause?.message ?? cause).trim()}`, {
          path: file,
          hint: "Check that the PDF opens in a viewer; if it does, run again with --renderer pdfjs.",
          cause,
        });
      }
      const produced = (await fs.readdir(scratch))
        .filter((entry) => entry.startsWith(`r${first}-`) && entry.endsWith(".png"))
        .map((entry) => ({ entry, page: Number(/-(\d+)\.png$/.exec(entry)?.[1] ?? Number.NaN) }))
        .filter((item) => Number.isInteger(item.page))
        .sort((a, b) => a.page - b.page);
      if (produced.length !== last - first + 1) {
        throw new CheckError(`pdftoppm wrote ${produced.length} image(s) for pages ${first}-${last}`, {
          path: file,
          hint: "The page numbers may be beyond the end of the document; run `vx lm preview` without --pages.",
        });
      }
      for (const [index, item] of produced.entries()) {
        const target = nameFor(first + index);
        await fs.rename(path.join(scratch, item.entry), target);
        written.push(target);
      }
    }
  } finally {
    await rmrf(scratch);
  }
  return written;
}

let pdfjsModule = null;

// Counting pages needs pdfjs alone; only rendering needs the canvas, so a missing optional
// dependency must not stop `pageCount` from working.
async function loadPdfjs() {
  if (pdfjsModule) return pdfjsModule;
  let canvas = null;
  try {
    canvas = await import("@napi-rs/canvas");
  } catch {
    canvas = null;
  }
  // pdfjs expects these as globals; Node has no DOM.
  if (canvas) {
    for (const name of ["DOMMatrix", "Path2D", "ImageData"]) {
      if (globalThis[name] === undefined && canvas[name]) globalThis[name] = canvas[name];
    }
  }
  const pdfjs = await importPdfjs();
  pdfjsModule = { pdfjs, canvas };
  return pdfjsModule;
}

// pdfjs in Node reads this through the filesystem, not through fetch: a file:// URL here
// silently yields pages with every glyph missing.
function standardFontDataUrl() {
  try {
    const build = fileURLToPath(import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs"));
    return `${path.join(path.dirname(build), "..", "..", "standard_fonts")}${path.sep}`;
  } catch {
    return undefined;
  }
}

async function openWithPdfjs(file) {
  const { pdfjs } = await loadPdfjs();
  const data = new Uint8Array(await fs.readFile(file));
  try {
    return await pdfjs.getDocument({
      data,
      isEvalSupported: false,
      useWorkerFetch: false,
      useSystemFonts: false,
      disableFontFace: true,
      standardFontDataUrl: standardFontDataUrl(),
      verbosity: 0,
    }).promise;
  } catch (cause) {
    throw new CheckError(`pdfjs cannot open ${path.basename(file)}: ${cause?.message ?? cause}`, {
      path: file,
      hint: "Rebuild the magnet with `vx lm build <slug>`; the file on disk is not a readable PDF.",
      cause,
    });
  }
}

async function withPdfjs(file, pages, { dpi, nameFor }) {
  const { canvas: canvasLib } = await loadPdfjs();
  if (!canvasLib) {
    throw new EnvError("the pdfjs rasteriser needs @napi-rs/canvas, which is not installed", {
      code: "LM-X001",
      hint: "Run `npm install @napi-rs/canvas`, or install poppler (`pdftoppm`) and drop --renderer pdfjs.",
    });
  }
  const doc = await openWithPdfjs(file);
  const written = [];
  try {
    for (const page of pages) {
      if (page > doc.numPages) {
        throw new CheckError(`page ${page} is past the end of the document (${doc.numPages} pages)`, {
          path: file,
          hint: `Ask for a page between 1 and ${doc.numPages}, or drop --pages.`,
        });
      }
      const pdfPage = await doc.getPage(page);
      const viewport = pdfPage.getViewport({ scale: dpi / 72 });
      const surface = canvasLib.createCanvas(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)));
      const context = surface.getContext("2d");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, surface.width, surface.height);
      await pdfPage.render({ canvasContext: context, viewport, canvas: surface }).promise;
      pdfPage.cleanup();
      const target = nameFor(page);
      await fs.writeFile(target, await surface.encode("png"));
      written.push(target);
    }
  } finally {
    await doc.destroy();
  }
  return written;
}

/** Pages in a PDF, without rendering any of them. */
export async function pageCount(pdfPath) {
  const file = path.resolve(pdfPath);
  await assertReadable(file);
  if (hasPdfjsRasteriser() || resolves("pdfjs-dist/legacy/build/pdf.mjs")) {
    const doc = await openWithPdfjs(file);
    try {
      return doc.numPages;
    } finally {
      await doc.destroy();
    }
  }
  // Without pdfjs, poppler is the only thing left that can count.
  try {
    const { stdout } = await run("pdfinfo", [file], { timeout: 30_000 });
    const match = /^Pages:\s+(\d+)$/m.exec(stdout);
    if (match) return Number(match[1]);
  } catch {
    // falls through to the environment error below
  }
  throw noRasteriser();
}

/**
 * @param {string} pdfPath
 * @param {{ pages: number[], dpi?: number, outDir: string, prefix: string,
 *           renderer?: "pdftoppm"|"pdfjs"|null }} options
 * @returns {Promise<string[]>} the written PNG paths, in page order
 */
export async function rasterise(pdfPath, { pages, dpi = 110, outDir, prefix, renderer = null } = {}) {
  const file = path.resolve(pdfPath);
  await assertReadable(file);
  const list = normalisePages(pages);
  if (!outDir) throw new UsageError("rasterise needs an output directory", { hint: "Pass --out <dir>, or let preview default to <outDir>/preview." });
  if (!prefix) throw new UsageError("rasterise needs a file prefix", { hint: "The prefix is the magnet slug; pass it explicitly when calling rasterise()." });
  const resolution = Math.round(Number(dpi));
  if (!Number.isFinite(resolution) || resolution < 12 || resolution > 900) {
    throw new UsageError(`--dpi ${dpi} is outside the useful range`, { hint: "Use something between 12 and 900; 110 reads well on screen, 144 prints." });
  }

  const chosen = await chooseRenderer(renderer);
  await mkdirp(outDir);
  const digits = Math.max(2, String(list[list.length - 1]).length);
  const nameFor = (page) => path.join(outDir, `${prefix}-${String(page).padStart(digits, "0")}.png`);

  return chosen === "pdftoppm"
    ? withPdftoppm(file, list, { dpi: resolution, outDir, nameFor })
    : withPdfjs(file, list, { dpi: resolution, nameFor });
}
