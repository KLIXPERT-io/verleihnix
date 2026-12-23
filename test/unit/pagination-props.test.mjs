// B.3: a block controls its own pagination through the props on the element it returns.
// react-pdf reads `wrap`, `break`, `minPresenceAhead` and `fixed` off a <Page>'s direct
// children only, and every block is wrapped — so `renderBlocks` hoists them onto the
// wrapper. B.4: `ctx.toc[].seq` is the document-wide row number beside the role-scoped `n`.
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { Page, Text, View } from "@react-pdf/renderer";

import { buildContext, deriveToc, paginationProps } from "../../src/build/render.mjs";
import { formatPageMap, makeReport, validateReport } from "../../src/build/report.mjs";
import { BLOCK_MARK } from "../../src/build/boxes.mjs";

const e = React.createElement;

const MANIFEST = {
  page: { w: 595.28, h: 841.89, bodyTop: 60, bodyBottom: 60 },
  layouts: [
    { id: "cover", role: "cover" },
    { id: "intro", role: "other" },
    { id: "section", role: "body" },
    { id: "closing", role: "closing" },
  ],
};

function pkg(blocks) {
  const render = () => e(Page, { size: "A4" }, e(Text, { key: "t" }, "x"));
  return {
    manifest: MANIFEST,
    root: ".",
    layouts: { cover: { render }, intro: { render }, section: { render }, closing: { render } },
    blocks,
  };
}

function wrappersFor(blocks, list) {
  const spec = { pages: [{ id: "s", layout: "section", blocks: list }] };
  const ctx = buildContext(spec, pkg(blocks), spec.pages[0]);
  return ctx.renderBlocks(list, {});
}

test("the wrapper carries the block element's wrap, break, minPresenceAhead and fixed", () => {
  const blocks = {
    heading: () => e(View, { minPresenceAhead: 120, wrap: false }, e(Text, null, "h")),
    banner: () => e(View, { break: true, fixed: true }, e(Text, null, "b")),
  };
  const [heading, banner] = wrappersFor(blocks, [{ type: "heading" }, { type: "banner" }]);
  assert.equal(heading.type, View);
  assert.equal(heading.props.minPresenceAhead, 120);
  assert.equal(heading.props.wrap, false);
  assert.equal(heading.props[BLOCK_MARK], "heading");
  assert.ok(!("break" in heading.props), "a prop the element did not set is not put on the wrapper");
  assert.ok(!("fixed" in heading.props));
  assert.equal(banner.props.break, true);
  assert.equal(banner.props.fixed, true);
  assert.ok(!("wrap" in banner.props), "`wrap: undefined` would read as no-wrap; the key must be absent");
  // The block's element is still the wrapper's child, untouched.
  assert.equal(heading.props.children.props.minPresenceAhead, 120);
});

test("a block returning null, an array or a fragment hoists nothing and still renders", () => {
  const blocks = {
    nothing: () => null,
    many: () => [e(Text, { key: "a", wrap: false }, "a"), e(Text, { key: "b" }, "b")],
    frag: () => e(React.Fragment, null, e(Text, { minPresenceAhead: 50 }, "f")),
    other: () => e(Text, { style: { color: "red" } }, "no pagination props"),
  };
  const out = wrappersFor(blocks, [{ type: "nothing" }, { type: "many" }, { type: "frag" }, { type: "other" }]);
  assert.equal(out.length, 4);
  for (const wrapper of out) {
    assert.equal(wrapper.type, View);
    for (const key of ["wrap", "break", "minPresenceAhead", "fixed"]) {
      assert.ok(!(key in wrapper.props), `${key} must not be on the wrapper of ${wrapper.props[BLOCK_MARK]}`);
    }
  }
  assert.deepEqual(paginationProps(null), {});
  assert.deepEqual(paginationProps([e(Text, { wrap: false }, "x")]), {});
  assert.deepEqual(paginationProps(e(View, { wrap: false, minPresenceAhead: undefined })), { wrap: false });
});

test("ctx.toc[].seq counts every contents row document-wide while n stays role-scoped", () => {
  const spec = {
    pages: [
      { id: "cover", layout: "cover" },
      { id: "foreword", layout: "intro", toc: { title: "Foreword" } },
      { id: "s1", layout: "section", toc: { title: "One" } },
      { id: "s2", layout: "section" },
      { id: "s3", layout: "section", toc: { title: "Three" } },
      { id: "end", layout: "closing", toc: { title: "Next" } },
    ],
  };
  const toc = deriveToc(spec, MANIFEST, null);
  assert.deepEqual(toc.map((t) => t.id), ["foreword", "s1", "s3", "end"]);
  assert.deepEqual(toc.map((t) => t.n), ["00", "01", "03", "→"]);
  assert.deepEqual(toc.map((t) => t.seq), ["01", "02", "03", "04"]);
});

test("the report carries toc[].seq and entries[].usedPt/remainingPt, and validates with or without them", () => {
  const base = {
    slug: "x",
    template: { name: "acme/guide", version: "1.0.0" },
    page: { size: "A4", w: 595.28, h: 841.89 },
    total: 2,
    pdf: { file: "x.pdf", bytes: 1, sha256: "abc" },
    timings: { measureMs: 1, renderMs: 1 },
  };
  const rich = makeReport({
    ...base,
    entries: [
      { id: "a", layout: "section", role: "body", start: 1, end: 1, usedPt: 610.123, remainingPt: 85.767 },
      { id: "b", layout: "section", role: "body", start: 2, end: 2 },
    ],
    toc: [{ id: "a", seq: "01", title: "A", page: 1 }, { id: "b", title: "B", page: 2 }],
  });
  assert.deepEqual(validateReport(rich), { ok: true, errors: [] });
  assert.equal(rich.entries[0].usedPt, 610.12);
  assert.equal(rich.entries[0].remainingPt, 85.77);
  assert.ok(!("usedPt" in rich.entries[1]), "an entry the child did not measure stays as it was");
  assert.deepEqual(Object.keys(rich.toc[0]), ["id", "seq", "title", "page"]);
  assert.deepEqual(Object.keys(rich.toc[1]), ["id", "title", "page"]);
  assert.deepEqual(makeReport(rich), rich, "normalising is idempotent");

  const plain = makeReport({ ...base, entries: [{ id: "a", layout: "section", start: 1, end: 1 }], toc: [] });
  assert.deepEqual(validateReport(plain), { ok: true, errors: [] });
});

test("a page set absolutely carries absolute: true and prints — in the page map, not 0 / budget", () => {
  const report = makeReport({
    slug: "x",
    template: { name: "acme/guide", version: "1.0.0" },
    page: { size: "A4", w: 595.28, h: 841.89 },
    total: 2,
    entries: [
      { id: "cover", layout: "cover", role: "cover", start: 1, end: 1, usedPt: 0, remainingPt: 841.89, absolute: true },
      { id: "a", layout: "section", role: "body", start: 2, end: 2, usedPt: 0, remainingPt: 721.89, absolute: false },
    ],
    toc: [],
    pdf: { file: "x.pdf", bytes: 1, sha256: "abc" },
    timings: { measureMs: 1, renderMs: 1 },
  });
  assert.deepEqual(validateReport(report), { ok: true, errors: [] });
  assert.equal(report.entries[0].absolute, true);
  assert.ok(!("absolute" in report.entries[1]), "written only when true");
  assert.deepEqual(makeReport(report), report, "normalising is idempotent");
  assert.equal(validateReport({ ...report, entries: [{ ...report.entries[1], absolute: false }] }).ok, false);

  const rows = formatPageMap(report, { indent: "" });
  assert.match(rows.find((line) => line.includes("cover")), /\s—$/);
  assert.match(rows.find((line) => / a\s/.test(line)), /0 \/ 722 pt$/, "an empty body page still reads 0 pt");
});
