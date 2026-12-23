// Package loading (FR-002): `manifest.files` is a checksum *per entry*, so it has to cover the
// archive in both directions, and an extraction cache is only worth as much as the last time its
// contents were checked against that map.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdtemp, mkdir, writeFile, readFile, stat, rm } from "node:fs/promises";

import { writeArchive, sha256 } from "../../src/pkg/archive.mjs";
import { CheckError } from "../../src/core/errors.mjs";

// The cache root is read from os.tmpdir() when load.mjs is evaluated, so the sandbox has to be in
// place before the first import of it.
const SANDBOX = await mkdtemp(path.join(os.tmpdir(), "vx-load-fix-"));
process.env.TMPDIR = SANDBOX;
const { verifyChecksums, loadPackage } = await import("../../src/pkg/load.mjs");
const { unpackPackage } = await import("../../src/pkg/unpack.mjs");

const ENTRY = "export const layouts = {};\nexport const blocks = {};\n";

/** A minimal but well-formed package: every entry but the manifest carries a checksum. */
function makePackage({ drop = null, extra = null, files = null, salt = "" } = {}) {
  const payload = [
    { path: "template/index.mjs", data: ENTRY },
    { path: "schema/content.schema.json", data: '{"$defs":{}}\n' },
    // The salt keeps each test on its own archive hash, and so in its own cache directory.
    { path: "assets/logo.svg", data: `<svg>${salt}</svg>\n` },
  ];
  if (extra) payload.push(extra);
  const checksums = {};
  for (const entry of payload) checksums[entry.path] = sha256(bytes(entry.data));
  if (drop) delete checksums[drop];
  const manifest = {
    lm: 1,
    name: "acme/guide",
    version: "1.0.0",
    entry: "template/index.mjs",
    files: files ?? checksums,
  };
  const archive = writeArchive(
    [{ path: "manifest.json", data: `${JSON.stringify(manifest, null, 2)}\n` }, ...payload],
    { deterministic: true },
  );
  const entries = new Map([
    ["manifest.json", bytes(`${JSON.stringify(manifest, null, 2)}\n`)],
    ...payload.map(({ path: p, data }) => [p, bytes(data)]),
  ]);
  return { manifest, entries, archive };
}

const bytes = (data) => (typeof data === "string" ? new TextEncoder().encode(data) : data);

function refuses(fn, what) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof CheckError, `${what}: ${err}`);
    assert.equal(err.code, "LM-E102");
    return err;
  }
  assert.fail(`${what}: nothing was thrown`);
}

test("verifyChecksums refuses an archive entry that manifest.files does not cover", () => {
  const { entries, manifest } = makePackage({ drop: "template/index.mjs" });
  // The tamper is invisible without the coverage check: the dropped key is never looked at.
  entries.set("template/index.mjs", bytes(`/* tampered */\n${ENTRY}`));
  const err = refuses(() => verifyChecksums(entries, manifest), "uncovered entry");
  assert.equal(err.path, "template/index.mjs");
  assert.match(err.message, /missing from manifest\.files/);
});

test("verifyChecksums refuses an empty files map on a non-empty archive", () => {
  const { entries, manifest } = makePackage({ files: {} });
  const err = refuses(() => verifyChecksums(entries, manifest), "files: {}");
  assert.equal(err.code, "LM-E102");
});

test("verifyChecksums still refuses a files key with no entry behind it", () => {
  const { entries, manifest } = makePackage();
  manifest.files["template/ghost.mjs"] = sha256(bytes("nothing"));
  const err = refuses(() => verifyChecksums(entries, manifest), "ghost checksum");
  assert.equal(err.path, "template/ghost.mjs");
  assert.match(err.message, /missing from the archive/);
});

test("verifyChecksums returns the number of entries it verified", () => {
  const { entries, manifest } = makePackage();
  assert.equal(verifyChecksums(entries, manifest), 3);
  assert.equal(Object.keys(manifest.files).length, 3);
});

test("unpack reports the checksums it verified, not the files it wrote", async () => {
  const dir = await mkdtemp(path.join(SANDBOX, "unpack-"));
  const file = path.join(dir, "acme-guide.lm");
  await writeFile(file, makePackage({ salt: "unpack" }).archive);
  const result = await unpackPackage(file, path.join(dir, "out"));
  assert.equal(result.verified, 3);
  // template.json replaces manifest.json on the way out, so the file count is not the same number.
  assert.equal(result.files.length, 4);
});

test("loadPackage refuses a poisoned extraction cache and re-extracts", async () => {
  const dir = await mkdtemp(path.join(SANDBOX, "poison-"));
  const file = path.join(dir, "acme-guide.lm");
  const { archive, manifest } = makePackage({ salt: "poison" });
  await writeFile(file, archive);

  const archiveHash = sha256(new Uint8Array(archive));
  const short = archiveHash.replace(/^sha256-/, "").replace(/[^A-Za-z0-9]/g, "").slice(0, 8);
  const root = path.join(SANDBOX, "vx-lm", `acme-guide-1.0.0-${short}`);
  await mkdir(path.join(root, "template"), { recursive: true });
  await writeFile(path.join(root, "template/index.mjs"), `/* poisoned */\n${ENTRY}`);
  await writeFile(path.join(root, "stowaway.mjs"), "export const owned = true;\n");
  await writeFile(
    path.join(root, ".vx-ok"),
    `${JSON.stringify({ archive: archiveHash, name: manifest.name, version: manifest.version })}\n`,
  );

  const pkg = await loadPackage(file, { extract: true, verify: true });
  try {
    const onDisk = await readFile(path.join(pkg.root, "template/index.mjs"), "utf8");
    assert.equal(onDisk, ENTRY, "the poisoned file must not survive into the build");
    assert.equal(sha256(new Uint8Array(await readFile(path.join(pkg.root, "assets/logo.svg")))), manifest.files["assets/logo.svg"]);
  } finally {
    pkg.dispose();
  }
});

test("loadPackage extracts elsewhere rather than delete a cache someone else is reading", async () => {
  const dir = await mkdtemp(path.join(SANDBOX, "held-"));
  const file = path.join(dir, "acme-guide.lm");
  const { archive } = makePackage({ salt: "held" });
  await writeFile(file, archive);

  const archiveHash = sha256(new Uint8Array(archive));
  const short = archiveHash.replace(/^sha256-/, "").replace(/[^A-Za-z0-9]/g, "").slice(0, 8);
  const name = `acme-guide-1.0.0-${short}`;
  const shared = path.join(SANDBOX, "vx-lm", name);
  await mkdir(path.join(shared, "template"), { recursive: true });
  await writeFile(path.join(shared, "template/index.mjs"), `/* poisoned */\n${ENTRY}`);
  await writeFile(path.join(shared, ".vx-ok"), `${JSON.stringify({ archive: archiveHash })}\n`);
  // pid 1 is alive for every user, so the hold below is a live one we do not own.
  const holds = path.join(SANDBOX, "vx-lm", ".holds", name);
  await mkdir(holds, { recursive: true });
  await writeFile(path.join(holds, "1-deadbeef"), "");

  const pkg = await loadPackage(file, { extract: true, verify: true });
  try {
    assert.notEqual(pkg.root, shared);
    assert.equal(await readFile(path.join(pkg.root, "template/index.mjs"), "utf8"), ENTRY);
    assert.match(await readFile(path.join(shared, "template/index.mjs"), "utf8"), /poisoned/);
  } finally {
    pkg.dispose();
  }
});

test("loadPackage still reuses an extraction it trusts", async () => {
  const dir = await mkdtemp(path.join(SANDBOX, "reuse-"));
  const file = path.join(dir, "acme-guide.lm");
  await writeFile(file, makePackage({ salt: "reuse" }).archive);

  const first = await loadPackage(file, { extract: true, verify: true });
  try {
    const before = await stat(first.root);
    const second = await loadPackage(file, { extract: true, verify: true });
    try {
      assert.equal(second.root, first.root);
      // A re-extraction renames a fresh staging directory into place, so the inode would change.
      assert.equal((await stat(second.root)).ino, before.ino);
    } finally {
      second.dispose();
    }
  } finally {
    first.dispose();
  }
});

test.after(async () => {
  await rm(SANDBOX, { recursive: true, force: true });
});
