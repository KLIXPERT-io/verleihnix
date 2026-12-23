// The asset inventory through the CLI: acme/guide checks clean against its own list; a
// broken entry fails `template check` once and makes `pack` write nothing; and a template with no
// list, or with an asset the list does not name, only warns — it still packs, and inventory.json
// never travels inside the .lm.

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readFile, writeFile, cp, unlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";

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

const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2));
const withCode = (diagnostics, code) => diagnostics.filter((d) => d.code === code);

let tmp;
let scaffold;

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-inv-"));
  const { exitCode, json } = await runVx(["lm", "template", "new", "acme/guide", "--out", tmp]);
  assert.equal(exitCode, 0);
  assert.ok(json.files.includes("inventory.json"), "template new writes the inventory");
  scaffold = json.dir;
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

/** A private copy of the scaffold, changed by `mutate`, with a dist/ of its own. */
async function copy(t, mutate) {
  const dir = await mkdtemp(path.join(tmpdir(), "vx-it-inv-mut-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, "guide");
  await cp(scaffold, target, { recursive: true });
  await mutate(target);
  return { dir: target, dist: path.join(dir, "dist") };
}

async function editInventory(dir, edit) {
  const file = path.join(dir, "inventory.json");
  const inventory = await readJson(file);
  edit(inventory);
  await writeJson(file, inventory);
}

const packed = async (dist) => (await readdir(dist).catch(() => [])).filter((f) => f.endsWith(".lm"));

test("acme/guide checks clean against its inventory, presets built", { timeout: 240_000 }, async () => {
  const { exitCode, json } = await runVx(["lm", "template", "check", GUIDE]);
  assert.equal(exitCode, 0, JSON.stringify(json.diagnostics));
  assert.deepEqual(json.diagnostics, []);
  assert.equal(json.build.ran, true);
  assert.equal(json.checks.find((c) => c.id === "inventory")?.ok, true);
  assert.equal(json.inventory.file, "inventory.json");
  assert.equal(json.inventory.unlisted, 0);
  assert.ok(json.inventory.omitted > 0, "what the template does not ship is on the list, with a reason");
});

test("an entry with a file and a reason is LM-E113, reported once, and pack writes nothing", async (t) => {
  const { dir, dist } = await copy(t, (target) => editInventory(target, (inventory) => {
    inventory.assets[0].omitted = "drawn in code instead";
  }));

  // The full check: the lint finds it, and so does the lint pack runs inside the build step.
  const checked = await runVx(["lm", "template", "check", dir]);
  assert.equal(checked.exitCode, 1);
  const hits = withCode(checked.json.diagnostics, "LM-E113");
  assert.equal(hits.length, 1, `one finding, said once: ${JSON.stringify(checked.json.diagnostics)}`);
  assert.equal(hits[0].path, "inventory.json#/assets/0");
  assert.equal(checked.json.checks.find((c) => c.id === "inventory")?.ok, false);

  const pack = await runVx(["lm", "pack", dir, "--out", dist, "--skip-presets"]);
  assert.equal(pack.exitCode, 1);
  assert.equal(pack.json.packed, false);
  assert.ok(withCode(pack.json.diagnostics, "LM-E113").length > 0,
    `pack must refuse on LM-E113, got ${pack.json.diagnostics.map((d) => d.code).join(", ")}`);
  assert.deepEqual(await packed(dist), [], "a refused pack writes no archive");
});

test("an entry whose file is not on disk is LM-E114, and pack writes nothing", async (t) => {
  const { dir, dist } = await copy(t, (target) => editInventory(target, (inventory) => {
    inventory.assets.push({ id: "12:345", name: "Cover plate", kind: "raster", file: "assets/backdrops/plate.jpg" });
  }));

  const checked = await runVx(["lm", "template", "check", dir, "--skip-build"]);
  assert.equal(checked.exitCode, 1);
  const [d] = withCode(checked.json.diagnostics, "LM-E114");
  assert.ok(d, `expected LM-E114, got ${checked.json.diagnostics.map((x) => x.code).join(", ")}`);
  assert.equal(d.path, "inventory.json#/assets/2/file");
  assert.match(d.message, /assets\/backdrops\/plate\.jpg/);
  assert.match(d.hint, /^Template coder: /);

  const pack = await runVx(["lm", "pack", dir, "--out", dist, "--skip-presets"]);
  assert.equal(pack.exitCode, 1);
  assert.ok(withCode(pack.json.diagnostics, "LM-E114").length > 0);
  assert.deepEqual(await packed(dist), []);
});

test("a preset that throws mid-render is LM-E103: LM-E113 belongs to the inventory alone", { timeout: 240_000 }, async (t) => {
  // The lint used LM-E113 as an uncatalogued local code for a preset that failed to build.
  const { dir } = await copy(t, async (target) => {
    const file = path.join(target, "template", "blocks.mjs");
    const source = await readFile(file, "utf8");
    const broken = source.replace(
      "  p: ({ text }, theme) =>\n",
      "  p: ({ text }, theme) =>\n    (() => { throw new TypeError(\"probe: p broke mid-render\"); })() ||\n",
    );
    assert.notEqual(broken, source, "the scaffold's p block moved");
    await writeFile(file, broken);
  });
  const { exitCode, json } = await runVx(["lm", "template", "check", dir]);
  assert.equal(exitCode, 1);
  assert.deepEqual(json.diagnostics.map((d) => [d.code, d.path]), [["LM-E103", "presets/starter.json"]]);
  assert.match(json.diagnostics[0].message, /preset "starter" failed to build: .*probe: p broke mid-render/);
});

test("no inventory is LM-W014 and an unlisted asset LM-W015: warnings that still pack, without the inventory", async (t) => {
  const { dir, dist } = await copy(t, (target) => unlink(path.join(target, "inventory.json")));

  const missing = await runVx(["lm", "template", "check", dir, "--skip-build"]);
  assert.equal(missing.exitCode, 0);
  assert.deepEqual(missing.json.diagnostics.map((d) => [d.code, d.severity]), [["LM-W014", "warning"]]);
  assert.equal(missing.json.inventory, null);
  const strict = await runVx(["lm", "template", "check", dir, "--skip-build", "--strict"]);
  assert.equal(strict.exitCode, 1, "nothing amber ships under --strict");

  // Put the list back, then add a file it does not name.
  await cp(path.join(scaffold, "inventory.json"), path.join(dir, "inventory.json"));
  await writeFile(path.join(dir, "assets", "stray.png"), "not really a png");
  const unlisted = await runVx(["lm", "template", "check", dir, "--skip-build"]);
  assert.equal(unlisted.exitCode, 0);
  assert.deepEqual(unlisted.json.diagnostics.map((d) => [d.code, d.path]), [["LM-W015", "assets/stray.png"]]);

  const pack = await runVx(["lm", "pack", dir, "--out", dist, "--skip-presets"]);
  assert.equal(pack.exitCode, 0, JSON.stringify(pack.json.diagnostics));
  assert.ok(withCode(pack.json.diagnostics, "LM-W015").length > 0, "pack passes the warning on");
  const entries = Object.keys(unzipSync(new Uint8Array(await readFile(pack.json.file))));
  assert.ok(entries.includes("assets/stray.png"));
  assert.ok(!entries.includes("inventory.json"), "the inventory records the port; it is never packed");
});
