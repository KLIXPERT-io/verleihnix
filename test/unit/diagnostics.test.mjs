// src/core/diagnostics.mjs is the single source of truth for every diagnostic code, so the
// catalogue itself is under test, not only the helpers that read it.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CATALOGUE,
  STRICT_PROMOTES,
  applyStrict,
  diag,
  exitCodeFor,
  formatPointer,
  sortDiagnostics,
  worstSeverity,
} from "../../src/core/diagnostics.mjs";

const CODES = Object.keys(CATALOGUE);

test("every LM code quoted in src/ is catalogued, so no number can mean two things", () => {
  // `vx lm template check` once kept codes of its own that reused the build's LM-W010..W012,
  // and `vx lm explain` then described a different failure. The one deliberate exception is
  // the optional `vx lm review`, whose LM-X002 travels on its error (src/ai/review.mjs).
  const EXCEPTIONS = new Set(["LM-X002 in ai/review.mjs"]);
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const stray = new Set();
  for (const rel of readdirSync(src, { recursive: true })) {
    if (!/\.[cm]?js$/.test(rel)) continue;
    const text = readFileSync(path.join(src, rel), "utf8");
    for (const [, code] of text.matchAll(/["'](LM-[EWX]\d{3})["']/g)) {
      const where = `${code} in ${rel.split(path.sep).join("/")}`;
      if (!CATALOGUE[code] && !EXCEPTIONS.has(where)) stray.add(where);
    }
  }
  assert.deepEqual([...stray], [], "catalogue these codes in src/core/diagnostics.mjs, with an explanation");
});

test("FR-029: every catalogued code carries a non-empty corrective hint", () => {
  // This is the acceptance test for FR-029 ("each hint states the corrective action").
  // A code with no hint is a diagnostic an agent cannot act on, so it fails here.
  assert.ok(CODES.length > 0, "the catalogue is empty");
  const without = CODES.filter((code) => {
    const hint = CATALOGUE[code].hint;
    return typeof hint !== "string" || hint.trim() === "";
  });
  assert.deepEqual(without, [], `these codes have no hint: ${without.join(", ")}`);
});

test("FR-029: every catalogued code carries a title and a known severity", () => {
  for (const code of CODES) {
    const entry = CATALOGUE[code];
    assert.ok(typeof entry.title === "string" && entry.title.trim() !== "", `${code} has no title`);
    assert.ok(
      ["error", "warning", "env"].includes(entry.severity),
      `${code} has severity ${JSON.stringify(entry.severity)}`,
    );
  }
});

test("FR-029: data-file codes never tell the author to edit the template", () => {
  // Only the LM-E1xx template-coder codes may address the template coder, and the warnings meant
  // for them: W008/W009 (presets, locales), W012 (fixed mixes), W013 (cover role), W014/W015 (the
  // asset inventory), W016 (the stress sweep), W017..W019 (guide, schema, vx.text).
  const dataFileCodes = CODES.filter((code) => !/^LM-E1\d\d$/.test(code) && !/^LM-W0(0[89]|1[2-9])$/.test(code));
  for (const code of dataFileCodes) {
    assert.ok(
      !/^Template coder:/i.test(CATALOGUE[code].hint),
      `${code} addresses the template coder but is not a template-coder code`,
    );
  }
});

test("diag() builds a diagnostic and falls back to the catalogue title and hint", () => {
  const d = diag("LM-E004", { path: "/pages/9", meta: { pages: 2 } });
  assert.equal(d.code, "LM-E004");
  assert.equal(d.severity, "error");
  assert.equal(d.path, "/pages/9");
  assert.equal(d.message, CATALOGUE["LM-E004"].title);
  assert.equal(d.hint, CATALOGUE["LM-E004"].hint);
  assert.deepEqual(d.meta, { pages: 2 });

  const overridden = diag("LM-E004", { message: "spans 2 physical pages", hint: "Cut a block." });
  assert.equal(overridden.message, "spans 2 physical pages");
  assert.equal(overridden.hint, "Cut a block.");
  assert.equal(overridden.path, null);
  assert.ok(!("meta" in overridden));
});

test("diag() throws on a code that is not in the catalogue", () => {
  assert.throws(() => diag("LM-E999", { message: "nope" }), (err) => {
    assert.match(err.message, /LM-E999/);
    assert.equal(typeof err.hint, "string");
    return true;
  });
  assert.throws(() => diag(undefined, {}), /unknown diagnostic code/);
});

test("applyStrict promotes exactly LM-W003, LM-W005, LM-W006, LM-W010 and LM-W011", () => {
  assert.deepEqual([...STRICT_PROMOTES].sort(), ["LM-W003", "LM-W005", "LM-W006", "LM-W010", "LM-W011"]);

  const warnings = CODES.filter((code) => CATALOGUE[code].severity === "warning").map((code) =>
    diag(code, { path: "/pages/0" }),
  );
  const promoted = applyStrict(warnings, true)
    .filter((d) => d.severity === "error")
    .map((d) => d.code)
    .sort();
  assert.deepEqual(promoted, ["LM-W003", "LM-W005", "LM-W006", "LM-W010", "LM-W011"]);

  // And nothing else moves: errors stay errors, env stays env, non-strict is a copy.
  const all = CODES.map((code) => diag(code));
  const before = all.map((d) => d.severity);
  assert.deepEqual(applyStrict(all, false).map((d) => d.severity), before);
  assert.notEqual(applyStrict(all, false), all);
  for (const d of applyStrict(all, true)) {
    if (STRICT_PROMOTES.has(d.code)) continue;
    assert.equal(d.severity, CATALOGUE[d.code].severity, `${d.code} changed severity under --strict`);
  }
});

test("worstSeverity and exitCodeFor decide the run's verdict", () => {
  assert.equal(worstSeverity([]), null);
  assert.equal(exitCodeFor([]), 0);

  const warn = diag("LM-W002", { path: "/pages/1" });
  const err = diag("LM-E001", { path: "/pages/1/blocks/0/type" });
  const env = diag("LM-X001");

  assert.equal(worstSeverity([warn]), "warning");
  assert.equal(worstSeverity([env]), "env");
  assert.equal(worstSeverity([warn, err]), "error");
  assert.equal(worstSeverity([env, warn]), "warning");

  assert.equal(exitCodeFor([warn, env]), 0);
  assert.equal(exitCodeFor([warn, err]), 1);
  // A promoted warning is an error, so --strict changes the exit code.
  assert.equal(exitCodeFor(applyStrict([diag("LM-W005")], true)), 1);
  assert.equal(exitCodeFor(applyStrict([diag("LM-W005")], false)), 0);
});

test("sortDiagnostics orders by severity, then path, then code, without mutating", () => {
  const input = [
    diag("LM-W002", { path: "/pages/2" }),
    diag("LM-E012", { path: "/pages/1/layout" }),
    diag("LM-X001", { path: null }),
    diag("LM-E001", { path: "/pages/1/layout" }),
    diag("LM-W005", { path: "/pages/0" }),
  ];
  const copy = input.map((d) => d.code);
  const sorted = sortDiagnostics(input);

  assert.deepEqual(input.map((d) => d.code), copy, "sortDiagnostics mutated its input");
  assert.deepEqual(sorted.map((d) => d.code), [
    "LM-E001", // error, /pages/1/layout, E001 before E012
    "LM-E012",
    "LM-W005", // warning, /pages/0
    "LM-W002", // warning, /pages/2
    "LM-X001", // env last
  ]);
});

test("formatPointer escapes ~ and / per RFC 6901", () => {
  assert.equal(formatPointer([]), "");
  assert.equal(formatPointer(null), "");
  assert.equal(formatPointer(["pages", 0, "blocks", 3, "text"]), "/pages/0/blocks/3/text");
  // RFC 6901 §3: "~" is "~0" and "/" is "~1", and "~" is escaped first.
  assert.equal(formatPointer(["labels", "a/b"]), "/labels/a~1b");
  assert.equal(formatPointer(["labels", "a~b"]), "/labels/a~0b");
  assert.equal(formatPointer(["labels", "m~n/o"]), "/labels/m~0n~1o");
  assert.equal(formatPointer(["labels", "~1"]), "/labels/~01");
  assert.equal(formatPointer([""]), "/");
});
