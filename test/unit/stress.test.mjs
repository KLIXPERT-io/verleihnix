// `template check --stress` (B.5.2), the parts that need no renderer: where the sweep samples,
// how a laid-out tree is read (ink, escapes, given vs laid text), how one sample is judged
// (stays / moves / splits, blank page, overflow, overlap, lost copy), and how the parent folds
// samples into ranges, LM-W016 and the table. Trees are synthetic, in the shape
// @react-pdf/layout produces: `box` relative to the parent, `props`, `style`, `children`, and
// `lines` (each with its own box) on TEXT nodes.
import test from "node:test";
import assert from "node:assert/strict";

import { BLOCK_MARK } from "../../src/build/boxes.mjs";
import {
  STRESS_STEP_PT,
  classifySample,
  edgeOffsets,
  findOverflow,
  findOverlap,
  lostStrings,
  propStrings,
  readTree,
  reserveNames,
  sweepOffsets,
} from "../../src/build/stress.mjs";
import { foldRanges, formatStress, planStress, rangeText, stressDiagnostics } from "../../src/pkg/stress.mjs";
import { CATALOGUE } from "../../src/core/diagnostics.mjs";
import { explain } from "../../src/core/explain.mjs";

const NAMES = { spacer: "vx:spacer", witness: "vx:witness" };

const box = (top, left, width, height, extra = {}) => ({ top, left, width, height, ...extra });
const lines = (string, count, height = 15) =>
  Array.from({ length: count }, (_, i) => ({ string: count === 1 ? string : `${string} ${i + 1}`, box: { x: 0, y: i * height, width: 400, height } }));
const text = (string, geometry, { props = {}, style = {}, count = 1, lineH = 15, given } = {}) => ({
  type: "TEXT",
  box: geometry,
  props,
  style,
  lines: string === null ? [] : lines(string, count, lineH),
  children: [{ type: "TEXT_INSTANCE", value: given ?? (count === 1 ? string ?? "" : Array.from({ length: count }, (_, i) => `${string} ${i + 1}`).join("")) }],
});
const view = (geometry, children = [], { props = {}, style = {} } = {}) => ({ type: "VIEW", box: geometry, props, style, children });
const wrapper = (type, geometry, children) => view(geometry, children, { props: { [BLOCK_MARK]: type } });
const page = (children) => ({ type: "PAGE", box: box(0, 0, 595.28, 841.89), props: {}, style: {}, children });
const doc = (...pages) => ({ type: "DOCUMENT", box: {}, props: {}, children: pages });

// ==========================================================================
// the offsets
// ==========================================================================

test("sweepOffsets: the head end first, every step below it, edges merged, nothing at or past the edge", () => {
  assert.equal(STRESS_STEP_PT, 24);
  assert.deepEqual(sweepOffsets({ head: 130, budget: 200, step: 24 }), [130, 144, 168, 192]);
  // An offset within a point of one already taken adds nothing; one at the budget is the edge itself.
  assert.deepEqual(sweepOffsets({ head: 143.5, budget: 192, step: 24 }), [143.5, 168]);
  assert.deepEqual(
    sweepOffsets({ head: 130, budget: 200, step: 24, edges: [100, 150.25, 151.25, 168.4, 199.5, 200, 250] }),
    [130, 144, 150.25, 151.25, 168, 192, 199.5],
  );
  // A step longer than the body still sweeps the head end.
  assert.deepEqual(sweepOffsets({ head: 40, budget: 100, step: 500 }), [40]);
});

test("edgeOffsets: either side of where the box, and then the ink, meets the bottom edge", () => {
  assert.deepEqual(edgeOffsets({ budget: 600, boxH: 100, paintH: 90 }), [499.5, 500.5, 509.5, 510.5]);
  // A box that paints all the way down has one edge, not two.
  assert.deepEqual(edgeOffsets({ budget: 600, boxH: 100, paintH: 99.8 }), [499.5, 500.5]);
  assert.deepEqual(edgeOffsets({ budget: 600, boxH: 0 }), []);
});

test("reserveNames: the engine's blocks never take a name the template uses", () => {
  assert.deepEqual(reserveNames({ p: () => null }), NAMES);
  assert.deepEqual(reserveNames({ "vx:spacer": () => null, "vx:spacer~": () => null }), { spacer: "vx:spacer~~", witness: "vx:witness" });
  assert.deepEqual(reserveNames(null), NAMES);
});

// ==========================================================================
// reading the tree
// ==========================================================================

test("readTree: page-absolute ink, fixed and invisible subtrees left out, a squeezed text escapes its box", () => {
  const squeezed = text("Row", box(0, 0, 400, 0), { count: 3 });
  const tree = doc(page([
    view(box(10, 0, 500, 20), [text("Header", box(0, 0, 500, 10))], { props: { fixed: true } }),
    view(box(30, 0, 500, 20), [text("Ghost", box(0, 0, 500, 10))], { style: { opacity: 0 } }),
    wrapper("rows", box(700, 56, 480, 10), [view(box(0, 0, 480, 10), [squeezed])]),
    view(box(720, 56, 480, 10), [], { style: { backgroundColor: "#eee" } }),
    view(box(740, 56, 480, 10), [], { style: { backgroundColor: "transparent" } }),
    view(box(760, 56, 480, 10), [], { style: { borderTopWidth: 0.75 } }),
  ]));
  const { boxes, ink, runs } = readTree(tree);
  assert.ok(!ink.some((b) => b.text === "Header"), "fixed chrome is not the flow");
  assert.ok(!ink.some((b) => b.text === "Ghost"), "opacity 0 paints nothing");
  const row = ink.find((b) => b.block === "rows");
  assert.equal(row.y, 700);
  assert.equal(row.x, 56);
  assert.equal(row.h, 45, "a text is as tall as its lines print, not as its box");
  assert.equal(row.escapes, true);
  assert.deepEqual(ink.filter((b) => b.type === "VIEW").map((b) => b.y), [720, 760], "a background or a border is ink; a transparent box is not");
  assert.ok(boxes.some((b) => b.block === "rows" && b.type === "VIEW" && b.h === 10), "every box is listed, ink or not");
  assert.deepEqual(runs.find((r) => r.block === "rows"), { page: 1, block: "rows", given: "Row 1Row 2Row 3", laid: "Row 1Row 2Row 3" });
});

test("readTree: ink that fits its boxes does not escape; an absolute child is marked and measured against nothing", () => {
  const tree = doc(page([
    wrapper("p", box(100, 56, 480, 40), [text("Fits", box(0, 0, 480, 30), { count: 2 })]),
    wrapper("tag", box(200, 56, 480, 20), [
      text("Body", box(0, 0, 480, 15)),
      text("Hanging", box(20, 0, 100, 12), { style: { position: "absolute" }, lineH: 12 }),
    ]),
  ]));
  const { ink } = readTree(tree);
  assert.ok(ink.filter((b) => b.block === "p").every((b) => !b.escapes));
  const hanging = ink.find((b) => b.text === "Hanging");
  assert.equal(hanging.absolute, true);
  assert.ok(!hanging.escapes, "absolute is its own cause, not an escape");
});

// ==========================================================================
// judging one sample
// ==========================================================================

const SPAN = { start: 4, end: 5 };

test("classifySample: stays, moves, splits, none", () => {
  const inkOn = (...pages) => pages.map((p) => ({ page: p, type: "TEXT", x: 0, y: 100, w: 10, h: 10, block: "callout", text: "x" }));
  const judge = (ink) => classifySample({ span: SPAN, subject: "callout", names: NAMES, ink, boxes: [] }).landed;
  assert.equal(judge(inkOn(4)), "stays");
  assert.equal(judge(inkOn(5)), "moves");
  assert.equal(judge(inkOn(4, 5)), "splits");
  assert.equal(judge([]), "none");
});

test("classifySample: a page of nothing but chrome is blank; a witness that did not fit alone is not", () => {
  const ink = [{ page: 4, type: "TEXT", block: "p", x: 0, y: 700, w: 400, h: 50, text: "copy" }];
  const witness = { page: 5, type: "TEXT", block: NAMES.witness, x: 0, y: 90, w: 400, h: 15, text: "next" };
  const fragment = { page: 5, type: "VIEW", block: "p", x: 0, y: 90, w: 400, h: 0 };

  // The empty remainder of the block, then the witness: blank once the block is the last.
  assert.equal(classifySample({ span: SPAN, subject: "p", names: NAMES, ink: [...ink, witness], boxes: [fragment] }).blank, 5);
  // Only the witness, because it did not fit after the block: the block's own page is full.
  assert.equal(classifySample({ span: SPAN, subject: "p", names: NAMES, ink: [...ink, witness], boxes: [] }).blank, null);
  // Nothing at all.
  assert.equal(classifySample({ span: SPAN, subject: "p", names: NAMES, ink, boxes: [] }).blank, 5);
  // The block itself on the second page: it moved or split, which is correct.
  const moved = { page: 5, type: "TEXT", block: "p", x: 0, y: 90, w: 400, h: 50, text: "copy" };
  assert.equal(classifySample({ span: SPAN, subject: "p", names: NAMES, ink: [moved, witness], boxes: [fragment] }).blank, null);
  assert.equal(classifySample({ span: { start: 4, end: 4 }, subject: "p", names: NAMES, ink, boxes: [] }).pages, 1);
});

test("findOverflow: the block's ink past the edge, beyond the build's 0.5 pt tolerance, text first", () => {
  const limit = 765.89;
  const mine = (y, h, extra = {}) => ({ page: 4, type: "TEXT", block: "steps", x: 56, y, w: 400, h, text: "Row", ...extra });
  assert.equal(findOverflow({ span: SPAN, subject: "steps", names: NAMES, ink: [mine(700, 66)], limit }), null);
  assert.equal(findOverflow({ span: SPAN, subject: "steps", names: NAMES, ink: [mine(700, 66.3)], limit }), null, "within tolerance");
  const found = findOverflow({ span: SPAN, subject: "steps", names: NAMES, limit, ink: [
    mine(760, 30),
    { page: 4, type: "VIEW", block: "steps", x: 56, y: 760, w: 400, h: 60 },
  ] });
  assert.deepEqual(found, { page: 4, pt: 24.11, text: "Row", absolute: false });
  // Someone else's text past the edge is not the block's finding; the witness is, the block pushed it.
  const other = { ...mine(760, 30), block: "p" };
  assert.equal(findOverflow({ span: SPAN, subject: "steps", names: NAMES, ink: [other], limit }), null);
  assert.equal(findOverflow({ span: SPAN, subject: "steps", names: NAMES, ink: [{ ...mine(760, 30), block: NAMES.witness }], limit }).pt, 24.11);
  assert.equal(findOverflow({ span: SPAN, subject: "steps", names: NAMES, ink: [mine(760, 30, { absolute: true })], limit }).absolute, true);
});

test("findOverlap: text over text where one side is the block, named by what it landed on", () => {
  const t = (block, y, h, extra = {}) => ({ page: 4, type: "TEXT", block, x: 56, y, w: 400, h, text: `${block ?? "layout"} ${y}`, ...extra });
  const judge = (ink) => findOverlap({ span: SPAN, subject: "badge", names: NAMES, ink });
  assert.equal(judge([t("badge", 100, 20), t(NAMES.witness, 120, 15)]), null, "touching is not overlapping");
  assert.equal(judge([t("badge", 100, 20), t(NAMES.witness, 119.5, 15)]), null, "within the build's 1 pt tolerance");
  const next = judge([t("badge", 100, 20, { absolute: true }), t(NAMES.witness, 110, 15)]);
  assert.equal(next.with, "next");
  assert.deepEqual(next.pt, [400, 10]);
  assert.equal(next.absolute, true);
  assert.equal(judge([t("badge", 100, 20), t("badge", 110, 20)]).with, "self");
  assert.equal(judge([t(undefined, 100, 20), t("badge", 110, 20)]).with, "layout");
  // Neither side is the block, or the other side is the layout's absolute decoration.
  assert.equal(judge([t("p", 100, 20), t(NAMES.witness, 110, 15)]), null);
  assert.equal(judge([t(undefined, 100, 20, { absolute: true }), t("badge", 110, 20)]), null);
});

test("lostStrings: copy given to the renderer and not laid out, whatever the case, breaks or hyphens", () => {
  const strings = ["Notes on crop rotation", "SECOND ITEM", "assets/x.png", "Third"];
  const runs = [
    { given: "Notes on crop rotation", laid: "NOTES ON CROP ROTA-\nTION" },
    { given: "Second item", laid: "Second item" },
    { given: "Third", laid: "" },
  ];
  assert.deepEqual(lostStrings({ strings, runs }), ["Third"], "a path the block never draws is no finding");
  // A paragraph split across two pages reads as one run, with no chrome between the halves.
  assert.deepEqual(lostStrings({ strings: ["one two three four"], runs: [{ given: "one two three four", laid: "one two" }, { given: "one two three four", laid: " three four" }] }), []);
  assert.deepEqual(propStrings({ type: "check", items: ["a", "b", "a"], label: "L", n: 3, nested: { cite: "c" } }), ["a", "b", "L", "c"]);
});

// ==========================================================================
// the parent: plan, fold, report
// ==========================================================================

const MANIFEST = {
  layouts: [
    { id: "cover", role: "cover" },
    { id: "intro", role: "other" },
    { id: "section", role: "body" },
  ],
};
const PRESETS = [
  {
    id: "long",
    file: "presets/long.json",
    data: {
      template: "acme/guide@^1",
      locale: "en",
      slug: "long",
      meta: { title: "Long" },
      sources: [{ claim: "x" }],
      notes: "n",
      pages: [
        { id: "cover", layout: "cover", title: "Cover" },
        { id: "intro", layout: "intro", title: "Intro", blocks: [{ type: "p", text: "short" }] },
        { id: "s1", layout: "section", title: "One", blocks: [{ type: "p", text: "a much longer paragraph" }, { type: "check", items: ["a"] }] },
      ],
    },
  },
  {
    id: "short",
    file: "presets/short.json",
    data: { locale: "de", pages: [{ id: "s1", layout: "section", title: "Eins", blocks: [{ type: "check", items: ["a", "b", "c"] }] }] },
  },
];

test("planStress: the largest preset instance, real props only, body hosts first", () => {
  const plan = planStress({ manifest: MANIFEST, presets: PRESETS, blockTypes: ["p", "check", "callout"] });
  assert.deepEqual(plan.hosts, ["section", "intro"], "every layout a preset fills with blocks, role body first; the cover takes none");
  assert.deepEqual(plan.untested, [{ type: "callout", reason: "no preset uses it" }]);
  const [p, check] = plan.subjects;
  assert.deepEqual([p.type, p.preset, p.pointer], ["p", "long", "/pages/2/blocks/0"]);
  assert.deepEqual([check.type, check.preset, check.file, check.pointer], ["check", "short", "presets/short.json", "/pages/0/blocks/0"]);

  // The seed is the instance's own preset envelope, minus what a sweep has no use for, and one
  // entry per host — from the same preset where it has one — holding the block alone.
  assert.equal(p.seed.locale, "en");
  assert.equal(p.seed.meta.title, "Long");
  assert.ok(!("sources" in p.seed) && !("notes" in p.seed));
  assert.deepEqual(p.seed.pages.map((e) => [e.id, e.layout, e.blocks]), [
    ["s1", "section", [{ type: "p", text: "a much longer paragraph" }]],
    ["intro", "intro", [{ type: "p", text: "a much longer paragraph" }]],
  ]);
  assert.equal(check.seed.locale, "de");
  assert.deepEqual(check.seed.pages.map((e) => [e.id, e.title]), [["s1", "Eins"], ["intro", "Intro"]], "a host the instance's preset lacks comes from another");
});

const sample = (offset, ...fail) => ({ offset, landed: "stays", pages: 1, fail });

test("foldRanges and rangeText: contiguous failing samples become one range", () => {
  const samples = [
    sample(130), sample(144, { kind: "blank" }), sample(168, { kind: "blank" }), sample(192),
    sample(598.85, { kind: "blank" }), sample(600, { kind: "blank", cause: "remainder" }), sample(624, { kind: "overflow" }),
  ];
  assert.deepEqual(foldRanges(samples, "blank"), [{ from: 144, to: 168, count: 2 }, { from: 598.85, to: 600, count: 2 }]);
  assert.deepEqual(foldRanges(samples, "overflow"), [{ from: 624, to: 624, count: 1 }]);
  assert.deepEqual(foldRanges(samples, "missing"), []);
  assert.equal(rangeText(foldRanges(samples, "blank")), "144–168, 599–600");
  assert.equal(rangeText([{ from: 671.6, to: 672.4 }]), "672");
});

const BLOCKS = [
  {
    type: "steps",
    preset: "field-guide",
    file: "presets/field-guide.json",
    pointer: "/pages/6/blocks/0",
    ok: true,
    layouts: [
      { layout: "section", samples: [
        sample(600),
        sample(624, { kind: "overflow", pt: 46.16, cause: "squeezed", text: "A dated garden label" }, { kind: "overlap", pt: [449, 14.85], with: "self", cause: "squeezed", text: ["Seed packets", "The same day"] }),
        sample(648, { kind: "overflow", pt: 70.16, cause: "squeezed", text: "A dated garden label" }),
      ] },
      { layout: "intro", samples: [sample(600), sample(624, { kind: "overflow", pt: 40, cause: "squeezed", text: "A dated garden label" })] },
    ],
  },
  { type: "callout", preset: "field-guide", file: "presets/field-guide.json", pointer: "/pages/3/blocks/1", ok: true, layouts: [{ layout: "section", samples: [sample(600), sample(624)] }] },
  { type: "plate", preset: "x", file: "presets/x.json", pointer: "/pages/0/blocks/0", ok: false, error: { message: "boom" } },
];

test("stressDiagnostics: one LM-W016 per block and failure, ranges per layout, the hint by cause", () => {
  const found = stressDiagnostics(BLOCKS, { step: 24 });
  assert.deepEqual(found.map((d) => [d.code, d.meta.block, d.meta.kind]), [["LM-W016", "steps", "overflow"], ["LM-W016", "steps", "overlap"]]);
  const [over, lap] = found;
  assert.equal(over.severity, "warning");
  assert.equal(over.path, "presets/field-guide.json#/pages/6/blocks/0");
  assert.equal(
    over.message,
    'block "steps" (field-guide /pages/6/blocks/0) prints below the body\'s bottom edge when it starts 624–648 pt down "section"; 624 pt down "intro" — 3 of 5 offsets, up to 70.16 pt past it ("A dated garden label")',
  );
  assert.match(over.hint, /^Template coder: the steps block: react-pdf kept it on a page it does not fit on/);
  assert.match(over.hint, /`wrap: false` on the block's root/);
  assert.deepEqual(over.meta.layouts, [
    { layout: "section", ranges: [[624, 648]], failing: 2, samples: 3 },
    { layout: "intro", ranges: [[624, 624]], failing: 1, samples: 2 },
  ]);
  assert.deepEqual(over.meta.causes, ["squeezed"]);
  assert.match(lap.message, /prints its own lines over each other when it starts 624 pt down the body of layout "section"/);

  // An absolute child and a margin remainder get their own advice.
  const tag = { ...BLOCKS[1], type: "badge", layouts: [{ layout: "section", samples: [
    sample(650, { kind: "overflow", pt: 7.1, cause: "absolute", text: "TAG" }, { kind: "blank", page: 2, cause: "remainder" }),
  ] }] };
  const [tagOver, tagBlank] = stressDiagnostics([tag]);
  assert.match(tagOver.hint, /absolutely positioned child/);
  assert.match(tagBlank.hint, /`marginTop`/);
  assert.match(tagBlank.message, /leaves a blank page behind when it starts 650 pt down the body of layout "section" — 1 of 1 offsets$/);
});

test("LM-W016 is catalogued, addresses the template coder, and is explained", () => {
  assert.equal(CATALOGUE["LM-W016"].severity, "warning");
  assert.match(CATALOGUE["LM-W016"].hint, /^Template coder:/);
  const long = explain("w16");
  assert.equal(long.code, "LM-W016");
  assert.match(long.checks, /--stress-step/);
  assert.equal(long.strictPromoted, false, "template check --strict promotes every warning on its own");
});

test("formatStress: one line per block in the page map's style, the untested ones last", () => {
  const blocks = BLOCKS.map((b) => (b.ok ? { ...b, findings: b.type === "steps" ? [{ kind: "overflow", where: "section 624–648, intro 624" }] : [] } : b));
  const lines = formatStress({ ran: true, step: 24, jobs: 8, layouts: ["section", "intro"], blocks, untested: [{ type: "gantt", reason: "no preset uses it" }] });
  assert.equal(lines[0], "stress  ·  3 blocks on layouts section, intro  ·  step 24 pt  ·  8 jobs  ·  2 failing");
  assert.match(lines[1], /^ {4}block +instance +offsets  findings$/);
  assert.match(lines[2], /^ {2}! steps +field-guide \/pages\/6\/blocks\/0 +5  overflow section 624–648, intro 624$/);
  assert.match(lines[3], /^ {4}callout +field-guide \/pages\/3\/blocks\/1 +2  clean$/);
  assert.match(lines[4], /^ {2}! plate .*could not be swept: boom$/);
  assert.match(lines[5], /^ {4}gantt .*not stress-tested: no preset uses it$/);
  assert.deepEqual(formatStress({ ran: false }), []);
});
