// The measured tree, read three ways: text past the body's bottom edge (LM-W010), text
// over text (LM-W011), a fixed element mixing `render` and static children (LM-W012),
// and the body budget reading per entry. Synthetic laid-out trees in the shape
// @react-pdf/layout produces: per-node `type`, `box` relative to the parent, `props`,
// `children`, and `lines` on TEXT nodes.
import test from "node:test";
import assert from "node:assert/strict";

import {
  BLOCK_MARK,
  bodyUsage,
  boxesDocument,
  collectFixedMixes,
  collectGeometry,
  flattenBoxes,
} from "../../src/build/boxes.mjs";

const MANIFEST = {
  page: { w: 595.28, h: 841.89, bodyTop: 60, bodyBottom: 60 },
  layouts: [{ id: "section", role: "body" }],
};
const SPEC = { pages: [{ id: "a", layout: "section" }, { id: "b", layout: "section" }] };
const PAGE_MAP = { total: 2, byId: { a: { start: 1, end: 1 }, b: { start: 2, end: 2 } } };

const box = (top, left, width, height) => ({ top, left, width, height });
const text = (string, geometry, props = {}, children = []) => ({
  type: "TEXT",
  box: geometry,
  props,
  lines: string === null ? [] : [{ string }],
  children: [{ type: "TEXT_INSTANCE", value: string ?? "" }, ...children],
});
const view = (geometry, props, children, style = {}) => ({ type: "VIEW", box: geometry, props, style, children });
const page = (children) => ({ type: "PAGE", box: box(0, 0, 595.28, 841.89), props: {}, children });
const doc = (...pages) => ({ type: "DOCUMENT", box: {}, props: {}, children: pages });

/** Page 1: one overshoot, one overlap, one nested run, one fixed footer, two decoys. */
function tree() {
  const overshoot = view(box(700, 40, 500, 100), { [BLOCK_MARK]: "p" }, [
    text("Overshooting paragraph that runs past the footer", box(0, 0, 500, 100)),
  ]);
  const alpha = text("Alpha", box(100, 40, 200, 20), { [BLOCK_MARK]: "p" });
  const beta = text("Beta", box(110, 40, 200, 20), { [BLOCK_MARK]: "p" });
  // A nested run: the parent draws the lines, the child is folded into it even with a
  // box that would overlap its parent.
  const nested = text("Outer nested", box(300, 40, 200, 20), {}, [text("nested", box(0, 0, 200, 20))]);
  const footer = view(box(800, 40, 500, 30), { fixed: true }, [text("Footer past the edge", box(0, 0, 100, 30))], { position: "absolute" });
  const blank = text("   ", box(100, 40, 200, 20));
  const empty = text(null, box(400, 40, 0, 0));
  return doc(page([overshoot, alpha, beta, nested, footer, blank, empty]), page([text("Second page", box(100, 40, 200, 20))]));
}

test("flattenBoxes: page-absolute coordinates, inherited fixed, block mark, nested runs folded", () => {
  const outer = view(box(50, 40, 515, 23), { [BLOCK_MARK]: "quote" }, [
    view(box(5, 25, 485, 13), {}, [text("Hello", box(0, 0, 485, 13))]),
  ]);
  const boxes = flattenBoxes(doc(page([outer])), { spec: SPEC, pageMap: PAGE_MAP });
  const hello = boxes.find((b) => b.type === "TEXT");
  assert.equal(hello.x, 65);
  assert.equal(hello.y, 55);
  assert.equal(hello.text, "Hello");
  assert.equal(hello.block, "quote");
  assert.equal(hello.id, "a");
  assert.equal(hello.page, 1);
  assert.equal(hello.fixed, false);

  const all = flattenBoxes(tree(), { spec: SPEC, pageMap: PAGE_MAP });
  assert.ok(all.every((b) => b.type !== "TEXT_INSTANCE"));
  assert.equal(all.filter((b) => b.text === "nested").length, 0, "a run inside a TEXT is not a box of its own");
  const footerText = all.find((b) => b.text === "Footer past the edge");
  assert.equal(footerText.fixed, true, "fixed is inherited from the ancestor");
  assert.equal(footerText.absolute, true);
  assert.equal(all.find((b) => b.text === "Second page").id, "b");
});

test("LM-W010 fires for the overshoot only — not the fixed footer, not zero-area or blank text", () => {
  const boxes = flattenBoxes(tree(), { spec: SPEC, pageMap: PAGE_MAP });
  const found = collectGeometry(boxes, SPEC, MANIFEST, PAGE_MAP).filter((d) => d.code === "LM-W010");
  assert.equal(found.length, 1, JSON.stringify(found));
  const [d] = found;
  assert.equal(d.severity, "warning");
  assert.equal(d.path, "/pages/0");
  assert.equal(d.message, 'page 1 ("a", block p): text "Overshooting paragraph that runs past t…" ends 18.11 pt below the body\'s bottom edge (781.89 pt)');
  assert.match(d.hint, /move the p block/);
  assert.equal(d.meta.overshootPt, 18.11);
});

test("LM-W010 names the template coder when the text is not inside any block", () => {
  const loose = text("Loose layout text", box(770, 40, 200, 20));
  const boxes = flattenBoxes(doc(page([loose])), { spec: SPEC, pageMap: PAGE_MAP });
  const [d] = collectGeometry(boxes, SPEC, MANIFEST, PAGE_MAP);
  assert.equal(d.code, "LM-W010");
  assert.match(d.hint, /Template coder: this text is not inside any block/);
  assert.equal(d.meta.block, null);
});

test("text a cover or closing layout draws itself is not checked; the same text inside a block is", () => {
  const manifest = { ...MANIFEST, layouts: [{ id: "cover", role: "cover" }, { id: "section", role: "body" }] };
  const spec = { pages: [{ id: "front", layout: "cover" }, { id: "s", layout: "section" }] };
  const pageMap = { total: 2, byId: { front: { start: 1, end: 1 }, s: { start: 2, end: 2 } } };
  const chrome = () => text("FIELD GUIDE · V1.0", box(790, 40, 200, 20));
  const overlapping = () => [text("Big", box(100, 40, 200, 20)), text("Type", box(105, 40, 200, 20))];
  const inBlock = view(box(790, 40, 200, 20), { [BLOCK_MARK]: "p" }, [text("Block copy on the cover", box(0, 0, 200, 20))]);
  const boxes = flattenBoxes(doc(page([chrome(), ...overlapping(), inBlock]), page([chrome(), ...overlapping()])), { spec, pageMap });
  const found = collectGeometry(boxes, spec, manifest, pageMap);
  assert.deepEqual(
    found.map((d) => [d.code, d.path]),
    [["LM-W010", "/pages/0"], ["LM-W010", "/pages/1"], ["LM-W011", "/pages/1"]],
    JSON.stringify(found),
  );
  assert.match(found[0].message, /Block copy on the cover/);
});

test("LM-W011 fires once for Alpha/Beta and ignores nested runs, blank text and the fixed footer", () => {
  const boxes = flattenBoxes(tree(), { spec: SPEC, pageMap: PAGE_MAP });
  const found = collectGeometry(boxes, SPEC, MANIFEST, PAGE_MAP).filter((d) => d.code === "LM-W011");
  assert.equal(found.length, 1, JSON.stringify(found));
  const [d] = found;
  assert.equal(d.path, "/pages/0");
  assert.equal(d.message, 'page 1 ("a"): text "Alpha" overlaps text "Beta" by 200 × 10 pt');
  assert.deepEqual(d.meta.overlapPt, { x: 200, y: 10 });
});

test("an overlap of 1 pt or less in either axis is not a finding", () => {
  const a = text("One", box(100, 40, 200, 20));
  const b = text("Two", box(119, 40, 200, 20));
  const boxes = flattenBoxes(doc(page([a, b])), { spec: SPEC, pageMap: PAGE_MAP });
  assert.deepEqual(collectGeometry(boxes, SPEC, MANIFEST, PAGE_MAP), []);
});

test("absolutely positioned layout chrome outside any block is not checked; inside a block it is", () => {
  const chrome = text("Cover tagline pinned to the trim", box(800, 40, 200, 20), {}, []);
  chrome.style = { position: "absolute" };
  const inBlock = view(box(760, 40, 500, 40), { [BLOCK_MARK]: "quote" }, [
    Object.assign(text("Decorative mark", box(0, 0, 100, 40)), { style: { position: "absolute" } }),
  ]);
  const boxes = flattenBoxes(doc(page([chrome, inBlock])), { spec: SPEC, pageMap: PAGE_MAP });
  const found = collectGeometry(boxes, SPEC, MANIFEST, PAGE_MAP);
  assert.equal(found.length, 1);
  assert.match(found[0].message, /Decorative mark/);
});

test("LM-W012: a fixed element mixing render and static children, once per entry", () => {
  const mixed = () =>
    view(box(800, 40, 500, 20), { fixed: true }, [
      text("acme.example", box(0, 0, 100, 20)),
      text("07", box(0, 400, 100, 20), { render: () => "07" }),
    ]);
  const allRender = view(box(800, 40, 500, 20), { fixed: true }, [
    text("a", box(0, 0, 100, 20), { render: () => "a" }),
    text("b", box(0, 100, 100, 20), { render: () => "b" }),
  ]);
  const allStatic = view(box(800, 40, 500, 20), { fixed: true }, [text("a", box(0, 0, 100, 20)), text("b", box(0, 100, 100, 20))]);
  const spec = { pages: [{ id: "flow", layout: "section" }] };
  const pageMap = { total: 2, byId: { flow: { start: 1, end: 2 } } };
  const found = collectFixedMixes(doc(page([mixed(), allRender, allStatic]), page([mixed()])), { spec, pageMap });
  assert.equal(found.length, 1, JSON.stringify(found));
  const [d] = found;
  assert.equal(d.code, "LM-W012");
  assert.equal(d.severity, "warning");
  assert.equal(d.path, "/pages/0");
  assert.equal(d.message, 'page 1 ("flow"): a fixed <view> mixes 1 `render` child with 1 static one ("acme.example")');
  assert.match(d.hint, /^Template coder: /);
  assert.deepEqual(collectFixedMixes(doc(page([allRender, allStatic]))), []);
});

test("bodyUsage reads the first page of each entry from its leaf boxes, fixed chrome excluded", () => {
  const boxes = flattenBoxes(tree(), { spec: SPEC, pageMap: PAGE_MAP });
  const usage = bodyUsage(boxes, SPEC, MANIFEST, PAGE_MAP);
  assert.deepEqual(usage.get(0), { usedPt: 740, remainingPt: -18.11, budgetPt: 721.89 });
  assert.deepEqual(usage.get(1), { usedPt: 60, remainingPt: 661.89, budgetPt: 721.89 });
});

test("bodyUsage respects a layout's own body box and clamps at zero", () => {
  const manifest = {
    page: { w: 595.28, h: 841.89, bodyTop: 60, bodyBottom: 60 },
    layouts: [{ id: "section", role: "body", body: { top: 200, bottom: 100 } }],
  };
  const boxes = flattenBoxes(doc(page([text("Header", box(100, 40, 200, 20))])), { spec: SPEC, pageMap: PAGE_MAP });
  const usage = bodyUsage(boxes, SPEC, manifest, PAGE_MAP);
  assert.deepEqual(usage.get(0), { usedPt: 0, remainingPt: 541.89, budgetPt: 541.89 });
});

test("bodyUsage marks a page set absolutely — pinned text, nothing in the flow — and only that page", () => {
  const pinned = (string, top) => view(box(top, 40, 500, 40), {}, [text(string, box(0, 0, 500, 40))], { position: "absolute" });
  const rail = view(box(60, 0, 8, 720), {}, [], { position: "absolute" });
  const footer = view(box(800, 40, 500, 30), { fixed: true }, [text("Footer", box(0, 0, 100, 30))], { position: "absolute" });
  const cover = page([pinned("The label is the plan.", 420), pinned("18 Oct 2024", 640), footer]);
  // A section that lost its flow: decoration and chrome are left, but no text was pinned.
  const stripped = page([rail, footer]);
  const boxes = flattenBoxes(doc(cover, stripped), { spec: SPEC, pageMap: PAGE_MAP });
  const usage = bodyUsage(boxes, SPEC, MANIFEST, PAGE_MAP);
  assert.deepEqual(usage.get(0), { usedPt: 0, remainingPt: 721.89, budgetPt: 721.89, absolute: true });
  assert.deepEqual(usage.get(1), { usedPt: 0, remainingPt: 721.89, budgetPt: 721.89 }, "an empty page still reads 0 pt");

  // One block in the flow is enough for a real reading, whatever else the layout pins.
  const mixed = page([pinned("Kicker", 20), text("A paragraph", box(100, 40, 200, 20), { [BLOCK_MARK]: "p" })]);
  const reread = bodyUsage(flattenBoxes(doc(mixed), { spec: SPEC, pageMap: PAGE_MAP }), SPEC, MANIFEST, PAGE_MAP);
  assert.deepEqual(reread.get(0), { usedPt: 60, remainingPt: 661.89, budgetPt: 721.89 });
});

test("boxesDocument is the file --dump-boxes writes", () => {
  const boxes = flattenBoxes(tree(), { spec: SPEC, pageMap: PAGE_MAP });
  const file = boxesDocument({ slug: "x", page: { w: 595.28, h: 841.89 }, boxes });
  assert.equal(file.schemaVersion, 1);
  assert.equal(file.slug, "x");
  assert.deepEqual(file.page, { w: 595.28, h: 841.89 });
  assert.equal(file.boxes.length, boxes.length);
  for (const b of file.boxes) {
    assert.deepEqual(Object.keys(b).slice(0, 8), ["page", "id", "type", "x", "y", "w", "h", "fixed"]);
    assert.ok(!("leaf" in b), "leaf is an internal flag, not part of the file");
  }
});
