// `vx lm template check --stress` end to end. A scaffolded template gets two blocks planted
// broken, each with an absolutely positioned label under its text: `badge` keeps the label inside
// its own bottom margin, so it is clean wherever there is room — until it lands near the bottom
// edge, where react-pdf squeezes the block and pulls the label onto its own text; `tag` hangs the
// label past its margin, onto the next block everywhere and past the footer near the bottom.
// Both raise LM-W016, and none of the blocks that move or split cleanly do. The flags that only
// mean something with --stress refuse to stand alone, the document without --stress is what it
// always was, and the sweep of acme/guide comes out the same twice.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const VX = path.join(REPO, "bin", "vx.mjs");
const GUIDE = path.join(REPO, "templates", "acme", "guide");

async function runRaw(args, { cwd = REPO, timeout = 300_000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [VX, ...args], { cwd, timeout, maxBuffer: 64 * 1024 * 1024 });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    if (typeof err.code !== "number") throw err;
    return { exitCode: err.code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

async function runVx(args, opts) {
  const { exitCode, stdout, stderr } = await runRaw(args.includes("--json") ? args : [...args, "--json"], opts);
  return { exitCode, json: JSON.parse(stdout), stderr };
}

const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const writeJson = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

let tmp;
let dir;

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-stress-"));
  const { exitCode, json } = await runVx(["lm", "template", "new", "acme/guide", "--out", tmp]);
  assert.equal(exitCode, 0);
  dir = json.dir;

  // The planted blocks: a text, and a label absolutely positioned under the block's box — 14 pt
  // down for `badge`, inside its 22 pt bottom margin; 30 pt down for `tag`, past it.
  const blocksFile = path.join(dir, "template", "blocks.mjs");
  const source = await readFile(blocksFile, "utf8");
  const labelled = (type, below) =>
    `  // Broken on purpose: the label hangs below the block's own box.\n`
    + `  ${type}: ({ label, text }, theme) =>\n`
    + "    e(\n"
    + "      View,\n"
    + "      { style: { marginBottom: 22 } },\n"
    + "      e(Text, { style: { fontSize: theme.type.body, lineHeight: 1.5, color: theme.body } }, String(text ?? \"\")),\n"
    + `      e(Text, { style: { position: "absolute", bottom: -${below}, left: 0, fontSize: theme.type.small, color: theme.muted } }, String(label ?? "")),\n`
    + "    ),\n\n";
  // And `clip`: a box of fixed height, shorter than its copy — react-pdf lays out the lines that
  // fit and drops the rest, without an error, wherever the block lands.
  const clipped =
    "  // Broken on purpose: a fixed height shorter than the copy.\n"
    + "  clip: ({ label, text }, theme) =>\n"
    + "    e(\n"
    + "      View,\n"
    + "      { wrap: false, style: { height: 18, marginBottom: 22 } },\n"
    + "      e(Text, { style: { fontSize: theme.type.body, lineHeight: 1.5, color: theme.body } }, String(text ?? \"\")),\n"
    + "      e(Text, { style: { fontSize: theme.type.small, color: theme.muted } }, String(label ?? \"\")),\n"
    + "    ),\n\n";
  const planted = source.replace("export const blocks = {\n", `export const blocks = {\n${labelled("badge", 14)}${labelled("tag", 30)}${clipped}`);
  assert.notEqual(planted, source, "the scaffold's blocks export moved");
  await writeFile(blocksFile, planted);

  const schemaFile = path.join(dir, "schema", "content.schema.json");
  const schema = await readJson(schemaFile);
  for (const type of ["badge", "tag", "clip"]) {
    schema.$defs.blocks[type] = {
      type: "object",
      description: "A sentence with a small label under it.",
      vx: { useWhen: "A sentence that needs its source named directly under it." },
      required: ["type", "text", "label"],
      additionalProperties: false,
      properties: {
        type: { const: type },
        text: { type: "string", minLength: 1, vx: { text: true } },
        label: { type: "string", minLength: 1, vx: { derived: true } },
      },
    };
  }
  await writeJson(schemaFile, schema);

  const presetFile = path.join(dir, "presets", "starter.json");
  const preset = await readJson(presetFile);
  const section = preset.pages.find((p) => p.id === "section-03");
  for (const type of ["badge", "tag", "clip"]) {
    section.blocks.push({
      type,
      text: "A sentence long enough to wrap onto a second line in the body column, so the block has the height of real copy.",
      label: `Source: the planted ${type}`,
    });
  }
  await writeJson(presetFile, preset);
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

test("--stress raises LM-W016 for the planted blocks and not for the healthy ones", { timeout: 300_000 }, async () => {
  const { exitCode, json, stderr } = await runVx(["lm", "template", "check", dir, "--stress"]);
  assert.equal(exitCode, 0, `warnings only: ${stderr}\n${JSON.stringify(json.diagnostics, null, 1)}`);
  assert.equal(json.build.ran, true);
  assert.deepEqual(json.build.presets.map((p) => p.overflow), [[]], "the preset itself builds clean");

  const stress = json.stress;
  assert.equal(stress.ran, true);
  assert.equal(stress.step, 24);
  assert.deepEqual(stress.layouts, ["section"]);
  assert.deepEqual(stress.untested, []);
  assert.ok(json.checks.some((c) => c.id === "stress" && c.ok), "the sweep is a check of its own");
  const w016 = (block, kind) => json.diagnostics.find((d) => d.code === "LM-W016" && d.meta?.block === block && d.meta?.kind === kind);
  const starts = (d) => d.meta.layouts.flatMap((l) => l.ranges.map(([from]) => from));

  // badge: clean wherever there is room; near the bottom edge react-pdf squeezes it and the
  // label lands on the block's own text.
  const badge = stress.blocks.find((b) => b.type === "badge");
  assert.equal(badge.ok, true);
  assert.equal(badge.pointer, "/pages/4/blocks/2");
  for (const sample of badge.layouts[0].samples) {
    assert.ok(["stays", "moves", "splits", "none"].includes(sample.landed), JSON.stringify(sample));
  }
  const squeezed = w016("badge", "overlap");
  assert.ok(squeezed, `expected the badge to print over itself, got ${JSON.stringify(json.diagnostics.filter((d) => d.meta?.block === "badge"))}`);
  assert.equal(squeezed.severity, "warning");
  assert.equal(squeezed.path, "presets/starter.json#/pages/4/blocks/2");
  assert.deepEqual(squeezed.meta.causes, ["squeezed"]);
  assert.match(squeezed.message, /^block "badge" \(starter \/pages\/4\/blocks\/2\) prints its own lines over each other when it starts \d+(–\d+)? pt down the body of layout "section"/);
  assert.match(squeezed.hint, /`wrap: false` on the block's root/);
  assert.ok(starts(squeezed).every((from) => from > 500), `near the bottom only: ${JSON.stringify(squeezed.meta.layouts)}`);
  assert.equal(w016("badge", "overflow"), undefined);

  // tag: the label lands on the next block everywhere, and prints past the footer near the bottom.
  const lands = w016("tag", "overlap");
  assert.match(lands.message, /^block "tag" \(starter \/pages\/4\/blocks\/3\) prints over the next block when it starts /);
  assert.equal(lands.meta.causes[0], "absolute", "most of the offsets: the label, not a squeeze");
  assert.match(lands.hint, /^Template coder: the tag block has an absolutely positioned child/);
  assert.ok(starts(lands).some((from) => from < 200), "from the top of the body down");
  const past = w016("tag", "overflow");
  assert.match(past.message, /prints below the body's bottom edge when it starts \d+(–\d+)? pt down the body of layout "section" — \d+ of \d+ offsets, up to [\d.]+ pt past it \("Source: the planted tag"\)$/);
  assert.deepEqual(past.meta.causes, ["absolute"]);
  assert.match(past.hint, /^Template coder: the tag block has an absolutely positioned child/);
  assert.ok(starts(past).every((from) => from > 500), JSON.stringify(past.meta.layouts));

  // clip: copy the block handed the renderer and no line carries, at every offset.
  const lost = w016("clip", "missing");
  assert.match(lost.message, /^block "clip" \(starter \/pages\/4\/blocks\/4\) loses copy when it starts \d+–\d+ pt down the body of layout "section" — (\d+) of \1 offsets, 1 string never printed, first "A sentence long enough to wrap onto a second li…"$/);
  assert.match(lost.hint, /fixed `height` shorter than its copy/);

  for (const healthy of ["callout", "stats"]) {
    const row = stress.blocks.find((b) => b.type === healthy);
    assert.deepEqual(row.findings, [], `${healthy} moves or splits cleanly`);
    assert.ok(!json.diagnostics.some((d) => d.code === "LM-W016" && d.meta?.block === healthy), healthy);
    assert.ok(row.layouts[0].samples.some((s) => s.landed === "moves"), `${healthy} was swept down to where it no longer fits`);
  }

  // --strict: nothing amber ships.
  const strict = await runVx(["lm", "template", "check", dir, "--stress", "--strict", "--jobs", "2"]);
  assert.equal(strict.exitCode, 1);
  assert.ok(strict.json.diagnostics.some((d) => d.code === "LM-W016" && d.meta?.block === "tag" && d.severity === "error"));
});

test("the human form prints the sweep as a table, one line per block", { timeout: 300_000 }, async () => {
  const { exitCode, stdout, stderr } = await runRaw(["lm", "template", "check", dir, "--stress", "--stress-step", "48", "--no-color"]);
  assert.equal(exitCode, 0, stderr);
  assert.equal(stdout, "", "human output goes to stderr");
  assert.match(stderr, /ok {4}stress {6}every block holds at every offset down the body/);
  assert.match(stderr, /stress {2}·  9 blocks on layout section {2}·  step 48 pt/);
  assert.match(stderr, /\n {4}! tag +starter \/pages\/4\/blocks\/3 +\d+ {2}overflow \d+(–\d+)? {2}· {2}overlap /);
  assert.match(stderr, /\n {6}callout +starter \/pages\/4\/blocks\/1 +\d+ {2}clean/);
  assert.match(stderr, /LM-W016 +presets\/starter\.json#\/pages\/4\/blocks\/3/);
});

test("--stress-step and --jobs need --stress; --stress needs the build", async () => {
  for (const args of [["--stress-step", "12"], ["--jobs", "2"], ["--stress", "--skip-build"], ["--stress", "--stress-step", "0"], ["--stress", "--jobs", "0"]]) {
    const { exitCode, json } = await runVx(["lm", "template", "check", dir, ...args]);
    assert.equal(exitCode, 2, args.join(" "));
    assert.equal(json.ok, false);
    assert.match(json.error.hint, /stress|--jobs/);
  }
});

test("without --stress the document has no stress key and no stress check", async () => {
  const { exitCode, json } = await runVx(["lm", "template", "check", dir, "--skip-build"]);
  assert.equal(exitCode, 0);
  assert.ok(!("stress" in json));
  assert.ok(!json.checks.some((c) => c.id === "stress"));
});

test("the sweep of acme/guide is deterministic", { timeout: 300_000 }, async () => {
  const args = ["lm", "template", "check", GUIDE, "--stress", "--jobs", "4"];
  const [a, b] = await Promise.all([runVx(args), runVx(args)]);
  assert.equal(a.exitCode, 0, a.stderr);
  assert.equal(b.exitCode, 0, b.stderr);
  const stable = ({ ms: _ms, ...rest }) => rest;
  assert.equal(a.json.stress.blocks.length, 7);
  assert.deepEqual(a.json.stress.untested, []);
  assert.deepEqual(stable(a.json.stress), stable(b.json.stress));
  assert.deepEqual(a.json.diagnostics, b.json.diagnostics);
  assert.ok(a.json.diagnostics.every((d) => d.code === "LM-W016"), "the template is otherwise clean");
});
