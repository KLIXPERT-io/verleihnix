// Regressions for four defects in the render core: the page-map key that `buildDocument`
// and the readers of the page map derived separately, the block/layout registry lookups
// that answered for Object.prototype, the contents index that gave every prefatory entry
// "00", and the unchecked SOURCE_DATE_EPOCH.
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { Page, Text } from "@react-pdf/renderer";

import {
  buildContext,
  buildDocument,
  collectOverflow,
  collectPageGaps,
  deriveToc,
  entryKeys,
  makeCollector,
  sourceDateEpoch,
} from "../../src/build/render.mjs";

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

/** A package whose layouts render an empty page, so the element tree can be inspected. */
function pkg(extra = {}) {
  const render = () => e(Page, { size: "A4" }, e(Text, { key: "t" }, "x"));
  return {
    manifest: MANIFEST,
    root: ".",
    layouts: { cover: { render }, intro: { render }, section: { render }, closing: { render } },
    blocks: { p: () => null },
    ...extra,
  };
}

/** The keys `buildDocument` hands the probe, taken from the element tree it returns. */
function probeKeys(spec) {
  const seen = [];
  const doc = buildDocument(spec, pkg(), { onProbe: (id) => seen.push(id) });
  for (const page of React.Children.toArray(doc.props.children)) {
    const first = React.Children.toArray(page.props.children)[0];
    first.props.render({ pageNumber: 1, totalPages: 1 });
  }
  return seen;
}

test("an entry without an id is measured and read back under the same key", () => {
  const spec = { pages: [{ layout: "section" }, { id: "second", layout: "section" }] };
  const keys = entryKeys(spec);
  assert.deepEqual(probeKeys(spec), keys, "the probe key is the key the readers look up");

  const pageMap = { total: 3, byId: { [keys[0]]: { start: 1, end: 2 }, second: { start: 3, end: 3 } } };
  const found = collectOverflow(spec, MANIFEST, pageMap);
  assert.equal(found.overflow.length, 1, "the id-less entry spills and must be reported");
  assert.equal(found.overflow[0].pages[0], 1);
  assert.equal(typeof found.overflow[0].id, "string");
  assert.ok(found.overflow[0].id.length > 0, "the report schema needs a non-empty id");
  assert.equal(found.diagnostics.filter((d) => d.code === "LM-E004")[0].path, "/pages/0");
});

test("an id-less entry reaches the contents and the blank-page map", () => {
  const spec = {
    pages: [
      { layout: "intro", toc: { title: "Introduction" } },
      { id: "s1", layout: "section", toc: { title: "One" } },
    ],
  };
  const keys = entryKeys(spec);
  const pageMap = { total: 2, byId: { [keys[0]]: { start: 1, end: 1 }, s1: { start: 2, end: 2 } } };
  assert.equal(deriveToc(spec, MANIFEST, pageMap)[0].page, 1, "FR-038: the entry has a measured start");
  assert.deepEqual(collectPageGaps(spec, MANIFEST, pageMap).gaps, [], "both entries are placed");
});

test("a declared id cannot claim another entry's positional key", () => {
  const spec = { pages: [{ id: "page-1", layout: "cover" }, { layout: "section" }] };
  const keys = entryKeys(spec);
  assert.equal(keys[0], "page-1");
  assert.notEqual(keys[1], "page-1", "the fallback must not collide with a legal id");
  assert.deepEqual(probeKeys(spec), keys);

  // The cover occupies one page; only the id-less entry spills.
  const pageMap = { total: 3, byId: { "page-1": { start: 1, end: 1 }, [keys[1]]: { start: 2, end: 3 } } };
  const found = collectOverflow(spec, MANIFEST, pageMap);
  assert.equal(found.overflow.length, 1);
  assert.equal(found.diagnostics.filter((d) => d.code === "LM-E004")[0].path, "/pages/1");
});

test("entryKeys is stable and total", () => {
  const spec = { pages: [{ layout: "a" }, { id: "", layout: "b" }, { id: "x", layout: "c" }, {}] };
  const keys = entryKeys(spec);
  assert.equal(keys.length, 4);
  assert.equal(new Set(keys).size, 4, "every entry gets its own key");
  assert.deepEqual(entryKeys(spec), keys, "the derivation does not depend on call order");
  assert.deepEqual(entryKeys({}), []);
});

test("a block type naming an Object.prototype member is LM-E001, not a silent drop", () => {
  const ctx = buildContext({ pages: [] }, pkg(), null);
  for (const type of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__", "propertyIsEnumerable"]) {
    assert.throws(
      () => ctx.renderBlocks([{ type }], {}),
      (err) => err.code === "LM-E001" && err.message.includes(type),
      `block type ${type} must stop the build`,
    );
  }
});

test("a layout naming an Object.prototype member is an unknown layout", () => {
  const spec = { pages: [{ id: "a", layout: "toString" }] };
  assert.throws(() => buildDocument(spec, pkg(), {}), (err) => err.code === "LM-E012");
  assert.equal(deriveToc({ pages: [{ id: "a", layout: "toString", toc: true }] }, MANIFEST)[0].n, "00");
});

test("the page map is not answered by Object.prototype", () => {
  const collector = makeCollector();
  collector.onProbe("__proto__", 2, 4);
  collector.onProbe("real", 1, 4);
  const { byId } = collector.result();
  assert.equal(Object.getPrototypeOf(byId), null);
  assert.deepEqual(byId.__proto__, { start: 2, end: 2 }, "an id of __proto__ is stored, not swallowed");
  assert.equal(byId.toString, undefined);

  const spec = { pages: [{ id: "toString", layout: "section" }] };
  assert.deepEqual(collectOverflow(spec, MANIFEST, { total: 1, byId: {} }).overflow, []);
});

test("two prefatory entries get distinct contents marks and the first still reads 00", () => {
  const spec = {
    pages: [
      { id: "cover", layout: "cover" },
      { id: "foreword", layout: "intro", toc: { title: "Foreword" } },
      { id: "intro", layout: "intro", toc: { title: "Introduction" } },
      { id: "s1", layout: "section", toc: { title: "One" } },
      { id: "s2", layout: "section", toc: { title: "Two" } },
      { id: "closing", layout: "closing", toc: { title: "Next" } },
    ],
  };
  const marks = deriveToc(spec, MANIFEST).map((entry) => entry.n);
  assert.deepEqual(marks, ["00", "0a", "01", "02", "→"]);
  assert.equal(new Set(marks).size, marks.length, "no two contents rows share a mark");
});

test("the shipped shape — one prefatory entry — still numbers 00, 01, 02, →", () => {
  const spec = {
    pages: [
      { id: "cover", layout: "cover" },
      { id: "intro", layout: "intro", toc: { title: "Introduction" } },
      { id: "s1", layout: "section", toc: { title: "One" } },
      { id: "s2", layout: "section", toc: { title: "Two" } },
      { id: "closing", layout: "closing", toc: true },
    ],
  };
  assert.deepEqual(deriveToc(spec, MANIFEST).map((entry) => entry.n), ["00", "01", "02", "→"]);
});

test("SOURCE_DATE_EPOCH out of range names the variable instead of crashing the render", () => {
  assert.equal(sourceDateEpoch({ SOURCE_DATE_EPOCH: "8640000000000" }).getTime(), 8_640_000_000_000_000);
  for (const value of ["8640000000001", "1770000000000000000", String(Number.MAX_SAFE_INTEGER)]) {
    assert.throws(
      () => sourceDateEpoch({ SOURCE_DATE_EPOCH: value }),
      (err) => err.exitCode === 3 && err.message.includes("SOURCE_DATE_EPOCH") && err.hint.includes("seconds"),
      `SOURCE_DATE_EPOCH=${value}`,
    );
  }
});

test("SOURCE_DATE_EPOCH reads blank as unset, the way pack and the report do", () => {
  const zipEpoch = Date.UTC(1980, 0, 1);
  assert.equal(sourceDateEpoch({}).getTime(), zipEpoch);
  assert.equal(sourceDateEpoch({ SOURCE_DATE_EPOCH: "" }).getTime(), zipEpoch);
  assert.equal(sourceDateEpoch({ SOURCE_DATE_EPOCH: "  " }).getTime(), zipEpoch);
  assert.equal(sourceDateEpoch({ SOURCE_DATE_EPOCH: "abc" }).getTime(), zipEpoch);
  assert.equal(sourceDateEpoch({ SOURCE_DATE_EPOCH: "1700000000" }).getTime(), 1_700_000_000_000);
});
