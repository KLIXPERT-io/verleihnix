// The measured tree, flattened. Pass 2 hands the engine the tree @react-pdf laid out
// (one node per drawn box, coordinates relative to the parent); this module turns it
// into a flat list of page-absolute boxes, and reads that list three ways: text painted
// past the body's bottom edge (LM-W010), two texts painted over each other (LM-W011),
// and how much of each entry's body budget its first page uses. `vx lm build
// --dump-boxes` writes the same list beside the PDF, so a page that looks wrong can be
// diffed in numbers instead of stared at.
import { diag } from "../core/diagnostics.mjs";
import { layoutById } from "../pkg/manifest.mjs";
import { entryKeys } from "./render.mjs";

/**
 * @typedef {{ page: number, id: string|null, type: string, x: number, y: number,
 *             w: number, h: number, fixed: boolean, text?: string, block?: string,
 *             absolute?: boolean, leaf?: boolean }} Box
 */

const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** The prop `makeRenderBlocks` puts on every block wrapper; it survives layout untouched. */
export const BLOCK_MARK = "vxBlock";

// Never drawn as a box of its own: the text run belongs to its TEXT parent.
const SKIP_TYPES = new Set(["TEXT_INSTANCE"]);
// Boxes with no children of their own draw something; a container only holds others.
const LEAF_TYPES = new Set(["TEXT", "IMAGE", "SVG", "CANVAS", "NOTE"]);

const textOf = (node) =>
  (Array.isArray(node?.lines) ? node.lines : [])
    .map((line) => String(line?.string ?? ""))
    .join("")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Physical page → entry index, from the page map. Every entry is its own <Page>, so a
 * physical page belongs to at most one entry.
 * @returns {Map<number, { index: number, id: string, entry: object }>}
 */
function entryByPage(spec, pageMap) {
  const entries = Array.isArray(spec?.pages) ? spec.pages : [];
  const keys = entryKeys(spec ?? {});
  const byId = pageMap?.byId ?? {};
  const map = new Map();
  entries.forEach((entry, index) => {
    const span = Object.hasOwn(byId, keys[index]) ? byId[keys[index]] : undefined;
    if (!isRecord(span) || !Number.isFinite(span.start) || !Number.isFinite(span.end)) return;
    for (let n = span.start; n <= span.end; n += 1) {
      if (!map.has(n)) map.set(n, { index, id: keys[index], entry });
    }
  });
  return map;
}

/**
 * Flatten the laid-out tree. Coordinates are page-absolute points, origin top-left.
 * `fixed` and `absolute` are inherited from ancestors; `block` is the type of the nearest
 * block wrapper, when the box sits inside one; `leaf` marks a node that paints something
 * itself (a text, an image, an empty view drawn as a rule). TEXT children (nested runs)
 * are folded into their parent — the renderer draws the parent's lines, not the run.
 * @param {object} layoutTree the DOCUMENT node @react-pdf laid out
 * @param {object|null} pageMap @param {object|null} spec
 * @returns {Box[]}
 */
export function flattenBoxes(layoutTree, { spec = null, pageMap = null } = {}) {
  const owners = spec ? entryByPage(spec, pageMap) : new Map();
  const boxes = [];
  const pages = Array.isArray(layoutTree?.children) ? layoutTree.children : [];

  pages.forEach((pageNode, pageIndex) => {
    const page = pageIndex + 1;
    const id = owners.get(page)?.id ?? null;
    const visit = (node, ox, oy, inherited) => {
      if (!isRecord(node) || SKIP_TYPES.has(node.type)) return;
      const box = isRecord(node.box) ? node.box : {};
      const x = ox + (Number(box.left) || 0);
      const y = oy + (Number(box.top) || 0);
      const w = Number(box.width) || 0;
      const h = Number(box.height) || 0;
      const props = isRecord(node.props) ? node.props : {};
      const fixed = inherited.fixed || props.fixed === true;
      const absolute = inherited.absolute || node.style?.position === "absolute";
      const block = typeof props[BLOCK_MARK] === "string" ? props[BLOCK_MARK] : inherited.block;
      const children = Array.isArray(node.children) ? node.children.filter((c) => !SKIP_TYPES.has(c?.type)) : [];
      const isText = node.type === "TEXT";
      const leaf = LEAF_TYPES.has(node.type) || children.length === 0;

      if (node.type !== "PAGE") {
        const out = { page, id, type: String(node.type), x: round(x), y: round(y), w: round(w), h: round(h), fixed };
        if (isText) out.text = textOf(node);
        if (block !== undefined) out.block = block;
        if (absolute) out.absolute = true;
        if (leaf) out.leaf = true;
        boxes.push(out);
      }
      if (isText) return;
      for (const child of children) visit(child, x, y, { fixed, absolute, block });
    };
    visit(pageNode, 0, 0, { fixed: false, absolute: false, block: undefined });
  });
  return boxes;
}

// ==========================================================================
// geometry
// ==========================================================================

function bodyOf(manifest, layoutId) {
  const layout = layoutById(manifest, layoutId);
  const page = manifest?.page ?? {};
  const declared = isRecord(layout) && layout.id === layoutId ? layout : null;
  const top = Number(declared?.body?.top ?? page.bodyTop) || 0;
  const bottom = Number(declared?.body?.bottom ?? page.bodyBottom) || 0;
  const h = Number(page.h) || 0;
  const budget = typeof declared?.bodyBudget === "number" ? declared.bodyBudget : h - top - bottom;
  return { top, bottom, limit: h - bottom, budget: round(budget) };
}

const excerpt = (text, n = 40) => {
  const s = String(text ?? "");
  return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
};

// The boxes the checks look at: content the flow placed. Fixed chrome repeats on every
// page by design, and a layout's absolutely positioned decoration (a rail mark, a cover
// tagline pinned to the trim) is where the template put it; inside a block, absolute is
// still relative to the block, so it moves with the block and counts.
const isFlowContent = (box) => !box.fixed && !(box.absolute && box.block === undefined);
const hasArea = (box) => box.w > 0 && box.h > 0;
const isGlyphText = (box) => box.type === "TEXT" && typeof box.text === "string" && box.text !== "";

const OVERSHOOT_TOLERANCE_PT = 0.5;
const OVERLAP_TOLERANCE_PT = 1;

/**
 * LM-W010 and LM-W011 over the flattened boxes.
 * @param {Box[]} boxes @param {object} spec @param {object} manifest @param {object} pageMap
 * @returns {object[]} diagnostics
 */
export function collectGeometry(boxes, spec, manifest, pageMap) {
  const owners = entryByPage(spec, pageMap);
  // Block content is the data file's and is always checked. Text a layout draws itself is
  // checked on body pages only: a cover's footer row or a closer's sign-off sits at the
  // trim by design, and the manifest's body box says nothing about where that chrome goes.
  const roleOf = (page) => {
    const owner = owners.get(page);
    const layout = owner ? layoutById(manifest, owner.entry?.layout) : null;
    return isRecord(layout) ? layout.role ?? "other" : "other";
  };
  const isChecked = (b) => b.block !== undefined || roleOf(b.page) === "body";
  const texts = (Array.isArray(boxes) ? boxes : []).filter((b) => isFlowContent(b) && hasArea(b) && isGlyphText(b) && isChecked(b));
  const diagnostics = [];

  // --- W010: below the body's bottom edge ---------------------------------
  for (const box of texts) {
    const owner = owners.get(box.page);
    if (!owner) continue;
    const body = bodyOf(manifest, owner.entry?.layout);
    const overshoot = box.y + box.h - body.limit;
    if (!(overshoot > OVERSHOOT_TOLERANCE_PT)) continue;
    const where = box.block === undefined ? "" : `, block ${box.block}`;
    const hint = box.block === undefined
      ? `Cut copy from ${JSON.stringify(owner.id)} or move a block to the next page entry. Template coder: this text is not inside any block — the layout draws it; keep layout chrome inside the body box or mark it \`fixed\`.`
      : `Cut copy from ${JSON.stringify(owner.id)}, or move the ${box.block} block to the next page entry: the renderer painted it past the footer instead of breaking the page.`;
    diagnostics.push(
      diag("LM-W010", {
        path: `/pages/${owner.index}`,
        message: `page ${box.page} (${JSON.stringify(owner.id)}${where}): text ${JSON.stringify(excerpt(box.text))} ends ${round(overshoot)} pt below the body's bottom edge (${round(body.limit)} pt)`,
        hint,
        meta: { page: box.page, id: owner.id, block: box.block ?? null, overshootPt: round(overshoot), limitPt: round(body.limit), box: { x: box.x, y: box.y, w: box.w, h: box.h } },
      }),
    );
  }

  // --- W011: two texts over each other -------------------------------------
  const byPage = new Map();
  for (const box of texts) {
    if (!byPage.has(box.page)) byPage.set(box.page, []);
    byPage.get(box.page).push(box);
  }
  for (const [page, list] of byPage) {
    const owner = owners.get(page);
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i];
        const b = list[j];
        const dx = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const dy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (!(dx > OVERLAP_TOLERANCE_PT && dy > OVERLAP_TOLERANCE_PT)) continue;
        const id = owner?.id ?? null;
        const blocks = [a.block, b.block].filter((t) => t !== undefined);
        diagnostics.push(
          diag("LM-W011", {
            path: owner ? `/pages/${owner.index}` : null,
            message: `page ${page}${id === null ? "" : ` (${JSON.stringify(id)})`}: text ${JSON.stringify(excerpt(a.text))} overlaps text ${JSON.stringify(excerpt(b.text))} by ${round(dx)} × ${round(dy)} pt`,
            hint: id === null
              ? "Cut copy on this page or move a block to the next page entry: the renderer boxed one text from a stale line count and painted the next over it."
              : `Cut copy from ${JSON.stringify(id)} so the ${blocks[0] ?? "last"} block fits above the page break, or move it to the next page entry: the renderer boxed it from a stale line count and painted the next text over it.`,
            meta: { page, id, blocks, overlapPt: { x: round(dx), y: round(dy) }, a: { x: a.x, y: a.y, w: a.w, h: a.h }, b: { x: b.x, y: b.y, w: b.w, h: b.h } },
          }),
        );
      }
    }
  }

  return diagnostics;
}

// ==========================================================================
// fixed elements that mix `render` and static children (LM-W012)
// ==========================================================================

/**
 * Walk the laid-out tree and flag every `fixed` element with at least one child that
 * carries a `render` prop and at least one that does not. The tree repeats a fixed
 * element on every page of its entry, so findings are folded to one per entry and shape.
 * @param {object} layoutTree @param {object} [spec] @param {object} [pageMap]
 * @returns {object[]} diagnostics
 */
export function collectFixedMixes(layoutTree, { spec = null, pageMap = null } = {}) {
  const owners = spec ? entryByPage(spec, pageMap) : new Map();
  const seen = new Set();
  const diagnostics = [];
  const pages = Array.isArray(layoutTree?.children) ? layoutTree.children : [];

  pages.forEach((pageNode, pageIndex) => {
    const page = pageIndex + 1;
    const owner = owners.get(page) ?? null;
    const visit = (node) => {
      if (!isRecord(node) || SKIP_TYPES.has(node.type)) return;
      const children = Array.isArray(node.children) ? node.children.filter((c) => isRecord(c) && !SKIP_TYPES.has(c.type)) : [];
      if (node.props?.fixed === true && children.length > 1) {
        const dynamic = children.filter((c) => isRecord(c.props) && "render" in c.props);
        const stat = children.filter((c) => !(isRecord(c.props) && "render" in c.props));
        if (dynamic.length > 0 && stat.length > 0) {
          const statics = stat.map((c) => (c.type === "TEXT" ? textOf(c) : `<${String(c.type).toLowerCase()}>`));
          const key = `${owner?.id ?? page} ${node.type} ${dynamic.length} ${statics.join("")}`;
          if (!seen.has(key)) {
            seen.add(key);
            const named = statics.filter((s) => s !== "").map((s) => JSON.stringify(excerpt(s))).join(", ");
            diagnostics.push(
              diag("LM-W012", {
                path: owner ? `/pages/${owner.index}` : null,
                message: `page ${page}${owner ? ` (${JSON.stringify(owner.id)})` : ""}: a fixed <${String(node.type).toLowerCase()}> mixes ${dynamic.length} \`render\` ${dynamic.length === 1 ? "child" : "children"} with ${stat.length} static ${stat.length === 1 ? "one" : "ones"}${named ? ` (${named})` : ""}`,
                hint: "Template coder: give every child of a fixed element a `render` prop, or none of them — react-pdf re-resolves the dynamic children on every page and has been seen to drop the static siblings, so the footer prints only its folio.",
                meta: { page, id: owner?.id ?? null, type: String(node.type), dynamic: dynamic.length, static: stat.length },
              }),
            );
          }
        }
      }
      for (const child of children) visit(child);
    };
    visit(pageNode);
  });
  return diagnostics;
}

// ==========================================================================
// body budget
// ==========================================================================

/**
 * Per entry: how far down the body its first page's flow content reaches. `usedPt` is the
 * lowest bottom edge of a painted, non-fixed box on the entry's first page, measured from
 * the layout's body top and clamped at zero; `remainingPt` is the budget minus that, and
 * goes negative when the page is over-full. `absolute` is set when the page has no flow
 * content at all but does draw text the layout pinned in place — a cover set at the trim —
 * so there is nothing to measure, and a reading of 0 pt would claim an empty page.
 * @param {Box[]} boxes @param {object} spec @param {object} manifest @param {object} pageMap
 * @returns {Map<number, { usedPt: number, remainingPt: number, budgetPt: number, absolute?: true }>} keyed by entry index
 */
export function bodyUsage(boxes, spec, manifest, pageMap) {
  const entries = Array.isArray(spec?.pages) ? spec.pages : [];
  const keys = entryKeys(spec ?? {});
  const byId = pageMap?.byId ?? {};
  const out = new Map();
  const list = Array.isArray(boxes) ? boxes : [];

  entries.forEach((entry, index) => {
    const span = Object.hasOwn(byId, keys[index]) ? byId[keys[index]] : undefined;
    if (!isRecord(span) || !Number.isFinite(span.start)) return;
    const body = bodyOf(manifest, entry?.layout);
    let bottom = body.top;
    let flow = false;
    let pinned = false;
    for (const box of list) {
      if (box.page !== span.start || !box.leaf || !hasArea(box)) continue;
      if (box.type === "TEXT" && !isGlyphText(box)) continue;
      if (!isFlowContent(box)) {
        // Text, not decoration: a rail mark or a plate alone does not make a page "set".
        if (!box.fixed && isGlyphText(box)) pinned = true;
        continue;
      }
      // Chrome above the body (a running header the layout did not mark fixed) is not usage.
      if (box.y + box.h <= body.top) continue;
      flow = true;
      bottom = Math.max(bottom, box.y + box.h);
    }
    const usedPt = round(Math.max(0, bottom - body.top));
    const reading = { usedPt, remainingPt: round(body.budget - usedPt), budgetPt: body.budget };
    if (!flow && pinned) reading.absolute = true;
    out.set(index, reading);
  });
  return out;
}

/** The `<slug>.boxes.json` document. */
export function boxesDocument({ slug, page, boxes }) {
  return {
    schemaVersion: 1,
    slug: String(slug ?? ""),
    page: { w: Number(page?.w) || 0, h: Number(page?.h) || 0 },
    boxes: (Array.isArray(boxes) ? boxes : []).map(({ page: p, id, type, x, y, w, h, fixed, text, block, absolute }) => {
      const out = { page: p, id, type, x, y, w, h, fixed };
      if (text !== undefined) out.text = text;
      if (block !== undefined) out.block = block;
      if (absolute) out.absolute = true;
      return out;
    }),
  };
}
