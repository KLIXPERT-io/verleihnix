// `vx lm preview` — the only command that produces something to look at. The page map in the
// build report says where an entry landed; it cannot say that the page came out blank, that a
// figure drifted, or that a section spilled into white space. The sheet can.

import fs from "node:fs/promises";
import path from "node:path";

import { UsageError } from "../core/errors.mjs";
import { mkdirp, rmrf, tempDir } from "../core/fsx.mjs";
import { findWorkspace } from "../workspace/resolve.mjs";
import { readPngHeader } from "./png.mjs";
import { pageCount, rasterise } from "./raster.mjs";
import { composeSheet } from "./sheet.mjs";

const DEFAULT_DPI = 110;
const DEFAULT_COLUMNS = 4;
const SHEET_MAX_BYTES = 4 * 1024 * 1024;

/** Dense documents get a coarser source raster; the thumbnail is box filtered either way. */
const sheetDpi = (total) => (total > 48 ? 40 : total > 24 ? 54 : 72);

const LOOK_FOR = "a blank page, a section that spilled onto a second page, a figure that drifted off its grid";

function humanBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/** A slug, a filename, or a path to the built PDF all name the same magnet. */
export function normaliseSlug(value) {
  const raw = String(value ?? "").trim();
  if (raw === "") {
    throw new UsageError("vx lm preview needs a slug", {
      hint: "Run `vx lm preview <slug> --sheet`; `vx lm list` names the magnets in this workspace.",
    });
  }
  const base = path.basename(raw);
  const slug = base.replace(/\.(pdf|json)$/i, "");
  if (slug === "" || slug === "." || slug === "..") {
    throw new UsageError(`"${raw}" is not a magnet slug`, {
      hint: "Pass the slug, for example `vx lm preview spring-garden-checklist --sheet`.",
    });
  }
  return slug;
}

/**
 * `--pages 1,4,16`, `--pages 8-12`, `--pages all`, and the open ranges `12-` and `-4`.
 * @param {string[]|string|null} value
 * @param {number} total
 * @returns {number[]} ascending, deduplicated, 1-based
 */
export function parsePages(value, total) {
  const tokens = (Array.isArray(value) ? value : value === null || value === undefined ? [] : [value])
    .flatMap((item) => String(item).split(","))
    .map((item) => item.trim())
    .filter((item) => item !== "");
  const all = Array.from({ length: total }, (_, i) => i + 1);
  if (tokens.length === 0) return all;
  if (tokens.some((token) => /^(all|\*)$/i.test(token))) return all;

  const picked = new Set();
  const bad = (token, why) =>
    new UsageError(`--pages ${token} ${why}`, {
      hint: `This document has ${total} page${total === 1 ? "" : "s"}. Write --pages 1,4,${total}, --pages 2-6, or --pages all.`,
    });

  for (const token of tokens) {
    const range = /^(\d*)\s*-\s*(\d*)$/.exec(token);
    let first;
    let last;
    if (range) {
      if (range[1] === "" && range[2] === "") throw bad(token, "is not a page range");
      first = range[1] === "" ? 1 : Number(range[1]);
      last = range[2] === "" ? total : Number(range[2]);
      if (first > last) [first, last] = [last, first];
    } else if (/^\d+$/.test(token)) {
      first = Number(token);
      last = first;
    } else {
      throw bad(token, "is not a page number or a range");
    }
    if (first < 1) throw bad(token, "starts before page 1");
    if (last > total) throw bad(token, `runs past the last page (${total})`);
    for (let page = first; page <= last; page += 1) picked.add(page);
  }

  const list = [...picked].sort((a, b) => a - b);
  if (list.length === 0) throw bad(tokens.join(","), "selects no pages");
  return list;
}

async function describe(file) {
  const bytes = await fs.readFile(file);
  const header = readPngHeader(bytes);
  return { bytes: bytes.length, w: header.width, h: header.height };
}

/**
 * @param {string} slugArg
 * @param {{ cwd?: string, workspace?: object|null, pages?: string[]|string|null, dpi?: number,
 *           sheet?: boolean, out?: string|null, renderer?: string|null, columns?: number,
 *           reporter?: object|null }} [options]
 */
export async function previewMagnet(slugArg, {
  cwd = process.cwd(),
  workspace = null,
  pages = null,
  dpi = DEFAULT_DPI,
  sheet = false,
  out = null,
  renderer = null,
  columns = DEFAULT_COLUMNS,
  reporter = null,
} = {}) {
  const slug = normaliseSlug(slugArg);
  const ws = workspace ?? findWorkspace(cwd);
  const pdf = path.join(ws.dirs.outDir, `${slug}.pdf`);

  try {
    const stat = await fs.stat(pdf);
    if (!stat.isFile()) throw new Error("not a file");
  } catch (cause) {
    throw new UsageError(`no built PDF for "${slug}" at ${path.relative(ws.root, pdf) || pdf}`, {
      path: pdf,
      hint: `Run \`vx lm build ${slug}\` first; preview only rasterises what a build already wrote.`,
      cause,
    });
  }

  const previewDir = out ? path.resolve(cwd, out) : path.join(ws.dirs.outDir, "preview");
  await mkdirp(previewDir);

  const total = await pageCount(pdf);
  const selected = parsePages(pages, total);
  reporter?.step(`${slug}.pdf: ${total} page${total === 1 ? "" : "s"}, rasterising ${selected.length} at ${dpi} dpi`);

  const files = await rasterise(pdf, { pages: selected, dpi, outDir: previewDir, prefix: slug, renderer });
  const pageEntries = [];
  for (const [index, file] of files.entries()) {
    pageEntries.push({ page: selected[index], file, ...(await describe(file)) });
  }

  let sheetPayload = null;
  if (sheet) {
    const scratch = await tempDir("vx-sheet-");
    try {
      const dpiForSheet = sheetDpi(total);
      reporter?.step(`contact sheet: rasterising all ${total} pages at ${dpiForSheet} dpi`);
      const everyPage = Array.from({ length: total }, (_, i) => i + 1);
      const tiles = await rasterise(pdf, { pages: everyPage, dpi: dpiForSheet, outDir: scratch, prefix: "t", renderer });
      const loaded = [];
      for (const tile of tiles) loaded.push(new Uint8Array(await fs.readFile(tile)));
      const used = Math.max(1, Math.min(Math.round(columns) || DEFAULT_COLUMNS, total));
      const png = composeSheet(loaded, {
        columns: used,
        labels: everyPage.map((page) => String(page)),
        maxBytes: SHEET_MAX_BYTES,
      });
      const file = path.join(previewDir, `${slug}-sheet.png`);
      await fs.writeFile(file, png);
      sheetPayload = { file, bytes: png.length, columns: used, rows: Math.ceil(total / used) };
    } finally {
      await rmrf(scratch);
    }
  }

  return { slug, pdf, total, pages: pageEntries, sheet: sheetPayload };
}

function summarise(payload, cwd) {
  const rel = (file) => {
    const relative = path.relative(cwd, file);
    return relative === "" || relative.startsWith("..") ? file : relative;
  };
  return (out) => {
    out.info(`${rel(payload.pdf)}  ${payload.total} page${payload.total === 1 ? "" : "s"}`);
    for (const entry of payload.pages) {
      out.info(`  ${String(entry.page).padStart(3)}  ${rel(entry.file)}  ${entry.w}x${entry.h}  ${humanBytes(entry.bytes)}`);
    }
    if (!payload.sheet) return;
    const { file, bytes, columns, rows } = payload.sheet;
    out.info(`  sheet  ${rel(file)}  ${columns}x${rows} grid  ${humanBytes(bytes)}`);
    out.info(`Open it and look for ${LOOK_FOR}.`);
  };
}

/** @param {{ args: object, reporter: object, cwd: string }} ctx */
export async function cmdPreview(ctx) {
  const { args, reporter, cwd } = ctx;
  const values = args.values ?? {};
  const payload = await previewMagnet(args.positionals?.[0], {
    cwd,
    pages: values.pages ?? null,
    dpi: values.dpi ?? DEFAULT_DPI,
    sheet: Boolean(values.sheet),
    out: values.out ?? null,
    renderer: values.renderer ?? null,
    columns: values.columns ?? DEFAULT_COLUMNS,
    reporter,
  });

  return {
    exitCode: 0,
    payload: {
      ...payload,
      lookFor: payload.sheet ? LOOK_FOR : null,
      humanSummary: summarise(payload, cwd),
    },
    diagnostics: [],
  };
}
