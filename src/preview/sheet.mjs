// The contact sheet. It exists to be looked at — by a person, or by a vision-capable agent
// reading the file the preview payload names — so legibility beats speed: thumbnails are box
// filtered, never point sampled. A nearest-neighbour thumbnail of a hairline-ruled A4 page is
// noise, and noise hides exactly the blank page, spill or drifted figure this image is for.

import { decodePng, encodePng } from "./png.mjs";
import { CheckError } from "../core/errors.mjs";

// 5x7 bitmap font, one string per pixel row, drawn at 2x under each thumbnail. A page number
// and a separator are all a contact sheet has to spell, so the font stops there; an unknown
// character takes a glyph's width and stays blank.
const FONT_5X7 = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11111", "00010", "00100", "00010", "00001", "10001", "01110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "-": ["00000", "00000", "00000", "01110", "00000", "00000", "00000"],
  "/": ["00001", "00001", "00010", "00100", "01000", "10000", "10000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  ":": ["00000", "01100", "01100", "00000", "01100", "01100", "00000"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

const GLYPH_W = 5;
const GLYPH_H = 7;
const LABEL_SCALE = 2;
const LABEL_GAP = 5;

const TILE_WIDTHS = [320, 280, 240, 200, 168, 140, 116, 96, 80];

const INK = [58, 58, 58];
const FRAME = [176, 176, 176];
const WHITE = [255, 255, 255];

function toImage(tile, index) {
  const bytes = tile instanceof Uint8Array || ArrayBuffer.isView(tile) || tile instanceof ArrayBuffer
    ? tile
    : tile?.png ?? tile?.bytes ?? null;
  if (bytes) return decodePng(bytes);
  if (tile && tile.data && Number.isInteger(tile.width) && Number.isInteger(tile.height)) {
    const channels = tile.channels ?? 3;
    if (tile.data.length < tile.width * tile.height * channels) {
      throw new CheckError(`thumbnail ${index + 1} is short of pixels for ${tile.width}x${tile.height}`, {
        hint: "Pass composeSheet the PNG bytes of each page, or a decoded { width, height, channels, data } image.",
      });
    }
    return { width: tile.width, height: tile.height, channels, data: tile.data };
  }
  throw new CheckError(`thumbnail ${index + 1} is neither PNG bytes nor a decoded image`, {
    hint: "Pass composeSheet the PNG bytes of each page, or a decoded { width, height, channels, data } image.",
  });
}

function fill(canvas, colour) {
  for (let i = 0; i < canvas.length; i += 3) {
    canvas[i] = colour[0];
    canvas[i + 1] = colour[1];
    canvas[i + 2] = colour[2];
  }
}

function setPixel(canvas, width, height, x, y, colour) {
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  const at = (y * width + x) * 3;
  canvas[at] = colour[0];
  canvas[at + 1] = colour[1];
  canvas[at + 2] = colour[2];
}

function strokeRect(canvas, width, height, x, y, w, h, colour) {
  for (let i = 0; i < w; i += 1) {
    setPixel(canvas, width, height, x + i, y, colour);
    setPixel(canvas, width, height, x + i, y + h - 1, colour);
  }
  for (let i = 0; i < h; i += 1) {
    setPixel(canvas, width, height, x, y + i, colour);
    setPixel(canvas, width, height, x + w - 1, y + i, colour);
  }
}

export function textWidth(text, scale = LABEL_SCALE) {
  const n = [...String(text)].length;
  return n === 0 ? 0 : n * GLYPH_W * scale + (n - 1) * scale;
}

function drawText(canvas, width, height, text, x, y, scale, colour) {
  let cursor = x;
  for (const char of String(text)) {
    const glyph = FONT_5X7[char] ?? FONT_5X7[char.toLowerCase()] ?? FONT_5X7[" "];
    for (let gy = 0; gy < GLYPH_H; gy += 1) {
      const row = glyph[gy];
      for (let gx = 0; gx < GLYPH_W; gx += 1) {
        if (row[gx] !== "1") continue;
        for (let sy = 0; sy < scale; sy += 1) {
          for (let sx = 0; sx < scale; sx += 1) {
            setPixel(canvas, width, height, cursor + gx * scale + sx, y + gy * scale + sy, colour);
          }
        }
      }
    }
    cursor += (GLYPH_W + 1) * scale;
  }
}

/** Average every source pixel that falls under a destination pixel, composited over `bg`. */
function drawScaled(canvas, width, height, img, dx, dy, dw, dh, bg) {
  const { width: sw, height: sh, channels, data } = img;
  const cols = new Int32Array((dw + 1));
  for (let x = 0; x <= dw; x += 1) cols[x] = Math.min(sw, Math.floor((x * sw) / dw));
  for (let y = 0; y < dh; y += 1) {
    if (dy + y < 0 || dy + y >= height) continue;
    const sy0 = Math.min(sh - 1, Math.floor((y * sh) / dh));
    const sy1 = Math.max(sy0 + 1, Math.min(sh, Math.floor(((y + 1) * sh) / dh)));
    for (let x = 0; x < dw; x += 1) {
      if (dx + x < 0 || dx + x >= width) continue;
      const sx0 = Math.min(sw - 1, cols[x]);
      const sx1 = Math.max(sx0 + 1, Math.min(sw, cols[x + 1]));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let sy = sy0; sy < sy1; sy += 1) {
        let at = (sy * sw + sx0) * channels;
        for (let sx = sx0; sx < sx1; sx += 1, at += channels) {
          let pr;
          let pg;
          let pb;
          let alpha = 1;
          if (channels === 1) {
            pr = pg = pb = data[at];
          } else if (channels === 2) {
            pr = pg = pb = data[at];
            alpha = data[at + 1] / 255;
          } else {
            pr = data[at];
            pg = data[at + 1];
            pb = data[at + 2];
            if (channels === 4) alpha = data[at + 3] / 255;
          }
          if (alpha < 1) {
            pr = pr * alpha + bg[0] * (1 - alpha);
            pg = pg * alpha + bg[1] * (1 - alpha);
            pb = pb * alpha + bg[2] * (1 - alpha);
          }
          r += pr;
          g += pg;
          b += pb;
          n += 1;
        }
      }
      const at = ((dy + y) * width + dx + x) * 3;
      canvas[at] = Math.round(r / n);
      canvas[at + 1] = Math.round(g / n);
      canvas[at + 2] = Math.round(b / n);
    }
  }
}

function layout(images, { columns, tileWidth, gutter, pad, hasLabels }) {
  const sizes = images.map((img) => ({
    w: tileWidth,
    h: Math.max(1, Math.round((tileWidth * img.height) / img.width)),
  }));
  const tileHeight = Math.max(...sizes.map((size) => size.h));
  const labelBand = hasLabels ? LABEL_GAP + GLYPH_H * LABEL_SCALE : 0;
  const rows = Math.ceil(images.length / columns);
  const cellH = tileHeight + labelBand;
  return {
    sizes,
    rows,
    tileHeight,
    labelBand,
    width: pad * 2 + columns * tileWidth + (columns - 1) * gutter,
    height: pad * 2 + rows * cellH + (rows - 1) * gutter,
    cellH,
  };
}

/**
 * @param {Array<Uint8Array|{width:number,height:number,channels?:number,data:Uint8Array}>} tiles
 * @param {{ columns?: number, labels?: string[], background?: number[], gutter?: number,
 *           pad?: number, maxBytes?: number, tileWidth?: number, level?: number }} [options]
 * @returns {Uint8Array} the composed PNG
 */
export function composeSheet(tiles, options = {}) {
  const images = (tiles ?? []).map(toImage);
  if (images.length === 0) {
    throw new CheckError("a contact sheet needs at least one page", {
      hint: "Build the magnet first; `vx lm preview <slug> --sheet` rasterises every page it finds.",
    });
  }

  const columns = Math.max(1, Math.min(images.length, Math.round(Number(options.columns ?? 4)) || 4));
  const labels = options.labels === null
    ? null
    : (options.labels ?? images.map((_, i) => String(i + 1))).map((label) => String(label));
  const background = options.background ?? WHITE;
  const gutter = Math.max(0, Math.round(options.gutter ?? 16));
  const pad = Math.max(2, Math.round(options.pad ?? 20));
  const maxBytes = Math.max(64 * 1024, Math.round(options.maxBytes ?? 4 * 1024 * 1024));
  const level = options.level ?? 9;

  const start = Math.max(48, Math.round(options.tileWidth ?? TILE_WIDTHS[0]));
  const widths = [start, ...TILE_WIDTHS.filter((w) => w < start)];

  let smallest = null;
  for (const tileWidth of widths) {
    const grid = layout(images, { columns, tileWidth, gutter, pad, hasLabels: Boolean(labels) });
    const canvas = new Uint8Array(grid.width * grid.height * 3);
    fill(canvas, background);

    for (const [index, img] of images.entries()) {
      const column = index % columns;
      const row = Math.floor(index / columns);
      const cellX = pad + column * (tileWidth + gutter);
      const cellY = pad + row * (grid.cellH + gutter);
      const { w, h } = grid.sizes[index];
      const x = cellX + Math.round((tileWidth - w) / 2);
      const y = cellY + Math.round((grid.tileHeight - h) / 2);
      drawScaled(canvas, grid.width, grid.height, img, x, y, w, h, background);
      strokeRect(canvas, grid.width, grid.height, x - 1, y - 1, w + 2, h + 2, FRAME);
      if (labels) {
        const label = labels[index] ?? String(index + 1);
        const tx = cellX + Math.round((tileWidth - textWidth(label, LABEL_SCALE)) / 2);
        drawText(canvas, grid.width, grid.height, label, tx, cellY + grid.tileHeight + LABEL_GAP, LABEL_SCALE, INK);
      }
    }

    const png = encodePng({ width: grid.width, height: grid.height, channels: 3, data: canvas, level });
    if (png.length <= maxBytes) return png;
    smallest = png;
  }
  // Every width was tried; the last one is the smallest sheet this composer can make.
  return smallest;
}
