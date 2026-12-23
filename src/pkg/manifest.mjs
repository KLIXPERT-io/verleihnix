// The manifest layer: schema validation, geometry resolution, editorial rule policing.
// `template.json` in a template source directory, `manifest.json` at the root of a .lm.
import { readFileSync } from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import semver from "semver";
import { CheckError } from "../core/errors.mjs";
import { diag } from "../core/diagnostics.mjs";

const Ajv = Ajv2020.default ?? Ajv2020;
const formats = addFormats.default ?? addFormats;

export const PAGE_SIZES = {
  A4: { w: 595.28, h: 841.89 },
  Letter: { w: 612, h: 792 },
};

const SCHEMA_URL = new URL("../../schema/manifest.schema.json", import.meta.url);

let compiled = null;

// Compiled on first use: importing this module must not touch the disk.
function validator() {
  if (compiled) return compiled;
  const schema = JSON.parse(readFileSync(SCHEMA_URL, "utf8"));
  const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true, unicodeRegExp: true });
  formats(ajv);
  compiled = ajv.compile(schema);
  return compiled;
}

const pt = (n) => Math.round(n * 1e4) / 1e4;

function pointer(instancePath, key) {
  if (key == null) return instancePath === "" ? "/" : instancePath;
  return `${instancePath}/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`;
}

// `/layouts/0/role` reads better as `layouts[0].role` in a message addressed to a human.
function fieldName(jsonPointer) {
  const parts = jsonPointer.split("/").filter(Boolean);
  let out = "";
  for (const raw of parts) {
    const seg = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (/^\d+$/.test(seg)) out += `[${seg}]`;
    else out += out ? `.${seg}` : seg;
  }
  return out || "(root)";
}

const listOf = (values) => values.map((v) => JSON.stringify(v)).join(", ");

const PATTERN_HELP = [
  ["/$defs/semver", "must be a semantic version, for example `1.0.0`"],
  ["/$defs/sha256", "must be a checksum of the form `sha256-<base64>`"],
  ["/$defs/relPath", "must be a relative path inside the package, for example `template/index.mjs`"],
  ["/properties/name", "must be `<customer>/<template>` in lowercase, for example `acme/guide`"],
  ["/$defs/locale/properties/code", "must be a language code such as `en` or `de-AT`"],
];

function patternMessage(err) {
  for (const [needle, help] of PATTERN_HELP) {
    if (err.schemaPath.includes(needle)) return help;
  }
  if (err.schemaPath.endsWith("/properties/id/pattern")) {
    return "must be lowercase letters, digits and hyphens";
  }
  return `must match ${err.params.pattern}`;
}

// Point at the field the reader has to touch, not at the object that contains it.
function errorPointer(err) {
  if (err.keyword === "required") return pointer(err.instancePath, err.params.missingProperty);
  if (err.keyword === "additionalProperties") {
    return pointer(err.instancePath, err.params.additionalProperty);
  }
  return pointer(err.instancePath);
}

function messageFor(err) {
  const where = fieldName(err.instancePath);
  switch (err.keyword) {
    case "required":
      return `manifest is missing required field \`${fieldName(pointer(err.instancePath, err.params.missingProperty))}\``;
    case "additionalProperties":
      return `unknown manifest field \`${fieldName(pointer(err.instancePath, err.params.additionalProperty))}\``;
    case "const":
      return err.instancePath === "/lm"
        ? "this engine reads `lm: 1` packages only"
        : `\`${where}\` must be ${JSON.stringify(err.params.allowedValue)}`;
    case "enum":
      return `\`${where}\` must be one of: ${listOf(err.params.allowedValues)}`;
    case "type":
      return `\`${where}\` must be ${err.params.type === "object" ? "an object" : `a ${err.params.type}`}`;
    case "not":
      return err.schemaPath.includes("/$defs/relPath")
        ? `\`${where}\` must be a relative path inside the package: no leading slash, no \`..\`, no \`.\` segment`
        : `\`${where}\` ${err.message}`;
    case "pattern":
      return `\`${where}\` ${patternMessage(err)}`;
    case "oneOf":
      return err.instancePath === "/page/size"
        ? "`page.size` must be \"A4\", \"Letter\", or an object `{ w, h }` in points"
        : `\`${where}\` must match exactly one of the allowed shapes`;
    case "minItems":
      return `\`${where}\` must list at least ${err.params.limit} entr${err.params.limit === 1 ? "y" : "ies"}`;
    case "minProperties":
      return `\`${where}\` must set at least ${err.params.limit} propert${err.params.limit === 1 ? "y" : "ies"}`;
    default:
      return `\`${where}\` ${err.message}`;
  }
}

function hintFor(err) {
  const where = fieldName(err.instancePath);
  switch (err.keyword) {
    case "required":
      return `Add \`${fieldName(pointer(err.instancePath, err.params.missingProperty))}\` to the manifest; every field in schema/manifest.schema.json marked required is a MUST.`;
    case "additionalProperties":
      return "Remove the field or fix its spelling — the manifest schema is closed, so a typo shows up here.";
    case "const":
      return err.instancePath === "/lm"
        ? "Set `lm: 1`. A later format version needs a later engine."
        : `Set \`${where}\` to ${JSON.stringify(err.params.allowedValue)}.`;
    case "enum":
      return `Pick one of ${listOf(err.params.allowedValues)} for \`${where}\`.`;
    case "not":
    case "pattern":
      return `Rewrite \`${where}\`: ${patternMessage(err).replace(/^must /, "it must ")}.`;
    case "oneOf":
      return err.instancePath === "/page/size"
        ? 'Use "A4", "Letter", or `{ "w": 595.28, "h": 841.89 }`.'
        : `Make \`${where}\` match one of the shapes the schema allows.`;
    default:
      return `Correct \`${where}\` in the manifest and pack again.`;
  }
}

// ajv reports every failing branch of a `oneOf`; only the summary is useful to a reader,
// and the `if` error always duplicates the `then` error next to it.
function prune(errors) {
  const oneOfAt = new Set(errors.filter((e) => e.keyword === "oneOf").map((e) => e.instancePath));
  return errors.filter((e) => {
    if (e.keyword === "if") return false;
    if (!e.schemaPath.includes("/oneOf/")) return true;
    for (const at of oneOfAt) {
      if (e.instancePath === at || e.instancePath.startsWith(`${at}/`)) return false;
    }
    return true;
  });
}

/**
 * Validate a manifest against schema/manifest.schema.json and the geometry rules the
 * schema cannot express.
 * @param {object} manifest
 * @param {{ file?: string, path?: string, packed?: boolean }} [opts]  `file` (or `path`) is the
 *   manifest's own location; `packed` defaults to true when it is called `manifest.json`, the
 *   name only a packed archive uses.
 * @returns {import("../core/diagnostics.mjs").Diagnostic[]}
 */
export function validateManifest(manifest, { file, path: filePath, packed } = {}) {
  const source = file ?? filePath;
  const out = [];
  const meta = source ? { file: source } : undefined;
  const push = (code, at, message, hint) =>
    out.push(diag(code, { path: at, message, hint, meta }));

  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    push(
      "LM-E002",
      "/",
      "the manifest must be a JSON object",
      "Write template.json as a JSON object with `lm`, `name`, `version` and the rest of the MUST fields.",
    );
    return out;
  }

  const isPacked = packed ?? (source ? path.basename(source) === "manifest.json" : false);

  const validate = validator();
  if (!validate(manifest)) {
    for (const err of prune(validate.errors ?? [])) {
      // LM-E107 exists for exactly this omission and reads better than a schema violation.
      if (err.keyword === "required" && err.instancePath === "" && err.params.missingProperty === "guide") {
        push(
          "LM-E107",
          "/guide",
          "the manifest does not name an authoring guide (`guide`)",
          "Add `guide: \"SKILL.md\"` and write the guide; `vx lm skill` needs it to emit the authoring skill.",
        );
        continue;
      }
      push("LM-E002", errorPointer(err), messageFor(err), hintFor(err));
    }
  }

  if (typeof manifest.engine === "string" && !semver.validRange(manifest.engine)) {
    push(
      "LM-E002",
      "/engine",
      `\`engine\` is not a semver range: ${JSON.stringify(manifest.engine)}`,
      "Use a range such as `>=0.1.0` or `^1.2.0`.",
    );
  }

  duplicates(manifest.layouts, "id").forEach((id) =>
    push("LM-E002", "/layouts", `two layouts share the id ${JSON.stringify(id)}`, "Give every layout its own id; a data file selects a layout by id."),
  );
  duplicates(manifest.locales, "code").forEach((code) =>
    push("LM-E002", "/locales", `two locales share the code ${JSON.stringify(code)}`, "List every locale once."),
  );
  duplicates(manifest.presets, "id").forEach((id) =>
    push("LM-E002", "/presets", `two presets share the id ${JSON.stringify(id)}`, "Give every preset its own id."),
  );
  duplicates(manifest.editorial, "id").forEach((id) =>
    push("LM-E002", "/editorial", `two editorial rules share the id ${JSON.stringify(id)}`, "Give every editorial rule its own id; findings are reported by id."),
  );

  if (Array.isArray(manifest.fonts)) {
    const seen = new Map();
    manifest.fonts.forEach((f, i) => {
      if (!f || typeof f !== "object") return;
      const key = `${f.family}/${f.weight}/${f.style ?? "normal"}`;
      if (seen.has(key)) {
        push(
          "LM-E002",
          `/fonts/${i}`,
          `font ${JSON.stringify(f.family)} weight ${f.weight} ${f.style ?? "normal"} is listed twice`,
          "Drop the duplicate; one file per family, weight and style.",
        );
      }
      seen.set(key, i);
    });
  }

  if (Array.isArray(manifest.locales)) {
    const defaults = manifest.locales.filter((l) => l && l.default === true);
    if (defaults.length > 1) {
      push(
        "LM-E002",
        "/locales",
        `${defaults.length} locales are marked \`default: true\``,
        "Mark exactly one locale as the default; the others inherit from it.",
      );
    }
  }

  out.push(...geometryDiagnostics(manifest, meta));

  if (isPacked) {
    const files = manifest.files;
    if (!files || typeof files !== "object" || Object.keys(files).length === 0) {
      push(
        "LM-E002",
        "/files",
        "a packed manifest must carry a `files` checksum map",
        "Re-pack the template with `vx lm pack`; `files` is written by the packer, never by hand.",
      );
    } else {
      for (const key of ["entry", "schema", "guide"]) {
        const value = manifest[key];
        if (typeof value === "string" && !Object.hasOwn(files, value)) {
          push(
            "LM-E002",
            `/files`,
            `\`files\` has no checksum for the ${key} (${value})`,
            "Re-pack the template with `vx lm pack`; every archive entry needs a checksum.",
          );
        }
      }
    }
  }

  return out;
}

function duplicates(list, key) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const dupes = new Set();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const value = item[key];
    if (typeof value !== "string") continue;
    if (seen.has(value)) dupes.add(value);
    seen.add(value);
  }
  return [...dupes];
}

function geometryDiagnostics(manifest, meta) {
  const out = [];
  let page;
  try {
    page = pageGeometry(manifest);
  } catch {
    return out; // the schema has already said why `page` is unusable
  }

  const push = (at, message, hint) => out.push(diag("LM-E002", { path: at, message, hint, meta }));

  if (page.contentW <= 0) {
    push(
      "/page/margin",
      `margin ${page.margin} pt leaves no content width on a ${page.w} pt page`,
      "Lower `page.margin` so that `w - 2 * margin` is positive.",
    );
  }
  if (page.bodyBudget <= 0) {
    push(
      "/page",
      `bodyTop ${page.bodyTop} pt and bodyBottom ${page.bodyBottom} pt leave no body height on a ${page.h} pt page`,
      "Lower `page.bodyTop` or `page.bodyBottom`; their sum must stay below the page height.",
    );
  }

  if (Array.isArray(manifest.layouts)) {
    manifest.layouts.forEach((layout, i) => {
      if (!layout || typeof layout !== "object") return;
      const top = layout.body?.top ?? page.bodyTop;
      const bottom = layout.body?.bottom ?? page.bodyBottom;
      if (typeof top !== "number" || typeof bottom !== "number") return;
      if (page.h - top - bottom <= 0) {
        push(
          layout.body ? `/layouts/${i}/body` : `/layouts/${i}`,
          `layout ${JSON.stringify(layout.id)} has a body box of ${pt(page.h - top - bottom)} pt`,
          "Lower `body.top` or `body.bottom` for this layout; a layout needs a positive body budget.",
        );
      }
    });
  }

  return out;
}

function pageGeometry(manifest) {
  const page = manifest?.page;
  if (!page || typeof page !== "object") {
    throw new CheckError("manifest has no `page` geometry", {
      code: "LM-E002",
      path: "/page",
      hint: "Add `page` with a `size` and a `margin`.",
    });
  }
  let w;
  let h;
  if (typeof page.size === "string") {
    const known = PAGE_SIZES[page.size];
    if (!known) {
      throw new CheckError(`unknown page size ${JSON.stringify(page.size)}`, {
        code: "LM-E002",
        path: "/page/size",
        hint: `Use one of ${listOf(Object.keys(PAGE_SIZES))}, or give \`{ w, h }\` in points.`,
      });
    }
    ({ w, h } = known);
  } else if (page.size && typeof page.size === "object") {
    ({ w, h } = page.size);
  }
  if (typeof w !== "number" || typeof h !== "number" || !(w > 0) || !(h > 0)) {
    throw new CheckError("`page.size` does not resolve to a width and a height", {
      code: "LM-E002",
      path: "/page/size",
      hint: 'Use "A4", "Letter", or `{ "w": 595.28, "h": 841.89 }`.',
    });
  }
  const margin = typeof page.margin === "number" ? page.margin : 0;
  const bodyTop = typeof page.bodyTop === "number" ? page.bodyTop : margin;
  const bodyBottom = typeof page.bodyBottom === "number" ? page.bodyBottom : margin;
  return {
    size: page.size,
    w: pt(w),
    h: pt(h),
    margin: pt(margin),
    bodyTop: pt(bodyTop),
    bodyBottom: pt(bodyBottom),
    contentW: pt(w - margin * 2),
    bodyBudget: pt(h - bodyTop - bodyBottom),
  };
}

/**
 * Expand a validated manifest into the frozen, fully-resolved form every other module reads:
 * page geometry in points, an effective body box and budget per layout, indexed locales,
 * presets and layouts, fonts grouped by family.
 */
export function normaliseManifest(manifest) {
  const page = pageGeometry(manifest);

  const layouts = (Array.isArray(manifest.layouts) ? manifest.layouts : []).map((layout) => {
    const top = layout.body?.top ?? page.bodyTop;
    const bottom = layout.body?.bottom ?? page.bodyBottom;
    return {
      ...layout,
      flow: layout.flow === true,
      toc: layout.toc === true,
      blocks: layout.blocks === true,
      displayName: layout.displayName ?? layout.id,
      capabilities: {
        split: false,
        move: false,
        dense: false,
        condense: false,
        ...(layout.capabilities ?? {}),
      },
      body: { top: pt(top), bottom: pt(bottom) },
      bodyBudget: pt(page.h - top - bottom),
    };
  });

  const locales = (Array.isArray(manifest.locales) ? manifest.locales : []).map((locale) => ({
    ...locale,
    default: locale.default === true,
  }));
  const defaultLocale = (locales.find((l) => l.default) ?? locales[0])?.code ?? null;

  const presets = Array.isArray(manifest.presets) ? manifest.presets.map((p) => ({ ...p })) : [];
  const fonts = Array.isArray(manifest.fonts)
    ? manifest.fonts.map((f) => ({ style: "normal", ...f }))
    : [];
  const editorial = Array.isArray(manifest.editorial)
    ? manifest.editorial.map((r) => ({ ...r }))
    : [];

  const fontsByFamily = {};
  for (const font of [...fonts].sort(
    (a, b) => a.weight - b.weight || String(a.style).localeCompare(String(b.style)),
  )) {
    (fontsByFamily[font.family] ??= []).push(font);
  }

  const normalised = {
    ...manifest,
    page,
    layouts,
    locales,
    fonts,
    presets,
    editorial,
    layoutIndex: index(layouts, "id"),
    localeIndex: index(locales, "code"),
    presetIndex: index(presets, "id"),
    editorialIndex: index(editorial, "id"),
    fontsByFamily,
    defaultLocale,
    files: manifest.files ? { ...manifest.files } : {},
  };

  return deepFreeze(normalised);
}

function index(list, key) {
  const out = {};
  for (const item of list) {
    if (item && typeof item[key] === "string") out[item[key]] = item;
  }
  return out;
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

const COUNTABLE = "(?:\\d+(?:[.,]\\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|a dozen)";

/**
 * Questions a page-at-a-time reader cannot answer reliably (FR-027). Counting, arithmetic and
 * date comparison belong in `vx lm check`, where they are deterministic.
 *
 * Deliberately conservative about the thresholds: "more than" only fires in front of a number,
 * so "Does this page make exactly one argument?" and "Does the figure do more than decorate?"
 * both pass, while "How many bullets are on the page?" and "Are there at least 3 sources?" do
 * not. Every word pattern is anchored on word boundaries — "candidate" is not a date, "account"
 * is not a count.
 */
export const EDITORIAL_FORBIDDEN = [
  { id: "how-many", pattern: /\bhow many\b/i, why: "asks for a count" },
  { id: "how-much", pattern: /\bhow (?:much|often|long)\b/i, why: "asks for a quantity" },
  { id: "count", pattern: /\bcount(?:s|ed|ing)?\b/i, why: "asks for a count" },
  { id: "number-of", pattern: /\bnumber of\b/i, why: "asks for a count" },
  { id: "tally", pattern: /\btall(?:y|ies|ied)\b/i, why: "asks for a count" },
  { id: "sum", pattern: /\b(?:sum|sums|summed|subtotal|subtotals)\b/i, why: "asks for arithmetic" },
  { id: "total-of", pattern: /\btotals?\s+(?:of|number)\b/i, why: "asks for arithmetic" },
  { id: "arithmetic", pattern: /\b(?:adds? up|added up|subtracts?|divided by|multiplied|ratio of|average|averages|averaged|median|percent|percentage)\b/i, why: "asks for arithmetic" },
  { id: "threshold", pattern: new RegExp(`\\b(?:at least|at most|no more than|no fewer than|no less than|more than|less than)\\s+${COUNTABLE}\\b`, "i"), why: "asks for a numeric comparison" },
  { id: "comparison", pattern: /\b(?:fewer than|greater than|exceeds?|exceeded)\b/i, why: "asks for a numeric comparison" },
  { id: "date", pattern: /\bdates?\b/i, why: "asks about dates" },
  { id: "date-compare", pattern: /\b(?:earlier|later|older|newer|longer|shorter|sooner) than\b/i, why: "asks for a comparison" },
  { id: "ordering", pattern: /\b(?:before|after)\s/i, why: "asks about ordering, which the renderer settles" },
];

/**
 * FR-027: reject an editorial rule whose question needs counting, arithmetic or date
 * comparison. Those are `check` rules (FR-015, FR-016), not questions about a page.
 * @returns {import("../core/diagnostics.mjs").Diagnostic[]}
 */
export function checkEditorialRules(manifest) {
  const rules = Array.isArray(manifest?.editorial) ? manifest.editorial : [];
  const out = [];
  rules.forEach((rule, i) => {
    const question = rule?.question;
    if (typeof question !== "string") return;
    for (const forbidden of EDITORIAL_FORBIDDEN) {
      const hit = question.match(forbidden.pattern);
      if (!hit) continue;
      out.push(
        diag("LM-E108", {
          path: `/editorial/${i}/question`,
          message: `editorial rule ${JSON.stringify(rule.id ?? i)} ${forbidden.why}: ${JSON.stringify(hit[0])} in ${JSON.stringify(question)}`,
          hint: "Rewrite the question so one page answers it by being read, or move the rule to `vx lm check`, where counting and dates are decided deterministically.",
          meta: { rule: rule.id ?? null, matched: hit[0], pattern: forbidden.id },
        }),
      );
      break;
    }
  });
  return out;
}

/** The body height, in points, a layout may fill on one physical page. */
export function bodyBudgetFor(manifest, layoutId) {
  const layout = layoutById(manifest, layoutId);
  if (!layout) {
    throw new CheckError(`unknown layout ${JSON.stringify(layoutId)}`, {
      code: "LM-E012",
      path: "/layouts",
      hint: `Use one of the template's layouts: ${listOf((manifest?.layouts ?? []).map((l) => l.id))}.`,
    });
  }
  if (typeof layout.bodyBudget === "number") return layout.bodyBudget;
  const page = pageGeometry(manifest);
  const top = layout.body?.top ?? page.bodyTop;
  const bottom = layout.body?.bottom ?? page.bodyBottom;
  return pt(page.h - top - bottom);
}

/** @returns {object|undefined} the layout, from a raw or a normalised manifest. */
export function layoutById(manifest, layoutId) {
  if (manifest?.layoutIndex) return manifest.layoutIndex[layoutId];
  return (Array.isArray(manifest?.layouts) ? manifest.layouts : []).find((l) => l?.id === layoutId);
}

/** @returns {object|undefined} the locale, from a raw or a normalised manifest. */
export function localeByCode(manifest, code) {
  if (manifest?.localeIndex) return manifest.localeIndex[code];
  return (Array.isArray(manifest?.locales) ? manifest.locales : []).find((l) => l?.code === code);
}

/** The block vocabulary a package's content schema declares, sorted. */
export function blockNamesFrom(contentSchema) {
  const blocks = contentSchema?.$defs?.blocks;
  if (!blocks || typeof blocks !== "object") return [];
  return Object.keys(blocks).sort();
}

/** Does this engine build satisfy the package's `engine` range? */
export function engineCompatible(manifest, engineVersion) {
  const range = manifest?.engine;
  if (typeof range !== "string" || !semver.validRange(range)) return false;
  const version = semver.valid(engineVersion) ?? semver.valid(semver.coerce(engineVersion));
  return version ? semver.satisfies(version, range, { includePrerelease: true }) : false;
}

/** Does the installed renderer carry the major version the package pins? */
export function rendererCompatible(manifest, rendererVersion) {
  const major = manifest?.renderer?.major;
  if (!Number.isInteger(major)) return false;
  const version = semver.valid(rendererVersion) ?? semver.valid(semver.coerce(rendererVersion));
  return version ? semver.major(version) === major : false;
}
