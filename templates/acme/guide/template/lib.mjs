// Brand primitives: geometry, theme, atoms, the two page shells.
//
// Nothing here reads the filesystem or the network — everything the template
// needs arrives through `ctx`. No JSX and no build step: elements are built with
// React.createElement, aliased to `e`.
import React from "react";
import { Font, Image, Page, View, Text } from "@react-pdf/renderer";

export { Image, Page, View, Text };
export const e = React.createElement;

export const pad2 = (n) => String(n).padStart(2, "0");

// Inter travels in the package as two static cuts; Courier is built into the renderer. Only ctx
// resolves a path inside the package, so the first layout that renders registers the family.
let fontsReady = false;
function ensureFonts(ctx) {
  if (fontsReady || typeof ctx?.font !== "function") return;
  fontsReady = true;
  Font.register({
    family: "Inter",
    fonts: [400, 700].map((fontWeight) => ({ src: ctx.font(`fonts/Inter-${fontWeight}.ttf`), fontWeight })),
  });
}

export const DEFAULT_TOKENS = {
  color: {
    ink: "#0E1116",
    carbon: "#171B21",
    paper: "#FFFFFF",
    paperInk: "#0E1116",
    body: "#2C3138",
    muted: "#6B7280",
    fog: "#E4E7EB",
    steel: "#9AA3AD",
    line: "#DCE0E5",
    lineDark: "#2A2F37",
    accent: "#2F5BEA",
    white: "#FFFFFF",
  },
  font: { sans: "Inter", sansBold: "Inter", mono: "Courier", monoBold: "Courier-Bold" },
  type: { coverTitle: 32, coverSub: 12.5, h1: 23, h2: 13, lede: 11.5, body: 10.5, small: 9, label: 7.5, meta: 7 },
};

// Labels the shells print when a locale (or a data file) does not override them.
export const FALLBACK_LABELS = {
  intro: "Introduction",
  contents: "Contents",
  contentsTitle: "What's inside",
  pages: "pages",
  section: "Section",
  recap: "What you now have",
  email: "Email",
  web: "Web",
  next: "Next step",
};

export function tokensOf(ctx) {
  const t = ctx?.tokens ?? {};
  return {
    color: { ...DEFAULT_TOKENS.color, ...(t.color ?? {}) },
    font: { ...DEFAULT_TOKENS.font, ...(t.font ?? {}) },
    type: { ...DEFAULT_TOKENS.type, ...(t.type ?? {}) },
  };
}

export function labelsOf(ctx) {
  return { ...FALLBACK_LABELS, ...(ctx?.labels ?? {}) };
}

// A face is a family and a weight. Styles spread a face — `...theme.faces.display` — and never
// name a family themselves.
function facesOf(font) {
  return {
    sans: { fontFamily: font.sans, fontWeight: 400 },
    sansBold: { fontFamily: font.sansBold, fontWeight: 700 },
    display: { fontFamily: font.sansBold, fontWeight: 700 },
    mono: { fontFamily: font.mono },
    monoBold: { fontFamily: font.monoBold },
  };
}

export function themeFor(ctx, kind = "light") {
  ensureFonts(ctx);
  const { color, font, type } = tokensOf(ctx);
  const brand = ctx?.brand ?? null;
  if (brand) return brandTheme(brand, kind, { color, font, type });
  const dark = kind === "dark";
  return {
    kind,
    color,
    font,
    faces: facesOf(font),
    type,
    brand: null,
    bg: dark ? color.ink : color.paper,
    surface: dark ? color.carbon : color.paper,
    text: dark ? color.white : color.paperInk,
    body: dark ? color.fog : color.body,
    muted: dark ? color.steel : color.muted,
    line: dark ? color.lineDark : color.line,
    accent: color.accent,
  };
}

// template.json names a brand, so ctx.brand carries its themes, faces and logos (vx brand
// inspect <brand> lists them). Its light and dark themes replace the token colours; its type
// roles replace Helvetica; tokens.json keeps only the sizes.
function brandTheme(brand, kind, { color, font, type }) {
  const t = brand.theme(kind === "dark" && brand.themes.dark ? "dark" : kind === "light" && brand.themes.light ? "light" : null);
  const sans = brand.font.sans ?? brand.font.body ?? brand.font.display ?? font.sans;
  const display = brand.font.display ?? sans;
  const mono = brand.font.mono ?? sans;
  const weight = (style, fallback) => brand.typeScale?.[style]?.weight ?? fallback;
  return {
    kind,
    color: { ...color, ...brand.color },
    font: { sans, sansBold: sans, mono, monoBold: mono },
    faces: {
      sans: { fontFamily: sans, fontWeight: weight("body", 400) },
      sansBold: { fontFamily: sans, fontWeight: 700 },
      display: { fontFamily: display, fontWeight: weight("display", 700) },
      mono: { fontFamily: mono, fontWeight: 400 },
      monoBold: { fontFamily: mono, fontWeight: 700 },
    },
    type,
    brand,
    bg: t.bg,
    surface: t.surface,
    text: t.text,
    body: t.text,
    muted: t.textMuted,
    line: t.border,
    accent: t.accent,
  };
}

export function geometry(ctx) {
  const page = ctx?.page ?? {};
  const layout = ctx?.layout ?? {};
  const w = page.w ?? 595.28;
  const h = page.h ?? 841.89;
  const margin = page.margin ?? 56;
  return {
    w,
    h,
    margin,
    top: layout.body?.top ?? page.bodyTop ?? 90,
    bottom: layout.body?.bottom ?? page.bodyBottom ?? 76,
    contentW: page.contentW ?? w - margin * 2,
  };
}

// --- atoms ----------------------------------------------------------------

export const mono = (theme, text, { size, color, spacing = 0.12, weight = "normal", style = {} } = {}) => {
  const s = size ?? theme.type.label;
  return e(
    Text,
    {
      style: {
        ...(weight === "bold" ? theme.faces.monoBold : theme.faces.mono),
        fontSize: s,
        letterSpacing: s * spacing,
        color: color ?? theme.muted,
        textTransform: "uppercase",
        ...style,
      },
    },
    String(text ?? ""),
  );
};

export const rule = (theme, { color, thickness = 0.75, style = {} } = {}) =>
  e(View, { style: { width: "100%", height: thickness, backgroundColor: color ?? theme.line, ...style } });

export const spacer = (h) => e(View, { style: { height: h } });
export const flexSpacer = (grow = 1) => e(View, { style: { flexGrow: grow } });

export const kicker = (theme, text, { color, barWidth = 22 } = {}) =>
  e(
    View,
    { style: { flexDirection: "row", alignItems: "center", marginBottom: 10 } },
    e(View, { style: { width: barWidth, height: 1.5, backgroundColor: theme.accent, marginRight: 10 } }),
    mono(theme, text, { color: color ?? theme.muted }),
  );

// The brand's mark when template.json names a brand — the variant drawn for this theme's
// ground, through ctx.brand.logo(). Without one, a placeholder: a hairline square with an
// accent bar. Replace it with your own logo drawn as vector paths, or better, name a brand.
export const mark = (theme, size = 14, color) => {
  const brand = theme.brand;
  if (brand?.hasLogo("mark")) {
    return brand.logo("mark", { ground: brand.hasLogo("mark", { ground: theme.kind }) ? theme.kind : null, height: size });
  }
  return e(
    View,
    { style: { width: size, height: size, borderWidth: 1, borderColor: color ?? theme.text, alignItems: "center", justifyContent: "center" } },
    e(View, { style: { width: size * 0.42, height: size * 0.42, backgroundColor: theme.accent } }),
  );
};

export const lockup = (theme, text, { size = 13, color } = {}) =>
  e(
    View,
    { style: { flexDirection: "row", alignItems: "center" } },
    mark(theme, size, color),
    e(
      Text,
      { style: { ...theme.faces.sansBold, fontSize: size * 0.72, letterSpacing: 0.4, color: color ?? theme.text, marginLeft: 7 } },
      String(text ?? ""),
    ),
  );

// --- page shells ----------------------------------------------------------

function runningHeader(ctx, theme, { title, docTag }) {
  const g = geometry(ctx);
  return e(
    View,
    { fixed: true, style: { position: "absolute", top: g.top - 50, left: g.margin, right: g.margin } },
    e(
      View,
      { style: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 9 } },
      lockup(theme, title, { size: 12 }),
      docTag ? mono(theme, docTag, { size: theme.type.meta }) : null,
    ),
    rule(theme),
  );
}

function runningFooter(ctx, theme, { note }) {
  const g = geometry(ctx);
  return e(
    View,
    { fixed: true, style: { position: "absolute", bottom: g.bottom - 38, left: g.margin, right: g.margin } },
    rule(theme),
    e(
      View,
      { style: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 8 } },
      note ? mono(theme, note, { size: theme.type.meta }) : e(View, {}),
      e(Text, {
        style: { ...theme.faces.mono, fontSize: theme.type.meta, letterSpacing: theme.type.meta * 0.1, color: theme.muted },
        render: ({ pageNumber, totalPages }) => `${pad2(pageNumber)} / ${pad2(totalPages)}`,
      }),
    ),
  );
}

/** An interior page: running header and footer, body slot between them. */
export function shellPage(ctx, theme, children, { title, docTag, note } = {}) {
  const g = geometry(ctx);
  return e(
    Page,
    {
      size: { width: g.w, height: g.h },
      wrap: true,
      style: {
        backgroundColor: theme.bg,
        paddingTop: g.top,
        paddingBottom: g.bottom,
        paddingHorizontal: g.margin,
        ...theme.faces.sans,
        color: theme.body,
      },
    },
    runningHeader(ctx, theme, { title, docTag }),
    runningFooter(ctx, theme, { note }),
    ...[children].flat().filter(Boolean),
  );
}

/** A full-bleed page with no running chrome — cover and closing.
 *  `wrap` stays on: a non-wrapping Page shrinks to its content instead of holding the trim. */
export function bleedPage(ctx, theme, children) {
  const g = geometry(ctx);
  return e(
    Page,
    {
      size: { width: g.w, height: g.h },
      wrap: true,
      style: {
        backgroundColor: theme.bg,
        paddingVertical: g.margin,
        paddingHorizontal: g.margin,
        ...theme.faces.sans,
        color: theme.body,
        flexDirection: "column",
      },
    },
    ...[children].flat().filter(Boolean),
  );
}
