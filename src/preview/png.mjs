// A PNG codec with no dependencies beyond node:zlib. The preview command has to read what a
// rasteriser wrote and write a composed sheet back out; pulling an image library in for that
// would drag native builds into an engine that must run anywhere Node runs.
//
// Decoded images are always normalised to 8 bits per sample: 1 channel (grey), 2 (grey+alpha),
// 3 (RGB) or 4 (RGBA). Palette entries are expanded, 16-bit samples are truncated to their high
// byte, sub-byte depths are scaled up to the full 0..255 range.

import { deflateSync, inflateSync } from "node:zlib";
import { CheckError } from "../core/errors.mjs";

const SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

const RAW_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const COLOUR_TYPE_FOR_CHANNELS = { 1: 0, 2: 4, 3: 2, 4: 6 };

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function bad(message, hint) {
  return new CheckError(message, {
    hint: hint ?? "The file is not a PNG this engine can read. Re-rasterise it, or pass --renderer pdftoppm.",
  });
}

const asBytes = (input) => {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw bad("PNG input is not a byte array");
};

function checkSignature(bytes) {
  if (bytes.length < 8) throw bad("PNG is truncated: no signature");
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== SIGNATURE[i]) throw bad("not a PNG file (bad signature)");
  }
}

/** Header only: enough for a file listing, without inflating a page-sized image. */
export function readPngHeader(input) {
  const bytes = asBytes(input);
  checkSignature(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 33 || String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]) !== "IHDR") {
    throw bad("PNG has no IHDR chunk");
  }
  const colourType = bytes[25];
  return {
    width: view.getUint32(16),
    height: view.getUint32(20),
    depth: bytes[24],
    colourType,
    channels: RAW_CHANNELS[colourType] ?? 0,
    interlace: bytes[28],
  };
}

function* chunks(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  while (pos + 8 <= bytes.length) {
    const length = view.getUint32(pos);
    const start = pos + 8;
    const end = start + length;
    if (end + 4 > bytes.length) throw bad("PNG is truncated inside a chunk");
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const expected = view.getUint32(end);
    if (crc32(bytes, pos + 4, end) !== expected) throw bad(`PNG chunk ${type} fails its CRC`);
    yield { type, data: bytes.subarray(start, end) };
    pos = end + 4;
    if (type === "IEND") return;
  }
  throw bad("PNG ends without an IEND chunk");
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function unfilter(raw, height, bpp, rowBytes) {
  const need = height * (rowBytes + 1);
  if (raw.length < need) throw bad(`PNG pixel data is short: ${raw.length} of ${need} bytes`);
  const out = new Uint8Array(height * rowBytes);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const o = y * rowBytes;
    const prev = o - rowBytes;
    for (let i = 0; i < rowBytes; i += 1) {
      const x = raw[pos + i];
      const a = i >= bpp ? out[o + i - bpp] : 0;
      const b = y > 0 ? out[prev + i] : 0;
      const c = y > 0 && i >= bpp ? out[prev + i - bpp] : 0;
      let value;
      switch (filter) {
        case 0: value = x; break;
        case 1: value = x + a; break;
        case 2: value = x + b; break;
        case 3: value = x + ((a + b) >> 1); break;
        case 4: value = x + paeth(a, b, c); break;
        default: throw bad(`PNG row ${y} uses unknown filter type ${filter}`);
      }
      out[o + i] = value & 0xff;
    }
    pos += rowBytes;
  }
  return out;
}

/** Sub-byte samples to their full 8-bit range; the palette index case scales nothing. */
function unpackSamples(rows, width, height, depth, samplesPerPixel, { scale }) {
  const rowBytes = Math.ceil((width * samplesPerPixel * depth) / 8);
  const out = new Uint8Array(width * height * samplesPerPixel);
  const max = (1 << depth) - 1;
  const factor = scale ? 255 / max : 1;
  const perByte = 8 / depth;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    const count = width * samplesPerPixel;
    for (let i = 0; i < count; i += 1) {
      const byte = rows[rowStart + Math.floor(i / perByte)];
      const shift = 8 - depth * ((i % perByte) + 1);
      const value = (byte >> shift) & max;
      out[y * count + i] = scale ? Math.round(value * factor) : value;
    }
  }
  return out;
}

/**
 * @param {Uint8Array} input
 * @returns {{ width: number, height: number, channels: 1|2|3|4, depth: 8, data: Uint8Array }}
 */
export function decodePng(input) {
  const bytes = asBytes(input);
  checkSignature(bytes);

  let header = null;
  let palette = null;
  let transparency = null;
  const idat = [];
  let idatBytes = 0;

  for (const { type, data } of chunks(bytes)) {
    if (type === "IHDR") {
      if (data.length < 13) throw bad("PNG IHDR chunk is short");
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      header = {
        width: view.getUint32(0),
        height: view.getUint32(4),
        depth: data[8],
        colourType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      transparency = data;
    } else if (type === "IDAT") {
      idat.push(data);
      idatBytes += data.length;
    }
  }

  if (!header) throw bad("PNG has no IHDR chunk");
  const { width, height, depth, colourType, compression, filter, interlace } = header;
  if (width <= 0 || height <= 0) throw bad(`PNG has an empty frame (${width}x${height})`);
  if (compression !== 0 || filter !== 0) throw bad("PNG uses a compression or filter method this codec does not know");
  if (interlace !== 0) {
    throw bad("PNG is interlaced", "Re-rasterise without interlacing; pdftoppm and the pdfjs fallback both write progressive PNGs.");
  }
  const rawChannels = RAW_CHANNELS[colourType];
  if (rawChannels === undefined) throw bad(`PNG colour type ${colourType} is not supported`);
  if (![1, 2, 4, 8, 16].includes(depth)) throw bad(`PNG bit depth ${depth} is not supported`);
  if (depth < 8 && colourType !== 0 && colourType !== 3) throw bad(`PNG colour type ${colourType} cannot use bit depth ${depth}`);
  if (colourType === 3 && !palette) throw bad("PNG is palette-coloured but carries no PLTE chunk");
  if (idatBytes === 0) throw bad("PNG has no IDAT data");

  const merged = idat.length === 1 ? idat[0] : (() => {
    const all = new Uint8Array(idatBytes);
    let at = 0;
    for (const part of idat) {
      all.set(part, at);
      at += part.length;
    }
    return all;
  })();

  let raw;
  try {
    raw = new Uint8Array(inflateSync(merged));
  } catch (cause) {
    throw new CheckError("PNG pixel data does not inflate", {
      hint: "The image is corrupt; delete it and run `vx lm preview` again.",
      cause,
    });
  }

  const bitsPerPixel = rawChannels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const rows = unfilter(raw, height, bpp, rowBytes);

  if (colourType === 3) {
    const indices = depth === 8
      ? rows
      : unpackSamples(rows, width, height, depth, 1, { scale: false });
    const alpha = transparency && transparency.length > 0;
    const channels = alpha ? 4 : 3;
    const data = new Uint8Array(width * height * channels);
    const entries = Math.floor(palette.length / 3);
    for (let i = 0; i < width * height; i += 1) {
      const index = indices[i];
      if (index >= entries) throw bad(`PNG palette index ${index} is outside the ${entries}-entry palette`);
      const p = index * 3;
      const o = i * channels;
      data[o] = palette[p];
      data[o + 1] = palette[p + 1];
      data[o + 2] = palette[p + 2];
      if (alpha) data[o + 3] = index < transparency.length ? transparency[index] : 255;
    }
    return { width, height, channels, depth: 8, data };
  }

  let samples;
  if (depth === 16) {
    samples = new Uint8Array(width * height * rawChannels);
    for (let i = 0; i < samples.length; i += 1) samples[i] = rows[i * 2];
  } else if (depth === 8) {
    samples = rows.length === width * height * rawChannels ? rows : rows.slice(0, width * height * rawChannels);
  } else {
    samples = unpackSamples(rows, width, height, depth, rawChannels, { scale: true });
  }

  // A tRNS chunk on a greyscale or truecolour image names one transparent sample value.
  if (transparency && (colourType === 0 || colourType === 2)) {
    const view = new DataView(transparency.buffer, transparency.byteOffset, transparency.byteLength);
    const shift = depth === 16 ? 8 : 0;
    const scale = depth < 8 ? 255 / ((1 << depth) - 1) : 1;
    const key = [];
    for (let c = 0; c < rawChannels; c += 1) {
      const value = 2 * c + 1 < transparency.length ? view.getUint16(c * 2) : 0;
      key.push(Math.round((shift ? value >> 8 : value) * scale));
    }
    const channels = rawChannels + 1;
    const data = new Uint8Array(width * height * channels);
    for (let i = 0; i < width * height; i += 1) {
      let clear = true;
      for (let c = 0; c < rawChannels; c += 1) {
        const value = samples[i * rawChannels + c];
        data[i * channels + c] = value;
        if (value !== key[c]) clear = false;
      }
      data[i * channels + rawChannels] = clear ? 0 : 255;
    }
    return { width, height, channels, depth: 8, data };
  }

  return { width, height, channels: rawChannels, depth: 8, data: samples };
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

const sumAbs = (row) => {
  let total = 0;
  for (let i = 0; i < row.length; i += 1) total += row[i] < 128 ? row[i] : 256 - row[i];
  return total;
};

/** Per-row filter choice by the standard minimum-sum-of-absolute-differences heuristic. */
function filterRows(data, width, height, channels) {
  const rowBytes = width * channels;
  const out = new Uint8Array(height * (rowBytes + 1));
  const candidates = [new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes)];
  for (let y = 0; y < height; y += 1) {
    const o = y * rowBytes;
    const prev = o - rowBytes;
    for (let i = 0; i < rowBytes; i += 1) {
      const x = data[o + i];
      const a = i >= channels ? data[o + i - channels] : 0;
      const b = y > 0 ? data[prev + i] : 0;
      const c = y > 0 && i >= channels ? data[prev + i - channels] : 0;
      candidates[0][i] = x;
      candidates[1][i] = (x - a) & 0xff;
      candidates[2][i] = (x - b) & 0xff;
      candidates[3][i] = (x - ((a + b) >> 1)) & 0xff;
      candidates[4][i] = (x - paeth(a, b, c)) & 0xff;
    }
    let best = 0;
    let bestScore = Infinity;
    for (let f = 0; f < 5; f += 1) {
      const score = sumAbs(candidates[f]);
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
    }
    const at = y * (rowBytes + 1);
    out[at] = best;
    out.set(candidates[best], at + 1);
  }
  return out;
}

/**
 * @param {{ width: number, height: number, channels?: 1|2|3|4, data: Uint8Array, level?: number }} image
 * @returns {Uint8Array}
 */
export function encodePng({ width, height, channels = 3, data, level = 6 }) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw bad(`cannot encode a PNG of ${width}x${height}`);
  }
  const colourType = COLOUR_TYPE_FOR_CHANNELS[channels];
  if (colourType === undefined) throw bad(`cannot encode a PNG with ${channels} channels`);
  const pixels = asBytes(data);
  if (pixels.length !== width * height * channels) {
    throw bad(`pixel buffer is ${pixels.length} bytes, expected ${width * height * channels}`);
  }

  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;

  const body = deflateSync(filterRows(pixels, width, height, channels), { level });
  const parts = [SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", new Uint8Array(body)), chunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((n, part) => n + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
