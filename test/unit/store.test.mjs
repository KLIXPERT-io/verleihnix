// src/store/store.mjs: the rules templates and brands share — where the shared folder is, which
// package a name picks, what a package says about itself, and what may be written into the folder.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CATALOGUE } from "../../src/core/diagnostics.mjs";
import { readArchive, writeArchive } from "../../src/pkg/archive.mjs";
import { KINDS, copyToStore, describeManifest, kindOfFile, pickStoreFirst, refOf, scanFiles, storeDir, storeRoot } from "../../src/store/store.mjs";

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vx-store-unit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const archive = (manifest) => writeArchive([{ path: "manifest.json", data: new TextEncoder().encode(JSON.stringify(manifest)) }], { deterministic: true });

function pack(dir, filename, manifest) {
  const raw = archive(manifest);
  const file = path.join(dir, filename);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, raw);
  return { file, manifest, raw };
}

test("one shared folder: VX_STORE_DIR, else XDG_DATA_HOME, else ~/.local/share; both kinds inside it", () => {
  assert.equal(storeRoot({ VX_STORE_DIR: "/srv/vx" }), "/srv/vx");
  assert.equal(storeRoot({ XDG_DATA_HOME: "/data" }), path.join("/data", "verleihnix"));
  assert.equal(storeRoot({}), path.join(os.homedir(), ".local", "share", "verleihnix"));
  assert.equal(storeDir("template", { VX_STORE_DIR: "/srv/vx" }), path.join("/srv/vx", "templates"));
  assert.equal(storeDir("brand", { VX_STORE_DIR: "/srv/vx" }), path.join("/srv/vx", "brands"));
  assert.equal(storeDir("brand", { VX_STORE_DIR: "/srv/vx", VX_BRAND_HOME: "/old/brands" }), "/old/brands", "the 0.1.0 variable still moves brands");
});

test("file names carry the kind; a reference pins the major", () => {
  assert.equal(kindOfFile("dist/acme-guide-1.0.0.lm"), "template");
  assert.equal(kindOfFile("acme-1.0.0.BRAND"), "brand");
  assert.equal(kindOfFile("acme.zip"), null);
  assert.equal(refOf({ name: "acme/guide", version: "2.3.4" }), "acme/guide@^2");
});

test("scanFiles reads the version off the file name and never opens a file", (t) => {
  const dir = scratch(t);
  for (const name of ["acme-2-guide-1.0.0-beta.1.lm", "odd.lm", "acme-1.0.0.brand"]) fs.writeFileSync(path.join(dir, name), "not a zip");
  const found = scanFiles("template", [{ dir, origin: "store" }, { dir: path.join(dir, "missing"), origin: "nearby" }]);
  assert.deepEqual(found.map((f) => [f.prefix, f.version]), [["acme-2-guide", "1.0.0-beta.1"], [null, null]]);
});

test("the shared folder wins, and what it passed over is named", (t) => {
  const dir = scratch(t);
  const at = (where, version, extra = {}) => ({ ...pack(path.join(dir, where), `acme-guide-${version}.lm`, { lm: 1, name: "acme/guide", version, ...extra }), version, origin: where === "store" ? "store" : "workspace" });

  const stored = at("store", "1.1.0");
  const older = at("store", "1.0.0");
  const newer = at("near", "1.2.0");
  assert.deepEqual(pickStoreFirst([older, stored, newer]), { best: stored, shadowed: { file: newer.file, version: "1.2.0", reason: "newer" } });

  const same = at("near", "1.1.0");
  assert.deepEqual(pickStoreFirst([stored, same]), { best: stored, shadowed: null }, "the same contents are not worth a word");
  const edited = at("edited", "1.1.0", { description: "edited" });
  assert.equal(pickStoreFirst([stored, edited]).shadowed.reason, "differs");
  assert.equal(pickStoreFirst([stored, at("near", "0.9.0")]).shadowed, null, "an older nearby one neither");

  assert.equal(pickStoreFirst([newer, same]).best, newer, "with nothing stored the highest nearby version wins");
  assert.equal(pickStoreFirst([same, edited]).best, same, "and at equal versions the nearer one");
  assert.deepEqual(pickStoreFirst([]), { best: null, shadowed: null });
  for (const kind of Object.values(KINDS)) assert.equal(CATALOGUE[kind.shadowCode]?.severity, "warning");
});

test("a package describes itself; prompts a scaffold left do not count", () => {
  const full = describeManifest("template", { name: "acme/guide", displayName: "Acme guides", customer: "Acme GmbH", purpose: "Short guides.", description: "Dark cover.", locales: [{ code: "en" }] });
  assert.deepEqual(full, { title: "Acme guides", customer: "Acme GmbH", purpose: "Short guides.", description: "Dark cover.", locales: ["en"], missing: [] });

  const bare = describeManifest("template", { name: "acme/guide", purpose: "TODO: when to pick it" });
  assert.equal(bare.title, "acme/guide");
  assert.equal(bare.customer, "acme", "the name says who it is for");
  assert.deepEqual(bare.missing, ["purpose", "description"]);

  const brand = describeManifest("brand", { name: "acme", displayName: "Acme", identity: { name: "Acme GmbH" }, purpose: "[When to pick it.]", description: "[Who.]" });
  assert.equal(brand.customer, "Acme GmbH");
  assert.deepEqual(brand.missing, ["purpose", "description"]);
});

test("copyToStore: stored, unchanged, replaced", (t) => {
  const dir = scratch(t);
  const env = { VX_STORE_DIR: path.join(dir, "shared") };
  const one = pack(dir, "anything.lm", { lm: 1, name: "acme/guide", version: "1.0.0" });
  const first = copyToStore({ kind: "template", ...one, env });
  assert.deepEqual(first, { file: path.join(dir, "shared", "templates", "acme-guide-1.0.0.lm"), name: "acme/guide", version: "1.0.0", status: "stored" });
  assert.equal(copyToStore({ kind: "template", ...one, env }).status, "unchanged");
  const two = pack(dir, "again.lm", { lm: 1, name: "acme/guide", version: "1.0.0", description: "edited" });
  assert.equal(copyToStore({ kind: "template", ...two, env }).status, "replaced");
  assert.deepEqual(fs.readdirSync(path.dirname(first.file)), ["acme-guide-1.0.0.lm"], "no temporary file stays behind");
});

test("copyToStore: a manifest cannot choose a path, and one customer's template cannot replace another's", (t) => {
  const dir = scratch(t);
  const env = { VX_STORE_DIR: path.join(dir, "shared") };
  for (const [kind, name, version] of [["brand", "../../evil", "1.0.0"], ["template", "acme/../../evil", "1.0.0"], ["brand", "acme", "1.0.0/../../../evil"], ["template", "acme", "1.0.0"]]) {
    const bad = pack(dir, "bad.pkg", { name, version });
    assert.throws(() => copyToStore({ kind, ...bad, env }), /not a (brand|template) name and a version/, `${name} ${version}`);
  }
  assert.equal(fs.existsSync(path.join(dir, "shared")), false, "nothing was written");

  // Both turn into acme-health-guide-1.0.0.lm.
  const mine = pack(dir, "a.lm", { lm: 1, name: "acme/health-guide", version: "1.0.0" });
  const theirs = pack(dir, "b.lm", { lm: 1, name: "acme-health/guide", version: "1.0.0" });
  const { file } = copyToStore({ kind: "template", ...mine, env });
  assert.throws(() => copyToStore({ kind: "template", ...theirs, env }), /it is acme\/health-guide, not acme-health\/guide/);
  const kept = JSON.parse(new TextDecoder().decode(readArchive(new Uint8Array(fs.readFileSync(file))).get("manifest.json")));
  assert.equal(kept.name, "acme/health-guide");
});
