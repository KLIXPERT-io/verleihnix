// The asset inventory (inventory.json beside template.json): one minimal template directory per
// rule, so each test shows exactly what trips LM-W014, LM-E113, LM-E114 and LM-W015 — and that
// the inventory's own shape is held to schema/inventory.schema.json with a pointer, as LM-E002.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkInventory, validateInventory } from "../../src/pkg/inventory.mjs";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const MANIFEST = { assetsRoot: "assets" };

/**
 * A template directory holding `files` (path → content), plus `inventory` as inventory.json
 * unless it is undefined. Removed when the test ends.
 */
function template(t, { files = {}, inventory } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vx-inventory-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "guide");
  fs.mkdirSync(root);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  if (inventory !== undefined) {
    fs.writeFileSync(path.join(root, "inventory.json"),
      typeof inventory === "string" ? inventory : JSON.stringify(inventory, null, 2));
  }
  return { tmp, root };
}

const entry = (id, more) => ({ id, name: `the ${id}`, kind: "raster", ...more });
const codes = (diagnostics) => diagnostics.map((d) => d.code);

test("no inventory.json is LM-W014, a warning, and nothing else is asked", (t) => {
  const { root } = template(t, { files: { "assets/backdrops/plate.jpg": "jpg", "assets/people/me.png": "png" } });
  const { diagnostics, summary } = checkInventory(root, MANIFEST);
  assert.deepEqual(codes(diagnostics), ["LM-W014"], "without a list there is nothing to tick off: no LM-W015");
  assert.equal(diagnostics[0].severity, "warning");
  assert.equal(diagnostics[0].path, "inventory.json");
  assert.match(diagnostics[0].hint, /^Template coder: /);
  assert.equal(summary, null);
});

test("an entry with neither file nor omitted, with both, or with an empty reason is LM-E113", (t) => {
  const { root } = template(t, {
    files: { "assets/plate.jpg": "jpg" },
    inventory: {
      source: "figma:abc123",
      assets: [
        entry("neither"),
        entry("both", { file: "assets/plate.jpg", omitted: "taken and not taken" }),
        entry("empty", { omitted: "" }),
        entry("blank", { omitted: "   " }),
      ],
    },
  });
  const { diagnostics } = checkInventory(root, MANIFEST);
  assert.deepEqual(codes(diagnostics), ["LM-E113", "LM-E113", "LM-E113", "LM-E113"],
    `ajv's own wording of the rule must not come back as LM-E002: ${JSON.stringify(diagnostics)}`);
  assert.deepEqual(diagnostics.map((d) => d.path), [
    "inventory.json#/assets/0",
    "inventory.json#/assets/1",
    "inventory.json#/assets/2/omitted",
    "inventory.json#/assets/3/omitted",
  ]);
  assert.match(diagnostics[0].message, /"neither" names neither the file it became nor why it was left behind/);
  assert.match(diagnostics[1].message, /"both" names the file it became and also a reason/);
  assert.match(diagnostics[2].message, /"empty" is left behind without a reason/);
  for (const d of diagnostics) {
    assert.equal(d.severity, "error");
    assert.match(d.hint, /^Template coder: /);
  }
});

test("a file that is missing, a directory, or outside the template directory is LM-E114", (t) => {
  const { tmp, root } = template(t, {
    files: { "assets/plate.jpg": "jpg", "fonts/Sans-400.ttf": "ttf" },
  });
  fs.writeFileSync(path.join(tmp, "outside.png"), "png");
  fs.symlinkSync(path.join(tmp, "outside.png"), path.join(root, "assets", "linked.png"));
  fs.writeFileSync(path.join(root, "inventory.json"), JSON.stringify({
    source: "old-renderer/scripts/pdfs",
    assets: [
      entry("plate", { file: "assets/plate.jpg" }),
      entry("missing", { file: "assets/missing.png" }),
      entry("dir", { file: "assets" }),
      entry("climbs", { file: "../outside.png" }),
      entry("absolute", { file: path.join(tmp, "outside.png") }),
      entry("symlink", { file: "assets/linked.png" }),
      entry("font", { kind: "font", file: "fonts/Sans-400.ttf" }),
    ],
  }));
  const { diagnostics } = checkInventory(root, MANIFEST);
  const e114 = diagnostics.filter((d) => d.code === "LM-E114");
  assert.deepEqual(e114.map((d) => d.path), [1, 2, 3, 4, 5].map((i) => `inventory.json#/assets/${i}/file`));
  assert.match(e114[0].message, /"missing" names "assets\/missing\.png", which is not in the template directory/);
  assert.match(e114[1].message, /which is a directory, not a file/);
  for (const d of e114.slice(2)) assert.match(d.message, /which is outside the template directory/);
  for (const d of e114) assert.equal(d.severity, "error");
  // The symlink is not on the list as a file of its own, and pack would not carry it either.
  assert.deepEqual(diagnostics.filter((d) => d.code !== "LM-E114"), []);
});

test("LM-E114 names the template-relative spelling when the path was written under the assets root", (t) => {
  // ctx.asset("backdrops/plate.jpg") is how a layout names it; the inventory names files from the
  // template directory, so that spelling is the easy mistake.
  const { root } = template(t, {
    files: { "assets/backdrops/plate.jpg": "jpg" },
    inventory: { source: "figma:abc123", assets: [entry("plate", { file: "backdrops/plate.jpg" })] },
  });
  const { diagnostics } = checkInventory(root, MANIFEST);
  const [miss, unlisted] = diagnostics;
  assert.equal(miss.code, "LM-E114");
  assert.match(miss.hint, /relative to the template directory, not to the assets root — write "assets\/backdrops\/plate\.jpg"/);
  assert.deepEqual(miss.meta, { meant: "assets/backdrops/plate.jpg" });
  assert.equal(unlisted.code, "LM-W015", "and the real file is still unlisted until the path is fixed");
  assert.equal(diagnostics.length, 2);
});

test("a file under the assets root that no entry names is LM-W015; README.md, notes and dotfiles are not assets", (t) => {
  const { root } = template(t, {
    files: {
      "assets/README.md": "# assets",
      "assets/.DS_Store": "finder",
      "assets/.cache/thumb.png": "png",
      "assets/backdrops/notes.md": "how the plate was cut",
      "assets/backdrops/plate.jpg": "jpg",
      "assets/people/me-circle.png": "png",
      "fonts/Sans-400.ttf": "ttf",
      "template/lib.mjs": "export const mark = () => null;",
    },
    inventory: {
      source: "figma:abc123",
      assets: [
        entry("plate", { file: "./assets/backdrops/plate.jpg" }),
        entry("mark", { kind: "logo", file: "template/lib.mjs" }),
      ],
    },
  });
  const { diagnostics, summary } = checkInventory(root, MANIFEST);
  assert.deepEqual(codes(diagnostics), ["LM-W015"], "fonts outside the assets root are never scanned");
  const [d] = diagnostics;
  assert.equal(d.severity, "warning");
  assert.equal(d.path, "assets/people/me-circle.png");
  assert.deepEqual(d.meta, { file: "assets/people/me-circle.png" });
  assert.match(d.message, /no inventory entry names it/);
  assert.match(d.hint, /"file": "assets\/people\/me-circle\.png"/);
  assert.equal(summary.unlisted, 1);
});

test("the scan follows the manifest's assetsRoot", (t) => {
  const { root } = template(t, {
    files: { "media/plate.jpg": "jpg", "assets/stray.png": "png" },
    inventory: { source: "figma:abc123", assets: [] },
  });
  const { diagnostics } = checkInventory(root, { assetsRoot: "media" });
  assert.deepEqual(diagnostics.map((d) => [d.code, d.path]), [["LM-W015", "media/plate.jpg"]]);
});

test("a clean inventory: files anywhere in the template, fonts optional, a reason for the rest", (t) => {
  const { root } = template(t, {
    files: {
      "assets/backdrops/plate.jpg": "jpg",
      "assets/people/me-circle.png": "png",
      "assets/README.md": "# assets",
      "fonts/Sans-400.ttf": "ttf",
      "template/lib.mjs": "export const mark = () => null;",
    },
    inventory: {
      $schema: "../../../schema/inventory.schema.json",
      source: "figma:abc123",
      assets: [
        entry("12:1", { name: "Cover plate", file: "assets/backdrops/plate.jpg", usedIn: "plate block" }),
        entry("12:2", { name: "Portrait", kind: "photo", file: "assets/people/me-circle.png" }),
        entry("12:3", { name: "Mark", kind: "logo", file: "template/lib.mjs" }),
        entry("12:4", { name: "Sans 400", kind: "font", file: "fonts/Sans-400.ttf" }),
        entry("12:5", { name: "Hero glow", kind: "vector", omitted: "a blur react-pdf cannot draw" }),
      ],
    },
  });
  const { diagnostics, summary } = checkInventory(root, MANIFEST);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(summary, {
    file: "inventory.json",
    source: "figma:abc123",
    entries: 5,
    files: 4,
    omitted: 1,
    unlisted: 0,
  });
});

test("the inventory's own shape is LM-E002 with a pointer into inventory.json", (t) => {
  const { root } = template(t, {
    files: { "assets/plate.jpg": "jpg" },
    inventory: {
      assets: [
        entry("plate", { kind: "jpeg", file: "assets/plate.jpg" }),
        entry("where", { omitted: "not drawn", where: "cover" }),
        { id: "nameless", kind: "icon", omitted: "not drawn" },
        entry("plate", { omitted: "listed twice" }),
        "assets/plate.jpg",
      ],
    },
  });
  const { diagnostics } = checkInventory(root, MANIFEST);
  assert.ok(diagnostics.every((d) => d.code === "LM-E002"), JSON.stringify(diagnostics));
  const byPath = new Map(diagnostics.map((d) => [d.path, d]));
  assert.match(byPath.get("inventory.json#/source").message, /missing `source`/);
  assert.match(byPath.get("inventory.json#/assets/0/kind").message, /must be one of: raster, vector, logo, icon, photo, font, other/);
  assert.match(byPath.get("inventory.json#/assets/1/where").message, /unknown field `assets\[1\]\.where`/);
  assert.match(byPath.get("inventory.json#/assets/2/name").message, /missing `assets\[2\]\.name`/);
  assert.match(byPath.get("inventory.json#/assets/3/id").message, /entries 0 and 3 share the id "plate"/);
  assert.match(byPath.get("inventory.json#/assets/4").message, /`assets\[4\]` must be an object/);
  assert.equal(diagnostics.length, 6);
});

test("an inventory.json that is not JSON, or not an object, is LM-E002", (t) => {
  const broken = template(t, { inventory: "{ \"source\": \"figma:abc\", }" });
  const [parse] = checkInventory(broken.root, MANIFEST).diagnostics;
  assert.equal(parse.code, "LM-E002");
  assert.equal(parse.path, "inventory.json");
  assert.match(parse.message, /not valid JSON/);

  assert.deepEqual(validateInventory([]).map((d) => [d.code, d.path]), [["LM-E002", "inventory.json"]]);

  // No list to tick off against: the shape error is the finding, not every asset on disk.
  const listless = template(t, { files: { "assets/plate.jpg": "jpg" }, inventory: { source: "figma:abc" } });
  assert.deepEqual(checkInventory(listless.root, MANIFEST).diagnostics.map((d) => [d.code, d.path]),
    [["LM-E002", "inventory.json#/assets"]]);
});

test("the scaffold's inventory and acme/guide's account for every asset they ship", () => {
  const scaffold = JSON.parse(fs.readFileSync(path.join(REPO, "src/pkg/scaffold-files/inventory.json"), "utf8"));
  assert.deepEqual(validateInventory(scaffold), []);

  const guide = path.join(REPO, "templates", "acme", "guide");
  const manifest = JSON.parse(fs.readFileSync(path.join(guide, "template.json"), "utf8"));
  const { diagnostics, summary } = checkInventory(guide, manifest);
  assert.deepEqual(diagnostics, []);
  assert.ok(summary.omitted > 0, "what the template does not ship is recorded, with the reason");
});
