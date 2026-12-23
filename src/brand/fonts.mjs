// Font files, read the way the PDF renderer will read them. react-pdf parses every face with
// fontkit, so the brand check opens each file with the same library: a file fontkit cannot open
// is a file no template can print, and a glyph fontkit does not find is a character that prints
// as a blank box. Variable fonts open, but react-pdf draws only their default instance.

let pending = null;

/** fontkit, from the engine's own dependency tree (it is what @react-pdf/font parses with). */
export function loadFontkit() {
  pending ??= import("fontkit").then((mod) => (typeof mod.openSync === "function" ? mod : mod.default ?? mod));
  return pending;
}

/** The faces every PDF reader carries. A brand may name them only as a stand-in. */
export const BUILTIN_FACES = Object.freeze(["Helvetica", "Times-Roman", "Courier"]);

export function isBuiltinFace(family) {
  return BUILTIN_FACES.includes(String(family));
}

/**
 * Characters a locale's running text cannot do without. Checked against every face a type role
 * uses, so a German edition never prints "Gr  e" for "Grüße".
 */
export const LOCALE_GLYPHS = Object.freeze({
  "*": "ABCXYZabcxyz0123456789.,;:!?&@%€–“”‘’",
  de: "ÄÖÜäöüß„“‚‘",
  fr: "ÀÂÇÉÈÊËÎÏÔÛÙÜŸàâçéèêëîïôûùüÿŒœÆæ«»",
  es: "ÁÉÍÑÓÚÜáéíñóúü¡¿",
  it: "ÀÈÉÌÒÙàèéìòù",
  pt: "ÃÕÁÂÉÊÍÓÔÚÇãõáâéêíóôúç",
  nl: "ËÏëï",
  pl: "ĄĆĘŁŃÓŚŹŻąćęłńóśźż",
  cs: "ČĎĚŇŘŠŤŮŽčďěňřšťůž",
  da: "ÆØÅæøå",
  sv: "ÅÄÖåäö",
  nb: "ÆØÅæøå",
  fi: "ÄÖäö",
  tr: "ÇĞİÖŞÜçğıöşü",
});

export function glyphsFor(locale) {
  const lang = String(locale ?? "").toLowerCase().split(/[-_]/)[0];
  return LOCALE_GLYPHS["*"] + (LOCALE_GLYPHS[lang] ?? "");
}

const record = (font, key) => {
  const value = font?.name?.records?.[key];
  if (!value) return null;
  if (typeof value === "string") return value;
  return value.en ?? Object.values(value)[0] ?? null;
};

/**
 * Open one font file.
 * @returns {Promise<{ ok: boolean, error: string|null, family: string|null, subfamily: string|null,
 *   weight: number|null, italic: boolean, variable: string[], postscriptName: string|null,
 *   license: string|null, missing: (chars: string) => string[] }>}
 */
export async function inspectFont(file) {
  const fontkit = await loadFontkit();
  let font;
  try {
    font = fontkit.openSync(file);
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err), family: null, subfamily: null, weight: null, italic: false, variable: [], postscriptName: null, license: null, missing: () => [] };
  }
  // A collection (.ttc) answers with its fonts; the renderer takes the first.
  if (Array.isArray(font?.fonts)) font = font.fonts[0];
  if (!font || typeof font.hasGlyphForCodePoint !== "function") {
    return { ok: false, error: "not a TrueType or OpenType font", family: null, subfamily: null, weight: null, italic: false, variable: [], postscriptName: null, license: null, missing: () => [] };
  }
  const os2 = font["OS/2"] ?? {};
  const axes = font.variationAxes && typeof font.variationAxes === "object" ? Object.keys(font.variationAxes) : [];
  const subfamily = record(font, "preferredSubfamily") ?? font.subfamilyName ?? null;
  return {
    ok: true,
    error: null,
    family: record(font, "preferredFamily") ?? font.familyName ?? null,
    subfamily,
    weight: Number.isFinite(os2.usWeightClass) ? os2.usWeightClass : null,
    italic: Boolean(font.italicAngle) || /italic|oblique/i.test(String(subfamily ?? "")),
    variable: axes,
    postscriptName: font.postscriptName ?? null,
    license: record(font, "licenseDescription") ?? record(font, "licenseURL") ?? null,
    missing(chars) {
      const out = [];
      for (const ch of new Set(String(chars))) {
        const cp = ch.codePointAt(0);
        if (cp !== undefined && !font.hasGlyphForCodePoint(cp)) out.push(ch);
      }
      return out;
    },
  };
}
