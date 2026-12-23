// The version policy (FR-012, FR-033, LM-E009, LM-E105) lives in these four functions;
// everything else in the engine only reads their answers.
import test from "node:test";
import assert from "node:assert/strict";

import {
  bumpKind,
  majorMismatch,
  parseTemplateRef,
  pickHighest,
  satisfiesRange,
} from "../../src/core/semverx.mjs";
import { UsageError } from "../../src/core/errors.mjs";

test("parseTemplateRef splits a name from its range", () => {
  assert.deepEqual(parseTemplateRef("name"), { name: "name", range: "*" });
  assert.deepEqual(parseTemplateRef("name@^1.0"), { name: "name", range: "^1.0" });
  assert.deepEqual(parseTemplateRef("customer/name@~2.1.0"), { name: "customer/name", range: "~2.1.0" });
  assert.deepEqual(parseTemplateRef("acme/guide"), { name: "acme/guide", range: "*" });
  assert.deepEqual(parseTemplateRef("  acme/guide@>=1.0.0 <2.0.0  "), {
    name: "acme/guide",
    range: ">=1.0.0 <2.0.0",
  });
});

test("parseTemplateRef refuses what is not a template reference", () => {
  for (const bad of ["", "   ", "acme//guide", "acme guide", "acme/guide@nonsense"]) {
    assert.throws(() => parseTemplateRef(bad), UsageError, `accepted ${JSON.stringify(bad)}`);
  }
  assert.throws(() => parseTemplateRef("acme/guide@nonsense"), (err) => {
    assert.match(err.message, /is not a semver range/);
    assert.match(err.hint, /\^1\.0/);
    return true;
  });
});

test("satisfiesRange coerces loose versions", () => {
  assert.equal(satisfiesRange("1.2.3", "^1.0"), true);
  assert.equal(satisfiesRange("2.0.0", "^1.0"), false);
  assert.equal(satisfiesRange("v1.4", "^1.0"), true);
  assert.equal(satisfiesRange("not-a-version", "^1.0"), false);
  assert.equal(satisfiesRange("1.0.0", "not-a-range"), false);
});

test("pickHighest returns the highest version inside the range, or null", () => {
  const versions = ["1.0.0", "1.2.0", "1.10.0", "2.0.0", "0.9.0"];
  assert.equal(pickHighest(versions, "^1.0"), "1.10.0", "1.10 beats 1.2, numerically not lexically");
  assert.equal(pickHighest(versions, "~1.0.0"), "1.0.0");
  assert.equal(pickHighest(versions, "*"), "2.0.0");
  assert.equal(pickHighest(versions, ">=3.0.0"), null);
  assert.equal(pickHighest([], "^1.0"), null);
  assert.equal(pickHighest(undefined, "^1.0"), null);
  assert.equal(pickHighest(versions, "not-a-range"), null);
  assert.equal(pickHighest(["1.0", "rubbish", "1.3"], "^1.0"), "1.3.0");
});

test("majorMismatch is true only when the miss is in the major (LM-E009)", () => {
  assert.equal(majorMismatch("^1.0", "1.4.2"), false, "inside the range is no mismatch");
  assert.equal(majorMismatch("^1.0", "2.0.0"), true);
  assert.equal(majorMismatch("^2.0", "1.9.9"), true);
  // A miss inside the same major is a minor/patch problem, not LM-E009.
  assert.equal(majorMismatch("~1.4.0", "1.5.0"), false);
  assert.equal(majorMismatch(">=1.2.0", "1.1.0"), false);
  assert.equal(majorMismatch("^1.0", "not-a-version"), true);
});

test("bumpKind names the step between two versions (FR-014, LM-E105)", () => {
  assert.equal(bumpKind("1.0.0", "1.0.0"), "none");
  assert.equal(bumpKind("1.0.0", "1.0.1"), "patch");
  assert.equal(bumpKind("1.0.0", "1.1.0"), "minor");
  assert.equal(bumpKind("1.0.0", "2.0.0"), "major");
  assert.equal(bumpKind("1.2.0", "1.1.0"), "downgrade");
  assert.equal(bumpKind("2.0.0", "1.9.9"), "downgrade");
  assert.equal(bumpKind("1.0.0", "2.0.0-rc.1"), "major", "a pre-major is still a major");
  assert.throws(() => bumpKind("1.0.0", "rubbish"), UsageError);
});
