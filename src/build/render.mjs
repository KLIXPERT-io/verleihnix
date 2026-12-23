// The two passes. Pass 1 renders the whole document with a zero-size probe prepended to
// every page and learns, from the renderer itself, which physical pages each entry landed
// on. Pass 2 renders the same page list again with those numbers in `ctx.pages` and
// `ctx.toc`. Nothing here decides what a document looks like: the entry list is the
// document (FR-037), the geometry comes from the manifest (FR-039).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import React from "react";
import { Document, Page, Text, View, renderToBuffer } from "@react-pdf/renderer";
import { CheckError, EnvError } from "../core/errors.mjs";
import { diag } from "../core/diagnostics.mjs";
import { layoutById } from "../pkg/manifest.mjs";
import { candidatesUnder, findWorkspaceAsset, staysUnder } from "../workspace/assets.mjs";

/**
 * @typedef {{ manifest: object, root: string, layouts: object, blocks: object,
 *             document?: ((spec: object, ctx: object) => object)|null, tokens?: object,
 *             themes?: unknown, labels?: object, locale?: string }} TemplatePkg
 * @typedef {{ total: number, byId: Record<string, { start: number, end: number }> }} PageMap
 */

const e = React.createElement;
const pt = (n) => Math.round(n * 1e4) / 1e4;
const pad2 = (n) => String(n).padStart(2, "0");
const listOf = (items) => (items.length ? items.map((i) => `"${i}"`).join(", ") : "none");

// Every lookup in this file is keyed by something the data file controls, and a plain
// object answers for `Object.prototype` too: `blocks["toString"]` is a function, so a
// block typed `toString` passes a `typeof === "function"` guard and renders garbage
// instead of stopping. Own properties are the only ones a data file may name.
const own = (obj, key) =>
  obj !== null && typeof obj === "object" && Object.hasOwn(obj, key) ? obj[key] : undefined;

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// `layoutById` indexes a plain object as well (`manifest.layoutIndex`), so a layout id
// naming a prototype member comes back as `Object` or `Object.prototype`. A real layout
// is a record that knows its own id.
function layoutOf(manifest, layoutId) {
  const layout = layoutById(manifest, layoutId);
  return isRecord(layout) && layout.id === layoutId ? layout : undefined;
}

/**
 * The key an entry is measured under — `id` when it has one, a positional fallback when
 * it does not. `buildDocument` labels the probe with it and the readers of the page map
 * look the span up with it; deriving it in one place is what keeps those two in step
 * (an entry whose span is filed under a key nobody looks up is never checked for
 * overflow and never reaches the contents). The fallback is pushed out of the way of a
 * declared id, so a legal `id: "page-3"` cannot claim entry 3's span.
 * @param {object} spec @returns {string[]} one key per entry of `spec.pages`
 */
export function entryKeys(spec) {
  const entries = Array.isArray(spec?.pages) ? spec.pages : [];
  const taken = new Set();
  for (const entry of entries) {
    const id = entry?.id;
    if (id !== undefined && id !== null && id !== "") taken.add(String(id));
  }
  return entries.map((entry, index) => {
    const id = entry?.id;
    if (id !== undefined && id !== null && id !== "") return String(id);
    // `-page-N` is not a legal id (the envelope's ids start alphanumeric), so one pass is
    // normally enough; the loop is for the programmatic path, which never ran `check`.
    let key = `page-${index}`;
    while (taken.has(key)) key = `-${key}`;
    taken.add(key);
    return key;
  });
}

// ==========================================================================
// the probe
// ==========================================================================

// Zero-size, transparent, absolutely positioned: no layout effect at all. `fixed` makes
// the renderer call `render` once per physical page the entry occupies, which is exactly
// the measurement — the lowest number is where it starts, the highest where it ends.
function probe(id, onProbe) {
  return e(Text, {
    key: "__vx_probe",
    fixed: true,
    style: { position: "absolute", top: 0, left: 0, width: 0, height: 0, fontSize: 1, opacity: 0 },
    render: ({ pageNumber, totalPages }) => {
      onProbe(id, pageNumber, totalPages);
      return "";
    },
  });
}

/** Accumulates probe reports into a page map. */
export function makeCollector() {
  const spans = new Map();
  let total = 0;

  const onProbe = (id, pageNumber, totalPages) => {
    const n = Number(pageNumber) || 0;
    const t = Number(totalPages) || 0;
    if (t > total) total = t;
    if (n <= 0) return;
    const span = spans.get(id);
    if (!span) {
      spans.set(id, { start: n, end: n });
      return;
    }
    if (n < span.start) span.start = n;
    if (n > span.end) span.end = n;
  };

  return {
    onProbe,
    result() {
      // Null-prototype: an id of `__proto__` would otherwise set the prototype instead of
      // a property, and an id of `toString` would read as measured on every lookup.
      const byId = Object.create(null);
      for (const [id, span] of spans) {
        byId[id] = { start: span.start, end: span.end };
        if (span.end > total) total = span.end;
      }
      return { total, byId };
    },
  };
}

// ==========================================================================
// context
// ==========================================================================

const frozen = new WeakSet();

function freezeOnce(value) {
  if (value === null || typeof value !== "object" || frozen.has(value)) return value;
  frozen.add(value);
  for (const key of Object.keys(value)) freezeOnce(value[key]);
  Object.freeze(value);
  return value;
}

function layoutGeometry(manifest, layoutId) {
  const layout = layoutOf(manifest, layoutId);
  if (!layout) {
    throw new CheckError(`unknown layout ${JSON.stringify(layoutId ?? null)}`, {
      code: "LM-E012",
      hint: `Set the entry's \`layout\` to one the template declares: ${listOf((manifest?.layouts ?? []).map((l) => l.id))}.`,
    });
  }
  const page = manifest.page;
  const top = layout.body?.top ?? page.bodyTop;
  const bottom = layout.body?.bottom ?? page.bodyBottom;
  return {
    id: layout.id,
    role: layout.role ?? "other",
    flow: layout.flow === true,
    toc: layout.toc === true,
    capabilities: layout.capabilities ?? {},
    body: { top: pt(top), bottom: pt(bottom) },
    bodyBudget: typeof layout.bodyBudget === "number" ? layout.bodyBudget : pt(page.h - top - bottom),
  };
}

// `ctx.font()`. A path that leaves the package is a template bug, not a missing file: say so
// before the stat, so the message cannot be mistaken for "add the file". (`ctx.asset()` has its
// own two-root resolver below.)
function resolverUnder(base, root, { kind, code }) {
  const limit = path.resolve(base);
  return (rel) => {
    if (typeof rel !== "string" || rel === "") {
      throw new CheckError(`ctx.${kind}() needs a path relative to the package`, {
        code,
        hint: `Template coder: call ctx.${kind}("<relative/path>"); the engine resolves it inside the package.`,
      });
    }
    const target = path.resolve(limit, rel);
    const inside = target === limit || target.startsWith(limit + path.sep);
    const inPackage = target === root || target.startsWith(root + path.sep);
    if (path.isAbsolute(rel) || !inside || !inPackage) {
      throw new CheckError(`ctx.${kind}(${JSON.stringify(rel)}) escapes the template package`, {
        code,
        path: rel,
        hint: `Template coder: ${kind} paths are relative and stay inside the package.`,
      });
    }
    if (!existsSync(target)) {
      throw new CheckError(`${kind} ${JSON.stringify(rel)} is not in the package`, {
        code,
        path: rel,
        hint: "Template coder: declare the font file in the manifest's `fonts[]` and pack the template again.",
      });
    }
    return target;
  };
}

// The deliberate throw from LEAD-MAGNET-SYSTEM.md §6: an unknown block type is a stop,
// never a silently dropped paragraph.
function makeRenderBlocks(pkg, ctx, pointerBase) {
  const available = Object.keys(pkg.blocks ?? {}).sort();
  return function renderBlocks(list = [], theme) {
    const items = Array.isArray(list) ? list : [];
    return items.map((block, i) => {
      const type = block?.type;
      const fn = typeof type === "string" ? own(pkg.blocks, type) : undefined;
      if (typeof fn !== "function") {
        throw new CheckError(`unknown block type ${JSON.stringify(type ?? null)}`, {
          code: "LM-E001",
          path: pointerBase === null ? null : `${pointerBase}/blocks/${i}`,
          hint: `Available blocks: ${available.join(", ")}. To add a visual idea, ask the template coder; the data file never defines layout.`,
        });
      }
      const el = fn(block, theme, ctx);
      return e(View, { key: i, vxBlock: type, ...paginationProps(el) }, el);
    });
  };
}

// react-pdf reads `wrap`, `break`, `minPresenceAhead` and `fixed` off a <Page>'s direct
// children only, and every block is wrapped — so a block's own pagination props would be
// read by nothing. Lift them onto the wrapper. Only the keys the element actually sets
// are copied: the layout tests `'wrap' in props`, so `wrap: undefined` would read as
// "do not wrap". An array, a fragment or `null` has no root to read, and hoists nothing.
const PAGINATION_PROPS = ["wrap", "break", "minPresenceAhead", "fixed"];

export function paginationProps(el) {
  if (!React.isValidElement(el) || !isRecord(el.props)) return {};
  const out = {};
  for (const key of PAGINATION_PROPS) {
    if (Object.hasOwn(el.props, key) && el.props[key] !== undefined) out[key] = el.props[key];
  }
  return out;
}

/**
 * `ctx.asset(rel)`: the package's assets root first, then the workspace's assets directory.
 * The package carries a brand; a magnet's own imagery lives in the workspace, and a data file
 * names either by a path relative to its root — with or without the `assets/` prefix, because
 * data files in the wild spell it both ways. `check` runs the same two-root lookup
 * (src/workspace/assets.mjs), so what check passes, build opens.
 *
 * @param {{ assetsRoot: string, assetsRootName?: string|null, packageRoot: string,
 *           workspace?: { dir: string, label: string }|null }} roots
 */
export function makeAssetResolver({ assetsRoot, assetsRootName = null, packageRoot, workspace = null }) {
  const pkgLabel = `${(typeof assetsRootName === "string" && assetsRootName !== "" ? assetsRootName : "assets")
    .replace(/^\.\//, "").replace(/\/+$/, "")}/`;
  const wsLabel = workspace ? `${workspace.label.replace(/^\.\//, "").replace(/\/+$/, "")}/` : null;
  const rootsText = wsLabel
    ? `the package (${pkgLabel}) or the workspace (${wsLabel})`
    : `the package (${pkgLabel})`;
  const where = wsLabel
    ? `A magnet's own imagery goes in the workspace's ${wsLabel} directory and is named by its path under it; brand imagery is what the package carries (\`vx lm inspect <file.lm>\` lists it).`
    : `Brand imagery is what the package carries (\`vx lm inspect <file.lm>\` lists it); a magnet's own imagery goes in a workspace's assets directory (\`vx lm init\` creates it).`;
  const limit = path.resolve(assetsRoot);
  const pkgRoot = path.resolve(packageRoot);

  return (rel) => {
    if (typeof rel !== "string" || rel === "") {
      throw new CheckError(`ctx.asset() needs a path relative to ${rootsText}`, {
        code: "LM-E003",
        hint: `Give the field a relative path such as "people/x.png"; the engine resolves it inside ${rootsText}.`,
      });
    }
    // A path that leaves both roots is a bug in the reference, not a missing file: say so
    // before any stat, so the message cannot be mistaken for "add the asset".
    const escapes = candidatesUnder(pkgLabel, rel).some((c) => !staysUnder(limit, c))
      || (workspace && candidatesUnder(wsLabel, rel).some((c) => !staysUnder(workspace.dir, c)));
    if (path.isAbsolute(rel) || escapes) {
      throw new CheckError(`ctx.asset(${JSON.stringify(rel)}) escapes ${rootsText}`, {
        code: "LM-E003",
        path: rel,
        hint: `Asset paths are relative and stay inside ${rootsText}: no leading "/" and no "..".`,
      });
    }
    for (const candidate of candidatesUnder(pkgLabel, rel)) {
      const target = path.resolve(limit, candidate);
      const inPackage = target === pkgRoot || target.startsWith(pkgRoot + path.sep);
      if (inPackage && existsSync(target)) return target;
    }
    const inWorkspace = findWorkspaceAsset(workspace, rel);
    if (inWorkspace) return inWorkspace;
    throw new CheckError(
      wsLabel
        ? `asset ${JSON.stringify(rel)} is in neither the package (${pkgLabel}) nor the workspace (${wsLabel})`
        : `asset ${JSON.stringify(rel)} is not in the package (${pkgLabel}), and there is no workspace assets directory here`,
      {
        code: "LM-E003",
        path: rel,
        hint: `${where} Fix the path, put the file where it is looked for, or drop the field.`,
      },
    );
  };
}

function indexFor(spec, entry) {
  const entries = Array.isArray(spec.pages) ? spec.pages : [];
  const position = entries.indexOf(entry) + 1;
  const same = entries.filter((p) => p?.layout === entry.layout);
  return {
    position,
    of: entries.length,
    sameLayout: { position: same.indexOf(entry) + 1, of: same.length },
  };
}

/**
 * The context a layout and a block receive (skills/verleihnix-template/references/CONTRACT.md). `entry` may be null for the document-level
 * context handed to the template's optional `document(spec, ctx)`.
 * @param {object} spec @param {TemplatePkg} pkg @param {object|null} entry
 */
export function buildContext(spec, pkg, entry, { pageMap = null, toc = [] } = {}) {
  const manifest = pkg.manifest;
  const root = path.resolve(pkg.root ?? ".");
  const assetsRoot = typeof manifest.assetsRoot === "string" && manifest.assetsRoot !== ""
    ? path.resolve(root, manifest.assetsRoot)
    : root;
  const entries = Array.isArray(spec.pages) ? spec.pages : [];
  const pointerBase = entry === null ? null : `/pages/${entries.indexOf(entry)}`;

  const ctx = {
    tokens: pkg.tokens ?? {},
    themes: pkg.themes ?? null,
    // The brand template.json names, embedded by vx lm pack (src/brand/runtime.mjs); null without one.
    brand: pkg.brand ?? null,
    page: { ...manifest.page },
    layout: entry === null ? null : layoutGeometry(manifest, entry.layout),
    // Package first, then the workspace's assets directory (pkg.workspaceAssets, set by the
    // build child from the payload; absent when pack or template check builds a preset).
    asset: makeAssetResolver({
      assetsRoot,
      assetsRootName: manifest.assetsRoot,
      packageRoot: root,
      workspace: pkg.workspaceAssets ?? null,
    }),
    font: resolverUnder(root, root, { kind: "font", code: "LM-E112" }),
    labels: pkg.labels ?? {},
    locale: pkg.locale ?? spec.locale ?? null,
    meta: spec.meta ?? {},
    spec: freezeOnce(spec),
    // Pass 1 has no numbers yet; `total` stays null so a cover can test it.
    pages: pageMap ? { total: pageMap.total, byId: pageMap.byId } : { total: null, byId: Object.create(null) },
    toc,
    index: entry === null ? null : indexFor(spec, entry),
    e: React.createElement,
  };
  ctx.renderBlocks = makeRenderBlocks(pkg, ctx, pointerBase);
  return ctx;
}

// ==========================================================================
// contents (FR-038)
// ==========================================================================

/**
 * The contents listing the engine derives — the layout only draws it. `n` is the entry's
 * zero-padded ordinal among the entries of its own role: body pages count from "01", the
 * prefatory ones from "00", and a `closing` entry gets an arrow instead of a number.
 * @param {PageMap|null} pageMap
 */
export function deriveToc(spec, manifest, pageMap = null) {
  const byId = pageMap?.byId ?? {};
  const keys = entryKeys(spec);
  const entries = Array.isArray(spec.pages) ? spec.pages : [];
  const seen = new Map();
  let front = 0;
  const out = [];

  // The body entries carry the reader's index — "01 / 12" on the page, "01" in the contents —
  // so they count from one. Everything else that opts into the contents (an introduction, a
  // foreword) sits above that sequence: the first is "00", and any further one continues in
  // file order with a letter — "0a", "0b" — because a second digit would collide with the
  // body's own 01…NN and the same string is what `indexMark` prints in the page corner.
  entries.forEach((entry, index) => {
    const role = layoutOf(manifest, entry?.layout)?.role ?? "other";
    const ordinal = seen.get(role) ?? 0;
    seen.set(role, ordinal + 1);
    if (!entry?.toc) return;
    const opts = isRecord(entry.toc) ? entry.toc : {};
    const n = role === "closing" ? "→" : role === "body" ? pad2(ordinal + 1) : frontMark(front++);
    // `seq` is the row's place in the listing itself — "01".."NN" across every role in file
    // order — for a contents layout that numbers its rows. `n` stays the role-scoped mark
    // that `indexMark` prints in the page corner, so the two never disagree on a body page.
    out.push({
      id: entry.id ?? null,
      n,
      seq: pad2(out.length + 1),
      title: opts.title ?? entry.title ?? entry.headline ?? "",
      note: opts.note ?? null,
      page: own(byId, keys[index])?.start ?? null,
      accent: opts.accent === true || role === "closing",
    });
  });
  return out;
}

// 0 → "00", then "0a" … "0z", then "0aa" — bijective base 26, so the sequence never runs
// out and never reads as a body number.
function frontMark(index) {
  if (index <= 0) return pad2(0);
  let n = index;
  let letters = "";
  while (n > 0) {
    const rest = (n - 1) % 26;
    letters = String.fromCharCode(97 + rest) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return `0${letters}`;
}

// ==========================================================================
// overflow (FR-020)
// ==========================================================================

// `collectOverflow` is handed the manifest, not the package, and the content schema is the
// only thing that says whether a block can split (`vx.wrap === false`). The measuring pass
// is the one place that holds both, so it leaves the schema here under the manifest object
// it came with: no new parameter, nothing global, and one document per process (FR-019)
// means nothing here goes stale.
const schemaByManifest = new WeakMap();

function loadContentSchema(pkg) {
  if (pkg?.contentSchema && typeof pkg.contentSchema === "object") return pkg.contentSchema;
  const rel = pkg?.manifest?.schema;
  if (typeof rel !== "string" || rel === "" || path.isAbsolute(rel)) return null;
  if (typeof pkg?.root !== "string" || pkg.root === "") return null;
  // A template that ships no readable content schema costs the hint its block name, nothing more.
  try {
    const file = path.resolve(pkg.root, rel);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  } catch {
    return null;
  }
}

function rememberContentSchema(pkg) {
  const manifest = pkg?.manifest;
  if (!manifest || typeof manifest !== "object") return;
  const schema = loadContentSchema(pkg);
  if (schema) schemaByManifest.set(manifest, schema);
}

function contentSchemaFor(manifest, options) {
  const given = options?.contentSchema ?? options?.pkg?.contentSchema ?? null;
  if (given && typeof given === "object") return given;
  return (manifest && typeof manifest === "object" ? schemaByManifest.get(manifest) : null) ?? null;
}

/** The entry's last block when it cannot split across pages — the one that drags a page. */
function unsplittableLast(entry, contentSchema) {
  const blocks = Array.isArray(entry?.blocks) ? entry.blocks : [];
  if (blocks.length === 0) return null;
  const index = blocks.length - 1;
  const type = blocks[index]?.type;
  if (typeof type !== "string" || type === "") return null;
  if (own(contentSchema?.$defs?.blocks, type)?.vx?.wrap !== false) return null;
  return { index, type, splits: false };
}

/**
 * An entry that spilled onto a second physical page while neither its layout nor the
 * entry itself allows flow. One diagnostic per entry; the PDF is written regardless.
 * The blank-page findings of `collectPageGaps` ride along, so a caller that measures gets
 * both readings of the same page map from one call.
 * @returns {{ overflow: Array<object>, diagnostics: Array<object>, gaps: Array<object> }}
 */
export function collectOverflow(spec, manifest, pageMap, options = {}) {
  const { severity = "error" } = options;
  const entries = Array.isArray(spec.pages) ? spec.pages : [];
  const contentSchema = contentSchemaFor(manifest, options);
  const overflow = [];
  const diagnostics = [];

  const keys = entryKeys(spec);

  entries.forEach((entry, i) => {
    const span = own(pageMap?.byId, keys[i]);
    if (!isRecord(span) || !(span.end > span.start)) return;
    const layout = layoutOf(manifest, entry.layout);
    if (layout?.flow === true || entry.flow === true) return;

    const budgetPt = typeof layout?.bodyBudget === "number"
      ? layout.bodyBudget
      : pt(manifest.page.h - (layout?.body?.top ?? manifest.page.bodyTop) - (layout?.body?.bottom ?? manifest.page.bodyBottom));
    const spanned = span.end - span.start + 1;

    // The spill page of an entry whose last block cannot split is a near-blank page: naming
    // that block here says "move this one thing" without a second diagnostic to triage.
    const lastBlock = unsplittableLast(entry, contentSchema);
    // The report's `overflow[].id` is a required non-empty string: an entry without an
    // `id` is named by the key it was measured under, and the pointer says where it is.
    const id = keys[i];
    const row = { id, layout: entry.layout, pages: [span.start, span.end], budgetPt };
    if (lastBlock) row.lastBlock = lastBlock;
    overflow.push(row);

    const finding = diag("LM-E004", {
      path: `/pages/${i}`,
      message: `page entry ${i + 1} (${JSON.stringify(id)}, layout ${JSON.stringify(entry.layout)}) spans ${spanned} physical pages (body budget ${budgetPt} pt)`,
      meta: { id, layout: entry.layout, pages: [span.start, span.end], budgetPt, ...(lastBlock ? { lastBlock } : {}) },
    });
    // --allow-overflow keeps the finding but drops it below the exit-code threshold, so
    // the parent's `exitCodeFor` stays the only place an exit code is decided.
    diagnostics.push(severity === "error" ? finding : { ...finding, severity });
  });

  const gaps = collectPageGaps(spec, manifest, pageMap, { ...options, contentSchema });
  diagnostics.push(...gaps.diagnostics);
  return { overflow, diagnostics, gaps: gaps.gaps };
}

// ==========================================================================
// blank pages (LM-W001, LEAD-MAGNET-SYSTEM.md §9)
// ==========================================================================

/**
 * A physical page in `1..total` that no entry's span covers: a page carrying nothing but
 * the running header and footer, in a document that is one idea per page. Only the
 * measured page map can see it — `check` can do no better than guess at the shape that
 * usually causes it.
 * @returns {{ gaps: Array<object>, diagnostics: Array<object> }}
 */
export function collectPageGaps(spec, manifest, pageMap, options = {}) {
  const entries = Array.isArray(spec?.pages) ? spec.pages : [];
  const byId = pageMap?.byId ?? {};
  const total = Number.isFinite(pageMap?.total) ? Math.trunc(pageMap.total) : 0;
  const gaps = [];
  const diagnostics = [];
  if (total <= 0) return { gaps, diagnostics };

  const covered = new Uint8Array(total + 1);
  const placed = [];
  const keys = entryKeys(spec);
  entries.forEach((entry, index) => {
    // The same key `buildDocument` gave the probe, or an entry without an `id` reads as
    // unmeasured and its perfectly full page reads as a hole.
    const span = own(byId, keys[index]);
    if (!isRecord(span) || !Number.isFinite(span.start) || !Number.isFinite(span.end)) return;
    const start = Math.max(1, Math.trunc(span.start));
    const end = Math.min(total, Math.trunc(span.end));
    if (end < start) return;
    placed.push({ index, entry, start, end });
    for (let n = start; n <= end; n += 1) covered[n] = 1;
  });
  // A hole in the map only means an empty page if the map is complete: one entry the probe
  // never reported would otherwise turn its own full page into a blank-page warning.
  if (placed.length === 0 || placed.length !== entries.length) return { gaps, diagnostics };

  const contentSchema = contentSchemaFor(manifest, options);

  for (let n = 1; n <= total; n += 1) {
    if (covered[n] === 1) continue;
    const before = placed.reduce((best, p) => (p.end < n && (!best || p.end >= best.end) ? p : best), null);
    const id = before?.entry?.id ?? null;
    const lastBlock = before ? unsplittableLast(before.entry, contentSchema) : null;
    gaps.push({ page: n, after: id, lastBlock });
    diagnostics.push(
      diag("LM-W001", {
        path: before ? `/pages/${before.index}` : "/pages",
        message: before
          ? `physical page ${n} is blank — no page entry reaches it; it follows page entry ${before.index + 1} (${JSON.stringify(id)})`
          : `physical page ${n} is blank — no page entry reaches it`,
        hint: gapHint(n, id, lastBlock),
        meta: { page: n, after: id, ...(lastBlock ? { lastBlock } : {}) },
      }),
    );
  }

  return { gaps, diagnostics };
}

function gapHint(page, id, lastBlock) {
  if (lastBlock) {
    return `Move the ${lastBlock.type} block up, or cut copy from ${JSON.stringify(id)}: a ${lastBlock.type} cannot split, so when it no longer fits it leaves page ${page} empty.`;
  }
  if (id !== null) {
    return `Cut copy from ${JSON.stringify(id)} until its last block fits, or move that block to the next page entry; page ${page} is empty because the block that should be on it could not split.`;
  }
  return `No page entry renders on physical page ${page}; give the entries of \`pages\` content, or remove the one that renders nothing.`;
}

// ==========================================================================
// the document
// ==========================================================================

function documentProps(spec, pkg, ctx) {
  const meta = spec.meta ?? {};
  const base = {
    title: meta.title ?? spec.slug ?? "",
    author: meta.author ?? "",
    subject: meta.shortTitle ?? meta.title ?? "",
    keywords: meta.keywords ?? "",
    creator: "verleihnix",
    producer: "verleihnix",
    language: ctx.locale ?? spec.locale ?? "en",
  };
  if (typeof pkg.document !== "function") return base;

  const extra = pkg.document(spec, ctx);
  if (extra === null || typeof extra !== "object" || Array.isArray(extra)) {
    throw new CheckError("template contract: `document(spec, ctx)` must return an object of <Document> props", {
      code: "LM-E103",
      hint: "Template coder: return `{ title, author, subject, keywords, creator, producer, language }`, or drop the export and let the engine derive them from `meta`.",
    });
  }
  return { ...base, ...extra };
}

/**
 * The React element tree for the whole document.
 * @param {object} spec @param {TemplatePkg} pkg
 * @param {{ onProbe?: Function|null, pageMap?: PageMap|null, pages?: PageMap|null,
 *           toc?: Array<object>|null, dates?: { creationDate: Date, modificationDate: Date }|null,
 *           onLayout?: ((tree: object) => void)|null }} options `onLayout` receives the tree
 *           the renderer laid out — every drawn box with its measured geometry — once the
 *           document is rendered; it is the substrate of `--dump-boxes` and the geometry checks.
 */
export function buildDocument(spec, pkg, options = {}) {
  const { onProbe = null, toc = null, dates = null, onLayout = null } = options;
  const pageMap = options.pageMap ?? options.pages ?? null;
  const entries = Array.isArray(spec.pages) ? spec.pages : [];

  if (entries.length === 0) {
    throw new CheckError("the data file has no page entries", {
      code: "LM-E002",
      path: "/pages",
      hint: "Add at least one entry to `pages`; the list of entries is the document.",
    });
  }

  const manifest = pkg.manifest;
  const contents = toc ?? deriveToc(spec, manifest, pageMap);

  const keys = entryKeys(spec);

  const rendered = entries.map((entry, i) => {
    const id = keys[i];
    const layoutId = entry?.layout;
    const layout = typeof layoutId === "string" ? own(pkg.layouts, layoutId) : undefined;
    if (!isRecord(layout) || typeof layout.render !== "function") {
      throw missingLayout(manifest, entry?.layout, i);
    }

    const ctx = buildContext(spec, pkg, entry, { pageMap, toc: contents });
    const pageEl = layout.render(entry, ctx);
    if (!React.isValidElement(pageEl) || pageEl.type !== Page) {
      throw new CheckError(`template contract: layout ${JSON.stringify(entry?.layout)} did not return a <Page>`, {
        code: "LM-E103",
        path: `/pages/${i}`,
        hint: "Template coder: `render(page, ctx)` must return a <Page> element from @react-pdf/renderer, with its children left as a plain array.",
      });
    }

    const children = React.Children.toArray(pageEl.props.children);
    return React.cloneElement(pageEl, { key: id }, onProbe ? [probe(id, onProbe), ...children] : children);
  });

  const docCtx = buildContext(spec, pkg, null, { pageMap, toc: contents });
  const props = { ...documentProps(spec, pkg, docCtx), ...(dates ?? {}) };
  // <Document onRender> is the renderer's own hook: it fires once with the laid-out tree
  // after the same layout pass that produced the bytes, so the tree costs nothing extra
  // and describes exactly the PDF that was written. Set last so a template's `document()`
  // cannot replace it.
  if (typeof onLayout === "function") {
    props.onRender = (params) => onLayout(params?._INTERNAL__LAYOUT__DATA_ ?? null);
  }
  return e(Document, props, ...rendered);
}

function missingLayout(manifest, layoutId, i) {
  const declared = layoutOf(manifest, layoutId);
  if (declared) {
    return new CheckError(`template contract: layout ${JSON.stringify(layoutId)} is declared in the manifest but not exported by the entry module`, {
      code: "LM-E109",
      path: `/pages/${i}`,
      hint: "Template coder: export a `render(page, ctx)` for this layout id, or remove the layout from template.json.",
    });
  }
  return new CheckError(`unknown layout ${JSON.stringify(layoutId ?? null)}`, {
    code: "LM-E012",
    path: `/pages/${i}/layout`,
    hint: `Set the entry's \`layout\` to one the template declares: ${listOf((manifest?.layouts ?? []).map((l) => l.id))}.`,
  });
}

// ==========================================================================
// the passes
// ==========================================================================

/** Pass 1. @returns {Promise<PageMap>} */
export async function measure(spec, pkg) {
  rememberContentSchema(pkg);
  const collector = makeCollector();
  await renderToBuffer(buildDocument(spec, pkg, { onProbe: collector.onProbe }));
  return collector.result();
}

/**
 * Pass 2. @param {PageMap} pageMap the result of `measure`
 * @returns {Promise<Uint8Array>}
 */
export async function renderPdf(spec, pkg, pageMap, { deterministic = false, epoch = null } = {}) {
  // Deliberately no `Font.reset()` between the passes: it nulls the font data the store
  // loads exactly once in its constructor (the standard families) and nothing reloads it.
  // The glyph-subset carry-over it would guard against is measured not to occur in
  // @react-pdf/renderer 4.9.0, and the process boundary per document (FR-019) is the
  // guard that does not depend on that staying true.
  const when = deterministic ? (epoch ?? sourceDateEpoch()) : null;
  const dates = when ? { creationDate: when, modificationDate: when } : null;
  const buffer = await renderToBuffer(buildDocument(spec, pkg, { pageMap, dates }));
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  return deterministic ? normalisePdf(bytes, when) : bytes;
}

// ==========================================================================
// determinism (FR-024)
// ==========================================================================

// A Date holds ±8.64e15 ms, so anything past this is not a timestamp the renderer can
// stamp. A nanosecond clock (`date +%s%N`) lands far beyond it, which is the way this is
// usually reached.
const MAX_EPOCH_SECONDS = 8_640_000_000_000;

/**
 * `SOURCE_DATE_EPOCH` in seconds, else the ZIP epoch the archive layer also uses. Blank
 * reads as unset, the way `pack` and the build report already read it.
 * @throws {EnvError} when the value cannot be a date — otherwise the renderer dies deep
 * inside the layout with `Invalid time value` and the hint blames the template.
 */
export function sourceDateEpoch(env = process.env) {
  const raw = env?.SOURCE_DATE_EPOCH;
  if (raw === undefined || raw === null || String(raw).trim() === "") return new Date(Date.UTC(1980, 0, 1));
  const seconds = Number(String(raw).trim());
  if (Number.isFinite(seconds) && seconds >= 0 && seconds <= MAX_EPOCH_SECONDS) {
    return new Date(Math.floor(seconds) * 1000);
  }
  if (Number.isFinite(seconds) && seconds > MAX_EPOCH_SECONDS) {
    // No LM code: the catalogue has none for this and `src/core/diagnostics.mjs` is not
    // this module's to extend. The message and the hint carry the whole diagnosis.
    throw new EnvError(`SOURCE_DATE_EPOCH=${String(raw).trim()} is out of range for a date`, {
      hint: `SOURCE_DATE_EPOCH is a UTC timestamp in *seconds*, at most ${MAX_EPOCH_SECONDS}. A value from \`date +%s%N\` is nanoseconds — use \`date +%s\`, or unset the variable to build at the 1980 epoch.`,
    });
  }
  return new Date(Date.UTC(1980, 0, 1));
}

const two = (n) => String(n).padStart(2, "0");

export function pdfDate(date) {
  return `D:${date.getUTCFullYear()}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`;
}

const DATE_KEY = /(\/(?:CreationDate|ModDate|ModificationDate))(\s*)\(D:[^)\\]*\)/g;
const ID_ARRAY = /(\/ID\s*\[\s*<)([0-9A-Fa-f]*)(>\s*<)([0-9A-Fa-f]*)(>\s*\])/g;

const hexOfLength = (digest, length) => digest.repeat(Math.ceil(length / digest.length) || 1).slice(0, length);

/**
 * Two builds of the same input must be byte-identical. Fixing the dates on <Document> is
 * most of it; this closes the rest by pinning the trailer's /ID to a hash of the document
 * and by flattening any date literal that survived. Every substitution keeps the byte
 * length, so the cross-reference offsets stay valid without rewriting the table.
 */
export function normalisePdf(bytes, date = sourceDateEpoch()) {
  const literal = `(${pdfDate(date)})`;
  let text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");

  text = text.replace(DATE_KEY, (match, key) => {
    const padding = match.length - key.length - literal.length;
    return padding >= 1 ? key + " ".repeat(padding) + literal : match;
  });

  const blanked = text.replace(ID_ARRAY, (_m, open, a, mid, b, close) =>
    open + "0".repeat(a.length) + mid + "0".repeat(b.length) + close);
  const digest = createHash("sha256").update(Buffer.from(blanked, "latin1")).digest("hex");

  text = text.replace(ID_ARRAY, (_m, open, a, mid, b, close) =>
    open + hexOfLength(digest, a.length) + mid + hexOfLength(digest, b.length) + close);

  return new Uint8Array(Buffer.from(text, "latin1"));
}
