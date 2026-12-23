// The brand source directory and the compiled brand it becomes.
//
//   brands/<name>/
//     brand.json        identity, and the files: fonts, logos, assets, locales, docs
//     tokens.json       colour, themes, contrast pairs, type roles and scale, grid, radius, motion
//     voice/<code>.json how the brand writes in that language, and what it says
//     fonts/ logo/ assets/ docs/
//
// readBrandSource() reads and validates the three kinds of JSON; compileTokens() resolves every
// reference in tokens.json to a value; the compiled brand is one JSON document (manifest.json in a
// .brand) that carries all of it, so a template, a website export or an agent reads one thing.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import semver from "semver";
import { diag } from "../core/diagnostics.mjs";
import { contrastRatio, parseColor, toHex } from "./color.mjs";

const Ajv = Ajv2020.default ?? Ajv2020;
const formats = addFormats.default ?? addFormats;

export const BRAND_FORMAT = 1;
export const BRAND_SOURCE = "brand.json";
export const BRAND_EXT = ".brand";
export const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/** The roles a theme maps to colours. Templates and the web export read these names. */
export const THEME_ROLES = Object.freeze([
  "bg", "surface", "raised", "border", "borderStrong", "text", "textMuted",
  "accent", "accentInk", "signal", "focus", "success", "attention", "danger", "info",
]);

/** Pairs every theme must pass, on top of the ones tokens.json declares. */
export const THEME_PAIRS = Object.freeze([
  ["text", "bg", 4.5],
  ["textMuted", "bg", 4.5],
  ["accentInk", "accent", 4.5],
]);

const SCHEMA_URL = new URL("../../schema/brand.schema.json", import.meta.url);
let compiled = null;

function validators() {
  if (compiled) return compiled;
  const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
  formats(ajv);
  const schema = JSON.parse(readFileSync(SCHEMA_URL, "utf8"));
  ajv.addSchema(schema);
  const ref = (def) => ajv.compile({ $ref: `${schema.$id}#/$defs/${def}` });
  compiled = { brand: ajv.getSchema(schema.$id), tokens: ref("tokens"), voice: ref("voiceFile") };
  return compiled;
}

function schemaDiagnostics(validate, value, file) {
  if (validate(value)) return [];
  const seen = new Set();
  const out = [];
  for (const err of validate.errors ?? []) {
    // oneOf reports every branch; the branch messages say nothing the pointer does not.
    if (err.keyword === "oneOf" || err.keyword === "if") continue;
    const pointer = err.instancePath || "";
    const what = err.keyword === "additionalProperties"
      ? `unknown key "${err.params.additionalProperty}"`
      : err.keyword === "required"
        ? `missing required key "${err.params.missingProperty}"`
        : err.keyword === "enum"
          ? `must be one of ${err.params.allowedValues.map((v) => JSON.stringify(v)).join(", ")}`
          : err.message;
    const key = `${pointer}|${what}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(diag("BR-E001", { path: `${file}#${pointer}`, message: `${file}${pointer ? ` ${pointer}` : ""}: ${what}` }));
  }
  return out;
}

function readJson(abs, rel, diagnostics) {
  let text;
  try {
    text = readFileSync(abs, "utf8");
  } catch {
    diagnostics.push(diag("BR-E002", { path: rel, message: `${rel} does not exist` }));
    return null;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    diagnostics.push(diag("BR-E001", { path: rel, message: `${rel} is not valid JSON: ${err.message}`, hint: "Fix the JSON syntax the message names — a trailing comma or an unquoted key, usually." }));
    return null;
  }
}

/** A relative path that stays inside the brand directory. */
export function inside(root, rel) {
  if (typeof rel !== "string" || rel === "" || path.isAbsolute(rel) || rel.includes("\\")) return null;
  const target = path.resolve(root, rel);
  return target === root || target.startsWith(root + path.sep) ? target : null;
}

export function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Read a brand source directory: brand.json, its tokens file and one voice file per locale, each
 * validated against schema/brand.schema.json.
 * @returns {{ root: string, brand: object|null, tokens: object|null, voices: Record<string, object>,
 *             diagnostics: object[] }}
 */
export function readBrandSource(dir) {
  const root = path.resolve(dir);
  const diagnostics = [];
  const v = validators();
  const out = { root, brand: null, tokens: null, voices: {}, diagnostics };

  if (!existsSync(path.join(root, BRAND_SOURCE))) {
    diagnostics.push(diag("BR-E001", {
      path: BRAND_SOURCE,
      message: `no brand.json in ${root}`,
      hint: "A brand source directory starts with brand.json; `vx brand new <name>` writes one, `vx brand new <name> --from-kit <dir>` imports a brand kit.",
    }));
    return out;
  }
  const brand = readJson(path.join(root, BRAND_SOURCE), BRAND_SOURCE, diagnostics);
  if (!brand) return out;
  diagnostics.push(...schemaDiagnostics(v.brand, brand, BRAND_SOURCE));
  out.brand = brand;

  const tokensRel = typeof brand.tokens === "string" ? brand.tokens : "tokens.json";
  const tokensAbs = inside(root, tokensRel);
  if (tokensAbs) {
    const tokens = readJson(tokensAbs, tokensRel, diagnostics);
    if (tokens) {
      diagnostics.push(...schemaDiagnostics(v.tokens, tokens, tokensRel));
      out.tokens = tokens;
    }
  }

  for (const locale of Array.isArray(brand.locales) ? brand.locales : []) {
    if (!locale || typeof locale.code !== "string" || typeof locale.voice !== "string") continue;
    const abs = inside(root, locale.voice);
    if (!abs) continue;
    const voice = readJson(abs, locale.voice, diagnostics);
    if (!voice) continue;
    diagnostics.push(...schemaDiagnostics(v.voice, voice, locale.voice));
    out.voices[locale.code] = voice;
  }
  return out;
}

// ==========================================================================
// tokens
// ==========================================================================

/** "#0E1116" or { value, group, use } → { value, group, use }. */
export function colorEntry(raw) {
  if (typeof raw === "string") return { value: raw, group: null, use: null };
  if (raw && typeof raw === "object") return { value: raw.value, group: raw.group ?? null, use: raw.use ?? null };
  return { value: null, group: null, use: null };
}

/**
 * Every reference in tokens.json resolved to a value: theme roles to colours, contrast pairs to
 * ratios, type styles to their family. What does not resolve is a BR-E003; what does not pass
 * its minimum is a BR-E004.
 */
export function compileTokens(tokens, { file = "tokens.json" } = {}) {
  const diagnostics = [];
  const t = tokens ?? {};
  const color = {};
  for (const [name, raw] of Object.entries(t.color ?? {})) {
    const entry = colorEntry(raw);
    if (!parseColor(entry.value)) {
      diagnostics.push(diag("BR-E003", {
        path: `${file}#/color/${name}`,
        message: `colour "${name}" is ${JSON.stringify(entry.value ?? null)}, which is not a colour`,
        hint: "Write it as #RRGGBB, #RRGGBBAA, rgb(…), rgba(…) or hsl(…).",
      }));
      continue;
    }
    color[name] = { value: toHex(entry.value), group: entry.group, use: entry.use };
  }

  const resolve = (ref) => {
    if (typeof ref !== "string") return null;
    if (Object.hasOwn(color, ref)) return { value: color[ref].value, ref };
    if (parseColor(ref)) return { value: toHex(ref), ref: null };
    return null;
  };

  const themeIn = t.theme ?? {};
  const themes = {};
  const themeRefs = {};
  for (const [kind, roles] of Object.entries(themeIn)) {
    if (kind === "default" || !roles || typeof roles !== "object") continue;
    themes[kind] = {};
    themeRefs[kind] = {};
    for (const [role, ref] of Object.entries(roles)) {
      const hit = resolve(ref);
      if (!hit) {
        diagnostics.push(diag("BR-E003", {
          path: `${file}#/theme/${kind}/${role}`,
          message: `theme "${kind}" role "${role}" names ${JSON.stringify(ref)}, which is neither a colour of tokens.json nor a colour value`,
        }));
        continue;
      }
      themes[kind][role] = hit.value;
      themeRefs[kind][role] = hit.ref;
    }
  }
  const kinds = Object.keys(themes);
  let defaultTheme = typeof themeIn.default === "string" ? themeIn.default : kinds[0] ?? null;
  if (kinds.length > 0 && !kinds.includes(defaultTheme)) {
    diagnostics.push(diag("BR-E003", {
      path: `${file}#/theme/default`,
      message: `theme.default is "${themeIn.default}", but the themes are ${kinds.join(", ")}`,
      hint: `Set theme.default to one of ${kinds.join(", ")}.`,
    }));
    defaultTheme = kinds[0];
  }

  // A pair names colours, theme roles ("dark.textMuted") or literal values.
  const pairValue = (ref) => {
    const hit = resolve(ref);
    if (hit) return hit.value;
    const m = /^([a-z][a-z0-9-]*)\.([A-Za-z0-9]+)$/.exec(String(ref ?? ""));
    if (m && themes[m[1]]?.[m[2]]) return themes[m[1]][m[2]];
    return null;
  };
  const contrast = [];
  const pairs = (Array.isArray(t.contrast) ? t.contrast : []).map((p, i) => ({
    text: Array.isArray(p) ? p[0] : p?.text,
    ground: Array.isArray(p) ? p[1] : p?.ground,
    min: (Array.isArray(p) ? p[2] : p?.min) ?? 4.5,
    pointer: `${file}#/contrast/${i}`,
    declared: true,
  }));
  for (const [kind, roles] of Object.entries(themes)) {
    for (const [text, ground, min] of THEME_PAIRS) {
      if (roles[text] && roles[ground]) pairs.push({ text: `${kind}.${text}`, ground: `${kind}.${ground}`, min, pointer: `${file}#/theme/${kind}`, declared: false });
    }
  }
  const seenPairs = new Set();
  for (const pair of pairs) {
    const textValue = pairValue(pair.text);
    const groundValue = pairValue(pair.ground);
    if (!textValue || !groundValue) {
      diagnostics.push(diag("BR-E003", {
        path: pair.pointer,
        message: `contrast pair ${JSON.stringify(pair.text)} on ${JSON.stringify(pair.ground)}: ${!textValue ? pair.text : pair.ground} is not a colour, a theme role or a colour value`,
      }));
      continue;
    }
    const key = `${textValue}|${groundValue}|${pair.min}`;
    const ratio = contrastRatio(textValue, groundValue);
    const pass = ratio !== null && ratio >= pair.min;
    // A theme pair that repeats a declared one is measured once, under the declared name.
    if (seenPairs.has(key) && !pair.declared) continue;
    seenPairs.add(key);
    contrast.push({ text: pair.text, ground: pair.ground, textValue, groundValue, min: pair.min, ratio, pass, declared: pair.declared });
    if (!pass) {
      diagnostics.push(diag("BR-E004", {
        path: pair.pointer,
        message: `${pair.text} (${textValue}) on ${pair.ground} (${groundValue}) is ${ratio}:1, below ${pair.min}:1`,
        meta: { ratio, min: pair.min },
      }));
    }
  }

  const font = { ...(t.font ?? {}) };
  const type = {};
  for (const [name, style] of Object.entries(t.type ?? {})) {
    const role = style.font ?? (Object.hasOwn(font, "sans") ? "sans" : Object.keys(font)[0]);
    if (!Object.hasOwn(font, role)) {
      diagnostics.push(diag("BR-E003", {
        path: `${file}#/type/${name}/font`,
        message: `type style "${name}" uses font role "${role}", which tokens.json's font does not define (${Object.keys(font).join(", ") || "none"})`,
        hint: `Set "font" to one of ${Object.keys(font).join(", ") || "the roles you add under font"}.`,
      }));
    }
    type[name] = {
      font: role,
      family: font[role] ?? null,
      weight: style.weight ?? 400,
      style: style.style ?? "normal",
      size: style.size,
      line: style.line ?? null,
      track: style.track ?? 0,
      case: style.case ?? "none",
    };
  }
  return {
    tokens: {
      prefix: t.prefix ?? null,
      color,
      theme: { default: defaultTheme, ...themes },
      themeRefs,
      contrast,
      font,
      type,
      grid: t.grid ?? {},
      radius: t.radius ?? {},
      space: t.space ?? {},
      motion: t.motion ?? {},
    },
    diagnostics,
  };
}

// ==========================================================================
// placeholders and voice parity
// ==========================================================================

// "[the brand's line]", "TODO", "TBD", "lorem ipsum", "XXX": the marks a scaffold or a template
// leaves, which no published brand may carry.
const PLACEHOLDER = /\bTODO\b|\bTBD\b|\bFIXME\b|lorem ipsum|\bXXX\b|\[[^\]\n]{2,}\]/i;

export function isPlaceholder(text) {
  return typeof text === "string" && PLACEHOLDER.test(text);
}

/** Every string inside a value, with its JSON pointer. */
export function strings(value, pointer = "") {
  const out = [];
  if (typeof value === "string") out.push({ pointer, value });
  else if (Array.isArray(value)) value.forEach((v, i) => out.push(...strings(v, `${pointer}/${i}`)));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "$schema") continue;
      out.push(...strings(v, `${pointer}/${k.replaceAll("~", "~0").replaceAll("/", "~1")}`));
    }
  }
  return out;
}

/** The shape of a voice file: which fields hold text, and how many items each list has. */
export function voiceShape(voice) {
  const shape = {};
  const walk = (value, at) => {
    if (Array.isArray(value)) {
      shape[at] = `[${value.length}]`;
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) if (k !== "$schema") walk(v, at ? `${at}.${k}` : k);
      return;
    }
    if (typeof value === "string" && value.trim() !== "") shape[at] = "text";
  };
  walk(voice, "");
  return shape;
}

// ==========================================================================
// the compiled brand's public surface, for the semver policy
// ==========================================================================

/** What a template or a website may depend on. Removing any of it is a major change. */
export function brandSurface(manifest) {
  const tokens = manifest?.tokens ?? {};
  const out = new Set();
  for (const name of Object.keys(tokens.color ?? {})) out.add(`colour "${name}"`);
  for (const [kind, roles] of Object.entries(tokens.theme ?? {})) {
    if (kind === "default") continue;
    out.add(`theme "${kind}"`);
    for (const role of Object.keys(roles ?? {})) out.add(`theme role "${kind}.${role}"`);
  }
  for (const role of Object.keys(tokens.font ?? {})) out.add(`font role "${role}"`);
  for (const name of Object.keys(tokens.type ?? {})) out.add(`type style "${name}"`);
  for (const logo of manifest?.logos ?? []) out.add(`logo "${logo.id}"`);
  for (const asset of manifest?.assets ?? []) out.add(`asset "${asset.id}"`);
  for (const locale of manifest?.locales ?? []) out.add(`locale "${locale.code}"`);
  return out;
}

/** "major" when something was removed, "minor" when something was added, else "patch". */
export function diffBrands(before, after) {
  const a = brandSurface(before);
  const b = brandSurface(after);
  const removed = [...a].filter((x) => !b.has(x)).sort();
  const added = [...b].filter((x) => !a.has(x)).sort();
  return { kind: removed.length ? "major" : added.length ? "minor" : "patch", removed, added };
}

/** 0.x minors carry breaking changes by npm convention, so they count as a major bump. */
export function isMajorBump(from, to) {
  if (!semver.valid(from) || !semver.valid(to)) return true;
  if (semver.major(to) > semver.major(from)) return true;
  return semver.major(from) === 0 && semver.minor(to) > semver.minor(from);
}

export function brandFileName(name, version) {
  return `${name}-${version}${BRAND_EXT}`;
}
