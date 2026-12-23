// Regressions for two commands that disagreed with themselves: `check` calling an asset
// reference fine that `build` then hard-failed on (LM-E003), and `lm list --json` reporting a
// healthy workspace on stdout while the template failed to resolve.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { RULES } from "../../src/check/rules.mjs";
import { cmdList } from "../../src/workspace/list.mjs";

const REPO = path.resolve(import.meta.dirname, "../..");
const missingAsset = RULES.find((rule) => rule.id === "missing-asset").run;

const CONTENT_SCHEMA = {
  $defs: {
    person: {
      type: "object",
      properties: {
        photo: { type: "string" },
        note: { type: "string", vx: { text: true } },
      },
    },
    layouts: {
      closing: {
        type: "object",
        properties: {
          person: { $ref: "#/$defs/person" },
          lede: { type: "string", vx: { text: true } },
          badge: { type: "string", vx: { asset: true } },
          seal: { type: "string", format: "vx-asset" },
          cite: { type: "string" },
        },
      },
    },
    blocks: {
      plate: {
        type: "object",
        properties: {
          type: { const: "plate" },
          art: { type: "string", vx: { asset: true } },
          caption: { type: "string", vx: { text: true } },
        },
      },
    },
  },
};

const CTX = {
  manifest: { assetsRoot: "assets", layouts: [{ id: "closing", role: "closing" }] },
  contentSchema: CONTENT_SCHEMA,
  assets: new Set(["assets/people/ok.png", "people/ok.png"]),
  assetList: ["assets/people/ok.png"],
  workspaceAssetsLabel: "assets",
  hasWorkspaceAsset: () => false,
};

/** One closing page, so every case is a two-line data file. */
const closing = (props) => ({ pages: [{ id: "closing", layout: "closing", ...props }] });

const pointers = (diagnostics) => diagnostics.map((d) => `${d.code} ${d.path}`);

test("a whitespace-bearing asset path is found by check, not by the build (LM-E003)", () => {
  const found = missingAsset(closing({ person: { photo: "assets/people/no such file.png" } }), CTX);
  assert.deepEqual(pointers(found), ["LM-E003 /pages/0/person/photo"]);
  assert.match(found[0].message, /no such file\.png/);
});

test("an asset path with no extension at all is still an asset path", () => {
  for (const value of ["people/nope", "assets/people/nope", "portrait"]) {
    const found = missingAsset(closing({ person: { photo: value } }), CTX);
    assert.deepEqual(pointers(found), ["LM-E003 /pages/0/person/photo"], value);
  }
});

test("the content schema's `vx.asset` and `format` markings beat the string's shape", () => {
  for (const props of [{ badge: "brand-mark" }, { seal: "seals/2026 audit.svg" }]) {
    const key = Object.keys(props)[0];
    assert.deepEqual(pointers(missingAsset(closing(props), CTX)), [`LM-E003 /pages/0/${key}`]);
  }
  const block = { pages: [{ layout: "closing", blocks: [{ type: "plate", art: "plates/missing" }] }] };
  assert.deepEqual(pointers(missingAsset(block, CTX)), ["LM-E003 /pages/0/blocks/0/art"]);
});

test("a resolvable asset raises nothing, in either of the two forms authors write", () => {
  for (const value of ["assets/people/ok.png", "people/ok.png", "./people/ok.png"]) {
    assert.deepEqual(missingAsset(closing({ person: { photo: value } }), CTX), [], value);
  }
});

test("copy is never an asset reference, however many slashes and dots it carries", () => {
  const prose = {
    person: { note: "ISO/IEC 99999-1:2024 carries the sowing table in Annex C." },
    lede: "The clock runs 24/7 from the moment the report lands.",
    cite: "Judgment C-311/18 (Schrems II), 16 July 2020.",
    blocks: [{ type: "plate", caption: "See annex/appendix B.pdf for the register." }],
  };
  assert.deepEqual(missingAsset(closing(prose), CTX), []);
});

test("an external reference is left to the renderer, as before", () => {
  const found = missingAsset(closing({ person: { photo: "https://example.test/p.png" } }), CTX);
  assert.deepEqual(found, []);
});

test("a scaffold placeholder in an asset field is LM-E003: the field is a path, not copy (B.1)", () => {
  const todo = "TODO — Path under the package's assets root to a portrait pre-masked to a disc";
  const found = missingAsset(closing({ person: { photo: todo } }), CTX);
  assert.deepEqual(pointers(found), ["LM-E003 /pages/0/person/photo"]);
  assert.match(found[0].message, /placeholder.*path, not copy/);
  assert.match(found[0].hint, /workspace's assets\//);
  assert.equal(found[0].meta.placeholder, true);
  // A placeholder in free text stays LM-W005's business.
  assert.deepEqual(missingAsset(closing({ cite: "TODO — the citation" }), CTX), []);
});

/** A workspace whose `lm.template` points at nothing on disk. */
function brokenWorkspace(t, template) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vx-list-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "content"));
  fs.writeFileSync(
    path.join(root, "vx.config.json"),
    JSON.stringify({ version: 1, lm: { template, packagesDir: path.join(root, "packages") } }),
  );
  fs.writeFileSync(
    path.join(root, "content", "one.json"),
    JSON.stringify({ slug: "one", template: "acme/guide@^1", locale: "en", pages: [] }),
  );
  return root;
}

test("lm list reports an unresolvable template in the payload, not only on stderr", async (t) => {
  for (const template of ["acme/guide@^9", "acme/guide@not-a-range", "./nowhere.lm"]) {
    const root = brokenWorkspace(t, template);
    const result = await cmdList({ cwd: root, args: { values: {}, positionals: [] } });

    assert.equal(result.exitCode, 1, `${template}: an unusable workspace cannot exit 0`);
    assert.equal(result.payload.template, null);
    assert.equal(result.diagnostics.length, 1, template);
    const [d] = result.diagnostics;
    assert.equal(d.code, "LM-E009");
    assert.equal(d.severity, "error");
    assert.ok(d.hint.length > 0, "every diagnostic states a corrective action (FR-029)");
    assert.equal(d.path, path.join(root, "vx.config.json"));
    assert.equal(d.meta.template, template);
    // The listing is still worth having: that is why this is a diagnostic and not a throw.
    assert.deepEqual(result.payload.magnets.map((m) => m.slug), ["one"]);
  }
});

test("lm list stays silent and exits 0 when the template resolves", async (t) => {
  const pkg = path.join(REPO, "dist", "acme-guide-1.0.0.lm");
  // The packed package is a build artefact (`npm run pack:guide`); without it this
  // direction is covered by the lifecycle integration test, which packs its own.
  if (!fs.existsSync(pkg)) return;
  const root = brokenWorkspace(t, pkg);
  const result = await cmdList({ cwd: root, args: { values: {}, positionals: [] } });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.exitCode, 0);
  assert.equal(result.payload.template.name, "acme/guide");
});
