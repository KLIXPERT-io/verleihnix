import { readPackageEntries } from "./load.mjs";

const RANK = { none: 0, patch: 1, minor: 2, major: 3 };
const decode = (bytes) => new TextDecoder().decode(bytes);
const FILE_DETAIL_CAP = 20;

/** A comparable view of a package: the manifest, the content schema, and the label maps.
 *  `pack` builds one from memory before anything is written; `inspect --changes` reads two
 *  from disk. */
export function packageView({ manifest, schema = null, labels = {}, file = null, bytes = 0 }) {
  return { manifest: manifest ?? {}, schema: schema ?? null, labels: labels ?? {}, file, bytes };
}

export async function readPackageView(file) {
  const { manifest, entries, bytes, file: abs } = await readPackageEntries(file);
  return packageView({
    manifest,
    schema: readJsonEntry(entries, manifest?.schema),
    labels: readLabels(entries, manifest),
    file: abs,
    bytes,
  });
}

export function diffPackages(oldPkg, newPkg) {
  const a = asView(oldPkg);
  const b = asView(newPkg);
  const changes = [];
  const add = (kind, what, id, detail) => changes.push({ kind, what, id, detail });

  compareIdentity(a, b, add);
  compareLayouts(a, b, add);
  compareSchema(a, b, add);
  compareLabels(a, b, add);
  compareLists(a, b, add);
  compareFiles(a, b, add);

  changes.sort(
    (x, y) =>
      RANK[y.kind] - RANK[x.kind] ||
      x.what.localeCompare(y.what) ||
      String(x.id).localeCompare(String(y.id)),
  );
  const kind = changes.reduce((worst, c) => (RANK[c.kind] > RANK[worst] ? c.kind : worst), "none");
  return { kind, changes };
}

function asView(value) {
  if (!value || typeof value !== "object") return packageView({ manifest: {} });
  if (value.manifest) {
    return packageView({
      manifest: value.manifest,
      schema: value.schema ?? null,
      labels: value.labels ?? {},
      file: value.file ?? null,
      bytes: value.bytes ?? 0,
    });
  }
  return packageView({ manifest: value });
}

function compareIdentity(a, b, add) {
  const am = a.manifest;
  const bm = b.manifest;
  if (am.lm !== undefined && bm.lm !== undefined && am.lm !== bm.lm) {
    add("major", "format", "lm", `package format ${am.lm} to ${bm.lm}`);
  }
  if (am.name && bm.name && am.name !== bm.name) {
    add("major", "package", "name", `renamed ${am.name} to ${bm.name}`);
  }
  const aMajor = am.renderer?.major;
  const bMajor = bm.renderer?.major;
  if (aMajor !== undefined && bMajor !== undefined && aMajor !== bMajor) {
    add("major", "renderer", bm.renderer?.name ?? "renderer", `major ${aMajor} to ${bMajor}`);
  }
  if (am.engine !== bm.engine && (am.engine || bm.engine)) {
    add("patch", "engine", "engine", `${fmt(am.engine)} to ${fmt(bm.engine)}`);
  }
  const aSize = sizeLabel(am.page);
  const bSize = sizeLabel(bm.page);
  if (aSize !== bSize) add("major", "page", "size", `${aSize} to ${bSize}`);
  // Geometry is not decoration: margin and the body band set every layout body budget, so a change
  // re-flows pages built from data that validated and fitted yesterday.
  for (const key of ["margin", "bodyTop", "bodyBottom"]) {
    const av = am.page?.[key];
    const bv = bm.page?.[key];
    if (av !== bv) add("major", "page", key, `${fmt(av)} to ${fmt(bv)}, pages re-flow`);
  }
}

function compareLayouts(a, b, add) {
  const al = index(a.manifest.layouts, "id");
  const bl = index(b.manifest.layouts, "id");
  for (const id of keysOf(al)) {
    if (!bl[id]) add("major", "layout", id, "removed");
  }
  for (const id of keysOf(bl)) {
    if (!al[id]) {
      add("minor", "layout", id, "added");
      continue;
    }
    const before = al[id];
    const after = bl[id];
    if (before.role !== after.role) add("major", "layout", id, `role ${fmt(before.role)} to ${fmt(after.role)}`);
    if (Boolean(before.flow) !== Boolean(after.flow)) {
      add("major", "layout", id, `flow ${Boolean(before.flow)} to ${Boolean(after.flow)}`);
    }
    if (Boolean(before.blocks) !== Boolean(after.blocks)) {
      add("major", "layout", id, `blocks ${Boolean(before.blocks)} to ${Boolean(after.blocks)}`);
    }
    if (Boolean(before.toc) !== Boolean(after.toc)) {
      add("patch", "layout", id, `toc ${Boolean(before.toc)} to ${Boolean(after.toc)}`);
    }
    if (JSON.stringify(before.body ?? null) !== JSON.stringify(after.body ?? null)) {
      add("major", "layout", id, "body box changed, pages re-flow");
    }
    for (const key of ["displayName", "description", "useWhen"]) {
      if ((before[key] ?? null) !== (after[key] ?? null)) add("patch", "layout", id, `${key} changed`);
    }
  }
}

function compareSchema(a, b, add) {
  if (!a.schema || !b.schema) return;
  compareDefs(defsOf(a.schema, "blocks"), defsOf(b.schema, "blocks"), "block", add);
  compareDefs(defsOf(a.schema, "layouts"), defsOf(b.schema, "layouts"), "layout", add);
}

function compareDefs(before, after, what, add) {
  for (const id of keysOf(before)) {
    if (!after[id]) {
      // Layout removals are reported from the manifest already; only blocks need saying here.
      if (what === "block") add("major", "block", id, "removed");
      continue;
    }
    compareSchemaNode(before[id], after[id], `${what} ${id}`, add);
  }
  for (const id of keysOf(after)) {
    if (before[id]) continue;
    if (what === "block") add("minor", "block", id, "added");
  }
}

/* ---------------------------------------------------------------------------
 * Property-level schema policy (FR-008, extended).
 *
 * FR-008 names the whole-object cases: removing a layout, block, label key or required field is
 * major, adding one is minor, assets and copy are patch. Property definitions need the same test,
 * and the test is one question: can a data file that validated against the old schema fail against
 * the new one? If it can, the change is breaking — a workspace pinned `^1` resolves to the highest
 * match and picks the tightening up without asking. Loosening a constraint cannot invalidate
 * anything that already validated, so it is minor; text that no validator reads is patch.
 * ------------------------------------------------------------------------- */

/** Larger is looser: raising the ceiling admits more values, lowering it rejects some. */
const UPPER_BOUNDS = new Set(["maxLength", "maxItems", "maxProperties", "maxContains", "maximum", "exclusiveMaximum"]);
/** Smaller is looser: the mirror of UPPER_BOUNDS. */
const LOWER_BOUNDS = new Set(["minLength", "minItems", "minProperties", "minContains", "minimum", "exclusiveMinimum"]);
/** Nothing here is read by a validator, so a change is copy. `vx` is engine metadata and prose. */
const ANNOTATIONS = new Set([
  "description", "title", "$comment", "examples", "default", "deprecated",
  "readOnly", "writeOnly", "vx", "$id", "$schema", "$anchor",
]);
/** Compared by dedicated code below, not by the keyword loop. */
const STRUCTURAL = new Set(["properties", "required", "items", "prefixItems", "additionalProperties"]);

/** Recursive because the real schemas nest: `stats.items.items.value.maxLength` is where the
 *  tightening that breaks a data file actually lives. */
function compareSchemaNode(before, after, id, add) {
  if (!isPlainObject(before) || !isPlainObject(after)) {
    if (json(before) !== json(after)) add("major", "prop", id, `schema replaced: ${json(before)} to ${json(after)}`);
    return;
  }
  compareRequiredOf(before, after, id, add);
  comparePropertiesOf(before, after, id, add);
  compareItemsOf(before, after, id, add);
  compareAdditionalOf(before, after, id, add);
  compareKeywordsOf(before, after, id, add);
}

function compareRequiredOf(before, after, id, add) {
  const beforeReq = new Set(listOf(before.required));
  const afterReq = new Set(listOf(after.required));
  const beforeProps = before.properties ?? {};
  const afterProps = after.properties ?? {};
  for (const name of [...afterReq].sort()) {
    if (beforeReq.has(name)) continue;
    // A property that arrived already required is reported once, as an addition. A name listed in
    // `required` without a property definition still forces the key to be present, so it counts.
    if (!(name in beforeProps) && name in afterProps) continue;
    add("major", "required", `${id}.${name}`, "now required");
  }
  for (const name of [...beforeReq].sort()) {
    if (afterReq.has(name)) continue;
    // A property that went away entirely is reported once, as a removal.
    if (name in beforeProps && !(name in afterProps)) continue;
    add("minor", "required", `${id}.${name}`, "no longer required");
  }
}

function comparePropertiesOf(before, after, id, add) {
  const beforeProps = before.properties ?? {};
  const afterProps = after.properties ?? {};
  const beforeReq = new Set(listOf(before.required));
  const afterReq = new Set(listOf(after.required));

  for (const name of keysOf(beforeProps)) {
    if (name in afterProps) {
      compareSchemaNode(beforeProps[name], afterProps[name], `${id}.${name}`, add);
      continue;
    }
    // Both roads are breaking: the template objects are `additionalProperties: false`, so a data
    // file still carrying the value fails validation; and where they are open the value is simply
    // no longer rendered.
    const required = beforeReq.has(name);
    add(
      "major",
      required ? "required" : "prop",
      `${id}.${name}`,
      required ? "required field removed" : "field removed",
    );
  }
  for (const name of keysOf(afterProps)) {
    if (name in beforeProps) continue;
    if (afterReq.has(name)) {
      add("major", "required", `${id}.${name}`, "required field added");
    } else {
      add("minor", "prop", `${id}.${name}`, "optional field added");
    }
  }
}

function compareItemsOf(before, after, id, add) {
  if (before.items !== undefined || after.items !== undefined) {
    if (before.items === undefined) add("major", "prop", `${id}[]`, "item schema added");
    else if (after.items === undefined) add("minor", "prop", `${id}[]`, "item schema removed");
    else compareSchemaNode(before.items, after.items, `${id}[]`, add);
  }
  const beforePrefix = Array.isArray(before.prefixItems) ? before.prefixItems : null;
  const afterPrefix = Array.isArray(after.prefixItems) ? after.prefixItems : null;
  if (!beforePrefix && !afterPrefix) return;
  if (!beforePrefix) {
    add("major", "prop", `${id}[]`, "prefixItems added");
    return;
  }
  if (!afterPrefix) {
    add("minor", "prop", `${id}[]`, "prefixItems removed");
    return;
  }
  for (let i = 0; i < Math.max(beforePrefix.length, afterPrefix.length); i += 1) {
    if (i >= beforePrefix.length) add("major", "prop", `${id}[${i}]`, "position constrained");
    else if (i >= afterPrefix.length) add("minor", "prop", `${id}[${i}]`, "position no longer constrained");
    else compareSchemaNode(beforePrefix[i], afterPrefix[i], `${id}[${i}]`, add);
  }
}

function compareAdditionalOf(before, after, id, add) {
  const a = before.additionalProperties;
  const b = after.additionalProperties;
  if (a === undefined && b === undefined) return;
  if (isPlainObject(a) && isPlainObject(b)) {
    compareSchemaNode(a, b, `${id}.*`, add);
    return;
  }
  if (json(a) === json(b)) return;
  if (b === false) add("major", "prop", id, "additional properties no longer allowed");
  else if (a === false) add("minor", "prop", id, "additional properties now allowed");
  else add("major", "prop", id, `additionalProperties ${json(a)} to ${json(b)}`);
}

function compareKeywordsOf(before, after, id, add) {
  const annotated = [];
  for (const key of keysOf({ ...before, ...after })) {
    if (STRUCTURAL.has(key)) continue;
    const a = before[key];
    const b = after[key];
    if (json(a) === json(b)) continue;
    if (ANNOTATIONS.has(key)) {
      annotated.push(key);
      continue;
    }
    compareKeyword(key, a, b, id, add);
  }
  if (annotated.length) add("patch", "prop", id, `${annotated.join(", ")} changed`);
}

function compareKeyword(key, a, b, id, add) {
  if (key === "type") return compareType(a, b, id, add);
  if (key === "enum") return compareEnum(a, b, id, add);
  if (key === "pattern") return comparePattern(a, b, id, add);
  if (UPPER_BOUNDS.has(key)) return compareBound(key, a, b, id, add, 1);
  if (LOWER_BOUNDS.has(key)) return compareBound(key, a, b, id, add, -1);
  if (key === "const") {
    if (a === undefined) return add("major", "prop", id, `const ${json(b)} added`);
    if (b === undefined) return add("minor", "prop", id, "const removed");
    return add("major", "prop", id, `const ${json(a)} to ${json(b)}`);
  }
  if (key === "format") {
    // ajv-formats is installed in src/check, so `format` asserts rather than annotates.
    if (a === undefined) return add("major", "prop", id, `format "${b}" added`);
    if (b === undefined) return add("minor", "prop", id, `format "${a}" removed`);
    return add("major", "prop", id, `format "${a}" to "${b}"`);
  }
  if (key === "multipleOf") {
    if (b === undefined) return add("minor", "prop", id, "multipleOf removed");
    return add("major", "prop", id, `multipleOf ${fmt(a)} to ${fmt(b)}`);
  }
  if (key === "uniqueItems") {
    if (b) return add("major", "prop", id, "uniqueItems on");
    return add("minor", "prop", id, "uniqueItems off");
  }
  if (key === "$ref") {
    if (b === undefined) return add("minor", "prop", id, `$ref ${fmt(a)} removed`);
    return add("major", "prop", id, `$ref ${fmt(a)} to ${fmt(b)}`);
  }
  if (key === "anyOf" || key === "oneOf" || key === "allOf") return compareBranches(key, a, b, id, add);
  // Every other keyword is a constraint: gaining one can invalidate, losing one cannot.
  if (a === undefined) return add("major", "prop", id, `${key} added`);
  if (b === undefined) return add("minor", "prop", id, `${key} removed`);
  return add("major", "prop", id, `${key} changed`);
}

function compareType(a, b, id, add) {
  if (a === undefined) return add("major", "prop", id, `type constrained to ${typeLabel(b)}`);
  if (b === undefined) return add("minor", "prop", id, "type constraint removed");
  const before = typeSet(a);
  const after = typeSet(b);
  if ([...before].every((t) => after.has(t))) {
    return add("minor", "prop", id, `type ${typeLabel(a)} to ${typeLabel(b)}, widened`);
  }
  return add("major", "prop", id, `type ${typeLabel(a)} to ${typeLabel(b)}`);
}

function compareEnum(a, b, id, add) {
  if (a === undefined) return add("major", "prop", id, `enum added: ${sample(b)}`);
  if (b === undefined) return add("minor", "prop", id, "enum removed");
  const before = listOf(a).map(json);
  const after = new Set(listOf(b).map(json));
  const removed = before.filter((v) => !after.has(v));
  const beforeSet = new Set(before);
  const added = listOf(b).map(json).filter((v) => !beforeSet.has(v));
  if (removed.length) {
    add("major", "prop", id, `enum member${removed.length === 1 ? "" : "s"} ${removed.join(", ")} removed`);
  }
  if (added.length) {
    add("minor", "prop", id, `enum member${added.length === 1 ? "" : "s"} ${added.join(", ")} added`);
  }
}

/** Deciding whether one regular expression accepts every string another accepts is undecidable in
 *  the general case, and the tractable cases are not worth the machinery. Any change to a pattern
 *  is therefore breaking unless the two strings are identical. */
function comparePattern(a, b, id, add) {
  if (a === undefined) return add("major", "prop", id, `pattern /${b}/ added`);
  if (b === undefined) return add("minor", "prop", id, `pattern /${a}/ removed`);
  return add("major", "prop", id, `pattern /${a}/ to /${b}/, treated as breaking`);
}

/** @param {1|-1} loosens 1 when a larger number is looser, -1 when a smaller number is looser. */
function compareBound(key, a, b, id, add, loosens) {
  if (a === undefined) return add("major", "prop", id, `${key} ${fmt(b)} added`);
  if (b === undefined) return add("minor", "prop", id, `${key} ${fmt(a)} removed`);
  if (typeof a !== "number" || typeof b !== "number") return add("major", "prop", id, `${key} ${fmt(a)} to ${fmt(b)}`);
  const looser = loosens === 1 ? b > a : b < a;
  const word = loosens === 1 ? (looser ? "widened" : "narrowed") : (looser ? "lowered" : "raised");
  return add(looser ? "minor" : "major", "prop", id, `${key} ${a} to ${b}, ${word}`);
}

function compareBranches(key, a, b, id, add) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    if (a === undefined) return add("major", "prop", id, `${key} added`);
    if (b === undefined) return add("minor", "prop", id, `${key} removed`);
    return add("major", "prop", id, `${key} changed`);
  }
  const before = a.map(json);
  const after = b.map(json);
  const afterSet = new Set(after);
  const beforeSet = new Set(before);
  const removed = before.filter((v) => !afterSet.has(v)).length;
  const added = after.filter((v) => !beforeSet.has(v)).length;
  if (!removed && !added) return;
  if (key === "allOf") {
    if (added) add("major", "prop", id, `allOf gained ${added} branch${added === 1 ? "" : "es"}`);
    if (removed) add("minor", "prop", id, `allOf lost ${removed} branch${removed === 1 ? "" : "es"}`);
    return;
  }
  if (removed) {
    add("major", "prop", id, `${key} lost ${removed} branch${removed === 1 ? "" : "es"}`);
  }
  if (added) {
    // A new oneOf branch can make a value match two branches at once, which oneOf rejects.
    const ambiguous = key === "oneOf";
    const why = ambiguous ? ", a value may now match two branches" : "";
    add(ambiguous ? "major" : "minor", "prop", id, `${key} gained ${added} branch${added === 1 ? "" : "es"}${why}`);
  }
}

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const listOf = (v) => (Array.isArray(v) ? v : []);
const json = (v) => JSON.stringify(v ?? null);
const typeSet = (t) => new Set((Array.isArray(t) ? t : [t]).map(String));
const typeLabel = (t) => [...typeSet(t)].sort().join("|");
const sample = (values) => {
  const all = listOf(values).map(json);
  return all.length > 3 ? `${all.slice(0, 3).join(", ")} and ${all.length - 3} more` : all.join(", ");
};

function compareLabels(a, b, add) {
  const aCodes = localeCodes(a.manifest);
  const bCodes = localeCodes(b.manifest);
  for (const code of aCodes) {
    if (!bCodes.includes(code)) add("major", "locale", code, "removed");
  }
  for (const code of bCodes) {
    if (!aCodes.includes(code)) add("minor", "locale", code, "added");
  }
  for (const code of bCodes) {
    if (!aCodes.includes(code)) continue;
    const before = flatten(a.labels?.[code]);
    const after = flatten(b.labels?.[code]);
    for (const key of keysOf(before)) {
      if (!(key in after)) add("major", "label", `${code}:${key}`, "removed");
      else if (before[key] !== after[key]) add("patch", "label", `${code}:${key}`, "copy changed");
    }
    for (const key of keysOf(after)) {
      if (!(key in before)) add("minor", "label", `${code}:${key}`, "added");
    }
  }
}

function compareLists(a, b, add) {
  const aPresets = index(a.manifest.presets, "id");
  const bPresets = index(b.manifest.presets, "id");
  for (const id of keysOf(aPresets)) if (!bPresets[id]) add("major", "preset", id, "removed");
  for (const id of keysOf(bPresets)) if (!aPresets[id]) add("minor", "preset", id, "added");

  const aRules = index(a.manifest.editorial, "id");
  const bRules = index(b.manifest.editorial, "id");
  for (const id of keysOf(aRules)) if (!bRules[id]) add("minor", "editorial", id, "removed");
  for (const id of keysOf(bRules)) {
    if (!aRules[id]) add("minor", "editorial", id, "added");
    else if (JSON.stringify(aRules[id]) !== JSON.stringify(bRules[id])) add("patch", "editorial", id, "rule changed");
  }

  const aFonts = new Set((a.manifest.fonts ?? []).map(fontKey));
  const bFonts = new Set((b.manifest.fonts ?? []).map(fontKey));
  for (const key of aFonts) if (!bFonts.has(key)) add("patch", "font", key, "removed");
  for (const key of bFonts) if (!aFonts.has(key)) add("patch", "font", key, "added");
}

function compareFiles(a, b, add) {
  const before = a.manifest.files ?? {};
  const after = b.manifest.files ?? {};
  if (!keysOf(before).length || !keysOf(after).length) return;
  const touched = [];
  for (const p of keysOf(before)) {
    if (!(p in after)) touched.push([p, "removed"]);
    else if (before[p] !== after[p]) touched.push([p, "changed"]);
  }
  for (const p of keysOf(after)) if (!(p in before)) touched.push([p, "added"]);
  touched.sort((x, y) => x[0].localeCompare(y[0]));
  if (touched.length > FILE_DETAIL_CAP) {
    add("patch", "file", `${touched.length} files`, "content changed");
    return;
  }
  for (const [p, detail] of touched) add("patch", "file", p, detail);
}

function readJsonEntry(entries, relPath) {
  if (!relPath) return null;
  const data = entries.get(relPath);
  if (!data) return null;
  try {
    return JSON.parse(decode(data));
  } catch {
    return null;
  }
}

function readLabels(entries, manifest) {
  const out = {};
  for (const locale of manifest?.locales ?? []) {
    if (!locale?.code) continue;
    out[locale.code] = readJsonEntry(entries, locale.labels) ?? {};
  }
  return out;
}

function defsOf(schema, group) {
  const defs = schema?.$defs?.[group];
  return defs && typeof defs === "object" ? defs : {};
}

function index(list, key) {
  const out = {};
  for (const item of Array.isArray(list) ? list : []) {
    if (item && item[key] !== undefined) out[String(item[key])] = item;
  }
  return out;
}

const keysOf = (obj) => Object.keys(obj ?? {}).sort();
const fontKey = (f) => `${f?.family ?? "?"} ${f?.weight ?? 400}${f?.style ? ` ${f.style}` : ""}`;
const fmt = (v) => (v === undefined || v === null ? "-" : String(v));

function sizeLabel(page) {
  const size = page?.size;
  if (!size) return "-";
  if (typeof size === "string") return size;
  return `${size.w ?? "?"}x${size.h ?? "?"}`;
}

function flatten(labels, prefix = "", out = {}) {
  if (!labels || typeof labels !== "object") return out;
  for (const [key, value] of Object.entries(labels)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) flatten(value, full, out);
    else out[full] = Array.isArray(value) ? value.join(" ") : String(value);
  }
  return out;
}

function localeCodes(manifest) {
  return (manifest?.locales ?? []).map((l) => l?.code).filter(Boolean);
}
