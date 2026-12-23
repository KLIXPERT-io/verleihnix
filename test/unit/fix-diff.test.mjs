// FR-008: the pack gate is only as good as the change classifier behind it. Every case here is a
// schema edit that a workspace pinned `^1` would pick up without being asked, so the question each
// test answers is the policy question: can a data file that validated yesterday fail today?
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { access } from "node:fs/promises";

import { diffPackages, packageView, readPackageView } from "../../src/pkg/diff.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SHIPPED = path.join(ROOT, "dist", "acme-guide-1.0.0.lm");

const MANIFEST = {
  lm: 1,
  name: "acme/guide",
  version: "1.0.0",
  page: { size: "A4", margin: 56, bodyTop: 90, bodyBottom: 76 },
  layouts: [{ id: "cover", role: "cover" }],
  presets: [{ id: "starter" }],
  locales: [{ code: "en", default: true, labels: "labels/en.json" }],
};

/** One block definition in, a comparable package view out. */
function view(blockDef, { manifest = {} } = {}) {
  return packageView({
    manifest: { ...structuredClone(MANIFEST), ...manifest },
    schema: { $defs: { blocks: { p: structuredClone(blockDef) }, layouts: {} } },
  });
}

const PROSE = {
  type: "object",
  required: ["type", "text"],
  additionalProperties: false,
  properties: {
    type: { type: "string", const: "p" },
    text: { type: "string", minLength: 1, maxLength: 900, description: "Prose." },
    tags: { type: "array", maxItems: 4, items: { type: "string", maxLength: 40 } },
  },
};

/** Diff two block definitions and return the worst kind plus the rows about the schema. */
function classify(mutate, { manifest } = {}) {
  const after = structuredClone(PROSE);
  mutate(after);
  const result = diffPackages(view(PROSE), view(after, { manifest }));
  return { kind: result.kind, changes: result.changes, detailOf: (id) => result.changes.find((c) => c.id === id) };
}

test("an unchanged package reports no change at all", () => {
  const result = diffPackages(view(PROSE), view(PROSE));
  assert.equal(result.kind, "none");
  assert.deepEqual(result.changes, []);
});

test("narrowing a bound is major, widening it is minor (FR-008)", () => {
  const narrowed = classify((d) => { d.properties.text.maxLength = 240; });
  assert.equal(narrowed.kind, "major");
  const row = narrowed.detailOf("block p.text");
  assert.equal(row.kind, "major");
  assert.equal(row.what, "prop");
  assert.equal(row.detail, "maxLength 900 to 240, narrowed");

  const widened = classify((d) => { d.properties.text.maxLength = 1200; });
  assert.equal(widened.kind, "minor");
  assert.equal(widened.detailOf("block p.text").detail, "maxLength 900 to 1200, widened");
});

test("raising a floor is major, lowering it is minor", () => {
  assert.equal(classify((d) => { d.properties.text.minLength = 20; }).kind, "major");
  assert.equal(classify((d) => { d.properties.text.minLength = 0; }).kind, "minor");
  assert.equal(classify((d) => { delete d.properties.text.minLength; }).kind, "minor");
  assert.equal(classify((d) => { d.properties.text.maxProperties = 2; }).kind, "major");
});

test("a bound narrowed inside an item schema is found by the recursion", () => {
  const result = classify((d) => { d.properties.tags.items.maxLength = 10; });
  assert.equal(result.kind, "major");
  assert.equal(result.detailOf("block p.tags[].maxLength"), undefined, "the id is the node, not the keyword");
  assert.equal(result.detailOf("block p.tags[]").detail, "maxLength 40 to 10, narrowed");
});

test("changing a type is major; adding a second accepted type is minor", () => {
  const changed = classify((d) => { d.properties.text.type = "number"; });
  assert.equal(changed.kind, "major");
  assert.equal(changed.detailOf("block p.text").detail, "type string to number");
  assert.equal(classify((d) => { d.properties.text.type = ["string", "number"]; }).kind, "minor");
});

test("an enum member removed is major, one added is minor", () => {
  const base = structuredClone(PROSE);
  base.properties.tone = { type: "string", enum: ["plain", "warn", "quiet"] };
  const diff = (mutate) => {
    const after = structuredClone(base);
    mutate(after);
    return diffPackages(view(base), view(after));
  };
  const removed = diff((d) => { d.properties.tone.enum = ["plain", "warn"]; });
  assert.equal(removed.kind, "major");
  assert.match(removed.changes.find((c) => c.id === "block p.tone").detail, /enum member "quiet" removed/);
  assert.equal(diff((d) => { d.properties.tone.enum.push("loud"); }).kind, "minor");
  assert.equal(diff((d) => { delete d.properties.tone.enum; }).kind, "minor");
  assert.equal(classify((d) => { d.properties.text.enum = ["a"]; }).kind, "major", "an enum where there was none");
});

test("any pattern change is major because regex containment is undecidable; removing one is minor", () => {
  const added = classify((d) => { d.properties.text.pattern = "^[A-Z]"; });
  assert.equal(added.kind, "major");
  assert.equal(added.detailOf("block p.text").detail, "pattern /^[A-Z]/ added");

  const base = structuredClone(PROSE);
  base.properties.text.pattern = "^[A-Z]";
  const loosened = structuredClone(base);
  loosened.properties.text.pattern = "^[A-Za-z]"; // genuinely wider, still reported as breaking
  const changed = diffPackages(view(base), view(loosened));
  assert.equal(changed.kind, "major");
  assert.match(changed.changes[0].detail, /treated as breaking/);

  const same = structuredClone(base);
  assert.equal(diffPackages(view(base), view(same)).kind, "none");
  const dropped = structuredClone(base);
  delete dropped.properties.text.pattern;
  assert.equal(diffPackages(view(base), view(dropped)).kind, "minor");
});

test("required: adding one is major, dropping one is minor, and a name with no property still counts", () => {
  const nowRequired = classify((d) => { d.required.push("tags"); });
  assert.equal(nowRequired.kind, "major");
  assert.equal(nowRequired.detailOf("block p.tags").detail, "now required");

  const newAndRequired = classify((d) => {
    d.properties.kicker = { type: "string" };
    d.required.push("kicker");
  });
  assert.equal(newAndRequired.kind, "major");
  assert.equal(newAndRequired.detailOf("block p.kicker").detail, "required field added");

  // `required` may name a key the schema does not otherwise describe; ajv still demands it.
  const bare = classify((d) => { d.required.push("ghost"); });
  assert.equal(bare.kind, "major");
  assert.equal(bare.detailOf("block p.ghost").detail, "now required");

  const relaxed = classify((d) => { d.required = ["type"]; });
  assert.equal(relaxed.kind, "minor");
});

test("removing a property is major, adding an optional one is minor", () => {
  const removed = classify((d) => { delete d.properties.tags; });
  assert.equal(removed.kind, "major");
  assert.equal(removed.detailOf("block p.tags").detail, "field removed");

  const removedRequired = classify((d) => {
    delete d.properties.text;
    d.required = ["type"];
  });
  assert.equal(removedRequired.kind, "major");
  assert.equal(removedRequired.detailOf("block p.text").detail, "required field removed");

  const added = classify((d) => { d.properties.note = { type: "string" }; });
  assert.equal(added.kind, "minor");
  assert.equal(added.detailOf("block p.note").detail, "optional field added");
});

test("closing an object is major, opening it is minor", () => {
  assert.equal(classify((d) => { d.additionalProperties = true; }).kind, "minor");
  const base = structuredClone(PROSE);
  delete base.additionalProperties;
  const closed = structuredClone(base);
  closed.additionalProperties = false;
  assert.equal(diffPackages(view(base), view(closed)).kind, "major");
});

test("uniqueItems, format, const and unknown constraints follow the same rule", () => {
  assert.equal(classify((d) => { d.properties.tags.uniqueItems = true; }).kind, "major");
  assert.equal(classify((d) => { d.properties.text.format = "email"; }).kind, "major");
  assert.equal(classify((d) => { d.properties.type.const = "para"; }).kind, "major");
  assert.equal(classify((d) => { delete d.properties.type.const; }).kind, "minor");
  assert.equal(classify((d) => { d.properties.text.dependentRequired = { text: ["tags"] }; }).kind, "major");
});

test("prose is patch: descriptions and vx guidance carry no validation weight", () => {
  const reworded = classify((d) => {
    d.properties.text.description = "Reworded prose.";
    d.vx = { useWhen: "Different guidance." };
  });
  assert.equal(reworded.kind, "patch");
  assert.equal(reworded.detailOf("block p.text").detail, "description changed");
  assert.equal(reworded.detailOf("block p").detail, "vx changed");
});

test("page geometry and preset removal are major, adding a preset is minor", () => {
  const geometry = classify(() => {}, { manifest: { page: { size: "A4", margin: 60, bodyTop: 90, bodyBottom: 76 } } });
  assert.equal(geometry.kind, "major");
  assert.equal(geometry.detailOf("margin").detail, "56 to 60, pages re-flow");

  const body = classify(() => {}, { manifest: { layouts: [{ id: "cover", role: "cover", body: { top: 120 } }] } });
  assert.equal(body.kind, "major");
  assert.equal(body.detailOf("cover").detail, "body box changed, pages re-flow");

  assert.equal(classify(() => {}, { manifest: { presets: [] } }).kind, "major");
  assert.equal(classify(() => {}, { manifest: { presets: [{ id: "starter" }, { id: "extra" }] } }).kind, "minor");
  assert.equal(classify(() => {}, { manifest: { layouts: [{ id: "cover", role: "other" }] } }).kind, "major");
});

// The defect as it was reported: the shipped package, one tightened bound, classified as patch.
test("the packed acme/guide schema: narrowing cover.subtitle is major, not patch", async (t) => {
  try {
    await access(SHIPPED);
  } catch {
    t.skip(`${SHIPPED} is not built`);
    return;
  }
  const before = await readPackageView(SHIPPED);
  const after = packageView({
    manifest: before.manifest,
    schema: structuredClone(before.schema),
    labels: before.labels,
  });
  after.schema.$defs.layouts.cover.properties.subtitle.maxLength = 240;

  const result = diffPackages(before, after);
  assert.equal(result.kind, "major");
  const row = result.changes.find((c) => c.id === "layout cover.subtitle");
  assert.equal(row.kind, "major");
  assert.equal(row.detail, "maxLength 480 to 240, narrowed");

  // Widening the same bound — what actually happened to 39 fields during authoring — stays minor.
  const widened = packageView({
    manifest: before.manifest,
    schema: structuredClone(before.schema),
    labels: before.labels,
  });
  widened.schema.$defs.layouts.cover.properties.subtitle.maxLength = 900;
  assert.equal(diffPackages(before, widened).kind, "minor");
});
