// The happy path, end to end, on the real acme/guide template:
// pack → inspect → init → skill → new → check → author → build → verify →
// report → preview. One workspace, one temp directory, one pass.

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const VX = path.join(REPO, "bin", "vx.mjs");
const GUIDE = path.join(REPO, "templates", "acme", "guide");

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

const errorsOf = (diagnostics) => diagnostics.filter((d) => d.severity === "error");

// The scaffold marks every authored string TODO. An author replaces them with the
// supplied copy; here a short line stands in for it. Fields the schema caps hard
// (`n`, `cols`, `value`, a photo path) are not prose and get their own treatment.
const PROSE = new Set(["title", "lede", "text", "caption", "note", "blurb", "answer",
  "summary", "intro", "claim"]);
const COPY = [
  "Pick the place before you pick the plants.",
  "Every bed needs one named gardener.",
  "Write the date where the gardener looks.",
  "Read the notebook once a season.",
];

function replacePlaceholders(value, key, state) {
  if (typeof value === "string") {
    if (!value.includes("TODO")) return value;
    state.replaced += 1;
    if (key === "photo") return null; // no portrait: the monogram carries the closing page
    return PROSE.has(key) ? COPY[state.replaced % COPY.length] : "Control";
  }
  if (Array.isArray(value)) return value.map((v) => replacePlaceholders(v, key, state));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const next = replacePlaceholders(v, k, state);
      if (next !== null) out[k] = next;
    }
    return out;
  }
  return value;
}

async function author(file) {
  const state = { replaced: 0 };
  const spec = replacePlaceholders(JSON.parse(await readFile(file, "utf8")), null, state);
  // The scaffold seeds one of every block on every page; a real page carries fewer.
  for (const page of spec.pages) {
    if (Array.isArray(page.blocks) && page.blocks.length > 4) page.blocks = page.blocks.slice(0, 4);
  }
  await writeFile(file, `${JSON.stringify(spec, null, 2)}\n`);
  return state.replaced;
}

async function pdfPageCount(file) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const data = new Uint8Array(await readFile(file));
  const doc = await getDocument({ data, useWorkerFetch: false, isEvalSupported: false,
    useSystemFonts: false }).promise;
  const total = doc.numPages;
  await doc.destroy();
  return total;
}

test("pack → inspect → init → new → check → build → verify → preview", { timeout: 240_000 },
  async (t) => {
    const tmp = await mkdtemp(path.join(tmpdir(), "vx-it-life-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const dist = path.join(tmp, "dist");
    const ws = path.join(tmp, "ws");
    let pkg;

    await t.test("pack builds every preset and writes a deterministic package", async () => {
      const { exitCode, json } = await runVx(["lm", "pack", GUIDE, "--out", dist,
        "--deterministic"]);
      assert.equal(exitCode, 0, JSON.stringify(json.diagnostics));
      assert.equal(json.deterministic, true);
      assert.equal(json.name, "acme/guide");
      assert.ok(json.presets.length >= 1, "pack must build the manifest's presets");
      for (const preset of json.presets) {
        assert.equal(preset.ok, true, `preset ${preset.id} must build`);
        assert.deepEqual(preset.overflow, []);
      }
      pkg = json.file;
      assert.equal(path.basename(pkg), `acme-guide-${json.version}.lm`);
    });

    await t.test("inspect reports the FR-006 keys without extracting", async () => {
      const { exitCode, json } = await runVx(["lm", "inspect", pkg]);
      assert.equal(exitCode, 0);
      for (const key of ["name", "version", "engine", "page", "layouts", "blocks", "locales",
        "presets", "bytes"]) {
        assert.ok(key in json, `inspect --json must carry "${key}"`);
      }
      for (const key of ["layouts", "blocks", "locales", "presets"]) {
        assert.ok(Array.isArray(json[key]) && json[key].length > 0, `${key}[] must be a list`);
      }
      assert.equal(typeof json.bytes, "number");
      assert.equal(json.page.size, "A4");
      assert.equal(typeof json.page.bodyBudget, "number");
    });

    await t.test("init creates the workspace and installs the skill (FR-010, FR-028)", async () => {
      const { exitCode, json } = await runVx(["lm", "init", ws, "--template", pkg]);
      assert.equal(exitCode, 0);
      const skill = path.join(ws, ".claude", "skills", "acme-guide", "SKILL.md");
      assert.equal(json.skill, skill);
      assert.equal((await stat(skill)).isFile(), true);
      assert.equal((await stat(path.join(ws, "vx.config.json"))).isFile(), true);

      // FR-028's AC: the installed skill is what `skill --print` emits, byte for byte.
      const printed = await runRaw(["lm", "skill", "--print"], { cwd: ws });
      assert.equal(printed.exitCode, 0);
      const installed = await readFile(skill, "utf8");
      assert.equal(printed.stdout, installed);

      const list = await runVx(["lm", "list"], { cwd: ws });
      assert.equal(list.exitCode, 0);
    });

    await t.test("new scaffolds from a preset and check finds no errors (FR-013)", async () => {
      for (const [slug, preset] of [["demo", "framework-guide"], ["brief", "field-guide"]]) {
        const { exitCode, json } = await runVx(["lm", "new", slug, "--preset", preset],
          { cwd: ws });
        assert.equal(exitCode, 0);
        assert.equal(json.preset, preset);
        assert.equal(json.file, path.join(ws, "content", `${slug}.json`));
      }

      const { exitCode, json } = await runVx(["lm", "check", "--all"], { cwd: ws });
      assert.equal(exitCode, 0, "a fresh scaffold must check clean");
      assert.deepEqual(errorsOf(json.diagnostics), []);
      assert.ok(json.diagnostics.some((d) => d.code === "LM-W005"),
        "the scaffold's TODO copy must be reported as LM-W005");
    });

    await t.test("the authored file checks clean", async () => {
      for (const slug of ["demo", "brief"]) {
        const replaced = await author(path.join(ws, "content", `${slug}.json`));
        assert.ok(replaced > 0, `${slug} should have carried placeholders`);
      }
      const { exitCode, json } = await runVx(["lm", "check", "--all", "--strict"], { cwd: ws });
      assert.equal(exitCode, 0, JSON.stringify(json.diagnostics));
      assert.deepEqual(json.diagnostics, [], "no placeholder may survive");
    });

    await t.test("build --verify writes the PDFs and exits 0", async () => {
      const { exitCode, json } = await runVx(["lm", "build", "--all", "--jobs", "4", "--verify"],
        { cwd: ws });
      assert.equal(exitCode, 0, JSON.stringify(json.diagnostics));
      assert.equal(json.built.length, 2);
      assert.deepEqual(json.overflow, []);
      assert.deepEqual(errorsOf(json.diagnostics), []);
      for (const built of json.built) {
        assert.equal(built.ok, true);
        assert.ok(built.pages > 0);
      }
    });

    await t.test("the report validates and its total is the PDF's page count", async () => {
      const schema = JSON.parse(await readFile(path.join(REPO, "schema", "report.schema.json"),
        "utf8"));
      const ajv = new Ajv2020({ strict: false, allErrors: true });
      addFormats(ajv);
      ajv.addKeyword({ keyword: "vx" });
      const validate = ajv.compile(schema);

      for (const slug of ["demo", "brief"]) {
        const reportPath = path.join(ws, "out", `${slug}.report.json`);
        const report = JSON.parse(await readFile(reportPath, "utf8"));
        assert.ok(validate(report), `${slug}.report.json: ${ajv.errorsText(validate.errors)}`);
        assert.equal(report.reportVersion, 1);
        assert.equal(report.slug, slug);
        const pdf = path.join(ws, "out", report.pdf.file);
        assert.equal(report.total, await pdfPageCount(pdf),
          `${slug}: report total must equal the PDF's page count`);
        const last = report.entries.at(-1);
        assert.equal(last.end, report.total, "the last entry must end on the last page");
      }
    });

    const doctor = await runVx(["doctor"]);
    const raster = doctor.json.checks.filter((c) => c.id === "pdftoppm" || c.id === "canvas");
    const canRaster = raster.some((c) => c.status === "ok");

    await t.test("preview --sheet writes a contact sheet under 4 MB (FR-025)", {
      skip: canRaster ? false : "no rasteriser: neither pdftoppm nor @napi-rs/canvas is available",
    }, async () => {
      const report = JSON.parse(await readFile(path.join(ws, "out", "demo.report.json"), "utf8"));
      const { exitCode, json } = await runVx(["lm", "preview", "demo", "--sheet"], { cwd: ws });
      assert.equal(exitCode, 0, JSON.stringify(json));
      assert.equal(json.total, report.total);
      assert.equal(json.pages.length, json.total, "one thumbnail source per page");
      assert.equal(json.sheet.columns, 4);
      assert.equal(json.sheet.rows, Math.ceil(json.total / json.sheet.columns));
      assert.ok(json.sheet.bytes <= 4 * 1024 * 1024,
        `the sheet must stay under 4 MB, got ${json.sheet.bytes}`);
      assert.equal((await stat(json.sheet.file)).size, json.sheet.bytes);
      for (const page of json.pages) assert.ok((await stat(page.file)).size > 0);
    });
  });

// A 1x1 transparent PNG: enough for react-pdf's Image to open and place.
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

/** Every `photo`-like string in a data file, rewritten to `value`; returns the pointers touched. */
function pointPhotosAt(node, value, pointer = "") {
  const touched = [];
  if (Array.isArray(node)) {
    node.forEach((item, i) => touched.push(...pointPhotosAt(item, value, `${pointer}/${i}`)));
  } else if (node && typeof node === "object") {
    for (const [key, item] of Object.entries(node)) {
      if (key === "photo" && typeof item === "string") {
        node[key] = value;
        touched.push(`${pointer}/${key}`);
      } else {
        touched.push(...pointPhotosAt(item, value, `${pointer}/${key}`));
      }
    }
  }
  return touched;
}

test("a magnet's own imagery lives in the workspace's assets/", { timeout: 240_000 },
  async (t) => {
    const tmp = await mkdtemp(path.join(tmpdir(), "vx-it-assets-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const dist = path.join(tmp, "dist");
    const ws = path.join(tmp, "ws");

    const packed = await runVx(["lm", "pack", GUIDE, "--out", dist, "--deterministic"]);
    assert.equal(packed.exitCode, 0, JSON.stringify(packed.json.diagnostics));
    const pkg = packed.json.file;

    await t.test("init creates assets/ and doctor --json reports every root", async () => {
      const { exitCode, json } = await runVx(["lm", "init", ws, "--template", pkg]);
      assert.equal(exitCode, 0);
      assert.equal(json.assetsDir, path.join(ws, "assets"));
      assert.equal((await stat(json.assetsDir)).isDirectory(), true);

      const doctor = await runVx(["doctor"], { cwd: ws });
      const { roots } = doctor.json;
      assert.ok(roots, "doctor --json carries a roots object");
      assert.equal(roots.engine, path.resolve(REPO));
      assert.equal(roots.workspace, ws);
      assert.equal(roots.package.file, pkg);
      assert.equal(roots.package.assetsRoot, "assets");
      assert.equal(roots.package.fonts, "fonts");
      assert.equal(roots.content, path.join(ws, "content"));
      assert.equal(roots.out, path.join(ws, "out"));
      assert.equal(roots.assets, path.join(ws, "assets"));
      assert.equal(roots.packages, dist);
      assert.equal(doctor.json.checks.find((c) => c.id === "assetsdir")?.status, "ok");
    });

    await t.test("a fresh scaffold checks with warnings only and builds (B.1)", async () => {
      for (const preset of ["field-guide", "framework-guide"]) {
        const slug = `scaffold-${preset}`;
        const made = await runVx(["lm", "new", slug, "--preset", preset], { cwd: ws });
        assert.equal(made.exitCode, 0, JSON.stringify(made.json.diagnostics));
        const text = await readFile(path.join(ws, "content", `${slug}.json`), "utf8");
        assert.ok(!/"photo":\s*"TODO/.test(text), `${preset}: the scaffold keeps the preset's portrait path`);
        const checked = await runVx(["lm", "check", slug], { cwd: ws });
        assert.equal(checked.exitCode, 0, JSON.stringify(errorsOf(checked.json.diagnostics)));
        assert.deepEqual(errorsOf(checked.json.diagnostics), []);
        assert.ok(checked.json.diagnostics.some((d) => d.code === "LM-W005"), "placeholders warn");
      }
      const built = await runVx(["lm", "build", "scaffold-field-guide"], { cwd: ws });
      assert.equal(built.exitCode, 0, JSON.stringify(errorsOf(built.json.diagnostics)));
    });

    const file = path.join(ws, "content", "plant.json");
    await t.test("check and build both resolve a photo under the workspace's assets/", async () => {
      const made = await runVx(["lm", "new", "plant", "--preset", "field-guide"], { cwd: ws });
      assert.equal(made.exitCode, 0);
      await author(file);
      const spec = JSON.parse(await readFile(file, "utf8"));
      const touched = pointPhotosAt(spec, "cases/plant.png");
      assert.ok(touched.length > 0, "the field-guide preset carries a portrait to repoint");
      await writeFile(file, `${JSON.stringify(spec, null, 2)}\n`);

      // Not there yet: check names both roots, and the build's pre-check agrees.
      const missing = await runVx(["lm", "check", "plant"], { cwd: ws });
      const e003 = errorsOf(missing.json.diagnostics).filter((d) => d.code === "LM-E003");
      assert.equal(e003.length, touched.length, JSON.stringify(missing.json.diagnostics));
      assert.match(e003[0].message, /in neither the package \(assets\/\) nor the workspace \(assets\/\)/);
      assert.match(e003[0].hint, /workspace's assets\/ directory/);
      const refused = await runVx(["lm", "build", "plant"], { cwd: ws });
      assert.equal(refused.exitCode, 1);

      // Dropped into assets/: check passes, build renders it.
      await mkdir(path.join(ws, "assets", "cases"), { recursive: true });
      await writeFile(path.join(ws, "assets", "cases", "plant.png"), PNG_1X1);
      const checked = await runVx(["lm", "check", "plant"], { cwd: ws });
      assert.deepEqual(errorsOf(checked.json.diagnostics), []);
      const built = await runVx(["lm", "build", "plant"], { cwd: ws });
      assert.equal(built.exitCode, 0, JSON.stringify(errorsOf(built.json.diagnostics)));
      assert.equal((await stat(path.join(ws, "out", "plant.pdf"))).isFile(), true);
    });
  });
