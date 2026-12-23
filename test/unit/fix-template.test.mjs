// A table's column count is `head.length`. The schema enforces it per column count, and the block
// degrades where a reader can see it if a document ever reaches the renderer without passing that
// schema.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { compileBlock, validateWith } from "../../src/check/schema.mjs";
import { blocks } from "../../templates/acme/guide/template/blocks.mjs";
import { themeFor } from "../../templates/acme/guide/template/lib.mjs";

const TEMPLATE_DIR = path.resolve(import.meta.dirname, "../../templates/acme/guide");
const CONTENT_SCHEMA = JSON.parse(readFileSync(path.join(TEMPLATE_DIR, "schema/content.schema.json"), "utf8"));

const THEME = themeFor({});

const diagnose = (type, block) =>
  validateWith(compileBlock(CONTENT_SCHEMA, type), block, { basePointer: "", subject: `block "${type}"` });

const children = (element) => {
  const kids = element?.props?.children;
  return (Array.isArray(kids) ? kids : [kids]).filter((k) => k !== null && k !== undefined);
};

// The table draws head row, rule, then one View per data row.
const tableRows = (element) => children(element).slice(2);
const flexOf = (cell) => cell?.props?.style?.flex;

test("table: a widths array shorter than head is a schema error", () => {
  const found = diagnose("table", {
    type: "table",
    head: ["Crop", "Sow", "Pick"],
    widths: [1, 2],
    rows: [["Radish", "Early spring", "Late spring"]],
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].code, "LM-E002");
  assert.equal(found[0].path, "/widths");
  assert.match(found[0].hint, /3 columns, so `widths` must have exactly 3 numbers/);
});

test("table: a row with more cells than head is a schema error", () => {
  const found = diagnose("table", { type: "table", head: ["A", "B"], rows: [["1", "2", "3", "4"]] });
  assert.equal(found.length, 1);
  assert.equal(found[0].path, "/rows/0");
  assert.match(found[0].hint, /2 columns, so every row must have exactly 2 cells/);
});

test("table: a row with fewer cells than head is a schema error", () => {
  const found = diagnose("table", {
    type: "table",
    head: ["Crop", "Sow", "Pick", "Owner"],
    rows: [["Radish", "Early spring"]],
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].path, "/rows/0");
  assert.match(found[0].hint, /4 columns, so every row must have exactly 4 cells/);
});

test("table: well-formed tables validate", () => {
  assert.deepEqual(
    diagnose("table", {
      type: "table",
      head: ["Crop", "Sow", "Pick"],
      widths: [0.8, 1.5, 1.4],
      rows: [["Radish", "Early spring", "Late spring"]],
    }),
    [],
  );
  // `widths` is optional: omitting it must not trip the per-column branch.
  assert.deepEqual(diagnose("table", { type: "table", head: ["A", "B"], rows: [["1", "2"]] }), []);
});

test("table: an unusable widths array degrades to an even grid, never a collapsed column", () => {
  const element = blocks.table(
    { head: ["Crop", "Sow", "Pick"], widths: [1, 2], rows: [["Radish", "Early spring", "Late spring"]] },
    THEME,
  );
  assert.deepEqual(children(tableRows(element)[0]).map(flexOf), [1, 1, 1]);
  assert.deepEqual(children(children(element)[0]).map(flexOf), [1, 1, 1]);
});

test("table: a well-formed widths array is still honoured exactly", () => {
  const element = blocks.table(
    { head: ["Crop", "Sow", "Pick"], widths: [0.8, 1.5, 1.4], rows: [["a", "b", "c"]] },
    THEME,
  );
  assert.deepEqual(children(tableRows(element)[0]).map(flexOf), [0.8, 1.5, 1.4]);
});

test("table: a row is drawn with exactly head.length cells, and overflow stays visible", () => {
  const long = blocks.table({ head: ["A", "B"], rows: [["1", "2", "3", "4"]] }, THEME);
  const cells = children(tableRows(long)[0]);
  assert.equal(cells.length, 2);
  assert.equal(cells[1].props.children, "2 · 3 · 4");

  const short = blocks.table({ head: ["A", "B", "C"], rows: [["1"]] }, THEME);
  const padded = children(tableRows(short)[0]);
  assert.equal(padded.length, 3);
  assert.deepEqual(padded.map((c) => c.props.children), ["1", "", ""]);
  assert.deepEqual(padded.map(flexOf), [1, 1, 1]);
});
