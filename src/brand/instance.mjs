// Static instances of a variable TrueType font, in plain JavaScript. A PDF renderer embeds a
// variable font's default instance whatever weight a style asks for (Encode Sans's default is
// Condensed Thin), so a brand that ships variable files prints in one weight. This cuts the
// weights a brand's type uses into ordinary static files: fontkit interpolates every glyph at the
// chosen location; this writes the outlines, advance widths and the tables a renderer reads.
//
// The cut keeps cmap, name, OS/2, GSUB, GPOS, GDEF and kern as they are and drops the variation
// tables and the hinting (a PDF is not rasterised by the font's own instructions). Glyph ids do
// not change, so the layout tables stay valid.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CheckError, UsageError } from "../core/errors.mjs";
import { inspectFont, loadFontkit } from "./fonts.mjs";

const KEEP = new Set(["cmap", "name", "OS/2", "GSUB", "GPOS", "GDEF", "kern", "meta"]);

function readTables(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flavour = view.getUint32(0);
  if (flavour !== 0x00010000 && flavour !== 0x74727565) {
    throw new CheckError("only TrueType-flavoured variable fonts can be cut into static weights", {
      code: "BR-E005",
      hint: "Use the .ttf release of the family (Google Fonts ships TrueType), or add static weight files yourself.",
    });
  }
  const count = view.getUint16(4);
  const tables = new Map();
  for (let i = 0; i < count; i += 1) {
    const at = 12 + i * 16;
    const tag = String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
    const offset = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    tables.set(tag, bytes.slice(offset, offset + length));
  }
  return tables;
}

class Writer {
  constructor(size = 1024) {
    this.buf = new Uint8Array(size);
    this.view = new DataView(this.buf.buffer);
    this.length = 0;
  }
  grow(n) {
    if (this.length + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  u8(v) { this.grow(1); this.view.setUint8(this.length, v); this.length += 1; }
  u16(v) { this.grow(2); this.view.setUint16(this.length, v); this.length += 2; }
  i16(v) { this.grow(2); this.view.setInt16(this.length, v); this.length += 2; }
  u32(v) { this.grow(4); this.view.setUint32(this.length, v >>> 0); this.length += 4; }
  bytes(b) { this.grow(b.length); this.buf.set(b, this.length); this.length += b.length; }
  pad(to = 4) { while (this.length % to) this.u8(0); }
  done() { return this.buf.slice(0, this.length); }
}

/** A glyph's interpolated outline as TrueType contours: [[{ x, y, on }]]. */
function contoursOf(glyph) {
  const contours = [];
  let current = null;
  for (const { command, args } of glyph.path.commands) {
    if (command === "moveTo") {
      current = [{ x: args[0], y: args[1], on: true }];
      contours.push(current);
    } else if (command === "lineTo") {
      current.push({ x: args[0], y: args[1], on: true });
    } else if (command === "quadraticCurveTo") {
      current.push({ x: args[0], y: args[1], on: false }, { x: args[2], y: args[3], on: true });
    } else if (command === "bezierCurveTo") {
      throw new CheckError("this variable font has cubic outlines, which a static TrueType cut cannot hold", {
        code: "BR-E005",
        hint: "Use the TrueType (.ttf) release of the family, or add static weight files yourself.",
      });
    } else if (command === "closePath") {
      current = null;
    }
  }
  for (const contour of contours) {
    for (const p of contour) { p.x = Math.round(p.x); p.y = Math.round(p.y); }
    // fontkit closes a contour by drawing back to its first point; the file closes it implicitly.
    const first = contour[0];
    const last = contour[contour.length - 1];
    if (contour.length > 1 && last.on && last.x === first.x && last.y === first.y) contour.pop();
  }
  return contours.filter((c) => c.length > 0);
}

function encodeGlyph(contours) {
  if (contours.length === 0) return { data: new Uint8Array(0), bbox: null, points: 0 };
  const points = contours.flat();
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const bbox = { xMin: Math.min(...xs), yMin: Math.min(...ys), xMax: Math.max(...xs), yMax: Math.max(...ys) };
  const w = new Writer(64 + points.length * 5);
  w.i16(contours.length);
  w.i16(bbox.xMin); w.i16(bbox.yMin); w.i16(bbox.xMax); w.i16(bbox.yMax);
  let end = -1;
  for (const c of contours) { end += c.length; w.u16(end); }
  w.u16(0); // no instructions
  const flags = [];
  const xBytes = new Writer(points.length * 2);
  const yBytes = new Writer(points.length * 2);
  let px = 0;
  let py = 0;
  for (const p of points) {
    let flag = p.on ? 0x01 : 0;
    const dx = p.x - px;
    const dy = p.y - py;
    if (dx === 0) flag |= 0x10;
    else if (Math.abs(dx) < 256) { flag |= 0x02 | (dx > 0 ? 0x10 : 0); xBytes.u8(Math.abs(dx)); }
    else xBytes.i16(dx);
    if (dy === 0) flag |= 0x20;
    else if (Math.abs(dy) < 256) { flag |= 0x04 | (dy > 0 ? 0x20 : 0); yBytes.u8(Math.abs(dy)); }
    else yBytes.i16(dy);
    flags.push(flag);
    px = p.x;
    py = p.y;
  }
  for (const f of flags) w.u8(f);
  w.bytes(xBytes.done());
  w.bytes(yBytes.done());
  w.pad(4);
  return { data: w.done(), bbox, points: points.length };
}

function checksum(bytes) {
  const padded = bytes.length % 4 ? new Uint8Array(bytes.length + (4 - (bytes.length % 4))) : bytes;
  if (padded !== bytes) padded.set(bytes);
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  let sum = 0;
  for (let i = 0; i < padded.length; i += 4) sum = (sum + view.getUint32(i)) >>> 0;
  return sum;
}

function assemble(tables) {
  const tags = [...tables.keys()].sort();
  const n = tags.length;
  const entrySelector = Math.floor(Math.log2(n));
  const searchRange = 2 ** entrySelector * 16;
  const w = new Writer(1024);
  w.u32(0x00010000); w.u16(n); w.u16(searchRange); w.u16(entrySelector); w.u16(n * 16 - searchRange);
  let offset = 12 + n * 16;
  const placed = [];
  for (const tag of tags) {
    const data = tables.get(tag);
    placed.push({ tag, data, offset });
    offset += data.length + ((4 - (data.length % 4)) % 4);
  }
  for (const { tag, data, offset: at } of placed) {
    for (let i = 0; i < 4; i += 1) w.u8(tag.charCodeAt(i) || 0x20);
    w.u32(checksum(data)); w.u32(at); w.u32(data.length);
  }
  for (const { data } of placed) { w.bytes(data); w.pad(4); }
  const font = w.done();
  const head = placed.find((p) => p.tag === "head");
  const adjust = (0xb1b0afba - checksum(font)) >>> 0;
  new DataView(font.buffer).setUint32(head.offset + 8, adjust);
  return font;
}

/** Where on the axes a static cut of one weight sits: the weight, normal width, and each other axis's default. */
export function locationFor(axes, weight) {
  const at = {};
  for (const [tag, axis] of Object.entries(axes ?? {})) {
    const clamp = (v) => Math.min(axis.max, Math.max(axis.min, v));
    if (tag === "wght") at[tag] = clamp(weight);
    else if (tag === "wdth") at[tag] = clamp(100); // font-stretch: normal
    else at[tag] = axis.default;
  }
  return at;
}

/**
 * Cut one static instance.
 * @param {string|Uint8Array} source a variable .ttf
 * @returns {Promise<{ bytes: Uint8Array, location: Record<string, number>, glyphs: number }>}
 */
export async function cutInstance(source, { weight = 400 } = {}) {
  const raw = typeof source === "string" ? new Uint8Array(readFileSync(source)) : source;
  const fontkit = await loadFontkit();
  const font = fontkit.create(raw);
  const axes = font.variationAxes ?? {};
  if (!axes.wght && Object.keys(axes).length === 0) {
    throw new CheckError("not a variable font: there is nothing to cut", { code: "BR-E005", hint: "List the file in brand.json as it is." });
  }
  const location = locationFor(axes, weight);
  const inst = font.getVariation(location);
  const original = readTables(raw);

  const glyf = new Writer(raw.length);
  const loca = new Writer((font.numGlyphs + 1) * 4);
  const hmtx = new Writer(font.numGlyphs * 4);
  const box = { xMin: 32767, yMin: 32767, xMax: -32768, yMax: -32768 };
  let maxPoints = 0;
  let maxContours = 0;
  let maxAdvance = 0;
  let minLsb = 32767;
  let minRsb = 32767;
  let maxExtent = -32768;
  for (let gid = 0; gid < font.numGlyphs; gid += 1) {
    const glyph = inst.getGlyph(gid);
    const contours = contoursOf(glyph);
    const { data, bbox, points } = encodeGlyph(contours);
    loca.u32(glyf.length);
    glyf.bytes(data);
    const advance = Math.max(0, Math.round(glyph.advanceWidth));
    const lsb = bbox ? bbox.xMin : 0;
    hmtx.u16(advance);
    hmtx.i16(lsb);
    maxAdvance = Math.max(maxAdvance, advance);
    if (bbox) {
      box.xMin = Math.min(box.xMin, bbox.xMin); box.yMin = Math.min(box.yMin, bbox.yMin);
      box.xMax = Math.max(box.xMax, bbox.xMax); box.yMax = Math.max(box.yMax, bbox.yMax);
      minLsb = Math.min(minLsb, lsb);
      minRsb = Math.min(minRsb, advance - bbox.xMax);
      maxExtent = Math.max(maxExtent, bbox.xMax);
      maxPoints = Math.max(maxPoints, points);
      maxContours = Math.max(maxContours, contours.length);
    }
  }
  loca.u32(glyf.length);

  const head = original.get("head").slice();
  const hv = new DataView(head.buffer);
  hv.setUint32(8, 0);
  hv.setInt16(36, box.xMin); hv.setInt16(38, box.yMin); hv.setInt16(40, box.xMax); hv.setInt16(42, box.yMax);
  hv.setInt16(50, 1); // long loca offsets

  const hhea = original.get("hhea").slice();
  const hh = new DataView(hhea.buffer);
  hh.setUint16(10, maxAdvance);
  hh.setInt16(12, minLsb === 32767 ? 0 : minLsb);
  hh.setInt16(14, minRsb === 32767 ? 0 : minRsb);
  hh.setInt16(16, maxExtent === -32768 ? 0 : maxExtent);
  hh.setUint16(34, font.numGlyphs);

  const maxp = new Writer(32);
  maxp.u32(0x00010000); maxp.u16(font.numGlyphs); maxp.u16(maxPoints); maxp.u16(maxContours);
  maxp.u16(0); maxp.u16(0); maxp.u16(2);
  for (let i = 0; i < 8; i += 1) maxp.u16(0);

  const post = original.get("post").slice(0, 32);
  new DataView(post.buffer).setUint32(0, 0x00030000);

  const tables = new Map();
  for (const [tag, data] of original) if (KEEP.has(tag)) tables.set(tag, data);
  if (tables.has("OS/2")) {
    const os2 = tables.get("OS/2").slice();
    const ov = new DataView(os2.buffer);
    ov.setUint16(4, Math.round(location.wght ?? weight));
    if (location.wdth !== undefined) ov.setUint16(6, 5);
    tables.set("OS/2", os2);
  }
  tables.set("head", head);
  tables.set("hhea", hhea);
  tables.set("maxp", maxp.done());
  tables.set("post", post);
  tables.set("glyf", glyf.done());
  tables.set("loca", loca.done());
  tables.set("hmtx", hmtx.done());
  return { bytes: assemble(tables), location, glyphs: font.numGlyphs };
}

// ==========================================================================
// a brand's faces: variable files → the static weights its type uses
// ==========================================================================

/** The weights a family is set in: every type style of every role that names it, plus 400 and 700. */
export function weightsFor(family, tokens, extra = [400, 700]) {
  const roles = Object.entries(tokens?.font ?? {}).filter(([, f]) => f === family).map(([role]) => role);
  const used = Object.values(tokens?.type ?? {}).filter((s) => roles.includes(s.font)).map((s) => s.weight ?? 400);
  return [...new Set([...extra, ...used])].filter((w) => Number.isInteger(w) && w >= 100 && w <= 900).sort((a, b) => a - b);
}

const squashName = (s) => String(s).replace(/[^A-Za-z0-9]+/g, "");

/**
 * Replace every variable face of a brand with static cuts. Variable files stay where they are,
 * unlisted, and each cut names its source in "cutFrom", so a later run can cut other weights.
 * @param {object[]} fonts brand.json's fonts
 * @param {{ root: string, tokens: object, weights?: number[]|null, sources?: Record<string,string> }} options
 *   sources maps a font entry's file to the absolute path to read it from (the kit, on import)
 * @returns {Promise<{ fonts: object[], cut: object[] }>}
 */
export async function cutBrandFaces(fonts, { root, tokens, weights = null, sources = {} }) {
  const groups = new Map();
  const slots = [];
  for (const entry of fonts) {
    const sourceFile = entry.cutFrom ?? entry.file;
    const abs = sources[sourceFile] ?? path.join(root, sourceFile);
    const info = await inspectFont(abs);
    if (!info.ok || !info.variable.includes("wght")) {
      slots.push(entry);
      continue;
    }
    const key = [entry.family, entry.style ?? "normal", sourceFile].join("|");
    if (!groups.has(key)) {
      groups.set(key, { family: entry.family, style: entry.style ?? "normal", file: sourceFile, abs, license: entry.license, at: slots.length });
      slots.push(null);
    }
  }
  const cut = [];
  for (const g of groups.values()) {
    const faces = [];
    for (const weight of weights ?? weightsFor(g.family, tokens)) {
      const { bytes, location } = await cutInstance(g.abs, { weight });
      const rel = `fonts/${squashName(g.family)}-${weight}${g.style === "italic" ? "-Italic" : ""}.ttf`;
      mkdirSync(path.join(root, "fonts"), { recursive: true });
      writeFileSync(path.join(root, rel), bytes);
      const face = { family: g.family, weight, style: g.style, file: rel, ...(g.license ? { license: g.license } : {}), cutFrom: g.file };
      faces.push(face);
      cut.push({ ...face, location, bytes: bytes.length });
    }
    slots[g.at] = faces;
  }
  // A static face listed by hand wins over a cut of the same family, weight and style.
  const flat = slots.flat().filter(Boolean);
  const own = new Set(flat.filter((f) => !f.cutFrom).map((f) => [f.family, f.weight, f.style ?? "normal"].join("|")));
  const out = flat.filter((f) => !f.cutFrom || !own.has([f.family, f.weight, f.style ?? "normal"].join("|")));
  return { fonts: out, cut };
}

/** @param {import("../cli/registry.mjs").CommandCtx} ctx */
export async function cmdBrandFonts(ctx) {
  const { args, reporter, cwd } = ctx;
  const { assertBrandDir } = await import("./check.mjs");
  const dir = path.resolve(cwd, args.positionals[0] ?? ".");
  assertBrandDir(dir);
  const brandFile = path.join(dir, "brand.json");
  const brand = JSON.parse(readFileSync(brandFile, "utf8"));
  const tokensFile = path.join(dir, typeof brand.tokens === "string" ? brand.tokens : "tokens.json");
  const tokens = JSON.parse(readFileSync(tokensFile, "utf8"));
  const weights = args.values.weights?.length ? args.values.weights.map((w) => Number.parseInt(w, 10)) : null;
  if (weights?.some((w) => !(w >= 100 && w <= 900))) {
    throw new UsageError("--weights takes weights from 100 to 900", { hint: "For example --weights 400,600,700." });
  }
  const result = await cutBrandFaces(brand.fonts ?? [], { root: dir, tokens, weights });
  brand.fonts = result.fonts;
  writeFileSync(brandFile, `${JSON.stringify(brand, null, 2)}\n`);
  if (!reporter.isJson) {
    if (result.cut.length === 0) reporter.info("no variable faces: every face brand.json lists is already static.");
    for (const c of result.cut) reporter.info(`  cut  ${c.family} ${c.weight}${c.style === "italic" ? " italic" : ""}  ->  ${c.file}  (from ${c.cutFrom})`);
    reporter.info("");
    reporter.info(`brand.json lists ${result.fonts.length} face${result.fonts.length === 1 ? "" : "s"}. next: vx brand check ${path.relative(cwd, dir) || "."}`);
  }
  return { exitCode: 0, diagnostics: [], payload: { dir, cut: result.cut, fonts: result.fonts } };
}
