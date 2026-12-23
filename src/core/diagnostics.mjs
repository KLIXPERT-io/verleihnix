// The single source of truth for every diagnostic code. Hints speak in data-file terms
// (cut, split, move, set a field, pick a listed layout) — an agent reads them as
// instructions. Only the LM-E1xx template-coder codes may point at the template.

import { CheckError } from "./errors.mjs";

/** @typedef {{ code: string, severity: "error"|"warning"|"env", path: string|null,
 *              message: string, hint: string, meta?: object }} Diagnostic */

const ENTRIES = {
  // --- data file -----------------------------------------------------------
  "LM-E001": {
    severity: "error",
    title: "unknown block type",
    hint: "Pick a block the template declares (`vx lm vocab` lists them) and change this block's `type`.",
  },
  "LM-E002": {
    severity: "error",
    title: "schema violation",
    hint: "Correct the named field so it matches the allowed type, range, or item count; `vx lm vocab <block>` lists the props.",
  },
  "LM-E003": {
    severity: "error",
    title: "asset reference found in neither the package's assets root nor the workspace's assets/ directory",
    hint: "Point the field at a file the package carries (`vx lm inspect <file.lm>` lists them) or at a file under the workspace's assets/ directory, named by its path relative to that directory; a placeholder is a hard error here, because the field is a path, not copy. A magnet's own imagery goes in the workspace's assets/; the package carries the brand's.",
  },
  "LM-E004": {
    severity: "error",
    title: "single-page entry spans more than one physical page",
    hint: "Cut copy, set `dense: true` on a block that supports it, or move one block to a neighbouring page entry.",
  },
  "LM-E005": {
    severity: "error",
    title: "label key missing for this locale",
    hint: "Add the key under the data file's `labels`, or set `locale` to one the template ships a label file for.",
  },
  "LM-E006": {
    severity: "error",
    title: "data-file string absent from the rendered text",
    hint: "The string never reached the page — replace the characters the font cannot render, or move the string into its own block.",
  },
  "LM-E008": {
    severity: "error",
    title: "duplicate slug in the workspace",
    hint: "Rename one of the two data files so every `slug` in `content/` is unique.",
  },
  "LM-E009": {
    severity: "error",
    title: "template major version mismatch",
    hint: "Widen the data file's `template` range, or install the package version it pins; `vx lm inspect --changes` lists what moved.",
  },
  "LM-E010": {
    severity: "error",
    title: "contents layout lists more entries than its capacity",
    hint: "Drop `toc.note` from some entries, or split the listing across two contents page entries.",
  },
  "LM-E011": {
    severity: "error",
    title: "duplicate page id",
    hint: "Give one of the two page entries a new `id`; entry ids must be unique within the file.",
  },
  "LM-E012": {
    severity: "error",
    title: "unknown layout",
    hint: "Set `layout` to one the template declares (`vx lm vocab` lists them with their roles).",
  },
  "LM-E013": {
    severity: "error",
    title: "`flow: true` on an entry whose layout forbids flow",
    hint: "Remove `flow` from the entry, or move the copy into a layout whose `flow` is true.",
  },

  // --- package -------------------------------------------------------------
  "LM-E101": {
    severity: "error",
    title: "unsafe archive entry",
    hint: "Re-pack the template from its source directory (`vx lm pack <template-dir>`); do not hand-edit the archive.",
  },
  "LM-E102": {
    severity: "error",
    title: "checksum mismatch",
    hint: "Re-pack the template from its source directory; the archive no longer matches its manifest.",
  },
  "LM-E103": {
    severity: "error",
    title: "template contract export missing",
    hint: "Template coder: export `layouts` and `blocks` from the entry module named by the manifest.",
  },
  "LM-E104": {
    severity: "error",
    title: "template attempted I/O during build",
    hint: "Template coder: remove the file, network, or process access; a render must be pure and use `ctx.asset()` for files.",
  },
  "LM-E105": {
    severity: "error",
    title: "breaking change without a major bump",
    hint: "Template coder: bump the major version, or restore the removed layout, block, or prop; `--allow-breaking` overrides.",
  },
  "LM-E107": {
    severity: "error",
    title: "authoring guide missing",
    hint: "Template coder: add the `SKILL.md` the manifest's `guide` field names.",
  },
  "LM-E108": {
    severity: "error",
    title: "editorial rule needs counting, arithmetic, or dates",
    hint: "Template coder: rephrase the rule as a judgement, and move counting, arithmetic, and date comparisons into a `check` rule.",
  },
  "LM-E109": {
    severity: "error",
    title: "layout declared in the manifest but not exported by the entry module",
    hint: "Template coder: export the layout from the entry module, or remove it from the manifest's `layouts`.",
  },
  "LM-E110": {
    severity: "error",
    title: "block declared in the content schema but not exported, or exported but not declared",
    hint: "Template coder: keep `$defs.blocks` in the content schema and the entry module's `blocks` export in step.",
  },
  "LM-E111": {
    severity: "error",
    title: "label key used by the template missing from a locale file",
    hint: "Template coder: add the key to every locale file the manifest lists.",
  },
  "LM-E112": {
    severity: "error",
    title: "font file or asset referenced by the manifest is missing",
    hint: "Template coder: add the missing file under the package, or drop its entry from the manifest.",
  },
  // The asset inventory (inventory.json beside template.json): the list of the design's art that
  // stops a template being built around the three assets someone happened to notice.
  "LM-E113": {
    severity: "error",
    title: "asset inventory entry does not name exactly one of a file or the reason it was left behind",
    hint: "Template coder: give the entry `file` (the path in the template directory it became) or `omitted` (why it was not taken, in a sentence) — one of the two, never both.",
  },
  "LM-E114": {
    severity: "error",
    title: "asset inventory names a file that is not in the template directory",
    hint: "Template coder: put the asset at the path the entry names, correct the path (relative to the template directory), or record it as `omitted` with the reason.",
  },

  // --- content shape -------------------------------------------------------
  "LM-E201": {
    severity: "error",
    title: "content is not JSON",
    hint: "A lead magnet is one JSON file; convert the spec with `vx lm migrate <spec.mjs>` and delete the module.",
  },
  "LM-E202": {
    severity: "error",
    title: "unsupported locale",
    hint: "Set `locale` to one of the locales the template lists, or ask for a label file for this one.",
  },

  // --- warnings ------------------------------------------------------------
  // Raised two ways. `build` measures and names a physical page that no entry covers —
  // a real blank page. `check --strict` can only guess, from a non-splitting block closing
  // a crowded page; most brands end most pages with a callout on purpose, so the guess is
  // off by default and the measurement is the one to trust.
  "LM-W001": {
    severity: "warning",
    title: "blank page, or a page at risk of one",
    hint: "Move the block that cannot split above another block, or cut copy from the page before it.",
  },
  "LM-W002": {
    severity: "warning",
    title: "body page has no figure block",
    hint: "Consider whether one figure block could carry an argument this page currently makes in prose.",
  },
  "LM-W003": {
    severity: "warning",
    title: "a number appears without a source entry",
    hint: "Add an entry to `sources` naming the claim, its source, and this page in `pages`.",
  },
  "LM-W004": {
    severity: "warning",
    title: "package larger than 15 MB",
    hint: "Drop unused assets and font weights from the package before packing.",
  },
  "LM-W005": {
    severity: "warning",
    title: "placeholder text present",
    hint: "Replace the placeholder with the supplied copy; `build --strict` refuses to ship it.",
  },
  "LM-W006": {
    severity: "warning",
    title: "data-file copy not found in the source text",
    hint: "Restore the source sentence verbatim, or have the reviewer approve the edit and update the source file.",
  },
  "LM-W007": {
    severity: "warning",
    title: "a source paragraph is not placed in any page",
    hint: "Place the paragraph in a page entry, or record in `notes` why it was left out.",
  },
  "LM-W008": {
    severity: "warning",
    title: "block exported but never used by any preset",
    hint: "Template coder: use the block in a preset so authors meet it, or drop it from the content schema.",
  },
  "LM-W009": {
    severity: "warning",
    title: "locale file has keys no other locale has",
    hint: "Template coder: add the key to every locale file, or remove it from this one.",
  },
  // Read off the tree the renderer laid out for the final pass (`--dump-boxes` writes
  // the same tree). W010 and W011 are the two ways a page can be wrong while every
  // entry still lands on the right page; W012 is a shape the renderer mishandles.
  "LM-W010": {
    severity: "warning",
    title: "text drawn below the body's bottom edge",
    hint: "Cut copy from the page entry, or move the block to the next page entry; `--dump-boxes` shows the box.",
  },
  "LM-W011": {
    severity: "warning",
    title: "two text boxes overlap",
    hint: "Cut copy from the page entry so the block that was boxed short fits, or move it to the next page entry; `--dump-boxes` shows both boxes.",
  },
  "LM-W012": {
    severity: "warning",
    title: "a fixed element mixes `render` and static children",
    hint: "Template coder: give every child of a fixed element a `render` prop, or none of them; react-pdf has been seen to print only the `render` children on every page.",
  },
  "LM-W014": {
    severity: "warning",
    title: "template has no asset inventory (inventory.json)",
    hint: "Template coder: write inventory.json beside template.json — the design's source, then one entry per image, icon, vector and logo in it, each with the file it became or the reason it was omitted.",
  },
  "LM-W015": {
    severity: "warning",
    title: "file under the assets root that the asset inventory does not list",
    hint: "Template coder: add an inventory entry whose `file` names it, or delete the file if no layout or block uses it.",
  },
  // `vx lm template check --stress` only: the same readings as W010/W011, plus a blank page and
  // dropped copy, taken with each block pushed to a sweep of offsets down the body.
  "LM-W016": {
    severity: "warning",
    title: "a block breaks at some offsets down the body",
    hint: "Template coder: keep everything the block paints inside its own flow box, and put `wrap: false` on the root of a block whose first row cannot split; `vx lm explain LM-W016` lists the four failures and their fixes.",
  },
  // `vx lm template check`'s judgement of how well a template teaches the agent that authors
  // against it. W013 sits in the numbers the geometry checks left free; W017..W019 follow on.
  "LM-W013": {
    severity: "warning",
    title: "no layout has role cover, or more than one does",
    hint: "Template coder: give exactly one layout role \"cover\" and any other opening layout role \"other\"; roles drive the contents listing and which editorial rules apply.",
  },
  "LM-W017": {
    severity: "warning",
    title: "authoring guide too thin, or without its reference marker",
    hint: "Template coder: write the guide out — page anatomy, when to reach for each layout, the editorial rules, one worked example — and put `<!-- vx:reference -->` where the generated reference belongs.",
  },
  "LM-W018": {
    severity: "warning",
    title: "content schema or preset leaves the authoring agent guessing",
    hint: "Template coder: give every block a description, a `vx.useWhen` line and a required `type` const, every layout its required props and a use-when line, every preset a displayName.",
  },
  "LM-W019": {
    severity: "warning",
    title: "property that carries copy is not marked vx.text",
    hint: "Template coder: mark it `vx: { text: true }` — or `vx: { derived: true }` if the agent may author it — so the source-fidelity check reads it.",
  },
  "LM-W020": {
    severity: "warning",
    title: "the shared folder's template was used, and a nearby package differs",
    hint: "Run `vx store <file.lm>` on the nearby package to use it everywhere, or name that file in `lm.template` to use it only here.",
  },

  // --- brands (vx brand) ------------------------------------------------------
  // Addressed to whoever keeps the brand source directory: brand.json, tokens.json, voice/*.json,
  // the font, logo and asset files. A template meets only BR-E010 (its brand reference) and
  // BR-E011 (a damaged .brand); everything else is settled before a brand is packed.
  "BR-E001": {
    severity: "error",
    title: "brand source does not validate",
    hint: "Fix the field the message names in brand.json, tokens.json or the voice file; schema/brand.schema.json lists every key, and `vx brand new` writes a valid example.",
  },
  "BR-E002": {
    severity: "error",
    title: "a file the brand names is missing",
    hint: "Put the file at the path brand.json gives (relative to the brand directory), or correct the path, or drop the entry.",
  },
  "BR-E003": {
    severity: "error",
    title: "a colour, theme or type reference does not resolve",
    hint: "Name a colour defined under tokens.json's `color` (or write a literal like #0E1116), a theme that exists, and a font role that exists.",
  },
  "BR-E004": {
    severity: "error",
    title: "a text/ground pair falls below its contrast minimum",
    hint: "Darken the text or lighten the ground (or the reverse on dark) until the ratio reaches the minimum; 4.5:1 for body text, 3:1 for large text and UI edges.",
  },
  "BR-E005": {
    severity: "error",
    title: "a font file cannot be read as a font",
    hint: "Replace it with the TrueType (.ttf) or OpenType (.otf) file from the type foundry or google/fonts; a renamed WOFF or a corrupted download will not render.",
  },
  "BR-E006": {
    severity: "error",
    title: "a type role names a family the brand does not carry",
    hint: "Add the family's files to brand.json's `fonts`, or point the role in tokens.json's `font` at a family that has files.",
  },
  "BR-E007": {
    severity: "error",
    title: "a logo the PDF renderer cannot draw",
    hint: "Re-export the logo as plain filled paths: outline the lettering, flatten masks and filters, drop embedded images and scripts, and give the root <svg> a viewBox.",
  },
  "BR-E008": {
    severity: "error",
    title: "two entries share one id, or the locales have no single default",
    hint: "Give every logo, asset, doc and locale its own id or code, list each font file once per family, weight and style, and mark exactly one locale `default: true`.",
  },
  "BR-E009": {
    severity: "error",
    title: "breaking change without a major bump",
    hint: "Bump the major version in brand.json (templates pin `<name>@^<major>`), or restore what was removed; `--allow-breaking` overrides while nothing depends on the brand yet.",
  },
  "BR-E010": {
    severity: "error",
    title: "brand reference does not resolve",
    hint: "Store the brand (`vx store brands/<name>`), or point the reference at the .brand file; `vx brand list` shows what is installed.",
  },
  "BR-E011": {
    severity: "error",
    title: "brand package unreadable or tampered with",
    hint: "Re-pack the brand from its source directory with `vx brand pack` and install it again; never edit a .brand by hand.",
  },
  "BR-W001": {
    severity: "warning",
    title: "placeholder left in the brand",
    hint: "Replace the placeholder with the brand's confirmed value, or delete the field; `vx brand check --strict` and `vx brand pack --strict` refuse placeholders.",
  },
  "BR-W002": {
    severity: "warning",
    title: "variable font: the PDF renderer draws only its default instance",
    hint: "Run `vx brand fonts <brand-dir>`: it cuts the weights the type styles use into static files and lists them in brand.json in its place.",
  },
  "BR-W003": {
    severity: "warning",
    title: "a face lacks characters a locale needs",
    hint: "Use a face, or a newer release of it, that covers the locale's characters; a missing glyph prints as nothing.",
  },
  "BR-W004": {
    severity: "warning",
    title: "font file shipped without its licence",
    hint: "Add the licence file (OFL.txt for open fonts, the receipt or EULA otherwise) and name it in the font entry's `license`.",
  },
  "BR-W005": {
    severity: "warning",
    title: "a built-in PDF face stands in for the brand's type",
    hint: "Add the brand's own font files to brand.json's `fonts` and point the type role at that family.",
  },
  "BR-W006": {
    severity: "warning",
    title: "voice files of two locales differ in shape",
    hint: "Give every locale the same voice and messaging fields, and the same number of taglines, claims and proof points, so each edition says the same things.",
  },
  "BR-W007": {
    severity: "warning",
    title: "proof point marked confirmed without a source",
    hint: "Name the report, measurement or owner behind it in `source`, or set its status to target and give the safe `wording`.",
  },
  "BR-W008": {
    severity: "warning",
    title: "no logo for a ground the brand's themes use",
    hint: "Add a logo drawn for that ground (a light lockup on dark, say) or a `current` logo that takes the text colour.",
  },
  "BR-W009": {
    severity: "warning",
    title: "the shared folder's brand was used, and a nearby package differs",
    hint: "Run `vx store <file.brand>` on the nearby package to use it everywhere, or name that file as the brand to use it only here.",
  },

  // --- environment ---------------------------------------------------------
  "LM-X001": {
    severity: "env",
    title: "`pdftoppm` not found",
    hint: "Install poppler (`pdftoppm`), or run the command again with `--renderer pdfjs`.",
  },
};

/** Warnings that become errors under --strict. */
export const STRICT_PROMOTES = new Set(["LM-W003", "LM-W005", "LM-W006", "LM-W010", "LM-W011"]);

/** The brand family's own --strict set (`vx brand check --strict`, `vx brand pack --strict`): a
 *  placeholder, a missing glyph and an unsourced proof point are what a published brand cannot carry. */
export const BRAND_STRICT_PROMOTES = new Set(["BR-W001", "BR-W003", "BR-W007"]);

for (const [code, entry] of Object.entries(ENTRIES)) {
  entry.strictOnly = STRICT_PROMOTES.has(code) || BRAND_STRICT_PROMOTES.has(code);
  Object.freeze(entry);
}

export const CATALOGUE = Object.freeze(ENTRIES);

const SEVERITY_RANK = { error: 0, warning: 1, env: 2 };

/** Build one diagnostic. A code that is not catalogued is a bug, not a finding. */
export function diag(code, { path = null, message, hint, meta } = {}) {
  const entry = CATALOGUE[code];
  if (!entry) {
    throw new CheckError(`unknown diagnostic code "${code}"`, {
      hint: "Use a code from CATALOGUE in src/core/diagnostics.mjs; codes are never invented at the call site.",
    });
  }
  const text = message === undefined || message === null || message === "" ? entry.title : String(message);
  const action = hint === undefined || hint === null || hint === "" ? entry.hint : String(hint);
  if (!action) {
    throw new CheckError(`diagnostic ${code} has no hint`, {
      hint: "Every diagnostic states a corrective action (FR-029); give `diag()` a hint or catalogue one.",
    });
  }
  const out = { code, severity: entry.severity, path: path === undefined ? null : path, message: text, hint: action };
  if (meta !== undefined) out.meta = meta;
  return out;
}

/** Apply --strict: the promotable warnings become errors. */
export function applyStrict(diagnostics, strict) {
  if (!strict) return [...diagnostics];
  return diagnostics.map((d) =>
    d.severity === "warning" && STRICT_PROMOTES.has(d.code) ? { ...d, severity: "error" } : d,
  );
}

/** "error" | "warning" | "env" | null — "env" extends the contract's two levels. */
export function worstSeverity(diagnostics) {
  let worst = null;
  for (const d of diagnostics) {
    if (worst === null || SEVERITY_RANK[d.severity] < SEVERITY_RANK[worst]) worst = d.severity;
    if (worst === "error") break;
  }
  return worst;
}

export function exitCodeFor(diagnostics) {
  return diagnostics.some((d) => d.severity === "error") ? 1 : 0;
}

/** Stable order: severity, then path, then code — so output diffs cleanly. */
export function sortDiagnostics(list) {
  return [...list].sort((a, b) => {
    const s = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (s !== 0) return s;
    const p = String(a.path ?? "").localeCompare(String(b.path ?? ""), "en");
    if (p !== 0) return p;
    return String(a.code).localeCompare(String(b.code), "en");
  });
}

/** RFC 6901 pointer from raw segments. */
export function formatPointer(segments) {
  if (!segments || segments.length === 0) return "";
  return "/" + segments.map((s) => String(s).replaceAll("~", "~0").replaceAll("/", "~1")).join("/");
}
