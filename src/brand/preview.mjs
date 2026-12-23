// vx brand preview: the brand sheet. One PDF drawn with the renderer templates use, in the brand's
// own faces and colours — identity, every logo on its ground, colour with its jobs, the themes and
// their contrast, the type roles and scale, the voice and the messaging — then every page as a PNG
// and a contact sheet, so a person or an agent can look at a brand before anything uses it.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import React from "react";
import { Document, Font, Page, Text, View, renderToBuffer } from "@react-pdf/renderer";
import { exitCodeFor } from "../core/diagnostics.mjs";
import { CheckError, UsageError } from "../core/errors.mjs";
import { pageCount, rasterise } from "../preview/raster.mjs";
import { composeSheet } from "../preview/sheet.mjs";
import { readableOn } from "./color.mjs";
import { brandRefFrom } from "./commands.mjs";
import { isBuiltinFace } from "./fonts.mjs";
import { openBrand, resolveBrandRef } from "./resolve.mjs";
import { makeBrandContext, registerBrandFonts } from "./runtime.mjs";

const h = React.createElement;
const PAGE = { width: 841.89, height: 595.28 };
const M = 40;
const W = PAGE.width - 2 * M;

const LOGO_HEIGHT = { mark: 40, "app-icon": 52, "app-icon-rounded": 52, favicon: 30, loader: 40, stacked: 54, lockup: 30, wordmark: 24 };

/** Ground colour a logo variant is drawn for. */
function groundColour(ground, b) {
  const light = b.theme(b.themes.light ? "light" : null);
  const dark = b.themes.dark ? b.theme("dark") : null;
  switch (ground) {
    case "dark":
    case "white":
      return dark?.bg ?? "#141414";
    case "black":
      return "#FFFFFF";
    default:
      return light.bg;
  }
}

/** The sheet's own styles, in the brand's faces with safe fallbacks. */
function sheetStyles(b, families) {
  const usable = (family, fallback) => (family && (families.has(family) || isBuiltinFace(family)) ? family : fallback);
  const sans = usable(b.font.sans ?? b.font.body ?? b.font.text, "Helvetica");
  const display = usable(b.font.display ?? b.font.heading ?? b.font.sans, sans);
  const mono = usable(b.font.mono ?? b.font.code, "Courier");
  // Labels are set in the brand's mono when it has one; Courier is no stand-in for a brand's voice.
  const label = b.font.mono ?? b.font.code ? mono : sans;
  const t = b.theme(b.themes.light ? "light" : null);
  const safe = (style) => ({ ...style, fontFamily: usable(style.fontFamily, sans) });
  return { sans, display, mono, label, t, safe };
}

function Chrome({ s, b, title }) {
  return h(View, { fixed: true, style: { position: "absolute", top: 18, left: M, right: M, flexDirection: "row", justifyContent: "space-between" } },
    h(Text, { style: { fontFamily: s.label, fontSize: 6.5, letterSpacing: 0.8, color: s.t.textMuted, textTransform: "uppercase" } }, `${b.displayName} · ${title}`),
    h(Text, {
      style: { fontFamily: s.label, fontSize: 6.5, letterSpacing: 0.8, color: s.t.textMuted },
      render: ({ pageNumber, totalPages }) => `${b.name}@${b.version} · ${pageNumber} / ${totalPages}`,
    }));
}

function SectionTitle({ s, children, sub }) {
  return h(View, { style: { marginBottom: 14 } },
    h(Text, { style: { fontFamily: s.display, fontWeight: 700, fontSize: 22, color: s.t.text, letterSpacing: -0.3 } }, children),
    sub ? h(Text, { style: { fontFamily: s.sans, fontSize: 8.5, color: s.t.textMuted, marginTop: 3 } }, sub) : null);
}

function Label({ s, children, color, style = {} }) {
  return h(Text, { style: { fontFamily: s.label, fontSize: 6.5, letterSpacing: 0.9, textTransform: "uppercase", color: color ?? s.t.textMuted, ...style } }, children);
}

const page = (s, b, title, children, { bg } = {}) =>
  h(Page, { size: [PAGE.width, PAGE.height], style: { backgroundColor: bg ?? s.t.bg, paddingTop: 44, paddingBottom: 34, paddingHorizontal: M, color: s.t.text, fontFamily: s.sans } },
    h(Chrome, { s, b, title }),
    ...children);

// --------------------------------------------------------------------- cover
function cover(s, b) {
  const dark = b.themes.dark ? b.theme("dark") : b.theme();
  const ground = dark.bg;
  const lockup = ["lockup", "wordmark", "mark"].find((kind) => b.hasLogo(kind, { ground: "dark" }) || b.hasLogo(kind, { ground: "white" }) || b.hasLogo(kind, { ground: "current" }))
    ?? ["lockup", "wordmark", "mark"].find((kind) => b.hasLogo(kind));
  const logoGround = lockup && (b.hasLogo(lockup, { ground: "dark" }) ? "dark" : b.hasLogo(lockup, { ground: "white" }) ? "white" : b.hasLogo(lockup, { ground: "current" }) ? "current" : null);
  const colours = Object.entries(b.colors);
  const styles = { ...s, t: dark };
  return h(Page, { size: [PAGE.width, PAGE.height], style: { backgroundColor: ground, padding: M, color: dark.text, fontFamily: s.sans } },
    h(View, { style: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start" } },
      lockup ? b.logo(lockup, { ground: logoGround, height: lockup === "mark" ? 48 : 40, current: dark.text }) : h(View),
      h(Label, { s: styles, color: dark.textMuted }, "Brand sheet")),
    h(View, { style: { marginTop: 92, width: 560 } },
      h(Text, { style: { fontFamily: s.display, fontWeight: 700, fontSize: 54, lineHeight: 1.04, letterSpacing: -1.2, color: dark.text } }, b.displayName),
      b.identity.line ? h(Text, { style: { fontFamily: s.sans, fontSize: 16, lineHeight: 1.35, color: dark.text, marginTop: 14 } }, b.identity.line) : null,
      b.description && b.description !== b.identity.line ? h(Text, { style: { fontFamily: s.sans, fontSize: 9.5, lineHeight: 1.5, color: dark.textMuted, marginTop: 12, width: 470 } }, b.description) : null),
    h(View, { style: { position: "absolute", left: M, right: M, bottom: M } },
      h(View, { style: { flexDirection: "row", marginBottom: 14, justifyContent: "space-between" } },
        h(Label, { s: styles, color: dark.textMuted }, `${b.name}@${b.version}`),
        h(Label, { s: styles, color: dark.textMuted }, [b.identity.domain, (b.locales ?? []).join(" · ")].filter(Boolean).join("   "))),
      h(View, { style: { flexDirection: "row", height: 30 } },
        ...colours.map(([name, c]) => h(View, { key: name, style: { flexGrow: 1, backgroundColor: c.value } }))),
      // Names under the strip only while each one has room; the colour page names them all.
      W / colours.length >= 44 ? h(View, { style: { flexDirection: "row", marginTop: 5 } },
        ...colours.map(([name]) => h(Text, { key: name, style: { flexGrow: 1, flexBasis: 0, fontFamily: s.label, fontSize: 5.5, color: dark.textMuted }, maxLines: 1 }, name))) : null));
}

// --------------------------------------------------------------------- logos
function logos(s, b) {
  if (b.logos.length === 0) return null;
  const cols = 5;
  const gap = 10;
  const tileW = (W - gap * (cols - 1)) / cols;
  const tiles = b.logos.map((l) => {
    const bg = l.background ?? groundColour(l.ground, b);
    const ink = readableOn(bg, { dark: s.t.text, light: b.themes.dark ? b.theme("dark").text : "#FFFFFF" });
    const height = LOGO_HEIGHT[l.kind] ?? 32;
    const ratio = l.width && l.height ? l.width / l.height : 1;
    const maxW = tileW - 28;
    const drawH = Math.min(height, maxW / ratio);
    let art;
    try {
      art = b.logo(l.id, { height: drawH, current: ink });
    } catch {
      art = h(Text, { style: { fontSize: 7, color: "#B00020" } }, "cannot draw");
    }
    const sameAsPage = String(bg).toUpperCase() === String(s.t.bg).toUpperCase();
    return h(View, { key: l.id, wrap: false, style: { width: tileW, marginBottom: 12 } },
      h(View, { style: { height: 92, backgroundColor: bg, alignItems: "center", justifyContent: "center", borderWidth: sameAsPage ? 0.6 : 0, borderColor: s.t.border, borderRadius: 3 } }, art),
      h(Text, { style: { fontFamily: s.sans, fontWeight: 700, fontSize: 7.5, color: s.t.text, marginTop: 5 }, maxLines: 1 }, l.id),
      h(Text, { style: { fontFamily: s.label, fontSize: 5.8, color: s.t.textMuted, marginTop: 1.5 }, maxLines: 1 }, `${l.kind} · on ${l.ground}`));
  });
  return page(s, b, "Logos", [
    h(SectionTitle, { s, sub: `${b.logos.length} files, each drawn on the ground it is made for. ctx.brand.logo("<id or kind>", { ground, height }) draws one in a template.` }, "Logos"),
    h(View, { style: { flexDirection: "row", flexWrap: "wrap", columnGap: gap } }, ...tiles),
  ]);
}

// --------------------------------------------------------------------- colour
function colours(s, b) {
  const groups = new Map();
  for (const [name, c] of Object.entries(b.colors)) {
    const g = c.group ?? "colour";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push([name, c]);
  }
  const cardW = (W - 7 * 8) / 8;
  const sections = [...groups].map(([group, list]) => h(View, { key: group, wrap: false, style: { marginBottom: 14 } },
    h(Label, { s, style: { marginBottom: 6 } }, group),
    h(View, { style: { flexDirection: "row", flexWrap: "wrap", columnGap: 8, rowGap: 10 } },
      ...list.map(([name, c]) => h(View, { key: name, style: { width: cardW } },
        h(View, { style: { height: 52, backgroundColor: c.value, borderRadius: 3, borderWidth: String(c.value).toUpperCase() === String(s.t.bg).toUpperCase() ? 0.6 : 0, borderColor: s.t.border, padding: 5, justifyContent: "flex-end" } },
          h(Text, { style: { fontFamily: s.label, fontSize: 6, color: readableOn(c.value) } }, c.value)),
        h(Text, { style: { fontFamily: s.sans, fontWeight: 700, fontSize: 7.5, marginTop: 4, color: s.t.text }, maxLines: 1 }, name),
        c.use ? h(Text, { style: { fontFamily: s.sans, fontSize: 6.2, lineHeight: 1.3, color: s.t.textMuted, marginTop: 1.5 }, maxLines: 3 }, c.use) : null)))));
  return page(s, b, "Colour", [
    h(SectionTitle, { s, sub: "Every colour with its job. Templates read them as ctx.brand.color.<name>." }, "Colour"),
    ...sections,
  ]);
}

// --------------------------------------------------------------------- themes and contrast
function themeCard(s, b, kind) {
  const t = b.theme(kind);
  const role = (name, value) => h(View, { key: name, style: { flexDirection: "row", alignItems: "center", marginBottom: 3 } },
    h(View, { style: { width: 9, height: 9, backgroundColor: value, borderRadius: 2, borderWidth: 0.5, borderColor: t.border, marginRight: 5 } }),
    h(Text, { style: { fontFamily: s.label, fontSize: 5.8, color: t.textMuted, width: 62 } }, name),
    h(Text, { style: { fontFamily: s.label, fontSize: 5.8, color: t.text } }, value));
  const roles = Object.entries(t).filter(([k]) => k !== "kind");
  return h(View, { key: kind, wrap: false, style: { flexGrow: 1, flexBasis: 0, backgroundColor: t.bg, borderRadius: 4, padding: 12, borderWidth: 0.6, borderColor: t.border } },
    h(View, { style: { flexDirection: "row", justifyContent: "space-between", marginBottom: 10 } },
      h(Label, { s, color: t.textMuted }, `theme ${kind}${b.themes.default === kind ? " · default" : ""}`)),
    h(View, { style: { backgroundColor: t.surface, borderRadius: 3, padding: 10, borderWidth: 0.6, borderColor: t.border, marginBottom: 10 } },
      h(Text, { style: { fontFamily: s.display, fontWeight: 700, fontSize: 15, color: t.text } }, b.messaging?.taglines?.[0]?.text ?? b.displayName),
      h(Text, { style: { fontFamily: s.sans, fontSize: 8, lineHeight: 1.45, color: t.textMuted, marginTop: 5 }, maxLines: 3 }, b.identity.line ?? b.description ?? ""),
      h(View, { style: { flexDirection: "row", marginTop: 10, alignItems: "center" } },
        h(View, { style: { backgroundColor: t.accent, borderRadius: 3, paddingVertical: 5, paddingHorizontal: 9 } },
          h(Text, { style: { fontFamily: s.sans, fontWeight: 700, fontSize: 7.5, color: t.accentInk } }, b.messaging?.ctas?.[0] ?? "Call to action")),
        h(Text, { style: { fontFamily: s.sans, fontSize: 7.5, color: t.signal, marginLeft: 10 } }, "Signal"),
        h(View, { style: { flexGrow: 1 } }),
        ...["success", "attention", "danger", "info"].map((k) => h(View, { key: k, style: { width: 7, height: 7, borderRadius: 4, backgroundColor: t[k], marginLeft: 4 } })))),
    h(View, { style: { flexDirection: "row", flexWrap: "wrap" } },
      ...[0, 1].map((col) => h(View, { key: col, style: { width: "50%" } }, ...roles.filter((_, i) => i % 2 === col).map(([k, v]) => role(k, v))))));
}

function themesAndContrast(s, b, contrast) {
  const kinds = Object.keys(b.themes).filter((k) => k !== "default");
  const ok = b.theme().success ?? "#1E7F4F";
  const bad = b.theme().danger ?? "#B00020";
  // Many pairs go in two columns, so the table stays on the page with the themes it measures.
  const two = contrast.length > 8;
  const rows = contrast.map((p, i) => h(View, { key: i, wrap: false, style: { flexDirection: "row", alignItems: "center", paddingVertical: two ? 2.6 : 3.5, borderBottomWidth: 0.5, borderBottomColor: s.t.border, width: two ? (W - 24) / 2 : W } },
    h(View, { style: { width: 34, height: 16, backgroundColor: p.groundValue, borderRadius: 2, alignItems: "center", justifyContent: "center", marginRight: 8, borderWidth: 0.5, borderColor: s.t.border } },
      h(Text, { style: { fontFamily: s.sans, fontWeight: 700, fontSize: 8, color: p.textValue } }, "Aa")),
    h(Text, { style: { fontFamily: s.label, fontSize: 6.5, color: s.t.text, width: two ? 120 : 190 }, maxLines: 1 }, `${p.text} on ${p.ground}`),
    h(Text, { style: { fontFamily: s.label, fontSize: 6.5, color: s.t.textMuted, width: two ? 78 : 90 } }, `${p.textValue} / ${p.groundValue}`),
    h(Text, { style: { fontFamily: s.label, fontSize: 6.5, color: s.t.text, width: 46, textAlign: "right" } }, `${p.ratio.toFixed(2)}:1`),
    h(Text, { style: { fontFamily: s.label, fontSize: 6.5, color: s.t.textMuted, width: 52, textAlign: "right" } }, `min ${p.min}`),
    h(Text, { style: { fontFamily: s.label, fontSize: 6.5, fontWeight: 700, color: p.pass ? ok : bad, width: 40, textAlign: "right" } }, p.pass ? "pass" : "FAIL"),
    two ? null : h(Text, { style: { fontFamily: s.label, fontSize: 5.8, color: s.t.textMuted, marginLeft: 10 } }, p.declared ? "declared" : "theme pair")));
  return page(s, b, "Themes", [
    h(SectionTitle, { s, sub: "Each theme as a template draws it: ctx.brand.theme(\"<kind>\") returns these roles." }, "Themes and contrast"),
    h(View, { style: { flexDirection: "row", columnGap: 12, marginBottom: 12 } }, ...kinds.map((k) => themeCard(s, b, k))),
    contrast.length ? h(Label, { s, style: { marginBottom: 4 } }, `contrast · ${contrast.filter((p) => p.pass).length} of ${contrast.length} pairs pass`) : null,
    two ? h(View, { style: { flexDirection: "row", flexWrap: "wrap", columnGap: 24 } }, ...rows) : h(View, {}, ...rows),
  ]);
}

// --------------------------------------------------------------------- type
const PANGRAM = "Sphinx of black quartz, judge my vow. 0123456789";

function typePage(s, b, families) {
  const roles = Object.entries(b.font);
  const roleCards = roles.map(([role, family]) => {
    const fam = families.has(family) || isBuiltinFace(family) ? family : s.sans;
    const faces = b.faces.filter((f) => f.family === family).map((f) => `${f.weight}${f.style === "italic" ? " italic" : ""}`);
    return h(View, { key: role, style: { flexGrow: 1, flexBasis: 0, borderTopWidth: 0.8, borderTopColor: s.t.text, paddingTop: 8 } },
      h(Label, { s }, role),
      h(Text, { style: { fontFamily: fam, fontSize: 40, color: s.t.text, marginTop: 4 } }, "Aa"),
      h(Text, { style: { fontFamily: s.sans, fontWeight: 700, fontSize: 9, color: s.t.text, marginTop: 4 } }, family),
      h(Text, { style: { fontFamily: s.label, fontSize: 6, color: s.t.textMuted, marginTop: 2 } }, faces.length ? faces.join(" · ") : "built-in PDF face"));
  });
  const samples = {
    hero: b.displayName,
    display: b.messaging?.taglines?.[0]?.text ?? b.displayName,
    title: b.identity.line ?? b.displayName,
  };
  const styleRows = Object.entries(b.typeScale).map(([name, spec]) => {
    const style = s.safe(b.textStyle(name, { scale: spec.size > 48 ? 48 / spec.size : 1 }));
    const text = samples[name] ?? (spec.size >= 14 ? (b.identity.line ?? PANGRAM) : (b.messaging?.boilerplate?.short ?? b.voice?.summary ?? PANGRAM));
    return h(View, { key: name, wrap: false, style: { flexDirection: "row", alignItems: "flex-start", paddingVertical: 7, borderBottomWidth: 0.5, borderBottomColor: s.t.border } },
      h(View, { style: { width: 150 } },
        h(Text, { style: { fontFamily: s.sans, fontWeight: 700, fontSize: 8, color: s.t.text } }, name),
        h(Text, { style: { fontFamily: s.label, fontSize: 5.8, color: s.t.textMuted, marginTop: 2, lineHeight: 1.4 } },
          `${spec.family} ${spec.weight}${spec.style === "italic" ? " italic" : ""} · ${spec.size}${spec.line ? `/${spec.line}` : ""} pt${spec.track ? ` · ${spec.track} em` : ""}${spec.case && spec.case !== "none" ? ` · ${spec.case}` : ""}${spec.size > 48 ? ` · shown at 48` : ""}`)),
      h(Text, { style: { ...style, color: s.t.text, flexGrow: 1, flexBasis: 0 }, maxLines: 2 }, text));
  });
  return page(s, b, "Type", [
    h(SectionTitle, { s, sub: "The faces the brand carries and the scale it sets them in. ctx.brand.type.<style> is a ready react-pdf style." }, "Type"),
    roleCards.length ? h(View, { style: { flexDirection: "row", columnGap: 14, marginBottom: 16 } }, ...roleCards) : null,
    ...styleRows,
  ]);
}

// --------------------------------------------------------------------- voice
// Voice and messaging run long in a real brand, so they flow in one column of full-width rows and
// card grids: a row that does not fit moves whole to the next page, nothing is cut mid-chip.
function grid(items, { cols, gap = 14, rowGap = 12 }) {
  const width = (W - gap * (cols - 1)) / cols;
  return h(View, { style: { flexDirection: "row", flexWrap: "wrap", columnGap: gap, rowGap } },
    ...items.map((item, i) => h(View, { key: i, wrap: false, style: { width } }, item)));
}

function chips(s, items, { strike = false } = {}) {
  return h(View, { style: { flexDirection: "row", flexWrap: "wrap", columnGap: 4, rowGap: 4 } },
    ...items.map((item, i) => h(View, { key: i, wrap: false, style: { borderWidth: 0.6, borderColor: s.t.border, borderRadius: 3, paddingVertical: 2.5, paddingHorizontal: 6, backgroundColor: s.t.surface } },
      h(Text, { style: { fontFamily: s.sans, fontSize: 7.5, color: strike ? s.t.textMuted : s.t.text, textDecoration: strike ? "line-through" : "none" } }, item))));
}

const section = (s, label, body, { top = 12 } = {}) => [
  h(View, { key: `l-${label}`, wrap: false, minPresenceAhead: 40, style: { marginTop: top, marginBottom: 6, borderTopWidth: 0.6, borderTopColor: s.t.border, paddingTop: 6 } }, h(Label, { s }, label)),
  body,
];

function voicePage(s, b, locale) {
  const v = b.voice ?? {};
  if (!Object.keys(v).length) return null;
  const para = (text) => h(Text, { style: { fontSize: 8.3, lineHeight: 1.45, color: s.t.text } }, text);
  const intro = [
    v.model ? h(View, {}, h(Label, { s, style: { marginBottom: 3 } }, "model"), para(v.model)) : null,
    v.reader ? h(View, {}, h(Label, { s, style: { marginBottom: 3 } }, "reader"), para(v.reader)) : null,
    v.traits?.length ? h(View, {}, h(Label, { s, style: { marginBottom: 3 } }, "traits"),
      ...v.traits.map((t, i) => h(View, { key: i, style: { flexDirection: "row", marginBottom: 2 } },
        h(Text, { style: { fontSize: 8.3, color: b.theme().accent, width: 9 } }, "–"),
        h(Text, { style: { fontSize: 8.3, lineHeight: 1.4, flexGrow: 1, flexBasis: 0 } }, t)))) : null,
  ].filter(Boolean);
  const rules = (v.rules ?? []).map((r) => h(View, {},
    h(Text, { style: { fontFamily: s.sans, fontWeight: 700, fontSize: 9, color: s.t.text } }, r.rule),
    r.detail ? h(Text, { style: { fontSize: 7.6, lineHeight: 1.42, color: s.t.textMuted, marginTop: 1.5 } }, r.detail) : null,
    r.do ? h(Text, { style: { fontSize: 7.5, lineHeight: 1.4, color: s.t.text, marginTop: 2 } }, `do: ${r.do}`) : null,
    r.dont ? h(Text, { style: { fontSize: 7.5, lineHeight: 1.4, color: s.t.textMuted, marginTop: 1, textDecoration: "line-through" } }, r.dont) : null));
  const rewrites = (v.rewrites ?? []).map((r, i) => h(View, { key: i, wrap: false, style: { flexDirection: "row", paddingVertical: 4, borderBottomWidth: 0.5, borderBottomColor: s.t.border } },
    h(Text, { style: { fontFamily: s.label, fontSize: 6.5, color: s.t.textMuted, width: 110, paddingTop: 1, paddingRight: 8 } }, r.moment ?? ""),
    h(Text, { style: { fontSize: 7.6, lineHeight: 1.4, color: s.t.textMuted, flexGrow: 1, flexBasis: 0, paddingRight: 14, textDecoration: "line-through" } }, r.not ?? ""),
    h(Text, { style: { fontSize: 7.6, lineHeight: 1.4, color: s.t.text, flexGrow: 1, flexBasis: 0 } }, r.this ?? "")));
  const mech = Object.entries(v.mechanics ?? {}).map(([k, text]) => h(View, {},
    h(Text, { style: { fontFamily: s.sans, fontWeight: 700, fontSize: 7.8, color: s.t.text } }, k.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()),
    h(Text, { style: { fontSize: 7.5, lineHeight: 1.4, color: s.t.textMuted, marginTop: 1 } }, text)));
  // Two pages: who the voice is, then the voice at work. Each flows on if a brand needs more.
  const practice = [
    ...(v.say?.length ? section(s, "say", chips(s, v.say), { top: 0 }) : []),
    ...(v.avoid?.length ? section(s, "avoid", chips(s, v.avoid, { strike: true })) : []),
    ...(rewrites.length ? section(s, "rewrites · moment · not this · this", h(View, {}, ...rewrites)) : []),
    ...(mech.length ? section(s, "mechanics", grid(mech, { cols: 3, gap: 22, rowGap: 8 })) : []),
  ];
  return [
    page(s, b, `Voice · ${locale}`, [
      h(SectionTitle, { s, sub: `How ${b.displayName} writes (${locale}). Templates read it as ctx.brand.voice; ctx.brand.voiceFor("<locale>") gives another locale's.` }, "Voice"),
      v.summary ? h(Text, { style: { fontFamily: s.display, fontWeight: 700, fontSize: 17, lineHeight: 1.3, color: s.t.text, marginBottom: 14, width: 640 } }, v.summary) : null,
      intro.length ? grid(intro, { cols: 3, gap: 22 }) : null,
      ...(rules.length ? section(s, "rules", grid(rules, { cols: 2, gap: 22 })) : []),
    ]),
    practice.length ? page(s, b, `Voice in practice · ${locale}`, [
      h(SectionTitle, { s, sub: "The words to use and to leave out, the same moment written twice, and the house rules for writing it down." }, "Voice in practice"),
      ...practice,
    ]) : null,
  ];
}

// --------------------------------------------------------------------- messaging
function messagingPage(s, b, locale) {
  const m = b.messaging ?? {};
  if (!Object.keys(m).length) return null;
  const statusColour = (st) => (st === "confirmed" ? b.theme().success : st === "target" ? b.theme().attention : b.theme().danger);
  const para = (text) => h(Text, { style: { fontSize: 8.3, lineHeight: 1.45, color: s.t.text } }, text);
  const sizeFor = (text) => (text.length <= 40 ? 15 : text.length <= 90 ? 11.5 : 9.5);
  const pair = [
    m.reasonToBelieve ? h(View, {}, h(Label, { s, style: { marginBottom: 3 } }, "reason to believe"), para(m.reasonToBelieve)) : null,
    m.enemy ? h(View, {}, h(Label, { s, style: { marginBottom: 3 } }, "the enemy"), para(m.enemy)) : null,
  ].filter(Boolean);
  const taglines = (m.taglines ?? []).map((t) => h(View, {},
    h(Text, { style: { fontFamily: s.display, fontWeight: 700, fontSize: sizeFor(t.text), lineHeight: 1.22, color: s.t.text } }, t.text),
    h(Text, { style: { fontFamily: s.label, fontSize: 6, lineHeight: 1.4, color: s.t.textMuted, marginTop: 2.5 } }, [t.role, t.use].filter(Boolean).join(" · "))));
  const claims = (m.claims ?? []).map((c, i) => h(View, { style: { flexDirection: "row" } },
    h(Text, { style: { fontFamily: s.label, fontSize: 7, color: b.theme().accent, width: 16, paddingTop: 1 } }, String(i + 1).padStart(2, "0")),
    h(View, { style: { flexGrow: 1, flexBasis: 0 } },
      h(Text, { style: { fontWeight: 700, fontSize: 8.5, lineHeight: 1.35, color: s.t.text } }, c.claim),
      c.pain ? h(Text, { style: { fontSize: 7.5, lineHeight: 1.35, color: s.t.textMuted, marginTop: 1.5 } }, c.pain) : null)));
  const audiences = (m.audiences ?? []).map((a) => h(View, {},
    h(Text, { style: { fontWeight: 700, fontSize: 8.5, color: s.t.text } }, a.name),
    a.line ? h(Text, { style: { fontFamily: s.display, fontSize: 9, lineHeight: 1.35, color: s.t.text, marginTop: 2 } }, `“${a.line.replace(/[.]$/, "")}”`) : null,
    a.detail ? h(Text, { style: { fontSize: 7.3, lineHeight: 1.38, color: s.t.textMuted, marginTop: 2 } }, a.detail) : null));
  const proof = (m.proofPoints ?? []).map((p, i) => h(View, { key: i, wrap: false, style: { flexDirection: "row", paddingVertical: 3.5, borderBottomWidth: 0.5, borderBottomColor: s.t.border } },
    h(View, { style: { width: 6, height: 6, borderRadius: 3, backgroundColor: statusColour(p.status), marginRight: 6, marginTop: 2.5 } }),
    h(Text, { style: { fontWeight: 700, fontSize: 7.8, lineHeight: 1.35, color: s.t.text, width: 170, paddingRight: 8 } }, p.claim),
    h(Text, { style: { fontFamily: s.label, fontSize: 6.3, color: statusColour(p.status), width: 62, paddingTop: 1 } }, p.status ?? ""),
    h(Text, { style: { fontSize: 7.3, lineHeight: 1.38, color: s.t.text, flexGrow: 1, flexBasis: 0, paddingRight: 10 } }, p.status !== "confirmed" && p.wording ? p.wording : ""),
    h(Text, { style: { fontFamily: s.label, fontSize: 6.2, lineHeight: 1.4, color: s.t.textMuted, width: 190, paddingTop: 1 } }, p.source ?? "")));
  const boiler = ["short", "medium", "long"].filter((k) => m.boilerplate?.[k]).map((k) => h(View, { key: k, wrap: false, style: { flexDirection: "row", marginBottom: 6 } },
    h(Text, { style: { fontFamily: s.label, fontSize: 6.3, color: s.t.textMuted, width: 60, paddingTop: 1 } }, k),
    h(Text, { style: { fontSize: 7.8, lineHeight: 1.42, color: s.t.text, flexGrow: 1, flexBasis: 0 } }, m.boilerplate[k])));
  const proofPage = [
    ...(claims.length ? section(s, "core claims", grid(claims, { cols: 2, gap: 28, rowGap: 10 }), { top: 0 }) : []),
    ...(audiences.length ? section(s, "audiences", grid(audiences, { cols: 3, gap: 22 })) : []),
    ...(proof.length ? section(s, "proof points · status · write until confirmed · source", h(View, {}, ...proof)) : []),
    ...(boiler.length ? section(s, "boilerplate", h(View, {}, ...boiler)) : []),
  ];
  return [page(s, b, `Messaging · ${locale}`, [
    h(SectionTitle, { s, sub: `What ${b.displayName} says (${locale}). Templates read it as ctx.brand.messaging; vx brand inspect --get voice.${locale}.messaging prints it.` }, "Messaging"),
    m.positioning ? h(View, { wrap: false, style: { borderLeftWidth: 2, borderLeftColor: b.theme().accent, paddingLeft: 12, marginBottom: 14, width: 660 } },
      h(Label, { s, style: { marginBottom: 4 } }, "positioning"),
      h(Text, { style: { fontFamily: s.display, fontSize: 12.5, lineHeight: 1.38, color: s.t.text } }, m.positioning)) : null,
    pair.length ? grid(pair, { cols: 2, gap: 28 }) : null,
    ...(taglines.length ? section(s, "taglines", grid(taglines, { cols: 2, gap: 28, rowGap: 12 })) : []),
    ...(m.ctas?.length ? section(s, "calls to action", h(View, { style: { flexDirection: "row", flexWrap: "wrap", columnGap: 6, rowGap: 6 } },
      ...m.ctas.map((c, i) => h(View, { key: i, style: { backgroundColor: b.theme().accent, borderRadius: 3, paddingVertical: 4.5, paddingHorizontal: 9 } },
        h(Text, { style: { fontWeight: 700, fontSize: 7.5, color: b.theme().accentInk } }, c))))) : []),
  ]),
  proofPage.length ? page(s, b, `Claims and proof · ${locale}`, [
    h(SectionTitle, { s, sub: "What the brand claims, for whom, and what stands behind each number. A claim without a source is a target until it has one." }, "Claims and proof"),
    ...proofPage,
  ]) : null];
}

/** The brand sheet as a react-pdf document. */
export function brandSheet(b, { families, contrast = [] }) {
  const s = sheetStyles(b, families);
  const pages = [
    cover(s, b),
    logos(s, b),
    colours(s, b),
    Object.keys(b.themes).length > 1 ? themesAndContrast(s, b, contrast) : null,
    typePage(s, b, families),
    voicePage(s, b, b.locale),
    messagingPage(s, b, b.locale),
  ].flat().filter(Boolean);
  return h(Document, { title: `${b.displayName} brand sheet`, author: b.identity.legalName ?? b.displayName, creator: "verleihnix", producer: "verleihnix" }, ...pages);
}

/**
 * Render the brand sheet of an opened brand.
 * @returns {Promise<{ pdf: string, pages: number, png: string[], sheet: string|null }>}
 */
export async function renderBrandPreview(brand, { outDir, locale = null, dpi = 110, png = true } = {}) {
  const families = new Set(registerBrandFonts(brand.manifest, brand.root));
  // Words stay whole: a hyphen inside a tagline or a brand name is a design decision, not a line break.
  Font.registerHyphenationCallback((word) => [word]);
  const b = makeBrandContext(brand.manifest, brand.root, { locale, logos: brand.logos });
  mkdirSync(outDir, { recursive: true });
  const prefix = `${b.name}-brand`;
  const pdf = path.join(outDir, `${prefix}.pdf`);
  let buffer;
  try {
    buffer = await renderToBuffer(brandSheet(b, { families, contrast: brand.manifest.tokens?.contrast ?? [] }));
  } catch (cause) {
    throw new CheckError(`the brand sheet did not render: ${cause?.message ?? cause}`, {
      code: "BR-E007",
      path: brand.root,
      hint: "Run `vx brand check` on the brand: an unreadable font or an undrawable logo is the usual cause.",
      cause,
    });
  }
  writeFileSync(pdf, buffer);
  const pages = await pageCount(pdf);
  if (!png) return { pdf, pages, png: [], sheet: null };
  const list = Array.from({ length: pages }, (_, i) => i + 1);
  let files;
  try {
    files = await rasterise(pdf, { pages: list, dpi, outDir, prefix });
  } catch (err) {
    // No rasteriser on this machine (LM-X001: no pdftoppm, and the single binary carries no
    // canvas). The PDF is the brand sheet; the PNGs only make it quicker to glance at, so the
    // sheet is still delivered and the caller says what was skipped.
    if (err?.code !== "LM-X001") throw err;
    return {
      pdf, pages, png: [], sheet: null,
      skipped: {
        code: err.code,
        message: err.message,
        hint: "The PDF above is the brand sheet. For the page PNGs and the contact sheet, install poppler (`pdftoppm`: apt install poppler-utils, brew install poppler); --no-png skips them without this note.",
      },
    };
  }
  const { readFileSync } = await import("node:fs");
  const sheetBytes = composeSheet(files.map((f) => new Uint8Array(readFileSync(f))), { columns: Math.min(4, pages), labels: list.map(String), tileWidth: 320 });
  const sheet = path.join(outDir, `${prefix}-sheet.png`);
  writeFileSync(sheet, sheetBytes);
  return { pdf, pages, png: files, sheet };
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdBrandPreview(ctx) {
  const { args, reporter, cwd, env } = ctx;
  const { ref, base, extraDirs } = brandRefFrom(ctx);
  const dpi = args.values.dpi ?? 110;
  const resolved = resolveBrandRef(ref, { base, extraDirs, env });
  let brand;
  let diagnostics = [];
  if (resolved.kind === "dir") {
    // A brand in the making gets its sheet even with errors: a failing contrast pair is easier to
    // fix when you can see it. Only a brand that does not compile at all has nothing to draw.
    const { checkBrand } = await import("./check.mjs");
    const result = await checkBrand(resolved.dir, { strict: false });
    diagnostics = result.diagnostics;
    if (!result.manifest) {
      return { exitCode: exitCodeFor(diagnostics) || 1, diagnostics, payload: { rendered: false, dir: resolved.dir } };
    }
    brand = { manifest: result.manifest, root: resolved.dir, logos: result.logos, file: null, dispose() {} };
  } else {
    brand = await openBrand(ref, { base, extraDirs, env });
    diagnostics = brand.diagnostics;
  }
  try {
    const name = brand.manifest.name;
    const outDir = path.resolve(cwd, args.values.out ?? path.join("out", "brands", name));
    if (args.values.locale && !(brand.manifest.locales ?? []).some((l) => l.code === args.values.locale || l.code.split("-")[0] === args.values.locale.split("-")[0])) {
      throw new UsageError(`${name} has no "${args.values.locale}" voice`, {
        hint: `Pick one of ${(brand.manifest.locales ?? []).map((l) => l.code).join(", ") || "its locales"}, or add voice/${args.values.locale}.json to the brand.`,
      });
    }
    const result = await renderBrandPreview(brand, { outDir, locale: args.values.locale ?? null, dpi, png: args.values.png !== false });
    const exitCode = exitCodeFor(diagnostics);
    return {
      exitCode,
      diagnostics,
      payload: {
        rendered: true,
        name,
        version: brand.manifest.version,
        pdf: result.pdf,
        pages: result.pages,
        png: result.png,
        sheet: result.sheet,
        rasterised: !result.skipped && args.values.png !== false,
        ...(result.skipped ? { skipped: result.skipped } : {}),
        humanSummary: (out) => {
          out.info(`${brand.manifest.displayName} brand sheet — ${result.pages} pages`);
          out.info(`  pdf    ${out.path(result.pdf)}`);
          if (result.sheet) out.info(`  sheet  ${out.path(result.sheet)}  (every page at a glance)`);
          if (result.png.length) out.info(`  pages  ${out.path(path.dirname(result.png[0]))}/${path.basename(result.png[0]).replace(/-\d+\.png$/, "")}-NN.png`);
          if (result.skipped) {
            out.warn(`no PNGs: ${result.skipped.message}`);
            if (result.skipped.hint) out.info(`  ${result.skipped.hint}`);
          }
        },
      },
    };
  } finally {
    brand.dispose();
  }
}

