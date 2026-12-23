// vx brand new --from-kit: turn a brand kit built with the brand-identity skill into a brand
// source directory. The kit's tokens.js is the source of truth for name, colour, type and grid;
// VOICE.md for voice and messaging; fonts/ and logo/ hold the files. Nothing in the kit changes:
// the import reads it and writes brands/<name>/.
//
// tokens.js is a module, so it is evaluated — in a separate Node process with a time limit, the
// same trust the kit's own build gives it, and nothing it does reaches this process.
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { UsageError } from "../core/errors.mjs";
import { parseColor, toHex } from "./color.mjs";
import { NAME_RE } from "./model.mjs";

const run = promisify(execFile);
const TOKENS_CHILD = fileURLToPath(new URL("./kit-tokens.mjs", import.meta.url));

// Kinds the brand-identity skill writes, longest first so "app-icon-rounded" wins over "app-icon".
const LOGO_KINDS = ["app-icon-rounded", "app-icon", "favicon", "lockup", "stacked", "wordmark", "loader", "mark"];
const GROUNDS = ["dark", "white", "black", "current", "light"];
const DOCS = [
  ["brandbook", "BRANDBOOK.md", "Brand book"],
  ["voice", "VOICE.md", "Voice and messaging"],
  ["naming", "NAMING.md", "Naming"],
  ["design", "DESIGN.md", "Design notes"],
];

const camel = (s) => String(s).replace(/[-_\s]+([a-zA-Z0-9])/g, (_, c) => c.toUpperCase());
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;

/** Evaluate the kit's tokens.js in a child process and return its exports as plain data. */
export async function readKitTokens(file) {
  try {
    const { stdout } = await run(process.execPath, [TOKENS_CHILD, pathToFileURL(file).href], {
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
      cwd: path.dirname(file),
    });
    return JSON.parse(stdout);
  } catch (cause) {
    // Node prints "file:///…/tokens.js:100", the source line, a caret, then "SyntaxError: …":
    // the error is the line that names one, and the location the line that ends in a number.
    const lines = String(cause?.stderr || cause?.message || cause).split("\n").map((l) => l.trim()).filter(Boolean);
    const error = lines.find((l) => /^[A-Za-z]*Error\b/.test(l)) ?? (cause?.killed ? "it ran longer than 15 s" : lines[0] ?? "it did not evaluate");
    const where = lines.find((l) => /tokens\.js:\d+$/.test(l))?.match(/tokens\.js:\d+$/)?.[0];
    throw new UsageError(`cannot read the kit's tokens.js: ${error}${where ? ` (${where})` : ""}`, {
      path: file,
      hint: "Run the kit's own build (pnpm all) to see the error, fix tokens.js, then import again.",
      cause,
    });
  }
}

/** Colour groups and one-line uses, read from the comments of tokens.js's colour block. */
export function colourNotes(source) {
  const notes = {};
  const start = source.search(/export\s+const\s+color\s*=\s*\{/);
  if (start < 0) return notes;
  const end = source.indexOf("\n};", start);
  let group = null;
  for (const line of source.slice(start, end < 0 ? undefined : end).split("\n").slice(1)) {
    const heading = /^\s*\/\/\s*(.+?)\s*$/.exec(line);
    if (heading) {
      group = heading[1].split(/[·:(]/)[0].trim().toLowerCase() || group;
      continue;
    }
    const pairs = [...line.matchAll(/([A-Za-z][A-Za-z0-9]*)\s*:\s*["']([^"']+)["']/g)];
    const comment = /\/\/\s*(.+?)\s*$/.exec(line)?.[1] ?? null;
    for (const [, name] of pairs) notes[name] = { group, use: pairs.length === 1 ? comment : null };
  }
  return notes;
}

// ---------------------------------------------------------------- Markdown
function stripMd(s) {
  return String(s ?? "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|[^*])\*([^*]+)\*/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** "## A" / "### B" → nested sections; text keeps its lines. HTML comments go. */
export function mdSections(source) {
  const text = source.replace(/<!--[\s\S]*?-->/g, "");
  const sections = [];
  let current = { level: 1, title: "", lines: [] };
  sections.push(current);
  for (const line of text.split(/\r?\n/)) {
    const m = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      current = { level: m[1].length, title: m[2].trim(), lines: [] };
      sections.push(current);
    } else current.lines.push(line);
  }
  return sections;
}

const find = (sections, re) => sections.find((s) => re.test(s.title));

/** Paragraphs, lists, quotes and tables of one section, in order. */
export function mdBlocks(lines) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || /^-{3,}\s*$/.test(line)) { i += 1; continue; }
    if (/^\s*\|/.test(line)) {
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(lines[i]); i += 1; }
      // A cell may hold an escaped pipe (\|): split on the others only, then unescape.
      const cells = rows.map((r) => r.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|")));
      const body = cells.filter((_, k) => k !== 1 || !cells[1].every((c) => /^:?-{2,}:?$/.test(c)));
      blocks.push({ type: "table", head: body[0] ?? [], rows: body.slice(1) });
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) { quote.push(lines[i].replace(/^\s*>\s?/, "")); i += 1; }
      // A blank quote line separates quoted paragraphs.
      const paras = quote.join("\n").split(/\n\s*\n/).map(stripMd).filter(Boolean);
      blocks.push({ type: "quote", paras });
      continue;
    }
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
      const items = [];
      while (i < lines.length && (/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])) items.push(lines[i].replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""));
        else items[items.length - 1] += ` ${lines[i].trim()}`;
        i += 1;
      }
      blocks.push({ type: "list", items });
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(?:\||>|[-*+]\s|\d+[.)]\s)/.test(lines[i])) { para.push(lines[i].trim()); i += 1; }
    blocks.push({ type: "para", raw: para.join(" "), text: stripMd(para.join(" ")) });
  }
  return blocks;
}

const column = (head, re, fallback) => {
  const k = head.findIndex((h) => re.test(stripMd(h)));
  return k >= 0 ? k : fallback;
};

const splitList = (s) => stripMd(s).replace(/\.$/, "").split(/\s*[,·;]\s*/).map((x) => x.trim()).filter((x) => x && x !== "…");

const STATUS = (s) => {
  const v = stripMd(s).toLowerCase();
  if (/to be confirmed|unconfirmed|unbestätigt|offen|zu bestätigen|pending/.test(v)) return "unconfirmed";
  if (/target|ziel/.test(v)) return "target";
  if (/confirmed|bestätigt|belegt/.test(v)) return "confirmed";
  return "unconfirmed";
};

/** VOICE.md of a brand kit → a vx voice file ({ voice, messaging }). */
export function parseVoiceMarkdown(source) {
  const sections = mdSections(source);
  const voice = {};
  const messaging = {};

  // ## Voice: the summary line, the model sentence and its traits, the reader, the example lines.
  const intro = find(sections, /^voice$|^stimme$|^voice\b(?!.*messag)/i);
  if (intro) {
    const blocks = mdBlocks(intro.lines);
    for (const [k, b] of blocks.entries()) {
      if (b.type === "para" && !voice.summary && /^\*\*[^*]+\*\*\.?$/.test(b.raw)) { voice.summary = b.text; continue; }
      if (b.type === "para" && blocks[k + 1]?.type === "list" && !voice.model) {
        voice.model = b.text.replace(/:$/, "");
        voice.traits = blocks[k + 1].items.map(stripMd);
        continue;
      }
      if (b.type === "para" && voice.model && !voice.reader && !/model|vorbild|these lines|diese sätze/i.test(b.text)) { voice.reader = b.text; continue; }
      if (b.type === "quote") voice.examples = [...(voice.examples ?? []), ...b.paras];
    }
  }

  const rules = find(sections, /^rules$|^regeln$/i);
  if (rules) {
    const list = mdBlocks(rules.lines).find((b) => b.type === "list");
    voice.rules = (list?.items ?? []).map((item) => {
      const m = /^\*\*(.+?)\*\*\s*(.*)$/.exec(item.trim());
      return m ? { rule: stripMd(m[1]), ...(stripMd(m[2]) ? { detail: stripMd(m[2]) } : {}) } : { rule: stripMd(item) };
    });
  }

  const rewrites = find(sections, /^rewrites?$|umformulierungen|vorher.*nachher/i);
  if (rewrites) {
    const table = mdBlocks(rewrites.lines).find((b) => b.type === "table");
    if (table) {
      const [cm, cn, ct] = [column(table.head, /moment|situation/i, 0), column(table.head, /not this|nicht so/i, 1), column(table.head, /^this$|^so$|stattdessen/i, 2)];
      voice.rewrites = table.rows.map((r) => ({ moment: stripMd(r[cm]), not: stripMd(r[cn]), this: stripMd(r[ct]) })).filter((r) => r.moment || r.this);
    }
  }

  const sayAvoid = find(sections, /say\s*\/\s*avoid|sagen.*vermeiden/i);
  if (sayAvoid) {
    for (const b of mdBlocks(sayAvoid.lines)) {
      if (b.type !== "para") continue;
      const m = /^\*\*(say|avoid|sagen|vermeiden)\s*:?\*\*\s*:?\s*(.*)$/i.exec(b.raw);
      if (!m) continue;
      const key = /say|sagen/i.test(m[1]) ? "say" : "avoid";
      // A bracketed list is the skill's placeholder: keep it whole so the check names it once.
      const body = m[2].trim();
      voice[key] = /^\[.*\]\.?$/.test(body) ? [stripMd(body).replace(/\.$/, "")] : splitList(body);
    }
  }

  const mechanics = find(sections, /^mechanics$|^mechanik$|^schreibweisen$/i);
  if (mechanics) {
    const list = mdBlocks(mechanics.lines).find((b) => b.type === "list");
    const out = {};
    for (const item of list?.items ?? []) {
      const m = /^\*\*(.+?):?\*\*:?\s*(.*)$/.exec(item.trim());
      if (m) out[camel(stripMd(m[1]).replace(/[^A-Za-z0-9 ]+/g, " ").trim().toLowerCase())] = stripMd(m[2]);
    }
    if (Object.keys(out).length) voice.mechanics = out;
  }

  const positioning = find(sections, /^positioning$|^positionierung$/i);
  if (positioning) {
    for (const b of mdBlocks(positioning.lines)) {
      if (b.type === "quote" && !messaging.positioning) messaging.positioning = b.paras.join(" ");
      if (b.type === "para") {
        const m = /^\*\*(reason to believe|warum man es glaubt|beleg)\s*:?\*\*\s*:?\s*(.*)$/i.exec(b.raw);
        if (m) messaging.reasonToBelieve = stripMd(m[2]);
      }
    }
  }

  const enemy = find(sections, /enemy|gegner|feind/i);
  if (enemy) {
    const paras = mdBlocks(enemy.lines).filter((b) => b.type === "para").map((b) => b.text);
    if (paras.length) messaging.enemy = paras.join(" ");
  }

  const taglines = find(sections, /^taglines?$|^claims?$|^slogans?$/i);
  if (taglines) {
    const table = mdBlocks(taglines.lines).find((b) => b.type === "table");
    if (table) {
      const [cl, cr, cu] = [column(table.head, /line|zeile|claim/i, 0), column(table.head, /role|rolle/i, 1), column(table.head, /use|einsatz|verwendung/i, 2)];
      messaging.taglines = table.rows.map((r) => {
        const t = { text: stripMd(r[cl]) };
        if (stripMd(r[cr])) t.role = stripMd(r[cr]);
        if (stripMd(r[cu])) t.use = stripMd(r[cu]);
        return t;
      }).filter((t) => t.text);
      const ctas = messaging.taglines.filter((t) => /call to action|\bcta\b|handlungsaufforderung/i.test(t.role ?? "")).map((t) => t.text);
      if (ctas.length) messaging.ctas = ctas;
    }
  }

  const audiences = find(sections, /^audiences?$|^zielgruppen?$/i);
  if (audiences) {
    const blocks = mdBlocks(audiences.lines);
    const list = [];
    for (const b of blocks) {
      if (b.type !== "para") continue;
      const head = /^\*\*(.+?)\*\*\s*(.*)$/.exec(b.raw);
      if (head) {
        const label = stripMd(head[1]).replace(/^[A-Z0-9]\s*[·.)]\s*/, "");
        const m = /^(.+?):\s*[“"„](.+?)[”"“]\.?$/.exec(label);
        const entry = m ? { name: m[1].trim(), line: m[2].trim() } : { name: label.replace(/[:.]$/, "") };
        if (stripMd(head[2])) entry.detail = stripMd(head[2]);
        list.push(entry);
      } else if (list.length && !list[list.length - 1].detail) {
        list[list.length - 1].detail = b.text;
      }
    }
    if (list.length) messaging.audiences = list;
  }

  const claims = find(sections, /core claims|kernaussagen|claims and proof|^claims$/i);
  if (claims) {
    const table = mdBlocks(claims.lines).find((b) => b.type === "table");
    if (table) {
      const [cp, cc] = [column(table.head, /pain|schmerz|problem/i, 1), column(table.head, /claim|aussage|versprechen/i, 2)];
      messaging.claims = table.rows.map((r) => ({ pain: stripMd(r[cp]), claim: stripMd(r[cc]) })).filter((c) => c.claim);
    }
  }

  const proof = find(sections, /proof points?|belege|nachweise/i);
  if (proof) {
    const table = mdBlocks(proof.lines).find((b) => b.type === "table");
    if (table) {
      const [cc, cs, cw, cso] = [
        column(table.head, /proof|beleg|claim|aussage/i, 0),
        column(table.head, /status/i, 1),
        column(table.head, /until|bis|wording|formulierung/i, 2),
        column(table.head, /source|quelle/i, 3),
      ];
      messaging.proofPoints = table.rows.map((r) => {
        const p = { claim: stripMd(r[cc]), status: STATUS(r[cs]) };
        if (stripMd(r[cw])) p.wording = stripMd(r[cw]);
        if (stripMd(r[cso])) p.source = stripMd(r[cso]);
        return p;
      }).filter((p) => p.claim);
    }
  }

  const boiler = find(sections, /boilerplate|kurzbeschreibung|about text/i);
  if (boiler) {
    const out = {};
    for (const b of mdBlocks(boiler.lines)) {
      if (b.type !== "para") continue;
      const m = /^\*\*(short|medium|long|kurz|mittel|lang)\b[^*]*\*\*\s*:?\s*(.*)$/i.exec(b.raw);
      if (m) out[{ kurz: "short", mittel: "medium", lang: "long" }[m[1].toLowerCase()] ?? m[1].toLowerCase()] = stripMd(m[2]);
    }
    if (Object.keys(out).length) messaging.boilerplate = out;
  }

  return { voice, messaging };
}

// ---------------------------------------------------------------- import
const asNumber = (v) => {
  if (typeof v === "number") return v;
  const m = /^(-?\d+(?:\.\d+)?)(px|pt)?$/.exec(String(v).trim());
  return m ? Number(m[1]) : null;
};

function numbers(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    const n = asNumber(v);
    if (n !== null) out[k] = n;
  }
  return out;
}

function semverOf(v) {
  const parts = String(v ?? "0.1").split(".").map((p) => Number.parseInt(p, 10)).filter((n) => Number.isFinite(n));
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3).join(".");
}

/**
 * @returns {Promise<{ dir: string, files: string[], name: string, kit: string, notes: string[] }>}
 */
export async function importKit(kitDir, { name, outDir, locale = "en", force = false } = {}) {
  const kit = path.resolve(kitDir);
  const tokensFile = path.join(kit, "tokens.js");
  if (!existsSync(tokensFile)) {
    throw new UsageError(`${kit} has no tokens.js — not a brand kit from the brand-identity skill`, {
      path: kit,
      hint: "Point --from-kit at the kit folder (the one holding tokens.js, VOICE.md, fonts/ and logo/), or scaffold an empty brand without --from-kit.",
    });
  }
  const tokensSource = readFileSync(tokensFile, "utf8");
  const k = await readKitTokens(tokensFile);
  const kb = k.brand ?? {};
  const slug = name ?? kb.slug;
  if (!slug || !NAME_RE.test(slug)) {
    throw new UsageError(`"${slug}" is not a brand name`, { hint: "Use lowercase letters, digits and hyphens, for example acme." });
  }
  const dir = path.resolve(outDir, slug);
  if (existsSync(dir) && readdirSync(dir).length > 0 && !force) {
    throw new UsageError(`${dir} already exists and is not empty`, {
      path: dir,
      hint: "Pick another name or --out, or pass --force to overwrite the files the import writes.",
    });
  }
  const notes = [];
  const written = new Set();
  const put = (rel, data) => {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, data);
    written.add(rel);
  };
  const copy = (from, rel) => {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    copyFileSync(from, abs);
    written.add(rel);
  };
  if (kb.placeholder === true) notes.push("the kit still says brand.placeholder: true — its values are the skill's placeholders until the kit is finished");

  // colour
  const colourInfo = colourNotes(tokensSource);
  const color = {};
  const byValue = new Map();
  for (const [cname, value] of Object.entries(k.color ?? {})) {
    if (typeof value !== "string" || !parseColor(value)) continue;
    const hex = toHex(parseColor(value));
    const entry = { value: hex };
    if (colourInfo[cname]?.group) entry.group = colourInfo[cname].group;
    if (colourInfo[cname]?.use) entry.use = colourInfo[cname].use;
    color[cname] = entry;
    byValue.set(hex, [...(byValue.get(hex) ?? []), cname]);
  }
  // A theme value names a colour when exactly one colour has it; otherwise it stays a literal.
  const ref = (value) => {
    const c = parseColor(value);
    if (!c) return value;
    const hex = toHex(c);
    const names = byValue.get(hex) ?? [];
    return names.length === 1 ? names[0] : hex;
  };
  const theme = { default: k.theme?.default ?? "light" };
  for (const [kind, roles] of Object.entries(k.theme ?? {})) {
    if (kind === "default" || !roles || typeof roles !== "object") continue;
    theme[kind] = {};
    for (const [role, value] of Object.entries(roles)) theme[kind][camel(role)] = ref(value);
  }
  const contrast = (k.contrastPairs ?? []).filter((p) => Array.isArray(p) && p.length >= 2).map(([text, ground, min]) => ({ text, ground, min: min ?? 4.5 }));

  // type: the kit's scale is CSS px; a brand's is points (1 px = 0.75 pt), the unit a PDF is set in.
  const pt = (px) => Math.round(px * 0.75 * 100) / 100;
  const font = {};
  for (const [role, family] of Object.entries(k.font ?? {})) if (typeof family === "string") font[role] = family;
  const type = {};
  for (const [sname, s] of Object.entries(k.type ?? {})) {
    if (!s || typeof s.size !== "number") continue;
    const style = { font: s.family ?? s.font ?? "sans", size: pt(s.size) };
    if (s.weight) style.weight = Number(s.weight);
    if (s.style === "italic") style.style = "italic";
    if (typeof s.line === "number") style.line = pt(s.line);
    if (typeof s.track === "number" && s.track !== 0) style.track = s.track;
    if (["upper", "lower", "title"].includes(s.case)) style.case = s.case;
    type[sname] = style;
  }

  // fonts, with the licence file that names the family
  const fontsDir = path.join(kit, "fonts");
  const licences = existsSync(fontsDir) ? readdirSync(fontsDir).filter((f) => /^(ofl|license|licence)/i.test(f)) : [];
  const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
  const fonts = [];
  for (const f of k.font?.files ?? []) {
    if (f.range) {
      // A unicode-range supplement (one glyph borrowed from another family) is a browser feature;
      // a PDF renderer takes one file per family, weight and style.
      notes.push(`fonts/${f.file} supplements ${f.family} for ${f.range} on the web only and was left out; a PDF takes one file per face`);
      continue;
    }
    const src = path.join(fontsDir, f.file);
    if (!existsSync(src)) {
      notes.push(`font file fonts/${f.file} is named in tokens.js but missing — run the kit's ` + "pnpm fonts" + ` first`);
      continue;
    }
    copy(src, `fonts/${f.file}`);
    const variable = /\s/.test(String(f.weight ?? "")) || /\[.*wght.*\]/.test(f.file);
    const licence = licences.find((l) => squash(l).includes(squash(f.family)));
    if (licence && !written.has(`fonts/${licence}`)) copy(path.join(fontsDir, licence), `fonts/${licence}`);
    fonts.push({
      family: f.family,
      weight: variable ? 400 : Number.parseInt(f.weight ?? "400", 10) || 400,
      style: f.style === "italic" ? "italic" : "normal",
      file: `fonts/${f.file}`,
      ...(licence ? { license: `fonts/${licence}` } : {}),
    });
  }
  // A PDF draws a variable font at its default instance only, so the weights the type uses are
  // cut into static files now; the variable files stay in fonts/ for a later `vx brand fonts`.
  const { cutBrandFaces } = await import("./instance.mjs");
  const cutResult = await cutBrandFaces(fonts, { root: dir, tokens: { font, type } });
  fonts.splice(0, fonts.length, ...cutResult.fonts);
  for (const c of cutResult.cut) written.add(c.file);
  if (cutResult.cut.length) {
    const byFamily = new Map();
    for (const c of cutResult.cut) byFamily.set(c.family + (c.style === "italic" ? " italic" : ""), [...(byFamily.get(c.family + (c.style === "italic" ? " italic" : "")) ?? []), c.weight]);
    notes.push(`cut static weights from the variable fonts for print: ${[...byFamily].map(([f, w]) => `${f} ${w.join("/")}`).join(", ")}`);
  }

  // logos: <slug>-<kind>[-<ground>].svg
  const logoDir = path.join(kit, "logo");
  const prefix = `${kb.slug ?? slug}-`;
  const logos = [];
  for (const file of existsSync(logoDir) ? readdirSync(logoDir).sort() : []) {
    if (!file.endsWith(".svg") || !file.startsWith(prefix)) continue;
    const id = file.slice(prefix.length, -4);
    const kind = LOGO_KINDS.find((kd) => id === kd || id.startsWith(`${kd}-`)) ?? id;
    const rest = id.slice(kind.length).replace(/^-/, "");
    const ground = rest || "light";
    if (!/^[a-z][a-z0-9-]*$/.test(ground)) continue;
    copy(path.join(logoDir, file), `logo/${slug}-${id}.svg`);
    // A ground of the kit's own (a brand green) brings the colour it sits on; theme grounds do not need one.
    const bg = k.grounds?.[ground]?.bg;
    const background = !GROUNDS.includes(ground) && typeof bg === "string" && parseColor(bg) && parseColor(bg).a > 0 ? ref(bg) : null;
    logos.push({ id, kind, ground, file: `logo/${slug}-${id}.svg`, ...(background ? { background } : {}) });
  }
  if (logos.length === 0) notes.push("the kit's logo/ is empty — run the kit's build (pnpm all) and import again");

  // docs
  const docs = [];
  for (const [id, file, title] of DOCS) {
    if (!existsSync(path.join(kit, file))) continue;
    copy(path.join(kit, file), `docs/${file}`);
    docs.push({ id, title, file: `docs/${file}` });
  }

  // voice
  const locales = [];
  const voiceFiles = existsSync(kit) ? readdirSync(kit).filter((f) => /^VOICE(?:\.([a-z]{2}(?:-[A-Za-z0-9]+)?))?\.md$/.test(f)) : [];
  for (const file of voiceFiles.sort()) {
    const code = /^VOICE\.([^.]+)\.md$/.exec(file)?.[1] ?? locale;
    if (locales.some((l) => l.code === code)) continue;
    const parsed = parseVoiceMarkdown(readFileSync(path.join(kit, file), "utf8"));
    put(`voice/${code}.json`, json({ $schema: "../../../schema/brand.schema.json#/$defs/voiceFile", ...parsed }));
    locales.push({ code, voice: `voice/${code}.json`, default: file === "VOICE.md" });
  }
  if (locales.length === 0) {
    const { placeholderVoice } = await import("./scaffold.mjs");
    put(`voice/${locale}.json`, json(placeholderVoice(kb.name ?? slug)));
    locales.push({ code: locale, voice: `voice/${locale}.json`, default: true });
    notes.push("the kit has no VOICE.md — voice/" + locale + ".json holds placeholders");
  }
  if (!locales.some((l) => l.default)) locales[0].default = true;

  const tokens = {
    $schema: "../../schema/brand.schema.json#/$defs/tokens",
    ...(kb.prefix ? { prefix: kb.prefix } : {}),
    color,
    theme,
    ...(contrast.length ? { contrast } : {}),
    font,
    ...(Object.keys(type).length ? { type } : {}),
    ...(k.grid ? { grid: numbers(k.grid) } : {}),
    ...(k.radius ? { radius: numbers(k.radius) } : {}),
    ...(k.motion ? { motion: k.motion } : {}),
  };
  put("tokens.json", json(tokens));

  const brand = {
    $schema: "../../schema/brand.schema.json",
    brand: 1,
    name: slug,
    version: semverOf(kb.version),
    displayName: kb.name ?? slug,
    ...(kb.line ? { description: kb.line } : {}),
    engine: ">=0.1.0",
    identity: {
      name: kb.name ?? slug,
      ...(kb.line ? { line: kb.line } : {}),
      ...(kb.domain ? { domain: kb.domain } : {}),
      ...(typeof kb.domainConfirmed === "boolean" ? { domainConfirmed: kb.domainConfirmed } : {}),
      ...(kb.logoOwner ? { logoOwner: kb.logoOwner } : {}),
    },
    tokens: "tokens.json",
    fonts,
    logos,
    assets: [],
    locales: locales.map((l) => ({ ...l, displayName: l.code })),
    docs,
  };
  put("brand.json", json(brand));
  const { scaffoldReadme } = await import("./scaffold.mjs");
  put("README.md", scaffoldReadme(slug, kb.name ?? slug, { from: kit }));
  return { dir, files: [...written].sort(), name: slug, kit, notes };
}
