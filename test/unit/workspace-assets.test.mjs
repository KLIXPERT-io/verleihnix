// The workspace asset root: `ctx.asset()` resolves against the package's
// assets root first, then the workspace's assets/ directory; `check` runs the same lookup; and
// `vx lm new` never writes a "TODO — …" string into a field that holds a path.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { makeAssetResolver } from "../../src/build/render.mjs";
import { RULES, assetFieldVerdict, isAssetProperty, runRules } from "../../src/check/rules.mjs";
import { placeholderFor } from "../../src/workspace/newmagnet.mjs";
import { LM_DEFAULTS, defaultConfig, resolveDirs, validateConfig } from "../../src/workspace/config.mjs";
import { describeWorkspaceAssets, findWorkspaceAsset } from "../../src/workspace/assets.mjs";

const missingAsset = RULES.find((rule) => rule.id === "missing-asset").run;

/** A package with one brand asset and a workspace with one magnet asset, both real on disk. */
function roots(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vx-ws-assets-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const packageRoot = path.join(tmp, "pkg");
  const assetsRoot = path.join(packageRoot, "assets");
  fs.mkdirSync(path.join(assetsRoot, "people"), { recursive: true });
  fs.writeFileSync(path.join(assetsRoot, "people", "brand.png"), "png");
  const wsRoot = path.join(tmp, "ws");
  const wsAssets = path.join(wsRoot, "assets");
  fs.mkdirSync(path.join(wsAssets, "cases"), { recursive: true });
  fs.writeFileSync(path.join(wsAssets, "cases", "plant.jpg"), "jpg");
  fs.writeFileSync(path.join(wsRoot, "secret.txt"), "no");
  return { tmp, packageRoot, assetsRoot, wsRoot, wsAssets };
}

const codeOf = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
};

test("ctx.asset(): the package first, then the workspace, with or without the assets/ prefix", (t) => {
  const r = roots(t);
  const workspace = describeWorkspaceAssets(r.wsAssets, r.wsRoot);
  assert.deepEqual(workspace, { dir: r.wsAssets, label: "assets" });
  const asset = makeAssetResolver({ assetsRoot: r.assetsRoot, assetsRootName: "assets", packageRoot: r.packageRoot, workspace });

  const brand = path.join(r.assetsRoot, "people", "brand.png");
  assert.equal(asset("people/brand.png"), brand);
  assert.equal(asset("assets/people/brand.png"), brand, "the package-relative spelling still works");
  const plant = path.join(r.wsAssets, "cases", "plant.jpg");
  assert.equal(asset("cases/plant.jpg"), plant, "a magnet's own imagery comes from the workspace");
  assert.equal(asset("assets/cases/plant.jpg"), plant, "with the workspace's assets/ prefix too");
  assert.equal(asset("./cases/plant.jpg"), plant);
});

test("ctx.asset(): a path that escapes either root is LM-E003 before any stat", (t) => {
  const r = roots(t);
  const workspace = describeWorkspaceAssets(r.wsAssets, r.wsRoot);
  const asset = makeAssetResolver({ assetsRoot: r.assetsRoot, assetsRootName: "assets", packageRoot: r.packageRoot, workspace });
  for (const rel of ["../secret.txt", "cases/../../secret.txt", "/etc/passwd", path.join(r.wsRoot, "secret.txt")]) {
    const err = codeOf(() => asset(rel));
    assert.equal(err?.code, "LM-E003", rel);
    assert.match(err.message, /escapes the package \(assets\/\) or the workspace \(assets\/\)/, rel);
  }
  const alone = makeAssetResolver({ assetsRoot: r.assetsRoot, assetsRootName: "assets", packageRoot: r.packageRoot });
  assert.match(codeOf(() => alone("../secret.txt")).message, /escapes the package \(assets\/\)$/);
  assert.equal(codeOf(() => asset("")).code, "LM-E003");
});

test("ctx.asset(): a file in neither root names both roots and says where a magnet's imagery goes", (t) => {
  const r = roots(t);
  const workspace = describeWorkspaceAssets(r.wsAssets, r.wsRoot);
  const asset = makeAssetResolver({ assetsRoot: r.assetsRoot, assetsRootName: "assets", packageRoot: r.packageRoot, workspace });
  const err = codeOf(() => asset("cases/x.jpg"));
  assert.equal(err.code, "LM-E003");
  assert.equal(err.message, 'asset "cases/x.jpg" is in neither the package (assets/) nor the workspace (assets/)');
  assert.match(err.hint, /A magnet's own imagery goes in the workspace's assets\/ directory/);

  // Outside a workspace (pack, template check) the second root does not exist and the message says so.
  const alone = makeAssetResolver({ assetsRoot: r.assetsRoot, assetsRootName: "assets", packageRoot: r.packageRoot });
  const solo = codeOf(() => alone("cases/plant.jpg"));
  assert.equal(solo.code, "LM-E003");
  assert.match(solo.message, /not in the package \(assets\/\), and there is no workspace assets directory/);
  assert.match(solo.hint, /vx lm init/);
});

test("findWorkspaceAsset never leaves the assets directory and ignores directories", (t) => {
  const r = roots(t);
  const ws = describeWorkspaceAssets(r.wsAssets, r.wsRoot);
  assert.equal(findWorkspaceAsset(ws, "cases/plant.jpg"), path.join(r.wsAssets, "cases", "plant.jpg"));
  assert.equal(findWorkspaceAsset(ws, "assets/cases/plant.jpg"), path.join(r.wsAssets, "cases", "plant.jpg"));
  assert.equal(findWorkspaceAsset(ws, "../secret.txt"), null);
  assert.equal(findWorkspaceAsset(ws, "cases"), null, "a directory is not an asset");
  assert.equal(findWorkspaceAsset(null, "cases/plant.jpg"), null);
  assert.equal(describeWorkspaceAssets(null), null);
  assert.equal(describeWorkspaceAssets(path.join(r.wsRoot, "media", "img"), r.wsRoot).label, "media/img");
});

// --- check -------------------------------------------------------------------------------------

const CONTENT_SCHEMA = {
  $defs: {
    layouts: {
      closing: {
        type: "object",
        properties: {
          title: { type: "string" },
          person: {
            type: "object",
            properties: {
              photo: { type: "string" },
              name: { type: "string" },
            },
          },
        },
      },
    },
    blocks: {
      image: {
        type: "object",
        properties: {
          type: { const: "image" },
          src: { type: "string", description: "Path under the workspace's assets." },
          caption: { type: "string", vx: { text: true } },
        },
      },
    },
  },
};

const CTX = {
  manifest: { assetsRoot: "assets", layouts: [{ id: "closing", role: "closing" }] },
  contentSchema: CONTENT_SCHEMA,
  assets: new Set(["assets/people/brand.png", "people/brand.png"]),
  assetList: ["assets/people/brand.png"],
  workspaceAssetsLabel: "assets",
  hasWorkspaceAsset: (rel) => rel === "cases/plant.jpg" || rel === "assets/cases/plant.jpg",
};

const closing = (props) => ({ pages: [{ id: "closing", layout: "closing", title: "T", ...props }] });
const pointers = (diagnostics) => diagnostics.map((d) => `${d.code} ${d.path}`);

test("check: a placeholder in an asset field is LM-E003, in a text field it is not", () => {
  const spec = closing({
    person: { photo: "TODO — Path under the workspace's assets", name: "TODO — the name" },
    blocks: [{ type: "image", src: "TODO — Path under the workspace's assets", caption: "TODO — the caption" }],
  });
  const found = missingAsset(spec, CTX);
  assert.deepEqual(pointers(found), ["LM-E003 /pages/0/person/photo", "LM-E003 /pages/0/blocks/0/src"]);
  for (const d of found) {
    assert.match(d.message, /is a placeholder, and this field is a path, not copy/);
    assert.match(d.hint, /Point it at a file in the package .* or the workspace's assets\/ directory/);
  }
  // The same pointers are not also LM-W005: one finding per field.
  const all = runRules(spec, { ...CTX, allSlugs: new Map(), strict: false });
  const w005 = all.filter((d) => d.code === "LM-W005").flatMap((d) => d.meta?.pointers ?? [d.path]);
  assert.ok(!w005.includes("/pages/0/person/photo") && !w005.includes("/pages/0/blocks/0/src"), JSON.stringify(w005));
  assert.ok(w005.includes("/pages/0/person/name"), "free-text placeholders stay LM-W005");
});

test("check: the workspace's assets directory is the second root, the package the first", () => {
  const ok = closing({
    person: { photo: "people/brand.png", name: "N" },
    blocks: [{ type: "image", src: "cases/plant.jpg" }, { type: "image", src: "assets/cases/plant.jpg" }],
  });
  assert.deepEqual(missingAsset(ok, CTX), []);

  const missing = closing({ blocks: [{ type: "image", src: "cases/x.jpg" }] });
  const [d] = missingAsset(missing, CTX);
  assert.equal(d.code, "LM-E003");
  assert.equal(d.message, 'asset "cases/x.jpg" is in neither the package (assets/) nor the workspace (assets/)');
  assert.match(d.hint, /A magnet's own imagery goes in the workspace's assets\/ directory/);

  // Outside a workspace (pack, template check): only the package exists, and the message says so.
  const alone = { ...CTX, workspaceAssetsLabel: null, hasWorkspaceAsset: undefined };
  const [solo] = missingAsset(missing, alone);
  assert.match(solo.message, /not in the package \(assets\/\), and there is no workspace assets directory here/);
});

test("the asset verdict is shared: schema first, then the property name", () => {
  assert.equal(isAssetProperty("src"), true);
  assert.equal(isAssetProperty("heroImage"), true);
  assert.equal(isAssetProperty("title"), false);
  assert.equal(assetFieldVerdict({ type: "string" }, "src"), "asset");
  assert.equal(assetFieldVerdict({ type: "string", vx: { asset: false } }, "src"), "copy");
  assert.equal(assetFieldVerdict({ type: "string", vx: { text: true } }, "logo"), "copy");
  assert.equal(assetFieldVerdict({ type: "string", vx: { asset: true } }, "anything"), "asset");
  assert.equal(assetFieldVerdict({ type: "string", format: "vx-asset" }, "anything"), "asset");
  assert.equal(assetFieldVerdict({ type: "string" }, "title"), null);
});

// --- new ---------------------------------------------------------------------------------------

test("placeholderFor keeps the preset's path for a name-matched asset field and never writes TODO — there", () => {
  const unmarked = { type: "string", description: "Path under the workspace's assets." };
  assert.deepEqual(placeholderFor(unmarked, "Path under the workspace's assets.", "cover.png", null, { name: "src" }),
    { value: "cover.png", source: "preset" });
  assert.deepEqual(placeholderFor(unmarked, "Square portrait", "paul.jpg", null, { name: "portrait" }),
    { value: "paul.jpg", source: "preset" });
  const noPreset = placeholderFor(unmarked, "Square portrait", undefined, null, { name: "portrait" });
  assert.equal(noPreset.source, "todo");
  assert.ok(!noPreset.value.includes("—"), "no guidance sentence in a path field");
  // The schema wins over the name: an explicit `vx.asset: false` is copy and gets guidance.
  const copy = placeholderFor({ type: "string", vx: { asset: false } }, "the caption", "x.png", null, { name: "src" });
  assert.equal(copy.source, "guidance");
  // A marked field needs no name.
  assert.deepEqual(placeholderFor({ type: "string", vx: { asset: true } }, "a portrait", "p.png"),
    { value: "p.png", source: "preset" });
  // Free text is untouched.
  assert.equal(placeholderFor({ type: "string" }, "the title", "Real title", null, { name: "title" }).source, "guidance");
});

// --- config ------------------------------------------------------------------------------------

test("assetsDir is a workspace directory with a default of assets/", () => {
  assert.equal(LM_DEFAULTS.assetsDir, "assets");
  const dirs = resolveDirs("/ws", { version: 1, lm: { template: "a/b@^1" } });
  assert.equal(dirs.assetsDir, path.resolve("/ws", "assets"));
  const custom = resolveDirs("/ws", { version: 1, lm: { template: "a/b@^1", assetsDir: "media/img" } });
  assert.equal(custom.assetsDir, path.resolve("/ws", "media/img"));
  assert.equal(validateConfig({ version: 1, lm: { template: "a/b@^1", assetsDir: "media" } }).ok, true);
  assert.equal(validateConfig({ version: 1, lm: { template: "a/b@^1", assetsDir: "" } }).ok, false);
  assert.equal("assetsDir" in defaultConfig({ template: "a/b@^1" }).lm, false, "the default is not written");
  assert.equal(defaultConfig({ template: "a/b@^1", assetsDir: "media" }).lm.assetsDir, "media");
});
