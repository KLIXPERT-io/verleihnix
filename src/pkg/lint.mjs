// Template lint — the feedback loop for whoever is building a template, human or agent.
//
// It runs against a template *source directory*, not a packed .lm, and it is
// deliberately chatty: every diagnostic names the file, the pointer and the fix,
// because the reader is usually an agent that has never seen this template before.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CATALOGUE, diag, applyStrict, exitCodeFor } from "../core/diagnostics.mjs";
import { UsageError, VxError } from "../core/errors.mjs";
import { validateManifest, checkEditorialRules } from "./manifest.mjs";
import { checkInventory } from "./inventory.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = path.resolve(HERE, "../..");

const ROLES = new Set(["cover", "contents", "body", "closing", "other"]);
const PAGE_SIZES = { A4: { w: 595.28, h: 841.89 }, Letter: { w: 612, h: 792 } };

const SOURCE_EXT = new Set([".mjs", ".js", ".jsx", ".cjs"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "fonts", "assets", "dist", "out", ".vx"]);

// Property names that carry copy a reader will see; the fidelity check (FR-049)
// only looks at properties marked `vx.text`, so an unmarked one is silently skipped.
const COPY_PROPS = new Set([
  "text", "title", "subtitle", "headline", "lede", "body", "note", "caption",
  "ps", "quote", "answer", "claim", "summary", "intro", "outro", "sentence",
]);
const COPY_ARRAYS = new Set(["items", "recap", "paragraphs", "lines", "points", "bullets"]);

// Members that look like a label read but are plain JavaScript.
const NOT_A_LABEL = new Set([
  "length", "map", "filter", "forEach", "keys", "values", "entries", "slice",
  "join", "push", "concat", "includes", "indexOf", "hasOwnProperty", "toString",
  "constructor", "prototype", "default", "flat", "find", "some", "every", "reduce",
]);

// Every code this command raises is catalogued (src/core/diagnostics.mjs), so `vx lm explain`
// knows each one and no number means two things. Only an error thrown with a code from outside
// the catalogue reaches the fallback.
function mk(code, fields) {
  if (CATALOGUE?.[code]) return diag(code, fields);
  const d = {
    code,
    severity: "error",
    path: fields.path ?? null,
    message: fields.message,
    hint: fields.hint,
  };
  if (fields.meta) d.meta = fields.meta;
  return d;
}

function fromError(err, fallback, at) {
  const code = typeof err?.code === "string" && /^LM-/.test(err.code) ? err.code : fallback;
  return mk(code, {
    path: err?.path ?? at,
    message: err?.message ?? String(err),
    hint: err?.hint ?? "Fix the manifest field the message names, then run `vx lm template check` again.",
  });
}

// validateManifest and checkEditorialRules may report by return value or by throwing;
// accept both so lint keeps going and collects everything in one pass.
function asDiagnostics(result) {
  if (!result) return [];
  if (Array.isArray(result)) return result.filter((d) => d && typeof d.code === "string");
  if (Array.isArray(result.diagnostics)) return result.diagnostics;
  return [];
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function readJson(abs) {
  const raw = fs.readFileSync(abs, "utf8");
  return JSON.parse(raw);
}

function walkSources(dir, acc = [], depth = 0) {
  if (depth > 8) return acc;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const ent of entries) {
    if (ent.name.startsWith(".") && ent.name !== ".vxkeep") continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      walkSources(abs, acc, depth + 1);
    } else if (SOURCE_EXT.has(path.extname(ent.name))) {
      acc.push(abs);
    }
  }
  return acc;
}

function pageGeometry(page = {}) {
  if (typeof page.size === "string" && PAGE_SIZES[page.size]) return { ...PAGE_SIZES[page.size] };
  if (page.size && typeof page.size === "object") {
    const w = Number(page.size.w ?? page.size.width);
    const h = Number(page.size.h ?? page.size.height);
    if (Number.isFinite(w) && Number.isFinite(h)) return { w, h };
  }
  return null;
}

function countWords(text) {
  return text.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
}

function collectBlockTypes(node, into) {
  if (Array.isArray(node)) { for (const item of node) collectBlockTypes(item, into); return into; }
  if (node && typeof node === "object") {
    if (typeof node.type === "string") into.add(node.type);
    for (const value of Object.values(node)) collectBlockTypes(value, into);
  }
  return into;
}

const silentReporter = {
  isJson: false,
  step() {}, info() {}, warn() {}, table() {}, diagnostics() {}, result() {},
};

/**
 * Lint a template source directory. `stress` (`{ step, jobs }`) adds the sweep of
 * src/pkg/stress.mjs after the preset build: every block at every offset down the body.
 * @returns {Promise<{ diagnostics: import("../core/diagnostics.mjs").Diagnostic[], summary: object }>}
 */
export async function lintTemplate(dir, { strict = false, skipBuild = false, reporter = null, stress = null } = {}) {
  const root = path.resolve(dir);
  if (!isDir(root)) {
    throw new UsageError(`no template directory at ${root}`, {
      exitCode: 2,
      path: root,
      hint: "Pass the directory that holds template.json, or create one with `vx lm template new <customer>/<name>`.",
    });
  }

  const out = [];
  const add = (code, fields) => out.push(mk(code, fields));
  const checks = [];
  const rel = (p) => path.relative(root, p) || path.basename(p);

  const step = async (id, title, fn) => {
    const at = out.length;
    reporter?.step?.(`${id} ${title}`);
    try {
      await fn();
    } catch (err) {
      out.push(fromError(err, "LM-E002", `${id}`));
    }
    const produced = out.slice(at);
    checks.push({
      id,
      title,
      ok: !produced.some((d) => d.severity === "error"),
      errors: produced.filter((d) => d.severity === "error").length,
      warnings: produced.filter((d) => d.severity === "warning").length,
    });
  };

  const summary = {
    dir: root,
    name: null,
    version: null,
    page: null,
    layouts: [],
    blocks: [],
    locales: [],
    presets: [],
    entry: null,
    guide: null,
    inventory: null,
    brand: null,
    build: { ran: false, presets: [], skipped: skipBuild ? "--skip-build" : null },
    checks,
    errors: 0,
    warnings: 0,
  };

  // 1 — the manifest itself.
  const manifestPath = path.join(root, "template.json");
  let manifest = null;
  await step("manifest", "template.json parses and validates", async () => {
    if (!isFile(manifestPath)) {
      add("LM-E002", {
        path: "template.json",
        message: `no template.json in ${root}`,
        hint: "A template source directory starts with template.json; `vx lm template new <customer>/<name>` writes one.",
      });
      return;
    }
    try {
      manifest = readJson(manifestPath);
    } catch (err) {
      add("LM-E002", {
        path: "template.json",
        message: `template.json is not valid JSON: ${err.message}`,
        hint: "Fix the JSON syntax the message points at — a trailing comma or an unquoted key, usually.",
      });
      return;
    }
    summary.name = manifest.name ?? null;
    summary.version = manifest.version ?? null;
    try {
      out.push(...asDiagnostics(await validateManifest(manifest, { dir: root, path: manifestPath })));
    } catch (err) {
      out.push(fromError(err, "LM-E002", "template.json"));
    }
  });

  if (!manifest) {
    return finish(out, summary, strict);
  }

  // 2 — every path the manifest promises exists on disk.
  await step("files", "referenced files exist", async () => {
    const need = (relPath, pointer, what, code = "LM-E112") => {
      if (!relPath) return;
      const abs = path.join(root, relPath);
      if (isFile(abs)) return;
      add(code, {
        path: `template.json#${pointer}`,
        message: `${what} "${relPath}" does not exist under ${root}`,
        hint: `Create ${relPath}, or point ${pointer} at the file you actually ship.`,
      });
    };
    need(manifest.entry, "/entry", "entry module", "LM-E112");
    need(manifest.schema, "/schema", "content schema", "LM-E112");
    if (!manifest.guide) {
      add("LM-E107", {
        path: "template.json#/guide",
        message: "the manifest declares no authoring guide",
        hint: "Add `guide: \"SKILL.md\"` and write the guide; `vx lm skill` appends the generated reference to it.",
      });
    } else if (!isFile(path.join(root, manifest.guide))) {
      add("LM-E107", {
        path: `template.json#/guide`,
        message: `authoring guide "${manifest.guide}" does not exist`,
        hint: "Write the guide at that path — it is what an authoring agent reads before it writes a single page.",
      });
    }
    for (const [i, loc] of (manifest.locales ?? []).entries()) {
      need(loc?.labels, `/locales/${i}/labels`, `labels file for locale "${loc?.code}"`);
    }
    for (const [i, font] of (manifest.fonts ?? []).entries()) {
      need(font?.file, `/fonts/${i}/file`, `font file for ${font?.family} ${font?.weight ?? ""}`.trim());
    }
    for (const [i, preset] of (manifest.presets ?? []).entries()) {
      need(preset?.file, `/presets/${i}/file`, `preset "${preset?.id}"`);
    }
    if (manifest.assetsRoot && !isDir(path.join(root, manifest.assetsRoot))) {
      add("LM-E112", {
        path: "template.json#/assetsRoot",
        message: `assets root "${manifest.assetsRoot}" is not a directory`,
        hint: `Create ${manifest.assetsRoot}/, or drop assetsRoot if the template ships no assets.`,
      });
    }
  });

  // 3 — the entry module loads under the build child's hooks and honours the contract.
  let entryMod = null;
  await step("entry", "entry module loads and exports layouts and blocks", async () => {
    const entryRel = manifest.entry;
    if (!entryRel || !isFile(path.join(root, entryRel))) return;
    const loaded = await importEntry(root, entryRel);
    out.push(...loaded.diagnostics);
    if (!loaded.module) {
      // No module and nothing to report means the sandbox itself was unavailable;
      // asserting its exports here would blame the template for that.
      summary.entry = loaded.diagnostics.length ? { loaded: false } : { loaded: false, skipped: "build hooks unavailable" };
      return;
    }
    summary.entry = { loaded: true };
    entryMod = loaded.module;
    for (const name of ["layouts", "blocks"]) {
      const value = entryMod?.[name];
      if (!value || typeof value !== "object") {
        add("LM-E103", {
          path: `${entryRel}#${name}`,
          message: `template contract: missing export "${name}"`,
          hint: `Add \`export const ${name} = { … }\` to ${entryRel}; layouts map a layout id to { render(page, ctx) }, blocks map a block type to (props, theme, ctx) => element.`,
        });
      }
    }
    if (entryMod && "document" in entryMod && typeof entryMod.document !== "function") {
      add("LM-E103", {
        path: `${entryRel}#document`,
        message: "the optional `document` export is not a function",
        hint: "Export `document(spec, ctx)` returning the <Document> props, or remove the export.",
      });
    }
  });

  // 4 — declarations against reality.
  let contentSchema = null;
  await step("vocabulary", "layouts and blocks match the manifest and the schema", async () => {
    if (manifest.schema && isFile(path.join(root, manifest.schema))) {
      try {
        contentSchema = readJson(path.join(root, manifest.schema));
      } catch (err) {
        add("LM-E002", {
          path: manifest.schema,
          message: `content schema is not valid JSON: ${err.message}`,
          hint: "Fix the JSON syntax; the schema is read by `check`, `vocab` and the skill generator.",
        });
      }
    }
    const declared = (manifest.layouts ?? []).map((l) => l?.id).filter(Boolean);
    summary.layouts = declared;
    const exported = entryMod?.layouts ? Object.keys(entryMod.layouts) : null;
    const schemaLayouts = contentSchema?.$defs?.layouts ? Object.keys(contentSchema.$defs.layouts) : null;

    for (const [i, id] of declared.entries()) {
      if (exported && !exported.includes(id)) {
        add("LM-E109", {
          path: `template.json#/layouts/${i}/id`,
          message: `layout "${id}" is declared in the manifest but not exported by ${manifest.entry}`,
          hint: `Add \`${id}: { render(page, ctx) { … } }\` to the layouts export, or drop the layout from the manifest.`,
        });
      }
      if (schemaLayouts && !schemaLayouts.includes(id)) {
        add("LM-E109", {
          path: `${manifest.schema}#/$defs/layouts/${id}`,
          message: `layout "${id}" is declared in the manifest but has no $defs.layouts.${id} in the content schema`,
          hint: `Add a $defs.layouts.${id} object with its required props, so \`check\` can validate a page that uses it.`,
        });
      }
      const layout = manifest.layouts[i];
      if (layout?.role && !ROLES.has(layout.role)) {
        add("LM-E002", {
          path: `template.json#/layouts/${i}/role`,
          message: `layout "${id}" has role "${layout.role}"`,
          hint: "Use one of: cover, contents, body, closing, other.",
        });
      }
    }
    for (const id of exported ?? []) {
      if (!declared.includes(id)) {
        add("LM-E109", {
          path: `${manifest.entry}#layouts.${id}`,
          message: `layout "${id}" is exported but not declared in the manifest`,
          hint: `Add { "id": "${id}", "role": "body", "displayName": "…", "useWhen": "…" } to the manifest's layouts, or delete the export.`,
        });
      }
    }

    const schemaBlocks = contentSchema?.$defs?.blocks ? Object.keys(contentSchema.$defs.blocks) : null;
    const exportedBlocks = entryMod?.blocks ? Object.keys(entryMod.blocks) : null;
    summary.blocks = schemaBlocks ?? exportedBlocks ?? [];
    for (const type of schemaBlocks ?? []) {
      if (exportedBlocks && !exportedBlocks.includes(type)) {
        add("LM-E110", {
          path: `${manifest.schema}#/$defs/blocks/${type}`,
          message: `block "${type}" is in the content schema but not exported by ${manifest.entry}`,
          hint: `Add \`${type}(props, theme, ctx) { … }\` to the blocks export, or remove the $def — a data file using it would fail the build.`,
        });
      }
    }
    for (const type of exportedBlocks ?? []) {
      if (schemaBlocks && !schemaBlocks.includes(type)) {
        add("LM-E110", {
          path: `${manifest.entry}#blocks.${type}`,
          message: `block "${type}" is exported but has no $defs.blocks.${type} in the content schema`,
          hint: `Add the $def with its props and a vx.useWhen line — an undocumented block is invisible to the authoring agent and rejected by \`check\` as LM-E001.`,
        });
      }
    }
  });

  // 5 — label completeness. The localisation bug class LEAD-MAGNET-SYSTEM.md §5 warns about.
  await step("labels", "every label the template prints is defined in every locale", async () => {
    const locales = manifest.locales ?? [];
    summary.locales = locales.map((l) => l?.code).filter(Boolean);
    const tables = new Map();
    for (const [i, loc] of locales.entries()) {
      if (!loc?.labels) continue;
      const abs = path.join(root, loc.labels);
      if (!isFile(abs)) continue;
      try {
        const table = readJson(abs);
        tables.set(loc.code ?? `#${i}`, { file: loc.labels, table });
      } catch (err) {
        add("LM-E002", {
          path: loc.labels,
          message: `labels file for "${loc?.code}" is not valid JSON: ${err.message}`,
          hint: "Fix the JSON syntax; the locale cannot load without it.",
        });
      }
    }
    const union = new Set();
    for (const { table } of tables.values()) for (const key of Object.keys(table)) union.add(key);

    const owners = new Map([...union].map((key) => [key, [...tables].filter(([, v]) => key in v.table).map(([c]) => c)]));
    for (const [code, { file, table }] of tables) {
      for (const key of union) {
        const has = owners.get(key);
        if (key in table) {
          // A key a single locale carries is dead weight or a missed translation,
          // not the gap that LM-E111 describes.
          if (has.length === 1 && tables.size > 1) {
            add("LM-W009", {
              path: `${file}#/${key}`,
              message: `label "${key}" exists only in locale "${code}"`,
              hint: `Either add "${key}" to the other locale files or delete it — a key one locale alone carries is dead weight or a missed translation.`,
            });
          }
          continue;
        }
        if (has.length < 2) continue;
        add("LM-E111", {
          path: `${file}#/${key}`,
          message: `label "${key}" is defined in ${has.join(", ")} but missing from locale "${code}"`,
          hint: `Add "${key}" to ${file}. Anything the template prints that a locale cannot override is a localisation bug waiting to happen (LEAD-MAGNET-SYSTEM.md §5).`,
        });
      }
    }

    const used = new Map();
    for (const file of walkSources(root)) {
      let src;
      try { src = fs.readFileSync(file, "utf8"); } catch { continue; }
      const record = (key, index) => {
        if (NOT_A_LABEL.has(key)) return;
        if (!used.has(key)) {
          const line = src.slice(0, index).split("\n").length;
          used.set(key, `${rel(file)}:${line}`);
        }
      };
      for (const m of src.matchAll(/\blabels\.([A-Za-z_$][\w$]*)/g)) record(m[1], m.index);
      for (const m of src.matchAll(/\blabels\[\s*["'`]([^"'`]+)["'`]\s*\]/g)) record(m[1], m.index);
      for (const m of src.matchAll(/\bL\.([A-Za-z_$][\w$]*)/g)) record(m[1], m.index);
      for (const m of src.matchAll(/\bL\[\s*["'`]([^"'`]+)["'`]\s*\]/g)) record(m[1], m.index);
    }
    for (const [key, where] of used) {
      for (const [code, { file, table }] of tables) {
        if (key in table) continue;
        add("LM-E111", {
          path: `${file}#/${key}`,
          message: `the template reads labels.${key} (${where}) but locale "${code}" does not define it`,
          hint: `Add "${key}" to ${file}. A string the renderer prints that no locale defines cannot be translated and cannot be overridden per data file — the localisation bug class LEAD-MAGNET-SYSTEM.md §5 warns about.`,
        });
      }
    }
    summary.labels = { defined: [...union].sort(), read: [...used.keys()].sort() };
  });

  // 6 — editorial rules (FR-027).
  await step("editorial", "editorial rules are declared and answerable", async () => {
    const rules = manifest.editorial;
    if (!Array.isArray(rules) || rules.length === 0) {
      add("LM-E002", {
        path: "template.json#/editorial",
        message: "the manifest declares no editorial rules",
        hint: 'Add editorial: [{ id, rule, question, type: "boolean"|"score", appliesTo: ["body"] }] — the skill, the review tool and the evals all derive from this one list.',
      });
      return;
    }
    const roles = new Set((manifest.layouts ?? []).map((l) => l?.role).filter(Boolean));
    const seen = new Set();
    for (const [i, r] of rules.entries()) {
      const at = `template.json#/editorial/${i}`;
      for (const field of ["id", "rule", "question", "type"]) {
        if (!r?.[field] || typeof r[field] !== "string") {
          add("LM-E002", {
            path: `${at}/${field}`,
            message: `editorial rule ${i} has no "${field}"`,
            hint: `Give every rule an id, the rule in one sentence, the yes/no or scored question a reviewer answers, and type "boolean" or "score".`,
          });
        }
      }
      if (r?.id) {
        if (seen.has(r.id)) {
          add("LM-E002", { path: `${at}/id`, message: `duplicate editorial rule id "${r.id}"`, hint: "Rule ids are referenced by review findings and evals; make each one unique." });
        }
        seen.add(r.id);
      }
      if (r?.type && r.type !== "boolean" && r.type !== "score") {
        add("LM-E002", { path: `${at}/type`, message: `editorial rule "${r.id}" has type "${r.type}"`, hint: 'Use "boolean" for a yes/no question or "score" with criteria and a threshold.' });
      }
      if (!Array.isArray(r?.appliesTo) || r.appliesTo.length === 0) {
        add("LM-E002", {
          path: `${at}/appliesTo`,
          message: `editorial rule "${r?.id ?? i}" does not say which pages it applies to`,
          hint: `Add appliesTo: ["body"] — one or more of the roles this template declares: ${[...roles].join(", ") || "cover, contents, body, closing, other"}.`,
        });
      } else {
        for (const role of r.appliesTo) {
          if (!ROLES.has(role)) {
            add("LM-E002", { path: `${at}/appliesTo`, message: `editorial rule "${r.id}" applies to unknown role "${role}"`, hint: "Roles are cover, contents, body, closing, other." });
          } else if (roles.size && !roles.has(role)) {
            add("LM-E108", {
              path: `${at}/appliesTo`,
              message: `editorial rule "${r.id}" applies to role "${role}", which no layout of this template has`,
              hint: `The rule can never fire. Point it at one of the roles this template renders: ${[...roles].join(", ")}.`,
            });
          }
        }
      }
      if (r?.type === "score") {
        if (!Array.isArray(r.criteria) || r.criteria.length < 2) {
          add("LM-E108", {
            path: `${at}/criteria`,
            message: `scored rule "${r.id}" has no criteria ladder`,
            hint: 'Add criteria: ["decorative", "supportive", "load-bearing"] — the named steps a reviewer picks between.',
          });
        }
        if (typeof r.threshold !== "number" || r.threshold <= 0 || r.threshold > 1) {
          add("LM-E108", {
            path: `${at}/threshold`,
            message: `scored rule "${r.id}" has no usable threshold`,
            hint: "Add threshold as a number between 0 and 1 — the score below which the finding is raised.",
          });
        }
      }
    }
    try {
      out.push(...asDiagnostics(await checkEditorialRules(manifest, { dir: root, path: manifestPath })));
    } catch (err) {
      out.push(fromError(err, "LM-E108", "template.json#/editorial"));
    }
  });

  // 7 — the hand-written guide.
  await step("guide", "the authoring guide is worth reading", async () => {
    if (!manifest.guide) return;
    const abs = path.join(root, manifest.guide);
    if (!isFile(abs)) return;
    const text = fs.readFileSync(abs, "utf8");
    const words = countWords(text);
    const hasMarker = text.includes("<!-- vx:reference -->");
    summary.guide = { file: manifest.guide, words, hasMarker };
    if (words < 400) {
      add("LM-W017", {
        path: manifest.guide,
        message: `the authoring guide is ${words} words; a usable one runs to at least 400`,
        hint: "Cover the page anatomy, when to reach for each layout, the editorial rules in prose, and one worked example. The generated reference covers the mechanics — this part carries the judgement.",
      });
    }
    if (!hasMarker) {
      add("LM-W017", {
        path: manifest.guide,
        message: "the authoring guide has no <!-- vx:reference --> marker",
        hint: "Add `<!-- vx:reference -->` where the generated layout/block reference belongs; without it `vx lm skill` appends the reference to the end of the file instead.",
      });
    }
  });

  // 8 — presets exercise the vocabulary.
  await step("presets", "every block is exercised by a preset", async () => {
    const presets = manifest.presets ?? [];
    const usedTypes = new Set();
    const usedLayouts = new Set();
    for (const [i, preset] of presets.entries()) {
      const abs = path.join(root, preset?.file ?? "");
      if (!preset?.file || !isFile(abs)) continue;
      let data;
      try {
        data = readJson(abs);
      } catch (err) {
        add("LM-E201", {
          path: preset.file,
          message: `preset "${preset.id}" is not valid JSON: ${err.message}`,
          hint: "Fix the JSON syntax; a preset is an ordinary data file and must parse.",
        });
        continue;
      }
      for (const page of data.pages ?? []) if (page?.layout) usedLayouts.add(page.layout);
      collectBlockTypes(data.pages ?? [], usedTypes);
      summary.presets.push({ id: preset.id, file: preset.file, pages: (data.pages ?? []).length });
      if (!Array.isArray(data.pages) || data.pages.length === 0) {
        add("LM-E002", {
          path: `${preset.file}#/pages`,
          message: `preset "${preset.id}" has no pages`,
          hint: "A preset is the shape an author duplicates; give it the full page sequence with placeholder copy.",
        });
      }
      if (!preset.displayName) {
        add("LM-W018", {
          path: `template.json#/presets/${i}/displayName`,
          message: `preset "${preset.id}" has no displayName`,
          hint: "Name it — `vx lm new --preset` lists presets by display name.",
        });
      }
    }
    for (const type of summary.blocks) {
      if (usedTypes.has(type)) continue;
      add("LM-W008", {
        path: `${manifest.schema}#/$defs/blocks/${type}`,
        message: `block "${type}" is not used by any preset`,
        hint: `Add one ${type} block to a preset. An unexercised block is an untested block: nothing in \`pack\` renders it, so it breaks the first time an author reaches for it.`,
      });
    }
    for (const id of summary.layouts) {
      if (usedLayouts.has(id) || presets.length === 0) continue;
      add("LM-W008", {
        path: `${manifest.schema}#/$defs/layouts/${id}`,
        message: `layout "${id}" is not used by any preset`,
        hint: `Add a page with layout "${id}" to a preset so \`pack\` renders it on every build.`,
      });
    }
  });

  // 9 — content-schema quality. An agent authoring from this schema needs the vx metadata.
  await step("schema", "the content schema teaches the authoring agent", async () => {
    if (!contentSchema) return;
    const blocks = contentSchema.$defs?.blocks ?? {};
    for (const [type, def] of Object.entries(blocks)) {
      const at = `${manifest.schema}#/$defs/blocks/${type}`;
      if (!def?.vx?.useWhen) {
        add("LM-W018", {
          path: `${at}/vx/useWhen`,
          message: `block "${type}" has no vx.useWhen line`,
          hint: `Add vx: { useWhen: "one line: when to reach for ${type}" }. It is what the skill and \`vx lm vocab\` show the agent choosing between blocks.`,
        });
      }
      if (!def?.description) {
        add("LM-W018", {
          path: `${at}/description`,
          message: `block "${type}" has no description`,
          hint: "Describe what the block draws in one sentence; it is printed next to the props in the generated reference.",
        });
      }
      if (!Array.isArray(def?.required) || !def.required.includes("type")) {
        add("LM-W018", {
          path: `${at}/required`,
          message: `block "${type}" does not require its own "type" discriminator`,
          hint: `Add required: ["type", …] and properties.type = { "const": "${type}" } so a mistyped block is caught as LM-E001 rather than silently validating.`,
        });
      }
      reportCopyProps(def, at, type, add);
    }
    const layouts = contentSchema.$defs?.layouts ?? {};
    for (const [id, def] of Object.entries(layouts)) {
      const at = `${manifest.schema}#/$defs/layouts/${id}`;
      if (!Array.isArray(def?.required) || def.required.length === 0) {
        add("LM-W018", {
          path: `${at}/required`,
          message: `layout "${id}" lists no required props`,
          hint: `Add required: ["id", "layout", …] naming the fields the layout cannot render without; a missing one then fails as LM-E002 with a pointer instead of an empty page.`,
        });
      }
      if (!def?.vx?.useWhen && !def?.description) {
        add("LM-W018", {
          path: `${at}/vx/useWhen`,
          message: `layout "${id}" has neither a description nor a vx.useWhen line`,
          hint: "Say in one line when an author should reach for this layout; the manifest's useWhen and the schema's should agree.",
        });
      }
      reportCopyProps(def, at, id, add);
    }
  });

  // 10 — geometry sanity.
  await step("geometry", "the page geometry leaves a body to write into", async () => {
    const page = manifest.page ?? {};
    const size = pageGeometry(page);
    if (!size) {
      add("LM-E002", {
        path: "template.json#/page/size",
        message: `page size ${JSON.stringify(page.size)} is not A4, Letter or { w, h } in points`,
        hint: 'Set "A4", "Letter", or { "w": 612, "h": 792 } — points, not millimetres.',
      });
      return;
    }
    const margin = Number(page.margin);
    summary.page = { size: page.size, ...size, margin, bodyTop: page.bodyTop, bodyBottom: page.bodyBottom };
    if (!Number.isFinite(margin) || margin <= 0) {
      add("LM-E002", {
        path: "template.json#/page/margin",
        message: `page margin is ${JSON.stringify(page.margin)}`,
        hint: "Set a positive margin in points; 48–64 pt reads well on both A4 and Letter.",
      });
    } else if (size.w - margin * 2 < 200) {
      add("LM-E002", {
        path: "template.json#/page/margin",
        message: `margin ${margin} pt leaves a content width of ${(size.w - margin * 2).toFixed(2)} pt`,
        hint: "Cut the margin — a body column narrower than 200 pt cannot hold a line of prose.",
      });
    }
    const budgets = [];
    const complained = new Set();
    for (const [i, layout] of (manifest.layouts ?? []).entries()) {
      const top = Number(layout?.body?.top ?? page.bodyTop);
      const bottom = Number(layout?.body?.bottom ?? page.bodyBottom);
      const at = layout?.body ? `template.json#/layouts/${i}/body` : "template.json#/page";
      if (!Number.isFinite(top) || !Number.isFinite(bottom)) {
        add("LM-E002", {
          path: at,
          message: `layout "${layout?.id}" has no usable body box (top ${JSON.stringify(top)}, bottom ${JSON.stringify(bottom)})`,
          hint: "Set page.bodyTop and page.bodyBottom in points, or override them per layout with body: { top, bottom }.",
        });
        continue;
      }
      const budget = size.h - top - bottom;
      budgets.push({ id: layout?.id, budget: Number(budget.toFixed(2)) });
      if (budget > 200 || complained.has(at)) continue;
      complained.add(at);
      const who = layout?.body
        ? `layout "${layout.id}"`
        : `the page default (layouts ${(manifest.layouts ?? []).filter((l) => !l?.body).map((l) => l?.id).join(", ")})`;
      if (budget <= 0) {
        add("LM-E002", {
          path: at,
          message: `${who}: bodyTop ${top} + bodyBottom ${bottom} exceeds the page height ${size.h}`,
          hint: "Cut the header or footer reserve until top + bottom is well under the page height.",
        });
      } else {
        add("LM-E002", {
          path: at,
          message: `${who} has a body budget of ${budget.toFixed(2)} pt`,
          hint: "A page that can hold less than 200 pt of content spills on the first real paragraph; reduce bodyTop/bodyBottom.",
        });
      }
    }
    if (summary.page) summary.page.budgets = budgets;
    const covers = (manifest.layouts ?? []).filter((l) => l?.role === "cover");
    if (covers.length > 1) {
      add("LM-W013", {
        path: "template.json#/layouts",
        message: `${covers.length} layouts claim role "cover" (${covers.map((l) => l.id).join(", ")})`,
        hint: "A document has one cover; give the others role \"other\" so the contents derivation and the editorial rules stay unambiguous.",
      });
    }
    if (!(manifest.layouts ?? []).some((l) => l?.role === "cover")) {
      add("LM-W013", {
        path: "template.json#/layouts",
        message: 'no layout has role "cover"',
        hint: 'Mark the opening layout role: "cover" — roles drive the contents listing and which editorial rules apply.',
      });
    }
  });

  // 11 — the asset inventory: every piece of the design's art is a file here or a recorded
  // decision, and every file under the assets root is on the list (src/pkg/inventory.mjs).
  await step("inventory", "the asset inventory accounts for every asset", async () => {
    const result = checkInventory(root, manifest);
    summary.inventory = result.summary;
    out.push(...result.diagnostics);
  });

  // 12 — the brand template.json names resolves and reads. Pack embeds it; checking here says
  // so under its own name, and also under --skip-build.
  let brandFailed = false;
  if (typeof manifest?.brand === "string") {
    await step("brand", "the brand resolves and reads", async () => {
      const { embedBrand } = await import("../brand/embed.mjs");
      const embedded = await embedBrand(root, manifest.brand);
      out.push(...embedded.diagnostics);
      brandFailed = embedded.ref === null;
      if (embedded.ref) {
        summary.brand = { ref: embedded.ref.ref, name: embedded.ref.name, version: embedded.ref.version, files: embedded.entries.length };
      }
    });
  }

  // 13 — does it actually render.
  if (!skipBuild && brandFailed) {
    summary.build = { ...summary.build, skipped: "the brand did not resolve" };
  } else if (!skipBuild) {
    // --stress sweeps the package this step packs, so the step hands it over rather than
    // deleting it, and it goes once the sweep is done.
    const hold = { packed: null };
    try {
      await step("build", "the template packs and every preset builds", async () => {
        const result = await packAndBuild(root, manifest, reporter ?? silentReporter, { hold: stress ? hold : null });
        summary.build = { ...summary.build, ...result.build };
        out.push(...result.diagnostics);
      });

      // 12 — every block at every offset down the body (--stress).
      if (stress) {
        await step("stress", "every block holds at every offset down the body", async () => {
          if (!hold.packed) {
            summary.stress = { ran: false, skipped: summary.build.skipped ?? "the template did not pack" };
            return;
          }
          const { stressTemplate } = await import("./stress.mjs");
          const result = await stressTemplate({
            root,
            manifest,
            packageFile: hold.packed.file,
            blockTypes: summary.blocks,
            step: stress.step,
            jobs: stress.jobs,
            reporter,
          });
          summary.stress = result.summary;
          out.push(...result.diagnostics);
        });
      }
    } finally {
      await hold.packed?.dispose();
    }
  }

  return finish(out, summary, strict);
}

function reportCopyProps(def, at, name, add) {
  const props = def?.properties;
  if (!props || typeof props !== "object") return;
  for (const [prop, spec] of Object.entries(props)) {
    if (!spec || typeof spec !== "object") continue;
    if (spec.vx?.text || spec.vx?.derived || "const" in spec || spec.enum) continue;
    const isString = spec.type === "string";
    const isStringArray = spec.type === "array" && spec.items?.type === "string" && !spec.items?.vx?.text;
    if (isString && COPY_PROPS.has(prop)) {
      add("LM-W019", {
        path: `${at}/properties/${prop}`,
        message: `"${name}.${prop}" looks like copy but is not marked vx.text`,
        hint: `Add vx: { text: true } (or vx: { derived: true } if the agent may author it). The fidelity check FR-049 only looks at properties marked vx.text, so an unmarked one is silently skipped and a rewritten sentence ships unnoticed.`,
      });
    } else if (isStringArray && COPY_ARRAYS.has(prop)) {
      add("LM-W019", {
        path: `${at}/properties/${prop}/items`,
        message: `"${name}.${prop}[]" is a list of copy but is not marked vx.text`,
        hint: `Add vx: { text: true } on the items schema so --source fidelity covers each line; unmarked strings are skipped by FR-049.`,
      });
    }
  }
}

async function importEntry(root, entryRel) {
  const diagnostics = [];
  const entryAbs = path.join(root, entryRel);
  let handle = null;
  let hooked = true;
  try {
    const { makeHooks } = await import("../build/hooks.mjs");
    handle = registerHooks(makeHooks(root, ENGINE_ROOT));
  } catch (err) {
    // Without the build hooks the entry still loads, it just loads unsandboxed:
    // a worse check, never a lint failure of the template.
    if (err?.code !== "ERR_MODULE_NOT_FOUND") throw err;
    hooked = false;
  }
  const globals = ["fetch", "XMLHttpRequest", "WebSocket"];
  const saved = new Map(globals.map((k) => [k, globalThis[k]]));
  const deny = (what) => () => {
    throw new VxError(`template attempted I/O: ${what}()`, {
      code: "LM-E104",
      meta: { call: `${what}()` },
      hint: `The template called ${what}() while loading. Templates are pure: everything they need arrives through ctx.`,
    });
  };
  for (const key of globals) {
    try { globalThis[key] = deny(key); } catch { /* frozen global, leave it */ }
  }
  try {
    const url = `${pathToFileURL(entryAbs).href}?vx-lint=${Date.now()}`;
    return { module: await import(url), diagnostics };
  } catch (err) {
    const d = classifyEntryError(err, root, entryRel, hooked);
    if (d) diagnostics.push(d);
    return { module: null, diagnostics };
  } finally {
    for (const [key, value] of saved) {
      try { globalThis[key] = value; } catch { /* as above */ }
    }
    handle?.deregister?.();
  }
}

function classifyEntryError(err, root, entryRel, hooked = true) {
  const frame = String(err?.stack ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.includes(root) && !l.includes("/src/"));
  const where = (frame
    ? frame.replace(/^at\s+/, "").replace(new RegExp(`.*${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`), "")
    : entryRel).replace(/\?vx-lint=\d+/, "");
  if (err?.code === "LM-E104" || /attempted I\/O|attempted network/i.test(err?.message ?? "")) {
    const call = err?.meta?.call
      ?? err?.meta?.specifier
      ?? err?.path
      ?? (/\b(node:fs\/promises|node:fs|fs|fetch|child_process|net|https?|dgram|node:vm|node:worker_threads)\b/.exec(err?.message ?? "")?.[1] ?? "an I/O API");
    return mk("LM-E104", {
      path: where,
      message: `the entry module reached for ${call} while loading (${where})`,
      hint: "Templates never touch the filesystem or the network. Resolve assets with ctx.asset(rel) and fonts with ctx.font(rel) inside render, and move any module-scope file read into the data file or tokens.json.",
    });
  }
  if (err?.code === "ERR_MODULE_NOT_FOUND") {
    const spec = /Cannot find (?:module|package) '([^']+)'/.exec(err.message)?.[1] ?? "a module";
    // Bare specifiers only resolve through the build hooks; without them the
    // failure says nothing about the template.
    if (!hooked && !/^[./]/.test(spec)) return null;
    return mk("LM-E112", {
      path: entryRel,
      message: `the entry module imports "${spec}", which does not resolve`,
      hint: "Ship the file inside the template directory, or import a bare specifier the engine already provides (react, @react-pdf/renderer). A template has no node_modules of its own.",
    });
  }
  return mk("LM-E103", {
    path: where,
    message: `the entry module threw while loading: ${err?.message ?? String(err)}`,
    hint: "Module scope must be side-effect free beyond font registration and constants; move work into render(page, ctx).",
  });
}

// Pack to a throwaway .lm with presets skipped (pack would otherwise build them
// itself and we want the per-preset detail), then build each preset from it. With a
// `hold`, the packed file is handed over (`hold.packed`) and the caller disposes of it.
async function packAndBuild(root, manifest, reporter, { hold = null } = {}) {
  const diagnostics = [];
  const build = { ran: false, presets: [], skipped: null };
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "vx-lint-"));
  try {
    let cmdPack;
    try {
      ({ cmdPack } = await import("./pack.mjs"));
    } catch (err) {
      if (err?.code !== "ERR_MODULE_NOT_FOUND") throw err;
      build.skipped = "pack unavailable";
      return { diagnostics, build };
    }
    const packCtx = {
      args: {
        values: { out: tmp, "skip-presets": true, skipPresets: true, deterministic: true },
        positionals: [root],
      },
      reporter: silentReporter,
      cwd: root,
      env: process.env,
    };
    const packed = await cmdPack(packCtx);
    diagnostics.push(...(packed?.diagnostics ?? []));
    const file = packed?.payload?.file
      ?? packed?.payload?.package
      ?? (await fsp.readdir(tmp)).filter((f) => f.endsWith(".lm")).map((f) => path.join(tmp, f))[0];
    if (packed?.exitCode !== 0 || !file || !isFile(file)) {
      if (!diagnostics.some((d) => d.severity === "error")) {
        diagnostics.push(mk("LM-E103", {
          path: "template.json",
          message: "the template did not pack, so no preset could be built",
          hint: "Fix the errors above and run `vx lm pack <dir>` directly to see the packer's own output.",
        }));
      }
      build.skipped = "pack failed";
      return { diagnostics, build };
    }

    let buildOne;
    try {
      ({ buildOne } = await import("../build/index.mjs"));
    } catch (err) {
      if (err?.code !== "ERR_MODULE_NOT_FOUND") throw err;
      build.skipped = "build unavailable";
      return { diagnostics, build };
    }
    if (typeof buildOne !== "function") {
      build.skipped = "build unavailable";
      return { diagnostics, build };
    }

    if (hold) hold.packed = { file, dispose: () => fsp.rm(tmp, { recursive: true, force: true }) };
    build.ran = true;
    for (const preset of manifest.presets ?? []) {
      const dataFile = path.join(root, preset?.file ?? "");
      if (!preset?.file || !isFile(dataFile)) continue;
      const outDir = path.join(tmp, "out", preset.id ?? "preset");
      await fsp.mkdir(outDir, { recursive: true });
      reporter?.step?.(`building preset ${preset.id}`);
      try {
        const res = await invokeBuildOne(buildOne, { packageFile: file, dataFile, outDir });
        const report = res?.report ?? res ?? {};
        const presetDiags = (res?.diagnostics ?? report.diagnostics ?? []).map((d) => ({
          ...d,
          path: d.path ? `${preset.file} ${d.path}` : preset.file,
        }));
        diagnostics.push(...presetDiags);
        for (const spill of report.overflow ?? []) {
          if (presetDiags.some((d) => d.code === "LM-E004" && String(d.message).includes(spill.id))) continue;
          diagnostics.push(mk("LM-E004", {
            path: `${preset.file}#/pages`,
            message: `preset "${preset.id}": entry "${spill.id}" (layout "${spill.layout}") spans pages ${spill.pages?.join("–")} (body budget ${spill.budgetPt} pt)`,
            hint: "Cut copy from the preset page, set dense: true on a check block, or move a block to the next page. A preset that spills ships a broken starting point to every author.",
          }));
        }
        build.presets.push({
          id: preset.id,
          pages: report.total ?? null,
          overflow: (report.overflow ?? []).map((o) => o.id),
          errors: presetDiags.filter((d) => d.severity === "error").length,
        });
      } catch (err) {
        // A throw the build could not name is a layout or a block that broke mid-render: the
        // template did not keep its side of the contract (LM-E103).
        build.presets.push({ id: preset.id, pages: null, overflow: [], errors: 1 });
        diagnostics.push(err?.code && /^LM-/.test(err.code)
          ? fromError(err, "LM-E103", preset.file)
          : mk("LM-E103", {
            path: preset.file,
            message: `preset "${preset.id}" failed to build: ${err?.message ?? String(err)}`,
            hint: "Run `vx lm build` against the preset with --verbose to see the child's stderr; a throw from a layout or a block is the usual cause.",
          }));
      }
    }
    return { diagnostics, build };
  } finally {
    if (!hold?.packed) await fsp.rm(tmp, { recursive: true, force: true });
  }
}

// buildOne's shape is the build module's business; accept the object form and the
// positional form so lint keeps working either way.
async function invokeBuildOne(buildOne, args) {
  const head = buildOne.toString().slice(0, buildOne.toString().indexOf(")") + 1);
  const objectFirst = /\(\s*\{/.test(head);
  const call = (object) => (object
    ? buildOne({ ...args, options: {} })
    : buildOne(args.packageFile, args.dataFile, { outDir: args.outDir }));
  try {
    return await call(objectFirst);
  } catch (err) {
    if (err instanceof TypeError) return await call(!objectFirst);
    throw err;
  }
}

function finish(diagnostics, summary, strict) {
  // The build step packs the template, and pack runs this lint again (with --skip-build) before it
  // writes anything, so every finding above comes back a second time from there. Say each once.
  const seen = new Set();
  const once = diagnostics.filter((d) => {
    const key = JSON.stringify([d.code, d.path ?? null, d.message]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  let list = applyStrict(once, strict);
  if (strict) {
    // For a template coder --strict means "nothing amber ships".
    list = list.map((d) => (d.severity === "warning" ? { ...d, severity: "error" } : d));
  }
  summary.errors = list.filter((d) => d.severity === "error").length;
  summary.warnings = list.filter((d) => d.severity === "warning").length;
  return { diagnostics: list, summary };
}

// --stress and the two flags that only mean something with it. A flag that would be silently
// ignored is a usage error everywhere else in the CLI, so --stress-step or --jobs alone is one.
// The defaults (24 pt, one block per CPU) are src/pkg/stress.mjs's, which loads only under --stress.
function stressOptions(values, { skipBuild }) {
  const step = values["stress-step"] ?? values.stressStep;
  const jobs = values.jobs;
  if (!values.stress) {
    const stray = step !== undefined ? "--stress-step" : jobs !== undefined ? "--jobs" : null;
    if (stray) {
      throw new UsageError(`${stray} only applies to --stress`, {
        hint: `Add --stress to sweep every block down the body, or drop ${stray}.`,
      });
    }
    return null;
  }
  if (skipBuild) {
    throw new UsageError("--stress and --skip-build cannot be combined", {
      hint: "--stress renders every block from the template the build step packs; drop --skip-build.",
    });
  }
  if (step !== undefined && !(step >= 1)) {
    throw new UsageError(`--stress-step must be at least 1 pt, got ${step}`, {
      hint: "Pass the distance between two offsets in points, for example --stress-step 12.",
    });
  }
  if (jobs !== undefined && !(jobs >= 1)) {
    throw new UsageError(`--jobs must be at least 1, got ${jobs}`, {
      hint: "Pass how many blocks to sweep at once, for example --jobs 4.",
    });
  }
  return { step: step ?? null, jobs: jobs ?? null };
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdTemplateCheck(ctx) {
  const { args, reporter, cwd } = ctx;
  const dir = path.resolve(cwd ?? process.cwd(), args.positionals[0] ?? ".");
  const strict = Boolean(args.values.strict);
  const skipBuild = Boolean(args.values["skip-build"] ?? args.values.skipBuild);
  const stress = stressOptions(args.values, { skipBuild });

  const { diagnostics, summary } = await lintTemplate(dir, { strict, skipBuild, reporter, stress });
  const exitCode = exitCodeFor(diagnostics);

  if (!reporter.isJson) {
    const errors = diagnostics.filter((d) => d.severity === "error").length;
    const warnings = diagnostics.filter((d) => d.severity === "warning").length;
    const label = summary.name ? `${summary.name}@${summary.version ?? "?"}` : path.basename(dir);
    reporter.info("");
    reporter.info(`${label} — ${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}`);
    for (const check of summary.checks) {
      reporter.info(`  ${check.ok ? "ok  " : "fail"}  ${check.id.padEnd(11)} ${check.title}`);
    }
    if (summary.build?.ran) {
      for (const preset of summary.build.presets) {
        reporter.info(`  preset ${preset.id}: ${preset.pages ?? "?"} pages${preset.overflow.length ? `, overflow on ${preset.overflow.join(", ")}` : ""}`);
      }
    } else if (summary.build?.skipped) {
      reporter.info(`  build skipped (${summary.build.skipped})`);
    }
    if (summary.stress?.ran) {
      const { formatStress } = await import("./stress.mjs");
      reporter.info("");
      for (const line of formatStress(summary.stress, { colour: reporter.colour })) reporter.info(`  ${line}`);
    } else if (summary.stress?.skipped) {
      reporter.info(`  stress skipped (${summary.stress.skipped})`);
    }
    reporter.info("");
    reporter.info(errors === 0
      ? `clean. next: vx lm pack ${path.relative(cwd ?? process.cwd(), dir) || "."}`
      : "fix the errors above, then run `vx lm template check` again.");
  }

  return {
    exitCode,
    diagnostics,
    payload: {
      dir,
      name: summary.name,
      version: summary.version,
      page: summary.page,
      layouts: summary.layouts,
      blocks: summary.blocks,
      locales: summary.locales,
      presets: summary.presets,
      entry: summary.entry,
      labels: summary.labels ?? null,
      guide: summary.guide,
      inventory: summary.inventory,
      build: summary.build,
      // Present only under --stress: without it the document is what it always was.
      ...(summary.stress ? { stress: summary.stress } : {}),
      checks: summary.checks,
      errors: summary.errors,
      warnings: summary.warnings,
      ok: exitCode === 0,
    },
  };
}
