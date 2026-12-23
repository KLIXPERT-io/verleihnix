// The manifest layer: the MUST fields of FR-002, the geometry every layout is measured
// against, and the FR-027 heuristic that keeps counting out of the editorial rules.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  PAGE_SIZES,
  bodyBudgetFor,
  checkEditorialRules,
  normaliseManifest,
  validateManifest,
} from "../../src/pkg/manifest.mjs";

const REPO = new URL("../../", import.meta.url);
const TEMPLATE = new URL("templates/acme/guide/template.json", REPO);

/** The acme/guide manifest, which must validate clean. */
function baseManifest() {
  const manifest = JSON.parse(readFileSync(TEMPLATE, "utf8"));
  delete manifest.$schema;
  return manifest;
}

const pathsOf = (diagnostics) => diagnostics.map((d) => d.path);

test("a shipped manifest validates clean", () => {
  assert.deepEqual(validateManifest(baseManifest(), { file: "template.json" }), []);
});

// FR-002: the fields a manifest declares "at minimum".
const MUST_FIELDS = [
  "lm",
  "name",
  "version",
  "displayName",
  "engine",
  "renderer",
  "entry",
  "schema",
  "guide",
  "assetsRoot",
  "page",
  "layouts",
  "locales",
  "fonts",
  "presets",
];

for (const field of MUST_FIELDS) {
  test(`validateManifest names \`${field}\` when FR-002 requires it and it is absent`, () => {
    const manifest = baseManifest();
    delete manifest[field];
    const diagnostics = validateManifest(manifest, { file: "template.json" });
    const named = diagnostics.filter((d) => d.path === `/${field}`);
    assert.ok(named.length > 0, `nothing pointed at /${field}: ${JSON.stringify(pathsOf(diagnostics))}`);
    assert.ok(
      named.some((d) => d.message.includes(field)),
      `the message does not name ${field}: ${named.map((d) => d.message).join(" | ")}`,
    );
    // An omitted authoring guide reads better as LM-E107 than as a schema violation.
    assert.equal(named[0].code, field === "guide" ? "LM-E107" : "LM-E002");
    assert.ok(named[0].hint.includes(field), `the hint does not name ${field}`);
  });
}

test("validateManifest refuses a manifest that is not an object", () => {
  for (const value of [null, [], "template.json", 3]) {
    const diagnostics = validateManifest(value, { file: "template.json" });
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].code, "LM-E002");
    assert.equal(diagnostics[0].path, "/");
  }
});

test("validateManifest catches the things the schema cannot say", () => {
  const withDuplicates = baseManifest();
  withDuplicates.layouts = [...withDuplicates.layouts, { ...withDuplicates.layouts[0] }];
  assert.ok(
    validateManifest(withDuplicates).some((d) => d.path === "/layouts" && /share the id/.test(d.message)),
  );

  const twoDefaults = baseManifest();
  twoDefaults.locales = twoDefaults.locales.map((l) => ({ ...l, default: true }));
  assert.ok(validateManifest(twoDefaults).some((d) => d.path === "/locales" && /default/.test(d.message)));

  const badRange = baseManifest();
  badRange.engine = "whatever";
  assert.ok(validateManifest(badRange).some((d) => d.path === "/engine"));

  const noContent = baseManifest();
  noContent.page = { ...noContent.page, margin: 400 };
  assert.ok(validateManifest(noContent).some((d) => d.path === "/page/margin"));

  // A packed manifest must carry the checksum map the packer writes.
  assert.ok(
    validateManifest(baseManifest(), { file: "manifest.json" }).some((d) => d.path === "/files"),
  );
});

test("normaliseManifest derives the A4 body budget as 675.89 pt", () => {
  const normalised = normaliseManifest(baseManifest());
  assert.deepEqual({ w: normalised.page.w, h: normalised.page.h }, PAGE_SIZES.A4);
  assert.equal(normalised.page.bodyTop, 90);
  assert.equal(normalised.page.bodyBottom, 76);
  assert.equal(normalised.page.contentW, 483.28, "595.28 - 2 * 56");
  assert.equal(normalised.page.bodyBudget, 675.89, "841.89 - 90 - 76");

  // A layout without an override inherits the page budget; one with an override does not.
  assert.equal(normalised.layoutIndex.section.bodyBudget, 675.89);
  assert.equal(normalised.layoutIndex.intro.bodyBudget, 675.89);
  assert.equal(normalised.layoutIndex.cover.bodyBudget, 729.89, "841.89 - 56 - 56");
  assert.equal(bodyBudgetFor(normalised, "section"), 675.89);
  assert.equal(bodyBudgetFor(baseManifest(), "section"), 675.89, "also from a raw manifest");
});

test("normaliseManifest derives the Letter body budget", () => {
  const manifest = baseManifest();
  manifest.page = { ...manifest.page, size: "Letter" };
  const normalised = normaliseManifest(manifest);

  assert.deepEqual({ w: normalised.page.w, h: normalised.page.h }, PAGE_SIZES.Letter);
  assert.equal(normalised.page.contentW, 500, "612 - 2 * 56");
  assert.equal(normalised.page.bodyBudget, 626, "792 - 90 - 76");
  assert.equal(normalised.layoutIndex.section.bodyBudget, 626);
  assert.equal(normalised.layoutIndex.cover.bodyBudget, 680, "792 - 56 - 56");

  // An explicit point size works the same way.
  const custom = normaliseManifest({ ...manifest, page: { ...manifest.page, size: { w: 600, h: 800 } } });
  assert.equal(custom.page.bodyBudget, 634);
});

test("normaliseManifest freezes what it returns and indexes it", () => {
  const normalised = normaliseManifest(baseManifest());
  assert.ok(Object.isFrozen(normalised));
  assert.ok(Object.isFrozen(normalised.layouts[0]));
  assert.equal(normalised.defaultLocale, "en");
  assert.deepEqual(Object.keys(normalised.layoutIndex), ["cover", "intro", "contents", "section", "closing"]);
  assert.equal(normalised.localeIndex.de.default, false);
  assert.ok(normalised.fontsByFamily["Inter"].length > 1);
  assert.throws(() => bodyBudgetFor(normalised, "nope"), (err) => err.code === "LM-E012");
});

// --- FR-027 / LM-E108 -------------------------------------------------------
//
// The matcher is easy to get trigger-happy: a rule that cries wolf on "exactly one
// argument" gets the whole mechanism switched off. Both sides of the line are pinned.

const EDITORIAL_PASS = [
  "Does this page make exactly one argument?",
  "Does the table say something the paragraph above it leaves out?",
  "Would deleting the figure lose an argument?",
  "Does the closing page ask the reader for a single thing?",
  "Is each step written as something the reader can do?",
  "If this page gives a warning, does it also say what to do instead?",
  "Does the title tell the reader what the page will change?",
  "Does every piece of advice say why it helps?",
  "Is the update candidate written in the author's own voice?",
  "Does the figure do more than decorate?",
];

const EDITORIAL_FAIL = [
  "How many bullets are on the page?",
  "How long is the page?",
  "What is the number of sources cited?",
  "Are there at least 3 sources on this page?",
  "Does the total of the penalties match the figure?",
  "Is the average penalty stated?",
  "Are there more than two callouts on this page?",
  "Does the checked date fall earlier than the publication?",
  "Does the page count its own sections?",
  "Is the figure placed before the prose?",
];

test("checkEditorialRules passes a question a page answers by being read", () => {
  for (const question of EDITORIAL_PASS) {
    const manifest = { editorial: [{ id: "r", rule: "…", question, type: "boolean" }] };
    assert.deepEqual(
      checkEditorialRules(manifest),
      [],
      `trigger-happy on ${JSON.stringify(question)}`,
    );
  }
  // The shipped rules must stay on the passing side of the line.
  assert.deepEqual(checkEditorialRules(baseManifest()), []);
});

test("checkEditorialRules fails a question that needs counting, arithmetic or dates", () => {
  for (const question of EDITORIAL_FAIL) {
    const manifest = { editorial: [{ id: "r", rule: "…", question, type: "boolean" }] };
    const diagnostics = checkEditorialRules(manifest);
    assert.equal(diagnostics.length, 1, `missed ${JSON.stringify(question)}`);
    assert.equal(diagnostics[0].code, "LM-E108");
    assert.equal(diagnostics[0].path, "/editorial/0/question");
    assert.match(diagnostics[0].hint, /vx lm check/);
    assert.ok(diagnostics[0].meta.matched, "the finding does not name what it matched");
  }
});

test("checkEditorialRules points at the offending rule and reports it once", () => {
  const manifest = {
    editorial: [
      { id: "one-idea", question: "Does this page make exactly one argument?" },
      { id: "bullets", question: "How many bullets are on the page, and what is the total of them?" },
      { id: "no-question" },
    ],
  };
  const diagnostics = checkEditorialRules(manifest);
  assert.equal(diagnostics.length, 1, "two forbidden patterns in one question are one finding");
  assert.equal(diagnostics[0].path, "/editorial/1/question");
  assert.equal(diagnostics[0].meta.rule, "bullets");
  assert.deepEqual(checkEditorialRules({}), []);
});
