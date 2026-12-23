// FR-049 regressions. Each of these is a false negative the check used to wave through:
// copy an agent changed that fidelity reported as faithful. The controls at the end pin
// the other half of the contract — faithful placement must stay silent.
import test from "node:test";
import assert from "node:assert/strict";

import { fidelityReport } from "../../src/check/fidelity.mjs";
import { collectText, paragraphs } from "../../src/core/text.mjs";

const SCHEMA = {
  $defs: {
    layouts: {
      section: {
        type: "object",
        properties: {
          id: { type: "string" },
          layout: { type: "string" },
          title: { type: "string" },
          lede: { type: "string", vx: { derived: true } },
          facts: {
            type: "array",
            items: {
              type: "object",
              properties: {
                value: { type: "string", vx: { text: true } },
                label: { type: "string" },
              },
            },
          },
          meta: {
            type: "object",
            properties: { claim: { type: "string", vx: { text: true, derived: false } } },
          },
          toc: {
            type: "object",
            properties: {
              title: { type: "string" },
              claim: { type: "string", vx: { text: true, derived: false } },
            },
          },
          blocks: { type: "array", items: { $ref: "#/$defs/block" } },
        },
      },
    },
    block: { oneOf: [{ $ref: "#/$defs/blocks/p" }, { $ref: "#/$defs/blocks/table" }] },
    blocks: {
      p: { type: "object", properties: { type: { const: "p" }, text: { type: "string" } } },
      table: {
        type: "object",
        properties: {
          type: { const: "table" },
          head: { type: "array", items: { type: "string", vx: { text: true } } },
          rows: { type: "array", items: { type: "array", items: { type: "string", vx: { text: true } } } },
        },
      },
    },
  },
};

const report = (spec, sourceText) =>
  fidelityReport(spec, { sourcePath: "content/source.md", sourceText, contentSchema: SCHEMA });

const codes = (spec, sourceText) => report(spec, sourceText).diagnostics.map((d) => d.code);

const page = (fields) => ({ pages: [{ id: "section-01", layout: "section", ...fields }] });
const p = (text) => ({ type: "p", text });

// One long paragraph, so "how much of it was placed" is measurable.
const PARAGRAPH = "Most packets promise salad in six weeks from sowing. "
  + "They mean six weeks from the first leaf — and a cold spring can add a fortnight before that leaf "
  + "appears, so a late row is rarely a failed row. In practice the gardener writes down two dates, "
  + "the day of sowing and the day of the first leaf, because only the second one says when to come "
  + "back with a bowl.";

test("LM-W006 is scoped to one source paragraph, so a splice across the break is caught", () => {
  const source = [
    "Encryption at rest is not required for drives that never leave the building.",
    "",
    "Every backup that leaves the building must be encrypted and logged.",
  ].join("\n");

  // Every word of this is in the source; the sentence is not. The window opens after the
  // "not" and runs across the paragraph boundary.
  const spliced = page({
    blocks: [p("required for drives that never leave the building. Every backup that leaves the building")],
  });
  assert.ok(
    codes(spliced, source).includes("LM-W006"),
    "a string that exists only across a paragraph break must not count as placed copy",
  );

  const faithful = page({
    blocks: [
      p("Encryption at rest is not required for drives that never leave the building."),
      p("Every backup that leaves the building must be encrypted and logged."),
    ],
  });
  assert.deepEqual(codes(faithful, source), []);
});

test("LM-W007 measures how much of a paragraph was placed, not whether a fragment appears", () => {
  const source = `A notebook entry names the bed and the crop.\n\n${PARAGRAPH}\n`;
  const keep = p("A notebook entry names the bed and the crop.");

  // Truncated to one clause: the second date is gone from the PDF.
  const truncated = report(page({ blocks: [keep, p("They mean six weeks from the first leaf")] }), source);
  assert.deepEqual(truncated.diagnostics.map((d) => d.code), ["LM-W007"]);
  assert.equal(truncated.stats.unplaced, 1);
  assert.equal(truncated.stats.placed, 1);

  // A six-word fragment of a long paragraph is not placement either.
  const fragment = report(page({ blocks: [keep, p("Most packets promise salad in six")] }), source);
  assert.deepEqual(fragment.diagnostics.map((d) => d.code), ["LM-W007"]);
  assert.equal(fragment.stats.unplaced, 1);

  // Placed whole, in one block or split over two, the same paragraph is placed.
  const whole = report(page({ blocks: [keep, p(PARAGRAPH)] }), source);
  assert.deepEqual(whole.diagnostics, []);
  assert.equal(whole.stats.unplaced, 0);

  const cut = PARAGRAPH.indexOf("In practice");
  const split = report(
    page({ blocks: [keep, p(PARAGRAPH.slice(0, cut).trim()), p(PARAGRAPH.slice(cut))] }),
    source,
  );
  assert.deepEqual(split.diagnostics, [], "splitting a paragraph over two blocks is still placement");
});

test("a string under four words is checked too — dates and counts are what must not drift", () => {
  const source = [
    "## The notebook for the garden",
    "",
    "The notebook runs since 17 Jan 2025, and the first entries followed that spring.",
    "",
    "Nineteen beds went to new gardeners after the spring draw.",
  ].join("\n");

  const facts = (value) => page({
    title: "The notebook for the garden",
    facts: [{ value, label: "Runs since" }],
    blocks: [
      p("The notebook runs since 17 Jan 2025, and the first entries followed that spring."),
      p("Nineteen beds went to new gardeners after the spring draw."),
    ],
  });

  assert.deepEqual(codes(facts("17 Jan 2025"), source), [], "the date the author wrote is faithful");

  const drifted = report(facts("17 Jan 2035"), source);
  const [w006] = drifted.diagnostics.filter((d) => d.code === "LM-W006");
  assert.ok(w006, "a date the source never carried must be a finding, short as it is");
  assert.equal(w006.path, "/pages/0/facts/0/value");
  assert.equal(w006.meta.value, "17 Jan 2035");

  // The match is on word boundaries: "202" must not pass because "2025" is in the source.
  assert.ok(codes(facts("202"), source).includes("LM-W006"));

  // `label` is derived, so the agent may author it; that exemption is unchanged.
  const label = page({
    title: "The notebook for the garden",
    facts: [{ value: "17 Jan 2025", label: "A label nobody wrote down before" }],
    blocks: [
      p("The notebook runs since 17 Jan 2025, and the first entries followed that spring."),
      p("Nineteen beds went to new gardeners after the spring draw."),
    ],
  });
  assert.deepEqual(codes(label, source), []);
});

test("an indented author paragraph is prose, not code, and fidelity still counts it", () => {
  const source = [
    "The notebook is copied out in clean handwriting once a year.",
    "",
    "    The two-day wait starts at watering, not at sowing, and a dry spell extends it.",
    "",
    "Crop rotation is planned for each bed before the first frost.",
  ].join("\n");

  assert.deepEqual(
    paragraphs(source).map((b) => b.kind),
    ["paragraph", "paragraph", "paragraph"],
    "four-space indentation is also how an author continues a list item or sets a passage apart",
  );

  const spec = page({
    blocks: [
      p("The notebook is copied out in clean handwriting once a year."),
      p("Crop rotation is planned for each bed before the first frost."),
    ],
  });
  const r = report(spec, source);
  assert.deepEqual(r.diagnostics.map((d) => d.code), ["LM-W007"]);
  assert.equal(r.stats.paragraphs, 3);
  assert.equal(r.stats.unplaced, 1);
  assert.match(r.diagnostics[0].message, /The two-day wait starts/);

  // A genuine indented listing is still code, and code is not copy to place.
  const listing = [
    "Run it from the workspace root:",
    "",
    "    vx lm build --all --deterministic",
    "    vx lm check --source content/garden.md",
  ].join("\n");
  assert.deepEqual(paragraphs(listing).map((b) => b.kind), ["paragraph", "code"]);
  const built = page({ blocks: [p("Run it from the workspace root:")] });
  assert.deepEqual(codes(built, listing), []);
});

test("an explicit vx.derived:false survives a container named toc, labels or meta", () => {
  const source = "The notebook is copied out in clean handwriting once a year.\n";
  const placed = p("The notebook is copied out in clean handwriting once a year.");

  const collected = collectText(
    page({ meta: { claim: "Entry fees for the summer show are capped at fifty euro." }, blocks: [placed] }),
    SCHEMA,
  );
  const claim = collected.find((item) => item.pointer === "/pages/0/meta/claim");
  assert.equal(claim.derived, false, "the schema said this is the author's copy");

  for (const container of ["meta", "toc"]) {
    const spec = page({
      [container]: { claim: "Entry fees for the summer show are capped at fifty euro." },
      blocks: [placed],
    });
    const r = report(spec, source);
    assert.deepEqual(
      r.diagnostics.map((d) => d.code),
      ["LM-W006"],
      `an invented claim under "${container}" must still be compared with the source`,
    );
    assert.equal(r.diagnostics[0].path, `/pages/0/${container}/claim`);
  }

  // The blanket exemption still holds for the fields that never annotate themselves.
  const toc = page({ toc: { title: "A short contents title the agent wrote" }, blocks: [placed] });
  assert.deepEqual(codes(toc, source), []);
});

test("a Markdown table is cells, not one pipe-delimited pseudo-paragraph", () => {
  const source = [
    "| Bed | Status |",
    "| --- | --- |",
    "| North Bed | shaded, and checked every quarter |",
    "| Long South Bed | not shaded by any tree |",
  ].join("\n");

  assert.deepEqual(
    paragraphs(source).map((b) => [b.kind, b.text]),
    [
      ["table", "Bed"],
      ["table", "Status"],
      ["table", "North Bed"],
      ["table", "shaded, and checked every quarter"],
      ["table", "Long South Bed"],
      ["table", "not shaded by any tree"],
    ],
  );

  const table = (rows) => page({ blocks: [{ type: "table", head: ["Bed", "Status"], rows }] });

  const faithful = table([
    ["North Bed", "shaded, and checked every quarter"],
    ["Long South Bed", "not shaded by any tree"],
  ]);
  assert.deepEqual(codes(faithful, source), [], "every cell was placed verbatim");

  // A cell the agent dropped is still a finding, and it is named as a cell.
  const dropped = table([["North Bed", "shaded, and checked every quarter"]]);
  const r = report(dropped, source);
  assert.deepEqual(r.diagnostics.map((d) => d.code), ["LM-W007"]);
  assert.match(r.diagnostics[0].message, /source table cell not placed/);
  assert.match(r.diagnostics[0].message, /not shaded by any tree/);

  // A cell the agent rewrote is an LM-W006, not a match against the row's other cells.
  const rewritten = table([
    ["North Bed", "shaded, and checked every month"],
    ["Long South Bed", "not shaded by any tree"],
  ]);
  assert.ok(codes(rewritten, source).includes("LM-W006"));
});
