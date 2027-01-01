import assert from "node:assert/strict";
import test from "node:test";
import { base64ImageDimensions, imageDimensions } from "./image-dimensions.ts";

const source = await Bun.file("public/icon-192.png").bytes();
const scaled = () => new Bun.Image(source).resize(300, 120, { fit: "fill" });
const size = { width: 300, height: 120 };

/** An APP1 segment whose EXIF directory holds only the orientation. */
function exif(orientation, little) {
  const order = little ? "4949" : "4d4d";
  const u16 = (n) => { const b = Buffer.alloc(2); if (little) b.writeUInt16LE(n); else b.writeUInt16BE(n); return b; };
  const u32 = (n) => { const b = Buffer.alloc(4); if (little) b.writeUInt32LE(n); else b.writeUInt32BE(n); return b; };
  const body = Buffer.concat([Buffer.from("Exif\0\0"), Buffer.from(order, "hex"), u16(42), u32(8), u16(1), u16(0x0112), u16(3), u32(1), u16(orientation), u16(0), u32(0)]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}

test("reads the size of each picture format a chat holds", async () => {
  assert.deepEqual(imageDimensions(await scaled().png().bytes()), size);
  assert.deepEqual(imageDimensions(await scaled().jpeg().bytes()), size);
  assert.deepEqual(imageDimensions(await scaled().webp({ quality: 80 }).bytes()), size);
  assert.deepEqual(imageDimensions(await scaled().webp({ lossless: true }).bytes()), size);
  assert.deepEqual(imageDimensions(Buffer.from("47494638396190011e00000000", "hex")), { width: 400, height: 30 });
  const extended = Buffer.alloc(30);
  extended.write("RIFF", 0); extended.write("WEBPVP8X", 8); extended.writeUIntLE(299, 24, 3); extended.writeUIntLE(119, 27, 3);
  assert.deepEqual(imageDimensions(extended), size);
  assert.deepEqual(base64ImageDimensions(Buffer.from(await scaled().png().bytes()).toString("base64")), size);
});

test("a photo the camera stored turned has the sides it is shown with", async () => {
  const jpeg = Buffer.from(await scaled().jpeg().bytes());
  const withExif = (orientation, little) => Buffer.concat([jpeg.subarray(0, 2), exif(orientation, little), jpeg.subarray(2)]);
  for (const little of [true, false]) {
    assert.deepEqual(imageDimensions(withExif(6, little)), { width: 120, height: 300 });
    assert.deepEqual(imageDimensions(withExif(3, little)), size);
  }
});

test("anything else, cut short or broken has no size", async () => {
  const png = await scaled().png().bytes();
  for (const bytes of [new Uint8Array(0), png.subarray(0, 20), Buffer.from("<svg width='10' height='10'/>"), Buffer.from("ffd8ffe10004ffd9ffd9ffd9", "hex")]) assert.equal(imageDimensions(bytes), null);
  assert.equal(base64ImageDimensions("not base64 %%"), null);
});
