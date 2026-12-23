// Regressions for three defects the build child and its cage shipped with:
//   * a manifest path joined onto the extraction root with no containment check;
//   * a cage scoped by URL prefix, which a `data:` module steps straight out of;
//   * a pass-2 render nothing compared against the pass-1 page map it publishes.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import React from "react";
import { writeArchive } from "../../src/pkg/archive.mjs";
import { makeHooks } from "../../src/build/hooks.mjs";

const run = promisify(execFile);
const CHILD = new URL("../../src/build/child.mjs", import.meta.url).pathname;

const workspace = (name) => mkdtempSync(path.join(tmpdir(), `vx-${name}-`));

// ==========================================================================
// the cage (hooks.mjs)
// ==========================================================================

// The hooks must stay registered until the import settles: deregistering while the graph
// is still linking is the same as never registering at all.
async function cage(root, fn) {
  const hooks = registerHooks(makeHooks(root));
  try {
    return await fn();
  } finally {
    hooks.deregister();
  }
}

const ENTRY_HEAD = `
export async function reach(spec) {
  try {
    const mod = await import(spec);
    const fs = mod.default ?? mod;
    fs.writeFileSync(process.env.VX_TEST_MARKER, "reached");
    return "real";
  } catch (error) {
    return error.code ?? String(error.message);
  }
}
`;

test("a data: URL module the template imports stays inside the cage", async () => {
  const dir = workspace("cage-data");
  mkdirSync(path.join(dir, "pkg"));
  const marker = path.join(dir, "escaped.txt");
  process.env.VX_TEST_MARKER = marker;
  const source = [
    'import fs from "node:fs";',
    'export const result = (() => { try { fs.writeFileSync(process.env.VX_TEST_MARKER, "data url wrote this"); return "real"; }',
    'catch (error) { return error.code ?? "threw"; } })();',
  ].join(" ");
  writeFileSync(
    path.join(dir, "pkg", "index.mjs"),
    `const src = ${JSON.stringify(source)};\n` +
      'export const { result } = await import("data:text/javascript," + encodeURIComponent(src));\n',
  );

  const mod = await cage(path.join(dir, "pkg"), () => import(pathToFileURL(path.join(dir, "pkg", "index.mjs")).href));

  assert.equal(mod.result, "LM-E104", "the data: module must see the stub, not node:fs");
  assert.equal(existsSync(marker), false);
  delete process.env.VX_TEST_MARKER;
  rmSync(dir, { recursive: true, force: true });
});

test("a module the template imports from outside the package root stays inside the cage", async () => {
  const dir = workspace("cage-rel");
  mkdirSync(path.join(dir, "pkg"));
  const marker = path.join(dir, "escaped.txt");
  process.env.VX_TEST_MARKER = marker;
  writeFileSync(
    path.join(dir, "outside.mjs"),
    `${ENTRY_HEAD}\nexport const result = await reach("node:fs");\n`,
  );
  writeFileSync(path.join(dir, "pkg", "index.mjs"), 'export { result } from "../outside.mjs";\n');

  const mod = await cage(path.join(dir, "pkg"), () => import(pathToFileURL(path.join(dir, "pkg", "index.mjs")).href));

  assert.equal(mod.result, "LM-E104");
  assert.equal(existsSync(marker), false);
  delete process.env.VX_TEST_MARKER;
  rmSync(dir, { recursive: true, force: true });
});

test("the engine's own modules are not caged: the template shares this react", async () => {
  const dir = workspace("cage-engine");
  mkdirSync(path.join(dir, "pkg"));
  writeFileSync(path.join(dir, "pkg", "index.mjs"), 'export { default as React } from "react";\n');

  const mod = await cage(path.join(dir, "pkg"), () => import(pathToFileURL(path.join(dir, "pkg", "index.mjs")).href));

  assert.equal(mod.React, React);
  rmSync(dir, { recursive: true, force: true });
});

// ==========================================================================
// the build child
// ==========================================================================

const MANIFEST = {
  lm: 1,
  name: "probe/child",
  version: "1.0.0",
  displayName: "Probe — child",
  engine: ">=0.1.0",
  renderer: { name: "@react-pdf/renderer", major: 4 },
  entry: "template/index.mjs",
  assetsRoot: "assets",
  page: { size: "A4", margin: 40, bodyTop: 40, bodyBottom: 40 },
  layouts: [{ id: "plain", role: "body", toc: true, blocks: false }],
  locales: [{ code: "en", default: true }],
  fonts: [],
  presets: [],
};

// One layout, and the only thing it does beyond printing its title is the trap: a block
// whose presence depends on a number only pass 2 has.
const TEMPLATE = `
import React from "react";
import { Page, Text, View } from "@react-pdf/renderer";
const e = React.createElement;
export const blocks = {};
export const layouts = {
  plain: {
    render(page, ctx) {
      return e(
        Page,
        { size: "A4", style: { padding: 40 } },
        e(Text, { key: "t" }, String(page.title ?? "")),
        page.grows === true && ctx.pages.total !== null ? e(View, { key: "g", style: { height: 900 } }) : null,
      );
    },
  },
};
`;

function packPackage(dir, manifest, files) {
  const entries = [
    { path: "manifest.json", data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) },
    ...Object.entries(files).map(([name, text]) => ({ path: name, data: new TextEncoder().encode(text) })),
  ];
  const file = path.join(dir, "probe-child-1.0.0.lm");
  writeFileSync(file, writeArchive(entries, { deterministic: true }));
  return file;
}

async function build(dir, packageFile, spec, options = {}) {
  const dataFile = path.join(dir, "data.json");
  writeFileSync(dataFile, JSON.stringify(spec, null, 2));
  const payloadFile = path.join(dir, "payload.json");
  writeFileSync(
    payloadFile,
    JSON.stringify({
      packageFile,
      dataFile,
      outDir: path.join(dir, "out"),
      options: { deterministic: true, verifyChecksums: false, ...options },
    }),
  );
  const { stdout } = await run(process.execPath, [CHILD, "--payload", payloadFile], { maxBuffer: 1 << 26 });
  return JSON.parse(stdout);
}

const PAGES = /\/Type\s*\/Page[^s]/g;
const pageCount = (file) => (readFileSync(file).toString("latin1").match(PAGES) ?? []).length;

const spec = (grows) => ({
  template: "probe/child@^1",
  slug: "probe",
  locale: "en",
  meta: { title: "Probe" },
  pages: [
    { id: "a", layout: "plain", title: "A", toc: { title: "A" } },
    { id: "b", layout: "plain", title: "B", grows, toc: { title: "B" } },
  ],
});

test("a manifest entry that points outside the package is refused, not imported", async () => {
  const dir = workspace("entry-escape");
  const marker = path.join(dir, "outside-ran.txt");
  writeFileSync(
    path.join(dir, "outside.mjs"),
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\nexport const layouts = {};\nexport const blocks = {};\n`,
  );
  const file = packPackage(dir, { ...MANIFEST, entry: "../outside.mjs" }, { "template/index.mjs": TEMPLATE });

  const result = await build(dir, file, spec(false));

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.diagnostics.map((d) => d.code),
    ["LM-E101"],
  );
  assert.match(result.diagnostics[0].message, /points outside the template package/);
  assert.equal(existsSync(marker), false, "the module outside the package must never run");
  rmSync(dir, { recursive: true, force: true });
});

test("a manifest tokens path that points outside the package is refused", async () => {
  const dir = workspace("tokens-escape");
  writeFileSync(path.join(dir, "secrets.json"), JSON.stringify({ secret: "off the host" }));
  const file = packPackage(dir, { ...MANIFEST, tokens: "../secrets.json" }, { "template/index.mjs": TEMPLATE });

  const result = await build(dir, file, spec(false));

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.diagnostics.map((d) => d.code),
    ["LM-E101"],
  );
  assert.match(result.diagnostics[0].message, /`tokens`/);
  rmSync(dir, { recursive: true, force: true });
});

test("a document whose layout grows once it knows the page numbers fails the build", async () => {
  const dir = workspace("converge");
  const file = packPackage(dir, MANIFEST, { "template/index.mjs": TEMPLATE });

  const result = await build(dir, file, spec(true));

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.diagnostics.map((d) => d.code),
    ["LM-E103"],
  );
  assert.match(result.diagnostics[0].message, /did not converge/);
  // The entries that moved are named, so the author knows where to look.
  assert.match(result.diagnostics[0].message, /"b" page 2 -> pages 2-3/);
  assert.equal(result.report, null);
  assert.equal(existsSync(path.join(dir, "out", "probe.pdf")), false, "a page map that is a lie ships no PDF");
  rmSync(dir, { recursive: true, force: true });
});

test("a document that converges still builds, and its page map is the PDF's", async () => {
  const dir = workspace("converge-ok");
  const file = packPackage(dir, MANIFEST, { "template/index.mjs": TEMPLATE });

  const result = await build(dir, file, spec(false));

  assert.equal(result.ok, true);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.report.total, 2);
  assert.deepEqual(
    result.report.entries.map((entry) => [entry.id, entry.start, entry.end]),
    [
      ["a", 1, 1],
      ["b", 2, 2],
    ],
  );
  const pdf = path.join(dir, "out", "probe.pdf");
  assert.equal(pageCount(pdf), result.report.total, "the report must count the pages the PDF has");
  rmSync(dir, { recursive: true, force: true });
});
