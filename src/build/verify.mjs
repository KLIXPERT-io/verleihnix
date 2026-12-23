// FR-023. The renderer can drop a glyph without failing: @react-pdf/renderer once
// carried font-subset state between documents in one process and every capital K
// vanished from the German edition — "in Kraft" printed as "in raft". Nothing
// threw. So the build reads its own PDF back and proves every string of the data
// file is in there.
//
// The extraction is noisy by nature: letter-spacing splits a word into single
// characters, hyphenation inserts a real hyphen mid-word, textTransform uppercases
// a kicker. Each of those is a false positive waiting to happen, so a string is
// only reported missing when three progressively blunter projections all fail.
// None of them can hide a deleted character, which is the thing we are hunting.

import { CheckError, EnvError } from "../core/errors.mjs";
import { diag } from "../core/diagnostics.mjs";
import { importPdfjs } from "../core/pdfjs.mjs";
import { collectText, normalise, normaliseLoose } from "../core/text.mjs";

const QUOTE_LIMIT = 60;
const SHORT_STRING = 12;
const MAX_SUSPECTS = 4;

let pdfjsPromise = null;

// pdfjs-dist costs ~60 ms to import; a build without --verify should not pay it.
function loadPdfjs() {
  if (pdfjsPromise === null) {
    pdfjsPromise = importPdfjs().catch((cause) => {
      pdfjsPromise = null;
      throw new EnvError("pdfjs-dist is not installed, so --verify cannot read the PDF back", {
        hint: "Install the engine's dependencies (`npm install` in the verleihnix package), or build without `--verify`.",
        cause,
      });
    });
  }
  return pdfjsPromise;
}

function toBytes(input) {
  if (input instanceof Uint8Array) return new Uint8Array(input);
  if (input instanceof ArrayBuffer) return new Uint8Array(input.slice(0));
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength));
  throw new CheckError("verify expects the rendered PDF as bytes", {
    hint: "Pass the Uint8Array returned by renderPdf() to verifyPdfText().",
  });
}

/**
 * One normalised string per physical page, in order.
 * @param {Uint8Array|ArrayBuffer} pdfBytes
 * @returns {Promise<string[]>}
 */
export async function extractPdfText(pdfBytes) {
  const pdfjs = await loadPdfjs();
  const data = toBytes(pdfBytes);
  // No worker, no canvas, no system fonts: extraction only, and it must run headless.
  const task = pdfjs.getDocument({
    data,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });

  let doc;
  try {
    doc = await task.promise;
  } catch (cause) {
    await task.destroy().catch(() => {});
    throw new CheckError(`the rendered PDF could not be read back: ${cause?.message ?? cause}`, {
      hint: "Rebuild without `--verify` and open the PDF by hand; a PDF this pass cannot parse is a renderer bug, not a data-file one.",
      cause,
    });
  }

  const out = [];
  try {
    for (let n = 1; n <= doc.numPages; n += 1) {
      const page = await doc.getPage(n);
      try {
        const content = await page.getTextContent();
        const parts = [];
        for (const item of content.items) {
          if (typeof item.str !== "string") continue;
          parts.push(item.str);
          if (item.hasEOL) parts.push("\n");
        }
        out.push(normaliseLoose(parts.join(" ")));
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await doc.cleanup().catch(() => {});
    await doc.destroy().catch(() => {});
  }
  return out;
}

const stripSpaces = (s) => s.replaceAll(" ", "");

// Case folding, not lowercasing. German "ß" uppercases to "SS", so a label a
// layout prints uppercased ("MASSNAHMEN MIT NACHWEISPFLICHT") must still fold
// onto "Maßnahmen mit Nachweispflicht" — with toLowerCase alone every German
// magnet carrying an uppercased ß fails --verify forever. NFKD additionally
// folds the ligatures and compatibility forms a font may substitute (ﬁ → fi,
// ﬀ → ff, ſ → s); the NFC afterwards puts umlauts back together, so a dropped
// dieresis is still a miss.
const foldCase = (s) => s
  .normalize("NFKD")
  .toLowerCase()
  .replaceAll("\u00df", "ss")
  .replaceAll("\u03c2", "\u03c3") // Greek final sigma is a positional form of the same letter.
  .normalize("NFC");

// Hyphenation is the renderer's decision, not the author's: a word broken across
// two lines gains a hyphen that is in no data file. Case is folded only here,
// where textTransform lives; a dropped glyph survives both operations.
const bare = (s) => stripSpaces(foldCase(s)).replaceAll("-", "");

function projections(text) {
  return { spaced: text, stripped: stripSpaces(text), bare: bare(text) };
}

function quote(value) {
  const line = normalise(value);
  return line.length <= QUOTE_LIMIT ? line : `${line.slice(0, QUOTE_LIMIT - 1)}…`;
}

function pluralise(n, one, many) {
  return n === 1 ? one : many;
}

function rangeLabel(range) {
  if (range === null) return "unmeasured";
  return range[0] === range[1] ? `page ${range[0]}` : `pages ${range[0]}–${range[1]}`;
}

function entryLabel(entryId, range) {
  const who = entryId === null ? "an unnamed page entry" : `page entry "${entryId}"`;
  return range === null ? who : `${who} (${rangeLabel(range)})`;
}

/**
 * Characters of the string that occur nowhere in the document. A character the
 * data file uses many times and the PDF never shows is the subset-loss signature
 * (every capital K); a character used once is weak evidence, because copy that was
 * simply cut off the page is also "absent".
 */
function suspectGlyphs(needle, documentText, frequency) {
  const present = new Set(documentText);
  const strong = [];
  const weak = [];
  const seen = new Set();
  for (const ch of needle) {
    if (ch === " " || present.has(ch) || seen.has(ch)) continue;
    seen.add(ch);
    const bucket = (frequency.get(ch) ?? 0) >= 2 ? strong : weak;
    if (bucket.length < MAX_SUSPECTS) bucket.push(ch);
  }
  return { strong, weak, all: [...strong, ...weak].slice(0, MAX_SUSPECTS) };
}

const quoteChars = (list) => list.map((ch) => `"${ch}"`).join(", ");

function hintFor({ strong, weak }, frequency, range) {
  if (strong.length > 0) {
    const uses = strong.reduce((n, ch) => n + (frequency.get(ch) ?? 0), 0);
    return `${quoteChars(strong)} ${pluralise(strong.length, "occurs", "occur")} ${uses} times in the data file and never once in the PDF — the font has no glyph for ${pluralise(strong.length, "it", "them")}. Replace the ${pluralise(strong.length, "character", "characters")} in the data file, or ask the template coder for a font that covers ${pluralise(strong.length, "it", "them")}.`;
  }
  if (weak.length > 0) {
    return `${quoteChars(weak)} ${pluralise(weak.length, "is", "are")} in this string and nowhere in the PDF: either the font lacks the glyph — replace the character — or the copy was cut off ${rangeLabel(range)}, so shorten the page entry and rebuild.`;
  }
  return `Every character of this string is in the PDF, so the copy was cut, reordered, or pushed off ${rangeLabel(range)} — shorten the page entry or move the string into its own block, then rebuild.`;
}

function charFrequency(strings) {
  const counts = new Map();
  for (const item of strings) {
    for (const ch of normaliseLoose(item.value)) {
      if (ch === " ") continue;
      counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
  }
  return counts;
}

function buildRanges({ pageMap, entries, total }) {
  const byId = new Map();
  const clamp = (n) => Math.min(Math.max(Math.trunc(n), 1), Math.max(total, 1));
  const put = (id, start, end) => {
    if (typeof id !== "string" || id === "") return;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    const a = clamp(start);
    const b = clamp(end);
    byId.set(id, [Math.min(a, b), Math.max(a, b)]);
  };
  for (const entry of Array.isArray(entries) ? entries : []) {
    put(entry?.id, entry?.start, entry?.end);
  }
  // The measured map wins: it is what the second pass actually laid out.
  for (const [id, span] of Object.entries(pageMap?.byId ?? {})) {
    put(id, span?.start, span?.end);
  }
  return byId;
}

/**
 * Prove the rendered PDF still carries every string of the data file.
 *
 * @param {Uint8Array|ArrayBuffer} pdfBytes the PDF just written
 * @param {object} spec the data file
 * @param {{ contentSchema?: object, pageMap?: { total?: number, byId?: object },
 *           entries?: Array<{ id: string, start: number, end: number }>,
 *           pageText?: string[] }} [options] `pageText` skips extraction (tests, re-checks)
 * @returns {Promise<{ diagnostics: object[], pages: Array<{ page: number, chars: number }>,
 *                     missing: Array<{ pointer: string, value: string, entryId: string|null,
 *                                      expectedPages: [number, number]|null, suspects: string[] }>,
 *                     misplaced: Array<{ pointer: string, value: string, entryId: string|null,
 *                                        expectedPages: [number, number]|null, foundOn: number }>,
 *                     unrendered: Array<{ pointer: string, value: string, entryId: string|null,
 *                                         expectedPages: [number, number]|null }>,
 *                     checked: number }>}
 */
export async function verifyPdfText(pdfBytes, spec, options = {}) {
  const { contentSchema, pageMap, entries, pageText } = options;
  const texts = Array.isArray(pageText) ? pageText.map((t) => normaliseLoose(t)) : await extractPdfText(pdfBytes);
  const total = texts.length;

  const pages = texts.map((text, i) => ({ page: i + 1, chars: text.length }));
  const perPage = texts.map((text) => projections(text));
  const ranges = buildRanges({ pageMap, entries, total });

  const scopes = new Map();
  const scopeFor = (range) => {
    const key = range === null ? "*" : `${range[0]}-${range[1]}`;
    let hit = scopes.get(key);
    if (hit === undefined) {
      // One entry's copy can straddle a page break inside its own range, so the
      // range is searched as one string rather than page by page.
      hit = range === null || (range[0] === 1 && range[1] === total)
        ? projections(texts.join(" "))
        : projections(texts.slice(range[0] - 1, range[1]).join(" "));
      scopes.set(key, hit);
    }
    return hit;
  };
  const documentScope = () => scopeFor(null);

  const contains = (haystack, needle) => {
    const short = needle.spaced.length < SHORT_STRING;
    if (!short && haystack.spaced.includes(needle.spaced)) return "spaced";
    if (haystack.stripped.includes(needle.stripped)) return "stripped";
    if (haystack.bare.includes(needle.bare)) return "bare";
    return null;
  };

  const strings = collectText(spec, contentSchema);
  const frequency = charFrequency(strings);
  const diagnostics = [];
  const missing = [];
  const misplaced = [];
  const unrendered = [];
  let checked = 0;

  if (total === 0 || documentScope().stripped === "") {
    if (strings.some((s) => normaliseLoose(s.value) !== "")) {
      diagnostics.push(diag("LM-E006", {
        path: null,
        message: `the rendered PDF carries no extractable text at all (${strings.length} ${pluralise(strings.length, "string", "strings")} unverifiable)`,
        hint: "Rebuild this magnet on its own; a document whose text cannot be extracted has lost its font subset, and no data-file edit will fix it.",
        meta: { pages: total, strings: strings.length },
      }));
    }
    return { diagnostics, pages, missing, misplaced, unrendered, checked };
  }

  for (const item of strings) {
    const needleText = normaliseLoose(item.value);
    if (needleText === "") continue;
    checked += 1;

    const entryId = item.pageId ?? null;
    const range = entryId === null ? null : ranges.get(entryId) ?? null;
    // A derived string — a kicker, a contents title, a running label — is the
    // template's to place, and it legitimately prints on another page. Search the
    // whole document for those, so the misplacement warning stays worth reading.
    const scope = item.derived ? null : range;
    const needle = projections(needleText);

    if (contains(scopeFor(scope), needle) !== null) continue;

    // Outside its own pages the string may still have been rendered — a running
    // head, a page entry whose map drifted. That is a warning, not a lost glyph.
    if (scope !== null && contains(documentScope(), needle) !== null) {
      const foundOn = perPage.findIndex((page) => contains(page, needle) !== null) + 1;
      misplaced.push({ pointer: item.pointer, value: item.value, entryId, expectedPages: range, foundOn: foundOn || null });
      diagnostics.push({
        ...diag("LM-E006", {
          path: item.pointer,
          message: `${entryLabel(entryId, range)}: "${quote(item.value)}" was rendered on ${foundOn ? `page ${foundOn}` : "another page"} instead`,
          hint: `The string reached the PDF but not ${rangeLabel(range)} — move it to the page entry that prints it, or leave it if the template repeats this copy elsewhere.`,
          meta: { entryId, expectedPages: range, foundOn: foundOn || null },
        }),
        // The catalogue has no code for a string on the wrong page; LM-E006 is the
        // nearest true statement ("absent from the pages this entry occupies") and
        // the severity is lowered because the copy did reach the reader.
        severity: "warning",
      });
      continue;
    }

    const suspects = suspectGlyphs(needleText, documentScope().spaced, frequency);

    // "In the data file" is not the same as "was rendered". A derived string is
    // chrome the layout places at its own discretion, and some of it is drawn
    // only in a branch the engine cannot see taken: `person.initials` is the
    // monogram the closing layout draws *instead of* `person.photo`. Absence
    // there is a warning. It stays an error whenever a character of the string
    // is missing from the whole document — the font-subset signature ("in raft")
    // this pass was built for — and for author copy always.
    if (item.derived && suspects.all.length === 0) {
      unrendered.push({ pointer: item.pointer, value: item.value, entryId, expectedPages: range });
      diagnostics.push({
        ...diag("LM-E006", {
          path: item.pointer,
          message: `${entryLabel(entryId, range)}: "${quote(item.value)}" is absent from the rendered text, and every character of it is elsewhere in the PDF`,
          hint: `The field is the template's to place, so either the layout did not draw it (a fallback like a monogram that gives way to a photo) or the copy was pushed off ${rangeLabel(range)}. Look at the page: drop the unused field, or shorten the page entry and rebuild.`,
          meta: { entryId, expectedPages: range, derived: true, chars: needleText.length },
        }),
        // Same true statement as the error ("absent from the pages this entry
        // occupies"), lowered because nothing proves the string was ever drawn.
        severity: "warning",
      });
      continue;
    }

    missing.push({ pointer: item.pointer, value: item.value, entryId, expectedPages: range, suspects: suspects.all });
    diagnostics.push(diag("LM-E006", {
      path: item.pointer,
      message: `${entryLabel(entryId, range)}: "${quote(item.value)}" is absent from the rendered text`,
      hint: hintFor(suspects, frequency, range),
      meta: { entryId, expectedPages: range, suspects: suspects.all, chars: needleText.length },
    }));
  }

  return { diagnostics, pages, missing, misplaced, unrendered, checked };
}
