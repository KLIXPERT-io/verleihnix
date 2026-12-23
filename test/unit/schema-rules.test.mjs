// One minimal failing fixture per rule code. Each test/fixtures/<code>.json is a
// data file whose only fault is the one its <code>.expect.json names, so a rule that grows
// noisy — firing a second code on a file that is otherwise clean — fails here.
//
// The fixtures are written against the real acme/guide content schema and manifest,
// read straight from templates/ rather than packed: check never extracts a package, so a
// template context assembled from the source directory is the same thing it would read.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { checkDataFile } from "../../src/check/index.mjs";

const REPO = path.resolve(import.meta.dirname, "../..");
const FIXTURES = path.join(REPO, "test/fixtures");
const TEMPLATE_DIR = path.join(REPO, "templates/acme/guide");

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

/** Every file under a directory, as paths relative to it, with forward slashes. */
function walk(root, prefix = "") {
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(path.join(root, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

/** The shape `checkDataFile` expects from `loadTemplateContext`, built from template source. */
function templateContext() {
  const manifest = readJson(path.join(TEMPLATE_DIR, "template.json"));
  delete manifest.$schema;
  const contentSchema = readJson(path.join(TEMPLATE_DIR, manifest.schema));

  const assetsRoot = manifest.assetsRoot ?? "assets";
  const assets = new Set();
  const assetList = [];
  for (const rel of walk(path.join(TEMPLATE_DIR, assetsRoot))) {
    assets.add(`${assetsRoot}/${rel}`);
    assets.add(rel);
    assetList.push(`${assetsRoot}/${rel}`);
  }
  assetList.sort((a, b) => a.localeCompare(b, "en"));

  const labels = new Map();
  for (const locale of manifest.locales) {
    labels.set(locale.code, { entry: locale, values: readJson(path.join(TEMPLATE_DIR, locale.labels)) });
  }

  return { file: path.join(TEMPLATE_DIR, "template.json"), manifest, contentSchema, assets, assetList, labels };
}

const TEMPLATE = templateContext();

/**
 * Some rules need a condition the shipped template does not itself present — a contents
 * layout with a declared capacity, a label key the locales do not carry, a second file
 * claiming the slug. `setup` in the expect file states exactly that condition, so the
 * fixture stays a data file and nothing is faked behind the checker's back.
 */
function contextFor(setup = {}) {
  if (!setup.labelKeys && !setup.layoutCapacity) return TEMPLATE;
  const manifest = { ...TEMPLATE.manifest };
  if (setup.labelKeys) manifest.labelKeys = setup.labelKeys;
  if (setup.layoutCapacity) {
    manifest.layouts = manifest.layouts.map((layout) =>
      Object.hasOwn(setup.layoutCapacity, layout.id)
        ? { ...layout, capacity: setup.layoutCapacity[layout.id] }
        : layout,
    );
  }
  return { ...TEMPLATE, manifest };
}

const CODE_FILE = /^(LM-[EWX]\d{3})\.json$/;
const fixtures = fs
  .readdirSync(FIXTURES)
  .map((name) => CODE_FILE.exec(name))
  .filter(Boolean)
  .map((match) => match[1])
  .sort();

test("the fixture directory covers every code the checker can raise without rendering", () => {
  assert.deepEqual(fixtures, [
    "LM-E001", "LM-E002", "LM-E003", "LM-E005", "LM-E008", "LM-E009", "LM-E010",
    "LM-E011", "LM-E012", "LM-E013", "LM-E201", "LM-E202", "LM-W002", "LM-W003", "LM-W005",
  ]);
  for (const code of fixtures) {
    assert.ok(
      fs.existsSync(path.join(FIXTURES, `${code}.expect.json`)),
      `${code}.json has no sibling ${code}.expect.json`,
    );
  }
});

for (const code of fixtures) {
  test(`${code}: the fixture raises exactly that code, at the stated pointer`, async (t) => {
    const expected = readJson(path.join(FIXTURES, `${code}.expect.json`));
    assert.equal(expected.code, code, "the expect file names a different code than the fixture");

    const setup = expected.setup ?? {};
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `vx-fixture-${code}-`));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const file = path.join(root, setup.filename ?? `${code}.json`);
    fs.copyFileSync(path.join(FIXTURES, `${code}.json`), file);

    const slug = readJson(path.join(FIXTURES, `${code}.json`)).slug;
    const claimants = [file];
    if (setup.slugAlsoIn) claimants.push(path.join(root, setup.slugAlsoIn));

    const { diagnostics, summary } = await checkDataFile(file, {
      workspace: { root, dirs: { contentDir: root } },
      template: contextFor(setup),
      allSlugs: new Map([[slug, claimants]]),
    });

    assert.deepEqual(
      [...new Set(diagnostics.map((d) => d.code))],
      [code],
      `the fixture is not minimal: ${JSON.stringify(diagnostics.map((d) => [d.code, d.path]))}`,
    );
    assert.ok(
      diagnostics.some((d) => d.path === expected.path),
      `nothing at ${expected.path}; got ${JSON.stringify(diagnostics.map((d) => d.path))}`,
    );

    const [first] = diagnostics;
    assert.ok(typeof first.message === "string" && first.message !== "", "the finding has no message");
    assert.ok(typeof first.hint === "string" && first.hint !== "", "the finding has no hint (FR-029)");
    assert.equal(first.severity, code.startsWith("LM-W") ? "warning" : "error");
    assert.equal(summary.ok, !code.startsWith("LM-E"));
  });
}

test("a data file with nothing wrong with it produces nothing", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vx-fixture-clean-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // The LM-W005 fixture with its placeholder replaced: the same file, now clean.
  const spec = readJson(path.join(FIXTURES, "LM-W005.json"));
  spec.pages[0].subtitle = "The promise the reader gets, written out.";
  const file = path.join(root, "clean.json");
  fs.writeFileSync(file, JSON.stringify(spec));

  const { diagnostics, summary } = await checkDataFile(file, {
    workspace: { root, dirs: { contentDir: root } },
    template: TEMPLATE,
    allSlugs: new Map([[spec.slug, [file]]]),
  });
  assert.deepEqual(diagnostics, []);
  assert.equal(summary.ok, true);
  assert.equal(summary.slug, spec.slug);
});
