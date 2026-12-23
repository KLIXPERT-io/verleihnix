// The CLI surface itself: families, commands, flags, and the --json envelope
// agents build tools against (FR-022, FR-040). Black box: the real binary, real
// exit codes, stdout parsed as one document.

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const VX = path.join(REPO, "bin", "vx.mjs");
const GUIDE = path.join(REPO, "templates", "acme", "guide");

/** Run the binary raw: the exit code whatever it is, stdout and stderr unparsed. */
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
  // JSON.parse, not a grep: it fails if human text is mixed into stdout.
  const json = JSON.parse(stdout);
  return { exitCode, json, stderr, stdout };
}

let tmp;
let pkg;
let ws;

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-cli-"));
  // --skip-presets: this file tests the CLI shape, not the renderer.
  const packed = await runVx(["lm", "pack", GUIDE, "--out", path.join(tmp, "dist"),
    "--deterministic", "--skip-presets"]);
  assert.equal(packed.exitCode, 0);
  pkg = packed.json.file;
  ws = path.join(tmp, "ws");
  const init = await runVx(["lm", "init", ws, "--template", pkg]);
  assert.equal(init.exitCode, 0);
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

test("vx --help lists the families and exits 0", async () => {
  const { exitCode, stdout } = await runRaw(["--help"]);
  assert.equal(exitCode, 0);
  assert.match(stdout, /\blm\b/);
  assert.match(stdout, /\bdoctor\b/);
});

test("vx --version prints a semver", async () => {
  const { exitCode, stdout } = await runRaw(["--version"]);
  assert.equal(exitCode, 0);
  assert.match(stdout.trim(), /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);
});

test("an unknown family exits 2 and says so (FR-040)", async () => {
  const { exitCode, json } = await runVx(["ads"]);
  assert.equal(exitCode, 2);
  assert.equal(json.ok, false);
  assert.equal(json.exitCode, 2);
  assert.match(json.error.message, /unknown family/);
  assert.match(json.error.message, /ads/);
});

test("an unknown lm command exits 2 and lists the commands", async () => {
  const { exitCode, json } = await runVx(["lm", "frobnicate"]);
  assert.equal(exitCode, 2);
  assert.match(json.error.message, /unknown command/);
  for (const cmd of ["pack", "inspect", "init", "new", "check", "build", "preview"]) {
    assert.ok(json.error.hint.includes(cmd), `hint should list "${cmd}": ${json.error.hint}`);
  }
});

test("an unknown flag exits 2", async () => {
  const { exitCode, json } = await runVx(["doctor", "--frobnicate"]);
  assert.equal(exitCode, 2);
  assert.match(json.error.message, /unknown flag/);
  assert.match(json.error.message, /--frobnicate/);
});

test("the --json envelope is the contract (FR-022)", async () => {
  const { exitCode, json } = await runVx(["doctor"]);
  assert.equal(exitCode, 0);
  assert.equal(json.schemaVersion, 1);
  assert.equal(json.command, "doctor");
  assert.equal(json.ok, true);
  assert.equal(json.exitCode, 0);
  assert.ok(Array.isArray(json.diagnostics));
  assert.equal(json.exitCode, exitCode);

  // The same envelope on the failure path, so a tool can read one shape always.
  const failed = await runVx(["ads"]);
  assert.equal(failed.json.schemaVersion, 1);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.exitCode, failed.exitCode);
  assert.ok(Array.isArray(failed.json.diagnostics));
});

test("--json parses for every command that needs no build", async () => {
  const cases = [
    { args: ["--help"], cwd: REPO },
    { args: ["doctor"], cwd: REPO },
    { args: ["lm", "inspect", pkg], cwd: REPO },
    { args: ["lm", "vocab"], cwd: ws },
    { args: ["lm", "list"], cwd: ws },
  ];
  for (const c of cases) {
    const { exitCode, json } = await runVx(c.args, { cwd: c.cwd });
    assert.equal(exitCode, 0, `${c.args.join(" ")} should exit 0`);
    assert.equal(json.schemaVersion, 1);
    assert.equal(json.ok, true);
    assert.ok(Array.isArray(json.diagnostics));
  }
});

test("under --json stdout is exactly one JSON document, human text goes to stderr", async () => {
  // --verbose makes the reporter chatty; none of it may reach stdout.
  const { stdout, stderr } = await runRaw(["doctor", "--json", "--verbose"]);
  const parsed = JSON.parse(stdout); // throws on any trailing or leading prose
  assert.equal(parsed.schemaVersion, 1);
  assert.ok(stderr.length > 0, "the narration should have gone to stderr");

  // A command that warns: the warning is human text and belongs on stderr too.
  const packed = await runRaw(["lm", "pack", GUIDE, "--out", path.join(tmp, "dist2"),
    "--deterministic", "--skip-presets", "--json"]);
  assert.equal(packed.exitCode, 0);
  const packJson = JSON.parse(packed.stdout);
  assert.equal(packJson.command, "lm pack");
  assert.match(packed.stderr, /skip-presets/);
});

test("vx lm explain <code> needs no workspace and returns the three paragraphs", async () => {
  // Outside any workspace: the catalogue is the engine's own.
  const { exitCode, json } = await runVx(["lm", "explain", "LM-E003"], { cwd: tmp });
  assert.equal(exitCode, 0);
  assert.equal(json.command, "lm explain");
  assert.equal(json.code, "LM-E003");
  assert.equal(json.severity, "error");
  for (const key of ["title", "hint", "triggers", "checks", "fix"]) {
    assert.ok(typeof json[key] === "string" && json[key].length > 0, `explain must return ${key}`);
  }
  assert.equal(typeof json.strictPromoted, "boolean");

  // Lower case and the bare number name the same code.
  for (const spelling of ["e003", "3"]) {
    const alias = await runVx(["lm", "explain", spelling], { cwd: tmp });
    assert.equal(alias.exitCode, 0, `explain ${spelling} should exit 0`);
    assert.equal(alias.json.code, "LM-E003");
  }

  // No argument: every code with severity and title.
  const all = await runVx(["lm", "explain"], { cwd: tmp });
  assert.equal(all.exitCode, 0);
  assert.ok(Array.isArray(all.json.codes) && all.json.codes.length > 20);
  assert.ok(all.json.codes.some((c) => c.code === "LM-W003" && c.severity === "warning"));

  // Human output carries the same three headings.
  const human = await runRaw(["lm", "explain", "LM-W005"], { cwd: tmp });
  assert.equal(human.exitCode, 0);
  assert.match(human.stderr, /what triggers it/);
  assert.match(human.stderr, /what the engine checks/);
  assert.match(human.stderr, /what fixes it/);
});

test("vx lm explain with an unknown code exits 2 and names the nearest codes", async () => {
  const { exitCode, json } = await runVx(["lm", "explain", "nope"], { cwd: tmp });
  assert.equal(exitCode, 2);
  assert.equal(json.ok, false);
  assert.match(json.error.message, /unknown diagnostic code/);
  assert.match(json.error.hint, /LM-[EWX]\d{3}/);
});

test("vx lm vocab envelope prints the data file's top-level shape, with and without a workspace", async () => {
  const outside = await runVx(["lm", "vocab", "envelope"], { cwd: tmp });
  assert.equal(outside.exitCode, 0);
  const env = outside.json.envelope;
  assert.deepEqual(env.required, ["template", "locale", "slug", "pages"]);
  assert.deepEqual(env.sources.fields.map((f) => f.name), ["claim", "source", "checked", "kind", "pages"]);
  assert.deepEqual(env.sources.kinds, ["statutory", "product", "market"]);
  assert.ok(env.pages.entry.some((f) => f.name === "id" && f.required));
  assert.ok(env.pages.entry.some((f) => f.name === "layout" && f.required));
  assert.ok(env.pages.entry.some((f) => f.name === "toc"));
  assert.ok(env.meta.fields.some((f) => f.name === "title"));

  // --envelope is the same thing; the full vocab carries it too, before the layouts.
  const flag = await runVx(["lm", "vocab", "--envelope"], { cwd: ws });
  assert.deepEqual(flag.json.envelope, env);
  const full = await runVx(["lm", "vocab"], { cwd: ws });
  assert.deepEqual(full.json.envelope, env);
  assert.ok(Array.isArray(full.json.layouts) && full.json.layouts.length > 0);
  const human = await runRaw(["lm", "vocab"], { cwd: ws });
  assert.ok(human.stderr.indexOf("envelope") < human.stderr.indexOf("layouts"), "the envelope prints before the layouts");
});

test("vx lm new --from-preset copies the preset verbatim: it checks without errors or placeholders and builds", { timeout: 240_000 }, async () => {
  const made = await runVx(["lm", "new", "proof", "--from-preset", "field-guide"], { cwd: ws });
  assert.equal(made.exitCode, 0, JSON.stringify(made.json.diagnostics));
  assert.equal(made.json.preset, "field-guide");
  assert.equal(made.json.verbatim, true);

  // Verbatim means verbatim: the preset's bytes, with only the slug rewritten (the locale is the
  // preset's own, which is also the workspace default here).
  const preset = JSON.parse(await readFile(path.join(GUIDE, "presets", "field-guide.json"), "utf8"));
  const written = JSON.parse(await readFile(path.join(ws, "content", "proof.json"), "utf8"));
  assert.deepEqual(written, { ...preset, slug: "proof", locale: written.locale });

  // No placeholders and no errors. A preset may print an unsourced figure of its own
  // (LM-W003); nothing else may remain.
  const checked = await runVx(["lm", "check", "content/proof.json"], { cwd: ws });
  assert.equal(checked.exitCode, 0, JSON.stringify(checked.json.diagnostics));
  assert.deepEqual(checked.json.diagnostics.filter((d) => d.severity === "error"), []);
  assert.deepEqual(checked.json.diagnostics.filter((d) => d.code === "LM-W005"), [], "a verbatim copy carries no placeholders");
  assert.ok(checked.json.diagnostics.every((d) => d.code === "LM-W003"),
    `only the preset's own LM-W003 may remain: ${checked.json.diagnostics.map((d) => d.code).join(", ")}`);

  const built = await runVx(["lm", "build", "proof"], { cwd: ws });
  assert.equal(built.exitCode, 0, JSON.stringify(built.json.diagnostics));

  // Bare --from-preset takes the default preset; --preset and --from-preset together is a usage error.
  const bare = await runVx(["lm", "new", "proof-default", "--from-preset"], { cwd: ws });
  assert.equal(bare.exitCode, 0, JSON.stringify(bare.json));
  assert.equal(bare.json.verbatim, true);
  const both = await runVx(["lm", "new", "proof-both", "--preset", "field-guide", "--from-preset"], { cwd: ws });
  assert.equal(both.exitCode, 2);
});
