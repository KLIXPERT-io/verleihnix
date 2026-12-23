// The edge paths, each asserted by diagnostic code and pointer rather
// than by message text. Every case starts from the template's own preset — real,
// shipped copy — and breaks exactly one thing.

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readFile, writeFile, cp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const withCode = (diagnostics, code) => diagnostics.filter((d) => d.code === code);

function only(diagnostics, code) {
  const hits = withCode(diagnostics, code);
  assert.equal(hits.length > 0, true,
    `expected ${code}, got ${diagnostics.map((d) => `${d.code} ${d.path}`).join(", ") || "none"}`);
  return hits[0];
}

let tmp;
let pkg;         // acme/guide 1.0.0
let pkg2;        // the same template republished as 2.0.0
let presetSpec;  // the framework-guide preset: a complete, real data file

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-fail-"));
  const packed = await runVx(["lm", "pack", GUIDE, "--out", path.join(tmp, "dist"),
    "--deterministic", "--skip-presets"]);
  assert.equal(packed.exitCode, 0);
  pkg = packed.json.file;

  const src = path.join(tmp, "src");
  const unpacked = await runVx(["lm", "unpack", pkg, src]);
  assert.equal(unpacked.exitCode, 0);
  presetSpec = JSON.parse(await readFile(path.join(src, "presets", "framework-guide.json"), "utf8"));

  // A second major of the same template, for the version-pin case.
  const src2 = path.join(tmp, "src2");
  await cp(src, src2, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(src2, "template.json"), "utf8"));
  manifest.version = "2.0.0";
  await writeFile(path.join(src2, "template.json"), JSON.stringify(manifest, null, 2));
  const packed2 = await runVx(["lm", "pack", src2, "--out", path.join(tmp, "dist2"),
    "--deterministic", "--skip-presets"]);
  assert.equal(packed2.exitCode, 0);
  pkg2 = packed2.json.file;
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

/** A fresh workspace per test, so one case's content never reaches another's. */
async function workspace(t, { template = pkg } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "vx-it-ws-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const init = await runVx(["lm", "init", dir, "--template", template]);
  assert.equal(init.exitCode, 0);
  return dir;
}

/** Write the preset as `<slug>.json`, after `mutate` has broken one thing in it. */
async function magnet(ws, slug, mutate = () => {}) {
  const spec = JSON.parse(JSON.stringify(presetSpec));
  spec.slug = slug;
  mutate(spec);
  await writeFile(path.join(ws, "content", `${slug}.json`), JSON.stringify(spec, null, 2));
  return path.join(ws, "content", `${slug}.json`);
}

test("a block the template does not have is LM-E001, with the vocabulary in the hint",
  async (t) => {
    const ws = await workspace(t);
    await magnet(ws, "unknown-block", (spec) => {
      assert.ok(Array.isArray(spec.pages[5].blocks), "preset page 5 must take blocks");
      spec.pages[5].blocks[0] = { type: "frobnicate", text: "Nothing renders this." };
    });
    const { exitCode, json } = await runVx(["lm", "check", "unknown-block"], { cwd: ws });
    assert.equal(exitCode, 1);
    const d = only(json.diagnostics, "LM-E001");
    assert.equal(d.severity, "error");
    assert.equal(d.path, "/pages/5/blocks/0/type");
    assert.ok(Array.isArray(d.meta.available) && d.meta.available.length > 0);
    for (const block of ["p", "list", "callout", "stats"]) {
      assert.ok(d.meta.available.includes(block), `the template's vocabulary must list ${block}`);
      assert.ok(d.hint.includes(block), `the hint must list ${block}: ${d.hint}`);
    }
  });

test("a stats block of five items is LM-E002 at the item list (FR-014)", async (t) => {
  const ws = await workspace(t);
  await magnet(ws, "too-many-stats", (spec) => {
    assert.ok(Array.isArray(spec.pages[5].blocks), "preset page 5 must take blocks");
    spec.pages[5].blocks[0] = {
      type: "stats",
      items: [41, 42, 43, 44, 45].map((n) => ({ value: `${n}%`, label: "Controls evidenced" })),
    };
  });
  const { exitCode, json } = await runVx(["lm", "check", "too-many-stats"], { cwd: ws });
  assert.equal(exitCode, 1);
  const d = only(json.diagnostics, "LM-E002");
  assert.equal(d.path, "/pages/5/blocks/0/items");
  assert.equal(d.hint, "stats holds two to four figures; split into two blocks. At most one accent.");
});

test("a module in content/ is LM-E201, not a parse error (FR-011)", async (t) => {
  const ws = await workspace(t);
  await magnet(ws, "fine");
  await writeFile(path.join(ws, "content", "legacy.mjs"), "export default { pages: [] };\n");
  const { exitCode, json } = await runVx(["lm", "check", "--all"], { cwd: ws });
  assert.equal(exitCode, 1);
  const d = only(json.diagnostics, "LM-E201");
  assert.equal(d.severity, "error");
  assert.match(d.path, /legacy\.mjs$/);
  assert.match(d.hint, /migrate/);
});

test("an unsupported locale is LM-E202 naming the locales the template carries (FR-012)",
  async (t) => {
    const ws = await workspace(t);
    await magnet(ws, "french", (spec) => { spec.locale = "fr"; });
    const { exitCode, json } = await runVx(["lm", "check", "french"], { cwd: ws });
    assert.equal(exitCode, 1);
    const d = only(json.diagnostics, "LM-E202");
    assert.equal(d.path, "/locale");
    assert.match(d.message, /\ben\b/);
    assert.match(d.message, /\bde\b/);
  });

test("a data file pinned to ^1.0 against a 2.x package is LM-E009", async (t) => {
  const ws = await workspace(t, { template: pkg2 });
  await magnet(ws, "pinned", (spec) => { spec.template = "acme/guide@^1.0"; });
  const { exitCode, json } = await runVx(["lm", "check", "pinned"], { cwd: ws });
  assert.equal(exitCode, 1);
  const d = only(json.diagnostics, "LM-E009");
  assert.equal(d.path, "/template");
  assert.match(d.message, /2\.0\.0/);
  assert.match(d.message, /\^1\.0/);
});

test("a duplicate page id is LM-E011 at the second entry (FR-037)", async (t) => {
  const ws = await workspace(t);
  await magnet(ws, "twins", (spec) => { spec.pages[4].id = spec.pages[3].id; });
  const { exitCode, json } = await runVx(["lm", "check", "twins"], { cwd: ws });
  assert.equal(exitCode, 1);
  const d = only(json.diagnostics, "LM-E011");
  assert.equal(d.path, "/pages/4/id");
});

test("a spilling entry is LM-E004 with the PDF still written, and passes under --allow-overflow",
  { timeout: 120_000 }, async (t) => {
    const ws = await workspace(t);
    let padded;
    await magnet(ws, "spill", (spec) => {
      // Pad a real section with its own paragraph until the body budget gives way.
      const page = spec.pages.find((p) => p.layout === "section" && Array.isArray(p.blocks));
      const para = page.blocks.find((b) => b.type === "p");
      assert.ok(para, "the preset section must carry a paragraph to pad with");
      while (page.blocks.length < 12) page.blocks.push({ type: "p", text: para.text });
      padded = page.id;
    });

    const { exitCode, json } = await runVx(["lm", "build", "spill"], { cwd: ws });
    assert.equal(exitCode, 1);
    const d = only(json.diagnostics, "LM-E004");
    assert.equal(d.severity, "error");
    assert.equal(json.overflow.length, 1);
    assert.equal(json.overflow[0].id, padded);
    assert.equal(json.overflow[0].layout, "section");
    assert.equal(json.overflow[0].pages.length, 2);
    assert.ok(json.overflow[0].pages[1] > json.overflow[0].pages[0]);
    assert.equal(typeof json.overflow[0].budgetPt, "number");

    const pdf = path.join(ws, "out", "spill.pdf");
    assert.ok((await stat(pdf)).size > 0, "FR-020: the PDF is written for inspection anyway");

    const allowed = await runVx(["lm", "build", "spill", "--allow-overflow"], { cwd: ws });
    assert.equal(allowed.exitCode, 0);
    assert.equal(allowed.json.overflow.length, 1);
    assert.equal(withCode(allowed.json.diagnostics, "LM-E004")[0].severity, "warning");
  });
