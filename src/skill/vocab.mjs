// The vocabulary layer: everything an author needs to know about a template's layouts and
// blocks, derived from the package itself so it cannot drift. `vx lm skill` renders this as
// markdown; `vx lm vocab` prints it as JSON or as one item at a time, mid-edit.

import fs from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import { CheckError, UsageError } from "../core/errors.mjs";
import { normaliseManifest } from "../pkg/manifest.mjs";
import { readPackageEntries } from "../pkg/load.mjs";
import { findWorkspace, resolveTemplate } from "../workspace/resolve.mjs";

const Ajv = Ajv2020.default ?? Ajv2020;
const formats = addFormats.default ?? addFormats;

const decode = (bytes) => new TextDecoder().decode(bytes);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function safeRelative(rel) {
  if (typeof rel !== "string" || rel === "") return null;
  if (rel.startsWith("/") || rel.includes("\\") || rel.split("/").some((s) => s === ".." || s === ".")) return null;
  return rel;
}

/** Reads a package file, from an in-memory archive or from an extracted root. */
function readerFor(pkg) {
  if (pkg.entries instanceof Map) {
    return (rel) => {
      const key = safeRelative(rel);
      const bytes = key === null ? undefined : pkg.entries.get(key);
      return bytes ? decode(bytes) : null;
    };
  }
  if (typeof pkg.root === "string" && pkg.root !== "") {
    return (rel) => {
      const key = safeRelative(rel);
      if (key === null) return null;
      try {
        return fs.readFileSync(path.join(pkg.root, key), "utf8");
      } catch {
        return null;
      }
    };
  }
  return () => null;
}

function parseJson(text, what, file) {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new CheckError(`the template's ${what} (${file}) is not valid JSON`, {
      path: file,
      hint: "Re-pack the template from source (`vx lm pack <template-dir>`); the archive is inconsistent.",
      cause,
    });
  }
}

/**
 * Everything the skill and the vocabulary are built from, read once. Accepts a LoadedPackage
 * (`{ manifest, root }`), an in-memory archive (`{ manifest, entries }`), or a plain
 * `{ manifest, contentSchema, guide }`. Idempotent: its own output goes back in unchanged.
 *
 * @returns {{ manifest: object, contentSchema: object, guide: string|null,
 *             labels: Record<string, object>, presets: object[], file: string|null }}
 */
export function packageInputs(pkg) {
  if (!isPlainObject(pkg) || !isPlainObject(pkg.manifest)) {
    throw new CheckError("a template package is required", {
      hint: "Pass a loaded package (`loadPackage(file)`) or `{ manifest, contentSchema, guide }`.",
    });
  }
  const manifest = pkg.manifest.layoutIndex ? pkg.manifest : normaliseManifest(pkg.manifest);
  const read = readerFor(pkg);

  const schemaFile = manifest.schema ?? "schema/content.schema.json";
  const contentSchema = isPlainObject(pkg.contentSchema)
    ? pkg.contentSchema
    : parseJson(read(schemaFile), "content schema", schemaFile);
  if (!isPlainObject(contentSchema)) {
    throw new CheckError(`${manifest.name} carries no content schema at ${schemaFile}`, {
      path: schemaFile,
      hint: "Template coder: add the file the manifest's `schema` field names, then re-pack the template.",
    });
  }

  const guide = typeof pkg.guide === "string" ? pkg.guide : read(manifest.guide ?? "SKILL.md");

  const labels = isPlainObject(pkg.labels) ? pkg.labels : {};
  if (!isPlainObject(pkg.labels)) {
    for (const locale of manifest.locales ?? []) {
      if (!locale?.code) continue;
      labels[locale.code] = parseJson(read(locale.labels), `${locale.code} labels`, locale.labels) ?? {};
    }
  }

  const presets = Array.isArray(pkg.presets) && pkg.presets.every((p) => "pages" in (p ?? {}))
    ? pkg.presets
    : (manifest.presets ?? []).map((preset) => {
        const spec = parseJson(read(preset.file), `preset "${preset.id}"`, preset.file);
        const pages = Array.isArray(spec?.pages)
          ? spec.pages.map((p) => ({ id: p?.id ?? null, layout: p?.layout ?? null }))
          : null;
        return {
          id: preset.id ?? null,
          displayName: preset.displayName ?? null,
          description: preset.description ?? null,
          file: preset.file ?? null,
          locale: spec?.locale ?? null,
          pages,
        };
      });

  return { manifest, contentSchema, guide, labels, presets, file: pkg.file ?? null };
}

/** The workspace's template, ready to describe. Shared by `vx lm skill` and `vx lm vocab`. */
export async function inputsForWorkspace(cwd, { template = null } = {}) {
  const workspace = findWorkspace(cwd);
  const resolved = await resolveTemplate(workspace.config, {
    cwd,
    root: workspace.root,
    override: template,
  });
  const { manifest, entries } = await readPackageEntries(resolved.file);
  return { workspace, template: resolved, inputs: packageInputs({ manifest, entries, file: resolved.file }) };
}

// --- schema reading --------------------------------------------------------

function pointerGet(root, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return null;
  let node = root;
  for (const raw of ref.slice(2).split("/")) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isPlainObject(node) && !Array.isArray(node)) return null;
    node = node[key];
    if (node === undefined) return null;
  }
  return node;
}

/** `$ref` chains and `allOf` flattened into one object the rest of this file can read. */
function resolveSchema(def, root, depth = 0) {
  if (!isPlainObject(def) || depth > 6) return isPlainObject(def) ? def : {};
  if (typeof def.$ref === "string") {
    const target = pointerGet(root, def.$ref);
    const rest = { ...def };
    delete rest.$ref;
    if (isPlainObject(target)) return { ...resolveSchema(target, root, depth + 1), ...rest };
    return rest;
  }
  if (Array.isArray(def.allOf)) {
    const merged = { ...def };
    delete merged.allOf;
    merged.properties = { ...(def.properties ?? {}) };
    merged.required = [...(def.required ?? [])];
    for (const part of def.allOf) {
      const member = resolveSchema(part, root, depth + 1);
      merged.properties = { ...member.properties, ...merged.properties };
      merged.required = [...new Set([...(member.required ?? []), ...merged.required])];
    }
    return merged;
  }
  return def;
}

const refName = (ref) => String(ref).split("/").pop();

function typeName(prop, root) {
  if (!isPlainObject(prop)) return "any";
  if (prop.const !== undefined) return JSON.stringify(prop.const);
  if (Array.isArray(prop.enum)) return prop.enum.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join("|");
  if (typeof prop.$ref === "string") return refName(prop.$ref);
  if (prop.type === "array") {
    const items = isPlainObject(prop.items) ? prop.items : {};
    if (typeof items.$ref === "string") return `${refName(items.$ref)}[]`;
    if (Array.isArray(items.enum)) return `(${items.enum.join("|")})[]`;
    if (Array.isArray(items.oneOf) || Array.isArray(items.anyOf)) return "object[]";
    return `${items.type ?? "any"}[]`;
  }
  if (Array.isArray(prop.type)) return prop.type.join("|");
  if (prop.type) return prop.type;
  if (prop.properties) return "object";
  if (Array.isArray(prop.oneOf) || Array.isArray(prop.anyOf)) return "one of";
  return "any";
}

function rangeOf(prop) {
  if (!isPlainObject(prop)) return null;
  const parts = [];
  const span = (min, max, unit) => {
    if (min === undefined && max === undefined) return;
    const u = unit ? ` ${unit}` : "";
    if (min !== undefined && max !== undefined) parts.push(`${min}-${max}${u}`);
    else if (min !== undefined) parts.push(`min ${min}${u}`);
    else parts.push(`max ${max}${u}`);
  };
  span(prop.minLength, prop.maxLength, "chars");
  span(prop.minItems, prop.maxItems, "items");
  span(prop.minimum, prop.maximum, "");
  if (prop.multipleOf !== undefined) parts.push(`step ${prop.multipleOf}`);
  if (typeof prop.pattern === "string") parts.push(`/${prop.pattern}/`);
  return parts.length > 0 ? parts.join(", ") : null;
}

/** Required props in declaration order, then optional ones — stable for byte-identical output. */
function propsOf(def, root) {
  const resolved = resolveSchema(def, root);
  if (!isPlainObject(resolved.properties)) return [];
  const required = new Set(Array.isArray(resolved.required) ? resolved.required : []);
  const list = Object.entries(resolved.properties).map(([name, raw]) => {
    const prop = resolveSchema(raw, root);
    return {
      name,
      type: typeName(raw?.$ref ? { ...prop, $ref: raw.$ref } : prop, root),
      required: required.has(name),
      range: rangeOf(prop),
      description: typeof prop.description === "string" ? prop.description : null,
      derived: prop.vx?.derived === true,
      text: prop.vx?.text === true,
      values: Array.isArray(prop.enum) ? prop.enum.map((v) => String(v)) : null,
      default: prop.default === undefined ? null : prop.default,
      items: itemShape(prop, root),
    };
  });
  return [...list.filter((p) => p.required), ...list.filter((p) => !p.required)];
}

/** For an array prop whose items are objects: the shape of one item, which an author needs. */
function itemShape(prop, root) {
  if (prop?.type !== "array") return null;
  const items = resolveSchema(prop.items ?? {}, root);
  if (!isPlainObject(items.properties)) return null;
  const required = new Set(Array.isArray(items.required) ? items.required : []);
  const names = Object.keys(items.properties);
  return {
    required: names.filter((n) => required.has(n)),
    optional: names.filter((n) => !required.has(n)),
  };
}

const blockDefs = (contentSchema) =>
  isPlainObject(contentSchema?.$defs?.blocks) ? contentSchema.$defs.blocks : {};
const layoutDefs = (contentSchema) =>
  isPlainObject(contentSchema?.$defs?.layouts) ? contentSchema.$defs.layouts : {};

/**
 * FR-030. The whole vocabulary as data: what the generated skill reference is rendered from,
 * and what `vx lm vocab --json` returns.
 *
 * @returns {{ layouts: object[], blocks: object[] }}
 */
export function buildVocab(pkg) {
  const { manifest, contentSchema } = packageInputs(pkg);
  const defs = layoutDefs(contentSchema);

  // Manifest order, not alphabetical: cover, contents, section, closing is the reading order.
  const layouts = (manifest.layouts ?? []).map((layout) => {
    const props = propsOf(defs[layout.id] ?? null, contentSchema);
    return {
      id: layout.id,
      displayName: layout.displayName ?? layout.id,
      role: layout.role ?? null,
      flow: layout.flow === true,
      toc: layout.toc === true,
      takesBlocks: layout.blocks === true,
      description: layout.description ?? null,
      useWhen: layout.useWhen ?? null,
      capabilities: { ...(layout.capabilities ?? {}) },
      body: { top: layout.body?.top ?? null, bottom: layout.body?.bottom ?? null },
      bodyBudget: layout.bodyBudget ?? null,
      required: props.filter((p) => p.required).map((p) => p.name),
      optional: props.filter((p) => !p.required).map((p) => p.name),
      props,
    };
  });

  const blocks = Object.keys(blockDefs(contentSchema))
    .sort((a, b) => a.localeCompare(b, "en"))
    .map((type) => {
      const def = blockDefs(contentSchema)[type];
      const vx = isPlainObject(def?.vx) ? def.vx : {};
      const props = propsOf(def, contentSchema).filter((p) => p.name !== "type");
      return {
        type,
        useWhen: vx.useWhen ?? null,
        constraints: vx.constraints ?? null,
        description: typeof def?.description === "string" ? def.description : null,
        wrap: vx.wrap !== false,
        dense: vx.dense === true,
        figure: vx.figure === true,
        required: props.filter((p) => p.required).map((p) => p.name),
        optional: props.filter((p) => !p.required).map((p) => p.name),
        props,
      };
    });

  return { layouts, blocks };
}

// --- the envelope ----------------------------------------------------------

const ENVELOPE_SCHEMA = new URL("../../schema/envelope.schema.json", import.meta.url);

// What the schema cannot say: how the engine reads each part. Kept beside the schema-derived
// shape so `vx lm vocab envelope` and the generated skill tell one story.
const ENVELOPE_NOTES = {
  template:
    "The workspace resolves it to a packed .lm; a name or version outside the range is LM-E009. Write `<name>@^<major>` of the package the workspace resolves.",
  locale: "Must be one of the locales the template ships a label file for (LM-E202).",
  slug: "Matches the file name without `.json`; it is also the PDF's name, so it is unique in the workspace (LM-E008).",
  source: "Turns on the fidelity rules: every string must occur in this file (LM-W006) and every paragraph of it must be placed (LM-W007).",
  meta: "Templates read the keys they know (`title`, `shortTitle`, `docTag` …) for covers and running heads; unknown keys are kept and become PDF metadata. Any other key must be a string, number or boolean.",
  labels:
    "Per-magnet overrides of the locale's label file, merged over it at build time: the value you give here replaces the template's for this one magnet only. Use the keys the generated skill lists under \"Locales and labels\"; a key the template needs that neither side carries is LM-E005.",
  pages:
    "The document, in order. Every entry needs `id` and `layout`; the layout's own schema (`vx lm vocab <layout>`) says what else, and a layout that takes blocks fills `blocks` with the block vocabulary (`vx lm vocab <block>`). `flow: true` is only allowed where the layout permits it (LM-E013).",
  sources:
    "Provenance for the figures on the pages. A number a page prints is covered when the page's `id` is in an entry's `pages`, or an entry's `claim` contains the figure as printed; otherwise LM-W003 (an error under --strict). Items take exactly these fields and no others — `title`, `note` or `id` are LM-E002.",
  notes: "Free prose for the next author. Never rendered, never checked.",
};

const ENVELOPE_EXAMPLES = {
  sources: [
    {
      claim: "72 hours",
      source: "Regulation (EU) 2022/2554, Art. 19(4)",
      checked: "2026-01-15",
      kind: "statutory",
      pages: ["section-03"],
    },
  ],
  labels: { contents: "What is inside", pages: "pp." },
};

let envelopeCache = null;

function envelopeSchema() {
  if (envelopeCache === null) {
    let text;
    try {
      text = fs.readFileSync(ENVELOPE_SCHEMA, "utf8");
    } catch (cause) {
      throw new CheckError("the engine's envelope schema is missing", {
        path: ENVELOPE_SCHEMA.pathname,
        hint: "Reinstall verleihnix; schema/envelope.schema.json did not ship with this install.",
        cause,
      });
    }
    envelopeCache = parseJson(text, "envelope schema", "schema/envelope.schema.json");
  }
  return envelopeCache;
}

function envelopeProps(def, root) {
  return propsOf(def, root).map((p) => ({
    name: p.name,
    type: p.type,
    required: p.required,
    range: p.range,
    values: p.values,
    description: p.description,
  }));
}

/**
 * The data file's top-level shape — `template`, `locale`, `slug`, `meta`, `labels`, `sources`,
 * `pages` — read from schema/envelope.schema.json so it cannot drift, with the engine's reading
 * of each part beside it. Needs no template: the envelope is the engine's own.
 */
export function buildEnvelopeVocab() {
  const root = envelopeSchema();
  const properties = isPlainObject(root.properties) ? root.properties : {};
  const required = new Set(Array.isArray(root.required) ? root.required : []);
  const fields = Object.keys(properties)
    .filter((name) => name !== "$schema")
    .map((name) => {
      const prop = resolveSchema(properties[name], root);
      return {
        name,
        type: typeName(prop, root),
        required: required.has(name),
        range: rangeOf(prop),
        description: typeof prop.description === "string" ? prop.description : null,
        note: ENVELOPE_NOTES[name] ?? null,
        example: Array.isArray(prop.examples) ? prop.examples[0] : null,
      };
    });

  const meta = resolveSchema(properties.meta ?? {}, root);
  const metaExtra = isPlainObject(meta.additionalProperties) ? meta.additionalProperties : null;
  const sources = resolveSchema(properties.sources ?? {}, root);
  const sourceItem = resolveSchema(sources.items ?? {}, root);
  const pages = resolveSchema(properties.pages ?? {}, root);
  const pageEntry = resolveSchema(pages.items ?? {}, root);
  const toc = resolveSchema(pageEntry.properties?.toc ?? {}, root);

  return {
    file: "content/<slug>.json",
    required: [...required],
    fields,
    meta: {
      description: typeof meta.description === "string" ? meta.description : null,
      note: ENVELOPE_NOTES.meta,
      fields: envelopeProps(meta, root),
      additional: metaExtra ? typeName(metaExtra, root) : null,
    },
    labels: {
      description: typeof resolveSchema(properties.labels ?? {}, root).description === "string"
        ? resolveSchema(properties.labels ?? {}, root).description
        : null,
      note: ENVELOPE_NOTES.labels,
      example: ENVELOPE_EXAMPLES.labels,
    },
    sources: {
      description: typeof sources.description === "string" ? sources.description : null,
      note: ENVELOPE_NOTES.sources,
      fields: envelopeProps(sourceItem, root),
      kinds: Array.isArray(sourceItem.properties?.kind?.enum) ? [...sourceItem.properties.kind.enum] : [],
      additionalProperties: sourceItem.additionalProperties !== false,
      example: ENVELOPE_EXAMPLES.sources,
    },
    pages: {
      description: typeof pages.description === "string" ? pages.description : null,
      note: ENVELOPE_NOTES.pages,
      entry: envelopeProps(pageEntry, root),
      toc: envelopeProps(toc, root),
      additionalProperties: pageEntry.additionalProperties !== false,
    },
  };
}

function printEnvelope(reporter) {
  const env = buildEnvelopeVocab();
  const req = (p) => (p.required ? "required" : "");
  reporter.info(`envelope  (${env.file})`);
  reporter.info("The top-level shape every data file shares. Page entries are validated again against the template's own layout and block schemas.");
  reporter.info("");
  reporter.table(
    env.fields.map((f) => ({
      field: f.name,
      type: f.type,
      required: req(f),
      description: f.note ?? f.description ?? "",
    })),
    [
      { key: "field", label: "field" },
      { key: "type", label: "type" },
      { key: "required", label: "" },
      { key: "description", label: "description" },
    ],
  );
  reporter.info("");
  reporter.info("meta");
  reporter.info(`  ${env.meta.note}`);
  reporter.info(`  known keys: ${env.meta.fields.map((f) => f.name).join(", ")}${env.meta.additional ? ` · any other key: ${env.meta.additional}` : ""}`);
  reporter.info("");
  reporter.info("labels");
  reporter.info(`  ${env.labels.note}`);
  reporter.info(`  example: ${JSON.stringify(env.labels.example)}`);
  reporter.info("");
  reporter.info("sources[]  — one item");
  reporter.info(`  ${env.sources.note}`);
  reporter.table(
    env.sources.fields.map((f) => ({
      field: f.name,
      type: f.type,
      required: req(f),
      description: f.values ? `one of: ${f.values.join(", ")}` : f.description ?? "",
    })),
    [
      { key: "field", label: "field" },
      { key: "type", label: "type" },
      { key: "required", label: "" },
      { key: "description", label: "description" },
    ],
  );
  reporter.info(`  example: ${JSON.stringify(env.sources.example[0])}`);
  reporter.info("");
  reporter.info("pages[]  — every entry");
  reporter.info(`  ${env.pages.note}`);
  reporter.table(
    env.pages.entry.map((f) => ({
      field: f.name,
      type: f.type,
      required: req(f),
      description: f.name === "toc"
        ? `${f.description ?? ""} keys: ${env.pages.toc.map((t) => t.name).join(", ")}`
        : f.description ?? "",
    })),
    [
      { key: "field", label: "field" },
      { key: "type", label: "type" },
      { key: "required", label: "" },
      { key: "description", label: "description" },
    ],
  );
}

// --- examples --------------------------------------------------------------

// Placeholders an author recognises as placeholders, chosen by prop name so the snippet reads
// like a page rather than like `"string"`. No brand facts, no numbers that look researched.
const PLACEHOLDERS = [
  [/^(title|heading|headline)$/, ["The argument this page makes", "What the reader does next"]],
  [/^(shorttitle|toctitle)$/i, ["The argument"]],
  [/^(kicker|eyebrow|tag|doctag)$/i, ["Step 02"]],
  [/^(lede|lead|intro|standfirst)$/, ["One sentence that frames the page, and one that says why it matters."]],
  [/^(text|body|copy|paragraph)$/, [
    "Keep the record in one place and date every change to it.",
    "Water the bed in the morning, and write the date down.",
    "Write down what you decided not to do, and why.",
  ]],
  [/^(label|badge|name|term)$/, ["Watch out", "Remember"]],
  [/^(note|footnote|aside|hint)$/, ["One line the reader should not miss."]],
  [/^(caption|subtitle|sub)$/, ["What the reader is looking at"]],
  [/^(source|citation|attribution)$/, ["Internal register review"]],
  [/^alt$/, ["What the figure shows, in one line"]],
  [/^(description|summary)$/, ["One line that says what this is"]],
  [/^(author|by|owner|contact)$/, ["A. Reviewer"]],
  [/^(question|prompt|ask)$/, ["What does this page prove?"]],
  [/^(answer|result|outcome)$/, ["The register is complete and dated."]],
  [/^(action|step|task|todo|item)$/, [
    "Export the register and date the export.",
    "Name the owner of every entry.",
    "Diary the next review.",
  ]],
  [/^(value|amount|figure|stat|metric)$/, ["12"]],
  [/^(unit|suffix)$/, ["%"]],
  [/^(href|url|link)$/, ["https://example.com/"]],
  [/^(src|image|file|path|asset|icon|logo)$/, ["figures/example.png"]],
  [/^(id|slug|key|ref)$/, ["example-01"]],
];

const humanise = (name) => {
  const words = String(name).replace(/[_-]+/g, " ").replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

function placeholderString(name, prop, index = 0) {
  const candidates = [];
  for (const [pattern, values] of PLACEHOLDERS) {
    if (pattern.test(name)) candidates.push(values[index % values.length], ...values);
  }
  candidates.push(humanise(name), "Example", "example", "1");
  const min = Number.isInteger(prop?.minLength) ? prop.minLength : 0;
  const max = Number.isInteger(prop?.maxLength) ? prop.maxLength : Infinity;
  const re = typeof prop?.pattern === "string" ? new RegExp(prop.pattern) : null;
  for (const candidate of candidates) {
    const fits = candidate.length >= min && candidate.length <= max && (re === null || re.test(candidate));
    if (fits) return candidate;
  }
  // Nothing fitted: pad or clip the first candidate to the declared length and accept that a
  // pattern-constrained prop needs the author's own value.
  const base = candidates[0];
  if (base.length < min) return base.padEnd(min, ".");
  return max === Infinity ? base : base.slice(0, max);
}

function sampleValue(schema, name, root, depth, index = 0) {
  const prop = resolveSchema(schema, root);
  if (prop.const !== undefined) return prop.const;
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum[0];
  if (prop.default !== undefined) return prop.default;
  if (Array.isArray(prop.examples) && prop.examples.length > 0) return prop.examples[0];

  const union = Array.isArray(prop.oneOf) ? prop.oneOf : Array.isArray(prop.anyOf) ? prop.anyOf : null;
  if (union && union.length > 0 && !prop.type) return sampleValue(union[0], name, root, depth + 1, index);

  const type = Array.isArray(prop.type) ? prop.type[0] : prop.type;
  switch (type) {
    case "string":
      return placeholderString(name, prop, index);
    case "integer":
    case "number": {
      const step = typeof prop.multipleOf === "number" && prop.multipleOf > 0 ? prop.multipleOf : 1;
      const min = typeof prop.minimum === "number" ? prop.minimum : typeof prop.exclusiveMinimum === "number" ? prop.exclusiveMinimum + step : step;
      const max = typeof prop.maximum === "number" ? prop.maximum : min + step;
      const value = Math.min(Math.max(min, step), max);
      return type === "integer" ? Math.round(value) : value;
    }
    case "boolean":
      return true;
    case "null":
      return null;
    case "array": {
      const count = Math.max(1, Number.isInteger(prop.minItems) ? prop.minItems : 2);
      const capped = Number.isInteger(prop.maxItems) ? Math.min(count, prop.maxItems) : count;
      if (depth > 2) return [];
      return Array.from({ length: capped }, (_, i) => sampleValue(prop.items ?? {}, singular(name), root, depth + 1, i));
    }
    case "object":
    default:
      if (isPlainObject(prop.properties)) return sampleObject(prop, root, depth, index);
      if (prop.type === undefined && !isPlainObject(prop.properties)) return placeholderString(name, prop, index);
      return {};
  }
}

const singular = (name) => String(name).replace(/ies$/, "y").replace(/s$/, "");

function sampleObject(def, root, depth, index = 0) {
  const prop = resolveSchema(def, root);
  const required = new Set(Array.isArray(prop.required) ? prop.required : []);
  const out = {};
  for (const [name, child] of Object.entries(prop.properties ?? {})) {
    if (!required.has(name)) continue;
    out[name] = depth > 3
      ? placeholderString(name, resolveSchema(child, root), index)
      : sampleValue(child, name, root, depth + 1, index);
  }
  return out;
}

const validators = new WeakMap();

function validatorFor(contentSchema, type) {
  let cache = validators.get(contentSchema);
  if (!cache) {
    cache = new Map();
    validators.set(contentSchema, cache);
  }
  if (cache.has(type)) return cache.get(type);
  let validate = null;
  try {
    const ajv = new Ajv({ strict: false, allErrors: true, allowUnionTypes: true });
    formats(ajv);
    ajv.addKeyword({ keyword: "vx" });
    validate = ajv.compile({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $defs: contentSchema.$defs ?? {},
      $ref: `#/$defs/blocks/${type.replace(/~/g, "~0").replace(/\//g, "~1")}`,
    });
  } catch {
    // An uncompilable content schema is `template check`'s finding, not vocab's.
    validate = null;
  }
  cache.set(type, validate);
  return validate;
}

/**
 * A copy-pasteable snippet for one block: every required prop filled, generated from the
 * schema and then validated against it, so what an agent copies validates.
 *
 * @returns {{ example: object, valid: boolean, errors: string[] }}
 */
export function blockExample(type, pkg) {
  const { contentSchema } = packageInputs(pkg);
  const def = blockDefs(contentSchema)[type];
  if (!def) {
    throw new UsageError(`the template has no block "${type}"`, {
      code: "LM-E001",
      hint: `Blocks: ${Object.keys(blockDefs(contentSchema)).sort().join(", ") || "none"}.`,
    });
  }
  const example = { type, ...sampleObject(def, contentSchema, 0) };
  if (example.type === undefined || example.type === null) example.type = type;
  const validate = validatorFor(contentSchema, type);
  if (!validate) return { example, valid: true, errors: [] };
  const valid = validate(example) === true;
  const errors = (validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`);
  return { example, valid, errors };
}

/** A layout entry with its required props filled — the shape of one item of `pages`. */
export function layoutExample(id, pkg) {
  const { contentSchema, manifest } = packageInputs(pkg);
  const def = layoutDefs(contentSchema)[id];
  if (!def) {
    throw new UsageError(`the template has no layout "${id}"`, {
      code: "LM-E012",
      hint: `Layouts: ${(manifest.layouts ?? []).map((l) => l.id).join(", ") || "none"}.`,
    });
  }
  const example = { id: `${id}-01`, layout: id, ...sampleObject(def, contentSchema, 0) };
  example.layout = id;
  return { example, valid: true, errors: [] };
}

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "for", "from", "has", "have",
  "in", "is", "it", "its", "must", "not", "of", "on", "one", "or", "that", "the", "this", "to",
  "when", "which", "with", "you", "your",
]);

const wordSet = (text) =>
  new Set(
    String(text ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !STOP_WORDS.has(w)),
  );

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/**
 * The blocks an author reaches for by mistake: the ones whose props and whose "use when" line
 * overlap this one's. Derived, so a new block joins the list the day it is packed.
 */
export function confusedWith(type, blocks, limit = 3) {
  const self = blocks.find((b) => b.type === type);
  if (!self) return [];
  const selfProps = new Set(self.props.map((p) => p.name));
  const selfWords = wordSet(`${self.useWhen ?? ""} ${self.constraints ?? ""} ${self.description ?? ""}`);
  return blocks
    .filter((b) => b.type !== type)
    .map((other) => {
      const props = jaccard(selfProps, new Set(other.props.map((p) => p.name)));
      const words = jaccard(selfWords, wordSet(`${other.useWhen ?? ""} ${other.constraints ?? ""} ${other.description ?? ""}`));
      const shared = self.props.map((p) => p.name).filter((n) => other.props.some((p) => p.name === n));
      return { type: other.type, score: props * 2 + words, shared, useWhen: other.useWhen ?? null };
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score || a.type.localeCompare(b.type, "en"))
    .slice(0, limit)
    .map(({ type: t, shared, useWhen }) => ({ type: t, shared, useWhen }));
}

// --- the command -----------------------------------------------------------

function levenshtein(a, b) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  let prev = Array.from({ length: cols }, (_, i) => i);
  for (let i = 1; i < rows; i += 1) {
    const row = [i];
    for (let j = 1; j < cols; j += 1) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[cols - 1];
}

function nearest(name, candidates) {
  let best = null;
  let bestScore = Infinity;
  for (const candidate of [...candidates].sort((a, b) => a.localeCompare(b, "en"))) {
    const score = levenshtein(name.toLowerCase(), candidate.toLowerCase());
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return bestScore <= Math.max(2, Math.floor(name.length / 3)) ? best : null;
}

const yesNo = (v) => (v ? "yes" : "no");

function printItem(reporter, item, kind, extra) {
  reporter.info(`${item.type ?? item.id}  (${kind})`);
  const useWhen = item.useWhen ?? null;
  if (useWhen) reporter.info(`use when: ${useWhen}`);
  if (item.description) reporter.info(item.description);
  if (kind === "block") {
    if (item.constraints) reporter.info(`constraints: ${item.constraints}`);
    reporter.info(
      `splits across pages: ${yesNo(item.wrap)} · honours dense: ${yesNo(item.dense)} · figure: ${yesNo(item.figure)}`,
    );
  } else {
    reporter.info(
      `role: ${item.role} · flow: ${yesNo(item.flow)} · body budget: ${item.bodyBudget} pt · in contents: ${yesNo(item.toc)} · takes blocks: ${yesNo(item.takesBlocks)}`,
    );
  }
  reporter.info("");
  if (item.props.length > 0) {
    reporter.table(
      item.props.map((p) => ({
        prop: p.name,
        type: p.type,
        required: p.required ? "required" : "",
        range: p.range ?? "",
        notes: [
          p.derived ? "derived — yours to write" : null,
          p.text ? "copy — must match the source" : null,
          p.items
            ? `each item: ${p.items.required.join(", ") || "—"}${p.items.optional.length > 0 ? ` (optional: ${p.items.optional.join(", ")})` : ""}`
            : null,
          p.description,
        ]
          .filter(Boolean)
          .join(" · "),
      })),
      [
        { key: "prop", label: "prop" },
        { key: "type", label: "type" },
        { key: "required", label: "" },
        { key: "range", label: "range" },
        { key: "notes", label: "notes" },
      ],
    );
    reporter.info("");
  }
  reporter.info("example");
  for (const line of JSON.stringify(extra.example, null, 2).split("\n")) reporter.info(`  ${line}`);
  if (!extra.valid) {
    reporter.info("");
    reporter.warn(`this example does not satisfy the schema (${extra.errors.join("; ")}) — fill the props by hand`);
  }
  if (extra.confusedWith.length > 0) {
    reporter.info("");
    reporter.info("often confused with");
    for (const other of extra.confusedWith) {
      const shared = other.shared.length > 0 ? ` (shares ${other.shared.join(", ")})` : "";
      reporter.info(`  ${other.type}${shared}${other.useWhen ? ` — ${other.useWhen}` : ""}`);
    }
  }
}

/** @param {{ args: object, reporter: object, cwd: string }} ctx */
export async function cmdVocab(ctx) {
  const { args, reporter, cwd } = ctx;
  const wanted = args.positionals[0] ?? null;

  // The envelope is the engine's, not the template's: it prints without a workspace.
  if (wanted === "envelope" || args.values.envelope === true) {
    if (wanted !== null && wanted !== "envelope") {
      throw new UsageError(`--envelope prints the envelope only; it does not take "${wanted}"`, {
        hint: "Run `vx lm vocab envelope` for the envelope, or `vx lm vocab <block-or-layout>` for one item.",
      });
    }
    return {
      exitCode: 0,
      payload: {
        kind: "envelope",
        envelope: buildEnvelopeVocab(),
        humanSummary: () => printEnvelope(reporter),
      },
    };
  }

  const { template, inputs } = await inputsForWorkspace(cwd, { template: args.values.template ?? null });
  const vocab = buildVocab(inputs);
  const { manifest } = inputs;
  const page = {
    size: typeof manifest.page.size === "string" ? manifest.page.size : "custom",
    w: manifest.page.w,
    h: manifest.page.h,
    margin: manifest.page.margin,
    contentW: manifest.page.contentW,
    bodyBudget: manifest.page.bodyBudget,
  };
  const templateInfo = { name: manifest.name, version: manifest.version, ref: template.ref };

  if (wanted === null) {
    return {
      exitCode: 0,
      payload: {
        template: templateInfo,
        page,
        envelope: buildEnvelopeVocab(),
        layouts: vocab.layouts,
        blocks: vocab.blocks,
        humanSummary: () => {
          reporter.info(
            `${manifest.name}@${manifest.version} · ${page.size} ${page.w}×${page.h} pt · body budget ${page.bodyBudget} pt`,
          );
          reporter.info("");
          printEnvelope(reporter);
          reporter.info("");
          reporter.info("layouts");
          reporter.table(
            vocab.layouts.map((l) => ({
              id: l.id,
              role: l.role ?? "",
              flow: yesNo(l.flow),
              budget: `${l.bodyBudget} pt`,
              blocks: yesNo(l.takesBlocks),
              useWhen: l.useWhen ?? l.description ?? "",
            })),
            [
              { key: "id", label: "id" },
              { key: "role", label: "role" },
              { key: "flow", label: "flow" },
              { key: "budget", label: "budget", align: "right" },
              { key: "blocks", label: "blocks" },
              { key: "useWhen", label: "use when" },
            ],
          );
          reporter.info("");
          reporter.info("blocks");
          reporter.table(
            vocab.blocks.map((b) => ({
              type: b.type,
              props: b.props.map((p) => (p.required ? p.name : `[${p.name}]`)).join(" "),
              splits: yesNo(b.wrap),
              dense: yesNo(b.dense),
              useWhen: b.useWhen ?? "",
            })),
            [
              { key: "type", label: "type" },
              { key: "props", label: "props" },
              { key: "splits", label: "splits" },
              { key: "dense", label: "dense" },
              { key: "useWhen", label: "use when" },
            ],
          );
          reporter.info("");
          reporter.info("`vx lm vocab <block>` prints one block with an example; `vx lm vocab envelope` prints only the envelope. Required props are bare, optional ones bracketed.");
        },
      },
    };
  }

  const block = vocab.blocks.find((b) => b.type === wanted);
  const layout = vocab.layouts.find((l) => l.id === wanted);
  if (!block && !layout) {
    const ids = [...vocab.blocks.map((b) => b.type), ...vocab.layouts.map((l) => l.id)];
    const guess = nearest(wanted, ids);
    throw new UsageError(`"${wanted}" is neither a block nor a layout of ${manifest.name}`, {
      hint: `${guess ? `Did you mean \`${guess}\`? ` : ""}Blocks: ${vocab.blocks.map((b) => b.type).join(", ")}. Layouts: ${vocab.layouts.map((l) => l.id).join(", ")}.`,
    });
  }

  const kind = block ? "block" : "layout";
  const item = block ?? layout;
  const sample = block ? blockExample(wanted, inputs) : layoutExample(wanted, inputs);
  const confusable = block ? confusedWith(wanted, vocab.blocks) : [];

  return {
    exitCode: 0,
    payload: {
      template: templateInfo,
      kind,
      id: wanted,
      item,
      example: sample.example,
      exampleValid: sample.valid,
      exampleErrors: sample.errors,
      confusedWith: confusable,
      humanSummary: () => printItem(reporter, item, kind, { ...sample, confusedWith: confusable }),
    },
  };
}
