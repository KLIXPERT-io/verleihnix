// FR-018. Legacy specs are JavaScript modules with a fixed anatomy —
// cover, intro, twelve sections, closing — and a header comment that is the only
// record of where the figures came from. Both have to survive the move: the anatomy
// becomes a pages list (the contents entry the old renderer inserted by itself is
// written out here), and the header becomes `notes` plus, where a line can be read,
// `sources[]`. Everything this cannot convert is named in the result and printed:
// a quiet partial migration is worse than a refusal.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import semver from "semver";
import { CheckError, UsageError } from "../core/errors.mjs";
import { normalise, normaliseLoose, sentences } from "../core/text.mjs";
import { findWorkspace, resolveTemplate } from "./resolve.mjs";

const NOOP = { step() {}, info() {}, warn() {} };

const DEFAULT_TEMPLATE = "acme/guide@^1";

const SPEC_KEYS = new Set(["slug", "meta", "cover", "intro", "sections", "closing", "labels"]);

// Consumed by the mapping; everything else on a part is copied through verbatim.
const INTRO_CONSUMED = new Set(["tocNote"]);
const SECTION_CONSUMED = new Set(["tocNote"]);
const CLOSING_CONSUMED = new Set(["tocTitle", "tocNote"]);

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8,
  september: 9, october: 10, november: 11, december: 12,
  jänner: 1, januar: 1, februar: 2, märz: 3, mai: 5, juni: 6, juli: 7, oktober: 10, dezember: 12,
};
const MONTH_NAMES = Object.keys(MONTHS).join("|");
const DAY_MONTH_YEAR = new RegExp(`\\b(\\d{1,2})\\.?\\s+(${MONTH_NAMES})\\s+(\\d{4})\\b`, "i");
const MONTH_DAY_YEAR = new RegExp(`\\b(${MONTH_NAMES})\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, "i");
const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/;
const MONTH_YEAR = new RegExp(`\\b(?:${MONTH_NAMES})\\s+\\d{4}\\b`, "i");
const VERIFIED = /\b(?:checked|re-checked|rechecked|as at|as of|verified|confirmed|geprüft|überprüft)\b/i;

const SOURCE_MARKERS = [
  /https?:\/\//i,
  /\b(?:lib|src|scripts|app|components|packages)\//,
  /\.(?:ts|tsx|mjs|js)\b/,
  /§/,
  /\bBGBl\b/i,
  /\bOJ L\b/,
  /\bRegulation \(EU\)/i,
  /\bDirective \(EU\)/i,
  /\bISO\/IEC\b/,
  /\bIAF\b/,
  /\bEDPB\b/,
  /\bC-\d{2,4}\/\d{2}\b/,
  /\bGuidelines? \d/i,
  /\bOpinion \d/i,
  /\bsurvey\b/i,
  /\btrackers?\b/i,
  /\bregister\b/i,
  /\bcommission\b/i,
  /\bannex\b/i,
  /\bArt(?:icle|\.)\s*\d/i,
  /\bRIS\b/,
  /\bBundesnormen\b/i,
  /\bGesetzestext\b/i,
  /\bpricing page\b/i,
  /\bthe app\b/i,
];

const CITATION_CONTEXT = /\b(?:checked|as at|as of|cited|source|sources|quelle|quellen|geprüft|figures|enacted text)\b/i;

const PRODUCT = /\b(?:lib|src|scripts|app|components|packages)\/|\.(?:ts|tsx|mjs|js)\b|\bread from the app\b|\bthe app ships\b|\bpricing page\b|\bwebsite\b/i;
const STATUTORY = /§|\bBGBl\b|\bOJ L\b|\bArt(?:icle|\.)\s*\d|Regulation \(EU\)|Directive \(EU\)|\(EU\)\s*\d{4}\/\d+|\bISO\/IEC\b|\bIAF MD\b|\bEDPB\b|\bGuidelines? \d|\bOpinion \d|\bC-\d{2,4}\/\d{2}\b|\bRIS\b|ris\.bka\.gv\.at|eli\/bgbl|\bBundesnormen\b|\bGesetzestext\b|\bAnnex [A-Z]\b|\bclause \d/i;

const EXPLICIT_SOURCE = /(?:^|[.;:]\s+|\s—\s|\s–\s)(?:source|sources|quelle|quellen)\s*:\s*(\S.*)$/i;
const CODE_PATH = /\(([^()]*(?:lib|src|scripts|app|components|packages)\/[^()]*)\)/g;
const BULLET = /^\s*(?:[·•*+–—-]|\d+[.)])\s+(.*)$/;
const DASH = /\s[—–]\s|\s-\s/;
const URL_HEAD = /^(https?:\/\/\S+)/;
const URL_AT = /https?:\/\//;
const FIGURE = /(?:[€$£]\s*)?~?\d[\d.,'’]*(?:\s*(?:%|h|bn|m|k|mio\.?|mrd\.?|million|billion))?/gi;
// "Article 28", "§ 33", "ISO 27001:2022" — a citation's number is not the claim's figure.
const CITED_NUMBER = /(?:art(?:icle)?.?|§+|clause|abs.?|nr.?|no.?|iso|iec|bgbl|md|[:/])s*$/i;

const GERMAN = /\b(?:der|die|das|und|nicht|für|ist|von|dem|den|ein|eine|Sie|werden|müssen|wird)\b/g;
const ENGLISH = /\b(?:the|and|you|for|is|of|with|that|this|are|not|from)\b/g;

// ---------------------------------------------------------------------------
// header comment
// ---------------------------------------------------------------------------

/** The leading comment of a spec module, markers stripped, blank lines kept. */
export function headerComment(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let started = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!started && trimmed === "") continue;

    if (trimmed.startsWith("//")) {
      started = true;
      out.push(line.replace(/^\s*\/\/ ?/, ""));
      continue;
    }

    if (!started && trimmed.startsWith("/*")) {
      started = true;
      for (; i < lines.length; i += 1) {
        const body = lines[i].replace(/^\s*\/\*+ ?/, "").replace(/\*+\/\s*$/, "").replace(/^\s*\* ?/, "");
        out.push(body);
        if (lines[i].includes("*/")) break;
      }
      continue;
    }

    if (started && trimmed === "") {
      out.push("");
      continue;
    }
    break;
  }

  while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
  return out.join("\n");
}

/**
 * Header prose → the units a source line can live in: one bullet (with its
 * indented continuations) or one blank-line-separated paragraph.
 */
function items(notes) {
  const lines = String(notes ?? "").split("\n");
  const out = [];
  let buffer = null;

  const flush = () => {
    if (buffer && normalise(buffer.text) !== "") {
      out.push({ line: buffer.line, text: normalise(buffer.text), bullet: buffer.bullet });
    }
    buffer = null;
  };

  lines.forEach((line, i) => {
    if (line.trim() === "") {
      flush();
      return;
    }
    const bullet = BULLET.exec(line);
    if (bullet) {
      flush();
      buffer = { line: i + 1, text: bullet[1], bullet: true };
      return;
    }
    if (buffer) {
      buffer.text += ` ${line.trim()}`;
      return;
    }
    buffer = { line: i + 1, text: line.trim(), bullet: false };
  });
  flush();
  return out;
}

function splitTopLevel(text, separator) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "(" || c === "[") depth += 1;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === separator && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out.map((s) => s.trim()).filter((s) => s !== "");
}

function tidy(text) {
  return String(text ?? "")
    .replace(/^[\s·•*+–—,:-]+/, "")
    .replace(/[\s;,.]+$/, "")
    .trim();
}

// Only a long side runs on into commentary; a short one is the citation itself, and
// splitting "BGBl. I Nr. 94/2025" at its abbreviation would cut the citation in half.
function firstSentence(text) {
  const list = sentences(text);
  if (list.length <= 1 || normalise(text).split(" ").length <= 12) return tidy(text);
  return tidy(list[0]);
}

/** A citation side: the URL when it opens with one, otherwise its first sentence. */
function citation(text) {
  const url = URL_HEAD.exec(tidy(text));
  return url ? url[1].replace(/[.,;)]+$/, "") : firstSentence(text);
}

/** The sentences before a "Source:" marker, back to at least a claim's worth of words. */
function claimBefore(text) {
  const list = sentences(text);
  const take = [];
  while (list.length > 0 && take.join(" ").split(" ").filter(Boolean).length < 12 && take.length < 2) {
    take.unshift(list.pop());
  }
  return tidy(take.join(" "));
}

function markerScore(text) {
  let score = 0;
  for (const marker of SOURCE_MARKERS) if (marker.test(text)) score += 1;
  return score;
}

function parseChecked(text) {
  const context = VERIFIED.exec(text);
  if (!context) return null;
  // Only a date the header itself ties to a verification, and only when it is complete:
  // an enactment date is not a "last checked" date, and a month without a day is not a date.
  const window = text.slice(context.index, context.index + 80);

  const iso = ISO_DATE.exec(window);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  const dmy = DAY_MONTH_YEAR.exec(window);
  if (dmy) return format(Number(dmy[3]), MONTHS[dmy[2].toLowerCase()], Number(dmy[1]));

  const mdy = MONTH_DAY_YEAR.exec(window);
  if (mdy) return format(Number(mdy[3]), MONTHS[mdy[1].toLowerCase()], Number(mdy[2]));

  return null;
}

function format(year, month, day) {
  if (!year || !month || !day || day > 31) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function guessKind(source, claim) {
  if (PRODUCT.test(source)) return "product";
  if (STATUTORY.test(source)) return "statutory";
  if (PRODUCT.test(claim)) return "product";
  if (STATUTORY.test(claim)) return "statutory";
  return "market";
}

function entry(claim, source, context) {
  const cleanClaim = tidy(claim);
  const cleanSource = tidy(source);
  if (cleanClaim === "" || cleanSource === "" || cleanClaim.split(" ").length < 2) return null;
  const checked = parseChecked(context);
  const out = { claim: cleanClaim, source: cleanSource, kind: guessKind(cleanSource, cleanClaim) };
  if (checked) out.checked = checked;
  return out;
}

/** "<figure> — <source>", or the inverse when the left side is the citation. */
function fromDash(segment, item) {
  // In prose an em dash is punctuation, not a separator; in a bullet — or next to a
  // URL — it is the header's citation convention.
  if (!item.bullet && !URL_AT.test(segment)) return null;
  const at = segment.search(DASH);
  if (at < 0) return null;
  const separator = DASH.exec(segment.slice(at));
  let left = segment.slice(0, at);
  let right = segment.slice(at + separator[0].length);
  if (markerScore(left) > markerScore(right)) {
    const swap = left;
    left = right;
    right = swap;
  }
  return entry(firstSentence(left), citation(right), item.text);
}

/**
 * Header comment → `sources[]`, plus the lines that look like a citation and could
 * not be read as one.
 * @returns {{ entries: Array<{ claim: string, source: string, kind: string, checked?: string }>,
 *             unparsed: Array<{ line: number, text: string }> }}
 */
export function parseHeaderSources(notes) {
  const entries = [];
  const unparsed = [];
  const seen = new Set();

  const add = (candidate) => {
    if (!candidate) return false;
    const key = `${normaliseLoose(candidate.claim, { fold: true })} ${normaliseLoose(candidate.source, { fold: true })}`;
    if (seen.has(key)) return true;
    seen.add(key);
    entries.push(candidate);
    return true;
  };

  items(notes).forEach((item, position) => {
    // The first line is the magnet's own title ("Lead magnet — …"), never a citation.
    if (position === 0 || /^lead\s*magnet\b/i.test(item.text)) return;

    const looksLikeSource =
      markerScore(item.text) > 0 || CITATION_CONTEXT.test(item.text) || MONTH_YEAR.test(item.text);
    if (!looksLikeSource) return;

    let found = false;

    const explicit = EXPLICIT_SOURCE.exec(item.text);
    if (explicit) {
      const before = item.text.slice(0, explicit.index);
      found = add(entry(claimBefore(before), citation(explicit[1]), item.text)) || found;
    }

    CODE_PATH.lastIndex = 0;
    let match;
    let cursor = 0;
    while ((match = CODE_PATH.exec(item.text)) !== null) {
      const before = item.text.slice(cursor, match.index);
      const sentence = sentences(before).pop() ?? before;
      const cut = Math.max(sentence.lastIndexOf(": "), sentence.lastIndexOf("; "));
      const claim = (cut < 0 ? sentence : sentence.slice(cut + 1)).replace(/^\s*(?:and|und)\s+/i, "");
      found = add(entry(claim, match[1], item.text)) || found;
      cursor = match.index + match[0].length;
    }

    if (!found) {
      for (const segment of splitTopLevel(item.text, ";")) {
        found = add(fromDash(segment, item)) || found;
      }
    }

    if (!found) unparsed.push({ line: item.line, text: item.text });
  });

  return { entries, unparsed };
}

// ---------------------------------------------------------------------------
// the spec itself
// ---------------------------------------------------------------------------

function textOf(value, out) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) textOf(item, out);
  else if (value && typeof value === "object") for (const item of Object.values(value)) textOf(item, out);
  return out;
}

function pageText(page) {
  return normaliseLoose(textOf(page, []).join(" "), { fold: true });
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every page whose copy carries the claim's leading figure (FR-016 wants the link). */
function claimPages(pages, claim) {
  FIGURE.lastIndex = 0;
  let match = null;
  for (let hit = FIGURE.exec(claim); hit !== null; hit = FIGURE.exec(claim)) {
    if (CITED_NUMBER.test(claim.slice(Math.max(0, hit.index - 12), hit.index))) continue;
    match = hit;
    break;
  }
  if (!match) return [];
  const figure = normaliseLoose(match[0], { fold: true });
  if (figure === "") return [];

  const rest = claim.slice(match.index + match[0].length).trim().split(/\s+/)[0] ?? "";
  const word = normaliseLoose(rest.replace(/[^\p{L}\p{N}%-]+$/u, ""), { fold: true });

  if (word !== "") {
    const phrase = `${figure} ${word}`;
    const byPhrase = pages.filter((p) => p.text.includes(phrase)).map((p) => p.id);
    if (byPhrase.length > 0) return byPhrase;
  }

  const bounded = new RegExp(`(?<![\\d.,'’])${escapeRegExp(figure)}(?![\\d.,'’])`);
  return pages.filter((p) => bounded.test(p.text)).map((p) => p.id);
}

function guessLocale(spec, manifest) {
  const text = textOf({ meta: spec.meta, cover: spec.cover, intro: spec.intro }, []).join(" ");
  const german = (text.match(GERMAN) ?? []).length;
  const english = (text.match(ENGLISH) ?? []).length;
  const guess = german > english ? "de" : "en";
  const available = (manifest?.locales ?? []).map((l) => l.code);
  if (available.length === 0 || available.includes(guess)) return guess;
  return (manifest.locales.find((l) => l.default) ?? manifest.locales[0]).code;
}

function templateRef(manifest) {
  if (!manifest?.name) return DEFAULT_TEMPLATE;
  const version = semver.valid(manifest.version) ?? semver.valid(semver.coerce(manifest.version));
  return version ? `${manifest.name}@^${semver.major(version)}` : `${manifest.name}@^1`;
}

function part(source, { id, layout, consumed, unconverted, where }) {
  const page = { id, layout };
  for (const [key, value] of Object.entries(source)) {
    if (consumed.has(key)) continue;
    if (value === undefined) continue;
    page[key] = value;
  }
  if (Array.isArray(source.blocks)) {
    source.blocks.forEach((block, i) => {
      if (!block || typeof block !== "object" || typeof block.type !== "string") {
        unconverted.push({
          where: `${where}/blocks/${i}`,
          reason: "block has no `type`; it was copied through and `vx lm check` will reject it",
        });
      }
    });
  }
  return page;
}

function toc(title, note) {
  const out = {};
  if (typeof title === "string" && title !== "") out.title = title;
  if (typeof note === "string" && note !== "") out.note = note;
  return Object.keys(out).length > 0 ? out : null;
}

function convertPages(spec, unconverted) {
  const pages = [];

  if (spec.cover && typeof spec.cover === "object") {
    pages.push(part(spec.cover, { id: "cover", layout: "cover", consumed: new Set(), unconverted, where: "/cover" }));
  } else {
    unconverted.push({ where: "/cover", reason: "the spec has no cover; no cover page was written" });
  }

  if (spec.intro && typeof spec.intro === "object") {
    const page = part(spec.intro, { id: "intro", layout: "intro", consumed: INTRO_CONSUMED, unconverted, where: "/intro" });
    const entry = toc(spec.intro.title, spec.intro.tocNote);
    if (entry) page.toc = entry;
    pages.push(page);
  } else {
    unconverted.push({ where: "/intro", reason: "the spec has no intro; no intro page was written" });
  }

  // The old renderer built the contents page itself; in a pages list it is an entry.
  pages.push({ id: "contents", layout: "contents" });

  const sections = Array.isArray(spec.sections) ? spec.sections : [];
  if (sections.length === 0) {
    unconverted.push({ where: "/sections", reason: "the spec has no sections; only the fixed pages were written" });
  }
  const width = Math.max(2, String(sections.length).length);
  sections.forEach((section, i) => {
    const id = `section-${String(i + 1).padStart(width, "0")}`;
    if (!section || typeof section !== "object") {
      unconverted.push({ where: `/sections/${i}`, reason: "section is not an object; no page was written for it" });
      return;
    }
    const page = part(section, { id, layout: "section", consumed: SECTION_CONSUMED, unconverted, where: `/sections/${i}` });
    const entry = toc(section.title, section.tocNote);
    if (entry) page.toc = entry;
    pages.push(page);
  });

  if (spec.closing && typeof spec.closing === "object") {
    const page = part(spec.closing, { id: "closing", layout: "closing", consumed: CLOSING_CONSUMED, unconverted, where: "/closing" });
    const entry = toc(spec.closing.tocTitle || spec.closing.headline, spec.closing.tocNote);
    if (entry) page.toc = entry;
    pages.push(page);
  } else {
    unconverted.push({ where: "/closing", reason: "the spec has no closing; no closing page was written" });
  }

  return pages;
}

/**
 * FR-018. One legacy spec module → one data file.
 *
 * @param {string} specPath
 * @param {{ outDir?: string, manifest?: object|null, dryRun?: boolean }} [options]
 * @returns {Promise<{ file: string, dataFile: object, unconverted: Array<{ where: string, reason: string }>,
 *                     slug: string, locale: string, written: boolean, existed: boolean,
 *                     sources: number, unlinked: number }>}
 */
export async function migrateSpec(specPath, { outDir = "content", manifest = null, dryRun = false } = {}) {
  const abs = path.resolve(specPath);
  let text;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch (error) {
    throw new UsageError(`cannot read ${specPath}`, {
      path: abs,
      hint: "Name the .mjs spec files to convert, or a directory that holds them.",
      cause: error,
    });
  }

  let module;
  try {
    module = await import(pathToFileURL(abs).href);
  } catch (error) {
    throw new CheckError(`${path.basename(abs)} does not import: ${error.message}`, {
      path: abs,
      hint: "Fix the module so node can import it, or convert it by hand; migrate runs the spec to read it.",
      cause: error,
    });
  }

  const spec = module.default;
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new CheckError(`${path.basename(abs)} has no default-exported spec object`, {
      path: abs,
      hint: "A legacy spec is `export default { slug, meta, cover, intro, sections, closing }`.",
    });
  }

  const unconverted = [];
  for (const key of Object.keys(spec)) {
    if (!SPEC_KEYS.has(key)) {
      unconverted.push({
        where: `/${key}`,
        reason: `unknown top-level key; the data-file envelope has no place for it and it was dropped`,
      });
    }
  }
  if (spec.meta !== undefined && (typeof spec.meta !== "object" || spec.meta === null)) {
    unconverted.push({ where: "/meta", reason: "meta is not an object; it was dropped" });
  }

  const slug = typeof spec.slug === "string" && spec.slug !== "" ? spec.slug : path.basename(abs, path.extname(abs));
  const locale = guessLocale(spec, manifest);
  const notes = headerComment(text);
  const pages = convertPages(spec, unconverted);

  const dataFile = { template: templateRef(manifest), locale, slug };
  if (spec.meta && typeof spec.meta === "object") dataFile.meta = spec.meta;
  if (spec.labels && typeof spec.labels === "object") dataFile.labels = spec.labels;
  dataFile.pages = pages;

  const parsed = parseHeaderSources(notes);
  for (const line of parsed.unparsed) {
    unconverted.push({
      where: `header:${line.line}`,
      reason: `reads like a citation but no "<claim> — <source>" pair could be taken from it: "${line.text.slice(0, 96)}"`,
    });
  }

  const pageIndex = pages.map((page) => ({ id: page.id, text: pageText(page) }));
  const sources = parsed.entries.map((source) => {
    const ids = claimPages(pageIndex, source.claim);
    return ids.length > 0 ? { ...source, pages: ids } : { ...source };
  });
  if (sources.length > 0) dataFile.sources = sources;
  if (notes !== "") dataFile.notes = notes;

  const file = path.join(path.resolve(outDir), `${slug}.json`);
  const existed = fs.existsSync(file);
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(dataFile, null, 2)}\n`, "utf8");
  }

  return {
    file,
    dataFile,
    unconverted,
    slug,
    locale,
    written: !dryRun,
    existed,
    sources: sources.length,
    unlinked: sources.filter((s) => !s.pages).length,
  };
}

// ---------------------------------------------------------------------------
// command
// ---------------------------------------------------------------------------

function expand(target) {
  const abs = path.resolve(target);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (error) {
    throw new UsageError(`${target} does not exist`, {
      path: abs,
      hint: "Pass the spec files to convert, or the directory that holds them.",
      cause: error,
    });
  }
  if (!stat.isDirectory()) return [abs];
  const found = fs
    .readdirSync(abs)
    .filter((name) => !name.startsWith(".") && /\.(?:mjs|js)$/.test(name))
    .sort()
    .map((name) => path.join(abs, name));
  if (found.length === 0) {
    throw new UsageError(`${target} holds no .mjs specs`, {
      path: abs,
      hint: "Point migrate at the directory that holds the legacy .mjs files.",
    });
  }
  return found;
}

function relative(root, file) {
  const rel = path.relative(root, file);
  return rel === "" || rel.startsWith("..") ? file : rel.split(path.sep).join("/");
}

async function targetDir(ctx) {
  const out = ctx.args.values.out;
  if (out) return { dir: path.resolve(ctx.cwd, out), workspace: null };
  let workspace;
  try {
    workspace = findWorkspace(ctx.cwd);
  } catch (error) {
    throw new UsageError("migrate needs somewhere to write", {
      hint: "Run it inside a workspace (`vx lm init`), or pass --out <dir>.",
      cause: error,
    });
  }
  return { dir: workspace.dirs.contentDir, workspace };
}

/** @param {{ args: { values: object, positionals: string[] }, reporter: object, cwd: string }} ctx */
export async function cmdMigrate(ctx) {
  const reporter = ctx.reporter ?? NOOP;
  const { positionals, values } = ctx.args;
  if (positionals.length === 0) {
    throw new UsageError("vx lm migrate needs at least one spec", {
      hint: "vx lm migrate <spec.mjs...> [--out <dir>] [--dry-run]",
    });
  }

  const { dir, workspace } = await targetDir(ctx);
  const root = workspace?.root ?? ctx.cwd;
  const dryRun = Boolean(values["dry-run"]);

  let manifest = null;
  if (workspace) {
    try {
      manifest = (await resolveTemplate(workspace.config, { cwd: ctx.cwd, root: workspace.root })).manifest;
    } catch (error) {
      // The template only supplies the version range and the locale list; migrating
      // without it produces a file that check will tell them to re-point.
      reporter.warn(`no template resolved (${error.message}); writing \`template: ${DEFAULT_TEMPLATE}\``);
    }
  }

  const specs = positionals.flatMap((target) => expand(path.resolve(ctx.cwd, target)));
  const migrated = [];
  const failed = [];
  const unconverted = [];

  for (const specPath of specs) {
    try {
      const result = await migrateSpec(specPath, { outDir: dir, manifest, dryRun });
      migrated.push({
        spec: relative(root, specPath),
        file: relative(root, result.file),
        slug: result.slug,
        locale: result.locale,
        pages: result.dataFile.pages.length,
        sources: result.sources,
        unlinked: result.unlinked,
        existed: result.existed,
        unconverted: result.unconverted,
      });
      for (const item of result.unconverted) {
        unconverted.push({ spec: relative(root, specPath), ...item });
      }
    } catch (error) {
      failed.push({ spec: relative(root, specPath), message: error.message });
      reporter.warn(`${relative(root, specPath)}: ${error.message}`);
    }
  }

  reporter.info(dryRun
    ? `${migrated.length} spec(s) would be written to ${relative(root, dir)}/`
    : `${migrated.length} spec(s) written to ${relative(root, dir)}/`);
  for (const item of migrated) {
    const flags = [
      `${item.pages} pages`,
      `${item.sources} source${item.sources === 1 ? "" : "s"}`,
      `locale ${item.locale}`,
      item.existed ? (dryRun ? "would overwrite" : "overwritten") : null,
    ].filter(Boolean);
    reporter.info(`  ${item.file}  ${flags.join(" · ")}`);
  }

  // Loudly, always: the parts that did not survive the move are the whole risk here.
  if (unconverted.length > 0) {
    reporter.warn("");
    reporter.warn(`not converted (${unconverted.length}):`);
    for (const item of unconverted) reporter.warn(`  ${item.spec} ${item.where}: ${item.reason}`);
  }
  const unlinked = migrated.reduce((n, item) => n + item.unlinked, 0);
  if (unlinked > 0) {
    reporter.warn(`${unlinked} source entr${unlinked === 1 ? "y" : "ies"} carry no page ids — add \`pages\` by hand so --strict can clear LM-W003.`);
  }
  if (migrated.length > 0 && !dryRun) {
    reporter.info("");
    reporter.info("then: vx lm check --all");
  }

  return {
    exitCode: failed.length > 0 ? 1 : 0,
    payload: { outDir: relative(root, dir), dryRun, migrated, failed, unconverted },
    diagnostics: [],
  };
}
