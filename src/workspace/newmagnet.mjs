import fs from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import semver from "semver";
import { CheckError, UsageError } from "../core/errors.mjs";
import { exitCodeFor } from "../core/diagnostics.mjs";
import { loadPackage } from "../pkg/load.mjs";
import { assetFieldVerdict } from "../check/rules.mjs";
import { initWorkspace } from "./init.mjs";
import { findWorkspace, resolveLocale, resolveTemplate, shadowDiagnostics } from "./resolve.mjs";

const NOOP = { step() {}, info() {}, warn() {} };

/** The vocabulary an author meets on the first page of every guide. */
const COMMON_BLOCKS = ["p", "h", "list", "check", "callout"];

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const PROP_HINTS = {
  title: "the page title, one line",
  shortTitle: "the running head, two or three words",
  subtitle: "the subtitle",
  kicker: "the eyebrow line above the title",
  lede: "the standfirst, one or two sentences",
  text: "the copy, taken verbatim from the source",
  label: "the label, two or three words",
  note: "a short note",
  heading: "the heading",
  caption: "the caption",
  quote: "the quoted sentence",
  name: "the name",
  role: "the role",
  value: "the figure",
  unit: "the unit",
  source: "where this figure comes from",
  cta: "the call to action",
  url: "https://example.com",
  href: "https://example.com",
  docTag: "the document tag",
  framework: "the framework this guide covers",
  kind: "the product line",
  author: "the author",
  keywords: "comma-separated keywords",
  version: "the edition, for example 2026.1",
};

/** Props whose copy is the block's own reason for existing; they inherit the block's useWhen. */
const INHERITS_BLOCK_HINT = new Set(["text", "items"]);

const META_HINTS = {
  title: "the document title",
  shortTitle: "the running head, two or three words",
};

function humanise(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
}

function describeProp(name, schema, inherited) {
  const useWhen =
    schema?.vx?.useWhen ??
    schema?.description ??
    (INHERITS_BLOCK_HINT.has(name) ? inherited : null) ??
    PROP_HINTS[name] ??
    `the ${humanise(name)}`;
  return useWhen.trim().replace(/\s+/g, " ").replace(/\.$/, "");
}

const Ajv = Ajv2020.default ?? Ajv2020;
const formats = addFormats.default ?? addFormats;

/** Guidance survived the truncation: "TODO — " plus at least one word of it. */
const GUIDED = /^TODO — \S/u;
const DANGLING = /[\s\u2013\u2014,;:.\-]+$/u;

let propAjv = null;
const VALIDATORS = new WeakMap();

/**
 * A validator for one property's own schema. The scaffold has to know whether a candidate
 * placeholder is acceptable *before* it writes it, and only ajv knows that — a length guess
 * misses `pattern` and `format`.
 */
function validatorFor(schema, root) {
  if (!schema || typeof schema !== "object") return null;
  if (VALIDATORS.has(schema)) return VALIDATORS.get(schema);
  if (!propAjv) {
    propAjv = new Ajv({ allErrors: false, strict: false, allowUnionTypes: true, unicodeRegExp: true });
    formats(propAjv);
    propAjv.addKeyword({ keyword: "vx" });
  }
  let validate = null;
  const { $id: _ignored, ...node } = schema;
  // Local "#/$defs/…" refs only resolve if the definitions travel with the fragment.
  if (root?.$defs && JSON.stringify(node).includes('"$ref"')) node.$defs = root.$defs;
  try {
    validate = propAjv.compile(node);
  } catch {
    validate = null; // a fragment ajv cannot compile is the template's problem, not the scaffold's
  }
  VALIDATORS.set(schema, validate);
  return validate;
}

/** Cut to `max` without leaving half a word or a dangling dash behind. */
function truncateOnWord(text, max) {
  if (!Number.isInteger(max) || text.length <= max) return text;
  let cut = text.slice(0, max);
  if (!/\s/u.test(text[max])) {
    const boundary = cut.search(/\s\S*$/u);
    if (boundary > 0) cut = cut.slice(0, boundary);
  }
  return cut.replace(DANGLING, "");
}

/**
 * FR-013. The guidance is what tells an authoring agent what belongs in the field, so it is only
 * dropped when the field's own schema refuses it: guidance, then bare TODO, then — for chrome the
 * scaffold cannot blank, a ledger hash or a country code — the preset's value.
 *
 * @returns {{ value: unknown, source: "guidance"|"todo"|"preset" }}
 */
export function placeholderFor(propertySchema, guidance, presetValue, root = null, { name = null } = {}) {
  const validate = validatorFor(propertySchema, root);
  const ok = (candidate) => (validate ? validate(candidate) === true : true);

  // An asset reference is a path the engine resolves in the package or the workspace's assets/,
  // so a "TODO — …" string there is not a placeholder the author fills in later — it is a build
  // that fails on the first run (LM-E003), and `check` says so too. The verdict is the one
  // `check` uses: the schema's marking (`vx.asset`, `format`) or the property's name. Keep the
  // preset's path: it is chrome, like a ledger hash or a country code.
  if (assetFieldVerdict(deref(propertySchema, root), name) === "asset") {
    if (presetValue !== undefined && presetValue !== null) return { value: presetValue, source: "preset" };
    return { value: "TODO", source: "todo" };
  }

  const guided = truncateOnWord(`TODO — ${guidance}`, propertySchema?.maxLength ?? null);
  if (GUIDED.test(guided) && ok(guided)) return { value: guided, source: "guidance" };
  if (ok("TODO")) return { value: "TODO", source: "todo" };
  if (presetValue !== undefined && presetValue !== null) return { value: presetValue, source: "preset" };
  return { value: guided, source: "guidance" };
}

function deref(node, root, seen = 0) {
  if (!node || typeof node !== "object" || seen > 8) return node;
  if (typeof node.$ref !== "string") return node;
  const pointer = node.$ref.replace(/^#\//, "").split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  let target = root;
  for (const key of pointer) {
    target = target?.[key];
    if (target === undefined) return node;
  }
  return deref(target, root, seen + 1);
}

/** allOf is the only composition the templates use; a shallow merge is enough to read props off it. */
function flatten(schema, root) {
  const node = deref(schema, root);
  if (!node || !Array.isArray(node.allOf)) return node ?? {};
  const merged = { ...node, properties: { ...(node.properties ?? {}) }, required: [...(node.required ?? [])] };
  for (const part of node.allOf) {
    const sub = flatten(part, root);
    Object.assign(merged, { type: merged.type ?? sub.type });
    Object.assign(merged.properties, sub.properties ?? {});
    merged.required.push(...(sub.required ?? []));
  }
  delete merged.allOf;
  return merged;
}

function kindOf(schema) {
  if (Array.isArray(schema.type)) return schema.type[0];
  if (schema.type) return schema.type;
  if (schema.properties) return "object";
  if (schema.items) return "array";
  if (schema.const !== undefined) return typeof schema.const;
  if (schema.enum) return typeof schema.enum[0];
  return "string";
}

function clamp(n, lo, hi) {
  return Math.min(Math.max(n, lo), hi);
}

const escapeKey = (k) => String(k).replaceAll("~", "~0").replaceAll("/", "~1");

/** A value that satisfies the schema and says, in words, what belongs there. */
function placeholder(rawSchema, preset, { name, root, inherited = null, pointer = "", kept = null }) {
  const schema = flatten(rawSchema ?? {}, root);
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum.includes(preset) ? preset : schema.enum[0];

  switch (kindOf(schema)) {
    case "boolean":
      return typeof preset === "boolean" ? preset : (schema.default ?? false);
    case "number":
    case "integer":
      return typeof preset === "number" ? preset : (schema.default ?? schema.minimum ?? 0);
    case "array": {
      const items = flatten(schema.items ?? {}, root);
      const lo = schema.minItems ?? 1;
      const hi = schema.maxItems ?? Number.MAX_SAFE_INTEGER;
      const count = clamp(Array.isArray(preset) ? preset.length : Math.max(lo, 2), lo, hi);
      const singular = name.replace(/ies$/, "y").replace(/s$/, "");
      return Array.from({ length: count }, (_, i) =>
        placeholder(items, Array.isArray(preset) ? preset[i] : undefined, {
          name: singular,
          root,
          inherited,
          pointer: `${pointer}/${i}`,
          kept,
        }),
      );
    }
    case "object": {
      const props = schema.properties ?? {};
      const required = new Set(schema.required ?? []);
      const presetKeys = preset && typeof preset === "object" && !Array.isArray(preset) ? Object.keys(preset) : [];
      const keys = [
        ...Object.keys(props).filter((k) => required.has(k) || presetKeys.includes(k)),
        ...presetKeys.filter((k) => !(k in props)),
      ];
      const out = {};
      for (const key of keys) {
        out[key] = placeholder(props[key], preset?.[key], {
          name: key,
          root,
          inherited,
          pointer: `${pointer}/${escapeKey(key)}`,
          kept,
        });
      }
      return out;
    }
    default: {
      const { value, source } = placeholderFor(schema, describeProp(name, schema, inherited), preset, root, { name });
      if (source === "preset" && kept) kept.push({ pointer, field: name, value });
      return value;
    }
  }
}

function blockDefs(schema) {
  return schema?.$defs?.blocks ?? {};
}

function scaffoldBlock(type, def, preset, root, { pointer, kept }) {
  const schema = flatten(def ?? {}, root);
  const props = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const presetKeys = preset && typeof preset === "object" ? Object.keys(preset) : [];
  const keys = [
    ...Object.keys(props).filter((k) => k !== "type" && (required.has(k) || presetKeys.includes(k))),
    ...presetKeys.filter((k) => k !== "type" && !(k in props)),
  ];
  const inherited = schema.vx?.useWhen ?? null;
  const out = { type };
  for (const key of keys) {
    out[key] = placeholder(props[key], preset?.[key], {
      name: key,
      root,
      inherited,
      pointer: `${pointer}/${escapeKey(key)}`,
      kept,
    });
  }
  return out;
}

/** A callout that cannot wrap must not close a page (LM-W001); keep the scaffold clean of it. */
function avoidTrailingUnwrappable(types, defs, root) {
  if (types.length < 2) return types;
  const last = types.at(-1);
  if (flatten(defs[last] ?? {}, root)?.vx?.wrap !== false) return types;
  const out = types.slice(0, -1);
  out.splice(out.length - 1, 0, last);
  return out;
}

function scaffoldBlocks(presetBlocks, schema, { pointer, kept }) {
  const defs = blockDefs(schema);
  const list = Array.isArray(presetBlocks) ? presetBlocks : [];
  const used = [...new Set(list.map((b) => b?.type).filter((t) => typeof t === "string" && defs[t]))];
  const extra = COMMON_BLOCKS.filter((t) => defs[t] && !used.includes(t));
  const types = avoidTrailingUnwrappable([...used, ...extra], defs, schema);
  return types.map((t, i) =>
    scaffoldBlock(t, defs[t], list.find((b) => b?.type === t), schema, { pointer: `${pointer}/${i}`, kept }),
  );
}

function scaffoldPage(entry, schema, { pointer, kept }) {
  const layoutSchema = flatten(schema?.$defs?.layouts?.[entry.layout] ?? {}, schema);
  const props = layoutSchema.properties ?? {};
  const required = new Set(layoutSchema.required ?? []);
  const presetKeys = Object.keys(entry).filter((k) => k !== "id" && k !== "layout");
  const keys = [
    ...Object.keys(props).filter((k) => k !== "id" && k !== "layout" && (required.has(k) || presetKeys.includes(k))),
    ...presetKeys.filter((k) => !(k in props)),
  ];
  const out = { id: entry.id, layout: entry.layout };
  for (const key of keys) {
    const at = `${pointer}/${escapeKey(key)}`;
    out[key] =
      key === "blocks"
        ? scaffoldBlocks(entry.blocks, schema, { pointer: at, kept })
        : placeholder(props[key], entry[key], { name: key, root: schema, pointer: at, kept });
  }
  return out;
}

function scaffoldMeta(presetMeta) {
  const entries = Object.entries(presetMeta ?? {});
  if (entries.length === 0) return { title: `TODO — ${META_HINTS.title}` };
  const out = {};
  for (const [key, value] of entries) {
    out[key] = typeof value === "string" ? `TODO — ${META_HINTS[key] ?? describeProp(key, null)}` : value;
  }
  return out;
}

function pickPreset(manifest, id) {
  const presets = Array.isArray(manifest.presets) ? manifest.presets : [];
  if (presets.length === 0) {
    throw new UsageError(`template ${manifest.name}@${manifest.version} ships no presets`, {
      hint: "Run `vx lm vocab` to see the layouts and blocks, and author the pages list by hand.",
    });
  }
  if (!id) return presets.find((p) => p.default) ?? presets[0];
  const preset = presets.find((p) => p.id === id);
  if (preset) return preset;
  throw new UsageError(`unknown preset "${id}"`, {
    hint: `The template carries: ${presets.map((p) => p.id).join(", ")}.`,
  });
}

function readJson(file, what) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (cause) {
    throw new UsageError(`${what} not found in the package: ${file}`, {
      path: file,
      hint: "Re-pack the template; the manifest points at a file the archive does not carry.",
      cause,
    });
  }
  try {
    return JSON.parse(raw);
  } catch (cause) {
    throw new UsageError(`${what} is not valid JSON: ${cause.message}`, { path: file, hint: "Re-pack the template.", cause });
  }
}

function relPosix(root, target) {
  return path.relative(root, target).split(path.sep).join("/");
}

function isInside(root, target) {
  const r = path.relative(root, target);
  return r !== "" && !r.startsWith("..") && !path.isAbsolute(r);
}

function placeSource(source, { root, cwd, contentDir, force }) {
  const abs = path.resolve(cwd, source);
  if (!fs.existsSync(abs)) {
    throw new UsageError(`source file not found: ${abs}`, {
      path: abs,
      hint: "Pass --source <file> pointing at the Markdown or text copy the magnet is built from.",
    });
  }
  if (isInside(root, abs)) return relPosix(root, abs);

  fs.mkdirSync(contentDir, { recursive: true });
  const dest = path.join(contentDir, path.basename(abs));
  if (fs.existsSync(dest) && !force && !fs.readFileSync(dest).equals(fs.readFileSync(abs))) {
    throw new UsageError(`${relPosix(root, dest)} exists and differs from ${abs}`, {
      path: dest,
      hint: "Pass --force to overwrite it, or rename the source file.",
    });
  }
  fs.copyFileSync(abs, dest);
  return relPosix(root, dest);
}

async function runCheck(file, { root, reporter }) {
  try {
    const { checkDataFile } = await import("../check/index.mjs");
    const result = await checkDataFile(file, { cwd: root, root, strict: false });
    const diagnostics = Array.isArray(result) ? result : (result?.diagnostics ?? []);
    return diagnostics;
  } catch (error) {
    // The scaffold is on disk; a validator that cannot run is a warning, not a lost file.
    reporter.warn(`could not validate the scaffold (${error.message}); run \`vx lm check ${relPosix(root, file)}\``);
    return [];
  }
}

/**
 * The workspace a new magnet goes into. Naming a template where there is none creates one here, so
 * a stored template is one command away from any folder; inside a workspace the name has to agree
 * with the template the workspace already uses.
 */
async function workspaceFor({ template, locale, cwd, env, reporter }) {
  let workspace = null;
  try {
    workspace = findWorkspace(cwd);
  } catch (error) {
    // A config that is there but broken is reported at its own path; it is not "no workspace".
    if (!template || error.path !== path.resolve(cwd)) throw error;
  }
  if (!workspace) {
    const made = await initWorkspace(cwd, { template, locale, cwd, env });
    reporter.info(`workspace created in ${made.root} from ${made.template.name}@${made.template.version}`);
    return { workspace: findWorkspace(cwd), created: true };
  }
  if (template) {
    const own = await resolveTemplate(workspace.config, { cwd, root: workspace.root, env });
    const asked = await resolveTemplate(workspace.config, { cwd, root: workspace.root, override: template, env });
    if (asked.name !== own.name || asked.version !== own.version) {
      throw new UsageError(`this workspace uses ${own.name}@${own.version}, not ${asked.name}@${asked.version}`, {
        path: workspace.configPath,
        hint: `Drop --template to use the workspace's, or run this in a folder outside ${workspace.root} to start a workspace on ${asked.name}.`,
      });
    }
  }
  return { workspace, created: false };
}

/**
 * FR-013. Scaffolds content/<slug>.json from a preset: the preset's page sequence, every required
 * prop, one instance of each common block, and TODO placeholders where copy belongs.
 */
export async function newMagnet(slug, { template = null, preset: presetId = null, verbatim = false, locale = null, source = null, force = false, cwd = process.cwd(), env = process.env, reporter = NOOP } = {}) {
  if (!SLUG.test(slug ?? "")) {
    throw new UsageError(`"${slug}" is not a slug`, {
      hint: "Use lowercase letters, digits and single hyphens: spring-garden-checklist.",
    });
  }

  const { workspace, created } = await workspaceFor({ template, locale, cwd, env, reporter });
  const resolved = await resolveTemplate(workspace.config, { cwd, root: workspace.root, env });
  const target = path.join(workspace.dirs.contentDir, `${slug}.json`);
  if (fs.existsSync(target) && !force) {
    throw new CheckError(`${relPosix(workspace.root, target)} exists`, {
      exitCode: 1,
      path: target,
      hint: "Pick another slug, or pass --force to overwrite the file.",
    });
  }

  const pkg = await loadPackage(resolved.file, { extract: true, verify: true });
  const kept = [];
  let spec;
  let presetEntry;
  try {
    const manifest = pkg.manifest;
    presetEntry = pickPreset(manifest, presetId);
    const presetSpec = readJson(path.join(pkg.root, presetEntry.file), `preset "${presetEntry.id}"`);
    const contentSchema = manifest.schema ? readJson(path.join(pkg.root, manifest.schema), "content schema") : {};

    if (!Array.isArray(presetSpec.pages) || presetSpec.pages.length === 0) {
      throw new UsageError(`preset "${presetEntry.id}" has no pages`, {
        path: presetEntry.file,
        hint: "Ask the template coder for a preset that holds a complete page sequence.",
      });
    }

    // Verbatim keeps the preset's own locale unless --locale overrides it; the scaffold takes the
    // workspace default first, because its copy is placeholders either way.
    const loc = resolveLocale(
      manifest,
      verbatim ? locale ?? presetSpec.locale ?? workspace.lm.locale : locale ?? workspace.lm.locale ?? presetSpec.locale,
    );
    if (loc.diagnostics.length > 0) {
      const [d] = loc.diagnostics;
      throw new UsageError(d.message, { code: d.code, hint: d.hint });
    }

    if (verbatim) {
      // --from-preset: the preset is a complete, valid data file that builds clean, so it is copied as
      // it is. Only `slug` (and `locale`) are rewritten; `template` is supplied only when the preset
      // carries none, so the copy checks against the package that shipped it.
      spec = { ...presetSpec, slug, locale: loc.code };
      if (typeof spec.template !== "string" || spec.template === "") {
        spec.template = `${manifest.name}@^${semver.major(manifest.version)}`;
      }
      if (source) {
        spec.source = placeSource(source, { root: workspace.root, cwd, contentDir: workspace.dirs.contentDir, force });
      }
    } else {
      spec = {
        template: `${manifest.name}@^${semver.major(manifest.version)}`,
        locale: loc.code,
        slug,
      };
      if (source) {
        spec.source = placeSource(source, { root: workspace.root, cwd, contentDir: workspace.dirs.contentDir, force });
      }
      spec.meta = scaffoldMeta(presetSpec.meta);
      spec.pages = presetSpec.pages.map((entry, i) => scaffoldPage(entry, contentSchema, { pointer: `/pages/${i}`, kept }));
      spec.sources = [];
    }
  } finally {
    pkg.dispose();
  }

  fs.mkdirSync(workspace.dirs.contentDir, { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(spec, null, 2)}\n`, "utf8");

  const diagnostics = [...shadowDiagnostics(resolved), ...(await runCheck(target, { root: workspace.root, reporter }))];
  const blockTypes = [...new Set(spec.pages.flatMap((p) => (Array.isArray(p.blocks) ? p.blocks.map((b) => b.type) : [])))];

  reporter.info(`wrote ${relPosix(workspace.root, target)}`);
  reporter.info(`  preset    ${presetEntry.id}${verbatim ? " (copied verbatim)" : ""}  (${spec.pages.length} pages, ${blockTypes.length} block types)`);
  reporter.info(`  template  ${spec.template}  → ${resolved.name}@${resolved.version}`);
  reporter.info(`  locale    ${spec.locale}`);
  if (spec.source) reporter.info(`  source    ${spec.source}`);
  if (kept.length > 0) {
    reporter.info("");
    reporter.info(`${kept.length} field${kept.length === 1 ? "" : "s"} kept the preset's value — the schema admits no TODO there:`);
    for (const { pointer, value } of kept) reporter.info(`  ${pointer}  ${JSON.stringify(value)}`);
  }
  reporter.info("");
  reporter.info(
    verbatim
      ? "the preset's copy is real and builds clean; replace it page by page with the source, then:"
      : "replace every TODO placeholder with copy from the source, then:",
  );
  reporter.info(`  vx lm check ${relPosix(workspace.root, target)}`);
  reporter.info(`  vx lm build ${slug}`);

  return {
    file: target,
    slug,
    template: spec.template,
    resolved: { name: resolved.name, version: resolved.version, file: resolved.file },
    workspace: { root: workspace.root, created },
    locale: spec.locale,
    preset: presetEntry.id,
    verbatim,
    pages: spec.pages.length,
    blocks: blockTypes,
    source: spec.source ?? null,
    keptFromPreset: kept,
    diagnostics,
  };
}

/** @param {{ args: { values: object, positionals: string[] }, reporter: object, cwd: string }} ctx */
export async function cmdNew(ctx) {
  const { values, positionals } = ctx.args;
  const slug = positionals[0];
  if (!slug) {
    throw new UsageError("vx lm new needs a slug", { hint: "vx lm new <slug> [--template <name@range>] [--preset <id> | --from-preset [<id>]] [--locale <code>] [--source <file>]" });
  }
  // `--from-preset` alone reads as `true` (the default preset); `--from-preset <id>` names one.
  const fromPreset = values.fromPreset ?? values["from-preset"] ?? null;
  const verbatim = fromPreset !== null && fromPreset !== false && fromPreset !== undefined;
  if (verbatim && values.preset) {
    throw new UsageError("vx lm new takes --preset or --from-preset, not both", {
      hint: "`--preset <id>` scaffolds the preset's page sequence with placeholders; `--from-preset <id>` copies it verbatim.",
    });
  }
  const { diagnostics, ...payload } = await newMagnet(slug, {
    template: values.template ?? null,
    preset: verbatim ? (typeof fromPreset === "string" ? fromPreset : null) : values.preset ?? null,
    verbatim,
    locale: values.locale ?? null,
    source: values.source ?? null,
    force: Boolean(values.force),
    cwd: ctx.cwd,
    env: ctx.env ?? process.env,
    reporter: ctx.reporter ?? NOOP,
  });
  return { exitCode: exitCodeFor(diagnostics), payload, diagnostics };
}
