// FR-049. The author writes the copy; the agent only places it. Both directions are
// checked here: nothing the data file holds may be absent from the source (LM-W006),
// and nothing the source holds may be left on the floor (LM-W007). Deterministic and
// model-free on purpose — "did you rewrite this sentence" is a diff, not a judgement.

import { readFileSync } from "node:fs";
import { applyStrict, diag } from "../core/diagnostics.mjs";
import { CheckError } from "../core/errors.mjs";
import { parseJson } from "../core/jsonfile.mjs";
import {
  collectText,
  firstWords,
  normaliseLoose,
  paragraphs,
  sentences,
  similarity,
  words,
} from "../core/text.mjs";

// A source paragraph shorter than this is a caption or a stub, not a passage the agent
// can be asked to place. It bounds LM-W007 only: every collected string is checked for
// LM-W006, however short, because dates, counts and stat values are exactly the copy
// that must not drift.
const MIN_WORDS = 4;

// A source paragraph counts as placed when this share of its words reached a page.
// Verbatim placement scores 1; the slack is for a joining word lost where the agent split
// one paragraph over two blocks — not for a dropped clause.
const COVERAGE = 0.9;

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

// Sentences scored with similarity() per lookup. The inverted index narrows the field first.
const CANDIDATES = 12;

// A token in more than this share of the sentences narrows nothing; skipping it keeps
// a 40 KB source at one pass per lookup instead of a full scan.
const COMMON_SHARE = 0.15;

const NUMERIC_SEGMENT = /^\d+$/;

function tokensOf(normalised) {
  return normalised === "" ? [] : normalised.split(" ").filter(Boolean);
}

function isWordCharacter(character) {
  return character !== undefined && WORD_CHARACTER.test(character);
}

/**
 * Where `needle` sits inside `hay`, on word boundaries. Boundaries matter because the
 * strings that carry the most risk are the shortest: "19" must not match inside "2019".
 * @returns {Array<[number, number]>} half-open character ranges
 */
function occurrences(hay, needle, limit = Number.POSITIVE_INFINITY) {
  const out = [];
  if (needle === "" || needle.length > hay.length) return out;
  const headBound = isWordCharacter(needle[0]);
  const tailBound = isWordCharacter(needle[needle.length - 1]);
  let from = 0;
  while (out.length < limit) {
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    const end = at + needle.length;
    const before = at === 0 || !headBound || !isWordCharacter(hay[at - 1]);
    const after = end === hay.length || !tailBound || !isWordCharacter(hay[end]);
    if (before && after) out.push([at, end]);
    from = at + 1;
  }
  return out;
}

function containsWords(hay, needle) {
  return occurrences(hay, needle, 1).length === 1;
}

/** The word-bearing tokens of a normalised string, as half-open character ranges. */
function tokenRanges(hay) {
  const out = [];
  let start = -1;
  for (let i = 0; i <= hay.length; i += 1) {
    const character = hay[i];
    if (character === undefined || character === " ") {
      if (start >= 0) out.push([start, i]);
      start = -1;
    } else if (start < 0) start = i;
  }
  return out;
}

/**
 * How much of one source paragraph reached a page, 0..1. Only word-bearing tokens count:
 * a lone dash left between two placed halves is punctuation, not copy the agent dropped.
 * @param {string} paragraphNormalised
 * @param {string[]} values every placed string, normalised
 */
function coverageOf(paragraphNormalised, values) {
  const hay = paragraphNormalised;
  if (hay === "") return 0;
  const tokens = tokenRanges(hay).filter(([a, b]) => WORD_CHARACTER.test(hay.slice(a, b)));
  if (tokens.length === 0) return 1;

  const covered = new Uint8Array(tokens.length);
  let count = 0;
  for (const value of values) {
    if (value.length > hay.length) {
      // The agent joined this paragraph with its neighbour into one string: still placed.
      if (containsWords(value, hay)) return 1;
      continue;
    }
    for (const [start, end] of occurrences(hay, value)) {
      for (let t = 0; t < tokens.length; t += 1) {
        if (covered[t] === 1 || tokens[t][1] <= start || tokens[t][0] >= end) continue;
        covered[t] = 1;
        count += 1;
      }
    }
    if (count === tokens.length) return 1;
  }
  return count / tokens.length;
}

/**
 * The source, normalised once. Every lookup reads this and nothing else.
 * @param {string} sourceText
 * @returns {{ normalised: string,
 *             sentences: string[],
 *             paragraphs: Array<{ kind: string, text: string, level?: number,
 *                                 index: number, normalised: string }>,
 *             postings: Map<string, number[]>, common: number }}
 */
export function buildSourceIndex(sourceText) {
  const raw = String(sourceText ?? "");
  const blocks = paragraphs(raw).map((block) => ({
    ...block,
    normalised: normaliseLoose(block.text, { fold: true }),
  }));

  const list = [];
  for (const block of blocks) {
    if (block.kind === "code") continue;
    // A heading is a legitimate target for an h block, so it stays in the candidate pool.
    for (const sentence of sentences(block.text)) list.push(sentence);
  }

  const postings = new Map();
  list.forEach((sentence, i) => {
    for (const token of new Set(tokensOf(normaliseLoose(sentence, { fold: true })))) {
      const bucket = postings.get(token);
      if (bucket) bucket.push(i);
      else postings.set(token, [i]);
    }
  });

  return {
    normalised: normaliseLoose(raw, { fold: true }),
    sentences: list,
    paragraphs: blocks,
    postings,
    common: Math.max(8, Math.ceil(list.length * COMMON_SHARE)),
  };
}

function candidates(index, needleTokens, cutoff) {
  const counts = new Map();
  for (const token of new Set(needleTokens)) {
    const bucket = index.postings.get(token);
    if (!bucket || bucket.length > cutoff) continue;
    for (const i of bucket) counts.set(i, (counts.get(i) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, CANDIDATES)
    .map(([i]) => i);
}

/**
 * Is this string in the source, and if not, what does the source say instead?
 * @param {ReturnType<typeof buildSourceIndex>} index
 * @param {string} value
 * @returns {{ found: boolean, closest: string|null, score: number }}
 */
export function findInSource(index, value) {
  const needle = normaliseLoose(value, { fold: true });
  if (needle === "") return { found: true, closest: null, score: 1 };

  // Scoped to one paragraph on purpose: matching the whole concatenated source would
  // accept a sentence spliced across a paragraph break, which the author never wrote.
  const found = index.paragraphs.some((block) => containsWords(block.normalised, needle));
  if (index.sentences.length === 0) return { found, closest: null, score: 0 };

  const needleTokens = tokensOf(needle);
  let pool = candidates(index, needleTokens, index.common);
  // Everything the string says is common to the whole document — score the whole field.
  if (pool.length === 0) pool = candidates(index, needleTokens, Number.POSITIVE_INFINITY);

  let closest = null;
  let score = 0;
  for (const i of pool) {
    const candidate = index.sentences[i];
    const s = similarity(value, candidate);
    if (s > score) {
      score = s;
      closest = candidate;
    }
  }
  return { found, closest, score };
}

function readSpec(dataFile) {
  if (typeof dataFile === "string") {
    let text;
    try {
      text = readFileSync(dataFile, "utf8");
    } catch (error) {
      throw new CheckError(`cannot read the data file ${dataFile}`, {
        path: dataFile,
        hint: "Name a data file that exists, or pass the parsed data file itself.",
        cause: error,
      });
    }
    return parseJson(text, dataFile);
  }
  if (dataFile && typeof dataFile === "object") {
    return Array.isArray(dataFile.pages) ? dataFile : (dataFile.spec ?? dataFile);
  }
  throw new CheckError("fidelity needs a data file", {
    hint: "Pass the path of content/<slug>.json, or the parsed data file.",
  });
}

function readSource(sourcePath, sourceText) {
  if (typeof sourceText === "string") return sourceText;
  if (typeof sourcePath !== "string" || sourcePath === "") {
    throw new CheckError("fidelity needs the author's source text", {
      hint: "Pass `--source <file>`, or set `source` in the data file so check finds the copy.",
    });
  }
  try {
    return readFileSync(sourcePath, "utf8");
  } catch (error) {
    throw new CheckError(`cannot read the source ${sourcePath}`, {
      path: sourcePath,
      hint: "Point `source` (or --source) at the Markdown or text file the copy came from.",
      cause: error,
    });
  }
}

/** "/pages/3/blocks/2/items/1" → "blocks/2/items/1" — the part an author edits. */
function fieldOf(pointer) {
  const segments = String(pointer ?? "").split("/").filter(Boolean);
  const start = segments[0] === "pages" && NUMERIC_SEGMENT.test(segments[1] ?? "") ? 2 : 0;
  const tail = segments.slice(start).join("/");
  return tail === "" ? String(pointer ?? "") : tail;
}

const BLOCK_NOUN = { list: "list item", table: "table cell", paragraph: "paragraph" };

function quote(text, n) {
  return `"${firstWords(text, n)}"`;
}

/**
 * FR-049 in full: the diagnostics plus the things a report wants to show but must
 * not fail on — the headings that matched nothing, and how much of the source landed.
 *
 * @param {string|object} dataFile path of content/<slug>.json, or the parsed file
 * @param {{ sourcePath?: string|null, sourceText?: string|null,
 *           contentSchema?: object|null, strict?: boolean }} [options]
 */
export function fidelityReport(dataFile, options = {}) {
  const { sourcePath = null, sourceText = null, contentSchema = null, strict = false } = options;
  const spec = readSpec(dataFile);
  const text = readSource(sourcePath, sourceText);
  const index = buildSourceIndex(text);
  const collected = collectText(spec, contentSchema ?? undefined);

  const diagnostics = [];
  const seen = new Set();
  let checked = 0;

  for (const item of collected) {
    // `derived` is the only exemption. A short string is not a safe one: every date,
    // count and stat value in the file is short, and those are what `sources[]` defends.
    if (item.derived) continue;
    const key = normaliseLoose(item.value, { fold: true });
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    checked += 1;

    const hit = findInSource(index, item.value);
    if (hit.found) continue;

    const where = item.pageId ? `page "${item.pageId}"` : "the data file";
    const closest = hit.closest
      ? `closest source sentence: ${quote(hit.closest, 16)}`
      : "the source has no sentence like it";
    diagnostics.push(
      diag("LM-W006", {
        path: item.pointer,
        message: `${quote(item.value, 12)} on ${where} (${fieldOf(item.pointer)}) is not in the source; ${closest}`,
        meta: {
          pageId: item.pageId,
          layout: item.layout,
          field: item.pointer,
          value: item.value,
          closest: hit.closest,
          score: Math.round(hit.score * 1000) / 1000,
        },
      }),
    );
  }

  // The other direction. Derived strings count as placement: a source heading that
  // became a toc title did reach the page.
  const placedValues = new Set();
  for (const item of collected) {
    const normalised = normaliseLoose(item.value, { fold: true });
    if (normalised !== "") placedValues.add(normalised);
  }
  const values = [...placedValues];
  // Placed means substantially covered, not "a fragment of me appears somewhere": a
  // six-word quotation of a sixty-word paragraph leaves fifty-four words on the floor.
  const isPlaced = (normalised) => coverageOf(normalised, values) >= COVERAGE;

  const unmatchedHeadings = [];
  let paragraphsSeen = 0;
  let placed = 0;

  for (const block of index.paragraphs) {
    if (block.kind === "code") continue;
    if (block.kind === "heading") {
      // A heading may become an h block, a page title or a lede — never a W007.
      if (!isPlaced(block.normalised)) unmatchedHeadings.push(block.text);
      continue;
    }
    if (words(block.text).length < MIN_WORDS) continue;
    paragraphsSeen += 1;
    if (isPlaced(block.normalised)) {
      placed += 1;
      continue;
    }
    diagnostics.push(
      diag("LM-W007", {
        path: sourcePath,
        message: `source ${BLOCK_NOUN[block.kind] ?? "paragraph"} not placed on any page: ${quote(block.text, 12)}`,
        meta: { index: block.index, kind: block.kind, text: block.text },
      }),
    );
  }

  return {
    diagnostics: applyStrict(diagnostics, strict),
    unmatchedHeadings,
    stats: {
      source: sourcePath,
      strings: collected.length,
      checked,
      missing: diagnostics.filter((d) => d.code === "LM-W006").length,
      paragraphs: paragraphsSeen,
      placed,
      unplaced: paragraphsSeen - placed,
      headings: index.paragraphs.filter((b) => b.kind === "heading").length,
    },
  };
}

/**
 * FR-049. The contract's shape: a diagnostic list. `unmatchedHeadings` and the counts
 * ride along on a non-enumerable `fidelity` property so a report can show them without
 * changing what JSON.stringify of the list produces; `fidelityReport` returns them plainly.
 *
 * @param {string|object} dataFile
 * @param {{ sourcePath?: string|null, sourceText?: string|null,
 *           contentSchema?: object|null, strict?: boolean }} [options]
 * @returns {import("../core/diagnostics.mjs").Diagnostic[]}
 */
export function checkFidelity(dataFile, options = {}) {
  const report = fidelityReport(dataFile, options);
  const list = report.diagnostics;
  Object.defineProperty(list, "fidelity", {
    value: { unmatchedHeadings: report.unmatchedHeadings, ...report.stats },
    enumerable: false,
  });
  return list;
}
