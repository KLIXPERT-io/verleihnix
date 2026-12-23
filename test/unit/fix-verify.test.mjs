// Regression tests for the --verify pass (FR-023): case folding that survives
// German "ß" → "SS", and the severity of a string the engine never saw rendered.
// `pageText` stands in for the extraction, so these run without pdfjs.

import test from "node:test";
import assert from "node:assert/strict";

import { verifyPdfText } from "../../src/build/verify.mjs";

const PDF = new Uint8Array([0]);

function spec(page) {
  return { pages: [{ id: "section-01", layout: "section", ...page }] };
}

const map = { total: 1, byId: { "section-01": { start: 1, end: 1 } } };

const run = (data, pageText) => verifyPdfText(PDF, data, { pageMap: map, pageText });
const errors = (r) => r.diagnostics.filter((d) => d.severity === "error");
const warnings = (r) => r.diagnostics.filter((d) => d.severity === "warning");

test("an uppercased ß is the same string as the data file's ß", async () => {
  const r = await run(
    spec({ title: "Maßnahmen mit Nachweispflicht" }),
    ["MASSNAHMEN MIT NACHWEISPFLICHT"],
  );
  assert.deepEqual(r.diagnostics, []);
  assert.equal(r.missing.length, 0);
  assert.equal(r.checked, 1);
});

test("capital ẞ, ligatures and final sigma fold onto their data-file forms", async () => {
  const r = await run(
    spec({ title: "Größenklasse", subtitle: "effizient", note: "Οδος" }),
    ["GRÖẞENKLASSE · eﬃzient · ΟΔΟΣ"],
  );
  assert.deepEqual(r.diagnostics, []);
});

test("a ß the font dropped is still reported", async () => {
  const r = await run(
    spec({ title: "Maßnahmen mit Nachweispflicht" }),
    ["MANAHMEN MIT NACHWEISPFLICHT"],
  );
  assert.equal(errors(r).length, 1);
  assert.equal(errors(r)[0].code, "LM-E006");
  assert.equal(r.missing[0].pointer, "/pages/0/title");
});

test("FR-023: a font without K fails the build naming Kraft", async () => {
  const r = await run(
    spec({ title: "Seit Januar in Kraft", text: "Die Kontrolle der Kette bleibt beim Kunden." } ),
    ["Seit Januar in raft", "Die ontrolle der ette bleibt beim unden."],
  );
  const found = errors(r);
  assert.equal(found.length, 2);
  assert.ok(found[0].message.includes("Kraft"));
  assert.ok(found[0].hint.includes('"K"'), found[0].hint);
  assert.deepEqual(r.missing[0].suspects, ["K"]);
});

test("a derived field the layout did not draw is a warning, not a build failure", async () => {
  const data = {
    pages: [{
      id: "section-01",
      layout: "closing",
      title: "Was Sie jetzt haben",
      person: { initials: "RE", name: "Robin Example", photo: "assets/people/re.png" },
    }],
  };
  const r = await verifyPdfText(PDF, data, {
    pageMap: map,
    pageText: ["Was Sie jetzt haben Robin Example"],
  });
  assert.deepEqual(errors(r), []);
  assert.equal(warnings(r).length, 1);
  assert.equal(warnings(r)[0].code, "LM-E006");
  assert.equal(warnings(r)[0].path, "/pages/0/person/initials");
  assert.equal(r.missing.length, 0);
  assert.deepEqual(r.unrendered.map((u) => u.pointer), ["/pages/0/person/initials"]);
});

test("a derived field with a glyph missing from the whole document stays an error", async () => {
  const r = await run(
    spec({ title: "Bericht", kicker: "在 Kraft 在" }),
    ["Bericht Kraft"],
  );
  assert.equal(errors(r).length, 1);
  assert.equal(errors(r)[0].path, "/pages/0/kicker");
  assert.equal(warnings(r).length, 0);
});

test("author copy that never reached the page stays an error", async () => {
  const r = await run(
    spec({ title: "Bericht", text: "Supplier waves, all mandates" }),
    ["Bericht Supplier waves, all…"],
  );
  assert.equal(errors(r).length, 1);
  assert.equal(errors(r)[0].path, "/pages/0/text");
});
