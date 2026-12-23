// The single binary, end to end, from a directory where no Node is reachable: the PATH holds
// nothing but the poppler tools vx shells out to. Opt-in (`npm run test:binary`) and never part of
// `npm test`, because it builds a 125 MB executable first; set VX_BINARY=<path> to test an
// existing one instead.
//
// One cache, one workspace, one pass: unpack on first use, start warm, doctor, check and pack the
// real template (which builds its presets in render children — the binary re-entering itself),
// then init, new, check, build with --verify, preview, explain and skill. Every --json stdout must
// parse as exactly one document. Two cold starts racing for an empty cache must both succeed.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
const TEMPLATE = path.join(REPO, "templates", "acme", "guide");

/** What vx itself runs from PATH. Node is deliberately not among them. */
const TOOLS = ["pdftoppm", "pdfinfo"];

const MARKER = ".vx-ok";

let binary;
let tmp;
let env;
let workspace;
let hasPdftoppm = false;

function which(name) {
  for (const dir of String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {
      // not here
    }
  }
  return null;
}

function buildBinary() {
  const result = spawnSync(process.execPath, [path.join(REPO, "scripts", "build-binary.mjs")], {
    cwd: REPO,
    stdio: ["ignore", 2, 2],
  });
  assert.equal(result.status, 0, "scripts/build-binary.mjs failed; its output is above");
  return path.join(REPO, "dist", "bin", `vx-${PKG.version}-${process.platform}-${process.arch}`);
}

function vx(args, { cwd = tmp, cache = env.VX_CACHE_DIR } = {}) {
  const started = performance.now();
  const result = spawnSync(binary, args, {
    cwd,
    env: { ...env, VX_CACHE_DIR: cache },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 600_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, ms: Math.round(performance.now() - started) };
}

function vxAsync(args, { cwd = tmp, cache = env.VX_CACHE_DIR } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env: { ...env, VX_CACHE_DIR: cache } });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });
}

/** The --json contract: stdout is one JSON document and nothing else. JSON.parse enforces it. */
function oneDocument(result, label) {
  assert.notEqual(result.stdout.trim(), "", `${label}: nothing on stdout\n${result.stderr}`);
  try {
    return JSON.parse(result.stdout);
  } catch (cause) {
    assert.fail(`${label}: stdout is not exactly one JSON document (${cause.message}):\n${result.stdout.slice(0, 2000)}`);
  }
}

function succeeded(result, label) {
  assert.equal(result.status, 0, `${label} exited ${result.status}\nstderr:\n${result.stderr}\nstdout:\n${result.stdout.slice(0, 2000)}`);
}

/** The cache holds exactly one version directory and nothing half-made beside it. */
function onlyTree(cache) {
  const names = fs.readdirSync(cache);
  assert.equal(names.length, 1, `expected one unpacked version in ${cache}, found ${JSON.stringify(names)}`);
  assert.match(names[0], new RegExp(`^${PKG.version.replace(/\./g, "\\.")}-[0-9a-f]{12}$`));
  const root = path.join(cache, names[0]);
  assert.ok(fs.existsSync(path.join(root, MARKER)), `${root} has no ${MARKER}`);
  return root;
}

function treeBytes(dir) {
  let total = 0;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, item.name);
    total += item.isDirectory() ? treeBytes(abs) : fs.statSync(abs).size;
  }
  return total;
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

before(() => {
  binary = process.env.VX_BINARY ? path.resolve(process.env.VX_BINARY) : buildBinary();
  assert.ok(fs.existsSync(binary), `no binary at ${binary}`);

  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vx-binary-")));
  const bin = path.join(tmp, "path");
  fs.mkdirSync(bin);
  for (const tool of TOOLS) {
    const found = which(tool);
    if (found) fs.symlinkSync(found, path.join(bin, tool));
  }
  hasPdftoppm = fs.existsSync(path.join(bin, "pdftoppm"));

  env = {
    PATH: bin,
    HOME: path.join(tmp, "home"),
    TMPDIR: path.join(tmp, "tmp"),
    VX_CACHE_DIR: path.join(tmp, "cache"),
    LANG: "C.UTF-8",
    NO_COLOR: "1",
  };
  fs.mkdirSync(env.HOME);
  fs.mkdirSync(env.TMPDIR);
  workspace = path.join(tmp, "ws");
  fs.mkdirSync(workspace);
});

after(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test("no node is reachable on the smoke's PATH", () => {
  const probe = spawnSync("node", ["--version"], { env });
  assert.equal(probe.error?.code, "ENOENT", "a node was found; the smoke would not prove the binary needs none");
});

test("the first run unpacks the engine and prints the version", (t) => {
  const result = vx(["--version"]);
  succeeded(result, "vx --version");
  assert.equal(result.stdout, `${PKG.version}\n`);
  const root = onlyTree(env.VX_CACHE_DIR);
  assert.equal(fs.statSync(env.VX_CACHE_DIR).mode & 0o777, 0o700, "the cache directory is private");
  assert.equal(fs.statSync(root).mode & 0o777, 0o700, "the unpacked tree is private");
  t.diagnostic(`binary ${mb(fs.statSync(binary).size)}; unpacked tree ${mb(treeBytes(root))}`);
  t.diagnostic(`cold --version ${result.ms} ms`);
});

test("a warm start does not unpack again", (t) => {
  const root = onlyTree(env.VX_CACHE_DIR);
  const before = fs.statSync(path.join(root, MARKER));
  const result = vx(["--version"]);
  succeeded(result, "vx --version");
  assert.equal(result.stdout, `${PKG.version}\n`);
  const now = fs.statSync(path.join(root, MARKER));
  assert.equal(now.ino, before.ino, "the marker was rewritten");
  assert.equal(now.mtimeMs, before.mtimeMs, "the marker was rewritten");
  assert.equal(onlyTree(env.VX_CACHE_DIR), root);
  t.diagnostic(`warm --version ${result.ms} ms`);
});

test("--version --json prints one document", () => {
  const result = vx(["--version", "--json"]);
  succeeded(result, "vx --version --json");
  assert.equal(oneDocument(result, "--version --json").version, PKG.version);
});

test("doctor --json names the single binary and its cache", () => {
  const result = vx(["doctor", "--json"]);
  succeeded(result, "vx doctor --json");
  const doc = oneDocument(result, "doctor --json");
  const root = onlyTree(env.VX_CACHE_DIR);
  const line = doc.checks.find((check) => check.id === "binary");
  assert.ok(line, `no "binary" check in ${JSON.stringify(doc.checks.map((check) => check.id))}`);
  assert.equal(line.status, "ok");
  assert.ok(line.detail.includes(binary), line.detail);
  assert.ok(line.detail.includes(env.VX_CACHE_DIR), line.detail);
  assert.equal(doc.roots.engine, root, "the engine runs from the unpacked tree");
});

test("a script outside the unpacked tree is never run", () => {
  const witness = path.join(tmp, "ran");
  const script = path.join(tmp, "outside.mjs");
  fs.writeFileSync(script, `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(witness)}, "x");\n`);
  const result = vx([script, "--json"]);
  assert.equal(result.status, 2, `expected a usage error\n${result.stderr}`);
  assert.equal(oneDocument(result, "outside script").ok, false);
  assert.ok(!fs.existsSync(witness), "the binary ran a script from outside its own tree");
});

let packageFile;

test("lm template check passes on the acme guide", () => {
  const result = vx(["lm", "template", "check", TEMPLATE, "--json"]);
  succeeded(result, "vx lm template check");
  assert.equal(oneDocument(result, "template check --json").ok, true);
});

test("lm pack builds the presets in render children and writes the package", (t) => {
  const result = vx(["lm", "pack", TEMPLATE, "--out", path.join(tmp, "dist"), "--json"]);
  succeeded(result, "vx lm pack");
  const doc = oneDocument(result, "pack --json");
  assert.equal(doc.packed, true);
  packageFile = doc.file;
  assert.ok(fs.existsSync(packageFile), `no package at ${packageFile}`);
  t.diagnostic(`lm pack (two preset builds) ${result.ms} ms`);
});

test("lm init, new --from-preset and check work in a fresh workspace", () => {
  const init = vx(["lm", "init", "--template", packageFile, "--json"], { cwd: workspace });
  succeeded(init, "vx lm init");
  oneDocument(init, "init --json");

  const made = vx(["lm", "new", "x", "--from-preset", "framework-guide", "--json"], { cwd: workspace });
  succeeded(made, "vx lm new");
  oneDocument(made, "new --json");
  assert.ok(fs.existsSync(path.join(workspace, "content", "x.json")));

  const checked = vx(["lm", "check", "--json"], { cwd: workspace });
  succeeded(checked, "vx lm check");
  const doc = oneDocument(checked, "check --json");
  assert.ok(doc.diagnostics.every((d) => d.severity !== "error"), JSON.stringify(doc.diagnostics, null, 1));
});

test("lm build --verify renders the ten-page preset", (t) => {
  const result = vx(["lm", "build", "x", "--verify", "--json"], { cwd: workspace });
  succeeded(result, "vx lm build --verify");
  const doc = oneDocument(result, "build --json");
  assert.equal(doc.built.length, 1);
  assert.equal(doc.built[0].pages, 10);
  // The preset's own unsourced durations; warnings, and fine without --strict.
  assert.ok(doc.diagnostics.every((d) => d.severity !== "error"), JSON.stringify(doc.diagnostics, null, 1));
  const pdf = path.resolve(workspace, doc.built[0].pdf);
  assert.ok(fs.statSync(pdf).size > 0, `no PDF at ${pdf}`);
  // pdfjs complains about the canvas the binary leaves out; the engine keeps that to itself.
  assert.doesNotMatch(result.stderr, /napi-rs\/canvas|Cannot polyfill/);
  t.diagnostic(`warm lm build --verify (10 pages) ${result.ms} ms`);
});

test("lm preview --sheet rasterises with poppler", (t) => {
  // The binary carries no pdfjs rasteriser (no @napi-rs/canvas), so preview is poppler's job.
  if (!hasPdftoppm) {
    t.skip("pdftoppm is not installed");
    return;
  }
  const result = vx(["lm", "preview", "x", "--sheet", "--json"], { cwd: workspace });
  succeeded(result, "vx lm preview --sheet");
  const doc = oneDocument(result, "preview --json");
  assert.equal(doc.total, 10);
  assert.ok(fs.statSync(doc.sheet.file).size > 0, "no contact sheet");
  assert.doesNotMatch(result.stderr, /napi-rs\/canvas|Cannot polyfill/);
});

test("lm explain and lm skill --print answer", () => {
  const explained = vx(["lm", "explain", "LM-E004", "--json"]);
  succeeded(explained, "vx lm explain");
  oneDocument(explained, "explain --json");

  const skill = vx(["lm", "skill", "--print"], { cwd: workspace });
  succeeded(skill, "vx lm skill --print");
  assert.match(skill.stdout, /acme/i);
});

test("skills install copies the skills the binary carries into ~/.claude/skills", () => {
  const installed = vx(["skills", "install", "--json"]);
  succeeded(installed, "vx skills install");
  const doc = oneDocument(installed, "skills install --json");
  assert.equal(doc.dir, path.join(env.HOME, ".claude", "skills"));
  assert.deepEqual(doc.skills.map((s) => s.name), ["verleihnix", "verleihnix-brand", "verleihnix-template"]);
  assert.deepEqual(doc.skills.map((s) => s.status), ["installed", "installed", "installed"]);
  for (const s of doc.skills) assert.ok(fs.existsSync(path.join(s.path, "SKILL.md")), s.name);
  succeeded(vx(["skills", "install", "--check", "--json"]), "vx skills install --check");
});

test("two cold starts racing for an empty cache both succeed", async () => {
  const cache = path.join(tmp, "race");
  const runs = await Promise.all([vxAsync(["--version"], { cache }), vxAsync(["doctor", "--json"], { cache })]);
  succeeded(runs[0], "racing vx --version");
  assert.equal(runs[0].stdout, `${PKG.version}\n`);
  succeeded(runs[1], "racing vx doctor --json");
  assert.ok(oneDocument(runs[1], "racing doctor --json").checks.some((check) => check.id === "binary"));
  onlyTree(cache);
});
