// Shared by verify (LM-E006), fidelity (LM-W006/W007) and pair. Deterministic,
// model-free, and deliberately blunt: a Markdown source and a JSON data file must
// compare equal on the things a reader sees, not on the things an editor typed.

import { formatPointer } from "./diagnostics.mjs";

const ZERO_WIDTH = /[\u00AD\u200B-\u200D\u2060\uFEFF]/g;
const WHITESPACE = /[\s\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+/g;
const SINGLE_QUOTES = /[\u2018\u2019\u201A\u201B\u2032\u00B4]/g;
const DOUBLE_QUOTES = /[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/g;
const DASHES = /[\u2010-\u2015\u2212\u2043]/g;
const ELLIPSIS = /\u2026/g;
const MD_LINK = /!?\[([^\]]*)\]\([^)]*\)/g;
const MD_LEAD = /^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/;
const MD_EMPHASIS = /[*~`]+/g;
const MD_UNDERSCORE = /(^|[\s(])_+|_+(?=[\s).,;:!?]|$)/g;
const TRAILING_PUNCTUATION = /[\s.,;:!?"'()\[\]{}\-\u2013\u2014\u2026*]+$/;
const LEADING_PUNCTUATION = /^[\s"'([{*]+/;

/** NFKC, zero-width stripped, whitespace collapsed. Case is preserved on purpose. */
export function normalise(s) {
  return String(s ?? "")
    .normalize("NFKC")
    .replace(ZERO_WIDTH, "")
    .replace(WHITESPACE, " ")
    .trim();
}

/**
 * Comparison form. Case survives — a capital swallowed by a broken font subset
 * must still fail the verify pass — unless the caller asks to fold.
 * @param {string} s
 * @param {{ fold?: boolean }} [options]
 */
export function normaliseLoose(s, { fold = false } = {}) {
  let out = String(s ?? "").normalize("NFKC").replace(ZERO_WIDTH, "");
  out = out.replace(MD_LINK, "$1");
  out = out.replace(MD_LEAD, "");
  out = out.replace(SINGLE_QUOTES, "'").replace(DOUBLE_QUOTES, '"');
  out = out.replace(DASHES, "-").replace(ELLIPSIS, "...");
  out = out.replace(MD_UNDERSCORE, "$1").replace(MD_EMPHASIS, "");
  out = out.replace(WHITESPACE, " ").trim();
  out = out.replace(LEADING_PUNCTUATION, "").replace(TRAILING_PUNCTUATION, "");
  return fold ? out.toLowerCase() : out;
}

export function words(s) {
  const n = normalise(s);
  return n === "" ? [] : n.split(" ");
}

export function firstWords(s, n = 8) {
  const list = words(s);
  return list.length <= n ? list.join(" ") : `${list.slice(0, n).join(" ")}\u2026`;
}

// Enough of the common abbreviations that a German or English guide does not get
// chopped mid-sentence at "z. B." or "Art. 32".
const ABBREVIATIONS = new Set([
  "z", "b", "bzw", "ca", "d", "h", "u", "a", "s", "vgl", "ggf", "evtl", "inkl", "exkl",
  "nr", "abs", "art", "lit", "bspw", "etc", "vs", "approx", "no", "fig", "mio", "mrd",
  "dr", "prof", "mr", "mrs", "st", "e.g", "i.e", "p", "pp", "ff", "max", "min",
]);

const STARTS_SENTENCE = /^["'\u201C(\[]*[\p{Lu}\p{N}]/u;

function endsWithAbbreviation(chunk) {
  const last = chunk.trimEnd().replace(/["')\]]+$/, "");
  if (!last.endsWith(".")) return false;
  const token = last.slice(0, -1).split(/[\s(]/).pop() ?? "";
  if (token === "") return false;
  if (token.length === 1) return true;
  if (/^\d+$/.test(token)) return true;
  return ABBREVIATIONS.has(token.toLowerCase());
}

/** Prose split into sentences — used to name the closest source sentence (LM-W006). */
export function sentences(text) {
  const src = normalise(text);
  if (src === "") return [];
  const out = [];
  let start = 0;
  const boundary = /([.!?\u2026]+["')\]]*)(\s+)/g;
  let match;
  while ((match = boundary.exec(src)) !== null) {
    const end = match.index + match[1].length;
    const chunk = src.slice(start, end);
    const rest = src.slice(end + match[2].length);
    if (endsWithAbbreviation(chunk) || !STARTS_SENTENCE.test(rest)) continue;
    const trimmed = chunk.trim();
    if (trimmed !== "") out.push(trimmed);
    start = end + match[2].length;
  }
  const tail = src.slice(start).trim();
  if (tail !== "") out.push(tail);
  return out;
}

const FENCE = /^\s{0,3}(```+|~~~+)(.*)$/;
const ATX = /^\s{0,3}(#{1,6})\s+(.*)$/;
const SETEXT = /^\s{0,3}(=+|-{2,})\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const BULLET = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(.*)$/;
const INDENTED = /^(?: {4}|\t)/;
const BLOCKQUOTE = /^\s*>\s?/;
const TABLE_CELL = /(?<!\\)\|/;
const TABLE_DELIMITER = /^\s{0,3}\|?[\s:|-]*-[\s:|-]*$/;

// Four spaces are Markdown's code notation, but they are also how an author continues a
// list item or sets a quoted passage apart. Calling prose "code" would exempt it from the
// fidelity check silently, so an indented block is code only when it reads like code.
const CODE_MARKER = /[{}=;<>]|::|=>|\/\/|^\s*[$#%>]\s|\b(?:function|const|let|var|import|export|class|def|return|select|insert|npm|node|git|curl|sudo|sh)\b/im;
const SENTENCE_END = /[.!?][")'\]]?$/;
const MIN_PROSE_WORDS = 5;

function looksLikeCode(text) {
  const body = text.trim();
  if (body === "") return true;
  if (CODE_MARKER.test(body)) return true;
  // Prose is a run of words that ends the way a sentence ends; anything else is a listing.
  return words(body).length < MIN_PROSE_WORDS || !SENTENCE_END.test(body);
}

/** "| a | b |" → ["a", "b"], escaped pipes kept as text. */
function tableCells(line) {
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return body
    .split(TABLE_CELL)
    .map((cell) => cell.replaceAll("\\|", "|").trim())
    .filter((cell) => cell !== "");
}

function isTableRow(line) {
  return TABLE_CELL.test(line) && !FENCE.test(line) && !ATX.test(line);
}

/**
 * Markdown source → blocks in document order. Wrapped lines inside one paragraph
 * are joined; fence markers are dropped but the code itself is kept as its own block.
 * @returns {Array<{ kind: "heading"|"paragraph"|"list"|"code"|"table", text: string,
 *                   level?: number, index: number }>}
 */
export function paragraphs(markdown) {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  const push = (kind, text, level) => {
    const body = kind === "code" ? text.replace(/\s+$/, "") : normalise(text);
    if (body === "") return;
    const entry = { kind, text: body, index: out.length };
    if (level !== undefined) entry.level = level;
    out.push(entry);
  };

  let buffer = [];
  let bufferKind = "paragraph";
  const flush = () => {
    if (buffer.length > 0) push(bufferKind, buffer.join(" "));
    buffer = [];
    bufferKind = "paragraph";
  };

  let i = 0;
  // A YAML front-matter block is metadata, not copy.
  if (lines[0]?.trim() === "---") {
    const close = lines.indexOf("---", 1);
    if (close > 0) i = close + 1;
  }

  for (; i < lines.length; i += 1) {
    const line = lines[i];

    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const marker = fence[1][0];
      const code = [];
      i += 1;
      for (; i < lines.length; i += 1) {
        const closing = FENCE.exec(lines[i]);
        if (closing && closing[1][0] === marker) break;
        code.push(lines[i]);
      }
      push("code", code.join("\n"));
      continue;
    }

    if (line.trim() === "" || RULE.test(line)) {
      flush();
      continue;
    }

    if (INDENTED.test(line) && buffer.length === 0) {
      const block = [];
      for (; i < lines.length; i += 1) {
        if (lines[i].trim() !== "" && !INDENTED.test(lines[i])) break;
        block.push(lines[i].replace(INDENTED, ""));
      }
      i -= 1;
      const body = block.join("\n");
      if (looksLikeCode(body)) push("code", body);
      else push("paragraph", block.join(" "));
      continue;
    }

    // A GFM table is header + delimiter + rows. Each cell is its own copy string in the
    // data file, so each cell is its own block here; the delimiter row is notation.
    if (isTableRow(line) && TABLE_DELIMITER.test(lines[i + 1] ?? "") && TABLE_CELL.test(lines[i + 1] ?? "")) {
      flush();
      for (const cell of tableCells(line)) push("table", cell);
      i += 2;
      for (; i < lines.length; i += 1) {
        if (lines[i].trim() === "" || !isTableRow(lines[i])) break;
        for (const cell of tableCells(lines[i])) push("table", cell);
      }
      i -= 1;
      continue;
    }

    const heading = ATX.exec(line);
    if (heading) {
      flush();
      push("heading", heading[2].replace(/\s+#+\s*$/, ""), heading[1].length);
      continue;
    }

    const setext = SETEXT.exec(line);
    if (setext && buffer.length > 0 && bufferKind === "paragraph") {
      const text = buffer.join(" ");
      buffer = [];
      push("heading", text, setext[1].startsWith("=") ? 1 : 2);
      continue;
    }

    const bullet = BULLET.exec(line);
    if (bullet) {
      flush();
      buffer = [bullet[1]];
      bufferKind = "list";
      continue;
    }

    buffer.push(line.replace(BLOCKQUOTE, "").trim());
  }
  flush();
  return out;
}

/** Token Dice coefficient, 0..1. Only ever used to name the closest sentence. */
export function similarity(a, b) {
  const left = normaliseLoose(a, { fold: true }).split(" ").filter(Boolean);
  const right = normaliseLoose(b, { fold: true }).split(" ").filter(Boolean);
  if (left.length === 0 || right.length === 0) return left.length === right.length ? 1 : 0;
  const counts = new Map();
  for (const token of left) counts.set(token, (counts.get(token) ?? 0) + 1);
  let shared = 0;
  for (const token of right) {
    const n = counts.get(token) ?? 0;
    if (n > 0) {
      shared += 1;
      counts.set(token, n - 1);
    }
  }
  return (2 * shared) / (left.length + right.length);
}

// The schema's `vx.text` is authoritative. These fallbacks keep `collectText` useful
// against a schema that has not annotated every property yet.
const COPY_FIELDS = new Set([
  "title", "subtitle", "lede", "text", "note", "caption", "headline", "body", "quote",
  "summary", "intro", "question", "answer", "paragraph", "claim", "blurb", "definition",
  "action", "items", "bullets", "points", "steps", "lines", "list",
]);

// Collected (they are rendered, so `--verify` wants them) but exempt from fidelity.
const DERIVED_FIELDS = new Set([
  "kicker", "label", "tocTitle", "tocNote", "docTag", "shortTitle", "eyebrow", "badge",
  "stamp", "recapLabel", "name", "role", "signer", "initials", "who", "cite", "framework",
]);

const DERIVED_CONTAINERS = new Set(["toc", "labels", "meta"]);

function resolvePointer(root, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#")) return undefined;
  let node = root;
  for (const raw of ref.slice(1).split("/").filter(Boolean)) {
    if (node === null || typeof node !== "object") return undefined;
    node = node[raw.replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  return node;
}

function deref(root, node) {
  let current = node;
  for (let hops = 0; current && typeof current.$ref === "string" && hops < 8; hops += 1) {
    current = resolvePointer(root, current.$ref);
  }
  return current;
}

function propertyOf(root, node, key) {
  const schema = deref(root, node);
  if (!schema || typeof schema !== "object") return undefined;
  if (schema.properties && key in schema.properties) return deref(root, schema.properties[key]);
  for (const branch of ["allOf", "anyOf", "oneOf"]) {
    for (const candidate of schema[branch] ?? []) {
      const found = propertyOf(root, candidate, key);
      if (found) return found;
    }
  }
  return undefined;
}

function decide(key, node, inherited) {
  const vx = (node && node.vx) || {};
  if (vx.text === false) return null;
  if (vx.text !== true && !COPY_FIELDS.has(key) && !DERIVED_FIELDS.has(key)) return null;
  // An explicit `derived: false` is the schema author saying "this is the author's copy,
  // check it". It outranks what the enclosing container implies.
  if (vx.derived === false) return { derived: false };
  return { derived: inherited || vx.derived === true || (vx.text !== true && DERIVED_FIELDS.has(key)) };
}

function blockSchemaFor(root, value) {
  if (!value || typeof value.type !== "string") return undefined;
  return deref(root, root?.$defs?.blocks?.[value.type]);
}

function collect(value, node, key, segments, state) {
  if (typeof value === "string") {
    const verdict = decide(key, node, state.derived);
    if (verdict === null || normalise(value) === "") return;
    state.out.push({
      pointer: formatPointer(segments),
      value,
      derived: verdict.derived,
      layout: state.layout,
      pageId: state.pageId,
    });
    return;
  }
  if (Array.isArray(value)) {
    const items = node ? deref(state.root, node.items) : undefined;
    value.forEach((item, i) => collect(item, items, key, [...segments, i], state));
    return;
  }
  if (value === null || typeof value !== "object") return;

  // A block carries its own schema; the property that holds it may be a bare $ref.
  const here = blockSchemaFor(state.root, value) ?? node;
  const vx = (here && here.vx) || {};
  const nested = {
    ...state,
    derived: vx.derived === false
      ? false
      : state.derived || vx.derived === true || DERIVED_CONTAINERS.has(key),
  };
  for (const [childKey, childValue] of Object.entries(value)) {
    collect(childValue, propertyOf(state.root, here, childKey), childKey, [...segments, childKey], nested);
  }
}

/**
 * Every copy string of a data file, in document order.
 * @param {object} spec the parsed data file
 * @param {object} [contentSchema] the package's content schema
 * @returns {Array<{ pointer: string, value: string, derived: boolean,
 *                   layout: string|null, pageId: string|null }>}
 */
export function collectText(spec, contentSchema) {
  const pages = Array.isArray(spec?.pages) ? spec.pages : [];
  const root = contentSchema ?? {};
  const out = [];
  pages.forEach((page, i) => {
    if (page === null || typeof page !== "object") return;
    const layout = typeof page.layout === "string" ? page.layout : null;
    const layoutSchema = layout === null ? undefined : deref(root, root?.$defs?.layouts?.[layout]);
    const state = {
      root,
      out,
      layout,
      pageId: typeof page.id === "string" ? page.id : null,
      derived: false,
    };
    for (const [key, value] of Object.entries(page)) {
      collect(value, propertyOf(root, layoutSchema, key), key, ["pages", i, key], state);
    }
  });
  return out;
}
