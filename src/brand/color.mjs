// Colour values as a brand writes them, and the WCAG arithmetic the brand check runs on them.
// Contrast is computed, never eyeballed: a pair a brand declares is a promise to every template
// and website that uses it, so it is measured once here and the ratio travels in the package.

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC = /^(rgba?|hsla?)\(\s*([^)]*)\)$/i;

/**
 * "#0E1116", "#fff", "#0E111680", "rgb(14 17 22)", "rgba(255,255,255,0.06)", "hsl(220 10% 5%)",
 * "transparent" → { r, g, b, a } with r/g/b in 0..255 and a in 0..1. Anything else is null, so
 * a caller can say which value it could not read.
 * @returns {{ r: number, g: number, b: number, a: number }|null}
 */
export function parseColor(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (raw.toLowerCase() === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (HEX.test(raw)) {
    let hex = raw.slice(1);
    if (hex.length <= 4) hex = [...hex].map((c) => c + c).join("");
    const n = (i) => Number.parseInt(hex.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: hex.length === 8 ? round(n(6) / 255, 4) : 1 };
  }
  const m = FUNC.exec(raw);
  if (!m) return null;
  const parts = m[2].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;
  const alpha = parts.length === 4 ? channel(parts[3], 1) : 1;
  if (alpha === null) return null;
  if (m[1].toLowerCase().startsWith("rgb")) {
    const [r, g, b] = parts.slice(0, 3).map((p) => channel(p, 255));
    if ([r, g, b].some((c) => c === null)) return null;
    return { r: clamp(r, 0, 255), g: clamp(g, 0, 255), b: clamp(b, 0, 255), a: clamp(alpha, 0, 1) };
  }
  const h = Number.parseFloat(parts[0]);
  const s = channel(parts[1], 1);
  const l = channel(parts[2], 1);
  if (!Number.isFinite(h) || s === null || l === null) return null;
  return { ...hslToRgb(((h % 360) + 360) % 360, clamp(s, 0, 1), clamp(l, 0, 1)), a: clamp(alpha, 0, 1) };
}

/** A percentage reads against `scale`; a bare number is already on it. */
function channel(text, scale) {
  const t = String(text).trim();
  if (t.endsWith("%")) {
    const n = Number.parseFloat(t);
    return Number.isFinite(n) ? (n / 100) * scale : null;
  }
  const n = Number.parseFloat(t);
  return Number.isFinite(n) ? n : null;
}

function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const round = (n, places = 2) => Math.round(n * 10 ** places) / 10 ** places;

export function isColor(value) {
  return parseColor(value) !== null;
}

/** "#RRGGBB" (or "#RRGGBBAA" when translucent), upper case: the one spelling the docs print. */
export function toHex(color) {
  const c = typeof color === "string" ? parseColor(color) : color;
  if (!c) return null;
  const two = (n) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, "0");
  const base = `#${two(c.r)}${two(c.g)}${two(c.b)}`.toUpperCase();
  return c.a < 1 ? `${base}${two(c.a * 255).toUpperCase()}` : base;
}

/** A translucent text or hairline colour is seen over its ground, so it is measured that way. */
export function composite(top, bottom) {
  const a = top.a + bottom.a * (1 - top.a);
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const mix = (t, b) => (t * top.a + b * bottom.a * (1 - top.a)) / a;
  return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a };
}

/** WCAG 2.x relative luminance of an opaque colour. */
export function luminance(color) {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(color.r) + 0.7152 * lin(color.g) + 0.0722 * lin(color.b);
}

/**
 * The WCAG contrast ratio of `text` over `ground`, rounded to two places. A translucent ground is
 * laid on white first, the way a page would show it. Null when either value is not a colour.
 */
export function contrastRatio(text, ground) {
  const t = typeof text === "string" ? parseColor(text) : text;
  const g = typeof ground === "string" ? parseColor(ground) : ground;
  if (!t || !g) return null;
  const solidGround = g.a < 1 ? composite(g, { r: 255, g: 255, b: 255, a: 1 }) : g;
  const solidText = t.a < 1 ? composite(t, solidGround) : t;
  const [hi, lo] = [luminance(solidText), luminance(solidGround)].sort((a, b) => b - a);
  return round((hi + 0.05) / (lo + 0.05), 2);
}

/** Dark text or light text on this ground — whichever reads better. Used for swatch labels. */
export function readableOn(ground, { dark = "#111111", light = "#FFFFFF" } = {}) {
  return (contrastRatio(dark, ground) ?? 0) >= (contrastRatio(light, ground) ?? 0) ? dark : light;
}
