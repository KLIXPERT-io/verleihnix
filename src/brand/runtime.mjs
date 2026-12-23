// The brand as a template sees it: ctx.brand. Built once per document by the engine, before any
// template code runs — fonts registered, logos parsed — so a layout reads values and asks for
// elements, and never touches a file. The brand sheet (vx brand preview) draws with the same
// object, so what the sheet shows is what a template gets.
import { readFileSync } from "node:fs";
import path from "node:path";
import React from "react";
import {
  Circle,
  ClipPath,
  Defs,
  Ellipse,
  Font,
  G,
  Line,
  LinearGradient,
  Path,
  Polygon,
  Polyline,
  RadialGradient,
  Rect,
  Stop,
  Svg,
} from "@react-pdf/renderer";
import { CheckError } from "../core/errors.mjs";
import { isBuiltinFace } from "./fonts.mjs";
import { inside, isFile } from "./model.mjs";
import { readSvg, repaint } from "./svg.mjs";

const e = React.createElement;
const PRIMITIVES = { Svg, G, Path, Rect, Circle, Ellipse, Line, Polyline, Polygon, Defs, LinearGradient, RadialGradient, Stop, ClipPath };

/**
 * Register every face the brand carries with the renderer, one family at a time. Returns the
 * family names; a built-in face needs no registration and is skipped.
 */
export function registerBrandFonts(manifest, root, { font = Font } = {}) {
  const families = new Map();
  for (const face of manifest?.fonts ?? []) {
    if (!face?.family || isBuiltinFace(face.family)) continue;
    const src = inside(root, face.file);
    if (!src || !isFile(src)) continue;
    if (!families.has(face.family)) families.set(face.family, []);
    families.get(face.family).push({ src, fontWeight: face.weight ?? 400, fontStyle: face.style ?? "normal" });
  }
  for (const [family, fonts] of families) font.register({ family, fonts });
  return [...families.keys()];
}

/** "de-AT" → the brand's "de-AT", else its "de", else its default locale. */
export function brandLocale(manifest, requested) {
  const locales = manifest?.locales ?? [];
  const fallback = (locales.find((l) => l.default) ?? locales[0])?.code ?? null;
  if (!requested) return fallback;
  const exact = locales.find((l) => l.code === requested);
  if (exact) return exact.code;
  const lang = String(requested).split("-")[0];
  return locales.find((l) => l.code === lang || l.code.split("-")[0] === lang)?.code ?? fallback;
}

const TRANSFORM = { upper: "uppercase", lower: "lowercase", title: "capitalize" };

/** A tokens.json type style as a react-pdf style object, scaled. */
export function textStyle(style, { scale = 1 } = {}) {
  if (!style) return {};
  const size = Math.round(style.size * scale * 100) / 100;
  const out = {
    fontFamily: style.family ?? undefined,
    fontWeight: style.weight ?? 400,
    fontSize: size,
  };
  if (style.style === "italic") out.fontStyle = "italic";
  if (style.line) out.lineHeight = Math.round((style.line / style.size) * 1000) / 1000;
  if (style.track) out.letterSpacing = Math.round(style.track * size * 100) / 100;
  if (TRANSFORM[style.case]) out.textTransform = TRANSFORM[style.case];
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out;
}

/** Theme roles with the fallbacks every template may rely on. */
function withFallbacks(roles = {}) {
  const r = { ...roles };
  r.surface ??= r.bg;
  r.raised ??= r.surface;
  r.textMuted ??= r.text;
  r.border ??= r.textMuted;
  r.borderStrong ??= r.border;
  r.accentInk ??= r.bg;
  r.signal ??= r.accent;
  r.focus ??= r.accent;
  for (const status of ["success", "attention", "danger", "info"]) r[status] ??= r.text;
  return r;
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function toElement(node, key) {
  const Type = PRIMITIVES[node.tag];
  if (!Type) return null;
  const children = node.children.map((child, i) => toElement(child, i)).filter(Boolean);
  return e(Type, { key, ...node.props }, ...children);
}

/**
 * ctx.brand. The parsed SVGs a check already holds may be passed in as logos; otherwise each
 * logo file is read and parsed here, once.
 */
export function makeBrandContext(manifest, root, { locale = null, logos = null } = {}) {
  const tokens = manifest.tokens ?? {};
  const code = brandLocale(manifest, locale);
  const parsed = new Map();
  for (const logo of manifest.logos ?? []) {
    let read = logos?.get?.(logo.id) ?? null;
    if (!read) {
      const abs = inside(root, logo.file);
      read = abs && isFile(abs) ? readSvg(readFileSync(abs, "utf8")) : null;
    }
    if (read?.tree) parsed.set(logo.id, read);
  }

  const themes = {};
  for (const [kind, roles] of Object.entries(tokens.theme ?? {})) {
    if (kind === "default") continue;
    themes[kind] = withFallbacks(roles);
  }
  const defaultTheme = tokens.theme?.default ?? Object.keys(themes)[0] ?? null;
  const theme = (kind) => {
    const k = kind && themes[kind] ? kind : defaultTheme;
    return { kind: k, ...(themes[k] ?? withFallbacks({ bg: "#FFFFFF", text: "#000000", accent: "#000000" })) };
  };

  const type = {};
  for (const [name, style] of Object.entries(tokens.type ?? {})) type[name] = textStyle(style);

  const color = {};
  for (const [name, entry] of Object.entries(tokens.color ?? {})) color[name] = entry.value;

  const pickLogo = (name, ground) => {
    const all = (manifest.logos ?? []).filter((l) => parsed.has(l.id));
    const exact = all.find((l) => l.id === name && (!ground || l.ground === ground));
    if (exact) return exact;
    const pool = all.filter((l) => l.id === name || l.kind === name);
    if (pool.length === 0) return null;
    const wanted = ground ?? defaultTheme ?? "light";
    const dark = wanted === "dark" || themes[wanted] && isDarkTheme(themes[wanted]);
    const order = [wanted, "current", dark ? "white" : "black", dark ? "dark" : "light"];
    for (const g of order) {
      const hit = pool.find((l) => l.ground === g);
      if (hit) return hit;
    }
    return ground ? null : pool[0];
  };

  const logo = (name, opts = {}) => {
    const { ground = null, height = null, width = null, color: mono = null, current = null, style = {} } = opts;
    const chosen = pickLogo(name, ground);
    if (!chosen) {
      const known = (manifest.logos ?? []).map((l) => `${l.id}${l.ground ? ` (${l.ground})` : ""}`).join(", ") || "none";
      throw new CheckError(`brand ${manifest.name} has no logo "${name}"${ground ? ` for the ${ground} ground` : ""}`, {
        code: "BR-E003",
        path: name,
        hint: `Template coder: ask for one of the brand's logos by id or kind — ${known} — or check ctx.brand.hasLogo() first.`,
      });
    }
    const read = parsed.get(chosen.id);
    const [, , vbW, vbH] = read.viewBox;
    let h = height;
    let w = width;
    if (h === null && w === null) h = 24;
    if (w === null) w = (h * vbW) / vbH;
    if (h === null) h = (w * vbH) / vbW;
    const ink = current ?? theme(ground && themes[ground] ? ground : chosen.ground === "dark" || chosen.ground === "white" ? darkKind() : lightKind()).text;
    const tree = repaint(read.tree, { current: ink, mono });
    return e(Svg, { viewBox: read.viewBox.join(" "), width: round(w), height: round(h), style }, ...tree.children.map((child, i) => toElement(child, i)).filter(Boolean));
  };

  const darkKind = () => (themes.dark ? "dark" : Object.keys(themes).find((k) => isDarkTheme(themes[k])) ?? defaultTheme);
  const lightKind = () => (themes.light ? "light" : Object.keys(themes).find((k) => !isDarkTheme(themes[k])) ?? defaultTheme);

  const asset = (ref) => {
    const entry = (manifest.assets ?? []).find((a) => a.id === ref) ?? (manifest.assets ?? []).find((a) => a.file === ref);
    const abs = entry ? inside(root, entry.file) : null;
    if (!abs || !isFile(abs)) {
      throw new CheckError(`brand ${manifest.name} has no asset "${ref}"`, {
        code: "BR-E003",
        path: String(ref),
        hint: `Template coder: name an asset by its id — ${(manifest.assets ?? []).map((a) => a.id).join(", ") || "the brand carries none"}.`,
      });
    }
    return abs;
  };

  const voices = manifest.voice ?? {};
  const voiceFor = (requested) => {
    const c = brandLocale(manifest, requested);
    return deepFreeze({ locale: c, voice: clone(voices[c]?.voice) ?? {}, messaging: clone(voices[c]?.messaging) ?? {} });
  };
  const current = voiceFor(code);

  return deepFreeze({
    name: manifest.name,
    version: manifest.version,
    displayName: manifest.displayName,
    description: manifest.description ?? "",
    identity: clone(manifest.identity ?? {}),
    locale: current.locale,
    voice: current.voice,
    messaging: current.messaging,
    voiceFor,
    color,
    colors: clone(tokens.color ?? {}),
    themes: { default: defaultTheme, ...clone(themes) },
    theme,
    font: clone(tokens.font ?? {}),
    faces: (manifest.fonts ?? []).map((f) => ({ family: f.family, weight: f.weight, style: f.style ?? "normal" })),
    type,
    typeScale: clone(tokens.type ?? {}),
    textStyle: (name, opts) => textStyle(tokens.type?.[name], opts),
    grid: clone(tokens.grid ?? {}),
    radius: clone(tokens.radius ?? {}),
    space: clone(tokens.space ?? {}),
    logos: (manifest.logos ?? []).map((l) => ({ id: l.id, kind: l.kind, ground: l.ground, background: l.background ?? null, width: l.width, height: l.height, description: l.description ?? null })),
    hasLogo: (name, { ground = null } = {}) => pickLogo(name, ground) !== null,
    logo,
    assets: (manifest.assets ?? []).map((a) => ({ id: a.id, kind: a.kind ?? null, file: a.file, description: a.description ?? null })),
    asset,
  });
}

function isDarkTheme(roles) {
  const hex = String(roles?.bg ?? "#FFFFFF").replace("#", "");
  if (hex.length < 6) return false;
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

const round = (n) => Math.round(n * 100) / 100;

/** Read a brand's compiled manifest from an extracted root (the build child's way in). */
export function readEmbeddedBrand(packageRoot, dir = "brand") {
  const root = inside(packageRoot, dir);
  const file = root ? path.join(root, "manifest.json") : null;
  if (!file || !isFile(file)) {
    throw new CheckError(`the template package embeds no brand at ${dir}/`, {
      code: "BR-E011",
      path: dir,
      hint: "Template coder: pack the template again; `vx lm pack` embeds the brand template.json names.",
    });
  }
  return { manifest: JSON.parse(readFileSync(file, "utf8")), root };
}
