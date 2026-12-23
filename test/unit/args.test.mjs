// One declarative parser stands between an agent's command line and every build, so the
// shapes it must accept — and the shapes it must refuse — are pinned here.
import test from "node:test";
import assert from "node:assert/strict";

import { camel, closest, editDistance, parseArgs } from "../../src/cli/args.mjs";
import { UsageError } from "../../src/core/errors.mjs";

const FLAGS = {
  json: { type: "boolean", describe: "machine-readable output" },
  verbose: { type: "boolean", short: "v", describe: "step output" },
  quiet: { type: "boolean", short: "q", describe: "errors only" },
  color: { type: "boolean", default: true, describe: "colourise the output" },
  out: { type: "string", short: "o", placeholder: "<dir>", describe: "output directory" },
  pages: { type: "list", describe: "page numbers" },
  jobs: { type: "number", default: 1, describe: "concurrent children" },
  renderer: { type: "string", choices: ["pdftoppm", "pdfjs"], describe: "raster backend" },
};

const parse = (argv, extra = {}) =>
  parseArgs(argv, { flags: FLAGS, positionals: [], allowRest: false, command: "lm build", ...extra });

const usageError = (fn) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof UsageError, `expected a UsageError, got ${err?.constructor?.name}`);
    assert.equal(err.exitCode, 2);
    return err;
  }
  assert.fail("expected a UsageError");
};

test("--flag=value and --flag value both work", () => {
  assert.equal(parse(["--out=dist"]).values.out, "dist");
  assert.equal(parse(["--out", "dist"]).values.out, "dist");
  // An empty inline value is still a value.
  assert.equal(parse(["--out="]).values.out, "");
  // A value that looks like a flag needs the inline form.
  assert.equal(parse(["--out=--weird"]).values.out, "--weird");
  usageError(() => parse(["--out", "--json"]));
  usageError(() => parse(["--out"]));
});

test("clustered short flags expand, and the last may take the value", () => {
  const clustered = parse(["-vq"]).values;
  assert.equal(clustered.verbose, true);
  assert.equal(clustered.quiet, true);

  assert.equal(parse(["-o", "dist"]).values.out, "dist");
  assert.equal(parse(["-odist"]).values.out, "dist");
  assert.equal(parse(["-vodist"]).values.out, "dist");
  assert.equal(parse(["-vodist"]).values.verbose, true);

  const err = usageError(() => parse(["-vz"]));
  assert.match(err.message, /unknown flag -z/);
});

test("-- ends flag parsing", () => {
  const withRest = parseArgs(["--json", "--", "--not-a-flag", "-x"], {
    flags: FLAGS,
    positionals: [{ name: "slug", describe: "the data file" }],
    allowRest: true,
    command: "lm build",
  });
  assert.equal(withRest.values.json, true);
  assert.deepEqual(withRest.positionals, []);
  assert.deepEqual(withRest.rest, ["--not-a-flag", "-x"]);

  // Without allowRest the tail becomes positional, not an unknown-flag error.
  const asPositionals = parseArgs(["--", "--json"], {
    flags: FLAGS,
    positionals: [{ name: "slug", describe: "the data file" }],
    command: "lm build",
  });
  assert.deepEqual(asPositionals.positionals, ["--json"]);
  assert.equal(asPositionals.values.json, undefined);
});

test("list flags accumulate across repeats and split on commas", () => {
  assert.deepEqual(parse(["--pages", "1,4,16"]).values.pages, ["1", "4", "16"]);
  assert.deepEqual(parse(["--pages", "1", "--pages", "4"]).values.pages, ["1", "4"]);
  assert.deepEqual(parse(["--pages=1, 4", "--pages", "16,"]).values.pages, ["1", "4", "16"]);
  // Absent means absent, not an empty list the caller has to distinguish.
  assert.equal(parse([]).values.pages, undefined);
});

test("number flags coerce, and refuse what is not a number", () => {
  assert.equal(parse([]).values.jobs, 1, "the declared default survives");
  assert.equal(parse(["--jobs", "4"]).values.jobs, 4);
  assert.equal(parse(["--jobs=4"]).values.jobs, 4);
  assert.equal(parse(["--jobs", "2.5"]).values.jobs, 2.5);
  assert.equal(parse(["--jobs", "-3"]).values.jobs, -3, "a negative number is a value, not a flag");

  const err = usageError(() => parse(["--jobs", "many"]));
  assert.match(err.message, /--jobs expects a number, got "many"/);
  assert.match(err.hint, /Pass a number/);
  usageError(() => parse(["--jobs="]));
});

test("booleans are negatable, and the last form wins", () => {
  assert.equal(parse([]).values.color, true, "the declared default survives");
  assert.equal(parse(["--no-color"]).values.color, false);
  assert.equal(parse(["--color"]).values.color, true);
  assert.equal(parse(["--no-color", "--color"]).values.color, true);
  assert.equal(parse(["--color=false"]).values.color, false);
  assert.equal(parse(["--no-color=false"]).values.color, true, "--no-X=false double-negates");
  usageError(() => parse(["--color=maybe"]));
  // A non-boolean flag has no --no- form.
  usageError(() => parse(["--no-out", "dist"]));
});

test("choices are policed, and a near miss is named", () => {
  assert.equal(parse(["--renderer", "pdfjs"]).values.renderer, "pdfjs");
  const err = usageError(() => parse(["--renderer", "pdftopm"]));
  assert.match(err.message, /--renderer does not accept "pdftopm"/);
  assert.match(err.hint, /Did you mean --renderer pdftoppm\?/);
});

test("an unknown flag suggests the nearest known one", () => {
  const near = usageError(() => parse(["--verbsoe"]));
  assert.match(near.message, /unknown flag --verbsoe/);
  assert.match(near.hint, /Did you mean --verbose\?/);
  assert.match(near.hint, /lm build --help/);

  // Nothing near enough is worse than a wrong guess, so no suggestion is offered.
  const far = usageError(() => parse(["--zzzzzzzz"]));
  assert.doesNotMatch(far.hint, /Did you mean/);
});

test("a missing required positional is a usage error naming the argument", () => {
  const positionals = [{ name: "file", required: true, placeholder: "<file.lm>", describe: "the package to inspect" }];
  const err = usageError(() =>
    parseArgs([], { flags: FLAGS, positionals, command: "lm inspect", usage: "vx lm inspect <file.lm>" }),
  );
  assert.match(err.message, /vx lm inspect needs <file\.lm>/);
  assert.match(err.hint, /The package to inspect\./);
  assert.match(err.hint, /Usage: vx lm inspect <file\.lm>/);

  const ok = parseArgs(["pkg.lm"], { flags: FLAGS, positionals, command: "lm inspect" });
  assert.deepEqual(ok.positionals, ["pkg.lm"]);

  // One positional too many is a usage error too.
  usageError(() => parseArgs(["a", "b"], { flags: FLAGS, positionals, command: "lm inspect" }));
});

test("flag names reach the handler in both spellings", () => {
  const { values } = parseArgs(["--skip-presets", "--out-dir", "dist"], {
    flags: {
      "skip-presets": { type: "boolean", describe: "skip presets" },
      "out-dir": { type: "string", describe: "output directory" },
    },
  });
  assert.equal(values["skip-presets"], true);
  assert.equal(values.skipPresets, true);
  assert.equal(values["out-dir"], "dist");
  assert.equal(values.outDir, "dist");
  assert.equal(camel("skip-presets"), "skipPresets");
  assert.equal(camel("json"), "json");
});

test("the suggestion helpers behave", () => {
  assert.equal(editDistance("build", "build"), 0);
  assert.equal(editDistance("build", "biuld"), 2);
  assert.equal(editDistance("", "check"), 5);
  assert.equal(closest("chek", ["check", "build", "pack"]), "check");
  assert.equal(closest("xyzzy", ["check", "build", "pack"]), null);
});
