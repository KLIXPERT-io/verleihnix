// The preview codec. Its bugs are invisible until someone opens a contact sheet, so the
// round-trip is asserted pixel for pixel and the integrity checks are asserted to fire.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { decodePng, encodePng, readPngHeader } from "../../src/preview/png.mjs";
import { CheckError } from "../../src/core/errors.mjs";

// Written by libvips (brand/generate-icons.mjs), so the decoder meets another encoder's choices.
const ICON = new URL("../../brand/icon-512.png", import.meta.url);

/** A deterministic image with gradients in every channel, so a filter bug shows up. */
function synthesise(width, height, channels) {
  const data = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * channels;
      for (let c = 0; c < channels; c += 1) {
        data[at + c] = (x * 7 + y * 13 + c * 61) & 0xff;
      }
    }
  }
  return { width, height, channels, data };
}

test("encode then decode round-trips an RGB image", () => {
  const image = synthesise(37, 23, 3);
  const bytes = encodePng(image);

  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const header = readPngHeader(bytes);
  assert.deepEqual(header, { width: 37, height: 23, depth: 8, colourType: 2, channels: 3, interlace: 0 });

  const back = decodePng(bytes);
  assert.equal(back.width, 37);
  assert.equal(back.height, 23);
  assert.equal(back.channels, 3);
  assert.equal(back.depth, 8);
  assert.deepEqual([...back.data], [...image.data]);
});

test("encode then decode round-trips an RGBA image", () => {
  const image = synthesise(16, 16, 4);
  const back = decodePng(encodePng(image));
  assert.equal(back.channels, 4);
  assert.deepEqual([...back.data], [...image.data]);

  // A fully transparent corner survives, which a colour-type mix-up would lose.
  const alpha = synthesise(8, 8, 4);
  alpha.data[3] = 0;
  const roundTripped = decodePng(encodePng(alpha));
  assert.equal(roundTripped.data[3], 0);
  assert.deepEqual([...roundTripped.data], [...alpha.data]);
});

test("encode then decode round-trips grey and grey+alpha", () => {
  for (const channels of [1, 2]) {
    const image = synthesise(9, 5, channels);
    const back = decodePng(encodePng(image));
    assert.equal(back.channels, channels);
    assert.deepEqual([...back.data], [...image.data], `${channels}-channel round trip`);
  }
});

test("encode refuses an image it cannot describe", () => {
  const image = synthesise(4, 4, 3);
  assert.throws(() => encodePng({ ...image, width: 0 }), CheckError);
  assert.throws(() => encodePng({ ...image, channels: 5 }), CheckError);
  assert.throws(() => encodePng({ ...image, width: 5 }), /pixel buffer is/);
});

test("decode reads a real PNG from the repository", () => {
  const bytes = readFileSync(ICON);
  const header = readPngHeader(bytes);
  assert.equal(header.width, 512);
  assert.equal(header.height, 512);
  assert.equal(header.depth, 8);
  assert.equal(header.channels, 4, "the icon is RGBA — its corners are cut away");
  assert.equal(header.interlace, 0);

  const image = decodePng(bytes);
  assert.equal(image.width, header.width);
  assert.equal(image.height, header.height);
  assert.equal(image.channels, 4);
  assert.equal(image.depth, 8);
  assert.equal(image.data.length, 512 * 512 * 4);

  // A rounded tile: transparent at the corner, opaque at the centre.
  const at = (x, y) => (y * image.width + x) * image.channels;
  assert.equal(image.data[at(0, 0) + 3], 0, "the top-left corner is outside the tile");
  assert.equal(image.data[at(256, 256) + 3], 255, "the centre is inside the tile");
  assert.ok(
    image.data.some((v, i) => i % 4 !== 3 && v !== 0),
    "the decoded image is not blank",
  );
});

test("a corrupt CRC is rejected rather than decoded", () => {
  const bytes = encodePng(synthesise(12, 12, 3));

  // The IHDR chunk's CRC sits at bytes 29..32; flip one bit of the chunk it covers.
  const tamperedData = Uint8Array.from(bytes);
  tamperedData[20] ^= 0x01; // inside IHDR's height field
  assert.throws(() => decodePng(tamperedData), (err) => {
    assert.ok(err instanceof CheckError);
    assert.match(err.message, /chunk IHDR fails its CRC/);
    return true;
  });

  // And a CRC that is simply wrong, with the data untouched.
  const tamperedCrc = Uint8Array.from(bytes);
  tamperedCrc[30] ^= 0xff;
  assert.throws(() => decodePng(tamperedCrc), /fails its CRC/);
  assert.throws(() => readPngHeader(tamperedCrc.subarray(0, 20)), /IHDR/);
});

test("a file that is not a PNG is refused with a hint", () => {
  assert.throws(() => decodePng(new TextEncoder().encode("GIF89a and then some")), (err) => {
    assert.ok(err instanceof CheckError);
    assert.match(err.message, /bad signature/);
    assert.ok(typeof err.hint === "string" && err.hint !== "");
    return true;
  });
  assert.throws(() => decodePng(new Uint8Array(3)), /truncated/);
  assert.throws(() => decodePng("not bytes"), /not a byte array/);

  // A truncated but otherwise valid PNG stops at the chunk boundary, not in a loop.
  const bytes = encodePng(synthesise(6, 6, 3));
  assert.throws(() => decodePng(bytes.subarray(0, bytes.length - 8)), CheckError);
});
