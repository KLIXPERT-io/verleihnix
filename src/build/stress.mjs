// `vx lm template check --stress` (B.5.2), the half that runs inside the build child.
//
// A block that renders clean in every preset can still break at the one offset no preset puts
// it at: near the bottom of a page it paints past the footer, lands on the text below it, leaves
// an empty page behind, or loses copy — and only for the copy lengths that put it there. The
// sweep puts it there on purpose. Each block gets its own document (and its own process, as every
// build does): one page entry per offset, each a real entry of a host layout — a preset's own
// entry, props and all — whose blocks are [engine spacer, the block, engine witness]. The spacer
// pushes the block down to the offset; the witness is the "next block" a real page would have, so
// a block that paints outside its own box has something to land on. Neither is a template block:
// both are engine elements, registered under names the template has not taken.
//
// The readings are the build's (LM-W010 text below the body's bottom edge, LM-W011 text over
// text, with the same tolerances) taken on what is painted rather than on the box: near the
// bottom edge react-pdf can keep a block that does not fit on the page and squeeze it, and a
// squeezed text's box is 0 pt tall while its lines still print — past the footer and over each
// other. Two readings are the sweep's own: a page that shows nothing but running chrome, and copy
// the renderer was handed but never laid out.
import React from "react";
import { Text, View, renderToBuffer } from "@react-pdf/renderer";
import { buildDocument, entryKeys, makeCollector } from "./render.mjs";
import { BLOCK_MARK } from "./boxes.mjs";

const e = React.createElement;
const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** The default distance between two offsets of the sweep, in points. */
export const STRESS_STEP_PT = 24;

/** The four ways a block can fail at an offset, in the order the report lists them. */
export const STRESS_KINDS = ["overflow", "overlap", "blank", "missing"];

// Offsets closer than this to one already in the sweep add a render and no information.
const MIN_GAP_PT = 1;

// The edge offsets sit this far either side of the point where the block's box, and then its
// painted content, meets the body's bottom edge.
const EDGE_NUDGE_PT = 0.5;

// LM-W010's and LM-W011's tolerances (src/build/boxes.mjs), so the sweep and the build agree on
// what counts.
const OVERSHOOT_TOLERANCE_PT = 0.5;
const OVERLAP_TOLERANCE_PT = 1;

const WITNESS_TEXT = "The next block starts here: a witness line the engine places after the block under test.";

// ==========================================================================
// the engine's two blocks
// ==========================================================================

/**
 * Names for the spacer and the witness that the template's own `blocks` export does not use.
 * A data file cannot reach them either: the sweep is the only document that names them.
 * @param {object} blocks the template's `blocks` export
 */
export function reserveNames(blocks) {
  const taken = (name) => isRecord(blocks) && Object.hasOwn(blocks, name);
  const reserve = (base) => {
    let name = base;
    while (taken(name)) name = `${name}~`;
    return name;
  };
  return { spacer: reserve("vx:spacer"), witness: reserve("vx:witness") };
}

/** The template's blocks plus the spacer and the witness. */
function withEngineBlocks(blocks, names) {
  return {
    ...blocks,
    // A plain box of the requested height. It never splits: the sweep only asks for heights
    // that end above the body's bottom edge.
    [names.spacer]: ({ height }) => e(View, { style: { height: Math.max(0, Number(height) || 0) } }),
    // One line of body text in the page's own font — the shape every real "next block" has.
    [names.witness]: () => e(Text, null, WITNESS_TEXT),
  };
}

// ==========================================================================
// the offsets
// ==========================================================================

/**
 * Where a block's box and its painted content meet the body's bottom edge, given its geometry
 * at the top of the body. The grid alone steps over a 10 pt band — a bottom margin that no
 * longer fits while the copy still does is exactly that narrow — so these are rendered too:
 * just inside and just past each of the two edges.
 * @param {{ budget: number, boxH: number, paintH?: number|null }} geometry heights in points,
 *   `paintH` from the top of the box to the lowest ink
 * @returns {number[]} body-relative offsets, unsorted
 */
export function edgeOffsets({ budget, boxH, paintH = null }) {
  const out = [];
  const add = (edge) => out.push(round(edge - EDGE_NUDGE_PT), round(edge + EDGE_NUDGE_PT));
  if (Number.isFinite(boxH) && boxH > 0) add(budget - boxH);
  if (Number.isFinite(paintH) && paintH > 0 && Math.abs(paintH - boxH) >= EDGE_NUDGE_PT * 2) add(budget - paintH);
  return out;
}

/**
 * The offsets one host layout is swept at, body-relative and ascending: the first place a
 * block can start (directly under the layout's own head), every multiple of `step` below it
 * that is still above the body's bottom edge, and the edge offsets. An offset within
 * `MIN_GAP_PT` of one already taken is dropped.
 * @param {{ head: number, budget: number, step: number, edges?: number[] }} plan
 * @returns {number[]}
 */
export function sweepOffsets({ head, budget, step, edges = [] }) {
  const start = Math.max(0, round(head));
  const limit = round(budget);
  const wanted = [start];
  if (Number.isFinite(step) && step > 0) {
    for (let k = Math.ceil((start + MIN_GAP_PT) / step); k * step < limit; k += 1) wanted.push(round(k * step));
  }
  for (const edge of edges) if (edge > start && edge < limit) wanted.push(round(edge));
  const out = [];
  for (const offset of wanted.sort((a, b) => a - b)) {
    if (out.length > 0 && offset - out[out.length - 1] < MIN_GAP_PT) continue;
    out.push(offset);
  }
  return out;
}

// ==========================================================================
// laying the sweep out (template code runs here — the caller keeps the cage up)
// ==========================================================================

/**
 * The seed is an ordinary data file: a preset's envelope and one entry per host layout, each
 * holding exactly one block — the instance under test. Every entry keeps its own props; only
 * its `id` and `blocks` are the sweep's.
 */
function hostsOf(seed) {
  const pages = Array.isArray(seed?.pages) ? seed.pages : [];
  return pages
    .map((entry) => ({ entry, subject: Array.isArray(entry?.blocks) ? entry.blocks[0] : undefined }))
    .filter((host) => isRecord(host.subject) && typeof host.subject.type === "string");
}

function stressEntry(host, id, height, names) {
  return {
    ...host.entry,
    id,
    blocks: [{ type: names.spacer, height: round(height) }, host.subject, { type: names.witness }],
  };
}

// One render with both of the build's instruments attached: the probe for the page map and
// `onLayout` for the tree. Nothing is written; the bytes are dropped.
async function layOut(spec, pkg) {
  const collector = makeCollector();
  let tree = null;
  await renderToBuffer(buildDocument(spec, pkg, { onProbe: collector.onProbe, onLayout: (t) => { tree = t; } }));
  return { pageMap: collector.result(), tree };
}

const spanOf = (pageMap, key) => (isRecord(pageMap?.byId) && Object.hasOwn(pageMap.byId, key) ? pageMap.byId[key] : null);

/**
 * Two renders. The first puts the block directly under each host's head and reads where that
 * is, how tall the block's box is and how far down it paints; the second is the sweep itself.
 * @param {object} seed the data file the parent wrote (see `hostsOf`)
 * @param {object} pkg the loaded template, as the build child assembles it
 * @param {{ step?: number }} options
 * @returns {Promise<object>} the sweep, for `readStress`
 */
export async function layOutStress(seed, pkg, { step = STRESS_STEP_PT } = {}) {
  const hosts = hostsOf(seed);
  if (hosts.length === 0) throw new Error("the stress seed has no host entry holding a block");
  const names = reserveNames(pkg.blocks);
  const staged = { ...pkg, blocks: withEngineBlocks(pkg.blocks, names) };
  const manifest = pkg.manifest;

  // --- calibration: the block at the top of each host's body ----------------
  const calibration = { ...seed, pages: hosts.map((host, i) => stressEntry(host, `vx-calibrate-${i}`, 0, names)) };
  const cal = await layOut(calibration, staged);
  const read = readTree(cal.tree);

  const plans = hosts.map((host, i) => {
    const layout = manifest.layoutIndex?.[host.entry.layout] ?? null;
    const top = Number(layout?.body?.top ?? manifest.page.bodyTop) || 0;
    const budget = Number(layout?.bodyBudget ?? manifest.page.bodyBudget) || 0;
    const span = spanOf(cal.pageMap, `vx-calibrate-${i}`);
    const spacer = span ? read.boxes.find((b) => b.page === span.start && b.block === names.spacer) : null;
    if (!spacer) throw new Error(`layout ${JSON.stringify(host.entry.layout)} did not render the blocks it was given`);
    const head = round(spacer.y + spacer.h - top);
    // The block's own box and ink, read only when it sat wholly on that first page — a block
    // taller than what is left under the head has no edge inside the sweep to aim at.
    const subject = host.subject.type;
    const box = read.boxes.find((b) => b.page === span.start && b.block === subject);
    const ink = read.ink.filter((b) => b.block === subject && b.page >= span.start && b.page <= span.end);
    const wholly = box && ink.length > 0 && ink.every((b) => b.page === span.start);
    const edges = wholly ? edgeOffsets({ budget, boxH: box.h, paintH: Math.max(...ink.map((b) => b.y + b.h)) - box.y }) : [];
    // Whether the block paints outside its own boxes even here, where nothing presses on it.
    const natural = ink.some((b) => b.escapes === true);
    return { host, layout: host.entry.layout, top, budget, head, natural, offsets: sweepOffsets({ head, budget, step, edges }) };
  });

  // --- the sweep -------------------------------------------------------------
  const pages = [];
  const samples = [];
  plans.forEach((plan, h) => {
    plan.offsets.forEach((offset, k) => {
      const id = `vx-stress-${h}-${String(k).padStart(3, "0")}`;
      samples.push({ host: h, offset, index: pages.length });
      pages.push(stressEntry(plan.host, id, offset - plan.head, names));
    });
  });
  const spec = { ...seed, pages };
  return { names, plans, samples, spec, ...(await layOut(spec, staged)) };
}

// ==========================================================================
// reading the sweep (no template code runs here)
// ==========================================================================

const transparent = (colour) =>
  typeof colour !== "string" || colour === "" || colour === "transparent" || /^rgba\([^)]*,\s*0(?:\.0*)?\s*\)$/i.test(colour.trim());

const hasBorder = (style) =>
  ["borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth"].some((key) => Number(style?.[key]) > 0);

const linesOf = (node) => (Array.isArray(node?.lines) ? node.lines : []).map((line) => String(line?.string ?? "")).join("");

// The copy a text node was handed: its text instances, nested runs included.
const givenOf = (node) =>
  (Array.isArray(node?.children) ? node.children : [])
    .map((child) => (child?.type === "TEXT_INSTANCE" ? String(child.value ?? "") : child?.type === "TEXT" ? givenOf(child) : ""))
    .join("");

// How far below the top of its box a text prints: the renderer draws line i at
// `paddingTop + (line.y − firstLine.y)` whatever height the box was given.
function printedHeight(node) {
  const lines = Array.isArray(node?.lines) ? node.lines.filter((line) => isRecord(line?.box)) : [];
  if (lines.length === 0) return 0;
  const first = Number(lines[0].box.y) || 0;
  const last = Math.max(...lines.map((line) => (Number(line.box.y) || 0) + (Number(line.box.height) || 0)));
  return (Number(node.box?.paddingTop) || 0) + last - first;
}

// Painted with no children of their own to defer to.
const MEDIA = new Set(["IMAGE", "SVG", "CANVAS"]);

/**
 * One pass over the laid-out tree, page by page, in page-absolute points with the origin at the
 * top left — the same tree and the same arithmetic as `flattenBoxes`. Running chrome (`fixed`
 * subtrees) and anything under `opacity: 0` are left out; the rest comes back three ways:
 *
 * - `boxes`: every node's box with the block it sits in, an empty fragment of a split box too;
 * - `ink`: what puts ink on the page — text as tall as its lines print, images, SVGs, canvases,
 *   and views that draw a background or a border. `escapes` marks ink that reaches below a box
 *   it sits in (the block's own boxes, from the engine's wrapper down; an absolutely positioned
 *   box is measured against nothing outside itself) — what a squeezed block looks like from outside;
 * - `runs`: every text node with the copy it was given and the lines it laid out.
 * @param {object} tree the DOCUMENT node @react-pdf laid out
 */
export function readTree(tree) {
  const boxes = [];
  const ink = [];
  const runs = [];
  const pages = Array.isArray(tree?.children) ? tree.children : [];
  pages.forEach((pageNode, pageIndex) => {
    const page = pageIndex + 1;
    const visit = (node, ox, oy, inherited) => {
      if (!isRecord(node) || node.type === "TEXT_INSTANCE") return;
      const props = isRecord(node.props) ? node.props : {};
      const style = isRecord(node.style) ? node.style : {};
      if (props.fixed === true || style.opacity === 0) return;
      const box = isRecord(node.box) ? node.box : {};
      const x = ox + (Number(box.left) || 0);
      const y = oy + (Number(box.top) || 0);
      const w = Number(box.width) || 0;
      const h = Number(box.height) || 0;
      const wrapper = typeof props[BLOCK_MARK] === "string";
      const block = wrapper ? props[BLOCK_MARK] : inherited.block;
      const own = style.position === "absolute";
      const absolute = inherited.absolute || own;
      // The lowest bottom edge among the boxes this node sits in, within its block.
      const floor = wrapper || own ? Infinity : inherited.floor;
      const type = String(node.type);
      const at = (height, extra = {}) => ({
        page, type, x: round(x), y: round(y), w: round(w), h: round(height),
        ...(block === undefined ? {} : { block }), ...(absolute ? { absolute: true } : {}), ...extra,
      });
      const escapes = (bottom, limit = floor) => (bottom > limit + OVERSHOOT_TOLERANCE_PT ? { escapes: true } : {});
      if (type !== "PAGE") boxes.push(at(h));
      if (type === "TEXT") {
        const laid = linesOf(node);
        runs.push({ page, ...(block === undefined ? {} : { block }), given: givenOf(node), laid });
        const text = laid.replace(/\s+/g, " ").trim();
        // A text's lines print whatever height its box was given, so its own box counts too.
        const printed = Math.max(h, printedHeight(node));
        if (w > 0 && printed > 0 && text !== "") ink.push(at(printed, { text, ...escapes(y + printed, Math.min(floor, y + h)) }));
        return;
      }
      if (MEDIA.has(type)) {
        if (w > 0 && h > 0) ink.push(at(h, escapes(y + h)));
        return;
      }
      if (type !== "PAGE" && w > 0 && h > 0 && (!transparent(style.backgroundColor) || hasBorder(style))) ink.push(at(h, escapes(y + h)));
      const below = type === "PAGE" ? Infinity : Math.min(floor, y + h);
      for (const child of Array.isArray(node.children) ? node.children : []) visit(child, x, y, { block, absolute, floor: below });
    };
    visit(pageNode, 0, 0, { block: undefined, absolute: false, floor: Infinity });
  });
  return { boxes, ink, runs };
}

/**
 * How one sample landed, and whether it left a blank page.
 *
 * - `landed`: "stays" (all of the block's ink is on the entry's first page — which says nothing
 *   about whether it crossed the edge there), "moves" (none of it is), "splits" (some is), or
 *   "none" (the block puts no ink anywhere).
 * - `blank`: the first physical page of the entry after its first that shows nothing but
 *   running chrome — ignoring the engine's spacer and witness, unless the witness is on that
 *   page alone because it did not fit, which is not the block's doing.
 * @param {{ span: { start: number, end: number }, subject: string, names: { spacer: string, witness: string },
 *           ink: object[], boxes: object[] }} input from `readTree`, for the whole document
 * @returns {{ landed: string, pages: number, blank: number|null }} `blank` is the physical page
 */
export function classifySample({ span, subject, names, ink, boxes }) {
  const { start, end } = span;
  const mine = ink.filter((b) => b.page >= start && b.page <= end && b.block === subject);
  const first = mine.some((b) => b.page === start);
  const later = mine.some((b) => b.page > start);
  const landed = mine.length === 0 ? "none" : first && later ? "splits" : first ? "stays" : "moves";

  let blank = null;
  for (let page = start + 1; page <= end && blank === null; page += 1) {
    if (ink.some((b) => b.page === page && b.block !== names.spacer && b.block !== names.witness)) continue;
    const witnessed = ink.some((b) => b.page === page && b.block === names.witness);
    const fragment = boxes.some((b) => b.page === page && b.block === subject);
    if (witnessed && !fragment) continue;
    blank = page;
  }
  return { landed, pages: end - start + 1, blank };
}

/**
 * The worst ink of the block — or of the witness, which only goes there when the block pushed
 * it — below the body's bottom edge on the sample's pages. Text outranks a drawn box.
 * @param {{ span: object, subject: string, names: object, ink: object[], limit: number }} input
 * @returns {{ page: number, pt: number, text: string|null, absolute: boolean }|null} `page` is
 *   physical; `absolute` when the ink is an absolutely positioned child of the block
 */
export function findOverflow({ span, subject, names, ink, limit }) {
  const over = ink
    .filter((b) => b.page >= span.start && b.page <= span.end && (b.block === subject || b.block === names.witness))
    .map((b) => ({ b, pt: round(b.y + b.h - limit) }))
    .filter(({ pt }) => pt > OVERSHOOT_TOLERANCE_PT)
    .sort((a, b) => Number(b.b.type === "TEXT") - Number(a.b.type === "TEXT") || b.pt - a.pt);
  if (over.length === 0) return null;
  const { b, pt } = over[0];
  return { page: b.page, pt, text: b.text ?? null, absolute: b.absolute === true && b.block === subject };
}

/**
 * The largest overlap between a text of the block and any other text of the flow on the
 * sample's pages: its own, the witness's, or the layout's — absolutely positioned layout
 * decoration aside, which is where the template put it.
 * @param {{ span: object, subject: string, names: object, ink: object[] }} input
 * @returns {{ page: number, pt: [number, number], text: [string, string], with: "self"|"next"|"layout",
 *            absolute: boolean }|null} `absolute` when the block's side of it is absolutely positioned
 */
export function findOverlap({ span, subject, names, ink }) {
  const texts = ink.filter((b) => b.type === "TEXT" && b.page >= span.start && b.page <= span.end && !(b.absolute && b.block === undefined));
  let best = null;
  for (let i = 0; i < texts.length; i += 1) {
    for (let j = i + 1; j < texts.length; j += 1) {
      const a = texts[i];
      const b = texts[j];
      if (a.page !== b.page || (a.block !== subject && b.block !== subject)) continue;
      const dx = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const dy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (!(dx > OVERLAP_TOLERANCE_PT && dy > OVERLAP_TOLERANCE_PT)) continue;
      if (best && dx * dy <= best.area) continue;
      const other = a.block === subject ? b : a;
      best = {
        area: dx * dy,
        found: {
          page: a.page,
          pt: [round(dx), round(dy)],
          text: [a.text, b.text],
          with: other.block === subject ? "self" : other.block === names.witness ? "next" : "layout",
          absolute: [a, b].some((t) => t.block === subject && t.absolute === true),
        },
      };
    }
  }
  return best?.found ?? null;
}

// Case, whitespace and hyphens folded away on both sides: the renderer may uppercase a label,
// break a line, or hyphenate a word, and none of that loses a character.
const squash = (s) =>
  String(s ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll("\u00df", "ss")
    .normalize("NFC")
    .replace(/[\s\u00ad\u200b-\u200d\u2060\ufeff-]+/g, "");

/** Every string in a block's props, in document order, once each — `type` aside. */
export function propStrings(props) {
  const out = [];
  const seen = new Set();
  const walk = (value, key) => {
    if (key === "type") return;
    if (typeof value === "string") {
      if (!seen.has(value) && squash(value) !== "") {
        seen.add(value);
        out.push(value);
      }
      return;
    }
    if (Array.isArray(value)) value.forEach((item) => walk(item, null));
    else if (isRecord(value)) for (const [k, v] of Object.entries(value)) walk(v, k);
  };
  walk(props, null);
  return out;
}

/**
 * The block's copy the renderer was handed but did not lay out: each string of its props that
 * is in the text the block gave the renderer and not in the lines the renderer placed. A string
 * the block never draws (a path, an enum, an href) is in neither and is no finding. Running
 * chrome is in neither list either, so a paragraph split across a page break reads as one run —
 * which is why this reads the laid-out lines and not the PDF's text, where the footer and the
 * next page's header sit between the two halves.
 * @param {{ strings: string[], runs: Array<{ given: string, laid: string }> }} input the runs of
 *   the block under test on the sample's pages, in page order
 * @returns {string[]}
 */
export function lostStrings({ strings, runs }) {
  const given = squash(runs.map((r) => r.given).join(""));
  const laid = squash(runs.map((r) => r.laid).join(""));
  return strings.filter((s) => {
    const needle = squash(s);
    return needle !== "" && given.includes(needle) && !laid.includes(needle);
  });
}

const excerpt = (text, n = 48) => {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
};

/**
 * Read the sweep: per host layout, per offset, how the block landed and how it failed. Pages in
 * a finding are counted within the sample's entry, from 1.
 * @param {object} sweep from `layOutStress`
 * @returns {{ block: string, hosts: Array<{ layout: string, entry: string, headPt: number,
 *             budgetPt: number, samples: Array<{ offset: number, landed: string, pages: number,
 *             fail: object[] }> }> }}
 */
export function readStress(sweep) {
  const { spec, pageMap, tree, names, plans, samples } = sweep;
  const keys = entryKeys(spec);
  const { boxes, ink, runs } = readTree(tree);
  const subject = plans[0].host.subject.type;

  const hosts = plans.map((plan) => ({
    layout: plan.layout,
    entry: String(plan.host.entry.id ?? ""),
    headPt: plan.head,
    budgetPt: round(plan.budget),
    samples: [],
  }));
  const strings = plans.map((plan) => propStrings(plan.host.subject));

  for (const sample of samples) {
    const plan = plans[sample.host];
    const span = spanOf(pageMap, keys[sample.index]);
    if (!span) {
      hosts[sample.host].samples.push({ offset: sample.offset, landed: "none", pages: 0, fail: [] });
      continue;
    }
    const local = (page) => page - span.start + 1;
    const { landed, pages, blank } = classifySample({ span, subject, names, ink, boxes });
    const fail = [];

    // Why ink is where it should not be, as far as the boxes can tell. Ink that escapes the
    // block's own boxes here but not at the top of the body was squeezed by react-pdf; ink that
    // escapes them there too is the block's own doing (a fixed height, a negative margin). An
    // absolutely positioned child is named when it is the ink at fault: the text past the edge,
    // or the text landing on something outside the block — while a block printing over its own
    // text was squeezed, if it was.
    const squeezed = !plan.natural && ink.some((b) => b.block === subject && b.escapes && b.page >= span.start && b.page <= span.end);
    const settled = (otherwise) => (squeezed ? "squeezed" : plan.natural ? "box" : otherwise);

    const over = findOverflow({ span, subject, names, ink, limit: plan.top + plan.budget });
    if (over) {
      const cause = over.absolute ? "absolute" : settled("unsplit");
      fail.push({ kind: "overflow", page: local(over.page), pt: over.pt, cause, ...(over.text ? { text: excerpt(over.text) } : {}) });
    }

    const lap = findOverlap({ span, subject, names, ink });
    if (lap) {
      const cause = lap.with === "self"
        ? squeezed ? "squeezed" : lap.absolute ? "absolute" : settled("drawn")
        : lap.absolute ? "absolute" : settled("drawn");
      fail.push({ kind: "overlap", page: local(lap.page), pt: lap.pt, with: lap.with, cause, text: lap.text.map((t) => excerpt(t)) });
    }

    // A blank page after a squeeze that printed past the edge or over text is the squeeze's;
    // otherwise it is the remainder of a box that ended past the edge with nothing left to
    // print — a bottom margin, a padding, a spacer. (Pinning the block to the space left can
    // shave a point off a text box whose margin no longer fits; that alone is the remainder.)
    if (blank !== null) fail.push({ kind: "blank", page: local(blank), cause: squeezed && (over || lap) ? "squeezed" : "remainder" });

    const lost = lostStrings({
      strings: strings[sample.host],
      runs: runs.filter((r) => r.block === subject && r.page >= span.start && r.page <= span.end),
    });
    if (lost.length > 0) fail.push({ kind: "missing", strings: lost.length, cause: settled("drawn"), text: excerpt(lost[0]) });

    hosts[sample.host].samples.push({ offset: sample.offset, landed, pages, fail });
  }

  return { block: subject, hosts };
}
