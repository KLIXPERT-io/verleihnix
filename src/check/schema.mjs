// Ajv lives here, so the rest of check/ never sees an ajv error object. Validation is per
// entry rather than one giant oneOf (contract 6.5): the pointer and the code stay precise,
// and the message can name the field and the range the author actually broke.

import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { CheckError } from "../core/errors.mjs";
import { diag } from "../core/diagnostics.mjs";

const Ajv = Ajv2020.default ?? Ajv2020;
const formats = addFormats.default ?? addFormats;

const ENVELOPE_URL = new URL("../../schema/envelope.schema.json", import.meta.url);

// The key a template's content schema is registered under. Each content schema gets its own
// ajv instance, so two templates carrying the same $id in one process cannot collide.
const CONTENT_ID = "vx://template/content.schema.json";

function newAjv() {
  const ajv = new Ajv({
    allErrors: true,
    verbose: true,
    strict: false,
    allowUnionTypes: true,
    unicodeRegExp: true,
  });
  formats(ajv);
  // The engine's extension point (contract 6.5): carried through to the skill, vocab and the
  // hints below, and never a reason to fail validation.
  ajv.addKeyword({ keyword: "vx" });
  return ajv;
}

let envelope = null;

/** The engine's own envelope schema (contract 6.6). Compiled once, on first use. */
export function compileEnvelope() {
  if (envelope) return envelope;
  const schema = JSON.parse(readFileSync(ENVELOPE_URL, "utf8"));
  const validate = newAjv().compile(schema);
  validate.vxRoot = schema;
  validate.vxBase = schema;
  envelope = validate;
  return envelope;
}

const CONTEXTS = new WeakMap();

function contextFor(contentSchema) {
  if (!contentSchema || typeof contentSchema !== "object") {
    throw new CheckError("the template carries no content schema", {
      hint: "Re-pack the template (`vx lm pack <template-dir>`); its manifest must name a `schema` file that exists.",
    });
  }
  let ctx = CONTEXTS.get(contentSchema);
  if (ctx) return ctx;
  const ajv = newAjv();
  try {
    ajv.addSchema(contentSchema, CONTENT_ID);
  } catch (cause) {
    throw new CheckError(`the template's content schema is not valid JSON Schema: ${cause.message}`, {
      hint: "Template coder: fix `schema/content.schema.json`, then re-pack; `vx lm template check` reports it in place.",
      cause,
    });
  }
  ctx = { ajv, root: contentSchema, layouts: new Map(), blocks: new Map() };
  CONTEXTS.set(contentSchema, ctx);
  return ctx;
}

const escapePointer = (s) => encodeURIComponent(String(s).replaceAll("~", "~0").replaceAll("/", "~1"));

function subValidator(ctx, kind, id, cache) {
  if (cache.has(id)) return cache.get(id);
  const node = ctx.root?.$defs?.[kind]?.[id];
  let validate = null;
  if (node && typeof node === "object") {
    try {
      validate = ctx.ajv.getSchema(`${CONTENT_ID}#/$defs/${kind}/${escapePointer(id)}`) ?? null;
    } catch (cause) {
      throw new CheckError(`the template's content schema cannot compile ${kind.slice(0, -1)} "${id}": ${cause.message}`, {
        hint: "Template coder: fix that definition in `schema/content.schema.json`, then re-pack the template.",
        cause,
      });
    }
    if (validate) {
      validate.vxRoot = ctx.root;
      validate.vxBase = node;
    }
  }
  cache.set(id, validate);
  return validate;
}

/** @returns {Function|null} null when the template declares no such layout. */
export function compileLayout(contentSchema, layoutId) {
  const ctx = contextFor(contentSchema);
  return subValidator(ctx, "layouts", layoutId, ctx.layouts);
}

/** @returns {Function|null} null when the template declares no such block. */
export function compileBlock(contentSchema, blockType) {
  const ctx = contextFor(contentSchema);
  return subValidator(ctx, "blocks", blockType, ctx.blocks);
}

/** The layout ids a content schema declares, sorted. */
export function layoutNamesFrom(contentSchema) {
  const layouts = contentSchema?.$defs?.layouts;
  return layouts && typeof layouts === "object" ? Object.keys(layouts).sort() : [];
}

/** The block types a content schema declares, sorted. */
export function blockNamesFrom(contentSchema) {
  const blocks = contentSchema?.$defs?.blocks;
  return blocks && typeof blocks === "object" ? Object.keys(blocks).sort() : [];
}

function resolveRef(root, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#")) return undefined;
  let node = root;
  for (const raw of ref.slice(1).split("/").filter(Boolean)) {
    if (node === null || typeof node !== "object") return undefined;
    node = node[decodeURIComponent(raw).replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  return node;
}

function deref(root, node) {
  let current = node;
  for (let hops = 0; current && typeof current === "object" && typeof current.$ref === "string" && hops < 8; hops += 1) {
    current = resolveRef(root, current.$ref);
  }
  return current;
}

function stepInto(root, node, segment) {
  const schema = deref(root, node);
  if (!schema || typeof schema !== "object") return undefined;
  if (/^\d+$/.test(segment)) {
    const i = Number(segment);
    if (Array.isArray(schema.prefixItems) && schema.prefixItems[i]) return deref(root, schema.prefixItems[i]);
    if (schema.items) return deref(root, schema.items);
  } else {
    if (schema.properties && Object.hasOwn(schema.properties, segment)) return deref(root, schema.properties[segment]);
    for (const [pattern, sub] of Object.entries(schema.patternProperties ?? {})) {
      try {
        if (new RegExp(pattern, "u").test(segment)) return deref(root, sub);
      } catch {
        // A pattern this engine cannot compile is the template's problem, not the author's.
      }
    }
    if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      return deref(root, schema.additionalProperties);
    }
  }
  for (const branch of ["allOf", "anyOf", "oneOf"]) {
    for (const candidate of schema[branch] ?? []) {
      const found = stepInto(root, candidate, segment);
      if (found) return found;
    }
  }
  return undefined;
}

/** The schema nodes an instance pointer passes through, outermost first. */
function schemaChain(root, base, instancePath) {
  const chain = [];
  let node = deref(root, base);
  if (node) chain.push(node);
  for (const raw of String(instancePath ?? "").split("/").filter(Boolean)) {
    node = stepInto(root, node, raw.replaceAll("~1", "/").replaceAll("~0", "~"));
    if (!node) break;
    chain.push(node);
  }
  return chain;
}

/**
 * Ajv reports every branch of an anyOf, so one wrong `type` becomes six errors. Keep the
 * branch that came closest, drop the parent, and collapse the exact duplicates.
 */
function dedupe(errors) {
  const list = errors.filter((e) => e && e.keyword !== "if");
  const drop = new Set();

  for (const parent of list) {
    if (parent.keyword !== "anyOf" && parent.keyword !== "oneOf") continue;
    const prefix = `${parent.schemaPath}/`;
    const children = list.filter(
      (e) => e !== parent && e.schemaPath.startsWith(prefix) && e.instancePath.startsWith(parent.instancePath),
    );
    if (children.length === 0) continue;
    drop.add(parent);
    const branches = new Map();
    for (const child of children) {
      const index = child.schemaPath.slice(prefix.length).split("/")[0];
      const bucket = branches.get(index) ?? [];
      bucket.push(child);
      branches.set(index, bucket);
    }
    if (branches.size < 2) continue;
    // Fewest complaints wins: that branch is the one the author was aiming at.
    const winner = [...branches.entries()].sort(
      (a, b) => a[1].length - b[1].length || String(a[0]).localeCompare(String(b[0]), "en"),
    )[0][0];
    for (const [index, bucket] of branches) {
      if (index !== winner) for (const child of bucket) drop.add(child);
    }
  }

  const seen = new Set();
  const out = [];
  for (const error of list) {
    if (drop.has(error)) continue;
    const key = `${error.instancePath}|${error.keyword}|${JSON.stringify(error.params ?? {})}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(error);
  }
  // A bare anyOf that swallowed every child still has to say something.
  return out.length > 0 ? out : list.slice(0, 1);
}

const quote = (v) => `"${v}"`;
const listOf = (values) => values.map((v) => quote(v)).join(", ");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function fieldOf(error) {
  if (error.keyword === "required") return error.params?.missingProperty ?? "";
  if (error.keyword === "additionalProperties") return error.params?.additionalProperty ?? "";
  const segments = String(error.instancePath ?? "").split("/").filter(Boolean);
  return segments.length === 0 ? "" : segments.at(-1).replaceAll("~1", "/").replaceAll("~0", "~");
}

function label(error, subject) {
  const field = fieldOf(error);
  if (field === "") return subject ? subject : "this entry";
  if (/^\d+$/.test(field)) {
    const parent = String(error.instancePath).split("/").filter(Boolean).at(-2);
    return parent ? `${quote(parent)} item ${Number(field) + 1}` : `item ${Number(field) + 1}`;
  }
  return quote(field);
}

function typeName(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  switch (typeof value) {
    case "string": return "a string";
    case "number": return "a number";
    case "boolean": return "a boolean";
    case "object": return "an object";
    default: return "absent";
  }
}

function wantedType(params) {
  const type = params?.type;
  const types = Array.isArray(type) ? type : String(type ?? "").split(",").filter(Boolean);
  return types.map((t) => (/^[aeiou]/.test(t) ? `an ${t}` : `a ${t}`)).join(" or ");
}

function allowedValues(error) {
  if (error.keyword === "enum") return error.params?.allowedValues ?? error.schema ?? [];
  if (error.keyword === "const") return [error.schema];
  return [];
}

function propertiesOf(node) {
  const props = node?.properties;
  return props && typeof props === "object" ? Object.keys(props) : [];
}

function messageFor(error, { subject, chain }) {
  const who = label(error, subject);
  const owner = subject ?? "this entry";
  const params = error.params ?? {};
  switch (error.keyword) {
    case "required":
      return `${owner} is missing required field ${quote(params.missingProperty)}`;
    case "additionalProperties": {
      const known = propertiesOf(error.parentSchema);
      const allowed = known.length > 0 ? `; the fields are ${listOf(known)}` : "";
      return `${quote(params.additionalProperty)} is not a field of ${owner}${allowed}`;
    }
    case "type":
      return `${who} must be ${wantedType(params)}, not ${typeName(error.data)}`;
    case "enum":
    case "const": {
      const values = allowedValues(error);
      return `${who} must be ${values.length === 1 ? JSON.stringify(values[0]) : `one of ${values.map((v) => JSON.stringify(v)).join(", ")}`}`;
    }
    case "maxItems":
      return `${who} holds at most ${plural(params.limit, "item")}; this one has ${Array.isArray(error.data) ? error.data.length : "more"}`;
    case "minItems":
      return `${who} needs at least ${plural(params.limit, "item")}; this one has ${Array.isArray(error.data) ? error.data.length : "fewer"}`;
    case "maxLength":
      return `${who} must be ${plural(params.limit, "character")} or fewer; this one is ${String(error.data ?? "").length}`;
    case "minLength":
      return params.limit === 1
        ? `${who} must not be empty`
        : `${who} must be at least ${plural(params.limit, "character")}; this one is ${String(error.data ?? "").length}`;
    case "pattern":
      return `${who} must match ${params.pattern}`;
    case "format":
      return `${who} must be a valid ${params.format}`;
    case "maximum":
    case "exclusiveMaximum":
      return `${who} must be ${error.keyword === "maximum" ? "at most" : "below"} ${params.limit}`;
    case "minimum":
    case "exclusiveMinimum":
      return `${who} must be ${error.keyword === "minimum" ? "at least" : "above"} ${params.limit}`;
    case "multipleOf":
      return `${who} must be a multiple of ${params.multipleOf}`;
    case "uniqueItems":
      return `${who} repeats item ${Number(params.i) + 1} at item ${Number(params.j) + 1}`;
    case "dependentRequired":
      return `${owner} sets ${quote(params.property)}, which requires ${quote(params.missingProperty)}`;
    case "anyOf":
    case "oneOf": {
      const shapes = (chain.at(-1)?.[error.keyword] ?? []).map((s) => s.title ?? s.description).filter(Boolean);
      return shapes.length > 0
        ? `${who} matches none of the allowed shapes: ${shapes.join("; ")}`
        : `${who} does not match any shape the template allows here`;
    }
    default:
      return `${who} ${error.message ?? "is not valid"}`;
  }
}

function constraintsFrom(error, chain) {
  for (const node of [error.parentSchema, ...[...chain].reverse()]) {
    const text = node?.vx?.constraints;
    if (typeof text === "string" && text.trim() !== "") return text.trim();
  }
  return null;
}

function describeFrom(error, chain) {
  for (const node of [error.parentSchema, ...[...chain].reverse()]) {
    const text = node?.description;
    if (typeof text === "string" && text.trim() !== "") return text.trim();
  }
  return null;
}

// A constraint sentence answers "how much, of what kind"; it is the wrong answer to a
// misspelled field or a missing one, where the synthesised hint names the edit exactly.
const CONSTRAINT_KEYWORDS = new Set([
  "maxItems", "minItems", "maxLength", "minLength", "maximum", "minimum",
  "exclusiveMaximum", "exclusiveMinimum", "multipleOf", "uniqueItems", "anyOf", "oneOf",
]);

const DESCRIBE_KEYWORDS = new Set(["type", "pattern", "format", "minLength", "maxLength", "minItems", "maxItems"]);

function containerOf(subject) {
  if (typeof subject !== "string") return "entry";
  if (subject.startsWith("block")) return "block";
  if (subject.startsWith("page")) return "page";
  return "entry";
}

function synthesisedHint(error, { subject, chain }) {
  const who = label(error, subject);
  const params = error.params ?? {};
  const field = fieldOf(error);
  const container = containerOf(subject);
  switch (error.keyword) {
    case "required": {
      const node = chain.at(-1)?.properties?.[params.missingProperty];
      const note = node?.description ? ` — ${node.description}` : "";
      return `Add ${quote(params.missingProperty)} to this ${container}${note}.`;
    }
    case "additionalProperties": {
      const known = propertiesOf(error.parentSchema);
      return known.length > 0
        ? `Delete ${quote(params.additionalProperty)}, or move its text into one of ${listOf(known)}.`
        : `Delete ${quote(params.additionalProperty)}; the template does not read it.`;
    }
    case "type":
      return `Set ${who} to ${wantedType(params)} value.`;
    case "enum":
    case "const": {
      const values = allowedValues(error).map((v) => JSON.stringify(v));
      return `Set ${who} to ${values.length === 1 ? values[0] : `one of ${values.join(", ")}`}.`;
    }
    case "maxItems": {
      const over = Array.isArray(error.data) ? error.data.length - params.limit : 1;
      const spill = container === "block" ? ", or split the content across two blocks of this type" : "";
      return `Cut ${plural(over, "item")} from ${who}${spill}.`;
    }
    case "minItems": {
      const short = Array.isArray(error.data) ? params.limit - error.data.length : 1;
      const drop = container === "block" ? ", or drop the block and put the text in a paragraph" : "";
      return `Add ${plural(short, "item")} to ${who}${drop}.`;
    }
    case "maxLength":
      return `Shorten ${who} to ${plural(params.limit, "character")} or fewer — cut the qualifier, keep the claim.`;
    case "minLength":
      return `Give ${who} some text, or remove the field.`;
    case "pattern":
      return `Rewrite ${who} so it matches ${params.pattern}.`;
    case "format":
      return `Write ${who} as a ${params.format}${params.format === "date" ? ' ("2026-09-09")' : ""}.`;
    case "maximum":
    case "exclusiveMaximum":
    case "minimum":
    case "exclusiveMinimum":
    case "multipleOf":
      return `Change ${who} to a number the template accepts (${error.message}).`;
    case "uniqueItems":
      return `Delete the repeated entry in ${who}; each item must say something new.`;
    case "dependentRequired":
      return `Add ${quote(params.missingProperty)}, or remove ${quote(params.property)}.`;
    default:
      return field === ""
        ? "Correct this entry so it matches the shape the template declares; `vx lm vocab` prints it."
        : `Correct ${who} so it matches the shape the template declares; \`vx lm vocab\` prints it.`;
  }
}

function hintFor(error, context) {
  const constraints = CONSTRAINT_KEYWORDS.has(error.keyword) ? constraintsFrom(error, context.chain) : null;
  if (constraints) return constraints;
  const hint = synthesisedHint(error, context);
  if (!DESCRIBE_KEYWORDS.has(error.keyword)) return hint;
  // A field description is the template's own sentence about the field; it earns its place
  // only where the corrective action alone leaves the author guessing at the content.
  const described = describeFrom(error, context.chain);
  return described && !hint.includes(described) ? `${hint} (${described})` : hint;
}

function pointerFor(error, basePointer) {
  const suffix =
    error.keyword === "required"
      ? `/${String(error.params.missingProperty).replaceAll("~", "~0").replaceAll("/", "~1")}`
      : error.keyword === "additionalProperties"
        ? `/${String(error.params.additionalProperty).replaceAll("~", "~0").replaceAll("/", "~1")}`
        : "";
  const pointer = `${basePointer}${error.instancePath}${suffix}`;
  return pointer === "" ? "/" : pointer;
}

/**
 * Ajv errors → Diagnostics, one per real problem, each with a pointer an agent can edit at
 * and a hint drawn from the schema's `vx.constraints` where the template author wrote one.
 *
 * @param {object[]} errors ajv's `validate.errors`
 * @param {{ basePointer?: string, code?: string, root?: object|null, base?: object|null,
 *           subject?: string|null }} [options]
 *        `root`/`base`/`subject` extend the contract: they are what lets the message name the
 *        entry and the hint reach the schema's own constraint line.
 * @returns {import("../core/diagnostics.mjs").Diagnostic[]}
 */
export function ajvErrorsToDiagnostics(errors, options = {}) {
  const { basePointer = "", code = "LM-E002", root = null, base = null, subject = null } = options;
  const out = [];
  for (const error of dedupe(errors ?? [])) {
    const chain = schemaChain(root, base, error.instancePath);
    const context = { subject, chain };
    out.push(
      diag(code, {
        path: pointerFor(error, basePointer),
        message: messageFor(error, context),
        hint: hintFor(error, context),
        meta: { keyword: error.keyword, ...(error.params ?? {}) },
      }),
    );
  }
  return out;
}

/**
 * Validate `value` against a compiled sub-schema and return diagnostics, never a boolean.
 * @param {Function} validate
 * @param {unknown} value
 * @param {{ basePointer: string, subject?: string, code?: string }} options
 */
export function validateWith(validate, value, { basePointer, subject = null, code = "LM-E002" }) {
  if (typeof validate !== "function") return [];
  if (validate(value)) return [];
  return ajvErrorsToDiagnostics(validate.errors, {
    basePointer,
    code,
    root: validate.vxRoot ?? null,
    base: validate.vxBase ?? null,
    subject,
  });
}
