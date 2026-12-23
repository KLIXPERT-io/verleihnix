// The shared folder through the CLI, from an empty machine to a magnet: a template and a brand are
// stored, listed with what they are for, and used by name from a folder that has neither. The
// folder is a temporary one (VX_STORE_DIR), so the machine's own is never read or written.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const VX = path.join(fileURLToPath(new URL("../..", import.meta.url)), "bin", "vx.mjs");

let tmp;
let env;
let source;

async function runVx(args, { cwd = tmp } = {}) {
  let out;
  try {
    out = { exitCode: 0, ...(await execFileAsync(process.execPath, [VX, ...args, "--json"], { cwd, env, timeout: 240_000, maxBuffer: 64 * 1024 * 1024 })) };
  } catch (err) {
    if (typeof err.code !== "number") throw err;
    out = { exitCode: err.code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
  return { exitCode: out.exitCode, json: JSON.parse(out.stdout), stderr: out.stderr };
}

const codes = (json) => json.diagnostics.map((d) => d.code);

async function folder(name) {
  const dir = path.join(tmp, name);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function editJson(file, change) {
  const value = JSON.parse(await readFile(file, "utf8"));
  change(value);
  await writeFile(file, JSON.stringify(value, null, 2));
}

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "vx-it-store-"));
  env = { ...process.env, VX_STORE_DIR: path.join(tmp, "shared"), NO_COLOR: "1" };
  delete env.VX_BRAND_HOME;
  await runVx(["lm", "template", "new", "acme/guide"]);
  await runVx(["brand", "new", "acme"]);
  source = path.join(tmp, "templates", "acme", "guide");
});

after(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

test("vx store packs and stores the directory it runs in, and says what is missing to choose by", async () => {
  const first = await runVx(["store"], { cwd: source });
  assert.equal(first.exitCode, 0, first.stderr);
  const [stored] = first.json.stored;
  assert.equal(stored.status, "stored");
  assert.equal(stored.file, path.join(tmp, "shared", "templates", "acme-guide-1.0.0.lm"));
  assert.deepEqual(stored.missing, ["purpose"], "the scaffold's TODO is not a purpose");
  assert.equal(existsSync(path.join(source, "dist")), false, "nothing is left beside the source");

  await editJson(path.join(source, "template.json"), (m) => {
    m.purpose = "Six-page checklists for plant managers.";
  });
  const second = await runVx(["store", "templates/acme/guide"]);
  assert.equal(second.json.stored[0].status, "replaced");
  assert.deepEqual(second.json.stored[0].missing, []);
  assert.equal((await runVx(["store", "templates/acme/guide"])).json.stored[0].status, "unchanged", "the pack is deterministic");
});

test("a brand goes the same way, by file or by source, into the same folder", async () => {
  const packed = await runVx(["brand", "pack", "brands/acme", "--store", "--deterministic"]);
  assert.equal(packed.exitCode, 0, packed.stderr);
  assert.equal(packed.json.installed.file, path.join(tmp, "shared", "brands", "acme-0.1.0.brand"));
  const again = await runVx(["store", packed.json.file]);
  assert.equal(again.json.stored[0].kind, "brand");
  assert.equal(again.json.stored[0].status, "unchanged");
  await rm(path.join(tmp, "dist"), { recursive: true, force: true });
});

test("vx list shows both kinds with title, customer and purpose, and searches them", async () => {
  const { json } = await runVx(["list"], { cwd: await folder("anywhere") });
  assert.equal(json.store, path.join(tmp, "shared"));
  assert.deepEqual(json.packages.map((p) => [p.kind, p.name, p.version, p.stored]), [["template", "acme/guide", "1.0.0", true], ["brand", "acme", "0.1.0", true]]);
  const [template] = json.packages;
  assert.equal(template.title, "Acme — Guide");
  assert.equal(template.customer, "Acme");
  assert.equal(template.purpose, "Six-page checklists for plant managers.");
  assert.equal(template.ref, "acme/guide@^1");

  assert.deepEqual((await runVx(["list", "plant acme"])).json.packages.map((p) => p.name), ["acme/guide"]);
  assert.deepEqual((await runVx(["list", "--kind", "brand"])).json.packages.map((p) => p.kind), ["brand"]);
  assert.deepEqual((await runVx(["list", "nobody"])).json.packages, []);
});

test("vx lm new --template starts a magnet in an empty folder, from the shared folder alone", { timeout: 120_000 }, async () => {
  const dir = await folder("fresh");
  const made = await runVx(["lm", "new", "first", "--from-preset", "--template", "acme/guide"], { cwd: dir });
  assert.equal(made.exitCode, 0, made.stderr);
  assert.deepEqual(made.json.workspace, { root: dir, created: true });
  const config = JSON.parse(await readFile(path.join(dir, "vx.config.json"), "utf8"));
  assert.equal(config.lm.template, "acme/guide@^1");
  assert.equal(config.lm.packagesDir, undefined, "the shared folder is not written into the workspace");

  const built = await runVx(["lm", "build", "--all"], { cwd: dir });
  assert.equal(built.exitCode, 0, built.stderr);
  assert.ok(existsSync(path.join(dir, "out", "first.pdf")));

  const second = await runVx(["lm", "new", "second", "--template", "acme/guide"], { cwd: path.join(dir, "content") });
  assert.deepEqual(second.json.workspace, { root: dir, created: false }, "inside the workspace the same name just agrees");
  const listed = await runVx(["lm", "list"], { cwd: dir });
  assert.equal(listed.json.template.origin, "store");
  assert.equal(listed.json.template.purpose, "Six-page checklists for plant managers.");
});

test("a bad slug or an unknown template leaves the folder as it was", async () => {
  const dir = await folder("untouched");
  assert.equal((await runVx(["lm", "new", "Not A Slug", "--template", "acme/guide"], { cwd: dir })).exitCode, 2);
  const unknown = await runVx(["lm", "new", "ok", "--template", "acme/nope"], { cwd: dir });
  assert.equal(unknown.exitCode, 2);
  assert.match(unknown.json.error.message, /shared folder/);
  assert.match(unknown.json.error.message, /acme\/guide@1\.0\.0/, "the message says what there is instead");
  assert.deepEqual(await readdir(dir), []);
});

test("the shared folder comes first: a newer pack beside the workspace is reported, then stored", { timeout: 120_000 }, async () => {
  const dir = path.join(tmp, "fresh");
  await editJson(path.join(source, "template.json"), (m) => {
    m.version = "1.1.0";
  });
  const packed = await runVx(["lm", "pack", source, "--skip-presets", "--out", path.join(dir, "dist")]);
  assert.equal(packed.json.stored, null, "pack alone stores nothing");

  const listed = await runVx(["lm", "list"], { cwd: dir });
  assert.equal(listed.json.template.version, "1.0.0");
  assert.deepEqual(codes(listed.json), ["LM-W020"]);
  assert.equal(listed.json.diagnostics[0].path, packed.json.file);
  const built = await runVx(["lm", "build", "first"], { cwd: dir });
  assert.equal(built.exitCode, 0, "a warning, not a failure");
  assert.ok(codes(built.json).includes("LM-W020"));
  assert.ok(codes((await runVx(["lm", "check", "first"], { cwd: dir })).json).includes("LM-W020"));

  const nearby = (await runVx(["list"], { cwd: dir })).json.packages.filter((p) => !p.stored);
  assert.deepEqual(nearby.map((p) => p.version), ["1.1.0"], "vx list offers it for storing");

  await runVx(["store", packed.json.file]);
  const after = await runVx(["lm", "list"], { cwd: dir });
  assert.equal(after.json.template.version, "1.1.0");
  assert.deepEqual(after.json.diagnostics, []);
});

test("init: a file that is named is the file that is used, whatever the shared folder holds", async () => {
  await editJson(path.join(source, "template.json"), (m) => {
    m.version = "1.2.0";
  });
  const packed = await runVx(["lm", "pack", source, "--skip-presets", "--out", "elsewhere"]);
  const dir = await folder("pinned");
  const made = await runVx(["lm", "init", "--template", packed.json.file], { cwd: dir });
  assert.equal(made.exitCode, 0, made.stderr);
  const listed = await runVx(["lm", "list"], { cwd: dir });
  assert.equal(listed.json.template.version, "1.2.0");
  assert.equal(listed.json.template.origin, "path");
});

test("vx store holds a source to the version already shared", async () => {
  // One label key fewer is a breaking change for a template, one theme fewer for a brand; neither
  // is a major bump. Nothing older sits in a dist/, so only the shared folder can say so.
  await editJson(path.join(source, "template.json"), (m) => {
    m.version = "1.3.0";
  });
  await editJson(path.join(source, "schema", "content.schema.json"), (s) => {
    s.$defs.blocks.p.required = [...(s.$defs.blocks.p.required ?? []), "id"];
    s.$defs.blocks.p.properties.id = { type: "string", description: "An anchor." };
  });
  await editJson(path.join(source, "presets", "starter.json"), (spec) => {
    for (const page of spec.pages) for (const block of page.blocks ?? []) if (block.type === "p") block.id = "a";
  });
  const template = await runVx(["store", source]);
  assert.equal(template.exitCode, 1);
  assert.ok(codes(template.json).includes("LM-E105"), JSON.stringify(template.json.diagnostics));
  assert.deepEqual(template.json.failed, [source]);
  assert.equal(existsSync(path.join(tmp, "shared", "templates", "acme-guide-1.3.0.lm")), false);

  const brand = path.join(tmp, "brands", "acme");
  await editJson(path.join(brand, "brand.json"), (b) => {
    b.version = "0.1.1";
  });
  await editJson(path.join(brand, "tokens.json"), (t) => {
    delete t.theme.dark;
  });
  const refused = await runVx(["store", brand]);
  assert.equal(refused.exitCode, 1);
  assert.ok(codes(refused.json).includes("BR-E009"), JSON.stringify(refused.json.diagnostics));
  assert.equal((await runVx(["store", brand, "--allow-breaking"])).json.stored[0].version, "0.1.1");
});

test("brands: the shared folder comes first too, and a newer one nearby is BR-W009", async () => {
  const dir = await folder("site");
  const brand = path.join(tmp, "brands", "acme");
  await editJson(path.join(brand, "brand.json"), (b) => {
    b.version = "0.2.0";
  });
  const packed = await runVx(["brand", "pack", brand, "--out", path.join(dir, "dist")]);
  const shared = await runVx(["brand", "inspect", "acme"], { cwd: dir });
  assert.equal(shared.json.origin, "store");
  assert.equal(shared.json.brand.version, "0.1.1");
  assert.deepEqual(codes(shared.json), ["BR-W009"]);
  assert.equal(shared.json.diagnostics[0].path, packed.json.file);

  // A range the shared folder cannot answer falls through to the nearby one, without a word.
  const nearby = await runVx(["brand", "inspect", "acme@0.2.0"], { cwd: dir });
  assert.equal(nearby.json.origin, "dist");
  assert.deepEqual(nearby.json.diagnostics, []);
});

test("vx store refuses what is not a template or a brand, and names the packages it sees", async () => {
  const dir = path.join(tmp, "elsewhere");
  const nothing = await runVx(["store"], { cwd: dir });
  assert.equal(nothing.exitCode, 2);
  assert.match(nothing.json.error.hint, /acme-guide-1\.2\.0\.lm/);
  await writeFile(path.join(dir, "notes.txt"), "no");
  assert.equal((await runVx(["store", "notes.txt"], { cwd: dir })).exitCode, 2);
  assert.equal((await runVx(["store", "gone.lm"], { cwd: dir })).exitCode, 2);
  await writeFile(path.join(dir, "broken.lm"), "not a zip");
  const broken = await runVx(["store", "broken.lm"], { cwd: dir });
  assert.equal(broken.exitCode, 1);
  assert.equal(broken.json.error.code, "LM-E101");
});
