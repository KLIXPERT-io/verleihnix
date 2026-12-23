// FR-049. The author writes the copy, the agent only places it. Both directions are
// deterministic diffs, so both are pinned here: nothing in the data file may be absent
// from the source (LM-W006), nothing in the source may be left on the floor (LM-W007).
import test from "node:test";
import assert from "node:assert/strict";

import { buildSourceIndex, checkFidelity, fidelityReport, findInSource } from "../../src/check/fidelity.mjs";

const SOURCE = [
  "# The notebook of plantings",
  "",
  "The gardener stays responsible for the watering even where a neighbour does it.",
  "",
  "Every move to a second bed needs its own record in the notebook.",
  "",
  "A seedling planted without a written label turns into a puzzle by June.",
  "",
].join("\n");

const SENTENCES = [
  "The notebook of plantings",
  "The gardener stays responsible for the watering even where a neighbour does it.",
  "Every move to a second bed needs its own record in the notebook.",
  "A seedling planted without a written label turns into a puzzle by June.",
];

// `lede` is the agent's to author; `title` and block text are the author's copy.
const CONTENT_SCHEMA = {
  $defs: {
    layouts: {
      section: {
        type: "object",
        properties: {
          id: { type: "string" },
          layout: { type: "string" },
          title: { type: "string" },
          lede: { type: "string", vx: { derived: true } },
          blocks: { type: "array", items: { $ref: "#/$defs/block" } },
        },
      },
    },
    block: { oneOf: [{ $ref: "#/$defs/blocks/p" }] },
    blocks: {
      p: { type: "object", properties: { type: { const: "p" }, text: { type: "string" } } },
    },
  },
};

const page = (blocks, extra = {}) => ({
  pages: [{ id: "section-01", layout: "section", title: "The notebook of plantings", ...extra, blocks }],
});

const p = (text) => ({ type: "p", text });

const run = (spec) =>
  checkFidelity(spec, {
    sourcePath: "content/register.md",
    sourceText: SOURCE,
    contentSchema: CONTENT_SCHEMA,
  });

const codes = (diagnostics) => diagnostics.map((d) => d.code);

test("buildSourceIndex reads the source once into sentences and postings", () => {
  const index = buildSourceIndex(SOURCE);
  assert.deepEqual(index.sentences, SENTENCES, "the heading is a legitimate target, so it stays in the pool");
  assert.deepEqual(
    index.paragraphs.map((b) => b.kind),
    ["heading", "paragraph", "paragraph", "paragraph"],
  );
  assert.ok(index.normalised.includes("the gardener stays responsible"), "the index folds case");
  assert.ok(index.postings.get("gardener").length >= 1);
  assert.equal(index.postings.get("nowhere"), undefined);

  const empty = buildSourceIndex("");
  assert.deepEqual(empty.sentences, []);
  assert.deepEqual(empty.paragraphs, []);
});

test("findInSource answers whether a string is in the source, and what is nearest", () => {
  const index = buildSourceIndex(SOURCE);

  const exact = findInSource(index, "Every move to a second bed needs its own record in the notebook.");
  assert.equal(exact.found, true);

  // Typography and case do not matter; the comparison is the loose form.
  assert.equal(findInSource(index, "every move to a second bed").found, true);
  assert.equal(findInSource(index, "The gardener stays responsible — for the watering").found, false);

  const rewritten = findInSource(index, "The gardener remains accountable for the watering.");
  assert.equal(rewritten.found, false);
  assert.equal(rewritten.closest, SENTENCES[1]);
  assert.ok(rewritten.score > 0 && rewritten.score < 1, `score was ${rewritten.score}`);

  const alien = findInSource(index, "Tomatoes ask for more warmth than this corner ever gets.");
  assert.equal(alien.found, false);

  // An empty string is nothing to check, not a failure.
  assert.deepEqual(findInSource(index, ""), { found: true, closest: null, score: 1 });
});

test("a faithful placement produces neither LM-W006 nor LM-W007", () => {
  const spec = page([p(SENTENCES[1]), p(SENTENCES[2]), p(SENTENCES[3])]);
  assert.deepEqual(run(spec), []);
});

test("a shortened sentence produces LM-W006 naming the closest source sentence", () => {
  const spec = page([
    p("The gardener remains accountable for the watering."),
    p(SENTENCES[2]),
    p(SENTENCES[3]),
  ]);
  const diagnostics = run(spec);

  const w006 = diagnostics.filter((d) => d.code === "LM-W006");
  assert.equal(w006.length, 1, `expected one LM-W006, got ${JSON.stringify(codes(diagnostics))}`);
  assert.equal(w006[0].path, "/pages/0/blocks/0/text");
  assert.equal(w006[0].severity, "warning");
  assert.equal(w006[0].meta.closest, SENTENCES[1], "the finding must name the sentence the author wrote");
  assert.equal(w006[0].meta.pageId, "section-01");
  assert.match(w006[0].message, /closest source sentence/);
  assert.match(w006[0].message, /The gardener stays responsible/);
  assert.ok(w006[0].meta.score >= 0.5, `the closest match scored ${w006[0].meta.score}`);
  assert.ok(w006[0].hint.includes("source"), "the hint does not say what to do");

  // Under --strict the same finding is an error (FR-016).
  const strict = checkFidelity(spec, {
    sourcePath: "content/register.md",
    sourceText: SOURCE,
    contentSchema: CONTENT_SCHEMA,
    strict: true,
  });
  assert.equal(strict.find((d) => d.code === "LM-W006").severity, "error");
});

test("an unplaced source paragraph produces LM-W007", () => {
  const spec = page([p(SENTENCES[1]), p(SENTENCES[2])]);
  const diagnostics = run(spec);

  assert.deepEqual(codes(diagnostics), ["LM-W007"], "only the unplaced paragraph is a finding");
  const [w007] = diagnostics;
  assert.equal(w007.path, "content/register.md");
  assert.equal(w007.meta.kind, "paragraph");
  assert.equal(w007.meta.text, SENTENCES[3]);
  assert.match(w007.message, /not placed on any page/);
  assert.ok(w007.hint.includes("notes"), "the hint does not offer the escape hatch");

  // An unplaced heading is never a W007 — it may have become a toc title or a kicker.
  const headingOnly = checkFidelity(page([p(SENTENCES[1]), p(SENTENCES[2]), p(SENTENCES[3])]), {
    sourcePath: "content/register.md",
    sourceText: `${SOURCE}\n## A heading nobody placed\n`,
    contentSchema: CONTENT_SCHEMA,
  });
  assert.deepEqual(codes(headingOnly), []);
  assert.deepEqual(headingOnly.fidelity.unmatchedHeadings, ["A heading nobody placed"]);
});

test("a vx.derived field is exempt from LM-W006", () => {
  const invented = "A short standfirst the agent wrote itself.";
  const spec = page([p(SENTENCES[1]), p(SENTENCES[2]), p(SENTENCES[3])], { lede: invented });
  assert.deepEqual(run(spec), [], "`vx: { derived: true }` means the agent may author it");

  // The control: the same string in a field the schema does not mark derived is a finding.
  const authored = {
    pages: [
      {
        id: "section-01",
        layout: "section",
        title: invented,
        blocks: [p(SENTENCES[1]), p(SENTENCES[2]), p(SENTENCES[3])],
      },
    ],
  };
  const diagnostics = run(authored);
  const w006 = diagnostics.filter((d) => d.code === "LM-W006");
  assert.equal(w006.length, 1);
  assert.equal(w006[0].path, "/pages/0/title");
});

test("strings shorter than four words are labels, not copy", () => {
  const spec = page([p(SENTENCES[1]), p(SENTENCES[2]), p(SENTENCES[3])], { title: "Notebook" });
  assert.deepEqual(run(spec), []);
});

test("fidelityReport reports the counts a build report shows", () => {
  const spec = page([p(SENTENCES[1]), p("Something the author never wrote at all here.")]);
  const report = fidelityReport(spec, {
    sourcePath: "content/register.md",
    sourceText: SOURCE,
    contentSchema: CONTENT_SCHEMA,
  });
  assert.equal(report.stats.source, "content/register.md");
  assert.equal(report.stats.paragraphs, 3);
  assert.equal(report.stats.placed, 1);
  assert.equal(report.stats.unplaced, 2);
  assert.equal(report.stats.missing, 1);
  assert.equal(report.stats.headings, 1);
  assert.deepEqual(report.unmatchedHeadings, []);
});
