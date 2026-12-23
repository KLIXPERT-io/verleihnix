// The .lm container (FR-001, FR-007, FR-024). Two properties are load-bearing: the same
// input produces the same bytes, and a hostile entry name is refused while it is still a
// name in the central directory — before a single byte has been inflated or written.
import test from "node:test";
import assert from "node:assert/strict";
import { strToU8, zipSync } from "fflate";

import {
  assertSafeEntryName,
  listArchive,
  readArchive,
  sha256,
  writeArchive,
} from "../../src/pkg/archive.mjs";
import { CheckError } from "../../src/core/errors.mjs";

const text = (bytes) => new TextDecoder().decode(bytes);

const ENTRIES = [
  { path: "manifest.json", data: '{"lm":1,"name":"acme/guide"}' },
  { path: "template/index.mjs", data: "export const layouts = {};\n" },
  { path: "schema/content.schema.json", data: '{"$defs":{}}' },
  { path: "assets/people/portrait.png", data: Uint8Array.from([137, 80, 78, 71, 0, 1, 2, 3]) },
];

/** Assert the call throws LM-E101 and names the offending entry. */
function rejects(fn, what) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof CheckError, `${what}: expected a CheckError, got ${err?.constructor?.name}`);
    assert.equal(err.code, "LM-E101", `${what}: wrong code`);
    assert.ok(typeof err.hint === "string" && err.hint !== "", `${what}: no hint`);
    return err;
  }
  assert.fail(`${what}: the archive was accepted`);
}

test("writeArchive and readArchive round-trip every entry", () => {
  const bytes = writeArchive(ENTRIES);
  assert.ok(bytes instanceof Uint8Array);

  const back = readArchive(bytes);
  assert.deepEqual([...back.keys()].sort(), ENTRIES.map((e) => e.path).sort());
  assert.equal(text(back.get("manifest.json")), '{"lm":1,"name":"acme/guide"}');
  assert.equal(text(back.get("template/index.mjs")), "export const layouts = {};\n");
  assert.deepEqual([...back.get("assets/people/portrait.png")], [137, 80, 78, 71, 0, 1, 2, 3]);

  // listArchive sees the same entries without inflating them.
  const listed = listArchive(bytes);
  assert.deepEqual(listed.map((e) => e.path).sort(), ENTRIES.map((e) => e.path).sort());
  assert.equal(listed.find((e) => e.path === "manifest.json").size, 28);
});

test("deterministic mode is byte-identical and independent of entry order", () => {
  const first = writeArchive(ENTRIES, { deterministic: true, env: {} });
  const second = writeArchive(ENTRIES, { deterministic: true, env: {} });
  assert.deepEqual([...first], [...second], "two runs of the same input differ");

  const shuffled = [ENTRIES[2], ENTRIES[0], ENTRIES[3], ENTRIES[1]];
  const reordered = writeArchive(shuffled, { deterministic: true, env: {} });
  assert.deepEqual([...reordered], [...first], "entry order leaked into the bytes");

  // mtime is ignored in deterministic mode; SOURCE_DATE_EPOCH is the only dial.
  const stamped = ENTRIES.map((e) => ({ ...e, mtime: new Date("2021-06-07T08:09:10Z") }));
  assert.deepEqual([...writeArchive(stamped, { deterministic: true, env: {} })], [...first]);

  const epoch = writeArchive(ENTRIES, { deterministic: true, env: { SOURCE_DATE_EPOCH: "1700000000" } });
  assert.notDeepEqual([...epoch], [...first], "SOURCE_DATE_EPOCH did not reach the headers");
  assert.deepEqual(
    [...writeArchive(shuffled, { deterministic: true, env: { SOURCE_DATE_EPOCH: "1700000000" } })],
    [...epoch],
  );

  // The bytes still read back as the same archive.
  assert.deepEqual([...readArchive(first).keys()], ENTRIES.map((e) => e.path).sort((a, b) => (a < b ? -1 : 1)));
});

test("sha256 produces the checksum format manifest.files uses", () => {
  assert.equal(sha256(""), "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=");
  assert.equal(sha256("abc"), sha256(strToU8("abc")));
  assert.match(sha256("abc"), /^sha256-[A-Za-z0-9+/]+=*$/);
});

// --- the safety matrix (FR-001) --------------------------------------------

/** A ZIP built straight with fflate, so the hostile name is really in the file. */
const hostile = (name, opts = { level: 0 }) => zipSync({ [name]: [strToU8("payload"), opts] }, { level: 0 });

const HOSTILE = [
  ["an absolute path", "/etc/passwd"],
  ["a .. segment", "../../etc/passwd"],
  ["a .. segment inside the tree", "template/../../escape.mjs"],
  ["a backslash path", "template\\index.mjs"],
  ["a drive letter", "C:/windows/system32/evil.dll"],
];

for (const [what, name] of HOSTILE) {
  test(`readArchive refuses ${what} with LM-E101, before inflating anything`, () => {
    const bytes = hostile(name);
    // listArchive walks the central directory and inflates nothing at all; it already
    // refuses, which is what "before anything is written" means for a caller about to
    // extract to disk.
    const listing = rejects(() => listArchive(bytes), `listArchive ${name}`);
    const reading = rejects(() => readArchive(bytes), `readArchive ${name}`);
    assert.equal(listing.path, name);
    assert.equal(reading.path, name);
  });
}

test("readArchive refuses a symlink entry with LM-E101", () => {
  // Unix mode in the high 16 bits of the external attributes; 0xA000 is S_IFLNK.
  const attrs = (0xa1ff << 16) >>> 0;
  const bytes = zipSync({ "assets/portrait.png": [strToU8("../../../etc/passwd"), { os: 3, attrs }] }, { level: 0 });
  const err = rejects(() => readArchive(bytes), "symlink entry");
  assert.match(err.message, /symlink/);
  assert.equal(err.path, "assets/portrait.png");
  rejects(() => listArchive(bytes), "symlink entry, listing only");
});

test("writeArchive refuses the same names it refuses to read", () => {
  for (const [what, name] of HOSTILE) {
    rejects(() => writeArchive([{ path: name, data: "payload" }]), `writeArchive ${what}`);
  }
  rejects(() => writeArchive([{ path: "", data: "x" }]), "empty name");
  rejects(() => writeArchive([{ path: "a//b.txt", data: "x" }]), "empty path segment");
  rejects(() => writeArchive([{ path: "a/./b.txt", data: "x" }]), "dot segment");
  rejects(() => writeArchive([{ path: "template/", data: "x" }]), "directory entry");
  rejects(() => writeArchive([{ path: "a\u0000b", data: "x" }]), "control character");
  rejects(
    () => writeArchive([{ path: "a.txt", data: "x" }, { path: "a.txt", data: "y" }]),
    "duplicate entry",
  );
});

test("assertSafeEntryName accepts the names a real package carries", () => {
  for (const name of ENTRIES.map((e) => e.path)) {
    assert.equal(assertSafeEntryName(name), name);
  }
  assert.equal(assertSafeEntryName("labels/de-AT.json"), "labels/de-AT.json");
  assert.equal(assertSafeEntryName("assets/"), "assets/", "a trailing slash is a directory entry");
});

test("a file that is not a ZIP at all is LM-E101, not a crash", () => {
  rejects(() => readArchive(new Uint8Array(4)), "too small");
  rejects(() => readArchive(strToU8("this is a Markdown file, not a package")), "no EOCD");
});
