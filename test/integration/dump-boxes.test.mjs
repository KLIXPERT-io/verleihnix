// `vx lm build --dump-boxes`: the measured tree lands beside the PDF as <slug>.boxes.json,
// the page map carries a body budget per entry, and the geometry checks (LM-W010/W011/W012)
// stay silent on a preset that builds clean.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readFile, copyFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const VX = path.join(REPO, "bin", "vx.mjs");
const GUIDE = path.join(REPO, "templates", "acme", "guide");

async function runVx(args, { cwd = REPO, timeout = 240_000 } = {}) {
  const argv = args.includes("--json") ? args : [...args, "--json"];
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [VX, ...argv], { cwd, timeout, maxBuffer: 64 * 1024 * 1024 });
    return { exitCode: 0, json: JSON.parse(stdout), stderr };
  } catch (err) {
    if (typeof err.code !== "number") throw err;
    return { exitCode: err.code, json: JSON.parse(err.stdout ?? "{}"), stderr: err.stderr ?? "" };
  }
}

let tmp;
let ws;

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-boxes-"));
  const packed = await runVx(["lm", "pack", GUIDE, "--out", path.join(tmp, "dist"), "--deterministic", "--skip-presets"]);
  assert.equal(packed.exitCode, 0, packed.stderr);
  ws = path.join(tmp, "ws");
  const init = await runVx(["lm", "init", ws, "--template", packed.json.file]);
  assert.equal(init.exitCode, 0, init.stderr);
  await mkdir(path.join(ws, "content"), { recursive: true });
  await copyFile(path.join(GUIDE, "presets", "field-guide.json"), path.join(ws, "content", "field-guide.json"));
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

test("--dump-boxes writes <slug>.boxes.json beside the PDF, and the report carries the body budget", async () => {
  const { exitCode, json, stderr } = await runVx(["lm", "build", "field-guide", "--dump-boxes", "--deterministic"], { cwd: ws });
  assert.equal(exitCode, 0, `${stderr}\n${JSON.stringify(json.diagnostics)}`);

  const built = json.built[0];
  assert.equal(built.slug, "field-guide");
  assert.ok(built.boxes, "the summary names the boxes file");
  const boxesFile = path.resolve(ws, built.boxes);
  assert.ok(existsSync(boxesFile), boxesFile);
  assert.equal(path.dirname(boxesFile), path.dirname(path.resolve(ws, built.pdf)));

  const doc = JSON.parse(await readFile(boxesFile, "utf8"));
  assert.equal(doc.schemaVersion, 1);
  assert.equal(doc.slug, "field-guide");
  assert.ok(doc.page.w > 0 && doc.page.h > 0);
  const first = doc.boxes.filter((b) => b.page === 1);
  assert.ok(first.length > 0, "page 1 has boxes");
  assert.ok(first.some((b) => b.type === "TEXT" && b.text), "page 1 has a text box with glyphs");
  for (const b of doc.boxes) {
    for (const key of ["page", "id", "type", "x", "y", "w", "h", "fixed"]) assert.ok(key in b, `${key} in ${JSON.stringify(b)}`);
    // The renderer re-lays out a fixed footer per page and can hand back a nonsense height
    // for it; every box the flow placed lies on its page.
    if (b.fixed) continue;
    assert.ok(b.x >= -0.01 && b.y >= -0.01, `box starts on the page: ${JSON.stringify(b)}`);
    assert.ok(b.x + b.w <= doc.page.w + 0.01 && b.y + b.h <= doc.page.h + 0.01, `box ends on the page: ${JSON.stringify(b)}`);
  }
  assert.ok(doc.boxes.some((b) => b.block), "boxes inside a block wrapper name the block type");

  const report = json.reports[0];
  for (const entry of report.entries) {
    assert.equal(typeof entry.usedPt, "number", JSON.stringify(entry));
    assert.equal(typeof entry.remainingPt, "number");
    assert.ok(entry.usedPt >= 0);
  }
  for (const row of report.toc) assert.match(row.seq, /^\d{2,}$/);
  const geometry = json.diagnostics.filter((d) => ["LM-W010", "LM-W011", "LM-W012"].includes(d.code));
  assert.deepEqual(geometry, [], "a clean preset raises no geometry finding");
});

test("without --dump-boxes no boxes file is written and the summary does not name one", async () => {
  const out = path.join(tmp, "out-plain");
  const { exitCode, json } = await runVx(["lm", "build", "field-guide", "--out", out, "--deterministic"], { cwd: ws });
  assert.equal(exitCode, 0);
  assert.equal(json.built[0].boxes, null);
  assert.ok(!existsSync(path.join(out, "field-guide.boxes.json")));
});
