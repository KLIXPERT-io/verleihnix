/**
 * Writes every verleihnix image asset from logo.mjs:
 *   ./icon.svg              rounded ink tile with the monogram, for anything else
 *   ./icon-512.png          the same tile as a raster
 *
 *   cd brand && npm install && node generate-icons.mjs
 */
import { Buffer } from "node:buffer";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { MARK_HEIGHT, MARK_WIDTH, markPathData } from "./logo.mjs";

const INK = "#0a0a0a";
const PAPER = "#fafafa";
const MARK_RATIO = 0.62;
const here = path.dirname(fileURLToPath(import.meta.url));

function markMarkup(size) {
  const cell = Math.max(1, Math.round((size * MARK_RATIO) / MARK_WIDTH));
  const x = Math.round((size - MARK_WIDTH * cell) / 2);
  const y = Math.round((size - MARK_HEIGHT * cell) / 2);
  return `<path d="${markPathData({ cell, x, y })}" fill="${PAPER}"/>`;
}
const svg = (size, radius) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges">` +
  `<rect width="${size}" height="${size}" rx="${radius}" ry="${radius}" fill="${INK}"/>` +
  markMarkup(size) + `</svg>`;
const png = (s) => sharp(Buffer.from(s)).png({ compressionLevel: 9 }).toBuffer();

await writeFile(path.join(here, "icon.svg"), svg(512, Math.round(512 * 0.22)));
await writeFile(path.join(here, "icon-512.png"), await png(svg(512, Math.round(512 * 0.22))));
console.log("wrote brand/icon.svg, brand/icon-512.png");
