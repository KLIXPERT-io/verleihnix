// `vx lm explain` is only useful if it covers the whole catalogue, and only honest if it never
// explains a code the catalogue does not have. Both directions are asserted here by name, so a
// new code added to either side fails with the code that is missing on the other.
import test from "node:test";
import assert from "node:assert/strict";

import { CATALOGUE, STRICT_PROMOTES } from "../../src/core/diagnostics.mjs";
import { EXPLANATIONS, explain, listCodes, normaliseCode } from "../../src/core/explain.mjs";
import { nearestCodes } from "../../src/cli/explain.mjs";

const CODES = Object.keys(CATALOGUE);

test("every catalogued code has a long-form explanation", () => {
  const missing = CODES.filter((code) => !Object.hasOwn(EXPLANATIONS, code));
  assert.deepEqual(missing, [], `codes in CATALOGUE with no entry in EXPLANATIONS: ${missing.join(", ")}`);
});

test("every explanation names a catalogued code", () => {
  const orphans = Object.keys(EXPLANATIONS).filter((code) => !Object.hasOwn(CATALOGUE, code));
  assert.deepEqual(orphans, [], `codes in EXPLANATIONS that CATALOGUE does not have: ${orphans.join(", ")}`);
});

test("each explanation carries three non-empty paragraphs", () => {
  for (const [code, entry] of Object.entries(EXPLANATIONS)) {
    for (const key of ["triggers", "checks", "fix"]) {
      assert.ok(
        typeof entry[key] === "string" && entry[key].trim().length > 40,
        `${code}.${key} is missing or too short to be an explanation`,
      );
    }
  }
});

test("normaliseCode accepts lower case, the bare number, and the full code", () => {
  assert.equal(normaliseCode("LM-E003"), "LM-E003");
  assert.equal(normaliseCode("e003"), "LM-E003");
  assert.equal(normaliseCode("E3"), "LM-E003");
  assert.equal(normaliseCode("3"), "LM-E003");
  assert.equal(normaliseCode("w1"), "LM-W001");
  assert.equal(normaliseCode("lm-x001"), "LM-X001");
  assert.equal(normaliseCode("nope"), null);
  assert.equal(normaliseCode(""), null);
});

test("explain() merges the catalogue entry with the explanation", () => {
  const item = explain("e003");
  assert.equal(item.code, "LM-E003");
  assert.equal(item.severity, CATALOGUE["LM-E003"].severity);
  assert.equal(item.title, CATALOGUE["LM-E003"].title);
  assert.equal(item.hint, CATALOGUE["LM-E003"].hint);
  assert.equal(item.strictPromoted, false);
  assert.equal(item.triggers, EXPLANATIONS["LM-E003"].triggers);
  assert.equal(explain("LM-W003").strictPromoted, STRICT_PROMOTES.has("LM-W003"));
  assert.equal(explain("LM-E999"), null);
  assert.equal(explain("nope"), null);
});

test("listCodes() walks the catalogue in order", () => {
  const listed = listCodes();
  assert.deepEqual(listed.map((c) => c.code), CODES);
  for (const c of listed) {
    assert.equal(c.severity, CATALOGUE[c.code].severity);
    assert.equal(c.title, CATALOGUE[c.code].title);
  }
});

test("nearestCodes() suggests the closest catalogue codes for a typo", () => {
  assert.equal(nearestCodes("E03")[0], "LM-E003");
  assert.equal(nearestCodes("LM-E0003")[0], "LM-E003");
  assert.ok(nearestCodes("W00")[0].startsWith("LM-W00"));
  assert.equal(nearestCodes("nope").length, 3);
});
