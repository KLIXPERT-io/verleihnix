// src/core/text.mjs decides what "the same copy" means for verify (LM-E006) and for
// fidelity (LM-W006/W007). Every normalisation it performs is a judgement call, so each
// one is pinned by example here.
import test from "node:test";
import assert from "node:assert/strict";

import {
  collectText,
  firstWords,
  normalise,
  normaliseLoose,
  paragraphs,
  sentences,
  similarity,
  words,
} from "../../src/core/text.mjs";

test("normaliseLoose unifies the typographic characters an editor introduces", () => {
  const typeset = "Art. 32 ‘says’ so – see “the rule”… Done";
  assert.equal(normaliseLoose(typeset), "Art. 32 'says' so - see \"the rule\"... Done");

  // Curly quotes, both kinds, and the prime that stands in for an apostrophe.
  assert.equal(normaliseLoose("the auditor’s file"), "the auditor's file");
  assert.equal(normaliseLoose("the auditor′s file"), "the auditor's file");
  assert.equal(normaliseLoose("he said „so“ then"), 'he said "so" then');
  // En dash, em dash, minus and hyphen all collapse to one character.
  assert.equal(normaliseLoose("a – b — c − d - e"), "a - b - c - d - e");
  // Ellipsis becomes three dots; a non-breaking space becomes a space.
  assert.equal(normaliseLoose("wait… then go"), "wait... then go");
  assert.equal(normaliseLoose("50 % of firms fail"), "50 % of firms fail");
  assert.equal(normaliseLoose("a​b­c  d\te"), "abc d e");
});

test("normaliseLoose preserves case unless the caller asks to fold", () => {
  assert.equal(normaliseLoose("Article 32 Applies Here"), "Article 32 Applies Here");
  assert.equal(normaliseLoose("Article 32 Applies Here", { fold: false }), "Article 32 Applies Here");
  assert.equal(normaliseLoose("Article 32 Applies Here", { fold: true }), "article 32 applies here");
});

test("normaliseLoose strips Markdown scaffolding but keeps the copy", () => {
  assert.equal(normaliseLoose("## The scope of Article 32"), "The scope of Article 32");
  assert.equal(normaliseLoose("- a bullet item"), "a bullet item");
  assert.equal(normaliseLoose("> quoted prose here"), "quoted prose here");
  assert.equal(normaliseLoose("see the **register** entry"), "see the register entry");
  assert.equal(normaliseLoose("see [the register](https://example.org/x) entry"), "see the register entry");
});

test("normalise keeps case and punctuation, and only tidies whitespace", () => {
  assert.equal(normalise("  Article “32”\n\tapplies  "), "Article “32” applies");
  assert.equal(normalise(null), "");
  assert.deepEqual(words("one two  three"), ["one", "two", "three"]);
  assert.deepEqual(words("   "), []);
  assert.equal(firstWords("one two three four five", 3), "one two three…");
  assert.equal(firstWords("one two", 3), "one two");
});

test("paragraphs() reads a Markdown source into blocks in document order", () => {
  const markdown = [
    "---",
    "title: Sufficient guarantees",
    "locale: en",
    "---",
    "",
    "# Article 28 in practice",
    "",
    "The controller stays responsible for the processing",
    "even where a processor performs it.",
    "",
    "- Name the processor.",
    "- Record the transfer.",
    "",
    "```json",
    '{ "not": "copy" }',
    "```",
    "",
    "## Evidence",
    "",
    "Keep the register current.",
    "",
  ].join("\n");

  const blocks = paragraphs(markdown);
  assert.deepEqual(
    blocks.map((b) => [b.kind, b.text]),
    [
      ["heading", "Article 28 in practice"],
      ["paragraph", "The controller stays responsible for the processing even where a processor performs it."],
      ["list", "Name the processor."],
      ["list", "Record the transfer."],
      ["code", '{ "not": "copy" }'],
      ["heading", "Evidence"],
      ["paragraph", "Keep the register current."],
    ],
    "front matter is metadata, wrapped lines join, fences keep their code but drop their markers",
  );
  assert.deepEqual(blocks.map((b) => b.index), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[5].level, 2);
  assert.deepEqual(paragraphs(""), []);
  assert.deepEqual(paragraphs(null), []);
});

test("similarity stays within 0..1 and rewards shared tokens", () => {
  const a = "the controller stays responsible for the processing";
  assert.equal(similarity(a, a), 1);
  assert.equal(similarity(a, "penalties reach twenty million euro"), 0);
  const partial = similarity("one two three four", "one two five six");
  assert.ok(partial > 0 && partial < 1, `expected a value strictly between 0 and 1, got ${partial}`);
  assert.equal(partial, 0.5);
  // Case and typography do not change the score.
  assert.equal(similarity("The Controller’s File", "the controller's file"), 1);
  for (const [x, y] of [["", ""], ["", "something"], ["something", ""]]) {
    const s = similarity(x, y);
    assert.ok(s >= 0 && s <= 1, `similarity(${JSON.stringify(x)}, ${JSON.stringify(y)}) = ${s}`);
  }
});

test("sentences() splits prose without chopping at an abbreviation", () => {
  assert.deepEqual(
    sentences("Art. 32 requires this. Next sentence follows. See z. B. the annex. End."),
    ["Art. 32 requires this.", "Next sentence follows.", "See z. B. the annex.", "End."],
  );
  // A decimal figure is not a sentence boundary either.
  assert.deepEqual(
    sentences("The fine reached 1.2 million. It rose again."),
    ["The fine reached 1.2 million.", "It rose again."],
  );
  assert.deepEqual(sentences("Does it apply? Yes! Always."), ["Does it apply?", "Yes!", "Always."]);
  assert.deepEqual(sentences("No terminator here"), ["No terminator here"]);
  assert.deepEqual(sentences("   "), []);
});

// A hand-written schema, small enough to reason about, exercising every `vx` switch
// collectText reads: `text` opts a property in or out, `derived` marks it as the agent's.
const CONTENT_SCHEMA = {
  $defs: {
    layouts: {
      section: {
        type: "object",
        properties: {
          id: { type: "string" },
          layout: { type: "string" },
          kicker: { type: "string", vx: { derived: true } },
          title: { type: "string" },
          lede: { type: "string", vx: { derived: true } },
          summary: { type: "string" },
          promise: { type: "string", vx: { text: true } },
          note: { type: "string", vx: { text: false } },
          blocks: { type: "array", items: { $ref: "#/$defs/block" } },
        },
      },
    },
    block: { oneOf: [{ $ref: "#/$defs/blocks/p" }, { $ref: "#/$defs/blocks/plate" }] },
    blocks: {
      p: {
        type: "object",
        properties: { type: { const: "p" }, text: { type: "string" } },
      },
      plate: {
        type: "object",
        properties: {
          type: { const: "plate" },
          text: { type: "string" },
          // A name that is derived by default, said out loud to be authored copy.
          label: { type: "string", vx: { derived: false } },
        },
      },
    },
  },
};

const SPEC = {
  pages: [
    {
      id: "section-01",
      layout: "section",
      kicker: "Scope",
      title: "The controller stays responsible",
      lede: "A short derived standfirst.",
      summary: "The register records every processor.",
      promise: "You will leave with a register you can hand over.",
      note: "never collected",
      blocks: [
        { type: "p", text: "The controller stays responsible for the processing." },
        { type: "plate", text: "Evidence beats intention.", label: "Poster line" },
      ],
    },
  ],
};

test("collectText walks a data file against the content schema", () => {
  const found = collectText(SPEC, CONTENT_SCHEMA);
  const byPointer = new Map(found.map((item) => [item.pointer, item]));

  assert.deepEqual(
    [...byPointer.keys()],
    [
      "/pages/0/kicker",
      "/pages/0/title",
      "/pages/0/lede",
      "/pages/0/summary",
      "/pages/0/promise",
      "/pages/0/blocks/0/text",
      "/pages/0/blocks/1/text",
      "/pages/0/blocks/1/label",
    ],
    "document order, and `vx.text: false` keeps /pages/0/note out",
  );

  for (const item of found) {
    assert.equal(item.layout, "section");
    assert.equal(item.pageId, "section-01");
  }
  assert.equal(byPointer.get("/pages/0/title").value, "The controller stays responsible");
});

test("collectText reads the derived flag from vx.derived", () => {
  const derived = Object.fromEntries(
    collectText(SPEC, CONTENT_SCHEMA).map((item) => [item.pointer, item.derived]),
  );

  // `vx: { derived: true }` marks the field as the agent's to author (FR-049 exemption).
  assert.equal(derived["/pages/0/kicker"], true);
  assert.equal(derived["/pages/0/lede"], true);
  // No annotation, and not a name the fallback list treats as derived: authored copy.
  assert.equal(derived["/pages/0/title"], false);
  assert.equal(derived["/pages/0/summary"], false);
  assert.equal(derived["/pages/0/promise"], false);
  assert.equal(derived["/pages/0/blocks/0/text"], false);
  assert.equal(derived["/pages/0/blocks/1/text"], false);
  // `vx: { derived: false }` overrides the fallback name list, which would say true.
  assert.equal(derived["/pages/0/blocks/1/label"], false);

  // Without a schema the annotations are gone, so `lede` falls back to authored copy.
  const bare = Object.fromEntries(
    collectText(SPEC).map((item) => [item.pointer, item.derived]),
  );
  assert.equal(bare["/pages/0/lede"], false);
  assert.equal(bare["/pages/0/kicker"], true, "the fallback list still knows a kicker is derived");
});

test("collectText tolerates a file with nothing to collect", () => {
  assert.deepEqual(collectText({}, CONTENT_SCHEMA), []);
  assert.deepEqual(collectText({ pages: [null, 7] }, CONTENT_SCHEMA), []);
  assert.deepEqual(collectText({ pages: [{ id: "x", layout: "section", title: "   " }] }, CONTENT_SCHEMA), []);
});
