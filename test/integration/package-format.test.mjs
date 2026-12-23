// The .lm format as a format: reproducible bytes, checksums that bite, and the
// semver policy enforced at pack time (FR-002, FR-007, FR-008, FR-024).

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdtemp, rm, readFile, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync } from "fflate";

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

const sha256 = async (file) => createHash("sha256").update(await readFile(file)).digest("hex");
const exists = async (file) => access(file).then(() => true, () => false);
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2));

let tmp;
let packA;
let packB;
let packC;

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-pkg-"));
  const pack = async (source, out) => {
    const { exitCode, json } = await runVx(["lm", "pack", source, "--out", path.join(tmp, out),
      "--deterministic", "--skip-presets"]);
    assert.equal(exitCode, 0, JSON.stringify(json.diagnostics ?? json));
    return json.file;
  };
  packA = await pack(GUIDE, "a");
  packB = await pack(GUIDE, "b");

  const unpacked = path.join(tmp, "unpacked");
  const out = await runVx(["lm", "unpack", packA, unpacked]);
  assert.equal(out.exitCode, 0);
  packC = await pack(unpacked, "c");
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

test("two deterministic packs of the same source hash equal (FR-024)", async () => {
  assert.equal(await sha256(packA), await sha256(packB));
  assert.equal(path.basename(packA), path.basename(packB));
});

test("unpack then pack --deterministic is byte-identical (FR-007)", async () => {
  assert.equal(await sha256(packC), await sha256(packA));
});

test("one tampered byte inside a packed .lm fails to load with LM-E102 (FR-002)", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vx-it-tamper-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const entries = unzipSync(new Uint8Array(await readFile(packA)));
  const victim = "tokens.json";
  assert.ok(entries[victim], "the package must carry the entry we tamper with");
  entries[victim][5] ^= 0x01; // one byte, inside one entry, checksum untouched
  const tampered = path.join(dir, "tampered.lm");
  // fflate refuses dates outside 1980-2099, which is also what `pack --deterministic` uses.
  await writeFile(tampered, Buffer.from(zipSync(entries, {
    level: 6,
    mtime: new Date("1980-01-01T00:00:00Z"),
  })));

  // `init` is the cheapest command that loads the package rather than reading its manifest.
  const { exitCode, json } = await runVx(["lm", "init", path.join(dir, "ws"),
    "--template", tampered]);
  assert.equal(exitCode, 1);
  assert.equal(json.error.code, "LM-E102");
  assert.equal(json.error.path, victim);
  assert.ok(json.error.message.includes(victim), `the error must name the path: ${json.error.message}`);
});

test("removing a block on a minor bump is a major change: LM-E105 and inspect --changes (FR-008)",
  { timeout: 120_000 }, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "vx-it-semver-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const dist = path.join(dir, "dist");

    // A throwaway template, so the round trip stays cheap: scaffold, pack 1.0.0.
    const scaffolded = await runVx(["lm", "template", "new", "acme/guide", "--out", dir]);
    assert.equal(scaffolded.exitCode, 0);
    const v1 = await runVx(["lm", "pack", scaffolded.json.dir, "--out", dist, "--deterministic"]);
    assert.equal(v1.exitCode, 0, JSON.stringify(v1.json.diagnostics));

    // Hand-edit the unpacked 1.0.0 into a 1.1.0 that drops the `stats` block.
    const src = path.join(dir, "v11");
    const unpacked = await runVx(["lm", "unpack", v1.json.file, src]);
    assert.equal(unpacked.exitCode, 0);

    const manifest = await readJson(path.join(src, "template.json"));
    manifest.version = "1.1.0";
    await writeJson(path.join(src, "template.json"), manifest);

    const schema = await readJson(path.join(src, "schema", "content.schema.json"));
    delete schema.$defs.blocks.stats;
    await writeJson(path.join(src, "schema", "content.schema.json"), schema);

    const entryFile = path.join(src, "template", "index.mjs");
    const entry = await readFile(entryFile, "utf8");
    const withoutStats = entry.replace(
      'export { blocks } from "./blocks.mjs";',
      'import { blocks as allBlocks } from "./blocks.mjs";\n'
      + "const { stats, ...withoutStats } = allBlocks;\n"
      + "export const blocks = withoutStats;",
    );
    assert.notEqual(withoutStats, entry, "the scaffold's block export moved");
    await writeFile(entryFile, withoutStats);

    const presetFile = path.join(src, "presets", "starter.json");
    const preset = await readJson(presetFile);
    for (const page of preset.pages) {
      if (Array.isArray(page.blocks)) page.blocks = page.blocks.filter((b) => b.type !== "stats");
    }
    await writeJson(presetFile, preset);

    const refused = await runVx(["lm", "pack", src, "--out", dist, "--deterministic"]);
    assert.equal(refused.exitCode, 1);
    const d = refused.json.diagnostics.find((x) => x.code === "LM-E105");
    assert.ok(d, `expected LM-E105, got ${refused.json.diagnostics.map((x) => x.code).join(", ")}`);
    assert.match(d.message, /stats/);
    assert.ok(d.meta.changes.some((c) => c.kind === "major" && c.what === "block"
      && c.id === "stats" && c.detail === "removed"));
    assert.equal(await exists(path.join(dist, "acme-guide-1.1.0.lm")), false,
      "a refused pack writes no archive");

    const forced = await runVx(["lm", "pack", src, "--out", dist, "--deterministic",
      "--allow-breaking"]);
    assert.equal(forced.exitCode, 0, JSON.stringify(forced.json.diagnostics));

    const changes = await runVx(["lm", "inspect", forced.json.file, "--changes", v1.json.file]);
    assert.equal(changes.exitCode, 0);
    assert.equal(changes.json.changes.kind, "major");
    assert.equal(changes.json.changes.against.version, "1.0.0");
    assert.ok(changes.json.changes.changes.some((c) => c.kind === "major" && c.what === "block"
      && c.id === "stats" && c.detail === "removed"));
  });
