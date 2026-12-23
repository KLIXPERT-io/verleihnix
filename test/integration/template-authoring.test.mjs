// The template coder's loop: scaffold a second brand at a second page size, lint
// it clean, then break one thing at a time and assert the LM-E1xx code that names
// it. Each mutation gets its own copy of the scaffold so the breaks stay separate.

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readFile, writeFile, cp, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const VX = path.join(REPO, "bin", "vx.mjs");

async function runRaw(args, { cwd = REPO, timeout = 240_000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [VX, ...args], {
      cwd,
      timeout,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    if (typeof err.code !== "number") throw err;
    return { exitCode: err.code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

/** Run with --json and parse the single stdout document, whatever the exit code. */
async function runVx(args, opts) {
  const argv = args.includes("--json") ? args : [...args, "--json"];
  const { exitCode, stdout, stderr } = await runRaw(argv, opts);
  const json = JSON.parse(stdout);
  return { exitCode, json, stderr };
}

const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2));

let tmp;
let scaffold;

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-tpl-"));
  const { exitCode, json } = await runVx(["lm", "template", "new", "acme/guide",
    "--page", "Letter", "--out", tmp]);
  assert.equal(exitCode, 0);
  assert.equal(json.page.size, "Letter");
  assert.equal(json.page.w, 612);
  assert.equal(json.page.h, 792);
  scaffold = json.dir;
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

/** A private copy of the pristine scaffold, broken by `mutate`. */
async function broken(t, mutate) {
  const dir = await mkdtemp(path.join(tmpdir(), "vx-it-mut-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, "guide");
  await cp(scaffold, target, { recursive: true });
  await mutate(target);
  return target;
}

/** `template check` on a broken copy: exit 1 and the code that names the defect. */
async function expectCode(t, code, mutate) {
  const dir = await broken(t, mutate);
  const { exitCode, json } = await runVx(["lm", "template", "check", dir]);
  assert.equal(exitCode, 1, `expected a failing lint, got ${JSON.stringify(json.diagnostics)}`);
  const hits = json.diagnostics.filter((d) => d.code === code);
  assert.ok(hits.length > 0,
    `expected ${code}, got ${json.diagnostics.map((d) => d.code).join(", ") || "none"}`);
  assert.equal(hits[0].severity, "error");
  assert.ok(hits[0].hint.length > 0, `${code} must carry a hint`);
  return hits[0];
}

test("the scaffold lints clean and its preset builds at Letter (FR-034)", async () => {
  const { exitCode, json } = await runVx(["lm", "template", "check", scaffold]);
  assert.equal(exitCode, 0, JSON.stringify(json.diagnostics));
  assert.equal(json.errors, 0);
  assert.equal(json.warnings, 0);
  assert.deepEqual(json.diagnostics, []);
  assert.equal(json.inventory?.file, "inventory.json", "the scaffold accounts for its own art");
  assert.equal(json.inventory.unlisted, 0);
  assert.equal(json.page.size, "Letter");
  assert.equal(json.build.ran, true);
  assert.ok(json.build.presets.length >= 1, "the scaffold ships a preset");
  for (const preset of json.build.presets) {
    assert.ok(preset.pages > 0, `preset ${preset.id} must render pages`);
    assert.deepEqual(preset.overflow, []);
    assert.equal(preset.errors, 0);
  }
  for (const layout of ["cover", "contents", "section", "closing"]) {
    assert.ok(json.layouts.some((l) => (l.id ?? l) === layout), `the scaffold needs ${layout}`);
  }
});

test("a layout in the manifest but not in the entry module is LM-E109", async (t) => {
  const d = await expectCode(t, "LM-E109", async (dir) => {
    const entry = path.join(dir, "template", "index.mjs");
    const source = await readFile(entry, "utf8");
    const dropped = source.replace(
      'export { layouts } from "./layouts.mjs";',
      'import { layouts as allLayouts } from "./layouts.mjs";\n'
      + "const { section, ...withoutSection } = allLayouts;\n"
      + "export const layouts = withoutSection;",
    );
    assert.notEqual(dropped, source, "the scaffold's layout export moved");
    await writeFile(entry, dropped);
  });
  assert.match(d.message, /section/);
});

test("a block exported but absent from the content schema is LM-E110", async (t) => {
  const d = await expectCode(t, "LM-E110", async (dir) => {
    const file = path.join(dir, "schema", "content.schema.json");
    const schema = await readJson(file);
    assert.ok(schema.$defs.blocks.stats, "the scaffold ships a stats block");
    delete schema.$defs.blocks.stats;
    await writeJson(file, schema);
  });
  assert.match(d.message, /stats/);
});

test("a label the template prints but the locale lacks is LM-E111", async (t) => {
  const d = await expectCode(t, "LM-E111", async (dir) => {
    const file = path.join(dir, "labels", "en.json");
    const labels = await readJson(file);
    const key = Object.keys(labels)[0];
    delete labels[key];
    await writeJson(file, labels);
  });
  assert.match(d.path, /labels\/en\.json/);
});

test("a font the manifest declares but the directory lacks is LM-E112", async (t) => {
  const d = await expectCode(t, "LM-E112", async (dir) => {
    const file = path.join(dir, "template.json");
    const manifest = await readJson(file);
    manifest.fonts = [{ family: "Acme Sans", weight: 400, file: "fonts/AcmeSans-400.ttf" }];
    await writeJson(file, manifest);
  });
  assert.match(d.message, /AcmeSans-400\.ttf/);
});

test("a missing authoring guide is LM-E107 (FR-027)", async (t) => {
  const d = await expectCode(t, "LM-E107", async (dir) => {
    await unlink(path.join(dir, "SKILL.md"));
  });
  assert.match(d.message, /SKILL\.md/);
});

test("an editorial rule that asks for a count is LM-E108 (FR-027)", async (t) => {
  const d = await expectCode(t, "LM-E108", async (dir) => {
    const file = path.join(dir, "template.json");
    const manifest = await readJson(file);
    manifest.editorial.push({
      id: "bullet-count",
      rule: "Keep the bullet list short.",
      question: "How many bullets are on the page?",
      type: "boolean",
      appliesTo: ["body"],
    });
    await writeJson(file, manifest);
  });
  assert.match(d.path, /\/editorial\//);
  assert.match(d.message, /bullet-count/);
});

test("template check's own warnings have codes of their own, never the build's geometry codes", async (t) => {
  const dir = await broken(t, async (target) => {
    // A guide too thin to teach anything, and without the reference marker.
    await writeFile(path.join(target, "SKILL.md"), "# Acme guide\n\nToo short to teach an author.\n");
    const schemaFile = path.join(target, "schema", "content.schema.json");
    const schema = await readJson(schemaFile);
    delete schema.$defs.blocks.p.vx.useWhen;
    delete schema.$defs.blocks.p.properties.text.vx;
    await writeJson(schemaFile, schema);
    const manifestFile = path.join(target, "template.json");
    const manifest = await readJson(manifestFile);
    manifest.layouts.find((layout) => layout.id === "cover").role = "other";
    await writeJson(manifestFile, manifest);
  });
  const { json } = await runVx(["lm", "template", "check", dir, "--skip-build"]);
  const byCode = (code) => json.diagnostics.filter((d) => d.code === code);
  const got = json.diagnostics.map((d) => d.code).join(", ");

  assert.ok(byCode("LM-W013").some((d) => /role "cover"/.test(d.message)), `no LM-W013 in ${got}`);
  assert.ok(byCode("LM-W017").some((d) => /authoring guide/.test(d.message)), `no LM-W017 in ${got}`);
  assert.ok(byCode("LM-W018").some((d) => /block "p" has no vx\.useWhen/.test(d.message)), `no LM-W018 in ${got}`);
  assert.ok(byCode("LM-W019").some((d) => /"p\.text" looks like copy/.test(d.message)), `no LM-W019 in ${got}`);
  for (const code of ["LM-W010", "LM-W011", "LM-W012"]) {
    assert.deepEqual(byCode(code), [], `${code} belongs to the build's geometry checks`);
  }
});

test("a template's console.error reaches the build's stderr without -v, prefixed with the slug", { timeout: 240_000 }, async (t) => {
  // A block that prints: the only debugger a sandboxed template has.
  const dir = await broken(t, async (target) => {
    const file = path.join(target, "template", "blocks.mjs");
    const source = await readFile(file, "utf8");
    const patched = source.replace(
      "  p: ({ text }, theme) =>\n",
      "  p: ({ text }, theme) =>\n    (console.error(\"probe-from-template: p rendered\"), true) &&\n",
    );
    assert.notEqual(patched, source, "the scaffold's p block moved");
    await writeFile(file, patched);
  });
  const packed = await runVx(["lm", "pack", dir, "--out", path.join(dir, "dist"), "--skip-presets"]);
  assert.equal(packed.exitCode, 0, JSON.stringify(packed.json.diagnostics));

  const ws = path.join(dir, "ws");
  const init = await runVx(["lm", "init", ws, "--template", packed.json.file]);
  assert.equal(init.exitCode, 0);
  const made = await runVx(["lm", "new", "probe", "--from-preset"], { cwd: ws });
  assert.equal(made.exitCode, 0, JSON.stringify(made.json.diagnostics));

  // Human mode, no -v: the line is there, prefixed with the slug.
  const human = await runRaw(["lm", "build", "probe"], { cwd: ws });
  assert.equal(human.exitCode, 0, human.stderr);
  assert.match(human.stderr, /probe \| probe-from-template: p rendered/);

  // --json: still on stderr, and stdout is still exactly one document.
  const json = await runRaw(["lm", "build", "probe", "--json"], { cwd: ws });
  assert.equal(json.exitCode, 0);
  assert.match(json.stderr, /probe \| probe-from-template: p rendered/);
  assert.equal(JSON.parse(json.stdout).command, "lm build");

  // --quiet hides it.
  const quiet = await runRaw(["lm", "build", "probe", "--quiet"], { cwd: ws });
  assert.equal(quiet.exitCode, 0);
  assert.doesNotMatch(quiet.stderr, /probe-from-template/);
});

test("an entry module that reads the filesystem at module scope is LM-E104 (FR-004)",
  async (t) => {
    const d = await expectCode(t, "LM-E104", async (dir) => {
      const entry = path.join(dir, "template", "index.mjs");
      const source = await readFile(entry, "utf8");
      await writeFile(entry,
        'import fs from "node:fs";\n'
        + 'const stolen = fs.readFileSync(new URL("./index.mjs", import.meta.url), "utf8");\n'
        + "export const stolenBytes = stolen.length;\n"
        + source);
    });
    assert.match(d.message, /I\/O/);
  });
