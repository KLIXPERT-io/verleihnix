// Regressions for three defects in the build orchestrator: a usage error that was silently
// resolved in favour of --all, a workspace default that outranked the document's own locale,
// and cross-document de-duplication of diagnostics.
//
// The locale cases go through a real child process but never render: an unsupported locale is
// refused by child.mjs before it imports the template entry, and the refusal names the locale
// that was actually requested — which is exactly the value under test.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { buildMagnets, buildOne, selectFiles } from "../../src/build/index.mjs";
import { UsageError } from "../../src/core/errors.mjs";

const REPO = fileURLToPath(new URL("../..", import.meta.url));

const PACKAGE_FILE = (() => {
  const dir = path.join(REPO, "dist");
  const name = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".lm")).sort().pop() : null;
  return name ? path.join(dir, name) : null;
})();

/** A reporter that keeps what it was told, so the --locale notice can be asserted. */
function recorder() {
  const lines = [];
  return {
    lines,
    isJson: false,
    isVerbose: false,
    isQuiet: false,
    colour: new Proxy({}, { get: () => (s) => String(s) }),
    step() {},
    info(line) { lines.push(String(line)); },
    warn(line) { lines.push(String(line)); },
    error(line) { lines.push(String(line)); },
    table() {},
    diagnostics() {},
  };
}

async function sandbox(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "vx-fix-buildindex-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "content"), { recursive: true });
  return dir;
}

const workspaceAt = (dir) => ({ dirs: { contentDir: path.join(dir, "content"), outDir: path.join(dir, "out") } });

const write = (dir, slug, spec) => {
  const file = path.join(dir, "content", `${slug}.json`);
  fs.writeFileSync(file, JSON.stringify(spec));
  return file;
};

// --- Finding 19 -------------------------------------------------------------

test("a slug together with --all is a usage error naming both, not a silent --all", async (t) => {
  const dir = await sandbox(t);
  write(dir, "one", { locale: "en" });
  write(dir, "two", { locale: "en" });
  const ws = workspaceAt(dir);

  assert.throws(
    () => selectFiles(ws, ["one"], { all: true, cwd: dir }),
    (error) => {
      assert.ok(error instanceof UsageError, `expected UsageError, got ${error.constructor.name}`);
      assert.equal(error.exitCode, 2);
      assert.match(error.message, /--all/);
      assert.match(error.message, /"one"/);
      return true;
    },
  );

  // Each on its own still selects what it always did.
  assert.deepEqual(selectFiles(ws, ["one"], { all: false, cwd: dir }).map((f) => path.basename(f)), ["one.json"]);
  assert.deepEqual(selectFiles(ws, [], { all: true, cwd: dir }).map((f) => path.basename(f)), ["one.json", "two.json"]);
});

// --- Finding 22 -------------------------------------------------------------

test("the data file's locale beats the workspace default; --locale beats both and says so",
  { timeout: 120_000, skip: PACKAGE_FILE ? false : "no packed template in dist/" }, async (t) => {
    const dir = await sandbox(t);
    const outDir = path.join(dir, "out");

    const askedFor = async (spec, options) => {
      const file = path.join(dir, `${Math.random().toString(16).slice(2)}.json`);
      await writeFile(file, JSON.stringify(spec));
      const reporter = recorder();
      const result = await buildOne(file, { packageFile: PACKAGE_FILE, outDir, options, reporter })
        .catch((error) => ({ diagnostics: [{ code: error.code, message: error.message }] }));
      const refusal = result.diagnostics.find((d) => d.code === "LM-E202");
      assert.ok(refusal, `expected LM-E202, got ${JSON.stringify(result.diagnostics)}`);
      return { message: refusal.message, lines: reporter.lines };
    };

    const declared = await askedFor({ locale: "zz-declared" }, { locale: null, defaultLocale: "en" });
    assert.match(declared.message, /zz-declared/, "the data file's own locale must reach the child");

    const fallback = await askedFor({}, { locale: null, defaultLocale: "zz-default" });
    assert.match(fallback.message, /zz-default/, "a file that declares nothing takes the workspace default");

    const override = await askedFor({ locale: "de" }, { locale: "zz-explicit", defaultLocale: "en" });
    assert.match(override.message, /zz-explicit/, "an explicit --locale outranks the data file");
    assert.ok(
      override.lines.some((line) => line.includes("zz-explicit") && line.includes("de")),
      `an override of the file's locale must be reported, got ${JSON.stringify(override.lines)}`,
    );
  });

// --- Finding 6 --------------------------------------------------------------

test("the same finding in two magnets is reported twice, each naming its magnet",
  { timeout: 120_000, skip: PACKAGE_FILE ? false : "no packed template in dist/" }, async (t) => {
    const dir = await sandbox(t);
    // Identical content, different file names: one finding each, same code, same pointer.
    const files = ["first", "second"].map((slug) => write(dir, slug, { locale: "zz-nonsense" }));

    const outcome = await buildMagnets(files, {
      packageFile: PACKAGE_FILE,
      outDir: path.join(dir, "out"),
      check: false,
      jobs: 2,
    });

    const refusals = outcome.diagnostics.filter((d) => d.code === "LM-E202");
    assert.equal(refusals.length, 2,
      `one per document, never collapsed across documents (failed: ${JSON.stringify(outcome.failed)})`);
    assert.deepEqual(refusals.map((d) => d.meta?.slug).sort(), ["first", "second"]);
    assert.deepEqual(refusals.map((d) => d.path), ["/locale", "/locale"], "the pointer is unchanged");
    for (const slug of ["first", "second"]) {
      assert.ok(
        refusals.some((d) => d.message.startsWith(`${slug}: `)),
        `the merged list must say which magnet: ${refusals.map((d) => d.message).join(" | ")}`,
      );
    }
  });

test("one magnet's findings are still de-duplicated within that magnet, and left unprefixed",
  { timeout: 120_000, skip: PACKAGE_FILE ? false : "no packed template in dist/" }, async (t) => {
    const dir = await sandbox(t);
    const file = write(dir, "solo", { locale: "zz-nonsense" });

    const outcome = await buildMagnets([file, file], {
      packageFile: PACKAGE_FILE,
      outDir: path.join(dir, "out"),
      check: false,
    });

    const refusals = outcome.diagnostics.filter((d) => d.code === "LM-E202");
    assert.equal(refusals.length, 1, "the same file named twice is one document");
    assert.ok(!refusals[0].message.startsWith("solo: "), "a single-magnet run keeps its wording");
    assert.equal(refusals[0].meta?.slug, "solo");
  });
